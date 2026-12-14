// `pirex mcp --run-dir DIR`: the MCP server (stdio) that gives ACP agents their Pirex Code Mode tool.
// Native runtimes (Codex, Claude) consume `paneMcpServer(runDir, childId).codeMode` directly; stdio exposes the same
// single `pirex_execute` tool backed by the confined Code Mode runtime (`code-mode.ts`).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerSpec } from "./agents/types.js";
import { CODE_MODE_TOOL_NAME, createPirexCodeMode } from "./code-mode.js";
import { isChildId } from "./layout.js";
import { PIREX_COMMAND } from "./pane.js";
import { VERSION } from "./version.js";

export const MCP_SERVER_NAME = "pirex";

export const DISPLAY_INSTRUCTIONS =
	"Use `await tools.pirex.display({ path, markdown })` to show a local screenshot, diagram or other image inline in this conversation. " +
	"Pass path and an optional Markdown caption, or markdown alone for a formatted update. Reply normally for your final answer.";

export const paneMcpServer = (runDir: string, childId?: string): McpServerSpec => ({
	name: MCP_SERVER_NAME,
	command: PIREX_COMMAND[0]!,
	args: [...PIREX_COMMAND.slice(1), "mcp", "--run-dir", runDir, ...(childId === undefined ? [] : ["--child", childId])],
	env: {},
	codeMode: createPirexCodeMode(runDir, childId),
});

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export async function serveMcp(runDir: string, childId?: string): Promise<number> {
	if (childId !== undefined && !isChildId(childId)) throw new Error("invalid child ID");
	const codeMode = createPirexCodeMode(runDir, childId);
	const server = new Server({ name: MCP_SERVER_NAME, version: VERSION }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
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

	server.setRequestHandler(CallToolRequestSchema, async request => {
		const args = request.params.arguments ?? {};
		if (request.params.name !== CODE_MODE_TOOL_NAME) return text(`unknown tool ${request.params.name}`, true);
		const code = args["code"];
		if (typeof code !== "string") return text("pirex_execute requires a string `code` argument.", true);
		const result = await codeMode.execute(code);
		return text(result.text, result.isError);
	});

	const transport = new StdioServerTransport();
	await server.connect(transport);
	await new Promise<void>(resolve => {
		transport.onclose = () => resolve();
		process.stdin.once("end", () => resolve());
	});
	return 0;
}
