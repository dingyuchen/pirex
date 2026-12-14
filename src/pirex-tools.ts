// Pirex host functions run with the calling pane’s workspace and identity.
import { switchChildModel } from "./child-model.js";
import {
	callerWorkspace,
	cancelChildren,
	type ChildState,
	childUsage,
	createChild,
	currentChoice,
	describeChild,
	describeChildUsage,
	listChildren,
	taskPreview,
} from "./children.js";
import { postDisplay } from "./display.js";
import { Records } from "./domain.js";
import { appendEvent, errorMessage, requireRecord } from "./fsutil.js";
import { childPaths, isChildId, runPaths } from "./layout.js";
import { agentOf, deliveryNote, isOpen, MessageError, PARENT, sendMessage } from "./messages.js";

export type PirexToolContext = {
	readonly runDir: string;
	readonly childId?: string | undefined;
};

export type ToolResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly text: string };

export type WorktreeSummary = {
	readonly path: string;
	readonly branch: string;
};

export type DisplayData = {
	readonly displayed: true;
	readonly message: string;
};

export type SendMessageData = {
	readonly id: string;
	readonly to: string;
	readonly paneOpen?: boolean;
	readonly note: string;
	readonly message: string;
};

export type AgentRow = {
	readonly id: string;
	readonly name?: string;
	readonly agent?: string;
	readonly effort?: string;
	readonly relation: string;
	readonly parentId?: string;
	readonly paneOpen: boolean;
	readonly status?: string;
	readonly working?: boolean;
	readonly delivered?: boolean;
	readonly task?: string;
	readonly worktree?: WorktreeSummary;
	readonly summary: string;
};

export type AgentsData = {
	readonly agents: readonly AgentRow[];
	readonly text: string;
};

export type DelegateData =
	| {
			readonly action: "delegated";
			readonly child_id: string;
			readonly name?: string;
			readonly agent: string;
			readonly effort?: string;
			readonly workspace: string;
			readonly worktree?: WorktreeSummary;
			readonly attachments: number;
			readonly message: string;
	  }
	| {
			readonly action: "switched";
			readonly child_id: string;
			readonly status: "applied" | "queued";
			readonly message: string;
	  };

export type ChildRow = {
	readonly child_id: string;
	readonly name?: string;
	readonly agent: string;
	readonly effort?: string;
	readonly status: string;
	readonly working: boolean;
	readonly delivered: boolean;
	readonly cancelRequested: boolean;
	readonly task: string;
	readonly worktree?: WorktreeSummary;
	readonly summary: string;
};

export type ChildrenData = {
	readonly children: readonly ChildRow[];
	readonly usage: { readonly started: number; readonly working: number };
	readonly text: string;
};

