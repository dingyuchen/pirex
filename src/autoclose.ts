// Automatic closure of completed delegated subagents.
//
// Once an original supervisor-launched worker's delegated result reaches the parent (`delivered.json`), it closes
// itself and its Pirex-owned Rex pane automatically, preserving the saved session, transcript, attachments, and result
// so the conversation can be reopened anytime via `/lineage` or `pirex attach`.
//
// Safety: autoclose never closes a reopened conversation (`attach` / `/lineage`), an active or user-initiated
// follow-up, pending work or inbox messages, an unsent composer draft or open UI interaction, a remote model switch
// in flight, or an unrelated user shell. Because it only arms after both `result.json` and `delivered.json` exist on
// disk, the parent's supervisor has already settled and will not relaunch the worker.
import path from "node:path";
import { hasPendingModelRequest } from "./child-model.js";
import { hasOutstandingChildren } from "./children.js";
import type { Conversation } from "./conversation.js";
import { Records, type StoreOwner } from "./domain.js";
import { readRecordLenient, writeJsonAtomic } from "./fsutil.js";
import { childPaths } from "./layout.js";
import { readInbox } from "./messages.js";
import { readVersionedLenient, VERSIONED } from "./migrate.js";

/** Per-launch marker consumed by `pane.ts` so the wrapper exits cleanly (closing its Rex pane) instead of exec'ing `$SHELL`. */
export const launchCloseMarkerPath = (childDir: string, launch: number): string =>
	path.join(childDir, `launch-${launch}.close`);

/** Signal `pane.ts` for `launch` to exit and close its owned Rex pane instead of dropping into a shell. */
export function markLaunchClose(childDir: string, launch: number): void {
	writeJsonAtomic(launchCloseMarkerPath(childDir, launch), {
		at: new Date().toISOString(),
		pid: process.pid,
		reason: "autoclose",
	});
}

/**
 * Only an interactive original supervisor-launched worker whose delegated task had not already finished before startup
 * is eligible to auto-close. Reopened conversations (`pirex attach`, `/lineage`) have `launchArg === undefined` and
 * never auto-close.
 */
export function isEligibleForAutoClose({
	interactive,
	launchArg,
	taskDoneAtStart,
}: {
	readonly interactive: boolean;
	readonly launchArg: number | undefined;
	readonly taskDoneAtStart: boolean;
}): boolean {
	return interactive && launchArg !== undefined && !taskDoneAtStart;
}

export type AutoCloseBlocker =
	| "not_eligible"
	| "disarmed"
	| "task_pending"
	| "no_result"
	| "not_delivered"
	| "worker_missing"
	| "conversation_busy"
	| "approvals_pending"
	| "children_pending"
	| "inbox_pending"
	| "inbox_unanswered"
	| "model_request_pending"
	| "ui_interaction";

export type AutoCloseCheckInput = {
	readonly eligible: boolean;
	readonly disarmed: boolean;
	readonly taskPending: boolean;
	readonly hasResult: boolean;
	readonly deliveredStatus: string | undefined;
	readonly conversationBusy: boolean;
	readonly pendingApprovals: number;
	readonly childrenPending?: boolean;
	readonly inboxPending: number;
	readonly inboxUnanswered: number;
	readonly modelRequestPending: boolean;
	readonly uiInteraction: boolean;
};

export type AutoCloseDecision =
	| { readonly shouldClose: true }
	| { readonly shouldClose: false; readonly blockers: readonly AutoCloseBlocker[] };

