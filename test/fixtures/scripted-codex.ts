import { onTestFinished } from "bun:test";
import os from "node:os";
import { identity } from "../../src/servers/manager.ts";
import { findExecutable } from "../../src/fsutil.ts";
import fs from "node:fs";
import path from "node:path";

// Only used with a unique fixture binary or a throwaway CODEX_HOME.
export function cleanupTestCodex(bin: string, home: string) {
	const key = identity([findExecutable(bin) ?? bin, home]);
	const dir = `/tmp/pirex-codex-${key}-${process.getuid!()}`;
	onTestFinished(() => {
		const file = path.join(dir, "server.json");
		if (!fs.existsSync(file)) return;
		const { pid, id } = JSON.parse(fs.readFileSync(file, "utf8"));
		const ps = Bun.spawnSync(["/bin/ps", "-ww", "-p", String(pid), "-o", "command="]);
		if (ps.stdout.toString().includes(`unix://${dir}/${id}.sock`)) process.kill(pid, "SIGTERM");
		fs.rmSync(dir, { recursive: true, force: true });
	});
}

/** Stand-in for the shared Codex process. Keep each scripted server's state in its own process. */
export function scriptedServer(cwd: string, body: string): string {
	const bin = path.join(cwd, "codex");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== "app-server" || !args.includes("--listen")) process.exit(64);
const unix = args[args.indexOf("--listen") + 1].replace(/^unix:\\/\\//, "");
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
		{ mode: 0o755 },
	);
	cleanupTestCodex(bin, path.resolve(cwd, process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex")));
	return bin;
}
