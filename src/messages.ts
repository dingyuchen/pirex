// Messages between the agents of a run. Every conversation of a run is an agent with an address: `parent`, and each
// child by its ID (`c-1a2b3c4d5e`). Any of them can message any other with the `send_message` tool (mcp.ts), and the
// parent's supervisor posts each child's result the same way (parent.ts).
//
// Transport: a mailbox per conversation, `inbox/` in its directory (layout.ts). A message is a record
// (`AgentMessage` in domain.ts), created exclusively and atomically as `<id>.json` and never changed. The recipient's
// process (the one driving the parent, or the child's worker) runs an `InboxPump` while the conversation is open: it
// sends each message to the agent with `Conversation.deliver`, in `sentAt` order, steering it if it is busy and
// starting a turn if it is idle, and records `<id>.delivered` only once the agent was sent it. So delivery is at least
// once: a process that dies in between delivers the message again when the conversation reopens, and messages sent
// while the recipient is closed wait in its inbox until then. Within one process a message is delivered once.
//
// Replies: the recipient's final message at the end of the turn a `message` lands in (the turn it starts, or the one
// it steers) goes back to the sender as a `reply`, and `<id>.answered` records that the turn ended. A `reply` or a
// `result` never gets a reply, so two agents cannot answer each other forever, and `send_message` refuses more than
// MESSAGE_LIMIT messages per run.
import { attempt, Effect, Result, runDetached } from "./effect.ts";
import fs from "node:fs";
import { attachmentsDir, checkToolPath, importFile, LIMITS } from "./attachments.ts";
import type { TurnOutcome } from "./agents/types.ts";
import type { Conversation } from "./conversation.ts";
import {
	type AgentMessage,
	type Attachment,
	MESSAGE_LIMIT,
	type MessageKind,
	Records,
	type RunManifest,
} from "./domain.ts";
import {
	appendEvent,
	createJsonExclusive,
	errorMessage,
	randomHex,
	readRecordLenient,
	requireRecord,
	writeJsonAtomic,
} from "./fsutil.ts";
import { childPaths, inboxFiles, isChildId, isMessageId, runPaths } from "./layout.ts";
import { acquireStoreLock, probeStoreLock } from "./lock.ts";

/** The parent's address. */
export const PARENT = "parent";

/** Whether `value` is an agent's address: `parent`, or a child ID (so it names a directory of the run, never a path). */
export const isAddress = (value: string): boolean => value === PARENT || isChildId(value);

/** A message `send_message` refuses: a bad address or attachment, or the run's limit (`limit`). */
export class MessageError extends Error {
	constructor(
		message: string,
		readonly limit?: "max_messages",
	) {
		super(message);
		this.name = "MessageError";
	}
}

/** Where an agent's conversation lives: its inbox, transcript (attachments beside it), session record, and lock. */
export function agentFiles(
	runDir: string,
	address: string,
): { inbox: string; transcript: string; session: string; lock: string; manifest: string } {
	if (!isAddress(address))
		throw new MessageError(
			`${JSON.stringify(address)} is not an agent of this run: use "parent" or a child ID such as c-1a2b3c4d5e`,
		);
	const { inbox, transcript, session, lock, manifest } =
		address === PARENT ? runPaths(runDir) : childPaths(runDir, address);
	return { inbox, transcript, session, lock, manifest };
}

/** The inbox directory of `address`. */
export const inboxOf = (runDir: string, address: string): string => agentFiles(runDir, address).inbox;

/** Whether `address` names an agent that exists in the run (the parent always does). */
export function agentExists(runDir: string, address: string): boolean {
	return isAddress(address) && fs.existsSync(agentFiles(runDir, address).manifest);
}

/** The agent reference `address` runs on now (its session's, else its manifest's), when it can be read. */
export function agentOf(runDir: string, address: string): string | undefined {
	const files = agentFiles(runDir, address);
	const session = readRecordLenient(Records.session, files.session);
	if (session) return session.agent;
	if (address === PARENT) return readRecordLenient(Records.run, files.manifest)?.agent;
	return readRecordLenient(Records.child, files.manifest)?.agent;
}

