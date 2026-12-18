// A child worker: one process, launched by the parent's supervisor in a Rex pane, driving one child's conversation.
//
// It takes the child's worker lock, checks that its launch is still the one the parent is waiting for (fencing),
// starts the child's agent (or reopens its earlier session after a relaunch), sends the delegated task, and writes
// the outcome to `result.json` atomically as soon as the agent's work on it ends.
//
// On a terminal (its Rex pane), the worker is also the child's interactive UI (tui/index.ts): the pane shows the task, the
// agent, and the conversation live, tool activity included; whatever the operator types steers the running work or,
// once idle, starts the next turn. The parent gets the delegated task's result when its work ends, not when the
// operator leaves. Without a terminal the worker runs the task to its outcome and exits.
//
// The worker also supervises its direct children and pumps its inbox. Only explicit messages get automatic replies.
// When the task delegates, its final answer includes the turn that handles the last outstanding result.
import { Cause, Deferred, Exit, Fiber } from "effect";
import { attempt, Effect, fromPromise, Result, runDetached } from "./effect.ts";
import fs from "node:fs";
import type { TurnOutcome } from "./agents/types.ts";
import { approvalSummary, trackApprovals } from "./approvals.ts";
import { LIMITS } from "./attachments.ts";
import { isEligibleForAutoClose, SubagentAutoCloser } from "./autoclose.ts";
import { serveChildModels } from "./child-model.ts";
import { Conversation, RECOVERY, resumeLabel } from "./conversation.ts";
import { endsBusy, mediaSince, outcomeFromIdle, readTranscript } from "./transcript.ts";
import { type ChildManifest, type ChildResult, Records, type TranscriptEntry } from "./domain.ts";
import { appendEvent, appendLog, errorMessage, readRecord, requireRecord, sleep, writeJsonAtomic } from "./fsutil.ts";
import { hunkDiffLauncher } from "./hunk/launch.ts";
import { rebindDeadRexSession, reclaimOrphanedPaneLock } from "./rex-session.ts";
import { type ChildPaths, childPaths, runPaths } from "./layout.ts";
import { currentPaneOwnerInfo, isStopRequested, runLineage, stopDescendants } from "./lineage.ts";
import { acquireStoreLock, type StoreLock, StoreLockedError } from "./lock.ts";
import { testHooks } from "./testhooks.ts";
import {
	paneTools,
	ChildSupervisor,
	finishPane,
	startPaneAgent,
	paneSessionRecord,
	shutdownSignals,
} from "./parent.ts";
import { PARENT } from "./messages.ts";
import {
	requestCancellation,
	cancelledTask,
	recordChildResult,
	cancelChildren,
	childWorkspace,
	hasOutstandingChildren,
} from "./children.ts";
import { paneModels, readSavedSession, sessionModel } from "./models.ts";
import { childTerminalTitle } from "./title.ts";
import type { ChatUI, TaskResult } from "./tui/index.tsx";
import { loadUI } from "./tui/load.ts";

function workerInstructions(agent: string) {
	const tools = paneTools(agent);
	return (
		"You are a coding agent working on a task that Pirex, a coordinating agent, delegated to you. Do the task in the " +
		"workspace. A person may watch this conversation and send you messages while you work; follow them. Finish with a " +
		"short report: what you changed, how you checked it, and anything left undone or failed. " +
		tools.instructions +
		"Use `delegate` with a distinct, short task-based pane `name`, a self-contained task and optional provider, model and effort for independent work. " +
		"Your children's results arrive as [Pirex] messages. End your turn when waiting for them, then review the results. " +
		"Use `children` and `cancel_child` for your direct children, " +
		"and `delegate` with child_id and provider, model and/or effort to change a direct child's model or effort. " +
		"Use `agents` to find your parent's address and peers (`parent` always means the run coordinator). " +
		"Use `send_message` for questions, blockers or coordination. It returns at once: don't wait " +
		"or poll for an answer; keep working on what you can. Replies and messages from other agents arrive as [Pirex] " +
		"messages; when one asks you something, your final message of that turn goes back to the sender as the reply. " +
		tools.display
	);
}

