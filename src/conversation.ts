// One conversation as Pirex keeps it: an agent session, plus the transcript Pirex records of it.
//
// The runtime (Codex, Claude Code, an ACP agent) keeps the conversation itself. Pirex records what it saw in
// `transcript.jsonl`: what was sent (the task, typed lines, steers, Pirex's own deliveries) and what came back
// (messages, tool calls and their results, notices, busy/idle). A pane that reopens the conversation replays it.
// Live-only detail (tool output as it streams, approval questions) goes to listeners; only the tail of each tool's
// output is kept, on its `tool-done` entry, so another provider can be handed the history (handoff.ts). Each
// approval question ends with an `approval-settled` event: answered, or withdrawn when the work it belongs to ends
// (interrupted, failed, or the session closed) before anyone answered.
//
// Attachments live in `attachments/` beside the transcript: what is sent with a message is imported there first (so
// the transcript refers to Pirex's own copy), and images an agent sends back are stored there as they arrive.
//
// Recovery: a busy period that fails on a transient error (overloaded, 5xx, network) is carried on with bounded
// exponential backoff: Pirex continues the turn on the same session without adding extra prompts to the transcript.
// One that fails on a usage limit whose reset is known *waits* instead of ending: the conversation stays busy,
// `usage-wait.json` records the wait (so a reopened conversation picks it up), and at the reset plus a small jitter
// Pirex continues the turn. `/continue` ends the wait early, `/cancel` disables automatic resume before a second stops
// the work, and a message sent meanwhile goes at once. Only the outcome after recovery ends the busy period for listeners.
import fs from "node:fs";
import { Deferred, Fiber } from "effect";
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import { drainDisplays } from "./display.ts";
export { attachmentsDir } from "./attachments.ts";
import { attachmentsDir, displaySafe, importBytes, importFile, LIMITS } from "./attachments.ts";
import type {
	AgentSession,
	ApprovalRequest,
	Failure,
	IncomingMedia,
	SendOptions,
	TurnOutcome,
} from "./agents/types.ts";
import {
	type ApprovalOutcome,
	type Attachment,
	type EventFields,
	type RunEvent,
	Records,
	type TranscriptEntry,
	type TranscriptKind,
	type UsageWait,
} from "./domain.ts";
import { appendJsonl, errorMessage, readRecordLenient, writeJsonAtomic } from "./fsutil.ts";
import { capOutput, OUTPUT_CAP, withHandoff } from "./handoff.ts";

export type ConversationEvent =
	| { readonly type: "entry"; readonly entry: TranscriptEntry }
	| { readonly type: "tool-output"; readonly id: string; readonly text: string }
	| { readonly type: "approval"; readonly request: ApprovalRequest }
	| { readonly type: "approval-settled"; readonly request: ApprovalRequest; readonly outcome: ApprovalOutcome }
	/** A usage wait or a retry started or ended (see `usageWait` and `retrying`). */
	| { readonly type: "state" }
	/** Another agent session took over (/model). */
	| { readonly type: "session" }
	| { readonly type: "closed" };

/** Context to put before the next prompt, with how it is recorded (a provider handoff). */
export type Prelude = {
	readonly context: string;
	readonly entry: Omit<TranscriptEntry, "at" | "kind" | "text">;
	accept(): void;
};

export type ConversationListener = (event: ConversationEvent) => void;

/** A wait or retry, for the run's event log (the caller adds `at` and, for a child, `childId`). */
export type RecoveryEvent = Readonly<
	EventFields<Extract<RunEvent, { type: "usage_wait_started" | "usage_wait_ended" | "turn_retried" }>>
>;

/** How a conversation recovers from failed work. */
export type RecoveryOptions = {
	/** Where a usage wait is kept while it lasts (`usage-wait.json`); without it a wait does not survive a restart. */
	readonly waitFile?: string | undefined;
	/** Opening a candidate thread must leave queued displays untouched until the switch commits. */
	readonly deferDisplays?: boolean;
	/** Wait for a usage limit's reset and carry on (default true; `--no-auto-resume` turns it off). */
	readonly autoResume?: boolean | undefined;
	/** Retries of a transient failure per busy period (default 3). */
	readonly retries?: number | undefined;
	/** Delay before the first retry; each later one doubles, up to a minute (default 2 s). */
	readonly backoffMs?: number | undefined;
	/** At most this much is added to a reset time, so agents waiting on one account don't all resume at once (default 20 s). */
	readonly jitterMs?: number | undefined;
	readonly event?: ((event: RecoveryEvent) => void) | undefined;
};