/** Pure safety predicate deciding whether a worker may auto-close right now. */
export function evaluateAutoClose(input: AutoCloseCheckInput): AutoCloseDecision {
	const blockers: AutoCloseBlocker[] = [];
	if (!input.eligible) blockers.push("not_eligible");
	if (input.disarmed) blockers.push("disarmed");
	if (input.taskPending) blockers.push("task_pending");
	if (!input.hasResult) blockers.push("no_result");
	if (input.deliveredStatus === undefined) blockers.push("not_delivered");
	else if (input.deliveredStatus === "worker_missing") blockers.push("worker_missing");
	if (input.conversationBusy) blockers.push("conversation_busy");
	if (input.pendingApprovals > 0) blockers.push("approvals_pending");
	if (input.childrenPending) blockers.push("children_pending");
	if (input.inboxPending > 0) blockers.push("inbox_pending");
	if (input.inboxUnanswered > 0) blockers.push("inbox_unanswered");
	if (input.modelRequestPending) blockers.push("model_request_pending");
	if (input.uiInteraction) blockers.push("ui_interaction");
	return blockers.length === 0 ? { shouldClose: true } : { shouldClose: false, blockers };
}

/** Count undelivered inbox items and delivered `message` items whose reply turn has not yet finished. */
export function inspectChildInbox(inboxDir: string): { readonly pending: number; readonly unanswered: number } {
	const items = readInbox(inboxDir);
	let pending = 0;
	let unanswered = 0;
	for (const item of items) {
		if (!item.delivered) pending++;
		if (item.message.kind === "message" && !item.answered) unanswered++;
	}
	return { pending, unanswered };
}

export type SubagentAutoCloserOptions = {
	readonly runDir: string;
	readonly childId: string;
	readonly owner: StoreOwner;
	readonly conversation: Pick<Conversation, "busy" | "approvals" | "on">;
	readonly eligible: boolean;
	readonly isTaskPending: () => boolean;
	readonly hasUiInteraction: () => boolean;
	readonly isStopping?: (() => boolean) | undefined;
	readonly onAutoClose: () => void;
	readonly log?: ((line: string) => void) | undefined;
	/** Polling interval for delivery and safety checks (default 150 ms). */
	readonly pollMs?: number | undefined;
	/** Consecutive clean checks required before closing, guarding against transient state transitions (default 2). */
	readonly settleTicks?: number | undefined;
	/** Extra quiet period after an active UI interaction (draft, tray, picker) clears before closing (default 1500 ms). */
	readonly interactionGraceMs?: number | undefined;
	/** Clock override for deterministic tests. */
	readonly now?: (() => number) | undefined;
};

/**
 * Watches a delegated child worker and triggers `onAutoClose` once the delegated result has been delivered to the
 * parent and no local interaction, follow-up, or pending message holds the pane open.
 */
export class SubagentAutoCloser {
	readonly #options: SubagentAutoCloserOptions;
	readonly #paths: ReturnType<typeof childPaths>;
	readonly #pollMs: number;
	readonly #settleTicks: number;
	readonly #interactionGraceMs: number;
	readonly #now: () => number;
	#contextStart: number | undefined;
	#timer: NodeJS.Timeout | undefined;
	#offConversation: (() => void) | undefined;
	#cleanTicks = 0;
	#lastUiInteractionAt: number | undefined;
	#disarmed = false;
	#triggered = false;
	#stopped = false;

	constructor(options: SubagentAutoCloserOptions) {
		this.#options = options;
		this.#paths = childPaths(options.runDir, options.childId);
		this.#pollMs = options.pollMs ?? 150;
		this.#settleTicks = Math.max(1, options.settleTicks ?? 2);
		this.#interactionGraceMs = Math.max(0, options.interactionGraceMs ?? 1500);
		this.#now = options.now ?? Date.now;
		this.#contextStart = readVersionedLenient(VERSIONED.session, this.#paths.session)?.contextStart;
	}

	get disarmed(): boolean {
		return this.#disarmed;
	}

	get triggered(): boolean {
		return this.#triggered;
	}