/** What the agent is told when a relaunched worker continues a task an earlier worker was cut off from. */
export const continuationPrompt = (task: string, delegated = false): string =>
	"Pirex restarted the worker for this task after it stopped while you were working on it. Check the workspace for " +
	"what was already done" +
	(delegated
		? ", and `children` for the work you delegated: those children are still working and their results will arrive " +
			"as [Pirex] messages, so don't delegate the same work again"
		: "") +
	`, then finish the task:\n\n${task}`;

/** Exit code of a worker whose launch the parent gave up on or replaced: it ran nothing. */
export const EXIT_SUPERSEDED = 5;

/**
 * Why launch `n` may not run, judged under the child's lock: the supervisor marks a launch ended, or records a newer
 * one, only while holding that lock, so a worker that gets the lock afterwards always sees it.
 */
function fenced(manifest: ChildManifest, n: number): string | undefined {
	const latest = manifest.launches.at(-1);
	if (!latest) return undefined;
	const mine = manifest.launches.find(launch => launch.n === n);
	if (!mine) return `launch ${n} is not recorded for this child`;
	if (mine.ended) return `the parent gave up on launch ${n}: ${mine.ended.reason}`;
	if (latest.n !== n) return `launch ${n} was superseded by launch ${latest.n}`;
	return undefined;
}

/** Where the delegated task (or its latest continuation) was sent in `entries`; -1 when it was not. */
function taskSentAt(entries: readonly TranscriptEntry[]): number {
	// Pirex's own recovery messages (retries, usage resumes) continue the work, and other agents' messages steer it or
	// come after it; none of them restarts it.
	return entries.findLastIndex(
		entry => entry.kind === "task" || (entry.kind === "pirex" && entry.name !== RECOVERY && !entry.from),
	);
}

/**
 * The outcome an earlier worker saw but did not record: the transcript has the task's work ending (an `idle` after the
 * last task or continuation was sent). Undefined when the work was cut off.
 */
function recordedOutcome(entries: readonly TranscriptEntry[], sentAt: number): TurnOutcome | undefined {
	if (sentAt < 0 || endsBusy(entries)) return undefined;
	let text = "";
	// A child result continues the delegated work. Later interactive turns must not replace that outcome.
	const lastResult = entries.findLastIndex(entry => entry.kind === "pirex" && entry.name === "result" && !!entry.from);
	for (let i = Math.max(sentAt, lastResult) + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry?.kind === "message") text = entry.text ?? "";
		if (entry?.kind === "idle") return outcomeFromIdle(entry, text);
	}
	return undefined;
}

/**
 * Run the worker for `childId`. `launch` is the supervisor's launch number (fencing); `interactive` (default: stdin and
 * stdout are a terminal) attaches the operator to the child's conversation until they leave. An interactive worker
 * started for a child that already has a result (`pirex attach`) just reopens the conversation.
 */
export function runWorker(options: {
	runDir: string;
	childId: string;
	launch?: number | undefined;
	interactive?: boolean;
}): Effect.Effect<number, unknown> {
	return Effect.suspend(() => {
		const { runDir, childId, launch: launchArg } = options;
		const paths = childPaths(runDir, childId);
		const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
		return runWorkerSession(paths, runDir, childId, launchArg, interactive).pipe(
			Effect.onExit(exit =>
				Effect.sync(() => {
					const code = Exit.isSuccess(exit) ? exit.value : 1;

					// Attach reopens a conversation without taking ownership of the original launch.
					if (launchArg !== undefined) {
						writeJsonAtomic(paths.launchExit(launchArg), { code, at: new Date().toISOString(), pid: process.pid });
					}
				}),
			),
		);
	});
}

