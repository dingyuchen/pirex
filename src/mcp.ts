// `pirex mcp --run-dir DIR`: the MCP server (stdio) that gives each pane its Pirex tools. Every runtime
// starts it the same way, as one of the agent's MCP servers: Codex from thread/start's config, Claude Code from the
// SDK's `mcpServers`, an ACP agent from session/new's `mcpServers`.
//
// `delegate` returns at once. The child works in its own Rex pane; when it finishes, Pirex sends its result to the
// parent conversation as a message. So a delegation never holds a tool call open, and the agent can delegate several
// tasks, keep talking, or end its turn while children work.
//
// Every pane (`--child ID` for a child's, else the parent's) gets `display` and `send_message`, which puts a message in
// another agent's inbox and returns at once, saying whether the recipient's pane is open to get it now (messages.ts).
// Each pane manages its own direct children and can list all other agents in the run.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerSpec } from "./agents/types.js";
import { switchChildModel } from "./child-model.js";
import { postDisplay } from "./display.js";
import { PIREX_COMMAND } from "./pane.js";
import { listAgents } from "./agents/registry.js";
import {
	callerWorkspace,
	cancelChildren,
	childUsage,
	createChild,
	currentChoice,
	describeChild,
	describeChildUsage,
	listChildren,
} from "./children.js";
import { appendEvent, errorMessage, requireRecord } from "./fsutil.js";
import { childPaths, isChildId, runPaths } from "./layout.js";
import { agentOf, deliveryNote, isOpen, MessageError, PARENT, sendMessage } from "./messages.js";
import { MESSAGE_LIMIT, Records } from "./domain.js";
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

const sendMessageTool = {
	name: "send_message",
	description:
		"Send a message to another agent of this run: `parent`, or a child by its ID (e.g. c-1a2b3c4d5e). It arrives in " +
		"their conversation as a [Pirex] message, steering them if they are busy, and their final message of the turn it " +
		"lands in comes back to you as a [Pirex] reply. Returns at once, saying whether their pane is open to get it now: " +
		`don't wait or poll for the reply. At most ${MESSAGE_LIMIT} messages per run.`,
	inputSchema: {
		type: "object",
		properties: {
			to: { type: "string", description: "`parent`, or a child ID such as c-1a2b3c4d5e" },
			text: { type: "string", description: "The message: complete enough to act on without this conversation" },
			attachments: {
				type: "array",
				items: { type: "string" },
				description:
					"Optional files to send with it (images as images): paths, absolute or relative to the workspace. At most 10, each up to 20 MB.",
			},
		},
		required: ["to", "text"],
	},
};

const agentsTool = {
	name: "agents",
	description: "List the other agents of this run you can message: their relationships, tasks and pane status.",
	inputSchema: { type: "object", properties: {} },
};

/** The paths in a tool's `attachments` argument, or undefined when it is not a list of paths. */
function pathList(value: unknown): string[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const paths = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
	return paths.length === value.length ? paths : undefined;
}

function optionalToken(name: "provider" | "model" | "effort", value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`delegate's \`${name}\` must be a non-empty string`);
	const trimmed = value.trim();
	if (!trimmed || /\s/.test(trimmed))
		throw new Error(`delegate's \`${name}\` must be a non-empty token without spaces`);
	if (name === "provider" && trimmed.includes(":"))
		throw new Error("delegate's `provider` must be a provider name without `:model`; pass `model` separately");
	return trimmed;
}

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

