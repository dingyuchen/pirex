// Pirex host functions run with the calling pane’s workspace and identity.
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import { arr, bool, num, opt, str, oneOf, type Static } from "@earendil-works/pi-schema";
import { modelTarget, switchChildModel } from "./child-model.ts";
import {
	callerWorkspace,
	cancelChildren,
	type ChildState,
	childUsage,
	createChild,
	currentChoice,
	describeChild,
	describeChildUsage,
	isWorking,
	listChildren,
	taskPreview,
} from "./children.ts";
import { postDisplay } from "./display.ts";
import { Records, openObject } from "./domain.ts";
import { terminalTitle } from "./title.ts";
import { createJsonExclusive, appendEvent, errorMessage, requireRecord } from "./fsutil.ts";
import { childPaths, isChildId, runPaths } from "./layout.ts";
import { agentOf, deliveryNote, isOpen, MessageError, PARENT, sendMessage } from "./messages.ts";

export type PirexToolContext = {
	readonly runDir: string;
	readonly childId?: string | undefined;
};

export type ToolResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly text: string };

// Use the same JSON schemas for the model-visible catalog and the host's return types.
const worktree = openObject({ path: str(), branch: str() });
const identityFields = { name: opt(str()), agent: str(), effort: opt(str()) };
const task = { task: str(), worktree: opt(worktree), summary: str() };
const agentRow = openObject({
	id: str(),
	...identityFields,
	agent: opt(str()),
	relation: str(),
	parentId: opt(str()),
	paneOpen: bool(),
	status: opt(str()),
	working: opt(bool()),
	delivered: opt(bool()),
	...task,
	task: opt(str()),
});
const childRow = openObject({
	child_id: str(),
	...identityFields,
	status: str(),
	working: bool(),
	delivered: bool(),
	cancelRequested: bool(),
	...task,
});
export const outputs = {
	set_title: openObject({ title: str(), message: str() }),
	agents: openObject({ agents: arr(agentRow), text: str() }),
	children: openObject({ children: arr(childRow), usage: openObject({ started: num(), working: num() }), text: str() }),
	delegate: openObject({
		action: oneOf(["delegated", "switched"]),
		child_id: str(),
		...identityFields,
		agent: opt(str()),
		workspace: opt(str()),
		worktree: opt(worktree),
		attachments: opt(num()),
		status: opt(oneOf(["applied", "queued"])),
		message: str(),
	}),
	send_message: openObject({ id: str(), to: str(), paneOpen: opt(bool()), note: str(), message: str() }),
	cancel_child: openObject({ child_id: str(), cancelled: bool(), message: str() }),
	display: openObject({ displayed: bool(), message: str() }),
};
type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
export type WorktreeSummary = Immutable<Static<typeof worktree>>;
export type DisplayData = Immutable<Static<typeof outputs.display> & { displayed: true }>;
export type SendMessageData = Immutable<Static<typeof outputs.send_message>>;
export type CancelChildData = Immutable<Static<typeof outputs.cancel_child> & { cancelled: true }>;
export type AgentRow = Immutable<Static<typeof agentRow>>;
export type ChildRow = Immutable<Static<typeof childRow>>;
export type AgentsData = Immutable<Static<typeof outputs.agents>>;
export type ChildrenData = Immutable<Static<typeof outputs.children>>;

// The catalog presents one signature, but callers can narrow the two results by action.
type Delegate = Static<typeof outputs.delegate>;
type Delegated = Omit<Delegate, "status"> & Required<Pick<Delegate, "agent" | "workspace" | "attachments">>;
type Switched = Required<Pick<Delegate, "child_id" | "message" | "status">>;
export type DelegateData = Immutable<(Delegated & { action: "delegated" }) | (Switched & { action: "switched" })>;

