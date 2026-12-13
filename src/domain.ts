// Pirex's domain model: the records it writes to disk and hands between processes.
//
// Each record read back from disk is a pi-schema schema, the static type it validates to, and a compiled check, so
// one definition gives both the type and the narrowing of the parsed JSON. Records are checked where they are read
// (`readRecord` in fsutil.ts); a record that does not match is an error naming the file and the offending fields.
// Schemas are open: unknown extra fields are kept, as a newer Pirex may add some.
//
// `run.json`, `session.json`, `child.json` and `result.json` carry a `version` and are read through migrate.ts, which
// upgrades older versions to the schemas here and refuses newer ones. Changing one of those schemas needs an upgrade
// there.
import {
	arr,
	bool,
	compile,
	int,
	map,
	nul,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	recursive,
	type Schema,
	type Static,
	str,
	union,
	type Validator,
} from "@earendil-works/pi-schema";
import { ACCESS_MODES, FAILURE_KINDS, type FailureKind } from "./agents/types.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

const open = { open: true } as const;

/** Any JSON value (an opaque payload). */
export const JsonValueSchema: Schema<JsonValue> = recursive<JsonValue>("pirex:json", self =>
	union([nul(), bool(), num(), str(), arr(self), map(self)]),
);

// ── attachments ────────────────────────────────────────────────────────────────────────────────────────────────────

