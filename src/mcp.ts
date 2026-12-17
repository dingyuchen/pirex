// `pirex mcp --run-dir DIR`: the MCP server (stdio) that gives OpenCode and ACP agents their Pirex Code Mode tool.
// Native runtimes (Codex, Claude) consume `paneMcpServer(runDir, childId).codeMode` directly; stdio exposes the same
// single `pirex_execute` tool backed by the confined Code Mode runtime (`code-mode.ts`).
import { Effect, fromPromise } from "./effect.ts";
import type { McpServerSpec } from "./agents/types.ts";
import { CODE_MODE_TOOL_NAME, createPirexCodeMode } from "./code-mode.ts";
import { PIREX_COMMAND } from "./pane.ts";
import { VERSION } from "./version.ts";
import { ownsRoute } from "./servers/thread.ts";
import path from "node:path";
import { readJson } from "./fsutil.ts";

export const MCP_SERVER_NAME = "pirex";

export const paneMcpServer = (runDir: string, childId?: string, freshParent = false): McpServerSpec => ({
	pane: { runDir, childId, freshParent },
	name: MCP_SERVER_NAME,
	command: PIREX_COMMAND[0]!,
	args: [
		...PIREX_COMMAND.slice(1),
		"mcp",
		"--run-dir",
		runDir,
		...(childId === undefined ? [] : ["--child", childId]),
		...(freshParent ? ["--fresh-parent"] : []),
	],
	env: {},
	codeMode: createPirexCodeMode(runDir, childId, undefined, freshParent),
});

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export const serveMcp = Effect.fnUntraced(function* (
	runDir: string,
	childId?: string,
	freshParent = false,
	shared = false,
): Effect.fn.Return<number, unknown> {
	const { Server } = yield* fromPromise(() => import("@modelcontextprotocol/sdk/server/index.js"));
	const { StdioServerTransport } = yield* fromPromise(() => import("@modelcontextprotocol/sdk/server/stdio.js"));
	const { CallToolRequestSchema, ListToolsRequestSchema } = yield* fromPromise(
		() => import("@modelcontextprotocol/sdk/types.js"),
	);
	const codeMode = createPirexCodeMode(runDir, childId, undefined, freshParent);
	const server = new Server({ name: MCP_SERVER_NAME, version: VERSION }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [
			{
				name: CODE_MODE_TOOL_NAME,
				description: codeMode.description,
				inputSchema: {
					type: "object",
					properties: {
						code: {
							type: "string",
							description: "Confined JavaScript (Psychoscript) program to execute against `tools.pirex.*`.",
						},
					},
					required: ["code"],
					additionalProperties: false,
				},
			},
		],
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
		const args = request.params.arguments ?? {};
		if (request.params.name !== CODE_MODE_TOOL_NAME) return text(`unknown tool ${request.params.name}`, true);
		const code = args["code"];
		if (typeof code !== "string") return text("pirex_execute requires a string `code` argument.", true);
		let target = codeMode;
		if (shared) {
			// OpenCode supplies this metadata outside model-controlled tool arguments.
			// Never fall back to the parent when a session has no live pane.
			const id = request.params._meta?.["ai.opencode/sessionID"];
			if (typeof id !== "string" || !/^ses_[\w-]+$/.test(id)) return text("Missing OpenCode session", true);
			const route = readJson(path.join(runDir, id)) as (McpServerSpec["pane"] & { token: string }) | undefined;
			if (!route || !ownsRoute(id, route.token)) return text("Pane disconnected", true);
			target = createPirexCodeMode(route.runDir, route.childId, undefined, route.freshParent);
		}
		const result = await Effect.runPromise(target.execute(code), { signal });
		return text(result.text, result.isError);
	});

	const transport = new StdioServerTransport();
	yield* Effect.acquireUseRelease(
		fromPromise(() => server.connect(transport)),
		() =>
			Effect.callback<void>(resume => {
				const done = () => {
					process.stdin.off("end", done);
					resume(Effect.void);
				};
				server.onclose = done;
				process.stdin.once("end", done);
				if (process.stdin.readableEnded) done();
				return Effect.sync(() => {
					process.stdin.off("end", done);
				});
			}),
		() => Effect.orDie(fromPromise(() => server.close())),
	);
	return 0;
});