/** The paths in a tool's `attachments` argument, or undefined when it is not a list of paths. */
function pathList(value: unknown): string[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const paths = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
	return paths.length === value.length ? paths : undefined;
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

export function runSetTitle(
	runDir: string,
	args: Record<string, unknown>,
): ToolResult<Static<typeof outputs.set_title>> {
	const title = typeof args["title"] === "string" ? terminalTitle(args["title"]) : "";
	if (!title) return { ok: false, text: "Provide a non-empty terminal title." };
	if (!createJsonExclusive(runPaths(runDir).title, title))
		return { ok: false, text: "This session already has a terminal title." };
	return { ok: true, data: { title, message: "Terminal title set." } };
}

export function runDisplay(ctx: PirexToolContext, args: Record<string, unknown>): ToolResult<DisplayData> {
	const { transcript, run, workspace } = resolveCall(ctx);
	const display = attempt(() => postDisplay(transcript, ctx.runDir, run, args, workspace));
	if (Result.isFailure(display)) return { ok: false, text: "Display failed: " + errorMessage(display.failure) };
	return { ok: true, data: { displayed: true, message: "Displayed in the conversation." } };
}

export function runSendMessage(ctx: PirexToolContext, args: Record<string, unknown>): ToolResult<SendMessageData> {
	const { from, run, workspace } = resolveCall(ctx);
	const to = typeof args["to"] === "string" ? args["to"].trim() : "";
	const body = typeof args["text"] === "string" ? args["text"] : "";
	const attachments = pathList(args["attachments"]);
	if (!attachments)
		return { ok: false, text: "send_message's `attachments` is a list of file paths. Nothing was sent." };
	const sent = attempt(() => sendMessage(ctx.runDir, run, { workspace, from, to, text: body, attachments }).id);
	if (Result.isFailure(sent)) {
		const error = sent.failure;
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
	const id = sent.success;
	let note = "The message is in the recipient's inbox.";
	let paneOpen: boolean | undefined;
	// A status probe cannot undo a send.
	attempt(() => {
		paneOpen = isOpen(ctx.runDir, to);
		note = deliveryNote(ctx.runDir, to);
	});
	const message = `Sent to ${to} (${id}). ${note} Carry on or end your turn. Replies arrive as [Pirex] messages.`;
	return { ok: true, data: { id, to, ...(paneOpen === undefined ? {} : { paneOpen }), note, message } };
}

function identity(child: ChildState["child"], { agent, effort }: ReturnType<typeof currentChoice> = child) {
	return { ...(child.name ? { name: child.name } : {}), agent, ...(effort ? { effort } : {}) };
}

function statusFields(state: ChildState) {
	return { status: childStatus(state), working: isWorking(state), delivered: state.delivered };
}

function taskFields({ task, worktree }: ChildState["child"]) {
	return {
		task: taskPreview(task),
		...(worktree ? { worktree: { path: worktree.path, branch: worktree.branch } } : {}),
	};
}

export function runAgents(ctx: PirexToolContext): ToolResult<AgentsData> {
	const { from } = resolveCall(ctx);
	const openLabel = (paneOpen: boolean) => (paneOpen ? "pane open" : "pane closed");
	const states = listChildren(ctx.runDir);
	const owner = states.find(state => state.child.childId === from)?.child.parentId ?? PARENT;
	const rows: AgentRow[] = [];
	if (ctx.childId) {
		const rootAgent = agentOf(ctx.runDir, PARENT);
		const paneOpen = isOpen(ctx.runDir, PARENT);
		const relation = owner === PARENT ? "the coordinator that delegated your task" : "run coordinator";
		const summary = `parent${rootAgent ? ` [${rootAgent}]` : ""} — ${relation} (${openLabel(paneOpen)})`;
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
		rows.push({
			id,
			...identity(state.child, choice),
			relation,
			parentId: parent,
			paneOpen,
			...statusFields(state),
			...taskFields(state.child),
			summary,
		});
	}
	const text = rows.map(row => row.summary).join("\n") || "No other agents yet.";
	return { ok: true, data: { agents: rows, text } };
}

export const runDelegate = Effect.fnUntraced(function* (
	ctx: PirexToolContext,
	args: Record<string, unknown>,
): Effect.fn.Return<ToolResult<DelegateData>, unknown> {
	const { from, run, workspace } = yield* fromSync(() => resolveCall(ctx));
	// Presence selects the existing-child form even for malformed IDs. Never fall through to createChild.
	const worktree = args["worktree"];
	if (worktree !== undefined && typeof worktree !== "boolean")
		return { ok: false, text: "delegate's `worktree` must be a boolean. Nothing was started." };
	if ("child_id" in args) {
		if (worktree !== undefined) return { ok: false, text: "Cannot use `worktree` with `child_id`." };
		const switched = yield* Effect.result(switchChildModel(ctx.runDir, args, from));
		if (Result.isFailure(switched))
			return { ok: false, text: "Model switch failed: " + errorMessage(switched.failure) };
		const { message, status } = switched.success;
		const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
		return { ok: true, data: { action: "switched", child_id: id, status, message } };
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
	const parsed = yield* Effect.result(fromSync(() => modelTarget(args, "delegate")));
	if (Result.isFailure(parsed)) return { ok: false, text: `${errorMessage(parsed.failure)}. Nothing was started.` };
	const target = parsed.success;
	const { provider, model } = target;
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
	const delegated = yield* Effect.result(
		fromSync((): ToolResult<DelegateData> => {
			const child = createChild(ctx.runDir, run, {
				workspace,
				worktree: worktree ?? false,
				parentId: from,
				name: typeof args["name"] === "string" ? args["name"] : undefined,
				task,
				...target,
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
					...identity(child),
					workspace: child.workspace,
					...(child.worktree ? { worktree: { path: child.worktree.path, branch: child.worktree.branch } } : {}),
					attachments: child.attachments?.length ?? 0,
					message,
				},
			};
		}),
	);
	if (Result.isSuccess(delegated)) return delegated.success;
	const error = delegated.failure;
	// A model without a provider is for the default provider: never record the model as an agent name.
	const requested = provider || model ? `${provider ?? "(default)"}${model ? `:${model}` : ""}` : null;
	appendEvent(runPaths(ctx.runDir).events, {
		at: new Date().toISOString(),
		type: "delegation_refused",
		agent: requested,
		reason: errorMessage(error),
	});
	return { ok: false, text: `Delegation refused: ${errorMessage(error)}. Nothing was started.` };
});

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
			...identity(state.child, choice),
			...statusFields(state),
			cancelRequested: state.cancelRequested,
			...taskFields(state.child),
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