export type CancelChildData = {
	readonly child_id: string;
	readonly cancelled: true;
	readonly message: string;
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

function childStatus(state: ChildState): string {
	if (state.result) return state.result.status;
	if (state.delivered) return "worker_missing";
	if (state.cancelRequested) return "cancelling";
	if (state.usageWait) return "usage_wait";
	return "working";
}

function resolveCall(ctx: PirexToolContext) {
	const from = ctx.childId ?? PARENT;
	const transcript = ctx.childId ? childPaths(ctx.runDir, ctx.childId).transcript : runPaths(ctx.runDir).transcript;
	const run = requireRecord(Records.run, runPaths(ctx.runDir).manifest);
	const workspace = callerWorkspace(ctx.runDir, run, from);
	return { from, transcript, run, workspace };
}

export function runDisplay(ctx: PirexToolContext, args: Record<string, unknown>): ToolResult<DisplayData> {
	const { transcript, run, workspace } = resolveCall(ctx);
	try {
		postDisplay(transcript, ctx.runDir, run, args, workspace);
		const message = "Displayed in the conversation.";
		return { ok: true, data: { displayed: true, message } };
	} catch (error) {
		return { ok: false, text: "Display failed: " + errorMessage(error) };
	}
}

export function runSendMessage(ctx: PirexToolContext, args: Record<string, unknown>): ToolResult<SendMessageData> {
	const { from, run, workspace } = resolveCall(ctx);
	const to = typeof args["to"] === "string" ? args["to"].trim() : "";
	const body = typeof args["text"] === "string" ? args["text"] : "";
	const attachments = pathList(args["attachments"]);
	if (!attachments)
		return { ok: false, text: "send_message's `attachments` is a list of file paths. Nothing was sent." };
	let id: string;
	try {
		id = sendMessage(ctx.runDir, run, { workspace, from, to, text: body, attachments }).id;
	} catch (error) {
		appendEvent(runPaths(ctx.runDir).events, {
			at: new Date().toISOString(),
			type: "message_refused",
			from,
			to,
			reason: errorMessage(error),
			...(error instanceof MessageError && error.limit ? { limit: error.limit } : {}),
		});
		return { ok: false, text: `Message refused: ${errorMessage(error)}. Nothing was sent.` };
	}
	let note = "The message is in the recipient's inbox.";
	let paneOpen: boolean | undefined;
	try {
		paneOpen = isOpen(ctx.runDir, to);
		note = deliveryNote(ctx.runDir, to);
	} catch {
		// A status probe cannot undo a send.
	}
	const message = `Sent to ${to} (${id}). ${note} Carry on or end your turn. Replies arrive as [Pirex] messages.`;
	return {
		ok: true,
		data: {
			id,
			to,
			...(paneOpen === undefined ? {} : { paneOpen }),
			note,
			message,
		},
	};
}

export function runAgents(ctx: PirexToolContext): ToolResult<AgentsData> {
	const { from } = resolveCall(ctx);
	const openLabel = (paneOpen: boolean) => (paneOpen ? "pane open" : "pane closed");
	const states = listChildren(ctx.runDir);
	const owner = states.find(state => state.child.childId === from)?.child.parentId ?? PARENT;
	const lines: string[] = [];
	const rows: AgentRow[] = [];
	if (ctx.childId) {
		const rootAgent = agentOf(ctx.runDir, PARENT);
		const paneOpen = isOpen(ctx.runDir, PARENT);
		const relation = owner === PARENT ? "the coordinator that delegated your task" : "run coordinator";
		const summary = `parent${rootAgent ? ` [${rootAgent}]` : ""} — ${relation} (${openLabel(paneOpen)})`;
		lines.push(summary);
		rows.push({
			id: PARENT,
			...(rootAgent ? { agent: rootAgent } : {}),
			relation,
			paneOpen,
			summary,
		});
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
		const choice = currentChoice(ctx.runDir, state.child);
		const paneOpen = isOpen(ctx.runDir, id);
		const summary = `${describeChild(state, choice)} (${openLabel(paneOpen)}) — ${relation}`;
		lines.push(summary);
		rows.push({
			id,
			...(state.child.name ? { name: state.child.name } : {}),
			agent: choice.agent,
			...(choice.effort ? { effort: choice.effort } : {}),
			relation,
			parentId: parent,
			paneOpen,
			status: childStatus(state),
			working: !state.result && !state.delivered,
			delivered: state.delivered,
			task: taskPreview(state.child.task),
			...(state.child.worktree
				? { worktree: { path: state.child.worktree.path, branch: state.child.worktree.branch } }
				: {}),
			summary,
		});
	}
	const text = lines.join("\n") || "No other agents yet.";
	return { ok: true, data: { agents: rows, text } };
}

export async function runDelegate(
	ctx: PirexToolContext,
	args: Record<string, unknown>,
): Promise<ToolResult<DelegateData>> {
	const { from, run, workspace } = resolveCall(ctx);
	// Presence selects the existing-child form even for malformed IDs. Never fall through to createChild.
	const worktree = args["worktree"];
	if (worktree !== undefined && typeof worktree !== "boolean")
		return { ok: false, text: "delegate's `worktree` must be a boolean. Nothing was started." };
	if ("child_id" in args) {
		if (worktree !== undefined) return { ok: false, text: "Cannot use `worktree` with `child_id`." };
		try {
			const { message, status } = await switchChildModel(ctx.runDir, args, from);
			const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
			return {
				ok: true,
				data: {
					action: "switched",
					child_id: id,
					status,
					message,
				},
			};
		} catch (error) {
			return { ok: false, text: "Model switch failed: " + errorMessage(error) };
		}
	}
	if ("agent" in args) {
		return {
			ok: false,
			text: "delegate accepts `provider`, `model`, and `effort` instead of `agent`. Nothing was started.",
		};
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
		return { ok: false, text: `${errorMessage(error)}. Nothing was started.` };
	}
	const attachments = pathList(args["attachments"]);
	if (!attachments)
		return { ok: false, text: "delegate's `attachments` is a list of file paths. Nothing was started." };
	if (!task) {
		const keys = Object.keys(args).join(", ") || "none";
		return {
			ok: false,
			text: `delegate needs \`task\`: the complete, self-contained instruction for the child (got: ${keys}). Nothing was started.`,
		};
	}
	try {
		const child = createChild(ctx.runDir, run, {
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
		const message =
			`Delegated to ${child.childId}${child.name ? ` · ${child.name}` : ""} (${chosen})${files}.${checkout} It opens in its own pane and works there; its result will ` +
			"arrive as a message from Pirex when it finishes. Don't wait or poll for it: carry on, or end your turn.";
		return {
			ok: true,
			data: {
				action: "delegated",
				child_id: child.childId,
				...(child.name ? { name: child.name } : {}),
				agent: child.agent,
				...(child.effort ? { effort: child.effort } : {}),
				workspace: child.workspace,
				...(child.worktree ? { worktree: { path: child.worktree.path, branch: child.worktree.branch } } : {}),
				attachments: child.attachments?.length ?? 0,
				message,
			},
		};
	} catch (error) {
		// A model without a provider is for the default provider: never record the model as an agent name.
		const requested = provider || model ? `${provider ?? "(default)"}${model ? `:${model}` : ""}` : null;
		appendEvent(runPaths(ctx.runDir).events, {
			at: new Date().toISOString(),
			type: "delegation_refused",
			agent: requested,
			reason: errorMessage(error),
		});
		return { ok: false, text: `Delegation refused: ${errorMessage(error)}. Nothing was started.` };
	}
}

export function runChildren(ctx: PirexToolContext): ToolResult<ChildrenData> {
	const { from } = resolveCall(ctx);
	const states = listChildren(ctx.runDir, from);
	const usage = childUsage(states);
	const usageLine = `Usage: ${describeChildUsage(usage)}.`;
	const rows: ChildRow[] = states.map(state => {
		const choice = currentChoice(ctx.runDir, state.child);
		const summary = describeChild(state, choice);
		return {
			child_id: state.child.childId,
			...(state.child.name ? { name: state.child.name } : {}),
			agent: choice.agent,
			...(choice.effort ? { effort: choice.effort } : {}),
			status: childStatus(state),
			working: !state.result && !state.delivered,
			delivered: state.delivered,
			cancelRequested: state.cancelRequested,
			task: taskPreview(state.child.task),
			...(state.child.worktree
				? { worktree: { path: state.child.worktree.path, branch: state.child.worktree.branch } }
				: {}),
			summary,
		};
	});
	const text = states.length
		? [...rows.map(row => row.summary), usageLine].join("\n")
		: `No children yet. ${usageLine}`;
	return { ok: true, data: { children: rows, usage, text } };
}

export function runCancelChild(ctx: PirexToolContext, args: Record<string, unknown>): ToolResult<CancelChildData> {
	const { from } = resolveCall(ctx);
	const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
	// Always one child: with no ID, cancelChildren would stop them all.
	if (!isChildId(id)) {
		return {
			ok: false,
			text: `cancel_child needs \`child_id\`, a child ID such as c-1a2b3c4d5e (got: ${JSON.stringify(id)}). Nothing was cancelled.`,
		};
	}
	const asked = cancelChildren(ctx.runDir, id, "parent", from);
	if (!asked.length) return { ok: false, text: `${id} is not one of your working children.` };
	const message = `Asked ${id} to stop.`;
	return { ok: true, data: { child_id: id, cancelled: true, message } };
}
