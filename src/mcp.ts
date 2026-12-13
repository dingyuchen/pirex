// `pirex mcp --run-dir DIR`: the MCP server (stdio) that gives each pane its Pirex tools. Every runtime
// starts it the same way, as one of the agent's MCP servers: Codex from thread/start's config, Claude Code from the
// SDK's `mcpServers`, an ACP agent from session/new's `mcpServers`.
//
// `delegate` returns at once. The child works in its own Rex pane; when it finishes, Pirex sends its result to the
// parent conversation as a message. So a delegation never holds a tool call open, and the agent can delegate several
// tasks, keep talking, or end its turn while children work.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerSpec } from "./agents/types.js";
import { postDisplay } from "./display.js";
import { PIREX_COMMAND } from "./pane.js";
import { listAgents } from "./agents/registry.js";
import { cancelChildren, ChildLimitError, childLimits, childUsage, createChild, describeChild, describeChildUsage, listChildren } from "./children.js";
import { appendEvent, errorMessage } from "./fsutil.js";
import { childPaths, isChildId, runPaths } from "./layout.js";
import { readVersionedLenient, requireVersioned, VERSIONED } from "./migrate.js";
import { VERSION } from "./version.js";

export const MCP_SERVER_NAME = "pirex";

export const DISPLAY_INSTRUCTIONS =
	"Use the pirex display tool to show a local screenshot, diagram or other image inline in this conversation. " +
	"Pass path and an optional Markdown caption, or markdown alone for a formatted update. Reply normally for your final answer.";

export const paneMcpServer = (runDir: string, childId?: string): McpServerSpec => ({
	name: MCP_SERVER_NAME,
	command: PIREX_COMMAND[0]!,
	args: [...PIREX_COMMAND.slice(1), "mcp", "--run-dir", runDir, ...(childId === undefined ? [] : ["--child", childId])],
	env: {},
});