/**
 * Whether `address`'s conversation is open now: the process that drives it (the parent's, or the child's worker)
 * holds its lock, so its inbox pump delivers what arrives. A supervisor holding a child's lock briefly does not count.
 */
export function isOpen(runDir: string, address: string): boolean {
	const probe = probeStoreLock(agentFiles(runDir, address).lock);
	return probe.held && (probe.owner?.role === "parent" || probe.owner?.role === "worker");
}

/** A message in an inbox, with what happened to it. */
export type InboxItem = { readonly message: AgentMessage; readonly delivered: boolean; readonly answered: boolean };

/** Every readable message in `inbox`, oldest first (`sentAt`, then ID). */
export function readInbox(inbox: string): InboxItem[] {
	const read = attempt(() => fs.readdirSync(inbox));
	if (Result.isFailure(read)) {
		const error = read.failure;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const names = read.success;
	const items: InboxItem[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const id = name.slice(0, -".json".length);
		if (!isMessageId(id)) continue;
		const files = inboxFiles(inbox, id);
		const message = readRecordLenient(Records.message, files.message);
		if (!message || message.id !== id) continue;
		items.push({ message, delivered: fs.existsSync(files.delivered), answered: fs.existsSync(files.answered) });
	}
	return items.sort(
		(a, b) => a.message.sentAt.localeCompare(b.message.sentAt) || a.message.id.localeCompare(b.message.id),
	);
}

/** Messages agents sent with `send_message` in the run so far (every inbox), for MESSAGE_LIMIT. */
export function countMessages(runDir: string): number {
	const { inbox, children } = runPaths(runDir);
	const inboxes = [inbox];
	for (const id of fs.existsSync(children) ? fs.readdirSync(children) : [])
		if (isChildId(id)) inboxes.push(childPaths(runDir, id).inbox);
	return inboxes.reduce(
		(sum, inbox) => sum + readInbox(inbox).filter(item => item.message.kind === "message").length,
		0,
	);
}

/**
 * Messages the parent sent that still await their reply turn in a conversation that is open: the recipient's turn has
 * not ended (no `answered`). A closed recipient's do not count: they wait for its pane to be reopened.
 */
export function awaitingReplies(runDir: string, from: string = PARENT): number {
	const children = runPaths(runDir).children;
	let waiting = 0;
	for (const id of fs.existsSync(children) ? fs.readdirSync(children) : []) {
		if (!isChildId(id) || id === from) continue;
		const due = readInbox(childPaths(runDir, id).inbox).filter(
			item => item.message.from === from && item.message.kind === "message" && !item.answered,
		);
		if (due.length && isOpen(runDir, id)) waiting += due.length;
	}
	return waiting;
}

/** The ID of the message carrying a child's result: one per child, so posting it again changes nothing. */
export const resultMessageId = (childId: string): string => `r-${childId}`;

const newMessageId = (): string => `m-${Date.now().toString(36)}-${randomHex(4)}`;

/** What `postMessage` writes, without what it fills in itself. */
export type Outgoing = {
	readonly from: string;
	readonly to: string;
	readonly kind: MessageKind;
	readonly text: string;
	readonly agent?: string | undefined;
	readonly attachments?: readonly Attachment[] | undefined;
	readonly inReplyTo?: string | undefined;
	readonly status?: string | undefined;
	/** A fixed ID (a result's); default: a new one. */
	readonly id?: string | undefined;
};

/**
 * Put a message in `to`'s inbox, created exclusively and atomically, and log `message_sent`. With a fixed `id` that is
 * already there, nothing is written and `created` is false. Checks the addresses, not the run's limit (`sendMessage`).
 */
export function postMessage(runDir: string, outgoing: Outgoing): { message: AgentMessage; created: boolean } {
	const { from, to, id: fixed, ...rest } = outgoing;
	if (!isAddress(from)) throw new MessageError(`${JSON.stringify(from)} is not an agent of this run`);
	const inbox = inboxOf(runDir, to);
	if (fixed !== undefined && !isMessageId(fixed)) throw new Error(`invalid message ID ${JSON.stringify(fixed)}`);
	for (;;) {
		const id = fixed ?? newMessageId();
		const message: AgentMessage = {
			id,
			from,
			to,
			kind: rest.kind,
			...(rest.agent ? { agent: rest.agent } : {}),
			text: rest.text,
			...(rest.attachments?.length ? { attachments: [...rest.attachments] } : {}),
			...(rest.inReplyTo ? { inReplyTo: rest.inReplyTo } : {}),
			...(rest.status ? { status: rest.status } : {}),
			sentAt: new Date().toISOString(),
		};
		const file = inboxFiles(inbox, id).message;
		if (createJsonExclusive(file, message)) {
			appendEvent(runPaths(runDir).events, {
				at: message.sentAt,
				type: "message_sent",
				id,
				from,
				to,
				kind: message.kind,
				...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
			});
			return { message, created: true };
		}
		if (fixed !== undefined) {
			const existing = requireRecord(Records.message, file);
			return { message: existing, created: false };
		}
	}
}

/**
 * Send `text` from `from` to `to` as a `message` (the `send_message` tool), with `attachments` (paths, relative to the
 * workspace) imported into the recipient's attachments, under the same rules as `delegate`'s. Throws `MessageError`
 * for an unknown recipient, a message to oneself, or past the run's MESSAGE_LIMIT.
 */
export function sendMessage(
	runDir: string,
	run: RunManifest,
	{
		from,
		to,
		text,
		attachments = [],
		workspace = run.workspace,
	}: { workspace?: string; from: string; to: string; text: string; attachments?: readonly string[] },
): AgentMessage {
	if (!isAddress(from)) throw new MessageError(`${JSON.stringify(from)} is not an agent of this run`);
	const recipient = agentFiles(runDir, to);
	if (to === from) throw new MessageError("that is your own address; send to another agent of the run");
	if (!fs.existsSync(recipient.manifest))
		throw new MessageError(`${to} is not an agent of this run (list them with \`children\` or \`agents\`)`);
	if (!text.trim() && !attachments.length) throw new MessageError("the message is empty");
	if (attachments.length > LIMITS.maxPerMessage)
		throw new MessageError(`at most ${LIMITS.maxPerMessage} attachments per message`);
	for (const spec of attachments) checkToolPath(spec, runDir, run, workspace);
	using _lock = acquireStoreLock(runPaths(runDir).messageLock, { role: "mailbox", waitMs: 5000 });
	const sent = countMessages(runDir);
	if (sent >= MESSAGE_LIMIT) {
		throw new MessageError(
			`this run has already sent ${sent} of its ${MESSAGE_LIMIT} allowed agent-to-agent messages. No more can be sent in this run: ` +
				"carry on without it, or put what you need in your final message",
			"max_messages",
		);
	}
	const stored = attachments.map(spec => importFile(spec, attachmentsDir(recipient.transcript), { cwd: workspace }));
	return postMessage(runDir, { from, to, kind: "message", text, agent: agentOf(runDir, from), attachments: stored })
		.message;
}

/** `c-123 (claude)`, or `parent (codex)`: who sent a message, for its header. */
const sender = (message: AgentMessage): string => `${message.from}${message.agent ? ` (${message.agent})` : ""}`;

/** The first line Pirex puts before a message or reply (the TUI shows the rest under the sender's name). */
export const MESSAGE_HEADER = /^\[Pirex\] (?:Message|Reply) from [^\n]*\n/;

/** What the recipient's agent is sent: a result as the supervisor wrote it; a message or reply after a header line. */
export function messageText(message: AgentMessage): string {
	if (message.kind === "result") return message.text;
	const count = message.attachments?.length ?? 0;
	const files = count ? `, with ${count} attachment${count === 1 ? "" : "s"}` : "";
	if (message.kind === "reply")
		return `[Pirex] Reply from ${sender(message)} to your message${files}:\n${message.text}`;
	return `[Pirex] Message from ${sender(message)}${files}. Your final message this turn goes back to ${message.from} as the reply:\n${message.text}`;
}

/** The body of a message or reply as delivered, without Pirex's header line. */
export const messageBody = (text: string): string => text.replace(MESSAGE_HEADER, "");

/** What a reply says: the turn's final message, and how the turn ended when it did not complete. */
function replyText(outcome: TurnOutcome): string {
	const text = outcome.text.trim();
	if (outcome.status === "completed") return text || "(no final message)";
	const ended = `(the turn ended ${outcome.status}${outcome.error ? `: ${outcome.error.replace(/\s+/g, " ").slice(0, 300)}` : ""})`;
	return text ? `${ended}\n${text}` : ended;
}

export type InboxPumpOptions = {
	readonly runDir: string;
	/** Whose inbox: `parent` or a child ID. */
	readonly address: string;
	readonly conversation: Pick<Conversation, "deliver"> & { readonly session: { readonly agent: string } };
	readonly log?: ((line: string) => void) | undefined;
	readonly pollMs?: number | undefined;
	/** After a delivery fails, how long before the next try (default 1 s). */
	readonly retryMs?: number | undefined;
	/** Told once the agent was sent a message, before it is recorded delivered (a result: the child's `delivered.json`). */
	readonly delivered?: ((message: AgentMessage) => void) | undefined;
};

/**
 * Delivers one conversation's inbox while it is open (see the top of this file). Nothing happens until `start`;
 * `stop` delivers nothing more (a reply whose turn ends afterwards is still sent).
 */
export class InboxPump {
	readonly #options: InboxPumpOptions;
	readonly #inbox: string;
	/** Delivered by this process: never again, even when recording it failed. */
	readonly #unrecorded = new Set<string>();
	#timer: NodeJS.Timeout | undefined;
	#running = false;
	#stopped = false;
	#retryAt = 0;

	constructor(options: InboxPumpOptions) {
		this.#options = options;
		this.#inbox = inboxOf(options.runDir, options.address);
	}

	/** Start delivering, and keep looking for new messages. Does nothing once stopped or already started. */
	start(): void {
		if (this.#stopped || this.#timer) return;
		// Messages delivered by an earlier process whose turn it never saw end: that turn was cut off, so nothing waits
		// for their reply any more.
		for (const item of readInbox(this.#inbox)) {
			if (item.message.kind === "message" && item.delivered && !item.answered) this.#answered(item.message);
		}
		this.#timer = setInterval(
			() => runDetached(this.pass(), error => this.#options.log?.(`inbox: ${errorMessage(error)}`)),
			this.#options.pollMs ?? 300,
		);
	}

	stop(): void {
		this.#stopped = true;
		clearInterval(this.#timer);
	}

	get stopped(): boolean {
		return this.#stopped;
	}

	/** Messages in the inbox not delivered yet. */
	pending(): number {
		return readInbox(this.#inbox).filter(item => !item.delivered).length;
	}

	/** Deliver what is waiting, oldest first. A failed delivery stops the pass (order is kept) and is tried again later. */
	pass(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.#running || this.#stopped || !this.#timer || Date.now() < this.#retryAt) return;
			this.#running = true;
			return yield* Effect.gen({ self: this }, function* () {
				const pending = attempt(() => readInbox(this.#inbox).filter(item => !item.delivered));
				if (Result.isFailure(pending)) {
					this.#options.log?.(`inbox: ${errorMessage(pending.failure)}`);
					return;
				}
				if (!pending.success.length) return;

				for (const { message } of pending.success) {
					if (this.#stopped) return;
					if (this.#unrecorded.has(message.id)) {
						this.#record(message);
						continue;
					}
					let turn: Effect.Effect<TurnOutcome> | undefined;
					const delivery = yield* Effect.result(
						this.#options.conversation.deliver(
							messageText(message),
							message.attachments ?? [],
							{
								from: message.from,
								...(message.agent ? { agent: message.agent } : {}),
								name: message.kind,
							},
							message.kind === "message"
								? outcome => {
										turn = outcome;
									}
								: undefined,
						),
					);
					if (Result.isFailure(delivery)) {
						const error = delivery.failure;
						if (this.#stopped) return;
						this.#options.log?.(
							`${message.kind} ${message.id} from ${message.from}: not delivered: ${errorMessage(error)}; retrying`,
						);
						this.#retryAt = Date.now() + (this.#options.retryMs ?? 1000);
						return;
					}
					this.#unrecorded.add(message.id);
					this.#record(message);
					if (turn) yield* Effect.forkDetach(Effect.map(turn, outcome => this.#reply(message, outcome)));
				}
			}).pipe(
				Effect.catchDefect(error => Effect.sync(() => this.#options.log?.(`inbox: ${errorMessage(error)}`))),
				Effect.ensuring(
					Effect.sync(() => {
						this.#running = false;
					}),
				),
			);
		});
	}

	/** Record a message sent to the agent: the caller's hook first, then the marker, then the event. */
	#record(message: AgentMessage): void {
		const recorded = attempt(() => {
			this.#options.delivered?.(message);
			const at = new Date().toISOString();
			writeJsonAtomic(inboxFiles(this.#inbox, message.id).delivered, { at });
			this.#unrecorded.delete(message.id);
			appendEvent(runPaths(this.#options.runDir).events, {
				at,
				type: "message_delivered",
				id: message.id,
				from: message.from,
				to: message.to,
				kind: message.kind,
			});
		});
		if (Result.isFailure(recorded)) {
			const error = recorded.failure;
			this.#options.log?.(`${message.kind} ${message.id}: delivered, but not recorded: ${errorMessage(error)}`);
		}
	}

	#answered(message: AgentMessage): void {
		const answered = attempt(() => {
			writeJsonAtomic(inboxFiles(this.#inbox, message.id).answered, { at: new Date().toISOString() });
		});
		if (Result.isFailure(answered)) {
			const error = answered.failure;
			this.#options.log?.(`message ${message.id}: ${errorMessage(error)}`);
		}
	}

	#reply(message: AgentMessage, outcome: TurnOutcome): void {
		const sent = attempt(() => {
			postMessage(this.#options.runDir, {
				from: this.#options.address,
				to: message.from,
				kind: "reply",
				text: replyText(outcome),
				agent: this.#options.conversation.session.agent,
				inReplyTo: message.id,
			});
		});
		if (Result.isFailure(sent)) {
			const error = sent.failure;
			this.#options.log?.(`reply to ${message.from}: not sent: ${errorMessage(error)}`);
		}
		this.#answered(message);
	}
}

/** One line on whether `to` gets a message now, for the sender: so a model knows whether to expect a reply soon. */
export function deliveryNote(runDir: string, to: string): string {
	if (isOpen(runDir, to)) return `${to}'s pane is open, so it gets the message now (steering its work if it is busy).`;
	if (to !== PARENT) {
		const paths = childPaths(runDir, to);
		const working = !fs.existsSync(paths.result) && !fs.existsSync(paths.delivered);
		if (working)
			return `${to} is still working, but its worker is not up at the moment: it gets the message as soon as its worker starts.`;
	}
	const reopen = to === PARENT ? "pirex resume or pirex attach" : `pirex attach <run> --child ${to}`;
	return `${to}'s pane is closed: the message waits in its inbox until the pane is reopened (${reopen}). Don't wait for a reply.`;
}
