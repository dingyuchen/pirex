// One conversation as Pirex keeps it: an agent session, plus the transcript Pirex records of it.
//
// The runtime (Codex, Claude Code, an ACP agent) keeps the conversation itself. Pirex records what it saw in
// `transcript.jsonl`: what was sent (the task, typed lines, steers, Pirex's own deliveries) and what came back
// (messages, tool calls and their results, notices, busy/idle). A pane that reopens the conversation replays it.
// Live-only detail (tool output as it streams, approval questions) goes to listeners and is not recorded.
import fs from "node:fs";
import type { AgentSession, ApprovalRequest, TurnOutcome } from "./agents/types.js";
import { Records, type TranscriptEntry, type TranscriptKind } from "./domain.js";
import { appendJsonl } from "./fsutil.js";

export type ConversationEvent =
	| { readonly type: "entry"; readonly entry: TranscriptEntry }
	| { readonly type: "tool-output"; readonly id: string; readonly text: string }
	| { readonly type: "approval"; readonly request: ApprovalRequest };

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

export class Conversation {
	readonly session: AgentSession;
	readonly transcript: string;
	#listeners = new Set<ConversationListener>();
	#recorded: TranscriptEntry[] = [];
	#idleWaiters: ((outcome: TurnOutcome) => void)[] = [];
	#off: () => void;

	constructor(session: AgentSession, transcript: string) {
		this.session = session;
		this.transcript = transcript;
		this.#off = session.on((event) => {
			switch (event.type) {
				case "busy":
					this.record({ kind: "busy" });
					break;
				case "message":
					this.record({ kind: "message", text: event.text });
					break;
				case "reasoning":
					this.record({ kind: "reasoning", text: event.text });
					break;
				case "tool":
					this.record({ kind: "tool", id: event.id, name: event.name, text: event.detail });
					break;
				case "tool-done":
					this.record({ kind: "tool-done", id: event.id, ok: event.ok, ...(event.detail ? { text: event.detail } : {}) });
					break;
				case "notice":
					this.record({ kind: "notice", level: event.level, text: event.text });
					break;
				case "tool-output":
					this.#emit({ type: "tool-output", id: event.id, text: event.text });
					break;
				case "approval":
					this.#emit({ type: "approval", request: event.request });
					break;
				case "idle": {
					const { outcome } = event;
					this.record({ kind: "idle", status: outcome.status, ...(outcome.error ? { text: outcome.error } : {}) });
					for (const waiter of this.#idleWaiters.splice(0)) waiter(outcome);
					break;
				}
			}
		});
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

	/** Append an entry to the transcript and show it. */
	record(fields: Omit<TranscriptEntry, "at"> & { kind: TranscriptKind }): void {
		const entry = { at: new Date().toISOString(), ...fields } as TranscriptEntry;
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
	send(text: string, kind: "task" | "user" | "pirex" = "user"): void {
		const recorded = kind === "user" && this.session.busy ? "steer" : kind;
		this.record({ kind: recorded, text });
		this.session.send(text);
	}

	/** The outcome of the busy period in progress, or of the next one to end. */
	nextIdle(): Promise<TurnOutcome> {
		return new Promise((resolve) => this.#idleWaiters.push(resolve));
	}

	interrupt(): Promise<void> {
		return this.session.interrupt();
	}

	async close(): Promise<void> {
		this.#off();
		await this.session.close();
	}
}
