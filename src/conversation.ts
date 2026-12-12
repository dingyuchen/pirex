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
import fs from "node:fs";
import { drainDisplays, isDisplay } from "./display.js";
export { attachmentsDir } from "./attachments.js";
import { attachmentsDir, displaySafe, importBytes, importFile, LIMITS } from "./attachments.js";
import type { AgentSession, ApprovalRequest, IncomingMedia, TurnOutcome } from "./agents/types.js";
import { type ApprovalOutcome, type Attachment, Records, type TranscriptEntry, type TranscriptKind } from "./domain.js";
import { appendJsonl, errorMessage } from "./fsutil.js";
import { capOutput, OUTPUT_CAP, withHandoff } from "./handoff.js";

export type ConversationEvent =
	| { readonly type: "entry"; readonly entry: TranscriptEntry }
	| { readonly type: "tool-output"; readonly id: string; readonly text: string }
	| { readonly type: "approval"; readonly request: ApprovalRequest }
	| { readonly type: "approval-settled"; readonly request: ApprovalRequest; readonly outcome: ApprovalOutcome }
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

/** Every entry of a transcript file (none when it does not exist); malformed lines are skipped. */
export function readTranscript(file: string): TranscriptEntry[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return text.split("\n").flatMap((line) => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			return Records.transcript.check(value) ? [value] : [];
		} catch {
			return [];
		}
	});
}

/** Whether the transcript ends inside a busy period: the work was cut off when the process ended. */
export function endsBusy(entries: readonly TranscriptEntry[]): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		const kind = entries[i]?.kind;
		if (kind === "idle") return false;
		if (kind === "busy") return true;
	}
	return false;
}

/** The attachments of the media an agent sent back since entry `from` of `entries` (images first, at most `max`). */
export function mediaSince(entries: readonly TranscriptEntry[], from: number, max: number = LIMITS.maxResultImages): Attachment[] {
	const found = entries.slice(Math.max(0, from)).flatMap((entry) => (entry.kind === "media" ? (entry.attachments ?? []) : []));
	return found.filter((attachment) => attachment.kind === "image").slice(-max);
}

export class Conversation {
	#session: AgentSession;
	lastOutcome: TurnOutcome | undefined;
	get session(): AgentSession { return this.#session; }
	readonly transcript: string;
	/** Where this conversation's attachments are stored. */
	readonly attachments: string;
	#listeners = new Set<ConversationListener>();
	#recorded: TranscriptEntry[] = [];
	#idleWaiters: ((outcome: TurnOutcome) => void)[] = [];
	/** Approval questions not yet answered: what listeners were given, and the runtime's own request. */
	#approvals = new Map<ApprovalRequest, ApprovalRequest>();
	#off: () => void;
	#pendingPrelude: Prelude | undefined;
	/** Apply a provider change queued for the next prompt before preparing that prompt. */
	beforePrompt: (() => void) | undefined;
	/**
	 * Asked before a prompt starts new work: context owed to this session (a provider handoff), sent inline before the
	 * prompt and recorded as a `handoff` entry. Steers never carry it.
	 */
	prelude: (() => Prelude | undefined) | undefined;

	constructor(session: AgentSession, transcript: string) {
		this.#session = session;
		this.transcript = transcript;
		this.attachments = attachmentsDir(transcript);
		this.#off = this.#listen(session);
		this.#displays();
	}

	/** Keep the UI, idle waiters and child supervisor subscribed across provider changes. */
	replaceSession(session: AgentSession): void {
		const old = this.#session;
		this.#off();
		this.#withdrawApprovals();
		this.#session = session;
		this.#off = this.#listen(session);
		void old.close().catch(() => {});
		this.#emit({ type: "session" });
	}

	#displays(): void {
		try {
			drainDisplays(this.transcript, ({ text, attachments }) => {
				this.record({ kind: "media", ...(text ? { text } : {}), ...(attachments ? { attachments } : {}) });
			});
		} catch (error) {
			this.record({ kind: "notice", level: "warn", text: displaySafe(errorMessage(error), 200) });
		}
	}