	/** Permanently disable automatic closure for this worker (e.g. operator started a post-result follow-up). */
	disarm(reason?: string): void {
		if (this.#disarmed) return;
		this.#disarmed = true;
		this.#cleanTicks = 0;
		clearInterval(this.#timer);
		this.#timer = undefined;
		if (reason) this.#options.log?.(`autoclose disarmed: ${reason}`);
	}

	/** Start watching for result delivery and safe idle state. No-op when not eligible or already started/stopped. */
	start(): void {
		if (!this.#options.eligible || this.#stopped || this.#disarmed || this.#triggered || this.#timer) return;
		this.#offConversation = this.#options.conversation.on(event => {
			if (this.#stopped || this.#disarmed) return;
			if (event.type === "entry") {
				// Any user message or steer after the delegated task finished means the operator took over for follow-up.
				if (!this.#options.isTaskPending() && (event.entry.kind === "user" || event.entry.kind === "steer")) {
					this.disarm("operator follow-up");
					return;
				}
				if (event.entry.kind === "busy") this.#cleanTicks = 0;
			} else if (event.type === "session") {
				// `/new` advances `contextStart` on session.json; treat a post-task reset as operator takeover.
				const nextStart = readVersionedLenient(VERSIONED.session, this.#paths.session)?.contextStart;
				if (!this.#options.isTaskPending() && nextStart !== this.#contextStart) {
					this.#contextStart = nextStart;
					this.disarm("new session started");
					return;
				}
				this.#contextStart = nextStart;
				this.#cleanTicks = 0;
			} else if (event.type === "approval") {
				this.#cleanTicks = 0;
			}
		});
		this.#timer = setInterval(() => this.tick(), this.#pollMs);
		this.#timer.unref();
		this.tick();
	}

	/** Stop watching and release listeners/timers. Idempotent. */
	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#offConversation?.();
		this.#offConversation = undefined;
	}

	/** Snapshot the current autoclose safety evaluation (useful for tests and diagnostics). */
	evaluate(): AutoCloseDecision {
		const result = readVersionedLenient(VERSIONED.childResult, this.#paths.result);
		const delivered = readRecordLenient(Records.delivered, this.#paths.delivered);
		const inbox = inspectChildInbox(this.#paths.inbox);
		return evaluateAutoClose({
			eligible: this.#options.eligible,
			disarmed: this.#disarmed,
			taskPending: this.#options.isTaskPending(),
			hasResult: result !== undefined,
			deliveredStatus: delivered?.status,
			conversationBusy: this.#options.conversation.busy,
			pendingApprovals: this.#options.conversation.approvals.length,
			childrenPending: hasOutstandingChildren(this.#options.runDir, this.#options.childId),
			inboxPending: inbox.pending,
			inboxUnanswered: inbox.unanswered,
			modelRequestPending: hasPendingModelRequest(this.#paths.dir, this.#options.owner),
			uiInteraction: this.#options.hasUiInteraction(),
		});
	}

	/** Run one poll cycle; triggers `onAutoClose` once the required consecutive clean checks pass. */
	tick(): void {
		if (this.#stopped || this.#disarmed || this.#triggered || this.#options.isStopping?.()) {
			this.#cleanTicks = 0;
			return;
		}
		if (this.#options.hasUiInteraction()) {
			this.#lastUiInteractionAt = this.#now();
			this.#cleanTicks = 0;
			return;
		}
		const decision = this.evaluate();
		if (!decision.shouldClose) {
			this.#cleanTicks = 0;
			return;
		}
		if (this.#lastUiInteractionAt !== undefined && this.#now() - this.#lastUiInteractionAt < this.#interactionGraceMs) {
			this.#cleanTicks = 0;
			return;
		}
		this.#cleanTicks++;
		if (this.#cleanTicks < this.#settleTicks) return;

		// Final synchronous re-check immediately before committing to close.
		if (this.#stopped || this.#disarmed || this.#options.isStopping?.() || !this.evaluate().shouldClose) {
			this.#cleanTicks = 0;
			return;
		}
		this.#triggered = true;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#options.log?.("delegated task delivered and idle; auto-closing completed subagent");
		this.#options.onAutoClose();
	}
}
