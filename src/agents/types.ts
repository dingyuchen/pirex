// What Pirex needs from a coding agent: Codex's app-server, the Claude Agent SDK, OpenCode's API, or any agent that
// speaks the Agent Client Protocol. Each runtime keeps its own conversation history and its own credentials (the CLI
// logins you already have), so Pirex holds no model keys and runs no model loop of its own.
//
// A session is one conversation. `send` starts work when the agent is idle and steers the running work when it is
// busy. A session is *busy* from the first `send` until the agent has nothing left to do, steers and queued input
// included; the `idle` event that ends a busy period carries its outcome: how the last turn ended and the agent's last
// message. That outcome is what a delegated task returns to its parent.
//
// Input may carry attachments (attachments.ts): each runtime sends them in its own typed form (Codex `localImage`
// items, Claude image and document blocks, ACP image and resource blocks) and says where Pirex keeps each one in the
// text. Images the agent sends back arrive as `media` events; the conversation stores them.
import { attempt, Effect } from "../effect.ts";
import type { AsyncQuestion, Attachment } from "../domain.ts";
import { classifyFailure } from "./failures.ts";
import type { Limit } from "./limits.ts";

/**
 * How much an agent may do without asking.
 * - `full` (default): everything, without asking (Codex: no approvals and a full-access sandbox; Claude:
 *   bypassPermissions; ACP: every permission request allowed).
 * - `supervised`: whatever the agent's own policy would ask about is put to the person in the pane (Codex:
 *   on-request approvals in a workspace-write sandbox; Claude: default permission mode).
 */
export const ACCESS_MODES = ["full", "supervised"] as const;
export type Access = (typeof ACCESS_MODES)[number];

export type CodeModeSpec = {
	readonly operations?: readonly {
		readonly name: string;
		readonly description: string;
		readonly inputSchema: unknown;
		readonly outputSchema: unknown;
		readonly invoke: (args: unknown) => Effect.Effect<unknown, string>;
	}[];
	readonly description: string;
	readonly execute: (code: string) => Effect.Effect<{ text: string; isError: boolean }, unknown>;
};

/** OpenCode and ACP use the stdio command. Codex and Claude bind codeMode directly when supplied. */
export type McpServerSpec = {
	readonly pane?: { runDir: string; childId?: string | undefined; freshParent: boolean };
	readonly codeMode?: CodeModeSpec;
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
};

/**
 * Why work failed, as far as a parent (or a person) can act on it:
 * - `usage_limit`: the account hit its usage limit; try again after `resetsAt`, or use another agent.
 * - `auth`: the agent is not signed in, or its credentials were refused; sign in again or use another agent.
 * - `transient`: overloaded, a 5xx, or the network; trying again soon may work.
 * - `other`: anything else.
 */
export const FAILURE_KINDS = ["usage_limit", "auth", "transient", "other"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];
export type Failure = {
	readonly kind: FailureKind;
	readonly message: string;
	/** When the usage limit resets (ISO 8601), when it is known. */
	readonly resetsAt?: string;
};

/** How a busy period ended. */
export type TurnOutcome = {
	readonly status: "completed" | "interrupted" | "failed";
	/** The agent's last message ("" when it gave none). */
	readonly text: string;
	readonly error?: string | undefined;
	/** Set when `status` is `failed`: what kind of failure it was. */
	readonly failure?: Failure | undefined;
};

/** A question the agent puts to the person: allow this command, edit, or tool call? */
export type ApprovalRequest = {
	readonly title: string;
	readonly detail?: string | undefined;
	/** What is asking, when the runtime says: a tool name (`Bash`), or a kind of action (`command`, `edit`). */
	readonly tool?: string | undefined;
	/** Answer once; later answers are ignored. */
	respond(allow: boolean): void;
};

/** An image (or file) an agent sent back: its bytes, or a file the runtime saved it to. */
export type IncomingMedia =
	| { readonly data: Uint8Array; readonly name?: string | undefined }
	| { readonly path: string; readonly name?: string | undefined };

