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
import fs from "node:fs";
import { startAgent } from "./agents/registry.js";
import type { AgentSession, TurnOutcome } from "./agents/types.js";
import { approvalSummary, trackApprovals } from "./approvals.js";
import { LIMITS } from "./attachments.js";
import { isEligibleForAutoClose, SubagentAutoCloser } from "./autoclose.js";
import { serveChildModels } from "./child-model.js";
import { Conversation, RECOVERY, resumeLabel } from "./conversation.js";
import { endsBusy, mediaSince, outcomeFromIdle, readTranscript } from "./transcript.js";
import {
	type ChildManifest,
	type ChildResult,
	Records,
	type SessionRecord,
	type Started,
	type TranscriptEntry,
} from "./domain.js";
import { appendEvent, appendLog, errorMessage, readRecord, requireRecord, sleep, writeJsonAtomic } from "./fsutil.js";
import { hunkDiffLauncher } from "./hunk/launch.js";
import { rebindDeadRexSession, reclaimOrphanedPaneLock } from "./rex-session.js";
import { type ChildPaths, childPaths, runPaths } from "./layout.js";
import { currentPaneOwnerInfo, isStopRequested, runLineage, stopDescendants } from "./lineage.js";
import { acquireStoreLock, type StoreLock, StoreLockedError } from "./lock.js";
import { testHooks } from "./testhooks.js";
import { DISPLAY_INSTRUCTIONS, paneMcpServer } from "./mcp.js";
import { ChildSupervisor, finishPane } from "./parent.js";
import { PARENT } from "./messages.js";
import { cancelChildren, childWorkspace, hasOutstandingChildren } from "./children.js";
import { handoffAfterReopen, paneModels, readSavedSession, sessionModel } from "./models.js";
import { childTerminalTitle } from "./title.js";
import { ChatUI, chatTitle, type Span, span } from "./tui/index.js";

export const WORKER_INSTRUCTIONS =
	"You are a coding agent working on a task that Pirex, a coordinating agent, delegated to you. Do the task in the " +
	"workspace. A person may watch this conversation and send you messages while you work; follow them. Finish with a " +
	"short report: what you changed, how you checked it, and anything left undone or failed. " +
	"Use the `pirex_execute` tool for Pirex operations. Its `code` argument is a JavaScript program body. " +
	"Call functions under `tools.pirex`, e.g. `return await tools.pirex.agents()`. " +
	"Use `delegate` with a distinct, short task-based pane `name`, a self-contained task and optional provider, model and effort for independent work. " +
	"Your children's results arrive as [Pirex] messages. End your turn when waiting for them, then review the results. " +
	"Use `children` and `cancel_child` for your direct children, " +
	"and `delegate` with child_id and provider, model and/or effort to change a direct child's model or effort. " +
	"Use `agents` to find your parent's address and peers (`parent` always means the run coordinator). " +
	"Use `send_message` for questions, blockers or coordination. It returns at once: don't wait " +
	"or poll for an answer; keep working on what you can. Replies and messages from other agents arrive as [Pirex] " +
	"messages; when one asks you something, your final message of that turn goes back to the sender as the reply. " +
	DISPLAY_INSTRUCTIONS;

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
export async function runWorker(options: {
	runDir: string;
	childId: string;
	launch?: number | undefined;
	interactive?: boolean;
}): Promise<number> {
	const { runDir, childId, launch: launchArg } = options;
	const paths = childPaths(runDir, childId);
	const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
	let code = 1;
	try {
		code = await runWorkerSession(paths, runDir, childId, launchArg, interactive);
		return code;
	} finally {
		// Attach reopens a conversation without taking ownership of the original launch.
		if (launchArg !== undefined) {
			writeJsonAtomic(paths.launchExit(launchArg), { code, at: new Date().toISOString(), pid: process.pid });
		}
	}
}