const displayTool = {
	name: "display",
	description: "Show an image, Markdown, or both directly in the current chat. Supply at least one field.",
	inputSchema: {
		type: "object",
		properties: {
			path: { type: "string", description: "Local PNG, JPEG, GIF or WebP path, absolute or relative to the workspace" },
			markdown: { type: "string", description: "Markdown to display above the image or on its own" },
		},
		additionalProperties: false,
	},
};

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export async function serveMcp(runDir: string, childId?: string): Promise<number> {
	if (childId !== undefined && !isChildId(childId)) throw new Error("invalid child ID");
	const transcript = childId ? childPaths(runDir, childId).transcript : runPaths(runDir).transcript;
	const manifest = runPaths(runDir).manifest;
	const agents = listAgents()
		.filter((agent) => agent.available)
		.map((agent) => agent.name);
	const server = new Server({ name: "pirex", version: VERSION }, { capabilities: { tools: {} } });

	/** The run's limits on children, for `delegate`'s description (read when listed: the manifest is the truth). */
	const limitsNote = (): string => {
		const run = readVersionedLenient(VERSIONED.run, manifest);
		if (!run) return "";
		const limits = childLimits(run);
		return ` This run may start ${limits.maxChildren} children in all, at most ${limits.maxConcurrentChildren} working at once; past either limit, delegate refuses.`;
	};

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: childId ? [displayTool] : [
			displayTool,
			{
				name: "delegate",
				description:
					"Start a coding agent on a self-contained task, in its own terminal pane in the shared workspace, where a person can " +
					"watch and steer it. Returns at once with the child's ID; the child's result arrives later as a message from Pirex. " +
					"Delegate independent tasks together so they run in parallel; don't delegate conflicting edits at the same time." +
					limitsNote(),
				inputSchema: {
					type: "object",
					properties: {
						task: { type: "string", description: "Complete, self-contained instruction for the child agent" },
						agent: {
							type: "string",
							description:
								`Optional agent for this task, NAME or NAME:MODEL (available: ${agents.join(", ")}). ` +
								"Omit to use the run’s current child agent.",
						},
						attachments: {
							type: "array",
							items: { type: "string" },
							description:
								"Optional files for the child, sent with the task (images as images): paths, absolute or relative to the " +
								"workspace, such as the paths Pirex gave for the user's attachments. At most 10, each up to 20 MB.",
						},
					},
					required: ["task"],
				},
			},
			{
				name: "children",
				description: "List this run's delegated children and whether each is still working.",
				inputSchema: { type: "object", properties: {} },
			},
			{
				name: "cancel_child",
				description: "Stop a delegated child that is still working. Its result (cancelled) arrives as a message.",
				inputSchema: {
					type: "object",
					properties: { child_id: { type: "string", description: "The child's ID, e.g. c-1a2b3c4d5e" } },
					required: ["child_id"],
				},
			},
		],
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const args = request.params.arguments ?? {};
		if (request.params.name === "display") {
			try {
				postDisplay(transcript, runDir, requireVersioned(VERSIONED.run, manifest), args);
				return text("Displayed in the conversation.");
			} catch (error) {
				return text("Display failed: " + errorMessage(error), true);
			}
		}
		if (childId) return text("Only display is available in a child pane.", true);
		switch (request.params.name) {
			case "delegate": {
				// Agents used to Agent-style tools sometimes say `prompt`; take it as the task.
				const given = [args["task"], args["prompt"]].find((value) => typeof value === "string" && value.trim());
				const task = typeof given === "string" ? given.trim() : "";
				const agent = typeof args["agent"] === "string" ? args["agent"] : undefined;
				const givenAttachments = args["attachments"];
				const attachments = Array.isArray(givenAttachments) ? givenAttachments.filter((value): value is string => typeof value === "string" && value.trim() !== "") : [];
				if (givenAttachments !== undefined && (!Array.isArray(givenAttachments) || attachments.length !== givenAttachments.length)) {
					return text("delegate's `attachments` is a list of file paths. Nothing was started.", true);
				}
				if (!task) {
					const keys = Object.keys(args).join(", ") || "none";
					return text(`delegate needs \`task\`: the complete, self-contained instruction for the child (got: ${keys}). Nothing was started.`, true);
				}
				try {
					const child = createChild(runDir, requireVersioned(VERSIONED.run, manifest), { task, agent, attachments });
					const files = child.attachments?.length ? ` with ${child.attachments.length} attachment${child.attachments.length === 1 ? "" : "s"}` : "";
					return text(
						`Delegated to ${child.childId} (${child.agent})${files}. It opens in its own pane and works there; its result will ` +
							"arrive as a message from Pirex when it finishes. Don't wait or poll for it: carry on, or end your turn.",
					);
				} catch (error) {
					appendEvent(runPaths(runDir).events, {
						at: new Date().toISOString(),
						type: "delegation_refused",
						agent: agent ?? null,
						reason: errorMessage(error),
						...(error instanceof ChildLimitError ? { limit: error.limit } : {}),
					});
					return text(`Delegation refused: ${errorMessage(error)}. Nothing was started.`, true);
				}
			}
			case "children": {
				const states = listChildren(runDir);
				const limits = `Limits: ${describeChildUsage(childUsage(requireVersioned(VERSIONED.run, manifest), states))}.`;
				return text(states.length ? [...states.map(describeChild), limits].join("\n") : `No children yet. ${limits}`);
			}
			case "cancel_child": {
				const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
				// Always one child: with no ID, cancelChildren would stop them all.
				if (!isChildId(id)) return text(`cancel_child needs \`child_id\`, a child ID such as c-1a2b3c4d5e (got: ${JSON.stringify(id)}). Nothing was cancelled.`, true);
				const asked = cancelChildren(runDir, id, "parent");
				return text(asked.length ? `Asked ${id} to stop.` : `${id} is not a working child of this run.`, !asked.length);
			}
			default:
				return text(`unknown tool ${request.params.name}`, true);
		}
	});

	const transport = new StdioServerTransport();
	await server.connect(transport);
	await new Promise<void>((resolve) => {
		transport.onclose = () => resolve();
		process.stdin.once("end", () => resolve());
	});
	return 0;
}
