import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cause } from "effect";
import { attempt, Effect, fromSync, Result } from "@/effect.ts";
import { commandArgv, findExecutable, readJson, writeJsonAtomic } from "@/fsutil.ts";
import { withStartupLock, identity, privateDirectory } from "@/servers/manager.ts";
import { killTree, processCreated, spawnBackground } from "@/windows.ts";
import { codexBin } from "./binaries.ts";
import { obj, str } from "./json.ts";

export type CodexEndpoint = { socketPath: string; invalidate: Effect.Effect<void, unknown> };
/** `created` identifies the process together with its PID (Windows only). */
type Server = { pid: number; socketPath: string; created?: string | undefined };

const WINDOWS = process.platform === "win32";

const socketFile = (dir: string, id: string) => path.join(dir, `${id}.sock`);

function current(dir: string): Server | undefined {
	const record = obj(readJson(`${dir}/server.json`));
	const pid = record["pid"],
		id = str(record["id"]),
		created = str(record["created"]);
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || !id || !/^[a-f0-9-]{8,36}$/.test(id)) return;
	return { pid, socketPath: socketFile(dir, id), created };
}

// A PID alone could belong to an unrelated process after a crash. Check the
// unique listen argument, or on Windows the creation time, before reuse.
function running(server: Server) {
	if (WINDOWS) return server.created !== undefined && processCreated(server.pid) === server.created;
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

type Started = { pid: number; stop: () => void };

function start(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Started {
	const child = Bun.spawn(argv, { cwd, env, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	child.unref();
	return { pid: child.pid, stop: () => child.kill() };
}

function startOnWindows(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Started {
	// Every thread names its own workspace. Windows would not let a server's working directory be deleted or renamed.
	const pid = spawnBackground(argv, cwd, env);
	return { pid, stop: () => killTree(pid) };
}

function ensure({ dir, bin, home, cwd }: ReturnType<typeof installation>) {
	let server = current(dir);
	if (server && !running(server)) {
		fs.rmSync(server.socketPath, { force: true });
		fs.rmSync(`${dir}/server.json`, { force: true });
		server = undefined;
	}
	if (!server) {
		// Windows limits a socket's path to 107 bytes as well, and the directory is under the user's profile there.
		const id = WINDOWS ? crypto.randomUUID().slice(0, 8) : crypto.randomUUID();
		const socketPath = socketFile(dir, id);
		if (WINDOWS && Buffer.byteLength(socketPath) > 100)
			throw new Error(`Codex's socket path is too long for Windows: ${socketPath}`);
		const argv = ["app-server", "-c", "thread_unload_delay_secs=0", "--listen", `unix://${socketPath}`];
		const env = { ...process.env, CODEX_HOME: home };
		const { pid, stop } = WINDOWS ? startOnWindows(commandArgv(bin, argv), dir, env) : start([bin, ...argv], cwd, env);
		const created = WINDOWS ? processCreated(pid) : undefined;
		const published = attempt(() => writeJsonAtomic(`${dir}/server.json`, { pid, id, created }));
		if (Result.isFailure(published)) {
			stop();
			throw published.failure;
		}
		server = { pid, socketPath, created };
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
				if (running(server)) {
					if (WINDOWS) killTree(server.pid);
					else process.kill(server.pid, "SIGTERM");
				}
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
