// Process-group helpers: listing a group's members, and making sure a Codex group a dead worker left behind is gone
// before anyone reports its operation as interrupted.
//
// A Codex call runs in a process group of its own, led by `codex-reaper.mjs` (see codex.mjs). Before it starts, the
// worker records the group in `children/<id>/codex.json` (`{ token, pgid, ... }`); the record is removed once the
// group is confirmed gone. A record that is still present belongs to a worker that died mid-call. Recovery (a new
// worker, or the parent's supervisor while it holds the child's store lock) calls `ensureCodexGroupGone()` on it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { readJson, sleep } from "./fsutil.mjs";

/** Every process on this host except this listing's own `ps`: `{ pid, pgid, stat, command }`. */
export function listProcesses() {
	const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,command="], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const procs = [];
	for (const line of out.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
		if (!match) continue;
		const proc = { pid: Number(match[1]), pgid: Number(match[3]), stat: match[4], command: match[5].trim() };
		// The `ps` itself runs in the caller's process group; it is not a member worth waiting for.
		if (Number(match[2]) === process.pid && /^(\S*\/)?ps\s/.test(proc.command)) continue;
		procs.push(proc);
	}
	return procs;
}

/** Live (non-zombie) members of process group `pgid`. */
export const groupMembers = (pgid, procs = listProcesses()) =>
	procs.filter((proc) => proc.pgid === pgid && !proc.stat.startsWith("Z"));

/** Whether any process is in group `pgid` (zombies included). */
export function groupExists(pgid) {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

/**
 * Make sure the Codex group described by the record at `recordPath` has no live process left, then remove the record.
 * The group is killed only when its leader is still the reaper whose command line carries the record's token, so a
 * reused process-group ID is never signalled. Survivors that cannot be attributed (the reaper itself was killed from
 * outside) are waited for until `timeoutMs`, then reported as `unverified`.
 *
 * Returns `{ state: "none" | "gone" | "killed" | "unverified", pgid?, members? }`.
 */
export async function ensureCodexGroupGone(recordPath, { timeoutMs = 10_000 } = {}) {
	const record = readJson(recordPath);
	if (!record) return { state: "none" };
	const deadline = Date.now() + timeoutMs;
	let killed = false;
	for (;;) {
		const procs = listProcesses();
		let pgid = record.pgid;
		if (pgid === undefined) pgid = procs.find((proc) => proc.command.includes(record.token))?.pgid;
		const members = pgid === undefined ? [] : groupMembers(pgid, procs);
		if (members.length === 0) {
			fs.rmSync(recordPath, { force: true });
			return { state: killed ? "killed" : "gone", pgid };
		}
		const leader = members.find((proc) => proc.pid === pgid);
		if (leader?.command.includes(record.token)) {
			try {
				process.kill(-pgid, "SIGKILL");
				killed = true;
			} catch {}
		}
		if (Date.now() > deadline) {
			fs.rmSync(recordPath, { force: true });
			return { state: "unverified", pgid, members: members.map((proc) => proc.pid) };
		}
		await sleep(100);
	}
}