	#listen(session: AgentSession): () => void {
		const displays = new Map<string, string>();
		const outputs = new Map<string, string>();
		return session.on((event) => {
			// Drain before completion so a worker includes displayed images in its result.
			if (event.type === "tool-done" || event.type === "message" || event.type === "idle") this.#displays();
			switch (event.type) {
				case "busy":
					this.record({ kind: "busy" });
					break;
				case "prompt-accepted": {
					const prelude = this.#pendingPrelude;
					if (!prelude) break;
					this.#pendingPrelude = undefined;
					prelude.accept();
					this.record({ ...prelude.entry, kind: "handoff", text: prelude.context });
					break;
				}
				case "message":
					this.record({ kind: "message", text: event.text });
					break;
				case "reasoning":
					this.record({ kind: "reasoning", text: event.text });
					break;
				case "tool":
					if (isDisplay(event.name)) {
						displays.set(event.id, "");
						break;
					}
					displays.delete(event.id);
					this.record({ kind: "tool", id: event.id, name: event.name, text: event.detail, ...(event.changedPaths ? { changedPaths: [...event.changedPaths] } : {}) });
					break;
				case "tool-done":
					if (displays.has(event.id)) {
						const detail = event.detail || displays.get(event.id) || "Display failed";
						displays.delete(event.id);
						if (!event.ok) this.record({ kind: "notice", level: "warn", text: displaySafe(detail, 300) });
						break;
					}
					{
						const output = event.output === undefined ? outputs.get(event.id) : capOutput(event.output);
						outputs.delete(event.id);
						this.record({
							kind: "tool-done", id: event.id, ok: event.ok,
							...(event.detail ? { text: event.detail } : {}),
							...(output ? { output } : {}),
							...(event.changedPaths ? { changedPaths: [...event.changedPaths] } : {}),
						});
					}
					break;
				case "notice":
					this.record({ kind: "notice", level: event.level, text: event.text });
					break;
				case "tool-output":
					if (displays.has(event.id)) {
						displays.set(event.id, event.text.slice(0, 300));
						break;
					}
					outputs.set(event.id, capOutput((outputs.get(event.id) ?? "") + event.text, OUTPUT_CAP));
					this.#emit({ type: "tool-output", id: event.id, text: event.text });
					break;
				case "approval":
					this.#ask(event.request);
					break;
				case "media":
					if (event.toolId !== undefined && displays.has(event.toolId)) break;
					this.#media(event.media, event.toolId);
					break;
				case "idle": {
					this.#pendingPrelude = undefined;
					displays.clear();
					// Nothing is left to do, so nothing still waits for an answer.
					this.#withdrawApprovals();
					outputs.clear();
					const { outcome } = event;
					this.lastOutcome = outcome;
					this.record({ kind: "idle", status: outcome.status, ...(outcome.error ? { text: outcome.error } : {}) });
					for (const waiter of this.#idleWaiters.splice(0)) waiter(outcome);
					break;
				}
			}
		});
	}

	/** Pass an approval question on; its answer goes back to the runtime once and ends it (`approval-settled`). */
	#ask(original: ApprovalRequest): void {
		const request: ApprovalRequest = { ...original, respond: (allow) => this.#settle(request, allow ? "allowed" : "declined") };
		this.#approvals.set(request, original);
		this.#emit({ type: "approval", request });
	}

	#settle(request: ApprovalRequest, outcome: ApprovalOutcome): void {
		const original = this.#approvals.get(request);
		if (!original) return;
		this.#approvals.delete(request);
		original.respond(outcome === "allowed");
		this.#emit({ type: "approval-settled", request, outcome });
	}

	/** Decline every unanswered question: the work that asked has ended or is being stopped. */
	#withdrawApprovals(): void {
		for (const request of [...this.#approvals.keys()]) this.#settle(request, "cancelled");
	}

	/** The approval questions waiting for an answer, oldest first. */
	get approvals(): readonly ApprovalRequest[] {
		return [...this.#approvals.keys()];
	}

	get busy(): boolean {
		return this.session.busy;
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
		for (const listener of [...this.#listeners]) {
			try {
				listener(event);
			} catch {}
		}
	}

	/** Keep an image an agent sent back, and record it. */
	#media(media: IncomingMedia, toolId: string | undefined): void {
		const from = toolId === undefined ? "agent" : "tool";
		try {
			const attachment =
				"data" in media
					? importBytes(media.data, this.attachments, { name: media.name ?? `${from}-image`, source: from })
					: importFile(media.path, this.attachments, { source: media.path });
			this.record({ kind: "media", attachments: [attachment], ...(toolId === undefined ? {} : { id: toolId }) });
		} catch (error) {
			this.record({ kind: "notice", level: "warn", text: `an image from the ${from} was not kept: ${displaySafe(errorMessage(error), 200)}` });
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
		const entry = { at: new Date().toISOString(), ...(attributed ? { agent: this.session.agent } : {}), ...fields } as TranscriptEntry;
		this.#recorded.push(entry);
		try {
			appendJsonl(this.transcript, entry);
		} catch {}
		this.#emit({ type: "entry", entry });
	}

	/**
	 * Send `text` as `kind`: the delegated task, a line the person typed, or a message from Pirex itself (a child's
	 * result). Sent while the agent works, it steers the work; a typed line is then recorded as a steer.
	 */
	send(text: string, kind: "task" | "user" | "pirex" = "user", attachments: readonly Attachment[] = [], meta?: { from?: string; agent?: string }): void {
		if (attachments.length > LIMITS.maxPerMessage) throw new Error(`at most ${LIMITS.maxPerMessage} attachments per message`);
		const busy = this.session.busy;
		if (!busy) this.beforePrompt?.();
		const recorded = kind === "user" && busy ? "steer" : kind;
		const prelude = busy ? undefined : this.prelude?.();
		this.record({ ...meta, kind: recorded, text, ...(attachments.length ? { attachments: [...attachments] } : {}) });
		if (!busy) this.#pendingPrelude = prelude;
		try {
			this.session.send(prelude ? withHandoff(prelude.context, text) : text, attachments);
		} catch (error) {
			if (!busy) this.#pendingPrelude = undefined;
			throw error;
		}
	}

	/** The outcome of the busy period in progress, or of the next one to end. */
	nextIdle(): Promise<TurnOutcome> {
		return new Promise((resolve) => this.#idleWaiters.push(resolve));
	}

	interrupt(): Promise<void> {
		this.#withdrawApprovals();
		return this.session.interrupt();
	}

	async close(): Promise<void> {
		this.#withdrawApprovals();
		this.#off();
		this.#emit({ type: "closed" });
		await this.session.close();
	}
}