function runWorkerSession(
	paths: ChildPaths,
	runDir: string,
	childId: string,
	launchArg: number | undefined,
	interactive: boolean,
): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		const events = runPaths(runDir).events;
		const workerStartedAt = Date.now();
		let ui: ChatUI | undefined;
		const log = (line: string, { show = !interactive }: { show?: boolean } = {}): void => {
			const stamped = `[${new Date().toISOString()}] ${line}`;
			appendLog(paths.log, `${stamped}\n`);
			if (ui && show) ui.note(line);
			else if (show) console.log(stamped);
		};
		let child = requireRecord(Records.child, paths.manifest);
		const run = requireRecord(Records.run, runPaths(runDir).manifest);
		const launch = launchArg ?? child.launches.at(-1)?.n ?? 0;

		if (readRecord(Records.childResult, paths.result) && !interactive) {
			log(`child ${childId} already has a recorded result; nothing to do`);
			return 0;
		}

		const hooks = testHooks();
		if (hooks.workerEnv) Object.assign(process.env, hooks.workerEnv);
		if (hooks.holdWorkerUntil) {
			log(`test hook: holding before the lock until ${hooks.holdWorkerUntil} exists`);
			while (!fs.existsSync(hooks.holdWorkerUntil)) yield* sleep(100);
		}

		const paneOwner = currentPaneOwnerInfo(interactive);

		// Another worker holding the lock is refused after 5 s; the supervisor holds it only briefly, so it is waited for.
		let lock: StoreLock;
		let checkedHolder = false;
		const waitStarted = Date.now();
		for (;;) {
			const acquired = attempt(() =>
				acquireStoreLock(paths.lock, {
					role: "worker",
					waitMs: 250,
					info: { runId: run.runId, childId, launch, ...paneOwner },
				}),
			);
			if (Result.isSuccess(acquired)) {
				lock = acquired.success;
				break;
			}
			const error = acquired.failure;
			if (!(error instanceof StoreLockedError)) return yield* Effect.fail(error);
			if (!checkedHolder && error.owner?.role === "worker" && error.owner.childId === childId) {
				checkedHolder = true;
				if (yield* reclaimOrphanedPaneLock(paths.lock, error.owner, { role: "worker", log })) continue;
			}
			const limit = error.owner?.role === "supervisor" ? 30_000 : 5_000;
			if (Date.now() - waitStarted >= limit) {
				console.error(`pirex: refusing to start: ${error.message}`);
				log(`refusing to start: ${error.message}`, { show: false });
				return 3;
			}
		}

		// Under the lock: is this launch still wanted? A child with a result is no longer supervised, so any interactive
		// worker may reopen its conversation.
		// Retain the lock through all cleanup, even on a failed startup or early return.

		// Headless shutdown must return through runWorker so it can publish the launch exit record.
		const requested = yield* Deferred.make<number>();
		const onSignal = (signal: NodeJS.Signals) => {
			log(`${signal}: stopping; a relaunched worker continues this task`);
			Deferred.doneUnsafe(requested, Effect.succeed(130));
		};
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				lock.release();
				if (!interactive) for (const signal of shutdownSignals) process.off(signal, onSignal);
			}),
		);

		child = requireRecord(Records.child, paths.manifest);
		fs.rmSync(paths.approval, { force: true });
		const recorded = readRecord(Records.childResult, paths.result);
		const replay = readTranscript(paths.transcript, { strict: true });
		const saved = readSavedSession(paths.session, replay);
		const started = readRecord(Records.started, paths.started);
		const delivered = fs.existsSync(paths.delivered);
		const refusal =
			launchArg !== undefined ? fenced(child, launchArg) : recorded || delivered ? undefined : fenced(child, launch);
		if (refusal) {
			log(`refusing to start: ${refusal}`, { show: true });
			appendEvent(events, { at: new Date().toISOString(), type: "worker_refused", childId, launch, reason: refusal });
			return EXIT_SUPERSEDED;
		}
		const taskDone = Boolean(recorded || (launchArg === undefined && delivered));
		if (recorded && !interactive) return 0;
		const { task } = child;
		const { earlier } = saved;
		const agentRef = earlier?.agent ?? child.agent;
		/** The address of the agent that delegated this task: its result goes there. */
		const owner = child.parentId ?? PARENT;

		/** Record the task's result, from the agent and model that ended it (`/model` may have switched them). */
		const writeResult = (
			fields: Pick<ChildResult, "status" | "answer" | "reason" | "interrupted" | "attachments" | "failure">,
			model: string | null,
			agent = agentRef,
		): void => recordChildResult(runDir, paths, { childId, agent, model, launch, ...fields });
		const cancelRequested = (): boolean => fs.existsSync(paths.cancel);
		/** A cancelled task cancels the work it delegated: each of those workers passes it on to its own children. */
		const cancelDelegated = (): void => {
			const cancelled = attempt(() => {
				const asked = cancelChildren(runDir, undefined, "parent", childId);
				if (asked.length) log(`cancelled delegated work: ${asked.join(", ")}`, { show: false });
			});
			if (Result.isFailure(cancelled)) {
				const error = cancelled.failure;
				log(`could not cancel delegated work: ${errorMessage(error)}`, { show: false });
			}
		};
		const stopRequested = (): boolean => isStopRequested(paths.stop, workerStartedAt);

		const cancelStartup = (model: string | null) => writeResult(cancelledTask(Boolean(started)), model);
		const stopped = stopRequested();
		if (stopped || (!taskDone && !started && cancelRequested())) {
			if (!taskDone) {
				if (stopped) log("parent exited before the child started; stopping", { show: false });
				else log("cancellation was requested before the child started; nothing was sent", { show: true });
				cancelStartup(null);
			}
			return 0;
		}
		const autoCloseEligible = isEligibleForAutoClose({ interactive, launchArg, taskDoneAtStart: taskDone });

		// The agent: the earlier session when there is one (a relaunch, or `attach`), else a new one.
		const initialEffort = earlier ? earlier.effort : child.effort;
		const workspace = childWorkspace(run, child);
		const checkout = child.worktree && `${child.worktree.branch} at ${child.worktree.path}`;
		const note = !checkout
			? ""
			: workspace === child.workspace
				? ` Your Git worktree is on branch ${checkout}. Commit completed changes on that branch so the coordinator can review and merge them.`
				: ` Your Git worktree (${checkout}) is unavailable. You are in the shared workspace ${workspace}.`;
		// Load the interactive renderer before sending work so startup cannot consume the steering window.
		const [{ paneMcpServer }, view] = yield* Effect.all(
			[fromPromise(() => import("./mcp.ts")), interactive ? loadUI() : Effect.succeed(undefined)],
			{ concurrency: "unbounded" },
		);
		const startOptions = {
			effort: initialEffort,
			cwd: workspace,
			model: sessionModel(earlier),
			instructions: workerInstructions(agentRef) + note,
			mcpServers: [paneMcpServer(runDir, childId)],
			access: run.access,
			log: (line: string) => log(line, { show: false }),
		};
		const opened = yield* Effect.result(
			startPaneAgent(agentRef, startOptions, earlier, line => log(line, { show: true })),
		);
		if (Result.isFailure(opened)) {
			const error = opened.failure;
			const reason = `agent_start_failed: ${errorMessage(error)}`;
			console.error(`pirex: ${agentRef} did not start: ${errorMessage(error)}`);
			log(reason, { show: false });
			if (!recorded) writeResult({ status: "failed", answer: "", reason, interrupted: Boolean(started) }, null);
			return 1;
		}
		let stopSubagents = false;
		const { session, resumed } = opened.success;
		yield* Effect.addFinalizer(() =>
			stopSubagents
				? stopDescendants(runDir, {
						parentId: childId,
						selfBlockId: process.env["REX_BLOCK"]?.trim() || undefined,
						log: startOptions.log,
					}).pipe(Effect.orDie, Effect.asVoid)
				: Effect.void,
		);

		let stopApprovals: (() => void) | undefined;
		yield* Effect.addFinalizer(() => Effect.sync(() => stopApprovals?.()));
		let shutdown = () => finishPane([session.close()]);
		yield* Effect.addFinalizer(() => shutdown());
		if (stopRequested()) {
			if (!taskDone) cancelStartup(session.model ?? null);
			return 0;
		}
		// A runtime may normalize the reference (ACP's legacy `MODEL-EFFORT` IDs); keep the effort that went with it, or a
		// reopened session would fall back to the provider's default.
		let effort = initialEffort;
		if (!effort && session.agent !== agentRef) {
			const models = session.listModels
				? yield* session.listModels().pipe(Effect.catch(() => Effect.succeed(undefined)))
				: undefined;
			const current = models?.find(m => m.current);
			if (current?.explicitEffort) effort = current.effort;
		}
		const sessionRecord = paneSessionRecord(session, agentRef, effort, earlier, replay, resumed, { taskDone });
		const hasDelegates = () => hasOutstandingChildren(runDir, childId);
		if (saved.backup) log(`Damaged session saved to ${saved.backup()}. Recovering from transcript.`);
		writeJsonAtomic(paths.session, sessionRecord);
		appendEvent(events, {
			at: sessionRecord.updatedAt,
			type: "worker_started",
			childId,
			pid: process.pid,
			launch,
			interactive,
			sessionId: session.sessionId,
			resumed,
		});
		log(
			`worker for ${childId} (launch ${launch}) pid ${process.pid}: ${agentRef}, session ${session.sessionId}${resumed ? " (reopened)" : ""}`,
			{ show: false },
		);
		const conversation = new Conversation(session, paths.transcript, {
			waitFile: paths.usageWait,
			autoResume: run.autoResume !== false,
			event: event => appendEvent(events, { at: new Date().toISOString(), childId, ...event }),
			jitterMs: hooks.usageJitterMs,
		});
		shutdown = () => finishPane([conversation.close()]);
		if (taskDone) conversation.restoreWait(undefined, replay);
		// While the agent waits for an answer in this pane, the parent sees it (approval.json).
		stopApprovals = trackApprovals(conversation, { runDir, childId, launch });
		// Before anything is sent: a handoff owed to this provider goes with the next prompt, interactive or not.
		const models = paneModels({
			conversation,
			sessionFile: paths.session,
			record: sessionRecord,
			options: startOptions,
			hasOutstandingChildren: hasDelegates,
		});
		// The child's inbox starts after the task has been sent.
		let pending = false;
		const supervisor = new ChildSupervisor(runDir, run, conversation, startOptions.log, {
			ownerAddress: childId,
		});

		shutdown = () => finishPane([conversation.close(), supervisor.drain()]);
		let closing = false;
		let stopping = false;
		let taskFailed = false;
		let cancelTimer: NodeJS.Timeout | undefined;
		const autoCloser = new SubagentAutoCloser({
			runDir,
			childId,
			owner: lock.owner,
			conversation,
			eligible: autoCloseEligible,
			isTaskPending: () => pending,
			hasUiInteraction: () => Boolean(ui?.hasPendingInteraction),
			isStopping: () => stopping || closing,
			onAutoClose: () => ui?.close(),
			log: startOptions.log,
		});
		const stopWatching = () => {
			clearInterval(cancelTimer);
			clearInterval(stopTimer);
			autoCloser.stop();
			supervisor.stop();
		};
		yield* Effect.addFinalizer(() => Effect.sync(() => ui?.close()));
		let stopModels: (() => void) | undefined;

		// The delegated task: send it (or continue it after a cut-off worker), and record its outcome when the work ends.
		let initial: Effect.Effect<void, unknown> = Effect.void;
		// The task can finish before the UI opens. Buffer its result until we can render the line.
		let pendingResult: TaskResult | undefined;
		const showTaskResult = (result: TaskResult) => {
			if (view && ui) {
				ui.line(() => view.taskResultLine(result));
				ui.refresh();
			} else pendingResult = result;
		};
		const handleStop = Effect.gen(function* () {
			if (stopping || closing) return;
			stopping = true;
			stopWatching();
			log("parent exited; stopping child worker", { show: false });
			if (pending) {
				yield* finishPane([conversation.interrupt()], 1500);
				yield* finishPane([initial], 500);
				if (pending && !readRecord(Records.childResult, paths.result)) {
					writeResult(
						{ status: "cancelled", answer: "", reason: "parent_exited", interrupted: Boolean(started) },
						conversation.session.model ?? null,
						conversation.session.agent,
					);
					pending = false;
				}
			} else if (conversation.busy) {
				yield* finishPane([conversation.interrupt()], 1000);
			}
			if (ui) ui.close();
			else Deferred.doneUnsafe(requested, Effect.succeed(0));
		});

		const stopTimer = setInterval(() => {
			if (stopRequested()) runDetached(handleStop, error => log(`stopping failed: ${errorMessage(error)}`));
		}, 150);
		stopTimer.unref();
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				closing = true;
				stopWatching();
				stopModels?.();
			}),
		);
		// Install handlers before started.json tells the parent that the task is running.
		if (!interactive) for (const signal of shutdownSignals) process.once(signal, onSignal);
		if (!taskDone) {
			const sentAt = taskSentAt(replay);
			const seen = started ? recordedOutcome(replay, sentAt) : undefined;
			// Images the agent sends back while it works on the task go to the parent with the result: those already in
			// the transcript since the task was sent (an earlier launch), and those recorded from here on.
			const earlierMedia = mediaSince(replay, sentAt + 1);
			const record = (outcome: TurnOutcome, interrupted: boolean): void => {
				const status =
					cancelRequested() && outcome.status !== "completed"
						? "cancelled"
						: outcome.status === "completed"
							? "done"
							: "failed";
				const attachments = [...earlierMedia, ...mediaSince(conversation.recorded, 0)].slice(-LIMITS.maxResultImages);
				writeResult(
					{
						status,
						answer: outcome.text,
						reason: status === "done" ? null : (outcome.error ?? outcome.status),
						interrupted,
						...(attachments.length ? { attachments } : {}),
						...(status === "failed" && outcome.failure ? { failure: outcome.failure } : {}),
					},
					conversation.session.model ?? null,
					conversation.session.agent,
				);
				pending = false;
				clearInterval(cancelTimer);
				log(`delegated task ${status}${outcome.text ? `: ${outcome.text}` : ""}`, { show: false });
				showTaskResult({ status, owner, autoCloseEligible });
			};
			// An idle turn can be the agent yielding while it waits for its own delegates.
			const complete = (outcome: TurnOutcome, interrupted: boolean) =>
				Effect.gen(function* () {
					while (outcome.status === "completed" && (conversation.busy || hasDelegates())) {
						if (closing || stopping) return;
						if (cancelRequested()) {
							cancelDelegated();
							record({ status: "interrupted", text: outcome.text, error: "cancelled" }, interrupted);
							return;
						}
						yield* sleep(100);
						if (closing || stopping) return;
						outcome = conversation.lastOutcome ?? outcome;
					}
					record(outcome, interrupted);
				});
			pending = true;
			let taskCompletion: Effect.Effect<void, unknown>;
			if (seen) {
				log("resuming from the last completed turn", { show: true });
				taskCompletion = complete(seen, false);
			} else {
				const outcome = conversation.nextIdle();
				// The task's attachments go again with a continuation, in case the agent's session could not be reopened.
				const attachments = child.attachments ?? [];
				// A usage wait an earlier worker recorded carries on here; a session that could not be reopened gets the task again.
				if (started) {
					const continuation = () => continuationPrompt(task, hasDelegates());
					const waiting = conversation.restoreWait(resumed ? undefined : { text: continuation(), attachments }, replay);
					if (waiting) log(`waiting for the usage reset; resumes ${waiting.resumeAt}`, { show: false });
					else conversation.send(continuation(), "pirex", attachments);
				} else {
					writeJsonAtomic(paths.started, { at: new Date().toISOString(), launch, sessionId: session.sessionId });
					conversation.send(task, "task", attachments);
				}
				taskCompletion = outcome.pipe(Effect.flatMap(result => complete(result, Boolean(started))));
				let cancelling = false;
				let interrupting = false;
				cancelTimer = setInterval(() => {
					if (interrupting || !cancelRequested()) return;
					if (!cancelling) {
						cancelling = true;
						log("cancellation requested; stopping the agent", { show: true });
						cancelDelegated();
					}
					interrupting = true;
					runDetached(
						conversation.interrupt().pipe(
							Effect.tap(() => Effect.sync(() => clearInterval(cancelTimer))),
							Effect.ensuring(
								Effect.sync(() => {
									interrupting = false;
								}),
							),
						),
						// The next tick tries again: the agent is still working.
						error => log(`could not stop the agent: ${errorMessage(error)}`),
					);
				}, 300);
				cancelTimer.unref();
			}
			const watched = taskCompletion.pipe(
				Effect.tapCause(cause =>
					Effect.sync(() => {
						if (Cause.hasInterruptsOnly(cause)) return;
						log(`could not record the delegated task's result: ${errorMessage(Cause.squash(cause))}`);
						// Left open, the pane would hold its lock with no result. A relaunched worker records it.
						taskFailed = true;
						ui?.close();
					}),
				),
			);
			// The UI, cancellation and headless completion all observe the same result writer.
			initial = Fiber.join(yield* Effect.forkScoped(watched, { startImmediately: true }));
		}

		// After the task, so messages that arrived before it started come after it.
		supervisor.start();
		const serving = attempt(() => serveChildModels(paths.dir, lock.owner, models, startOptions.log));
		if (Result.isFailure(serving)) {
			const error = serving.failure;
			log("Remote model selection unavailable: " + errorMessage(error), { show: false });
		} else stopModels = serving.success;
		if (!view) {
			const completed = Effect.gen(function* () {
				yield* initial;
				while (!supervisor.stopped && (supervisor.scan() || conversation.busy)) yield* sleep(100);
				return 0;
			});
			return yield* Effect.raceFirst(completed, Deferred.await(requested));
		}

		const rendered = yield* Effect.result(
			Effect.gen(function* () {
				const { ChatUI, chatTitle } = view;
				ui = yield* ChatUI.open({
					title: childTerminalTitle(childId, child.name),
					awaitingWork: () => pending,
					resume: { runDir, cwd: workspace, childId },
					models,
					header: {
						left: chatTitle(agentRef, session.model, workspace),
						right: () => ({ kind: "child", name: child.name, id: childId, launch }),
					},
					details: () => ({
						kind: "child",
						id: childId,
						launch,
						agent: conversation.session.agent,
						model: conversation.session.model,
						runId: child.runId,
						workspace,
						checkout,
						task,
					}),
					conversation,
					replay,
					lineage: runLineage(runDir, childId),
					cwd: workspace,
					diff: hunkDiffLauncher({
						rexSessionId: () => run.rex.sessionId,
						rebindRexSession: failed => rebindDeadRexSession(runDir, run, failed, { log: startOptions.log }),
						cwd: workspace,
						inbox: paths.inbox,
					}),
					taskLabel: "task (from parent)",
					intro: recorded
						? `The delegated task already has its result (${recorded.status}). Type to keep talking to this agent; /exit to close.`
						: taskDone
							? "The parent already stopped waiting for this task (worker missing). Type to keep talking to this agent; /exit to close."
							: "Working on the delegated task. Type to steer it (Enter sends); /help for commands.",
					canExit: () =>
						pending
							? "The parent is still waiting for this task. Steer it, wait for it, or /cancel it before you /exit."
							: undefined,
					onCancel: () => {
						if (pending && !cancelRequested()) requestCancellation(runDir, paths, childId, "operator");
						if (pending && conversation.usageWait?.manual) {
							cancelDelegated();
							Effect.runFork(
								initial.pipe(
									Effect.tap(() => Effect.sync(() => ui?.close())),
									Effect.ignoreCause,
								),
							);
						}
					},
					status: () => {
						const result = readRecord(Records.childResult, paths.result);
						return [
							`child ${childId} on ${conversation.session.agent}, launch ${launch}`,
							`session ${conversation.session.sessionId}`,
							...(checkout ? [`worktree ${checkout}`] : []),
							`delegated task: ${result ? `${result.status}, delivered via ${paths.result}` : conversation.usageWait?.manual ? "paused; auto-resume off; the parent is waiting" : conversation.usageWait ? `waiting for usage reset, resumes ${resumeLabel(conversation.usageWait.resumeAt)}; the parent is waiting` : "working; the parent is waiting"}`,
							...conversation.approvals.map(
								request => `waiting for your approval (y / n): ${approvalSummary(request)}`,
							),
						];
					},
				});
				if (pendingResult) showTaskResult(pendingResult);
				if (stopping || taskFailed) {
					ui.close();
					return undefined;
				}
				autoCloser.start();
				yield* ui.run();
				return ui;
			}).pipe(Effect.catchDefect(Effect.fail)),
		);
		if (Result.isFailure(rendered)) {
			const error = rendered.failure;
			log(`worker UI error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, {
				show: false,
			});
			console.error(`pirex: ${errorMessage(error)}`);
			return 1;
		}
		if (taskFailed) return 1;
		if (!rendered.success) return 0;
		if (stopping) {
			log("stopped by parent exit", { show: false });
			return 0;
		}
		if (autoCloser.triggered && !autoCloser.disarmed && rendered.success.exitReason !== "exit") {
			log("auto-closed completed subagent after parent delivery", { show: false });
			return 0;
		}
		if (pending)
			log("the pane closed while the task was still running; a relaunched worker continues it", { show: false });
		else yield* Effect.ignoreCause(initial);
		log("operator left the conversation", { show: false });
		stopSubagents = rendered.success.exitReason === "exit";
		return 0;
	}).pipe(Effect.scoped);
}
