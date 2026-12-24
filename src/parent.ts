// The parent agent: the coordinator you talk to. `pirex run` creates a run and drives it to an answer; plain `pirex`
// talks to it in this terminal; `pirex resume` and `pirex attach` reopen it.
//
// The parent is an agent session like any other (Codex, Claude, or an ACP agent), started with Pirex Code Mode
// (mcp.ts), which gives it `delegate` and `send_message`. A delegation only records the child; the process driving the
// delegating agent supervises its direct children (supervise.ts): it launches the child's worker in a Rex pane, relaunches it
// if it goes missing, and when the child's result is recorded, posts it to the parent's inbox as a `result` message.
// The same process runs the parent's inbox pump (messages.ts), which sends the parent conversation each message from
// Pirex as it arrives (steering the parent if it is busy): children's results, and the messages and replies other
// agents of the run send it. The run's answer is the parent's last message once the parent is idle, every child's
// result has been delivered, its inbox is empty, and no open child is still answering one of its messages.
import { Cause, Fiber } from "effect";
import { attempt, Effect, fromPromise, Result, runDetached } from "./effect.ts";
import fs from "node:fs";
import path from "node:path";
import {
	defaultModel,
	formatAgentRef,
	listAgents,
	parseAgentRef,
	resolveAgentRef,
	startAgent,
} from "./agents/registry.ts";
import type { Access, AgentSession, FailureKind, TurnOutcome } from "./agents/types.ts";
import { pendingApprovals } from "./approvals.ts";
import { importFile } from "./attachments.ts";
import { childUsage, describeChildUsage, hasOutstandingChildren, listChildren } from "./children.ts";
import { attachmentsDir, Conversation, resumeLabel } from "./conversation.ts";
import { endsBusy, outcomeFromIdle, readTranscript } from "./transcript.ts";
import {
	type Attachment,
	type ChildManifest,
	type ChildWorktree,
	type Delivery,
	type ParentResult,
	Records,
	type RunManifest,
	type SessionRecord,
} from "./domain.ts";
import {
	appendEvent,
	appendLog,
	settleWithin,
	errorMessage,
	readRecord,
	readRecordLenient,
	requireRecord,
	sleep,
	writeJsonAtomic,
} from "./fsutil.ts";
import { inspectWorktree } from "./worktree.ts";
import { excludeStateDir } from "./git-exclude.ts";
import { hunkDiffLauncher } from "./hunk/launch.ts";
import { type ThreadHistory, workspaceThreads } from "./history.ts";
import { childPaths, defaultStateDir, inboxFiles, isChildId, newRunId, runPaths } from "./layout.ts";
import { currentPaneOwnerInfo, runLineage, stopDescendants, type StopDescendantsResult } from "./lineage.ts";
import { acquireStoreLock, type StoreLock, StoreLockedError } from "./lock.ts";
import { ThreadBusyError } from "./servers/thread.ts";
import { agentFiles, awaitingReplies, InboxPump, PARENT, postMessage, readInbox, resultMessageId } from "./messages.ts";
import { reportResume } from "./resume.ts";
import * as rex from "./rex.ts";
import { rebindDeadRexSession, reclaimOrphanedPaneLock, resolveCallerRexSession } from "./rex-session.ts";
import { testHooks } from "./testhooks.ts";
import { type SupervisorOptions, superviseChild } from "./supervise.ts";
export { parseDelivery } from "./tui/layout.ts";
import { clock } from "./tui/layout.ts";
import { handoffAfterReopen, paneModels, readSavedSession, sessionModel, type ModelSource } from "./models.ts";
import { parentTerminalTitle, savedTerminalTitle } from "./title.ts";
import type { ChatUI } from "./tui/index.tsx";
import { loadUI } from "./tui/load.ts";
import { quoteArgument } from "./windows.ts";

export function paneTools(agent: string) {
	const codex = parseAgentRef(agent).name === "codex";
	const prefix = codex ? "tools.pirex__" : "tools.pirex.";
	const instructions = codex
		? "Use the `pirex` namespace for Pirex operations. In Codex `exec`, use `text((await tools.pirex__agents({})).structuredContent)` and check `isError` on failures. If only the legacy `pirex_execute` tool is available, pass it JavaScript such as `return await tools.pirex.agents()`. "
		: "Use the `pirex_execute` tool for Pirex operations. Its `code` argument is a JavaScript program body. Call functions under `tools.pirex`, e.g. `return await tools.pirex.agents()`. ";
	const display =
		`Use \`await ${prefix}display({ path, markdown })\` to show a local screenshot, diagram or other image inline in this conversation. ` +
		"Pass path and an optional Markdown caption, or markdown alone for a formatted update. Reply normally for your final answer.";
	return { prefix, instructions, display };
}

export function parentInstructions(run: RunManifest, freshParent = false, agent = run.agent): string {
	const tools = paneTools(agent);
	const agents = listAgents()
		.filter(agent => agent.available)
		.map(agent => agent.name)
		.join(", ");
	return (
		"You are Pirex, a coordinator of coding agents. " +
		tools.instructions +
		(freshParent
			? `Once the first user task is clear, call \`await ${tools.prefix}set_title({ title: "Login tests" })\` with a short, descriptive task name for this terminal. You can set it only once. `
			: "") +
		"The `delegate` function " +
		"starts a child coding agent on a self-contained task in its own terminal pane, in the shared workspace " +
		`${run.workspace}, and returns at once. Each child's result arrives later as a message that starts with [Pirex]. ` +
		"For each new child, pass a distinct, short task-based `name` to `delegate` for its pane (e.g. Login tests). " +
		"Split larger requests into independent tasks and delegate them together so they run in parallel; give each task " +
		"everything the child needs, since it cannot see this conversation. For isolated parallel edits, pass `worktree: true` " +
		"to `delegate`. Each checkout starts at your committed HEAD. Results report the path, branch and Git status for review and merging. " +
		"Do small things yourself when delegating would be slower. After delegating, end your turn rather than " +
		"waiting or polling. Files the user attaches arrive with a note giving the path where Pirex saved each; to give a " +
		"child an attached file, pass those paths in `delegate`'s `attachments`. When results arrive (with any images a " +
		"child sent back attached), check them, delegate follow-ups if needed, and finally summarize for the " +
		`user, including failures. Omit provider/model/effort for the default child agent, or specify \`provider\` ` +
		`(available: ${agents}), \`model\`, and/or \`effort\` per task. Tools \`children\` and \`cancel_child\` list and stop your direct children. Children can delegate too. Use \`agents\` to see the whole run. ` +
		"Use `delegate` with only `child_id` and `provider`, `model`, and/or `effort` to change an open child's model or effort without " +
		"starting a turn, even after its result arrives. A queued switch waits for current work to end. " +
		"`send_message` sends a child a message: a correction while it works, or a follow-up while its pane is still open " +
		"(completed child panes close automatically once their result reaches you, and can be reopened via `/lineage` or `attach`). " +
		"A child may also message you mid-task with a question or a " +
		"blocker. Messages and replies arrive as [Pirex] messages; when one asks you something, your final message of " +
		"that turn goes back to the sender as the reply. Don't wait or poll for replies: carry on, or end your turn. " +
		tools.display
	);
}

