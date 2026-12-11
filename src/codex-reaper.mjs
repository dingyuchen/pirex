#!/usr/bin/env node
// Leader of one Codex call's process group, so no part of the call outlives the worker that owns it.
//
//   node codex-reaper.mjs <token> <graceMs> <bin> [args...]
//
// `runCodex` starts this process detached (a new process group led by it) with stdin, stdout and stderr connected to
// the worker, plus a control socket on fd 3. It starts Codex in its own group with the same stdin/stdout/stderr, so the
// worker reads Codex's JSONL directly; the control socket is not passed on.
//
//   - When Codex exits, the reaper reports `{"exit":{"code","signal"}}` on fd 3, then ends what is left of the group:
//     SIGTERM, and SIGKILL to the whole group (itself included) if anything is still there after <graceMs>.
//   - When fd 3 reaches end of file, the worker is gone (it exited or was killed). The reaper ends the group the same
//     way, so Codex and its descendants stop editing the workspace within <graceMs> of the worker's death.
//   - SIGTERM, SIGINT and SIGHUP do not stop the reaper: cancellation signals the whole group, and the reaper must
//     outlive Codex to clean up after it.
//
// <token> is only there to be found: recovery kills a recorded group only when its leader's command line carries it.
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { groupMembers } from "./procgroup.mjs";

const [token, graceArg, bin, ...args] = process.argv.slice(2);
if (!token || !bin) {
	process.stderr.write("usage: codex-reaper.mjs <token> <graceMs> <bin> [args...]\n");
	process.exit(2);
}
const graceMs = Number(graceArg) || 3000;
const pgid = process.pid;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});

const control = new net.Socket({ fd: 3, readable: true, writable: true });
control.on("error", () => {});
const report = (message) => {
	if (!control.destroyed && control.writable) control.write(`${JSON.stringify(message)}\n`);
};

let ending;
/** Stop every other process in the group: SIGTERM, then SIGKILL to the whole group after the grace period. */
const endGroup = () =>
	(ending ??= (async () => {
		const others = () => groupMembers(pgid).filter((proc) => proc.pid !== process.pid);
		if (others().length === 0) return;
		try {
			process.kill(-pgid, "SIGTERM");
		} catch {}
		const deadline = Date.now() + graceMs;
		while (Date.now() < deadline) {
			await sleep(50);
			if (others().length === 0) return;
		}
		process.kill(-pgid, "SIGKILL"); // the reaper too
	})());

const finish = async (code) => {
	await endGroup();
	// Let the report reach the worker before the socket closes.
	await new Promise((resolve) => (control.writable ? control.end(resolve) : resolve()));
	process.exit(code);
};

let child;
try {
	child = spawn(bin, args, { stdio: ["inherit", "inherit", "inherit", "ignore"] });
} catch (error) {
	report({ spawnError: error.message });
	await finish(127);
}
child.on("error", (error) => {
	report({ spawnError: error.message });
	void finish(127);
});
child.on("exit", (code, signal) => {
	report({ exit: { code, signal } });
	void finish(code ?? 128 + (os.constants.signals[signal] ?? 0));
});
// The worker holds the other end; end of file means it is gone.
control.on("end", () => void endGroup());
control.on("close", () => void endGroup());
control.resume();
