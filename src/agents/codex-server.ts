import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cause } from "effect";
import { attempt, Effect, fromSync, Result } from "../effect.ts";
import { findExecutable, readJson, writeJsonAtomic } from "../fsutil.ts";
import { withStartupLock, identity, privateDirectory } from "../servers/manager.ts";
import { codexBin } from "./binaries.ts";
import { obj, str } from "./json.ts";

export type CodexEndpoint = { socketPath: string; invalidate: Effect.Effect<void, unknown> };
type Server = { pid: number; socketPath: string };

function current(dir: string): Server | undefined {
	const record = obj(readJson(`${dir}/server.json`));
	const pid = record["pid"],
		id = str(record["id"]);
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || !id || !/^[a-f0-9-]{36}$/.test(id)) return;
	return { pid, socketPath: `${dir}/${id}.sock` };
}

// A PID alone could belong to an unrelated process after a crash. Check the
// unique listen argument before reuse.
function running(server: Server) {
	// `ps` for one PID returns in milliseconds, and runs under the startup lock where only this pane waits.
	// oxlint-disable-next-line pirex/no-spawn-sync
	const ps = Bun.spawnSync(["/bin/ps", "-ww", "-p", String(server.pid), "-o", "command="]);
	return ps.success && ps.stdout.toString().includes(`unix://${server.socketPath}`);
}

function installation(cwd: string) {
	const bin = findExecutable(codexBin());
	if (!bin) throw new Error(`Cannot find Codex executable: ${codexBin()}`);
	const home = path.resolve(cwd, process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex"));
	const key = identity([bin, home]);
	// Stay below Darwin's 104-byte Unix socket limit even with a long CODEX_HOME.
	const dir = privateDirectory(`codex-${key}`);

	return { dir, bin, home, cwd };
}

function ensure({ dir, bin, home, cwd }: ReturnType<typeof installation>) {
	let server = current(dir);
	if (server && !running(server)) {
		fs.rmSync(server.socketPath, { force: true });
		fs.rmSync(`${dir}/server.json`, { force: true });
		server = undefined;
	}
	if (!server) {
		const id = crypto.randomUUID();
		const socketPath = `${dir}/${id}.sock`;
		const child = Bun.spawn(
			[bin, "app-server", "-c", "thread_unload_delay_secs=0", "--listen", `unix://${socketPath}`],
			{
				cwd,
				env: { ...process.env, CODEX_HOME: home },
				detached: true,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		child.unref();
		const published = attempt(() => writeJsonAtomic(`${dir}/server.json`, { pid: child.pid, id }));
		if (Result.isFailure(published)) {
			child.kill();
			throw published.failure;
		}
		server = { pid: child.pid, socketPath };
	}
	return server;
}

export function codexEndpoint(cwd: string): Effect.Effect<CodexEndpoint, unknown> {
	return Effect.gen(function* () {
		const socketPath = process.env["PIREX_CODEX_SOCKET"];
		if (socketPath) return { socketPath, invalidate: Effect.void };
		const config = yield* fromSync(() => installation(cwd));
		const server = yield* withStartupLock(
			config.dir,
			fromSync(() => ensure(config)),
		);
		// A failed health probe only invalidates this discovery record. A late
		// probe must never invalidate a replacement, or signal another pane's server.
		const invalidate = withStartupLock(
			config.dir,
			fromSync(() => {
				if (current(config.dir)?.socketPath === server.socketPath)
					fs.rmSync(`${config.dir}/server.json`, { force: true });
			}),
		);
		// A server that never listened is stopped, or it would run on with nothing recording it. One whose socket
		// appeared after all stays on record for the next caller.
		const abandon = withStartupLock(
			config.dir,
			fromSync(() => {
				if (current(config.dir)?.socketPath !== server.socketPath || fs.existsSync(server.socketPath)) return;
				if (running(server)) process.kill(server.pid, "SIGTERM");
				fs.rmSync(`${config.dir}/server.json`, { force: true });
			}),
		);
		return yield* Effect.gen(function* () {
			for (let i = 0; !fs.existsSync(server.socketPath); i++) {
				if (i % 10 === 0 && !running(server))
					return yield* Effect.fail(new Error("Codex app-server exited during startup"));
				yield* Effect.sleep(25);
			}
			return { socketPath: server.socketPath, invalidate };
		}).pipe(
			Effect.timeout("15 seconds"),
			Effect.tapError(error => (Cause.isTimeoutError(error) ? abandon : invalidate)),
		);
	});
}