export type MessagePhase = "commentary" | "final_answer";

/** What a session reports while it works. Tool IDs are the runtime's own and only need to be unique per session. */
export type AgentEvent =
	| { readonly type: "busy" }
	/** The harness acknowledged or began processing the input. */
	| { readonly type: "prompt-accepted" }
	| {
			readonly type: "message";
			readonly text: string;
			readonly phase?: MessagePhase;
			readonly questions?: readonly AsyncQuestion[];
	  }
	| { readonly type: "reasoning"; readonly text: string }
	| {
			readonly type: "tool";
			readonly id: string;
			readonly name: string;
			readonly detail: string;
			readonly changedPaths?: readonly string[];
	  }
	| { readonly type: "tool-output"; readonly id: string; readonly text: string }
	| {
			readonly type: "tool-done";
			readonly id: string;
			readonly ok: boolean;
			readonly detail?: string | undefined;
			readonly output?: string;
			readonly changedPaths?: readonly string[];
	  }
	| { readonly type: "approval"; readonly request: ApprovalRequest }
	/** An image the agent (or, with `toolId`, one of its tool calls) sent back. */
	| { readonly type: "media"; readonly media: IncomingMedia; readonly toolId?: string | undefined }
	| { readonly type: "notice"; readonly level: "info" | "warn" | "error"; readonly text: string }
	| { readonly type: "idle"; readonly outcome: TurnOutcome };

export type AgentListener = (event: AgentEvent) => void;

/** One model offered by the running harness. Some harnesses offer aliases for a resolved model ID. */
export type ModelChoice = {
	id: string;
	label: string;
	current?: boolean;
	resolved?: string;
	efforts?: readonly string[];
	effort?: string;
	defaultEffort?: string;
	/** ACP select options require a concrete value and have no implicit default. */
	explicitEffort?: boolean;
};

/** Options for `AgentSession.send`. */
export type SendOptions = {
	/** Interrupt in-flight work and send this steering message immediately, within the same busy period. */
	readonly immediate?: boolean;
};

/** One live conversation with an agent. */
export interface AgentSession {
	readonly limits?: readonly Limit[];
	listModels?(): Effect.Effect<ModelChoice[], unknown>;
	setModel?(id: string, effort?: string): Effect.Effect<void, unknown>;
	/** The agent reference as Pirex writes it (`codex`, `claude:claude-opus-5-5`, `gemini`, ...). */
	readonly agent: string;
	/** The runtime's own ID for this conversation: what `resume` needs to reopen it. */
	readonly sessionId: string;
	/** The model the runtime reports, when it reports one. */
	readonly model: string | undefined;
	readonly busy: boolean;
	/**
	 * `native`: input sent while busy joins the running turn (Codex `turn/steer`, Claude mid-turn input, OpenCode `steer`).
	 * `queued`: it runs as the next turn of the same busy period (ACP has no steering).
	 */
	readonly steering: "native" | "queued";
	/** Start work, or steer the work in progress, with any attachments (stored copies; see attachments.ts). */
	send(text: string, attachments?: readonly Attachment[], options?: SendOptions): void;
	/** Stop the work in progress; queued input is dropped. Resolves once the runtime has been told. */
	interrupt(): Effect.Effect<void, unknown>;
	/** End the session and its process. */
	close(): Effect.Effect<void, unknown>;
	on(listener: AgentListener): () => void;
}

/** What every runtime is started with. */
export type StartOptions = {
	/** Cancels startup while browsing another provider. */
	readonly signal?: AbortSignal;
	readonly cwd: string;
	readonly effort?: string | undefined;
	readonly model?: string | undefined;
	/** Extra instructions for this agent's role (Pirex's parent or worker instructions). */
	readonly instructions?: string | undefined;
	readonly mcpServers?: readonly McpServerSpec[];
	readonly access: Access;
	/** Reopen this conversation (a `sessionId` of an earlier session) instead of starting a new one. */
	readonly resume?: string | undefined;
	/** Diagnostics that are not part of the conversation (stderr of the runtime, protocol oddities). */
	readonly log?: ((line: string) => void) | undefined;
};