/** What a run is created with (`pirex run`, plain `pirex`). Unset values take their defaults. */
export type CreateRunOptions = {
	/** The task; null for an interactive run, whose first message becomes its task. */
	task: string | null;
	agent?: string | undefined;
	effort?: string | undefined;
	childAgent?: string | undefined;
	access?: Access | undefined;
	workspace?: string | undefined;
	stateDir?: string | undefined;
	rexSession?: string | undefined;
	/** Open children in the Rex session holding the caller's pane (`$REX_BLOCK`), when there is one. */
	sessionOfCaller?: boolean;
	/** False (`--no-auto-resume`): fail on a usage limit instead of waiting for its reset. */
	autoResume?: boolean | undefined;
	maxWorkerLaunches?: number | undefined;
	keepWorkerPanes?: boolean;
	/** Files to attach to the task (paths relative to the current directory), copied into the run. */
	attachments?: readonly string[] | undefined;
};

/** Create a run: check the agents, pick the explicit Rex session, write the manifest. Returns the run directory. */
export function createRun(options: CreateRunOptions): Effect.Effect<string, unknown> {
	return Effect.gen(function* () {
		const workspace = path.resolve(options.workspace ?? process.cwd());
		if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory())
			return yield* Effect.fail(new Error(`Workspace ${workspace} is not a directory`));
		const { agent, effort } = options.agent
			? { agent: resolveAgentRef(options.agent), effort: options.effort }
			: defaultModel();
		const childAgent = options.childAgent ? resolveAgentRef(options.childAgent) : null;

		const runId = newRunId();
		const stateDir = path.resolve(options.stateDir ?? defaultStateDir(workspace));
		const runDir = path.join(stateDir, "runs", runId);

		const manifest = yield* Effect.gen(function* () {
			// Attachments first: a missing or oversized file stops the run before anything else is created.
			const taskAttachments = (options.attachments ?? []).map(spec =>
				importFile(spec, attachmentsDir(runPaths(runDir).transcript)),
			);

			let sessionId: string | undefined;
			const callerBlock = process.env["REX_BLOCK"]?.trim();
			if (options.rexSession) sessionId = yield* rex.resolveSession(options.rexSession);
			else if (options.sessionOfCaller && callerBlock) {
				sessionId = yield* rex
					.resolveSession(callerBlock)
					.pipe(Effect.catch(error => (rex.isTargetNotFound(error) ? Effect.succeed(undefined) : Effect.fail(error))));
			}
			const created = sessionId === undefined;
			sessionId ??= yield* rex.createSession(`pirex ${runId}`, { cwd: workspace });

			const manifest: RunManifest = {
				runId,
				createdAt: new Date().toISOString(),
				workspace,
				task: options.task ?? null,
				...(taskAttachments.length ? { taskAttachments } : {}),
				agent,
				...(effort ? { effort } : {}),
				childAgent,
				access: options.access ?? "full",
				rex: { sessionId, created },
				maxWorkerLaunches: options.maxWorkerLaunches ?? 2,
				keepWorkerPanes: options.keepWorkerPanes ?? true,
				...(options.autoResume === false ? { autoResume: false } : {}),
			};
			fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
			excludeStateDir(workspace, stateDir);
			writeJsonAtomic(runPaths(runDir).manifest, manifest);
			return manifest;
		}).pipe(Effect.onError(() => Effect.sync(() => fs.rmSync(runDir, { recursive: true, force: true }))));
		appendEvent(runPaths(runDir).events, {
			at: manifest.createdAt,
			type: "run_created",
			runId,
			agent,
			childAgent,
			rexSessionId: manifest.rex.sessionId,
		});
		return runDir;
	});
}

export const shutdownSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type Log = (line: string) => void;

/** What the parent model is told to do about each kind of failure (on the same line as the status). */
const FAILURE_ADVICE: Record<FailureKind, string> = {
	usage_limit: "Its account hit a usage limit. To carry on now, delegate again with another `provider`.",
	auth: "Its agent is not signed in or its credentials were refused; delegate again with another `provider`, or ask the user to sign in.",
	transient: "A temporary provider error persisted after retries; delegating again may work.",
	other: "Check the reason before delegating it again.",
};

/** The text Pirex sends the parent when a child's work ends. */
export const deliveryText = Effect.fnUntraced(function* (
	task: string,
	agent: string,
	childId: string,
	result: Delivery,
	worktree?: ChildWorktree,
): Effect.fn.Return<string> {
	let checkout = "";
	if (worktree) {
		const status = yield* inspectWorktree(worktree);
		const changes = status.exists
			? `${status.commitsAhead} commit${status.commitsAhead === 1 ? "" : "s"} ahead, ${status.dirty} uncommitted change${status.dirty === 1 ? "" : "s"}`
			: "checkout unavailable";
		const current =
			status.exists && status.branch !== worktree.branch ? `, now on ${status.branch ?? "detached HEAD"}` : "";
		checkout = `Worktree ${worktree.path} (branch ${worktree.branch}${current}, base ${worktree.baseCommit}): ${changes}`;
	}
	const summary = task.replace(/\s+/g, " ").trim();
	const lines = [
		`[Pirex] Child ${childId} (${agent}), task: ${summary.length > 200 ? `${summary.slice(0, 200)}…` : summary}`,
	];
	if (result.status === "worker_missing") {
		lines.push(
			`Its worker went missing and was not relaunched again: ${result.reason}${checkout ? ". " + checkout : ""}. Nothing more will come from it.`,
		);
		return lines.join("\n");
	}
	if (result.status === "done") lines.push("Finished.");
	else {
		const failure = result.status === "failed" ? result.failure : undefined;
		const reason = result.reason?.replace(/\s+/g, " ").trim();
		const detail = failure ? `${failure.kind}: ${reason || failure.message}` : reason;
		lines.push(
			`Ended ${result.status}${detail ? ` (${detail})` : ""}.${failure ? ` ${FAILURE_ADVICE[failure.kind]}` : ""}`,
		);
	}
	if (result.interrupted) {
		lines.push(
			"Warning: its worker stopped mid-task and the agent continued afterwards; check the workspace for partial changes.",
		);
	}
	const images = result.attachments?.length ?? 0;
	if (images) lines.push(`It sent back ${images} image${images === 1 ? "" : "s"}, attached to this message.`);
	if (checkout) lines.push(`Its final message:\n${checkout}.\n${result.answer || "It gave no final message."}`);
	else lines.push(result.answer ? `Its final message:\n${result.answer}` : "It gave no final message.");
	return lines.join("\n");
});

