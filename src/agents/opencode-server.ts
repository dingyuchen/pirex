import fs from "node:fs";
import path from "node:path";
import { Service, fallback } from "@opencode/client/service";
import { Effect, fromPromise, fromSync } from "@/effect.ts";
import { commandArgv, findExecutable } from "@/fsutil.ts";
import { PIREX_COMMAND } from "@/pane.ts";
import { withStartupLock, identity } from "@/servers/manager.ts";
import { opencodeBin } from "./binaries.ts";
import { pruneRoutes } from "@/servers/thread.ts";

// Keep the Pirex MCP bridge and its lifecycle separate from native OpenCode.
export function openCodeState() {
	const env = process.env;
	const key = identity([
		findExecutable(opencodeBin()) ?? opencodeBin(),
		env["XDG_CONFIG_HOME"] ?? "",
		env["XDG_DATA_HOME"] ?? "",
		env["OPENCODE_CONFIG"] ?? "",
		env["OPENCODE_CONFIG_DIR"] ?? "",
		env["OPENCODE_CONFIG_CONTENT"] ?? "",
		...PIREX_COMMAND,
	]);
	return path.join(path.dirname(fallback()), "pirex", key);
}

export function openCodeEndpoint() {
	return Effect.gen(function* () {
		const state = yield* fromSync(openCodeState);
		const routes = path.join(state, "routes");
		yield* fromSync(() => fs.mkdirSync(routes, { recursive: true, mode: 0o700 }));
		const file = path.join(state, "opencode", "service.json");
		const serve = commandArgv(opencodeBin(), ["serve", "--service", "--hostname", "127.0.0.1", "--port", "0"]);
		// The client starts the server as a detached process, which Rex on Windows would still end with this pane. And
		// Windows would not let the server's working directory, here the workspace, be deleted or renamed.
		const command =
			process.platform === "win32" ? [...PIREX_COMMAND, "windows-background", state, "--", ...serve] : serve;
		const config = yield* fromSync(() => JSON.parse(process.env["OPENCODE_CONFIG_CONTENT"] || "{}"));
		const servers = {
			...config.mcp?.servers,
			pirex: {
				type: "local",
				command: [...PIREX_COMMAND, "mcp", "--run-dir", routes, "--shared"],
				codemode: false,
			},
		};
		return yield* withStartupLock(
			state,
			fromPromise(async () => {
				pruneRoutes(routes);
				const endpoint = await Service.ensure({
					file,
					command,
					env: {
						XDG_STATE_HOME: state,
						OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, mcp: { ...config.mcp, servers } }),
					},
				});
				return { routes, url: endpoint.url, headers: Service.headers(endpoint) };
			}),
		);
	});
}
