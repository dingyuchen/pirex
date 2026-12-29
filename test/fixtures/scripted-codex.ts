import { onTestFinished } from "bun:test";
import { attempt, Result } from "@/effect.ts";
import os from "node:os";
import { identity } from "@/servers/manager.ts";
import { findExecutable } from "@/fsutil.ts";
import fs from "node:fs";
import path from "node:path";
import { killTree, localAppData, processCreated } from "@/windows.ts";
import { removeDir, WINDOWS, writeScript } from "./platform.ts";

function serverDir(bin: string, home: string): string {
	const key = identity([findExecutable(bin) ?? bin, home]);
	return WINDOWS ? path.join(localAppData(), "pirex", `codex-${key}`) : `/tmp/pirex-codex-${key}-${process.getuid!()}`;
}

// Only used with a unique fixture binary or a throwaway CODEX_HOME.
export function cleanupTestCodex(bin: string, home: string) {
	const dir = serverDir(bin, home);
	onTestFinished(async () => {
		const file = path.join(dir, "server.json");
		if (!fs.existsSync(file)) return;
		const { pid, id, created } = JSON.parse(fs.readFileSync(file, "utf8"));
		if (WINDOWS) {
			if (processCreated(pid) === created) killTree(pid);
			return removeDir(dir);
		}
		const ps = Bun.spawnSync(["/bin/ps", "-ww", "-p", String(pid), "-o", "command="]);
		if (ps.stdout.toString().includes(`unix://${dir}/${id}.sock`)) process.kill(pid, "SIGTERM");
		fs.rmSync(dir, { recursive: true, force: true });
	});
}

const codexHome = (cwd: string) => path.resolve(cwd, process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex"));

/** Wait until the process on record for `bin` is gone. On Windows it is a `cmd.exe` that ends just after the script. */
export async function serverExited(bin: string, cwd: string): Promise<void> {
	const { pid } = JSON.parse(fs.readFileSync(path.join(serverDir(bin, codexHome(cwd)), "server.json"), "utf8"));
	while (Result.isSuccess(attempt(() => process.kill(pid, 0)))) await Bun.sleep(10);
}

/** Stand-in for the shared Codex process. Keep each scripted server's state in its own process. */
export function scriptedServer(cwd: string, body: string): string {
	const bin = path.join(cwd, "codex");
	const command = writeScript(
		bin,
		`#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== "app-server" || !args.includes("--listen")) process.exit(64);
const unix = args[args.indexOf("--listen") + 1].replace(/^unix:\\/\\//, "");
process.chdir(${JSON.stringify(cwd)});
require("node:fs").appendFileSync("starts", process.pid + "\\n");
let start, init, pending;
Bun.serve({
	unix,
	fetch(req, server) { if (!server.upgrade(req)) return new Response(null, {status: 400}); },
	websocket: {
		async message(socket, line) {
			const send = message => socket.send(JSON.stringify(message));
			const { id, method, params, result } = JSON.parse(line);
			${body}
		}
	}
});
`,
	);
	cleanupTestCodex(command, codexHome(cwd));
	return command;
}