/**
 * Minimal continuation cue for harnesses without native promptless turn continuation (`session.continueTurn`).
 * Sent only when continuing an already-accepted turn (or carrying a provider handoff), and omitted from the transcript.
 */
export const CONTINUE_PROMPT = "Continue";

/** Entries Pirex recorded for its own recovery messages (kept for reading older transcripts). */
export const RECOVERY = "recovery";

/** A time to show: `14:05` today, else `Dec 14 14:05`. */
export function resumeLabel(iso: string, now = new Date()): string {
	const date = new Date(iso);
	const time = [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
	return date.toDateString() === now.toDateString()
		? time
		: `${date.toLocaleString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** The longest a single timer may run (setTimeout's limit); longer waits re-arm. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type Held = { readonly text: string; readonly attachments: readonly Attachment[] };

type Wait = {
	readonly record: UsageWait;
	readonly outcome: TurnOutcome;
	timer: NodeJS.Timeout | undefined;
	readonly prompt: Held | undefined;
};

/**
 * Who a message from Pirex comes from, recorded on its transcript entry: the sending agent of the run (`parent` or a
 * child ID) and its agent reference, and `name`, what it is (`message`, `reply` or `result`; messages.ts).
 */
export type SenderMeta = { readonly from?: string; readonly agent?: string; readonly name?: string };

/** How a caller learns whether its message reached the agent (`Conversation.deliver`). */
type Delivery = {
	readonly sent: () => void;
	readonly onTurn?: (outcome: Effect.Effect<TurnOutcome>) => void;
	readonly unsent: (error: unknown) => void;
};

/** A prompt held back until a model change settles (`Conversation.hold`). */
type Deferred = {
	readonly kind: "task" | "user" | "pirex";
	readonly send: () => void;
	/** It will not be sent: `interrupt` cancelled it, or the conversation is `closing`. */
	readonly drop: (error: Error, closing: boolean) => void;
};

export class Conversation {
	#session: AgentSession;
	lastOutcome: TurnOutcome | undefined;
	get session(): AgentSession {
		return this.#session;
	}
	readonly transcript: string;
	/** Where this conversation's attachments are stored. */
	readonly attachments: string;
	#listeners = new Set<ConversationListener>();
	#recorded: TranscriptEntry[] = [];
	#idle = Deferred.makeUnsafe<TurnOutcome>();
	/** Approval questions not yet answered: what listeners were given, and the runtime's own request. */
	#approvals = new Map<ApprovalRequest, ApprovalRequest>();
	#off: () => void;
	#recovery: RecoveryOptions;
	/** A busy period is open: from the first `busy` until the outcome after any recovery. */
	#period = false;
	#retries = 0;
	#retry:
		| { readonly outcome: TurnOutcome; readonly prompt: Held | undefined; readonly timer: NodeJS.Timeout }
		| undefined;
	#wait: Wait | undefined;
	#closed = false;
	#pendingPrelude: Prelude | undefined;
	/** The prompt sent last, until the agent confirms it took it: recovery has to send it again. */
	#unaccepted: Held | undefined;
	/** Records the prompt being sent, at the session's first sign of it. One that could not be sent leaves no entry. */
	#recordPrompt: (() => void) | undefined;
	/** Sessions this conversation gave up, while they close. */
	#retiring = new Set<Fiber.Fiber<void>>();
	/** Apply a provider change queued for the next prompt before preparing that prompt. */
	beforePrompt: (() => void) | undefined;
	/** A change of the session's model in flight (`hold`), and the prompts that wait for it. */
	#held: symbol | undefined;
	#deferred: Deferred[] = [];
	/**
	 * Asked before a prompt starts new work: context owed to this session (a provider handoff), sent inline before the
	 * prompt and recorded as a `handoff` entry. Steers never carry it.
	 */
	prelude: (() => Prelude | undefined) | undefined;

	constructor(session: AgentSession, transcript: string, recovery: RecoveryOptions = {}) {
		this.#session = session;
		this.transcript = transcript;
		this.attachments = attachmentsDir(transcript);
		this.#recovery = recovery;
		this.#off = this.#listen(session);
		if (!recovery.deferDisplays) this.drainDisplays();
	}

	/** The usage wait in progress, if the conversation is paused by a usage limit. */
	get usageWait(): UsageWait | undefined {
		return this.#wait?.record;
	}

	/** Whether a retry after a transient failure is pending. */
	get retrying(): boolean {
		return this.#retry !== undefined;
	}

	/** Keep the UI, idle waiters and child supervisor subscribed across provider changes. */
	replaceSession(session: AgentSession, { reset = false } = {}): void {
		if (reset) {
			this.lastOutcome = undefined;
			this.#pendingPrelude = undefined;
		}
		const old = this.#session;
		this.#off();
		this.#withdrawApprovals();
		this.#session = session;
		this.#off = this.#listen(session);
		this.retire(old);
		this.#emit({ type: "session" });
	}

	/** Close a session that is not, or no longer, this conversation's. `close` waits for it, so no process is left behind. */
	retire(session: AgentSession): Fiber.Fiber<void> {
		const closing = Effect.runFork(session.close());
		this.#retiring.add(closing);
		closing.addObserver(() => this.#retiring.delete(closing));
		return closing;
	}

	drainDisplays(): void {
		const drained = attempt(() => {
			drainDisplays(this.transcript, ({ text, attachments }) => {
				this.record({
					kind: "media",
					display: true,
					...(text ? { text } : {}),
					...(attachments ? { attachments } : {}),
				});
			});
		});
		if (Result.isFailure(drained)) {
			this.#notice("warn", displaySafe(errorMessage(drained.failure), 200));
		}
	}

	#listen(session: AgentSession): () => void {
		const outputs = new Map<string, string>();
		return session.on(event => {
			this.#recordPrompt?.();
			// Drain before completion so a worker includes displayed images in its result.
			if (event.type === "tool-done" || event.type === "message" || event.type === "idle") this.drainDisplays();
			switch (event.type) {
				case "busy":
					// A retry or a resumed wait continues the busy period that is already open.
					if (this.#period) break;
					this.#period = true;
					this.record({ kind: "busy" });
					break;
				case "prompt-accepted": {
					this.#unaccepted = undefined;
					const prelude = this.#pendingPrelude;
					if (!prelude) break;
					this.#pendingPrelude = undefined;
					prelude.accept();
					this.record({ ...prelude.entry, kind: "handoff", text: prelude.context });
					break;
				}
				case "message": {
					const { type, ...message } = event;
					this.record({ kind: type, ...message });
					break;
				}
				case "reasoning":
					this.record({ kind: "reasoning", text: event.text });
					break;
				case "tool":
					this.record({
						kind: "tool",
						id: event.id,
						name: event.name,
						text: event.detail,
						...(event.changedPaths ? { changedPaths: [...event.changedPaths] } : {}),
					});
					break;
				case "tool-done":
					{
						const output = event.output === undefined ? outputs.get(event.id) : capOutput(event.output);
						outputs.delete(event.id);
						this.record({
							kind: "tool-done",
							id: event.id,
							ok: event.ok,
							...(event.detail ? { text: event.detail } : {}),
							...(output ? { output } : {}),
							...(event.changedPaths ? { changedPaths: [...event.changedPaths] } : {}),
						});
					}
					break;
				case "notice":
					this.#notice(event.level, event.text);
					break;
				case "tool-output":
					outputs.set(event.id, capOutput((outputs.get(event.id) ?? "") + event.text, OUTPUT_CAP));
					this.#emit({ type: "tool-output", id: event.id, text: event.text });
					break;
				case "approval":
					this.#ask(event.request);
					break;
				case "media":
					this.#media(event.media, event.toolId);
					break;
				case "idle": {
					this.#pendingPrelude = undefined;
					// Nothing is left to do, so nothing still waits for an answer.
					this.#withdrawApprovals();
					outputs.clear();
					if (!this.#recover(event.outcome)) this.#settle(event.outcome);
					this.#unaccepted = undefined;
					break;
				}
			}
		});
	}

	/** Pass an approval question on; its answer goes back to the runtime once and ends it (`approval-settled`). */
	#ask(original: ApprovalRequest): void {
		const request: ApprovalRequest = {
			...original,
			respond: allow => this.#settleApproval(request, allow ? "allowed" : "declined"),
		};
		this.#approvals.set(request, original);
		this.#emit({ type: "approval", request });
	}

	#settleApproval(request: ApprovalRequest, outcome: ApprovalOutcome): void {
		const original = this.#approvals.get(request);
		if (!original) return;
		this.#approvals.delete(request);
		original.respond(outcome === "allowed");
		this.#emit({ type: "approval-settled", request, outcome });
	}

	/** Decline every unanswered question: the work that asked has ended or is being stopped. */
	#withdrawApprovals(): void {
		// Settling an approval calls listeners that may change the pending requests.
		for (const request of this.approvals) this.#settleApproval(request, "cancelled");
	}

	/** The approval questions waiting for an answer, oldest first. */
	get approvals(): readonly ApprovalRequest[] {
		return [...this.#approvals.keys()];
	}

	/**
	 * Busy while the agent works, while Pirex waits to retry or for a usage reset, and while the session's model changes
	 * (`hold`) or a prompt waits to be sent.
	 */
	get busy(): boolean {
		return (
			this.session.busy ||
			this.#retry !== undefined ||
			this.#wait !== undefined ||
			this.#held !== undefined ||
			this.#deferred.length > 0
		);
	}

	/** From the first busy event through recovery and approval withdrawal, until the final outcome is recorded. */
	get turnInProgress(): boolean {
		return this.#period || this.#wait !== undefined || this.#deferred.length > 0;
	}

	#notice(level: string, text: string): void {
		this.record({ kind: "notice", level, text });
	}

	/** End the busy period with `outcome`. */
	#settle(outcome: TurnOutcome): void {
		this.#period = false;
		this.#retries = 0;
		this.lastOutcome = outcome;
		this.record({
			kind: "idle",
			status: outcome.status,
			...(outcome.error ? { text: outcome.error } : {}),
			...(outcome.failure ? { failure: outcome.failure } : {}),
		});
		const idle = this.#idle;
		this.#idle = Deferred.makeUnsafe<TurnOutcome>();
		Deferred.doneUnsafe(idle, Effect.succeed(outcome));
	}

	/** Retry a transient failure, or wait out a usage limit. False when the outcome ends the busy period. */
	#recover(outcome: TurnOutcome): boolean {
		const failure = outcome.failure;
		if (outcome.status !== "failed" || !failure || this.#closed) return false;
		const retries = this.#recovery.retries ?? 3;
		if (failure.kind === "transient" && this.#retries < retries) {
			const attempt = ++this.#retries;
			const delayMs = Math.min((this.#recovery.backoffMs ?? 2000) * 2 ** (attempt - 1), 60_000);
			this.#notice(
				"warn",
				`temporary provider error; retrying in ${Math.round(delayMs / 100) / 10} s (attempt ${attempt} of ${retries})`,
			);
			this.#recovery.event?.({ type: "turn_retried", attempt, delayMs, message: failure.message });
			this.#retry = { outcome, prompt: this.#unaccepted, timer: setTimeout(() => this.#retryNow(), delayMs) };
			this.#emit({ type: "state" });
			return true;
		}
		if (failure.kind !== "usage_limit") return false;
		const reset = failure.resetsAt ? Date.parse(failure.resetsAt) : NaN;
		if (this.#recovery.autoResume === false || !(reset > Date.now())) return false;
		this.#startWait(failure, reset, outcome);
		return true;
	}

	#retryNow(): void {
		const retry = this.#retry;
		if (!retry) return;
		clearTimeout(retry.timer);
		this.#retry = undefined;
		this.#emit({ type: "state" });
		this.#carryOn(retry.prompt, retry.outcome);
	}

	/**
	 * Continue a paused turn (retry, usage-limit reset, `/continue`, or `/model` during a wait). When it cannot be
	 * continued (the session closed, an attachment is gone), the busy period ends with the failure it was recovering from.
	 */
	#carryOn(prompt: Held | undefined, outcome: TurnOutcome, applyQueued = false): void {
		const failed = (error: unknown): void => this.#giveUp(outcome, error);
		const sent = attempt(() => this.#continueNow(prompt, failed, applyQueued));
		if (Result.isFailure(sent)) failed(sent.failure);
	}

	/**
	 * Resume an unfinished turn without recording a transcript entry: calls `session.continueTurn()` when available and
	 * nothing needs to be sent (no unaccepted prompt or pending handoff), otherwise resends the unaccepted prompt or
	 * sends `CONTINUE_PROMPT`.
	 */
	#continueNow(prompt: Held | undefined, failed: (error: unknown) => void, applyQueued: boolean): void {
		const busy = this.session.busy;
		if (!busy && applyQueued) this.beforePrompt?.();
		if (this.#held && !this.session.busy) {
			this.#deferred.push({
				kind: "pirex",
				send: () => {
					const sent = attempt(() => this.#continueNow(prompt, failed, false));
					if (Result.isFailure(sent)) failed(sent.failure);
				},
				drop: (error, closing) => {
					// A closing conversation records nothing more; its usage wait, if any, stays for whoever reopens it.
					if (!closing) failed(error);
				},
			});
			this.#emit({ type: "state" });
			return;
		}
		const prelude = busy ? undefined : this.prelude?.();
		if (!busy && !prompt && !prelude && this.session.continueTurn) {
			this.#pendingPrelude = undefined;
			this.#unaccepted = undefined;
			this.session.continueTurn();
			return;
		}
		const text = prompt ? prompt.text : CONTINUE_PROMPT;
		const attachments = prompt ? prompt.attachments : [];
		if (!busy) {
			this.#pendingPrelude = prelude;
			this.#unaccepted = prompt;
		}
		const sent = attempt(() => {
			this.session.send(prelude ? withHandoff(prelude.context, text) : text, attachments);
		});
		if (Result.isFailure(sent)) {
			if (!busy) {
				this.#pendingPrelude = undefined;
				this.#unaccepted = undefined;
			}
			throw sent.failure;
		}
	}

	/** Recovering from `outcome` failed with `error`: unless other work has started meanwhile, the busy period ends. */
	#giveUp(outcome: TurnOutcome, error: unknown): void {
		const reason = errorMessage(error);
		this.#notice("error", `could not carry on: ${displaySafe(reason, 200)}`);
		if (this.session.busy || this.#retry || this.#wait) return;
		this.#settle({
			...outcome,
			error: `${outcome.error ?? outcome.failure?.message ?? "failed"} (could not carry on: ${reason})`,
		});
	}

	#startWait(failure: Failure, reset: number, outcome: TurnOutcome): void {
		const jitter = Math.round(Math.random() * (this.#recovery.jitterMs ?? 20_000));
		const record: UsageWait = {
			since: new Date().toISOString(),
			resetsAt: new Date(reset).toISOString(),
			resumeAt: new Date(reset + jitter).toISOString(),
			...(this.#unaccepted
				? { unaccepted: { text: this.#unaccepted.text, attachments: [...this.#unaccepted.attachments] } }
				: {}),
			agent: this.session.agent,
			sessionId: this.session.sessionId,
			failure,
		};
		const waitFile = this.#recovery.waitFile;
		if (waitFile) {
			const saved = attempt(() => writeJsonAtomic(waitFile, record));
			if (Result.isFailure(saved)) {
				this.#notice("warn", `the usage wait was not saved: ${displaySafe(errorMessage(saved.failure), 200)}`);
			}
		}
		this.#notice(
			"warn",
			`usage limit reached; waiting for usage reset · resumes ${resumeLabel(record.resumeAt)} (/continue to try now, /cancel to pause)`,
		);
		this.#recovery.event?.({
			type: "usage_wait_started",
			resetsAt: record.resetsAt,
			resumeAt: record.resumeAt,
			agent: record.agent,
		});
		this.#wait = { record, outcome, timer: undefined, prompt: record.unaccepted };
		this.#armWait();
	}

	cancelAutoResume(): boolean {
		const wait = this.#wait;
		if (!wait || wait.record.manual) return false;
		clearTimeout(wait.timer);
		wait.record.manual = true;
		const file = this.#recovery.waitFile;
		if (file) {
			const saved = attempt(() => writeJsonAtomic(file, wait.record));
			if (Result.isFailure(saved)) this.#notice("warn", `could not save pause: ${errorMessage(saved.failure)}`);
		}
		this.#notice("warn", "Auto-resume cancelled. /continue to resume, or /cancel again to stop the task.");
		this.#emit({ type: "state" });
		return true;
	}

	#armWait(): void {
		const wait = this.#wait;
		if (!wait || wait.record.manual) return;
		const left = Date.parse(wait.record.resumeAt) - Date.now();
		// A time that does not parse (a damaged record) is taken as already past.
		if (!(left > 0)) {
			wait.timer = setTimeout(() => this.resumeNow("reset"), 0);
		} else wait.timer = setTimeout(() => this.#armWait(), Math.min(left, MAX_TIMER_MS));
		this.#emit({ type: "state" });
	}

	#endWait(reason: "reset" | "resumed" | "message" | "cancelled"): Wait | undefined {
		const wait = this.#wait;
		if (!wait) return undefined;
		clearTimeout(wait.timer);
		this.#wait = undefined;
		if (this.#recovery.waitFile) fs.rmSync(this.#recovery.waitFile, { force: true });
		this.#recovery.event?.({ type: "usage_wait_ended", reason });
		this.#emit({ type: "state" });
		return wait;
	}

	/**
	 * Pick up a usage wait an earlier process recorded (`usage-wait.json`): the conversation is busy and carries on at
	 * the recorded time. `prompt` replaces the usage-reset message (a worker whose session could not be reopened sends
	 * the task again). Returns the wait, or undefined when there is none.
	 */
	restoreWait(prompt?: Held, replay?: readonly TranscriptEntry[]): UsageWait | undefined {
		const file = this.#recovery.waitFile;
		const record = file ? readRecordLenient(Records.usageWait, file) : undefined;
		if (this.#wait) return this.#wait.record;
		const last = replay?.findLast(entry => entry.kind === "idle" || entry.kind === "busy");
		if (
			!record ||
			record.failure.kind !== "usage_limit" ||
			last?.kind === "idle" ||
			(last && Date.parse(last.at) > Date.parse(record.since))
		) {
			if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) fs.rmSync(file, { force: true });
			return undefined;
		}
		this.#period = record.sessionId === this.session.sessionId;
		const outcome: TurnOutcome = { status: "failed", text: "", error: record.failure.message, failure: record.failure };
		this.#wait = { record, outcome, timer: undefined, prompt: prompt ?? record.unaccepted };
		this.#notice(
			"warn",
			record.manual
				? "Auto-resume cancelled. /continue to resume, /cancel to stop."
				: `waiting for usage reset · resumes ${resumeLabel(record.resumeAt)} (/continue to try now, /cancel to pause)`,
		);
		this.#armWait();
		return record;
	}

	/**
	 * Carry on now: end the usage wait (or skip the retry delay) and continue the unfinished turn. `reason` is `reset`
	 * when the wait ran its course. Set `applyQueued` to apply a queued provider switch before continuing. Returns false
	 * when nothing was waiting.
	 */
	resumeNow(reason: "reset" | "resumed" = "resumed", { applyQueued = false } = {}): boolean {
		if (this.#retry) {
			this.#retryNow();
			return true;
		}
		const wait = this.#endWait(reason);
		if (!wait) return false;
		this.#notice(
			"info",
			reason === "reset" ? "the usage limit has reset; continuing" : "resuming before the usage reset",
		);
		this.#carryOn(wait.prompt, wait.outcome, applyQueued);
		return true;
	}

	/** The entries this process recorded so far (a UI that opens late shows them first). */
	get recorded(): readonly TranscriptEntry[] {
		return this.#recorded;
	}

	on(listener: ConversationListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: ConversationEvent): void {
		// Dispatch to the current listeners even if a callback changes subscriptions.
		const listeners = [...this.#listeners];
		for (const listener of listeners) {
			attempt(() => listener(event));
		}
	}

	/** Keep an image an agent sent back, and record it. */
	#media(media: IncomingMedia, toolId: string | undefined): void {
		const from = toolId === undefined ? "agent" : "tool";
		const imported = attempt(() => {
			const attachment =
				"data" in media
					? importBytes(media.data, this.attachments, { name: media.name ?? `${from}-image`, source: from })
					: importFile(media.path, this.attachments, { source: media.path });
			this.record({ kind: "media", attachments: [attachment], ...(toolId === undefined ? {} : { id: toolId }) });
		});
		if (Result.isFailure(imported)) {
			this.#notice(
				"warn",
				`an image from the ${from} was not kept: ${displaySafe(errorMessage(imported.failure), 200)}`,
			);
		}
	}

	/** Copy the file `spec` names into this conversation's attachments (see attachments.ts for the limits). */
	attach(spec: string, { cwd, source }: { cwd?: string; source?: string } = {}): Attachment {
		return importFile(spec, this.attachments, { ...(cwd ? { cwd } : {}), ...(source ? { source } : {}) });
	}

	/** Keep bytes (a clipboard screenshot) as an attachment of this conversation. */
	attachBytes(bytes: Uint8Array, name: string, source: string): Attachment {
		return importBytes(bytes, this.attachments, { name, source });
	}

	/** Append an entry to the transcript and show it. */
	record(fields: Omit<TranscriptEntry, "at"> & { kind: TranscriptKind }): void {
		const attributed = ["message", "reasoning", "tool", "tool-done", "media"].includes(fields.kind);
		const entry = {
			at: new Date().toISOString(),
			...(attributed ? { agent: this.session.agent } : {}),
			...fields,
		} as TranscriptEntry;
		this.#recorded.push(entry);
		attempt(() => {
			// A crash may have left the last JSON line unterminated. Separate it from the first new entry.
			if (this.#recorded.length === 1) {
				const size = fs.statSync(this.transcript, { throwIfNoEntry: false })?.size;
				if (size) {
					const fd = fs.openSync(this.transcript, "r");
					try {
						const last = Buffer.alloc(1);
						fs.readSync(fd, last, 0, 1, size - 1);
						if (last[0] !== 10) fs.appendFileSync(this.transcript, "\n");
					} finally {
						fs.closeSync(fd);
					}
				}
			}
			appendJsonl(this.transcript, entry);
		});
		this.#emit({ type: "entry", entry });
	}

	/**
	 * Send `text` as `kind`: the delegated task, a line the person typed, or a message from Pirex itself (a child's
	 * result). Sent while the agent works, it steers the work; a typed line is then recorded as a steer.
	 */
	send(
		text: string,
		kind: "task" | "user" | "pirex" = "user",
		attachments: readonly Attachment[] = [],
		meta?: SenderMeta,
		options?: SendOptions,
	): void {
		this.#submit(text, kind, attachments, meta, undefined, options);
	}

	/**
	 * Send a message from Pirex (another agent's message or reply, a child's result; see messages.ts) and resolve once
	 * the agent was sent it. Rejects when it could not be sent, or when, held back for a model change, it was dropped
	 * (`interrupt`, `close`) before it was: the caller may then deliver it again.
	 */
	deliver(
		text: string,
		attachments: readonly Attachment[] = [],
		meta?: SenderMeta,
		onTurn?: Delivery["onTurn"],
	): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			const delivery = yield* Deferred.make<void, unknown>();
			yield* fromSync(() =>
				this.#submit(text, "pirex", attachments, meta, {
					sent: () => Deferred.doneUnsafe(delivery, Effect.void),
					unsent: error => Deferred.doneUnsafe(delivery, Effect.fail(error)),
					...(onTurn ? { onTurn } : {}),
				}),
			);
			yield* Deferred.await(delivery);
		});
	}

	#submit(
		text: string,
		kind: "task" | "user" | "pirex",
		attachments: readonly Attachment[],
		meta?: SenderMeta,
		delivery?: Delivery,
		options?: SendOptions,
	): void {
		if (attachments.length > LIMITS.maxPerMessage)
			throw new Error(`at most ${LIMITS.maxPerMessage} attachments per message`);
		// A message sent during a usage wait or a retry delay goes at once, in the same busy period. If it cannot be
		// sent, that period ends with the failure it was recovering from. A prompt the agent never took goes along with it.
		const recovering = this.#retry ?? this.#wait;
		const pending = recovering?.outcome;
		if (this.#retry) {
			clearTimeout(this.#retry.timer);
			this.#retry = undefined;
			this.#emit({ type: "state" });
		}
		this.#endWait("message");
		const failed = pending && ((error: unknown) => this.#giveUp(pending, error));
		const sent = attempt(() =>
			this.#sendNow(text, kind, attachments, meta, failed, delivery, options, recovering?.prompt),
		);
		if (Result.isFailure(sent)) {
			const error = sent.failure;
			failed?.(error);
			throw error;
		}
	}

	/**
	 * Hold prompts that would start new work until `work` (a change of the session's model) settles, then send them in
	 * order, so none reaches the agent halfway through the change. Returns `work`.
	 */
	hold<T, E>(work: Effect.Effect<T, E>): Effect.Effect<T, E> {
		return Effect.acquireUseRelease(
			Effect.sync(() => {
				const gate = Symbol();
				this.#held = gate;
				this.#emit({ type: "state" });
				return gate;
			}),
			() => work,
			gate =>
				Effect.sync(() => {
					if (this.#held !== gate) return;
					this.#held = undefined;
					for (const deferred of this.#deferred.splice(0)) deferred.send();
					this.#emit({ type: "state" });
				}),
		);
	}

	/**
	 * `failed` is told when a prompt held back for a model change cannot be sent after all, or is cancelled; `delivery`
	 * when the prompt reaches the agent, or does not. `owed` is an earlier prompt the agent never took: it goes first, in
	 * the same message. It is in the transcript already.
	 */
	#sendNow(
		text: string,
		kind: "task" | "user" | "pirex",
		attachments: readonly Attachment[],
		meta?: SenderMeta,
		failed?: (error: unknown) => void,
		delivery?: Delivery,
		options?: SendOptions,
		owed?: Held,
	): void {
		const busy = this.session.busy;
		if (!busy) this.beforePrompt?.();
		if (this.#held && !this.session.busy) {
			this.#deferred.push({
				kind,
				send: () => {
					const sent = attempt(() => this.#sendNow(text, kind, attachments, meta, failed, delivery, options, owed));
					if (Result.isFailure(sent)) {
						const error = sent.failure;
						delivery?.unsent(error);
						if (failed) failed(error);
						else this.#notice("error", `Could not send the message: ${errorMessage(error)}`);
					}
				},
				drop: (error, closing) => {
					delivery?.unsent(error);
					// A closing conversation records nothing more; its usage wait, if any, stays for whoever reopens it.
					if (!closing) failed?.(error);
				},
			});
			this.#emit({ type: "state" });
			return;
		}
		const immediate = Boolean(options?.immediate && busy);
		// Immediate steering interrupts the running turn; decline any pending approvals so it unwinds right away.
		if (immediate) this.#withdrawApprovals();
		const recorded = kind === "user" && busy ? "steer" : kind;
		const prelude = busy ? undefined : this.prelude?.();
		const prompt: Held = owed
			? { text: `${owed.text}\n\n${text}`, attachments: [...owed.attachments, ...attachments] }
			: { text, attachments };
		if (!busy) {
			this.#pendingPrelude = prelude;
			this.#unaccepted = prompt;
		}
		const previousOutcome = this.lastOutcome;
		this.#recordPrompt = () => {
			this.#recordPrompt = undefined;
			this.record({ ...meta, kind: recorded, text, ...(attachments.length ? { attachments: [...attachments] } : {}) });
		};
		const sent = attempt(() => {
			this.session.send(
				prelude ? withHandoff(prelude.context, prompt.text) : prompt.text,
				prompt.attachments,
				immediate ? { immediate: true } : undefined,
			);
			this.#recordPrompt?.();
		});
		this.#recordPrompt = undefined;
		if (Result.isFailure(sent)) {
			if (!busy) {
				this.#pendingPrelude = undefined;
				this.#unaccepted = undefined;
			}
			throw sent.failure;
		}
		if (delivery?.onTurn) {
			// Bind replies at the actual send, including prompts held back for a model change.
			const settled = this.lastOutcome;
			delivery.onTurn(settled && settled !== previousOutcome ? Effect.succeed(settled) : this.nextIdle());
		}
		delivery?.sent();
	}

	/** Drop the prompts held back for a model change: each is told it was not sent. Returns the dropped prompts. */
	#dropDeferred(error: Error, closing: boolean): Deferred[] {
		const dropped = this.#deferred.splice(0);
		if (!dropped.length) return dropped;
		this.#emit({ type: "state" });
		for (const deferred of dropped) deferred.drop(error, closing);
		return dropped;
	}

	/** The outcome of the busy period in progress, or of the next one to end. */
	nextIdle(): Effect.Effect<TurnOutcome> {
		// Capture this period before a synchronous send can finish it.
		return Deferred.await(this.#idle);
	}

	/** Stop the work in progress. A usage wait or pending retry ends with the failure that started it. */
	interrupt(): Effect.Effect<void, unknown> {
		return Effect.flatten(
			fromSync(() => {
				this.#withdrawApprovals();
				// Prompts waiting for a model change to finish are cancelled with it: none starts work after /cancel.
				const dropped = this.#dropDeferred(new Error("cancelled before it was sent"), false);
				const typed = dropped.filter(deferred => deferred.kind !== "pirex").length;
				if (typed)
					this.#notice(
						"warn",
						`${typed === 1 ? "a message" : `${typed} messages`} waiting for the model change cancelled`,
					);
				const pending = this.#retry?.outcome ?? this.#wait?.outcome;
				if (pending) {
					if (this.#retry) clearTimeout(this.#retry.timer);
					this.#retry = undefined;
					const wait = this.#endWait("cancelled");
					this.#emit({ type: "state" });
					this.#notice("warn", wait ? "stopped waiting for the usage reset" : "retry cancelled");
					this.#settle({
						...pending,
						error: `${pending.error ?? pending.failure?.message ?? "failed"}${wait ? " (the wait for the usage reset was cancelled)" : ""}`,
					});
					return Effect.void;
				}
				return this.session.interrupt();
			}),
		);
	}

	/** Close the session, and wait for any it replaced. A usage wait stays recorded, for whoever reopens the conversation. */
	close(): Effect.Effect<void> {
		return Effect.suspend(() => {
			this.#withdrawApprovals();
			this.#closed = true;
			this.#dropDeferred(new Error("the conversation closed before the message was sent"), true);
			if (this.#retry) clearTimeout(this.#retry.timer);
			if (this.#wait) clearTimeout(this.#wait.timer);
			this.#off();
			this.#emit({ type: "closed" });
			this.retire(this.session);
			return Effect.asVoid(Fiber.awaitAll([...this.#retiring]));
		});
	}
}