/** Race an operation against caller cancellation, releasing the listener when the operation wins. */
export function aborted(signal: AbortSignal): Effect.Effect<never, unknown> {
	return Effect.callback(resume => {
		const abort = () => resume(Effect.fail(signal.reason));
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
		return Effect.sync(() => signal.removeEventListener("abort", abort));
	});
}

/**
 * Listener bookkeeping and the busy/idle state machine shared by the runtimes. A runtime calls `begin()` when work
 * starts, `message()` for each assistant message, and `finish()` when nothing is left to do.
 */
export abstract class SessionBase implements AgentSession {
	limits: Limit[] = [];
	abstract readonly agent: string;
	abstract readonly sessionId: string;
	abstract readonly model: string | undefined;
	abstract readonly steering: "native" | "queued";
	#listeners = new Set<AgentListener>();
	#busy = false;
	#lastText = "";
	protected closed = false;

	get busy(): boolean {
		return this.#busy;
	}

	abstract send(text: string, attachments?: readonly Attachment[], options?: SendOptions): void;
	abstract interrupt(): Effect.Effect<void, unknown>;
	abstract close(): Effect.Effect<void, unknown>;

	on(listener: AgentListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	protected emit(event: AgentEvent): void {
		// Dispatch to the current listeners even if a callback changes subscriptions.
		const listeners = [...this.#listeners];
		for (const listener of listeners) attempt(() => listener(event));
	}

	/** Close a newly created session on failure or cancellation. The signal only applies during startup. */
	protected initialize(
		signal: AbortSignal | undefined,
		init: () => Effect.Effect<void, unknown>,
	): Effect.Effect<this, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (signal?.aborted) return yield* Effect.fail(signal.reason);
			yield* signal ? Effect.raceFirst(init(), aborted(signal)) : init();
			return this;
		}).pipe(Effect.onError(() => Effect.ignore(this.close())));
	}

	protected requestApproval(request: Omit<ApprovalRequest, "respond">): Effect.Effect<boolean> {
		return Effect.callback(resume => {
			this.emit({ type: "approval", request: { ...request, respond: allow => resume(Effect.succeed(allow)) } });
		});
	}

	protected begin(): void {
		if (this.#busy) return;
		this.#busy = true;
		this.#lastText = "";
		this.emit({ type: "busy" });
	}

	protected message(text: string, questions?: readonly AsyncQuestion[], phase?: MessagePhase): void {
		if (!questions) text = text.trim();
		if (!text && !questions) return;
		this.#lastText = text;
		this.emit({ type: "message", text, ...(phase ? { phase } : {}), ...(questions ? { questions } : {}) });
	}

	protected finishTurn(interrupted: boolean, error?: string, failure?: Failure): void {
		if (interrupted) this.finish("interrupted");
		else if (error) this.finish("failed", error, failure);
		else this.finish("completed");
	}

	/** End the busy period. A failure the runtime did not classify is classified from its message. */
	protected finish(status: TurnOutcome["status"], error?: string, failure?: Failure): void {
		if (!this.#busy) return;
		this.#busy = false;
		const failed =
			status === "failed"
				? (failure ?? classifyFailure({ message: error ?? "the agent failed", limits: this.limits }))
				: undefined;
		this.emit({
			type: "idle",
			outcome: {
				status,
				text: this.#lastText,
				...(error === undefined ? {} : { error }),
				...(failed ? { failure: failed } : {}),
			},
		});
	}
}

/** A short, single-line rendering of `value` for tool headers. */
export function oneLine(value: unknown, max = 240): string {
	const text = (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max)}…` : text;
}