async function runWorkerSession(
	paths: ChildPaths,
	runDir: string,
	childId: string,
	launchArg: number | undefined,
	interactive: boolean,
): Promise<number> {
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
		while (!fs.existsSync(hooks.holdWorkerUntil)) await sleep(100);
	}

	const paneOwner = currentPaneOwnerInfo(interactive);

	// Another worker holding the lock is refused after 5 s; the supervisor holds it only briefly, so it is waited for.
	let lock: StoreLock;
	let checkedHolder = false;
	const waitStarted = Date.now();
	for (;;) {
		try {
			lock = acquireStoreLock(paths.lock, {
				role: "worker",
				waitMs: 250,
				info: { runId: run.runId, childId, launch, ...paneOwner },
			});
			break;
		} catch (error) {
			if (!(error instanceof StoreLockedError)) throw error;
			if (!checkedHolder && error.owner?.role === "worker" && error.owner.childId === childId) {
				checkedHolder = true;
				if (await reclaimOrphanedPaneLock(paths.lock, error.owner, { role: "worker", log })) continue;
			}
			const limit = error.owner?.role === "supervisor" ? 30_000 : 5_000;
			if (Date.now() - waitStarted >= limit) {
				console.error(`pirex: refusing to start: ${error.message}`);
				log(`refusing to start: ${error.message}`, { show: false });
				return 3;
			}
		}
	}

	// Under the lock: is this launch still wanted? A child with a result is no longer supervised, so any interactive
	// worker may reopen its conversation.
	let recorded: ChildResult | undefined;
	let saved: ReturnType<typeof readSavedSession>;
	let replay: TranscriptEntry[];
	let started: Started | undefined;
	try {
		child = requireRecord(Records.child, paths.manifest);
		fs.rmSync(paths.approval, { force: true });
		recorded = readRecord(Records.childResult, paths.result);
		replay = readTranscript(paths.transcript, { strict: true });
		saved = readSavedSession(paths.session, replay);
		started = readRecord(Records.started, paths.started);
	} catch (error) {
		lock.release();
		throw error;
	}
	const delivered = fs.existsSync(paths.delivered);
	const refusal =
		launchArg !== undefined ? fenced(child, launchArg) : recorded || delivered ? undefined : fenced(child, launch);
	if (refusal) {
		log(`refusing to start: ${refusal}`, { show: true });
		appendEvent(events, { at: new Date().toISOString(), type: "worker_refused", childId, launch, reason: refusal });
		lock.release();
		return EXIT_SUPERSEDED;
	}
	const taskDone = Boolean(recorded || (launchArg === undefined && delivered));
	if (recorded && !interactive) {
		lock.release();
		return 0;
	}
	const task = child.task;
	const { earlier } = saved;
	const agentRef = earlier?.agent ?? child.agent;
	/** The address of the agent that delegated this task: its result goes there. */
	const owner = child.parentId ?? PARENT;

	/** Record the task's result, from the agent and model that ended it (`/model` may have switched them). */
	const writeResult = (
		fields: Pick<ChildResult, "status" | "answer" | "reason" | "interrupted" | "attachments" | "failure">,
		model: string | null,
		agent = agentRef,
	): void => {
		const result: ChildResult = {
			childId,
			agent,
			model,
			finishedAt: new Date().toISOString(),
			launch,
			...fields,
		};
		writeJsonAtomic(paths.result, result);
		fs.rmSync(paths.usageWait, { force: true });
		appendEvent(events, {
			at: result.finishedAt,
			type: "child_result",
			childId,
			status: result.status,
			...(result.failure ? { failure: result.failure.kind } : {}),
		});
	};
	const cancelRequested = (): boolean => fs.existsSync(paths.cancel);
	/** A cancelled task cancels the work it delegated: each of those workers passes it on to its own children. */
	const cancelDelegated = (): void => {
		try {
			const asked = cancelChildren(runDir, undefined, "parent", childId);
			if (asked.length) log(`cancelled delegated work: ${asked.join(", ")}`, { show: false });
		} catch (error) {
			log(`could not cancel delegated work: ${errorMessage(error)}`, { show: false });
		}
	};
	const stopRequested = (): boolean => isStopRequested(paths.stop, workerStartedAt);

	if (stopRequested()) {
		if (!taskDone) {
			log("parent exited before the child started; stopping", { show: false });
			writeResult(
				{
					status: "cancelled",
					answer: "",
					reason: started ? "parent_exited" : "cancelled_before_start",
					interrupted: Boolean(started),
				},
				null,
			);
		}
		lock.release();
		return 0;
	}

	const autoCloseEligible = isEligibleForAutoClose({ interactive, launchArg, taskDoneAtStart: taskDone });
	if (!taskDone && !started && cancelRequested()) {
		log("cancellation was requested before the child started; nothing was sent", { show: true });
		writeResult({ status: "cancelled", answer: "", reason: "cancelled_before_start", interrupted: false }, null);
		lock.release();
		return 0;
	}

	// The agent: the earlier session when there is one (a relaunch, or `attach`), else a new one.
	let session: AgentSession;
	let resumed = false;
	const initialEffort = earlier ? earlier.effort : child.effort;
	const workspace = childWorkspace(run, child);
	const checkout = child.worktree && `${child.worktree.branch} at ${child.worktree.path}`;
	const note = !checkout
		? ""
		: workspace === child.workspace
			? ` Your Git worktree is on branch ${checkout}. Commit completed changes on that branch so the coordinator can review and merge them.`
			: ` Your Git worktree (${checkout}) is unavailable. You are in the shared workspace ${workspace}.`;
	const startOptions = {
		effort: initialEffort,
		cwd: workspace,
		model: sessionModel(earlier),
		instructions: WORKER_INSTRUCTIONS + note,
		mcpServers: [paneMcpServer(runDir, childId)],
		access: run.access,
		log: (line: string) => log(line, { show: false }),
	};
	try {
		if (earlier && !earlier.unused) {
			try {
				session = await startAgent(agentRef, { ...startOptions, resume: earlier.sessionId });
				resumed = session.sessionId === earlier.sessionId;
			} catch (error) {
				log(`could not reopen session ${earlier.sessionId}: ${errorMessage(error)}; starting a new one`, {
					show: true,
				});
				session = await startAgent(agentRef, startOptions);
			}
		} else session = await startAgent(agentRef, startOptions);
	} catch (error) {
		const reason = `agent_start_failed: ${errorMessage(error)}`;
		console.error(`pirex: ${agentRef} did not start: ${errorMessage(error)}`);
		log(reason, { show: false });
		if (!recorded) writeResult({ status: "failed", answer: "", reason, interrupted: Boolean(started) }, null);
		lock.release();
		return 1;
	}
	if (stopRequested()) {
		if (!taskDone) {
			writeResult(
				{
					status: "cancelled",
					answer: "",
					reason: started ? "parent_exited" : "cancelled_before_start",
					interrupted: Boolean(started),
				},
				session.model ?? null,
			);
		}
		await finishPane([session.close()]);
		lock.release();
		return 0;
	}
	// A runtime may normalize the reference (ACP's legacy `MODEL-EFFORT` IDs); keep the effort that went with it, or a
	// reopened session would fall back to the provider's default.
	let effort = initialEffort;
	if (!effort && session.agent !== agentRef) {
		const models = await session.listModels?.().catch(() => undefined);
		const current = models?.find(m => m.current);
		if (current?.explicitEffort) effort = current.effort;
	}
	const now = new Date().toISOString();
	const handoff = handoffAfterReopen(earlier, resumed, replay, agentRef);
	const sessionRecord: SessionRecord = {
		agent: session.agent,
		sessionId: session.sessionId,
		model: session.model ?? null,
		...(effort ? { effort } : {}),
		startedAt: earlier?.sessionId === session.sessionId ? earlier.startedAt : now,
		updatedAt: now,
		unused: taskDone && !resumed,
		...(earlier?.contextStart !== undefined ? { contextStart: earlier.contextStart } : {}),
		...(earlier?.previous ? { previous: earlier.previous } : {}),
		...(handoff ? { handoff } : {}),
	};
	const openConversation = () => {
		if (saved.backup) log(`Damaged session saved to ${saved.backup()}. Recovering from transcript.`);
		writeJsonAtomic(paths.session, sessionRecord);
		appendEvent(events, {
			at: now,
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
		if (taskDone) conversation.restoreWait(undefined, replay);
		// While the agent waits for an answer in this pane, the parent sees it (approval.json).
		const stopApprovals = trackApprovals(conversation, { runDir, childId, launch });
		// Before anything is sent: a handoff owed to this provider goes with the next prompt, interactive or not.
		const models = paneModels({
			conversation,
			sessionFile: paths.session,
			record: sessionRecord,
			options: startOptions,
			hasOutstandingChildren: () => hasOutstandingChildren(runDir, childId),
		});
		return { conversation, stopApprovals, models };
	};
	let opened: ReturnType<typeof openConversation>;
	try {
		opened = openConversation();
	} catch (error) {
		await finishPane([session.close()]);
		lock.release();
		throw error;
	}
	const { conversation, stopApprovals, models } = opened;
	// The child's inbox starts after the task has been sent.
	let pending = false;
	const supervisor = new ChildSupervisor(runDir, run, conversation, line => log(line, { show: false }), {
		ownerAddress: childId,
	});

	let stopModels: (() => void) | undefined;
	let closing = false;
	let stopping = false;
	let cancelTimer: NodeJS.Timeout | undefined;
	let stopTimer: NodeJS.Timeout | undefined;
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
		log: line => log(line, { show: false }),
	});
	const finish = async (code: number, stopSubagents = false): Promise<number> => {
		if (closing) return code;
		closing = true;
		clearInterval(cancelTimer);
		clearInterval(stopTimer);
		autoCloser.stop();
		supervisor.stop();
		stopModels?.();
		ui?.close();
		await finishPane([conversation.close(), supervisor.drain()]);
		stopApprovals();
		try {
			if (stopSubagents)
				await stopDescendants(runDir, {
					parentId: childId,
					selfBlockId: process.env["REX_BLOCK"]?.trim() || undefined,
					log: line => log(line, { show: false }),
				});
		} finally {
			lock.release();
		}
		return code;
	};
	// Headless shutdown must return through runWorker so it can publish the launch exit record.
	let requestExit: ((code: number) => void) | undefined;

	// The delegated task: send it (or continue it after a cut-off worker), and record its outcome when the work ends.
	let initial: Promise<void> = Promise.resolve();
	let resultLine: Span[] | undefined;
	const handleStop = async (): Promise<void> => {
		if (stopping || closing) return;
		stopping = true;
		supervisor.stop();
		clearInterval(stopTimer);
		clearInterval(cancelTimer);
		autoCloser.stop();
		log("parent exited; stopping child worker", { show: false });
		if (pending) {
			await Promise.race([conversation.interrupt().catch(() => {}), sleep(1500)]);
			await Promise.race([initial.catch(() => {}), sleep(500)]);
			if (pending && !readRecord(Records.childResult, paths.result)) {
				writeResult(
					{ status: "cancelled", answer: "", reason: "parent_exited", interrupted: Boolean(started) },
					conversation.session.model ?? null,
					conversation.session.agent,
				);
				pending = false;
			}
		} else if (conversation.busy) {
			await Promise.race([conversation.interrupt().catch(() => {}), sleep(1000)]);
		}
		if (ui) ui.close();
		else requestExit?.(0);
	};
	stopTimer = setInterval(() => {
		if (stopRequested()) void handleStop();
	}, 150);
	stopTimer.unref();
	const requested = new Promise<number>(resolve => {
		requestExit = resolve;
	});
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const onSignal = (signal: NodeJS.Signals) => {
		log(`${signal}: stopping; a relaunched worker continues this task`);
		requestExit?.(130);
	};
	// Install handlers before started.json tells the parent that the task is running.
	if (!interactive) for (const signal of signals) process.once(signal, onSignal);
	try {
		if (!taskDone) {
			const sentAt = taskSentAt(replay);
			const seen = started ? recordedOutcome(replay, sentAt) : undefined;
			// Images the agent sends back while it works on the task go to the parent with the result: those already in
			// the transcript since the task was sent (an earlier launch), and those recorded from here on.
			const earlierMedia = mediaSince(replay, sentAt + 1);
			const record = (outcome: TurnOutcome, interrupted: boolean): void => {
				pending = false;
				clearInterval(cancelTimer);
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
				log(`delegated task ${status}${outcome.text ? `: ${outcome.text}` : ""}`, { show: false });
				resultLine = [
					span(status === "done" ? "✔ " : "! ", status === "done" ? "green" : "yellow", { bold: true }),
					span(`delegated task ${status}; result sent to ${owner}. `, status === "done" ? "green" : "yellow"),
					span(
						autoCloseEligible
							? `Pane closes once delivered to ${owner}; type to keep talking, or /exit to close.`
							: "Keep talking to this agent, or /exit to close.",
						"dim",
					),
				];
				// A task can end before the pane's UI is up; the UI then shows this line once it opens.
				ui?.line(resultLine);
			};
			// An idle turn can be the agent yielding while it waits for its own delegates.
			const complete = async (outcome: TurnOutcome, interrupted: boolean): Promise<void> => {
				while (outcome.status === "completed" && (conversation.busy || hasOutstandingChildren(runDir, childId))) {
					if (closing || stopping) return;
					if (cancelRequested()) {
						cancelDelegated();
						record({ status: "interrupted", text: outcome.text, error: "cancelled" }, interrupted);
						return;
					}
					await sleep(100);
					if (closing || stopping) return;
					outcome = conversation.lastOutcome ?? outcome;
				}
				record(outcome, interrupted);
			};
			pending = true;
			if (seen) {
				log("resuming from the last completed turn", { show: true });
				initial = complete(seen, false);
			} else {
				const outcome = conversation.nextIdle();
				// The task's attachments go again with a continuation, in case the agent's session could not be reopened.
				const attachments = child.attachments ?? [];
				// A usage wait an earlier worker recorded carries on here; a session that could not be reopened gets the task again.
				const waiting = started
					? conversation.restoreWait(
							resumed
								? undefined
								: { text: continuationPrompt(task, hasOutstandingChildren(runDir, childId)), attachments },
							replay,
						)
					: undefined;
				if (waiting) log(`waiting for the usage reset; resumes ${waiting.resumeAt}`, { show: false });
				else if (started)
					conversation.send(continuationPrompt(task, hasOutstandingChildren(runDir, childId)), "pirex", attachments);
				else {
					writeJsonAtomic(paths.started, { at: new Date().toISOString(), launch, sessionId: session.sessionId });
					conversation.send(task, "task", attachments);
				}
				initial = outcome.then(result => complete(result, Boolean(started)));
				cancelTimer = setInterval(() => {
					if (!cancelRequested()) return;
					clearInterval(cancelTimer);
					log("cancellation requested; stopping the agent", { show: true });
					cancelDelegated();
					void conversation.interrupt();
				}, 300);
				cancelTimer.unref();
			}
		}

		// After the task, so messages that arrived before it started come after it.
		supervisor.start();
		try {
			stopModels = serveChildModels(paths.dir, lock.owner, models, line => log(line, { show: false }));
		} catch (error) {
			log("Remote model selection unavailable: " + errorMessage(error), { show: false });
		}
		if (!interactive) {
			const completed = async () => {
				await initial;
				while (!supervisor.stopped && (supervisor.scan() || conversation.busy)) await sleep(100);
				return 0;
			};
			return await finish(await Promise.race([completed(), requested]));
		}
	} catch (error) {
		// Whatever went wrong, the agent, the approvals record and the lock are not left behind.
		await finish(1);
		throw error;
	} finally {
		if (!interactive) for (const signal of signals) process.off(signal, onSignal);
	}

	try {
		ui = await ChatUI.open({
			title: childTerminalTitle(childId, child.name),
			resume: { runDir, cwd: workspace, childId },
			models,
			header: {
				left: chatTitle(agentRef, session.model, workspace),
				right: () => [span(`${child.name || "child"} ${childId} · launch ${launch}`, "dim")],
			},
			details: () => [
				[
					span("Pirex child ", "text", { bold: true }),
					span(childId, "cyan", { bold: true }),
					span(`  launch ${launch}`, "faint"),
				],
				[
					span("agent     ", "dim"),
					span(conversation.session.agent, "text", { bold: true }),
					span(
						conversation.session.model && !conversation.session.agent.includes(":")
							? `  ${conversation.session.model}`
							: "",
						"dim",
					),
				],
				[span("parent    ", "dim"), span(`run ${child.runId}`)],
				[span("workspace ", "dim"), span(workspace)],
				...(checkout ? [[span("worktree  ", "dim"), span(checkout)]] : []),
				[span("task      ", "dim"), span((task.split("\n")[0] ?? "").slice(0, 200))],
			],
			conversation,
			replay,
			lineage: runLineage(runDir, childId),
			cwd: workspace,
			diff: hunkDiffLauncher({
				rexSessionId: () => run.rex.sessionId,
				rebindRexSession: failed =>
					rebindDeadRexSession(runDir, run, failed, { log: line => log(line, { show: false }) }),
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
				if (pending && !cancelRequested()) {
					writeJsonAtomic(paths.cancel, { requestedAt: new Date().toISOString(), by: "operator", pid: process.pid });
					appendEvent(events, { at: new Date().toISOString(), type: "cancel_requested", childId, by: "operator" });
				}
			},
			status: () => {
				const result = readRecord(Records.childResult, paths.result);
				return [
					`child ${childId} on ${conversation.session.agent}, launch ${launch}`,
					`session ${conversation.session.sessionId}`,
					...(checkout ? [`worktree ${checkout}`] : []),
					`delegated task: ${result ? `${result.status}, delivered via ${paths.result}` : conversation.usageWait ? `waiting for usage reset, resumes ${resumeLabel(conversation.usageWait.resumeAt)}; the parent is waiting` : "working; the parent is waiting"}`,
					...conversation.approvals.map(request => `waiting for your approval (y / n): ${approvalSummary(request)}`),
				];
			},
		});
		if (resultLine) ui.line(resultLine);
		if (stopping) {
			ui.close();
			return finish(0);
		}
		autoCloser.start();
		await ui.run();
	} catch (error) {
		log(`worker UI error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, { show: false });
		console.error(`pirex: ${errorMessage(error)}`);
		return finish(1);
	}
	if (stopping) {
		log("stopped by parent exit", { show: false });
		return finish(0);
	}
	if (autoCloser.triggered && !autoCloser.disarmed && ui.exitReason !== "exit") {
		log("auto-closed completed subagent after parent delivery", { show: false });
		return finish(0);
	}
	if (pending)
		log("the pane closed while the task was still running; a relaunched worker continues it", { show: false });
	else await initial.catch(() => {});
	log("operator left the conversation", { show: false });
	return finish(0, ui.exitReason === "exit");
}