export async function serveMcp(runDir: string, childId?: string): Promise<number> {
	if (childId !== undefined && !isChildId(childId)) throw new Error("invalid child ID");
	const transcript = childId ? childPaths(runDir, childId).transcript : runPaths(runDir).transcript;
	const manifest = runPaths(runDir).manifest;
	const agents = listAgents()
		.filter(agent => agent.available)
		.map(agent => agent.name);
	const server = new Server({ name: "pirex", version: VERSION }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [
			displayTool,
			sendMessageTool,
			agentsTool,
			{
				name: "delegate",
				description:
					"Use name and task to start a child, or child_id with provider, model, and/or effort alone to switch an open " +
					"child's model or effort even after result delivery. A switch reports applied or queued until work ends, " +
					"without sending a prompt. " +
					"A new child works on a self-contained task, in its own terminal pane in your workspace by default, where a person can " +
					"watch and steer it. Returns at once with the child's ID; the child's result arrives later as a message from Pirex. " +
					"Delegate independent tasks together. Use worktree: true for parallel edits that need isolation.",
				inputSchema: {
					type: "object",
					properties: {
						name: {
							type: "string",
							description: "Give each new pane a distinct 2–4 word task name, e.g. Login tests (up to 32 characters).",
						},
						worktree: {
							type: "boolean",
							description:
								"Start a new child in an isolated Git worktree on its own branch from your current HEAD. Uncommitted changes are excluded.",
						},
						task: { type: "string", description: "Required for a new child. Complete, self-contained instruction" },
						child_id: {
							type: "string",
							description:
								"Existing child ID for a model/effort switch. Supply only child_id with provider, model, and/or effort.",
						},
						provider: {
							type: "string",
							description:
								`Optional provider name (available: ${agents.join(", ")}). ` +
								"Omit for the default child provider, or with child_id to keep the child's current provider.",
						},
						model: {
							type: "string",
							description:
								"Optional model ID for the provider (e.g. gemini-4-neon, gpt-6-luna). " +
								"Pass effort separately instead of appending an effort suffix to model.",
						},
						effort: {
							type: "string",
							description: "Optional reasoning/thinking effort level for the model (e.g. low, medium, high).",
						},
						attachments: {
							type: "array",
							items: { type: "string" },
							description:
								"Optional files for the child, sent with the task (images as images): paths, absolute or relative to the " +
								"workspace, such as the paths Pirex gave for the user's attachments. At most 10, each up to 20 MB.",
						},
					},
				},
			},
			{
				name: "children",
				description: "List your direct children and whether each is still working.",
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

	server.setRequestHandler(CallToolRequestSchema, async request => {
		const args = request.params.arguments ?? {};
		const from = childId ?? PARENT;
		const run = requireRecord(Records.run, manifest);
		const workspace = callerWorkspace(runDir, run, from);
		if (request.params.name === "display") {
			try {
				postDisplay(transcript, runDir, run, args, workspace);
				return text("Displayed in the conversation.");
			} catch (error) {
				return text("Display failed: " + errorMessage(error), true);
			}
		}
		if (request.params.name === "send_message") {
			const to = typeof args["to"] === "string" ? args["to"].trim() : "";
			const body = typeof args["text"] === "string" ? args["text"] : "";
			const attachments = pathList(args["attachments"]);
			if (!attachments) return text("send_message's `attachments` is a list of file paths. Nothing was sent.", true);
			let id: string;
			try {
				id = sendMessage(runDir, run, { workspace, from, to, text: body, attachments }).id;
			} catch (error) {
				appendEvent(runPaths(runDir).events, {
					at: new Date().toISOString(),
					type: "message_refused",
					from,
					to,
					reason: errorMessage(error),
					...(error instanceof MessageError && error.limit ? { limit: error.limit } : {}),
				});
				return text(`Message refused: ${errorMessage(error)}. Nothing was sent.`, true);
			}
			let note = "The message is in the recipient's inbox.";
			try {
				note = deliveryNote(runDir, to);
			} catch {
				// A status probe cannot undo a send.
			}
			return text(`Sent to ${to} (${id}). ${note} Carry on or end your turn. Replies arrive as [Pirex] messages.`);
		}
		if (request.params.name === "agents") {
			const open = (address: string) => (isOpen(runDir, address) ? "pane open" : "pane closed");
			const states = listChildren(runDir);
			const owner = states.find(state => state.child.childId === from)?.child.parentId ?? PARENT;
			const lines: string[] = [];
			if (childId) {
				const rootAgent = agentOf(runDir, PARENT);
				lines.push(
					`parent${rootAgent ? ` [${rootAgent}]` : ""} — ${owner === PARENT ? "the coordinator that delegated your task" : "run coordinator"} (${open(PARENT)})`,
				);
			}
			for (const state of states) {
				const id = state.child.childId;
				if (id === from) continue;
				const parent = state.child.parentId ?? PARENT;
				const relation =
					id === owner
						? "your parent"
						: parent === from
							? "your child"
							: parent === owner
								? "sibling"
								: `child of ${parent}`;
				lines.push(`${describeChild(state, currentChoice(runDir, state.child))} (${open(id)}) — ${relation}`);
			}
			return text(lines.join("\n") || "No other agents yet.");
		}
		switch (request.params.name) {
			case "delegate": {
				// Presence selects the existing-child form even for malformed IDs. Never fall through to createChild.
				const worktree = args["worktree"];
				if (worktree !== undefined && typeof worktree !== "boolean")
					return text("delegate's `worktree` must be a boolean. Nothing was started.", true);
				if ("child_id" in args) {
					if (worktree !== undefined) return text("Cannot use `worktree` with `child_id`.", true);
					try {
						return text(await switchChildModel(runDir, args, from));
					} catch (error) {
						return text("Model switch failed: " + errorMessage(error), true);
					}
				}
				if ("agent" in args) {
					return text(
						"delegate accepts `provider`, `model`, and `effort` instead of `agent`. Nothing was started.",
						true,
					);
				}
				// Agents used to Agent-style tools sometimes say `prompt`; take it as the task.
				const given = [args["task"], args["prompt"]].find(value => typeof value === "string" && value.trim());
				const task = typeof given === "string" ? given.trim() : "";
				let provider: string | undefined;
				let model: string | undefined;
				let effort: string | undefined;
				try {
					provider = optionalToken("provider", args["provider"]);
					model = optionalToken("model", args["model"]);
					effort = optionalToken("effort", args["effort"]);
				} catch (error) {
					return text(`${errorMessage(error)}. Nothing was started.`, true);
				}
				const attachments = pathList(args["attachments"]);
				if (!attachments) return text("delegate's `attachments` is a list of file paths. Nothing was started.", true);
				if (!task) {
					const keys = Object.keys(args).join(", ") || "none";
					return text(
						`delegate needs \`task\`: the complete, self-contained instruction for the child (got: ${keys}). Nothing was started.`,
						true,
					);
				}
				try {
					const child = createChild(runDir, run, {
						workspace,
						worktree: worktree ?? false,
						parentId: from,
						name: typeof args["name"] === "string" ? args["name"] : undefined,
						task,
						provider,
						model,
						effort,
						attachments,
					});
					const files = child.attachments?.length
						? ` with ${child.attachments.length} attachment${child.attachments.length === 1 ? "" : "s"}`
						: "";
					const checkout = child.worktree ? ` Worktree ${child.worktree.path} on branch ${child.worktree.branch}.` : "";
					const chosen = `${child.agent}${child.effort ? ` · ${child.effort}` : ""}`;
					return text(
						`Delegated to ${child.childId}${child.name ? ` · ${child.name}` : ""} (${chosen})${files}.${checkout} It opens in its own pane and works there; its result will ` +
							"arrive as a message from Pirex when it finishes. Don't wait or poll for it: carry on, or end your turn.",
					);
				} catch (error) {
					// A model without a provider is for the default provider: never record the model as an agent name.
					const requested = provider || model ? `${provider ?? "(default)"}${model ? `:${model}` : ""}` : null;
					appendEvent(runPaths(runDir).events, {
						at: new Date().toISOString(),
						type: "delegation_refused",
						agent: requested,
						reason: errorMessage(error),
					});
					return text(`Delegation refused: ${errorMessage(error)}. Nothing was started.`, true);
				}
			}
			case "children": {
				const states = listChildren(runDir, from);
				const usage = `Usage: ${describeChildUsage(childUsage(states))}.`;
				return text(
					states.length
						? [...states.map(state => describeChild(state, currentChoice(runDir, state.child))), usage].join("\n")
						: `No children yet. ${usage}`,
				);
			}
			case "cancel_child": {
				const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
				// Always one child: with no ID, cancelChildren would stop them all.
				if (!isChildId(id))
					return text(
						`cancel_child needs \`child_id\`, a child ID such as c-1a2b3c4d5e (got: ${JSON.stringify(id)}). Nothing was cancelled.`,
						true,
					);
				const asked = cancelChildren(runDir, id, "parent", from);
				return text(
					asked.length ? `Asked ${id} to stop.` : `${id} is not one of your working children.`,
					!asked.length,
				);
			}
			default:
				return text(`unknown tool ${request.params.name}`, true);
		}
	});

	const transport = new StdioServerTransport();
	await server.connect(transport);
	await new Promise<void>(resolve => {
		transport.onclose = () => resolve();
		process.stdin.once("end", () => resolve());
	});
	return 0;
}