/**
 * Supervises one agent's direct children, posts each result to its inbox as a `result` message, and runs
 * the parent's inbox pump (messages.ts), which delivers those results and the other agents' messages to the parent
 * conversation, each exactly once per process.
 */
export class ChildSupervisor {
	#owner: string;
	#runDir: string;
	#run: RunManifest;
	#log: Log;
	#options: SupervisorOptions | undefined;
	#active = new Map<string, Fiber.Fiber<void, unknown> | undefined>();
	/** Children whose result this process posted: their supervision is over, and the inbox pump delivers the result. */
	#posted = new Set<string>();
	#inbox: InboxPump;
	#abort = new AbortController();
	#timer: NodeJS.Timeout | undefined;

	/** Nothing is supervised (no pane launched, no message delivered) until `start`. */
	constructor(
		runDir: string,
		run: RunManifest,
		conversation: Conversation,
		log: Log,
		options?: SupervisorOptions & { ownerAddress?: string },
	) {
		this.#owner = options?.ownerAddress ?? PARENT;
		this.#runDir = runDir;
		this.#run = run;
		this.#log = log;
		this.#options = options;
		this.#inbox = new InboxPump({
			runDir,
			address: this.#owner,
			conversation,
			log,
			pollMs: options?.pollMs,
			// A result is recorded delivered (`delivered.json`) only once the agent was sent it: one held back for a model
			// change and then dropped (the conversation closed, /cancel) or failed is tried again, here or when the thread
			// reopens.
			delivered: message => {
				if (message.kind !== "result" || !isChildId(message.from)) return;
				const { manifest, delivered } = childPaths(runDir, message.from);
				if (fs.existsSync(delivered)) return;
				const child = readRecord(Records.child, manifest);
				if (!child || (child.parentId ?? PARENT) !== this.#owner) return;
				const at = new Date().toISOString();
				const status = (message.status ?? "done") as Delivery["status"];
				writeJsonAtomic(delivered, { at, status });
				appendEvent(runPaths(runDir).events, { at, type: "result_delivered", childId: message.from, status });
				log(`child ${message.from}: ${status}; result sent to ${this.#owner}`);
			},
		});
	}

	/** Begin supervising and delivering, and keep looking for new children. Does nothing once stopped or already started. */
	start(): void {
		if (this.stopped || this.#timer) return;
		this.#timer = setInterval(() => {
			const scanned = attempt(() => this.scan());
			if (Result.isFailure(scanned)) this.#log(`could not look for children's work: ${errorMessage(scanned.failure)}`);
		}, this.#options?.pollMs ?? 300);
		this.#inbox.start();
		this.scan();
	}

	/** Whether `stop` was called: the supervisor starts nothing more. */
	get stopped(): boolean {
		return this.#abort.signal.aborted;
	}

	/**
	 * Start supervising children that are not yet delivered. Returns how much the parent still awaits: children whose
	 * result was not delivered, other messages in its inbox not delivered yet, and its messages to open children whose
	 * reply turn has not ended (`awaitingReplies`).
	 */
	scan(): number {
		if (this.stopped || !this.#timer) return 0;
		let outstanding = 0;
		for (const state of listChildren(this.#runDir, this.#owner)) {
			if (state.delivered) continue;
			outstanding++;
			const id = state.child.childId;
			if (this.#active.has(id) || this.#posted.has(id)) continue;
			// Logging during startup can re-enter scan before the fiber starts.
			this.#active.set(id, undefined);
			const fiber = Effect.runFork(this.#supervise(state.child));
			this.#active.set(id, fiber);
			fiber.addObserver(() => this.#active.delete(id));
		}
		return outstanding + this.#inbox.pending() + awaitingReplies(this.#runDir, this.#owner);
	}

	#supervise(child: ChildManifest): Effect.Effect<void, unknown> {
		const { childId } = child;
		return Effect.gen({ self: this }, function* () {
			const result = yield* superviseChild({
				run: this.#run,
				runDir: this.#runDir,
				childId,
				signal: this.#abort.signal,
				log: this.#log,
				options: this.#options,
			});
			const { task, agent, worktree } = child;
			const text = yield* deliveryText(task, agent, childId, result, worktree);
			// Stopped while Git answered: whoever opens the thread next posts the result. No yield from here to `#posted`.
			if (this.stopped) return;
			postResult(this.#runDir, this.#owner, child, result, text);
			this.#posted.add(childId);
			// A model change can hold delivery past drain(); only supervision must finish there.
			yield* Effect.forkDetach(this.#inbox.pass(), { startImmediately: true });
		}).pipe(
			Effect.catchDefect(Effect.fail),
			Effect.catch(error => {
				if (this.stopped) return Effect.void;
				this.#log(`child ${childId}: supervision failed: ${errorMessage(error)}; retrying`);
				return sleep(2000, this.#abort.signal);
			}),
		);
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#abort.abort();
		this.#inbox.stop();
	}

	/** Wait for every in-flight supervision call (e.g. a `rex run` placement) to settle after `stop()`. */
	drain(): Effect.Effect<void> {
		return Effect.suspend(() => Fiber.awaitAll([...this.#active.values()].filter(f => f !== undefined))).pipe(
			Effect.asVoid,
		);
	}
}

/**
 * Post a child's result (or that it has no worker) to the parent's inbox as its `result` message: one per child, so
 * posting it again (a restarted parent) changes nothing. Images the child's agent sent back go with `text`.
 */
function postResult(
	runDir: string,
	owner: string,
	{ childId, agent }: ChildManifest,
	result: Delivery,
	text: string,
): void {
	const paths = agentFiles(runDir, owner);
	const id = resultMessageId(childId);
	const files = inboxFiles(paths.inbox, id);
	const existing = readRecord(Records.message, files.message);
	if (existing) {
		// A restart can find the inbox marker even if the child's delivery marker is missing.
		const delivered = childPaths(runDir, childId).delivered;
		if (fs.existsSync(files.delivered) && !fs.existsSync(delivered)) {
			writeJsonAtomic(delivered, { at: new Date().toISOString(), status: existing.status ?? result.status });
		}
		return;
	}
	const images = result.status === "worker_missing" ? [] : (result.attachments ?? []);
	const attachments = images.map(image => importFile(image.path, attachmentsDir(paths.transcript)));
	postMessage(runDir, {
		id,
		from: childId,
		to: owner,
		kind: "result",
		agent,
		text,
		attachments,
		status: result.status,
	});
}

/** Whether the parent still awaits anything: a child's result, a message in its inbox, or a reply to its message. */
export function parentOutstanding(runDir: string): boolean {
	return (
		hasOutstandingChildren(runDir, PARENT) ||
		readInbox(runPaths(runDir).inbox).some(item => !item.delivered) ||
		awaitingReplies(runDir) > 0
	);
}

/** The parent conversation, open under the run's lock, with its children supervised. */
type OpenParent = {
	runDir: string;
	models: ModelSource;
	run: RunManifest;
	conversation: Conversation;
	supervisor: ChildSupervisor;
	/** The transcript as it was before this process opened the conversation. */
	replay: ReturnType<typeof readTranscript>;
	/** The original run task may predate /new. */
	contextStart: number | undefined;
	/** Whether this process reopened an earlier session. */
	resumed: boolean;
	canSetTitle: boolean;
	/** Whether `start` picked up a usage wait recorded before (it carries on by itself at the reset). */
	readonly waiting: boolean;
	/** Active provider/model and effort for this pane (preserved when `/new` starts a fresh run). */
	currentModel: () => { agent: string; effort?: string | undefined };
	/**
	 * Take up the thread's work: pick up a recorded usage wait and supervise its children (launching their panes and
	 * delivering their results). Until then, opening the thread changes nothing a later `close` would have to undo.
	 */
	start: () => void;
	lastOutcome: () => TurnOutcome | undefined;
	close: (options?: { stopSubagents?: boolean }) => Effect.Effect<StopDescendantsResult | undefined, unknown>;
};

/** Reopen an active session when possible. An unused session has no provider history to recover. */
export function startPaneAgent(
	agent: string,
	options: Parameters<typeof startAgent>[1],
	earlier: SessionRecord | undefined,
	log: Log,
	parent = false,
): Effect.Effect<{ session: AgentSession; resumed: boolean }, unknown> {
	return Effect.gen(function* () {
		if (earlier && !earlier.unused) {
			const reopened = yield* Effect.result(startAgent(agent, { ...options, resume: earlier.sessionId }));
			if (Result.isSuccess(reopened))
				return { session: reopened.success, resumed: reopened.success.sessionId === earlier.sessionId };
			const error = reopened.failure;
			if (error instanceof ThreadBusyError) return yield* Effect.fail(error);
			log(
				`could not reopen ${parent ? "the parent's " : ""}session ${earlier.sessionId}: ${errorMessage(error)}; starting a new one`,
			);
		}
		return { session: yield* startAgent(agent, options), resumed: false };
	}).pipe(Effect.catchDefect(Effect.fail));
}

/** Carry handoff and context history across relaunches. A worker with a pending task sends it immediately. */
export function paneSessionRecord(
	session: AgentSession,
	agent: string,
	effort: string | undefined,
	earlier: SessionRecord | undefined,
	replay: OpenParent["replay"],
	resumed: boolean,
	worker?: { taskDone: boolean },
): SessionRecord {
	const now = new Date().toISOString();
	const handoff = handoffAfterReopen(earlier, resumed, replay, agent);
	return {
		agent: worker ? session.agent : agent,
		sessionId: session.sessionId,
		model: session.model ?? null,
		...(effort ? { effort } : {}),
		startedAt: earlier?.sessionId === session.sessionId ? earlier.startedAt : now,
		updatedAt: now,
		unused: !resumed && (worker?.taskDone ?? true),
		...(earlier?.contextStart !== undefined ? { contextStart: earlier.contextStart } : {}),
		...(earlier?.previous ? { previous: earlier.previous } : {}),
		...(handoff ? { handoff } : {}),
	};
}

/** Both panes must give back the writer lock even when an agent or Rex stalls during shutdown. */
export function finishPane(tasks: readonly Effect.Effect<unknown, unknown>[], timeoutMs = 5000): Effect.Effect<void> {
	return settleWithin(tasks, timeoutMs);
}

/**
 * Open the run's parent conversation under its lock. Nothing of the thread's work is taken up until `start`, so a
 * `/resume` that opens a thread and then abandons it leaves the thread as it found it.
 */
export function openParent(
	runDir: string,
	{
		log,
		interactive = false,
		respectTarget = false,
		freshParent = false,
		supervisorOptions,
	}: {
		log: Log;
		interactive?: boolean;
		respectTarget?: boolean;
		freshParent?: boolean;
		supervisorOptions?: SupervisorOptions | undefined;
	},
): Effect.Effect<OpenParent, unknown> {
	return Effect.gen(function* () {
		const paths = runPaths(runDir);
		const { runId } = requireRecord(Records.run, paths.manifest);
		const callerSessionId = interactive ? yield* resolveCallerRexSession() : undefined;
		const ownerInfo = {
			runId,
			...currentPaneOwnerInfo(interactive),
			...(callerSessionId ? { rexSessionId: callerSessionId } : {}),
		};
		let lock: StoreLock;
		const acquired = attempt(() => acquireStoreLock(paths.lock, { role: "parent", info: ownerInfo }));
		if (Result.isFailure(acquired)) {
			const error = acquired.failure;
			if (!(error instanceof StoreLockedError)) return yield* Effect.fail(error);
			if (!(yield* reclaimOrphanedPaneLock(paths.lock, error.owner, { log }))) return yield* Effect.fail(error);
			lock = acquireStoreLock(paths.lock, { role: "parent", waitMs: 500, info: ownerInfo });
		} else lock = acquired.success;
		let opened: AgentSession | Conversation | undefined;
		return yield* Effect.gen(function* () {
			const run = requireRecord(Records.run, paths.manifest);
			const replay = readTranscript(paths.transcript, { strict: true });
			const saved = readSavedSession(paths.session, replay);
			const canSetTitle = interactive && freshParent && !saved.earlier && !replay.length;
			const instructions = parentInstructions(run, canSetTitle, saved.earlier?.agent);
			const previousRexSession =
				!respectTarget && callerSessionId && callerSessionId !== run.rex.sessionId ? run.rex.sessionId : undefined;
			if (previousRexSession && callerSessionId) {
				run.rex = { sessionId: callerSessionId, created: false };
			}
			const { earlier } = saved;
			const effort = earlier ? earlier.effort : run.effort;
			const options = {
				cwd: run.workspace,
				effort,
				model: sessionModel(earlier),
				instructions,
				access: run.access,
				mcpServers: [(yield* fromPromise(() => import("./mcp.ts"))).paneMcpServer(runDir, undefined, canSetTitle)],
				log: (line: string) => appendLog(path.join(runDir, "parent.log"), `[${new Date().toISOString()}] ${line}\n`),
			};

			// A switch writes session.json first. It is authoritative if a crash leaves the run's default behind.
			const agent = earlier?.agent ?? run.agent;
			const { session, resumed } = yield* startPaneAgent(agent, options, earlier, log, true).pipe(
				Effect.mapError(error => new Error(`${agent} did not start: ${errorMessage(error)}`)),
			);

			opened = session;
			const record = paneSessionRecord(session, agent, effort, earlier, replay, resumed);
			const updateRun = (agent: string, effort?: string, committing = false): void => {
				const current = requireRecord(Records.run, paths.manifest);
				if (!committing || !previousRexSession) run.rex = current.rex;
				writeJsonAtomic(paths.manifest, { ...current, rex: run.rex, agent, effort });
				run.agent = agent;
				if (effort) run.effort = effort;
				else delete run.effort;
			};
			const conversation = new Conversation(session, paths.transcript, {
				waitFile: paths.usageWait,
				deferDisplays: true,
				autoResume: run.autoResume !== false,
				event: event => appendEvent(paths.events, { at: new Date().toISOString(), ...event }),
				jitterMs: testHooks().usageJitterMs,
			});
			opened = conversation;
			const supervisor = new ChildSupervisor(runDir, run, conversation, log, supervisorOptions);
			let waiting = false;
			let started = false;
			let closed = false;
			const start = (): void => {
				if (started || closed) return;
				started = true;
				// The thread's records change only now: an abandoned `/resume` leaves its session, manifest and events alone.
				if (saved.backup) log(`Damaged session saved to ${saved.backup()}. Recovering from transcript.`);
				writeJsonAtomic(paths.session, record);
				conversation.drainDisplays();
				if (run.agent !== agent || run.effort !== effort || previousRexSession) updateRun(agent, effort, true);
				if (previousRexSession) log(`rebound Rex session from ${previousRexSession} to ${run.rex.sessionId}`);
				appendEvent(paths.events, {
					at: new Date().toISOString(),
					type: "parent_opened",
					pid: process.pid,
					agent,
					sessionId: session.sessionId,
					resumed,
				});
				// A usage wait recorded before a restart carries on: the parent stays busy until the reset.
				const task = recoveryTask(run, replay, record.contextStart);
				const fallback =
					!resumed && task ? { text: restartPrompt(task.text), attachments: task.attachments } : undefined;
				waiting = Boolean(conversation.restoreWait(fallback, replay));
				supervisor.start();
			};

			const close: OpenParent["close"] = ({ stopSubagents = false } = {}) =>
				Effect.gen(function* () {
					if (closed) return undefined;
					closed = true;
					yield* Effect.addFinalizer(() => Effect.sync(lock.release));
					supervisor.stop();
					yield* finishPane([supervisor.drain(), conversation.close()]);

					if (!stopSubagents) return undefined;
					return yield* stopDescendants(runDir, {
						parentId: PARENT,
						selfBlockId: process.env["REX_BLOCK"]?.trim() || undefined,
						log,
					});
				}).pipe(Effect.scoped);

			const models = paneModels({
				conversation,
				sessionFile: paths.session,
				record,
				options,
				hasOutstandingChildren: () => parentOutstanding(runDir),
				updateRun,
			});
			const currentModel = (): { agent: string; effort?: string | undefined } => {
				const active = conversation.session;
				const parsed = parseAgentRef(active.agent);
				const model = parsed.model ?? (active.model && active.model !== "default" ? active.model : undefined);
				return {
					agent: formatAgentRef({ name: parsed.name, model }),
					...(record.effort ? { effort: record.effort } : {}),
				};
			};
			return {
				runDir,
				run,
				conversation,
				models,
				supervisor,
				replay,
				contextStart: record.contextStart,
				resumed,
				canSetTitle,
				get waiting() {
					return waiting;
				},
				currentModel,
				start,
				lastOutcome: () => conversation.lastOutcome,
				close,
			};
		}).pipe(
			Effect.onError(() =>
				(opened ? finishPane([opened.close()]) : Effect.void).pipe(Effect.ensuring(Effect.sync(lock.release))),
			),
		);
	}).pipe(Effect.catchDefect(Effect.fail));
}

/**
 * Resolve true once the parent is idle with nothing outstanding, or false when its supervisor stops.
 */
function quiescent(parent: OpenParent): Effect.Effect<boolean, unknown> {
	return Effect.gen(function* () {
		let calm = 0;
		while (!parent.supervisor.stopped) {
			const quiet = !parent.conversation.busy && parent.supervisor.scan() === 0;
			// Twice in a row: a delegation made at the very end of a turn is on disk by the next look.
			calm = quiet ? calm + 1 : 0;
			if (calm >= 2) return true;
			yield* sleep(250);
		}
		return false;
	});
}

function writeParentResult(runDir: string, run: RunManifest, outcome: TurnOutcome | undefined): ParentResult {
	const status = !outcome || outcome.status === "completed" ? "done" : outcome.status;
	const result: ParentResult = {
		runId: run.runId,
		finishedAt: new Date().toISOString(),
		status,
		answer: outcome?.text ?? "",
		reason: status === "done" ? null : (outcome?.error ?? outcome?.status ?? null),
		...(status === "failed" && outcome?.failure ? { failure: outcome.failure } : {}),
	};
	writeJsonAtomic(runPaths(runDir).result, result);
	appendEvent(runPaths(runDir).events, { at: result.finishedAt, type: "parent_settled", status: result.status });
	return result;
}

const restartPrompt = (task: string): string =>
	"[Pirex] Pirex was restarted while you were working on this run. Children you delegated keep working and their " +
	`results will still arrive. Check where things stand and carry on with the user's request:\n\n${task}`;

/** Recover interrupted work only from the current context, including its attachments. */
function recoveryTask(run: RunManifest, replay: OpenParent["replay"], contextStart: number | undefined) {
	const latest = replay
		.slice(contextStart)
		.findLast(entry => entry.kind === "user" || entry.kind === "task" || entry.kind === "steer");
	if (latest?.text) return { text: latest.text, attachments: latest.attachments ?? [] };
	return contextStart === undefined && run.task
		? { text: run.task, attachments: run.taskAttachments ?? [] }
		: undefined;
}

/** What the parent should be sent when its conversation is (re)opened, if anything. */
function openingMessage(
	parent: OpenParent,
): { text: string; kind: "task" | "pirex"; attachments: readonly Attachment[] } | undefined {
	const task = recoveryTask(parent.run, parent.replay, parent.contextStart);
	if (!task || parent.waiting) return undefined;
	const { text, attachments } = task;
	if (
		parent.contextStart === undefined &&
		!parent.replay.some(
			entry => entry.kind === "task" || entry.kind === "user" || entry.kind === "busy" || entry.kind === "idle",
		)
	)
		return { text, kind: "task", attachments };
	if (endsBusy(parent.replay.slice(parent.contextStart)))
		return { text: restartPrompt(text), kind: "pirex", attachments };
	return undefined;
}

/**
 * Drive the run to its answer without a UI (`pirex run`, `pirex resume`): send the task (or, on a reopened run, carry
 * on from where it was cut off), deliver children's results as they come, and record the parent's last message once
 * the parent is idle and every child has been delivered. `continueRun` asks a run that ended failed to carry on.
 */
export function driveParent(
	runDir: string,
	{
		continueRun = false,
		log = line => console.error(`pirex: ${line}`),
		supervisorOptions,
	}: { continueRun?: boolean; log?: Log; supervisorOptions?: SupervisorOptions } = {},
): Effect.Effect<ParentResult, unknown> {
	return Effect.gen(function* () {
		const paths = runPaths(runDir);
		const run = requireRecord(Records.run, paths.manifest);
		if (!run.task)
			return yield* Effect.fail(new Error(`Run ${run.runId} has no task yet; open it with: pirex attach ${runDir}`));
		const replay = readTranscript(paths.transcript, { strict: true });
		const cached = readRecordLenient(Records.parentResult, paths.result);
		const idle = replay.findLast(entry => entry.kind === "idle");
		const recorded =
			cached?.runId === run.runId && (!idle || Date.parse(idle.at) <= Date.parse(cached.finishedAt))
				? cached
				: undefined;
		if (
			recorded &&
			!parentOutstanding(runDir) &&
			!endsBusy(replay) &&
			!fs.existsSync(paths.usageWait) &&
			!(continueRun && recorded.status !== "done")
		) {
			return recorded;
		}
		const parent = yield* openParent(runDir, { log, supervisorOptions });
		const shutdown = (signal: NodeJS.Signals): void => {
			log(`${signal}: stopping; children keep working. Carry on with: pirex resume ${runDir}`);
			runDetached(parent.close().pipe(Effect.ensuring(Effect.sync(() => process.exit(130)))), error =>
				log(`stopping failed: ${errorMessage(error)}`),
			);
		};
		for (const signal of shutdownSignals) process.once(signal, shutdown);
		parent.conversation.on(event => {
			if (event.type !== "entry") return;
			const { entry } = event;
			if (entry.kind === "tool") log(`parent ⚙ ${entry.name ?? "tool"} ${(entry.text ?? "").slice(0, 160)}`);
			else if (entry.kind === "notice") log(`parent ! ${entry.text ?? ""}`);
		});
		return yield* Effect.gen(function* () {
			parent.start();
			const opening = openingMessage(parent);
			if (opening) parent.conversation.send(opening.text, opening.kind, opening.attachments);
			else if (
				!parent.waiting &&
				continueRun &&
				(recorded ? recorded.status !== "done" : idle?.status === "failed" || idle?.status === "interrupted")
			)
				parent.conversation.send("[Pirex] Continue the user's request.", "pirex");
			// Closed by a signal: shutdown ends the process, and the run has no result yet.
			if (!(yield* quiescent(parent))) return yield* Effect.never;
			return writeParentResult(
				runDir,
				parent.run,
				parent.lastOutcome() ?? lastOutcomeFromTranscript(runDir, parent.contextStart),
			);
		}).pipe(
			Effect.onExit(() => {
				for (const signal of shutdownSignals) process.off(signal, shutdown);
				return parent.close();
			}),
		);
	});
}

/** The outcome the transcript shows for the latest work, when this process saw none itself. */
function lastOutcomeFromTranscript(runDir: string, contextStart: number | undefined): TurnOutcome | undefined {
	const entries = readTranscript(runPaths(runDir).transcript).slice(contextStart);
	const idle = entries.findLast(entry => entry.kind === "idle");
	if (!idle) return undefined;
	const message = entries
		.slice(entries.findLastIndex(entry => entry.kind === "busy") + 1)
		.findLast(entry => entry.kind === "message");
	return outcomeFromIdle(idle, message?.text ?? "");
}

/**
 * The parent conversation in this terminal (plain `pirex`, `pirex attach <run>`). The first message, `task` or the
 * first line typed, becomes the run's task; later lines are further turns, or steer the parent while it works.
 * Children open in their own panes and their results arrive here as messages. `result.json` is rewritten each time
 * the parent is idle with every child delivered. Explicit exit stops descendants. Switching threads with
 * /resume or losing the terminal leaves children working until their results can be delivered on reopen.
 */
export function interactiveParent(
	runDir: string,
	{
		task,
		respectTarget = false,
		freshParent = false,
		attach = [],
		supervisorOptions,
	}: {
		task?: string | undefined;
		respectTarget?: boolean;
		freshParent?: boolean;
		attach?: readonly string[];
		supervisorOptions?: SupervisorOptions;
	} = {},
): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		let log = paneLog();
		let parent = yield* openParent(runDir, {
			log: log.write,
			interactive: true,
			respectTarget,
			freshParent,
			supervisorOptions,
		});
		let start: PaneStart = { task, attach };
		for (;;) {
			let stopped: StopDescendantsResult | undefined;
			// Explicit exit stops active and idle subagents and closes their panes; /resume and external close preserve them.
			const outcome = yield* parentPane(parent, log, start, supervisorOptions).pipe(
				Effect.onExit(exit =>
					parent.close({ stopSubagents: exit._tag === "Success" && exit.value.explicitExit }).pipe(
						Effect.tap(result =>
							Effect.sync(() => {
								stopped = result;
							}),
						),
					),
				),
			);

			if (!outcome.next) {
				const { runDir } = parent;
				const reopen = `Reopen: pirex attach ${process.platform === "win32" ? quoteArgument(runDir) : runDir}`;
				if (outcome.explicitExit) {
					const count = stopped?.stopped.length ?? 0;
					const detail = count ? `; stopped ${count} subagent${count === 1 ? "" : "s"}` : "";
					console.log(`Left the parent conversation${detail}. ${reopen}`);
				} else {
					console.log(`Left the parent conversation; children keep working in their panes. ${reopen}`);
				}
				return 0;
			}
			if (outcome.next.fresh) {
				start = { attach: [], fresh: true, ...(outcome.next.draft ? { draft: outcome.next.draft } : {}) };
			} else {
				const waiting = listChildren(parent.runDir, PARENT).filter(state => !state.delivered).length;
				start = {
					attach: [],
					left:
						`left run ${parent.run.runId}` +
						(waiting
							? `; its ${waiting} unfinished child${waiting === 1 ? "" : "ren"} keep${waiting === 1 ? "s" : ""} working, and the results arrive when you open it again (/resume)`
							: ""),
				};
			}
			({ parent, log } = outcome.next);
		}
	});
}

type PaneStart = {
	task?: string | undefined;
	attach: readonly string[];
	left?: string;
	fresh?: boolean;
	draft?: string;
};

type NextPane = { parent: OpenParent; log: PaneLog; fresh?: boolean; draft?: string };
type PaneOutcome = { next?: NextPane; explicitExit: boolean };

/** Where a parent's log lines go: the pane showing it, or a buffer until one does. */
type PaneLog = { write: Log; show: (ui: ChatUI) => void; hide: () => void };
function paneLog(): PaneLog {
	let ui: ChatUI | undefined;
	const early: string[] = [];
	return {
		write: line => (ui ? ui.note(line) : early.push(line)),
		show: pane => {
			ui = pane;
			for (const line of early.splice(0)) pane.note(line);
		},
		hide: () => (ui = undefined),
	};
}

/**
 * Show `parent` in this terminal until the person leaves (resolves undefined) or picks another thread with /resume
 * (resolves with that thread's parent, already open). Does not close `parent`.
 */
function parentPane(
	parent: OpenParent,
	log: PaneLog,
	{ task, attach, left, fresh, draft }: PaneStart,
	supervisorOptions: SupervisorOptions | undefined,
): Effect.Effect<PaneOutcome, unknown> {
	return Effect.gen(function* () {
		const { runDir, run, conversation } = parent;
		const paths = runPaths(runDir);
		// A thread chosen with /resume takes up its work only now, after the one it replaces was closed.
		parent.start();

		let chosen: NextPane | undefined;
		let ui: ChatUI | undefined;
		const stateDir = path.dirname(path.dirname(runDir));
		const preparePane = (target: string, { fresh = false, reclaimable = false } = {}) =>
			Effect.gen(function* () {
				const nextLog = paneLog();
				const discard = () => fs.rmSync(target, { recursive: true, force: true });
				const prepared = yield* Effect.result(
					openParent(target, {
						log: nextLog.write,
						interactive: true,
						freshParent: fresh,
						supervisorOptions,
					}),
				).pipe(
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							if (fresh) discard();
						}),
					),
				);
				if (Result.isFailure(prepared)) {
					const error = prepared.failure;
					if (fresh) {
						if (!(error instanceof StoreLockedError)) discard();
					} else if (error instanceof StoreLockedError) {
						return yield* Effect.fail(
							new Error(
								reclaimable
									? "The other pane is still open or could not be verified. Close it first."
									: "That thread is open in another Pirex process; leave it there first",
							),
						);
					}
					return yield* Effect.fail(error);
				}
				const opened = prepared.success;
				const cancel = () =>
					Effect.gen(function* () {
						if (chosen?.parent === opened) chosen = undefined;
						yield* opened.close();
						if (fresh) discard();
					});
				if (fresh && parentOutstanding(runDir)) {
					yield* cancel();
					return yield* Effect.fail(new Error("Wait for outstanding children before starting a new session"));
				}
				return {
					runDir: target,
					cancel,
					commit: () => {
						const pendingDraft = fresh && ui?.draftText;
						chosen = {
							parent: opened,
							log: nextLog,
							...(fresh ? { fresh } : {}),
							...(pendingDraft ? { draft: pendingDraft } : {}),
						};
						// Closing the old session can take time. Publish the new target before teardown.
						reportResume({ runDir: opened.runDir, cwd: opened.run.workspace });
						// Nothing more is delivered here: pending messages wait for this thread to be opened again.
						parent.supervisor.stop();
					},
				};
			});
		const history: ThreadHistory = {
			threads: () => workspaceThreads(stateDir, run.workspace, { current: runDir }),
			open: thread => preparePane(thread.runDir, { reclaimable: thread.reclaimable ?? false }),
		};
		const newRun = () =>
			Effect.gen(function* () {
				if (parentOutstanding(runDir))
					return yield* Effect.fail(new Error("Wait for outstanding children before starting a new session"));
				const { agent, effort } = parent.currentModel();
				const nextRunDir = yield* createRun({
					task: null,
					agent,
					effort,
					childAgent: run.childAgent ?? undefined,
					access: run.access,
					workspace: run.workspace,
					stateDir,
					sessionOfCaller: true,
					maxWorkerLaunches: run.maxWorkerLaunches ?? undefined,
					keepWorkerPanes: run.keepWorkerPanes,
					autoResume: run.autoResume,
				});
				return yield* preparePane(nextRunDir, { fresh: true });
			});
		return yield* Effect.gen(function* () {
			const record = (typed: string, attachments: readonly Attachment[]): void => {
				const text = typed || "(see the attached files)";
				const taskFields = { task: text, ...(attachments.length ? { taskAttachments: [...attachments] } : {}) };
				writeJsonAtomic(paths.manifest, { ...requireRecord(Records.run, paths.manifest), ...taskFields });
				Object.assign(run, taskFields);
				conversation.send(text, "task", attachments);
			};
			const { ChatUI, chatTitle } = yield* loadUI();
			// A turn may have yielded to children. Only announce its result once the supervisor is quiet.
			let settled: TurnOutcome | undefined | null = parentOutstanding(runDir) ? null : undefined;
			ui = yield* ChatUI.open({
				title: savedTerminalTitle(runDir) ?? parentTerminalTitle(run.workspace),
				awaitingWork: () => settled === null || (!!conversation.lastOutcome && settled !== conversation.lastOutcome),
				resume: { runDir, cwd: run.workspace },
				models: parent.models,
				header: {
					left: chatTitle(run.agent, conversation.session.model, run.workspace),
					right: () => {
						let working = 0,
							done = 0,
							failed = 0;
						const asking: string[] = [];
						const waits: string[] = [];
						for (const state of listChildren(runDir)) {
							const status = state.result?.status ?? (state.delivered ? "worker_missing" : undefined);
							if (!status && state.usageWait && !state.usageWait.manual) waits.push(state.usageWait.resumeAt);
							else if (!status) working++;
							else if (status === "done") done++;
							else failed++;
							if (pendingApprovals(runDir, state.child.childId).length) asking.push(state.child.childId);
						}
						// A child waiting for a usage reset is still on its task; the earliest resume is shown.
						const resumesAt = waits.sort()[0];
						return {
							kind: "parent",
							asking,
							working,
							waiting: waits.length,
							...(resumesAt === undefined ? {} : { resumesAt }),
							done,
							failed,
						};
					},
				},
				details: () => ({
					kind: "parent",
					runId: run.runId,
					agent: run.agent,
					model: conversation.session.model,
					childAgent: run.childAgent ?? run.agent,
					access: run.access,
					workspace: run.workspace,
					rexSession: run.rex.sessionId,
				}),
				conversation,
				replay: parent.replay,
				history,
				newRun,
				...(fresh ? { fresh: true } : {}),
				...(draft ? { draft } : {}),
				lineage: runLineage(runDir, PARENT),
				cwd: run.workspace,
				diff: hunkDiffLauncher({
					rexSessionId: () => run.rex.sessionId,
					rebindRexSession: failed => rebindDeadRexSession(runDir, run, failed, { log: log.write }),
					cwd: run.workspace,
					inbox: paths.inbox,
				}),
				intro: run.task
					? undefined
					: "Describe the work. Pirex delegates parts of it to child agents in their own panes. Attach files with /attach PATH or Ctrl-V (a screenshot). /help for commands.",
				intercept: (text, attachments) => {
					if (run.task) return false;
					record(text, attachments);
					return true;
				},
				status: () => {
					const children = listChildren(runDir, PARENT);
					return [
						`run ${run.runId}: ${runDir}`,
						`children: ${describeChildUsage(childUsage(children))}`,
						...children.flatMap(state => {
							const id = state.child.childId;
							const status = state.result
								? `${state.result.status}${state.result.failure ? ` (${state.result.failure.kind})` : ""}`
								: state.usageWait?.manual
									? "paused; auto-resume off"
									: state.usageWait
										? `waiting for usage reset, resumes ${resumeLabel(state.usageWait.resumeAt)}`
										: "working";
							return [
								`child ${id}: ${status}${state.delivered ? ", delivered" : ""}`,
								...pendingApprovals(runDir, id).map(
									request =>
										`  ⚠ needs approval since ${clock(request.requestedAt)}: ${request.summary}${request.tool ? ` [${request.tool}]` : ""}; answer y or n in its pane`,
								),
							];
						}),
					];
				},
			});
			if (parent.canSetTitle) {
				// ACP runs the tool in another process. Check the shared record when the tool or turn completes.
				const stop = conversation.on(event => {
					if (event.type !== "entry" || !["tool-done", "message", "idle"].includes(event.entry.kind)) return;
					const title = savedTerminalTitle(runDir);
					if (title) {
						stop();
						ui?.setTerminalTitle(title);
					}
				});
			}
			if (left) ui.note(left);
			log.show(ui);
			// `pirex --attach FILE`: the files wait in the composer's tray, and go with the task when it is given.
			for (const spec of attach) ui.attachFile(path.resolve(spec));
			if (task && !run.task) {
				const attachments = [...ui.pending];
				for (let i = attachments.length - 1; i >= 0; i--) ui.detach(i);
				record(task, attachments);
			} else {
				const opening = openingMessage(parent);
				if (opening) conversation.send(opening.text, opening.kind, opening.attachments);
			}
			yield* Effect.forkScoped(
				Effect.gen(function* () {
					while (yield* quiescent(parent)) {
						settled = parent.lastOutcome();
						if (run.task && settled) writeParentResult(runDir, run, settled);
						ui?.refresh();
						yield* conversation.nextIdle();
					}
				}).pipe(
					Effect.tapCause(cause =>
						Effect.sync(() => {
							if (!Cause.hasInterruptsOnly(cause))
								log.write(`stopped watching for the run's result: ${errorMessage(Cause.squash(cause))}`);
						}),
					),
				),
				{ startImmediately: true },
			);
			const next = yield* ui.run();
			const explicitExit = !next && ui.exitReason === "exit";
			return { ...(next && chosen ? { next: chosen } : {}), explicitExit };
		}).pipe(
			Effect.scoped,
			// The pane failed after a thread was chosen: release that thread too.
			Effect.onExit(exit => (exit._tag === "Failure" && chosen ? Effect.asVoid(chosen.parent.close()) : Effect.void)),
			Effect.ensuring(
				Effect.sync(() => {
					log.hide();
					ui?.close();
				}),
			),
		);
	});
}

/** Resolve a `<run>` argument: a run directory, or a run ID under the state directory. */
export function resolveRunDir(
	target: string,
	{ stateDir, workspace }: { stateDir?: string | undefined; workspace?: string | undefined } = {},
): string {
	if (fs.existsSync(path.join(target, "run.json"))) return path.resolve(target);
	const base = path.resolve(stateDir ?? defaultStateDir(path.resolve(workspace ?? process.cwd())));
	const candidate = path.join(base, "runs", target);
	if (fs.existsSync(path.join(candidate, "run.json"))) return candidate;
	throw new Error(`No run "${target}" (looked for ${target}/run.json and ${candidate}/run.json)`);
}