export const ATTACHMENT_KINDS = ["image", "file"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * A file or image attached to a message: by the person (composer, `--attach`), by the parent (`delegate`), or sent
 * back by an agent. Pirex keeps its own copy (`path`, under the conversation's `attachments/` directory), so the
 * transcript shows it again when the conversation reopens, whatever happened to the original.
 */
export const AttachmentSchema = obj(
	{
		kind: oneOf(ATTACHMENT_KINDS),
		/** A display name, sanitized (no directories, no control characters). */
		name: str(),
		/** Pirex's stored copy (absolute). */
		path: str(),
		/** Sniffed from the content, not taken from the name. */
		mime: str(),
		bytes: int(),
		sha256: str(),
		/** Images only: their size in pixels, read from the header. */
		width: opt(int()),
		height: opt(int()),
		/** Where it came from: the original path, `clipboard`, `agent`, or a tool. */
		source: opt(str()),
	},
	open,
);
export type Attachment = Static<typeof AttachmentSchema>;

// ── failures ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Why work failed (see `Failure` in agents/types.ts): its kind, the runtime's message, and when a usage limit resets. */
export const FailureSchema = obj({ kind: oneOf(FAILURE_KINDS), message: str(), resetsAt: opt(str()) }, open);

// ── run.json ───────────────────────────────────────────────────────────────────────────────────────────────────────

export const RunManifestSchema = obj(
	{
		/** The record's version (migrate.ts); this schema is the current one. */
		version: int(),
		runId: str(),
		createdAt: str(),
		workspace: str(),
		/** Null until an interactive run's first message. */
		task: nullable(str()),
		/** Files attached to the task (`--attach`, or the first message typed with attachments). */
		taskAttachments: opt(arr(AttachmentSchema)),
		/** The parent's agent reference (`codex`, `claude:claude-opus-5-5`, a registered ACP agent, ...). */
		agent: str(),
		effort: opt(str()),
		/** The default agent for children; null means the parent's. */
		childAgent: nullable(str()),
		access: oneOf(ACCESS_MODES),
		rex: obj({ sessionId: str(), created: bool() }, open),
		/** Null when the command line gave a value JSON cannot hold (NaN); the default then applies. */
		maxWorkerLaunches: nullable(num()),
		keepWorkerPanes: bool(),
		/** Children `delegate` may start in this run, in all (`--max-children`); absent or null: the default. */
		maxChildren: opt(nullable(int())),
		/** Children that may work at once (`--max-concurrent-children`); absent or null: the default. */
		maxConcurrentChildren: opt(nullable(int())),
		/** False (`--no-auto-resume`): a usage limit fails the work instead of waiting for the reset. Absent means true. */
		autoResume: opt(bool()),
	},
	open,
);
export type RunManifest = Static<typeof RunManifestSchema>;

// ── session.json (run dir and each child dir) ──────────────────────────────────────────────────────────────────────

export const HANDOFF_STRATEGIES = ["full_thread_summary", "delta_since_target_last_seen"] as const;
export type HandoffStrategy = (typeof HANDOFF_STRATEGIES)[number];

/**
 * Context owed to the active provider session after a switch from another provider (handoff.ts). It is rendered from
 * the transcript when the next prompt is sent and marked `injected` when the harness acknowledges that prompt.
 */
export const PendingHandoffSchema = obj(
	{
		state: oneOf(["pending", "injected"]),
		strategy: oneOf(HANDOFF_STRATEGIES),
		/** The provider the conversation came from. */
		from: str(),
		/** The first transcript entry (index) the handoff covers. */
		since: int(),
		at: str(),
		injectedAt: opt(str()),
	},
	open,
);
export type PendingHandoff = Static<typeof PendingHandoffSchema>;

/** The agent runtime's own conversation: what `resume`, `attach`, and a relaunched worker reopen. */
export const SessionRecordSchema = obj(
	{
		/** The record's version (migrate.ts); absent in records written before records carried one. */
		version: opt(int()),
		agent: str(),
		sessionId: str(),
		effort: opt(str()),
		model: nullable(str()),
		startedAt: str(),
		updatedAt: str(),
		/** Absolute transcript entry count at the last /new. Earlier entries are archival only. */
		contextStart: opt(int()),
		unused: opt(bool()),
		/** `seen`: how many transcript entries that session had seen when the pane switched away from it. */
		previous: opt(
			arr(obj({ agent: str(), effort: opt(str()), sessionId: str(), startedAt: str(), seen: opt(int()) }, open)),
		),
		handoff: opt(PendingHandoffSchema),
	},
	open,
);
export type SessionRecord = Static<typeof SessionRecordSchema>;

// ── child limits ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Which per-run limit on children a refused delegation hit. */
export type ChildLimitKind = "max_children" | "max_concurrent_children";

/** The limits a run applies when its manifest leaves them unset. */
export const DEFAULT_CHILD_LIMITS = { maxChildren: 8, maxConcurrentChildren: 4 } as const;

// ── children/<id>/child.json ───────────────────────────────────────────────────────────────────────────────────────

export const LAUNCH_PLACEMENTS = ["pending", "placed", "adopted", "unconfirmed", "failed"] as const;
export type LaunchPlacement = (typeof LAUNCH_PLACEMENTS)[number];

/** One launch of a child's worker in a Rex pane. */
export const LaunchSchema = obj(
	{
		n: int(),
		at: str(),
		sessionId: str(),
		label: str(),
		placement: oneOf(LAUNCH_PLACEMENTS),
		windowId: opt(str()),
		blockId: opt(str()),
		ended: opt(obj({ at: str(), reason: str() }, open)),
	},
	open,
);
export type Launch = Static<typeof LaunchSchema>;

export const ChildManifestSchema = obj(
	{
		/** The record's version (migrate.ts); absent in records written before records carried one. */
		version: opt(int()),
		childId: str(),
		runId: str(),
		workspace: str(),
		/** The child's agent reference. */
		agent: str(),
		task: str(),
		/** Files the parent attached to the task, copied into the child's directory. */
		attachments: opt(arr(AttachmentSchema)),
		createdAt: str(),
		launches: arr(LaunchSchema),
	},
	open,
);
export type ChildManifest = Static<typeof ChildManifestSchema>;

// ── children/<id>/result.json ──────────────────────────────────────────────────────────────────────────────────────

export const CHILD_STATUSES = ["done", "failed", "cancelled"] as const;

/** What a child's worker records once the delegated task's work ends; the parent delivers it as a message. */
export const ChildResultSchema = obj(
	{
		/** The record's version (migrate.ts); absent in records written before records carried one. */
		version: opt(int()),
		childId: str(),
		agent: str(),
		model: nullable(str()),
		finishedAt: str(),
		launch: int(),
		status: oneOf(CHILD_STATUSES),
		/** The agent's last message ("" when it gave none). */
		answer: str(),
		reason: nullable(str()),
		/**
		 * An earlier worker was cut off while the agent worked on the task, so the agent was told to check the
		 * workspace and finish it: changes from the cut-off attempt may be partial.
		 */
		interrupted: bool(),
		/** Images the agent sent back while it worked on the task (bounded); delivered to the parent with the result. */
		attachments: opt(arr(AttachmentSchema)),
		/** When `status` is `failed`: what kind of failure, so the parent can wait, retry, or use another agent. */
		failure: opt(FailureSchema),
	},
	open,
);
export type ChildResult = Static<typeof ChildResultSchema>;
export type ChildStatus = ChildResult["status"];

/** What the supervisor reports instead of a result once the launch limit is spent. Never written to disk. */
export type WorkerMissing = {
	readonly status: "worker_missing";
	readonly childId: string;
	readonly reason: string;
};

/** What a delegation delivers to the parent: the child's recorded result, or that it has no worker. */
export type Delivery = ChildResult | WorkerMissing;

/** `children/<id>/delivered.json`: the parent has been told the child's outcome. */
export const DeliveredSchema = obj({ at: str(), status: str() }, open);
export type Delivered = Static<typeof DeliveredSchema>;

/** `children/<id>/started.json`: a worker sent the delegated task to the agent (a relaunch then continues it). */
export const StartedSchema = obj({ at: str(), launch: int(), sessionId: str() }, open);
export type Started = Static<typeof StartedSchema>;

// ── children/<id>/approval.json ────────────────────────────────────────────────────────────────────────────────────

/** How an approval request ended: the person allowed or declined it, or it was withdrawn unanswered. */
export const APPROVAL_OUTCOMES = ["allowed", "declined", "cancelled"] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

/** One question a child's agent is waiting on. */
export const PendingApprovalSchema = obj(
	{
		/** Unique within the run (events name it too). */
		id: str(),
		/** What the agent asks to do, as its pane shows it (`allow <summary>`). */
		summary: str(),
		/** The tool or kind of action asking, when the runtime says (`Bash`, `command`, `edit`). */
		tool: nullable(str()),
		requestedAt: str(),
	},
	open,
);
export type PendingApproval = Static<typeof PendingApprovalSchema>;

/**
 * `children/<id>/approval.json`: the child's agent waits for the person to answer in its pane. Written atomically by
 * the worker while at least one request is pending, removed once none is. Only meaningful while a worker holds the
 * child's lock: a worker that died leaves it behind, and the next one removes it.
 */
export const ApprovalStateSchema = obj(
	{ childId: str(), launch: int(), pid: int(), requests: arr(PendingApprovalSchema) },
	open,
);
export type ApprovalState = Static<typeof ApprovalStateSchema>;

// ── result.json (the run's) ────────────────────────────────────────────────────────────────────────────────────────

export const ParentResultSchema = obj(
	{
		/** The record's version (migrate.ts); absent in records written before records carried one. */
		version: opt(int()),
		runId: str(),
		finishedAt: str(),
		status: oneOf(["done", "failed", "interrupted"]),
		answer: str(),
		reason: nullable(str()),
		failure: opt(FailureSchema),
	},
	open,
);
export type ParentResult = Static<typeof ParentResultSchema>;

// ── inbox/<id>.json (run dir and each child dir) ────────────────────────────────────────────────────────────────────

/** What a message between agents of a run is (messages.ts). */
export const MESSAGE_KINDS = ["message", "reply", "result"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** Messages `send_message` may send in one run, in all (replies and results are bounded by them and by children). */
export const MESSAGE_LIMIT = 50;

/**
 * One message from an agent of the run to another (`parent`, or a child ID), in the recipient's inbox. Written once,
 * exclusively; never changed afterwards (delivery is recorded beside it, in `<id>.delivered` and `<id>.answered`).
 * `message` is sent with `send_message` and gets the recipient's final message of the turn it lands in back as a
 * `reply` (`inReplyTo` its ID). `result` is a child's result, posted by the parent's supervisor.
 */
export const AgentMessageSchema = obj(
	{
		/** The record's version (migrate.ts). */
		version: opt(int()),
		id: str(),
		from: str(),
		to: str(),
		kind: oneOf(MESSAGE_KINDS),
		/** The sender's agent reference, when known (shown with the message). */
		agent: opt(str()),
		/** As the recipient's agent gets it: a result is already formatted; a message or reply gets a header line. */
		text: str(),
		/** Pirex's copies, in the recipient's attachments directory. */
		attachments: opt(arr(AttachmentSchema)),
		inReplyTo: opt(str()),
		/** A result's status (`done`, `failed`, `cancelled`, `worker_missing`), recorded in `delivered.json` too. */
		status: opt(str()),
		sentAt: str(),
	},
	open,
);
export type AgentMessage = Static<typeof AgentMessageSchema>;

// ── usage-wait.json (run dir and each child dir) ───────────────────────────────────────────────────────────────────

/**
 * A conversation paused by a usage limit, waiting for the reset to carry on on the same session. Present only while it
 * waits; a reopened conversation (`resume`, `attach`, a relaunched worker) picks the wait up from here.
 */
export const UsageWaitSchema = obj(
	{
		since: str(),
		/** When the usage limit resets. */
		resetsAt: str(),
		/** When Pirex tells the agent to continue: the reset plus a small jitter. */
		resumeAt: str(),
		agent: str(),
		sessionId: str(),
		failure: FailureSchema,
	},
	open,
);
export type UsageWait = Static<typeof UsageWaitSchema>;

// ── transcript.jsonl (run dir and each child dir) ──────────────────────────────────────────────────────────────────

export type AsyncQuestion = {
	readonly title: string;
	readonly options: readonly string[] | null;
};

const AsyncQuestionsSchema: Schema<readonly AsyncQuestion[]> = arr(
	obj({ title: str({ pattern: "\\S" }), options: nullable(arr(str())) }, open),
	{ minItems: 1 },
);
export const asyncQuestions = compile(AsyncQuestionsSchema);

export const TRANSCRIPT_KINDS = [
	"task",
	"user",
	"steer",
	"pirex",
	"message",
	"reasoning",
	"tool",
	"tool-done",
	"media",
	"notice",
	"busy",
	"idle",
	"handoff",
] as const;
export type TranscriptKind = (typeof TRANSCRIPT_KINDS)[number];

/**
 * One line of a conversation as Pirex saw it; panes replay it when they reopen the conversation. What was sent (task,
 * user, steer, pirex) carries its attachments; `media` is an image or file an agent (or one of its tools, `id`) sent.
 * `tool-done` keeps the tail of the tool's output (`output`). `handoff` is the context Pirex sent a provider after a
 * switch (`text`, exactly as sent), from provider `from`, with `items` included and `omitted` left out.
 */
export const TranscriptEntrySchema = obj(
	{
		at: str(),
		kind: oneOf(TRANSCRIPT_KINDS),
		// Keep messages readable when a provider adds a new phase or leaves it null.
		phase: opt(nullable(str())),
		questions: opt(AsyncQuestionsSchema),
		from: opt(str()),
		agent: opt(str()),
		text: opt(str()),
		id: opt(str()),
		name: opt(str()),
		ok: opt(bool()),
		status: opt(str()),
		level: opt(str()),
		attachments: opt(arr(AttachmentSchema)),
		/** `idle` of failed work: what kind of failure. */
		failure: opt(FailureSchema),
		output: opt(str()),
		changedPaths: opt(arr(str())),
		items: opt(int()),
		omitted: opt(int()),
	},
	open,
);
export type TranscriptEntry = Static<typeof TranscriptEntrySchema>;

// ── small records ──────────────────────────────────────────────────────────────────────────────────────────────────

/** `launch-<n>.exit.json`: how the worker of launch n ended, written by its pane wrapper (pane.ts). */
export const LaunchExitSchema = obj({ code: int(), at: str(), pid: int() }, open);
export type LaunchExit = Static<typeof LaunchExitSchema>;

export const LOCK_ROLES = ["parent", "worker", "supervisor", "prune", "mailbox"] as const;
export type LockRole = (typeof LOCK_ROLES)[number];

/** `<base>.owner.json`: who holds a writer lock. Informational; never decides ownership. */
export const StoreOwnerSchema = obj(
	{
		role: oneOf(LOCK_ROLES),
		pid: int(),
		host: str(),
		acquiredAt: str(),
		runId: opt(str()),
		childId: opt(str()),
		launch: opt(int()),
		interactive: opt(bool()),
		/** The Rex block (pane) running this interactive Pirex process, when known. */
		blockId: opt(str()),
		/** The Rex session holding `blockId`, when known. */
		rexSessionId: opt(str()),
		/** True when Pirex created this pane for the worker/reopened instance (safe to close on parent exit). */
		ownedPane: opt(bool()),
	},
	open,
);
export type StoreOwner = Static<typeof StoreOwnerSchema>;
/** What a lock taker adds to its owner record. */
export type StoreOwnerInfo = Pick<
	StoreOwner,
	"runId" | "childId" | "launch" | "interactive" | "blockId" | "rexSessionId" | "ownedPane"
>;

/** `stop.json`: parent requested this child worker to exit cleanly and close its owned pane. */
export const StopRequestSchema = obj(
	{
		requestedAt: str(),
		pid: opt(int()),
		closePane: opt(bool()),
	},
	open,
);
export type StopRequest = Static<typeof StopRequestSchema>;

/** `cancel.json`: cancellation was requested. Only its presence matters. */
export type CancelRequest = {
	readonly requestedAt: string;
	readonly by?: number | "operator" | "parent";
	readonly pid?: number;
};

/** `PIREX_TEST_HOOKS`: fault injection for Pirex's own acceptance tests (see testhooks.ts). */
export const TestHooksSchema = obj(
	{
		startupTimeoutMs: opt(num()),
		crashAfterPlacement: opt(bool()),
		holdWorkerUntil: opt(str()),
		workerEnv: opt(map(str())),
		clipboardImage: opt(str()),
		/** The most added to a usage-limit reset before resuming (default 20 s). */
		usageJitterMs: opt(num()),
	},
	open,
);
export type TestHooks = Static<typeof TestHooksSchema>;

// ── events.jsonl ───────────────────────────────────────────────────────────────────────────────────────────────────

type Event<T extends string, Fields> = { readonly at: string; readonly type: T } & Fields;

/** Every event Pirex appends to a run's `events.jsonl`. */
export type RunEvent =
	| Event<"run_created", { runId: string; agent: string; childAgent: string | null; rexSessionId: string }>
	| Event<"parent_opened", { pid: number; agent: string; sessionId: string; resumed: boolean }>
	| Event<"parent_settled", { status: ParentResult["status"] }>
	| Event<"cancel_requested", { childId: string; by?: "operator" | "parent" }>
	| Event<"delegation_refused", { agent: string | null; reason: string; limit?: ChildLimitKind }>
	| Event<"child_created", { childId: string; agent: string }>
	| Event<
			"worker_launched" | "worker_relaunched",
			{ childId: string; launch: number; windowId?: string; blockId?: string }
	  >
	| Event<"worker_adopted", { childId: string; launch: number; blockId: string }>
	| Event<"worker_missing", { childId: string; launch: number; reason: string }>
	| Event<"result_delivered", { childId: string; status: Delivery["status"] }>
	/** A message was put in `to`'s inbox (messages.ts). */
	| Event<"message_sent", { id: string; from: string; to: string; kind: MessageKind; inReplyTo?: string }>
	/** `to`'s agent was sent the message. */
	| Event<"message_delivered", { id: string; from: string; to: string; kind: MessageKind }>
	/** `send_message` refused a message (bad address, the run's message limit, an attachment). */
	| Event<"message_refused", { from: string; to: string; reason: string; limit?: "max_messages" }>
	| Event<
			"worker_started",
			{ childId: string; pid: number; launch: number; interactive: boolean; sessionId: string; resumed: boolean }
	  >
	| Event<"worker_refused", { childId: string; launch: number; reason: string }>
	| Event<
			"approval_requested",
			{ childId: string; launch: number; requestId: string; summary: string; tool: string | null }
	  >
	| Event<"approval_answered", { childId: string; launch: number; requestId: string; outcome: ApprovalOutcome }>
	| Event<"child_result", { childId: string; status: ChildStatus; failure?: FailureKind }>
	/** A conversation (the parent's, or a child's with `childId`) started or stopped waiting for a usage reset. */
	| Event<"usage_wait_started", { childId?: string; resetsAt: string; resumeAt: string; agent: string }>
	| Event<"usage_wait_ended", { childId?: string; reason: "reset" | "resumed" | "message" | "cancelled" }>
	/** A turn failed on a transient error and Pirex asked the agent to carry on. */
	| Event<"turn_retried", { childId?: string; attempt: number; delayMs: number; message: string }>;
export type RunEventType = RunEvent["type"];

/** An event line as read back: any JSON object with a `type` (older or foreign lines are kept as they are). */
export const LoggedEventSchema = obj({ type: str(), at: opt(str()) }, open);
export const JsonObjectSchema: Schema<JsonObject> = map(JsonValueSchema);
export type LoggedEvent = Static<typeof LoggedEventSchema> & JsonObject;

// ── validators ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A runtime check for one kind of record, with its name and a description of what is wrong, for error messages. */
export type RecordKind<T> = {
	readonly name: string;
	readonly check: (value: unknown) => value is T;
	readonly problems: (value: unknown) => string;
};

const describe = (validator: Validator<unknown>, value: unknown): string =>
	validator
		.errors(value)
		.map(error => `${error.path || "/"} ${error.message}`)
		.join("; ");

/** The record kind of a schema. */
export function recordKind<T>(name: string, schema: Schema<T>): RecordKind<T> {
	const validator = compile(schema);
	return { name, check: validator.check, problems: value => describe(validator, value) };
}

const jsonObject = compile(JsonObjectSchema);

/** The record kind of JSON objects that match `schema`: its typed fields, and every other field as JSON. */
export function jsonObjectKind<T>(name: string, schema: Schema<T>): RecordKind<T & JsonObject> {
	const validator = compile(schema);
	return {
		name,
		check: (value: unknown): value is T & JsonObject => jsonObject.check(value) && validator.check(value),
		problems: value => (jsonObject.check(value) ? describe(validator, value) : describe(jsonObject, value)),
	};
}

export const Records = {
	run: recordKind("run manifest", RunManifestSchema),
	session: recordKind("session record", SessionRecordSchema),
	child: recordKind("child record", ChildManifestSchema),
	childResult: recordKind("child result", ChildResultSchema),
	delivered: recordKind("delivery record", DeliveredSchema),
	started: recordKind("task start record", StartedSchema),
	approval: recordKind("pending approval record", ApprovalStateSchema),
	parentResult: recordKind("run result", ParentResultSchema),
	usageWait: recordKind("usage wait record", UsageWaitSchema),
	message: recordKind("agent message", AgentMessageSchema),
	transcript: recordKind("transcript entry", TranscriptEntrySchema),
	launchExit: recordKind("worker exit record", LaunchExitSchema),
	owner: recordKind("lock owner record", StoreOwnerSchema),
	stopRequest: recordKind("worker stop record", StopRequestSchema),
	testHooks: recordKind("PIREX_TEST_HOOKS value", TestHooksSchema),
	event: jsonObjectKind("event", LoggedEventSchema),
} as const;

/** Validate `value` as `kind`, or throw an error that names `where` and every offending field. */
export function parseRecord<T>(kind: RecordKind<T>, value: unknown, where: string): T {
	if (kind.check(value)) return value;
	throw new Error(`${where} is not a valid ${kind.name}: ${kind.problems(value)}`);
}
