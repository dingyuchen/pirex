import { Effect, fromPromise } from "@/effect.ts";
// Automatic closure of completed delegated subagents (autoclose.ts, worker.ts, pane.ts, tui.ts).
//
// Covers eligibility, pure safety predicates, real headless ChatUI composer draft/tray/picker guards, steering vs
// post-result user follow-ups, inbox pending/unanswered messages, remote model-switch requests, worker exit records,
// direct worker launches, `/lineage` & `attach` reopening without re-closing, and supervisor relaunch races.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { afterAll, beforeAll, onTestFinished, spyOn, test } from "bun:test";
import { registerAgent } from "@/agents/registry.ts";
import { SessionBase } from "@/agents/types.ts";
import {
	type AutoCloseCheckInput,
	evaluateAutoClose,
	isEligibleForAutoClose,
	SubagentAutoCloser,
} from "@/autoclose.ts";
import { hasPendingModelRequest, serveChildModels } from "@/child-model.ts";
import * as children from "@/children.ts";
import { Conversation } from "@/conversation.ts";
import { readTranscript } from "@/transcript.ts";
import { type ChildManifest, type ChildResult, Records, type RunManifest, type StoreOwner } from "@/domain.ts";
import { readRecord, requireRecord, sleep, writeJsonAtomic } from "@/fsutil.ts";
import { childPaths, inboxFiles, runPaths } from "@/layout.ts";
import { activateLineageNode, buildLineageNodes, OWNED_PANE_ENV, REX_SESSION_ENV } from "@/lineage.ts";
import { probeStoreLock } from "@/lock.ts";
import { PARENT, postMessage, readInbox } from "@/messages.ts";
import { PIREX_COMMAND, workerPaneArgv } from "@/pane.ts";
import { ChildSupervisor, interactiveParent } from "@/parent.ts";
import * as rex from "@/rex.ts";
import { superviseChild } from "@/supervise.ts";
import { ChatUI } from "@/tui/index.tsx";
import { EXIT_SUPERSEDED, runWorker } from "@/worker.ts";
import { WINDOWS } from "./fixtures/platform.ts";

const FAKE_ACP = path.join(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
let savedAgentsFile: string | undefined;

beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-autoclose-"));
	savedAgentsFile = process.env["PIREX_AGENTS_FILE"];
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});

afterAll(() => {
	if (savedAgentsFile === undefined) delete process.env["PIREX_AGENTS_FILE"];
	else process.env["PIREX_AGENTS_FILE"] = savedAgentsFile;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function makeRun(
	name: string,
	{ rexSessionId = "session:autoclose" }: { rexSessionId?: string } = {},
): { workspace: string; runDir: string; run: RunManifest } {
	const workspace = fs.mkdtempSync(path.join(tmp, `${name}-`));
	const runDir = path.join(workspace, ".pirex", "runs", `r-${name}`);
	const run: RunManifest = {
		runId: `r-${name}`,
		createdAt: new Date().toISOString(),
		workspace,
		task: "coordinate",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: rexSessionId, created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	return { workspace, runDir, run };
}

function addPlacedLaunch(runDir: string, child: ChildManifest, n = 1, blockId = `block:launch-${n}`): ChildManifest {
	const updated: ChildManifest = {
		...child,
		launches: [
			...child.launches,
			{
				n,
				at: new Date().toISOString(),
				sessionId: "session:autoclose",
				label: `pirex ${child.childId}${n > 1 ? ` #${n}` : ""}`,
				placement: "placed",
				blockId,
			},
		],
	};
	writeJsonAtomic(childPaths(runDir, child.childId).manifest, updated);
	return updated;
}

function assertExit(file: string, code = 0, pid = process.pid): void {
	const record = readRecord(Records.launchExit, file);
	assert.ok(record);
	assert.deepEqual(record, { code, pid, at: new Date(record.at).toISOString() });
}

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "s-fake";
	readonly model = "fake-fast";
	readonly steering = "native" as const;
	send(_text: string): void {
		this.begin();
	}
	answer(text = "ok"): void {
		this.message(text);
		this.finish("completed");
	}
	override interrupt(): Effect.Effect<void> {
		return Effect.sync(() => {
			if (this.busy) this.finish("interrupted");
		});
	}
	override close(): Effect.Effect<void> {
		return Effect.void;
	}
}

async function until(ready: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		assert.ok(Date.now() < deadline, `timed out waiting for: ${label}`);
		await Effect.runPromise(sleep(20));
	}
}

/** Open real headless OpenTUI renderers whenever `runWorker` calls `ChatUI.open`. */
function useHeadlessChatUI() {
	const realOpen = ChatUI.open.bind(ChatUI);
	// Exercise the worker's actual close checks without sleeping through three idle polls.
	const watch = spyOn(SubagentAutoCloser.prototype, "start");
	onTestFinished(() => watch.mockRestore());
	function checkStaysOpen() {
		const closer = watch.mock.contexts.at(-1);
		assert.ok(closer instanceof SubagentAutoCloser);
		for (let i = 0; i < 3; i++) closer.tick();
		assert.equal(closer.triggered, false);
	}
	const opened: { ui: ChatUI; mockInput: Awaited<ReturnType<typeof createTestRenderer>>["mockInput"] }[] = [];
	const spy = spyOn(ChatUI, "open").mockImplementation((options, provided) =>
		Effect.gen(function* () {
			if (provided) return yield* realOpen(options, provided);
			const testRenderer = yield* fromPromise(() => createTestRenderer({ width: 100, height: 28 }));
			const ui = yield* realOpen(options, testRenderer.renderer);
			opened.push({ ui, mockInput: testRenderer.mockInput });
			return ui;
		}),
	);
	onTestFinished(() => {
		for (const item of opened) item.ui.close();
		spy.mockRestore();
	});
	return { opened, spy, checkStaysOpen };
}

function withEnv(vars: Record<string, string | undefined>): void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	onTestFinished(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

test("eligibility and pure safety predicate guard every required condition", () => {
	assert.equal(isEligibleForAutoClose({ interactive: true, launchArg: 1, taskDoneAtStart: false }), true);
	assert.equal(isEligibleForAutoClose({ interactive: true, launchArg: 2, taskDoneAtStart: false }), true);
	assert.equal(isEligibleForAutoClose({ interactive: true, launchArg: undefined, taskDoneAtStart: false }), false);
	assert.equal(isEligibleForAutoClose({ interactive: true, launchArg: undefined, taskDoneAtStart: true }), false);
	assert.equal(isEligibleForAutoClose({ interactive: true, launchArg: 1, taskDoneAtStart: true }), false);
	assert.equal(isEligibleForAutoClose({ interactive: false, launchArg: 1, taskDoneAtStart: false }), false);

	const clean: AutoCloseCheckInput = {
		eligible: true,
		disarmed: false,
		taskPending: false,
		hasResult: true,
		deliveredStatus: "done",
		conversationBusy: false,
		pendingApprovals: 0,
		inboxPending: 0,
		inboxUnanswered: 0,
		modelRequestPending: false,
		uiInteraction: false,
	};
	assert.deepEqual(evaluateAutoClose(clean), { shouldClose: true });
	assert.deepEqual(evaluateAutoClose({ ...clean, deliveredStatus: "failed" }), { shouldClose: true });
	assert.deepEqual(evaluateAutoClose({ ...clean, deliveredStatus: "cancelled" }), { shouldClose: true });

	const cases: [Partial<AutoCloseCheckInput>, string][] = [
		[{ eligible: false }, "not_eligible"],
		[{ disarmed: true }, "disarmed"],
		[{ taskPending: true }, "task_pending"],
		[{ hasResult: false }, "no_result"],
		[{ deliveredStatus: undefined }, "not_delivered"],
		[{ deliveredStatus: "worker_missing" }, "worker_missing"],
		[{ conversationBusy: true }, "conversation_busy"],
		[{ pendingApprovals: 1 }, "approvals_pending"],
		[{ inboxPending: 1 }, "inbox_pending"],
		[{ inboxUnanswered: 1 }, "inbox_unanswered"],
		[{ modelRequestPending: true }, "model_request_pending"],
		[{ uiInteraction: true }, "ui_interaction"],
	];
	for (const [override, expected] of cases) {
		const decision = evaluateAutoClose({ ...clean, ...override });
		assert.equal(decision.shouldClose, false, `expected blocker ${expected}`);
		assert.deepEqual(decision.blockers, [expected]);
	}
});

test("SubagentAutoCloser defers on UI draft/interaction, respects grace period, and disarms on post-task follow-up or /new", async () => {
	const { runDir, run } = makeRun("closer-unit");
	const child = await Effect.runPromise(children.createChild(runDir, run, { task: "unit task" }));
	const cp = childPaths(runDir, child.childId);
	const session = new FakeSession();
	const conversation = new Conversation(session, cp.transcript);
	const owner: StoreOwner = {
		role: "worker",
		pid: process.pid,
		host: os.hostname(),
		acquiredAt: new Date().toISOString(),
		runId: run.runId,
		childId: child.childId,
		launch: 1,
		interactive: true,
	};

	let now = 10_000;
	let taskPending = true;
	let uiInteraction = false;
	let closed = 0;

	const closer = new SubagentAutoCloser({
		runDir,
		childId: child.childId,
		owner,
		conversation,
		eligible: true,
		isTaskPending: () => taskPending,
		hasUiInteraction: () => uiInteraction,
		onAutoClose: () => {
			closed++;
		},
		pollMs: 60_000,
		settleTicks: 2,
		interactionGraceMs: 1000,
		now: () => now,
	});
	onTestFinished(() => closer.stop());
	closer.start();

	// Steering during the delegated task does NOT disarm autoclose.
	conversation.send("task", "task");
	conversation.send("mid-task steer", "user");
	assert.equal(closer.disarmed, false);
	session.answer("steered done");
	taskPending = false;

	// Result written, but not yet delivered -> stays open.
	writeJsonAtomic(cp.result, {
		childId: child.childId,
		agent: "fake",
		model: "fake-fast",
		finishedAt: new Date().toISOString(),
		launch: 1,
		status: "done",
		answer: "steered done",
		reason: null,
		interrupted: false,
	} satisfies ChildResult);
	closer.tick();
	closer.tick();
	assert.equal(closed, 0);

	// Delivered, but user has an unsent draft -> stays open.
	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });
	const nested = await Effect.runPromise(
		children.createChild(runDir, run, { task: "still working", parentId: child.childId }),
	);
	closer.tick();
	closer.tick();
	assert.equal(closed, 0);
	assert.deepEqual(closer.evaluate(), { shouldClose: false, blockers: ["children_pending"] });
	writeJsonAtomic(childPaths(runDir, nested.childId).delivered, { at: new Date().toISOString(), status: "done" });
	uiInteraction = true;
	closer.tick();
	assert.equal(closed, 0);

	// Draft cleared: must wait interactionGraceMs before counting clean ticks.
	uiInteraction = false;
	now += 500;
	closer.tick();
	closer.tick();
	assert.equal(closed, 0);

	// Remote model switch request in flight blocks even after grace period.
	now += 600;
	const modelChannel = path.join(cp.dir, `model-${owner.pid}-${Date.parse(owner.acquiredAt)}`);
	const lookup = Promise.withResolvers<never>();
	let started = false;
	const stop = serveChildModels(
		cp.dir,
		owner,
		{
			providers: () => [],
			listModels: () => Effect.succeed([]),
			open: () => {
				started = true;
				return fromPromise(() => lookup.promise);
			},
		},
		() => {},
	);
	onTestFinished(stop);
	// Allow the native directory watcher to register before publishing the request.
	await Effect.runPromise(sleep(50));
	const reqFile = path.join(modelChannel, "00000000-0000-0000-0000-000000000001.request");
	writeJsonAtomic(reqFile, { provider: "fake", model: "fake-smart", deadline: Date.now() + 10000 });
	await until(() => started, "catalog lookup");
	assert.equal(hasPendingModelRequest(cp.dir, owner), true);
	closer.tick();
	closer.tick();
	assert.equal(closed, 0);
	lookup.reject(new Error("catalog offline"));
	await until(() => !hasPendingModelRequest(cp.dir, owner), "model request finished");
	assert.equal(hasPendingModelRequest(cp.dir, owner), false);

	// First clean tick does not close yet; second consecutive clean tick closes.
	closer.tick();
	assert.equal(closed, 0);
	closer.tick();
	assert.equal(closed, 1);
	assert.equal(closer.triggered, true);

	// Separate closer instance: a post-task user follow-up disarms autoclose permanently.
	let closed2 = 0;
	const closer2 = new SubagentAutoCloser({
		runDir,
		childId: child.childId,
		owner,
		conversation,
		eligible: true,
		isTaskPending: () => false,
		hasUiInteraction: () => false,
		onAutoClose: () => {
			closed2++;
		},
		pollMs: 60_000,
		settleTicks: 2,
	});
	onTestFinished(() => closer2.stop());
	closer2.start();
	conversation.send("follow-up question", "user");
	assert.equal(closer2.disarmed, true);
	session.answer("follow-up answer");
	closer2.tick();
	closer2.tick();
	assert.equal(closed2, 0);

	// Separate closer instance: `/new` session reset (`contextStart` changed) disarms autoclose permanently.
	let closed3 = 0;
	writeJsonAtomic(cp.session, {
		agent: "fake",
		sessionId: "s-fake",
		model: "fake-fast",
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	});
	const closer3 = new SubagentAutoCloser({
		runDir,
		childId: child.childId,
		owner,
		conversation,
		eligible: true,
		isTaskPending: () => false,
		hasUiInteraction: () => false,
		onAutoClose: () => {
			closed3++;
		},
		pollMs: 60_000,
		settleTicks: 2,
	});
	onTestFinished(() => closer3.stop());
	closer3.start();
	writeJsonAtomic(cp.session, {
		agent: "fake",
		sessionId: "s-fresh",
		model: "fake-fast",
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		contextStart: 5,
	});
	conversation.replaceSession(new FakeSession(), { reset: true });
	assert.equal(closer3.disarmed, true);
	closer3.tick();
	closer3.tick();
	assert.equal(closed3, 0);
});

test("original delegated worker auto-closes once delivered, preserves state, and reopened conversation stays open", async () => {
	const { runDir, run } = makeRun("e2e-autoclose");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "complete task quickly" })),
		1,
		"block:c1",
	);
	const cp = childPaths(runDir, child.childId);
	const { opened, checkStaysOpen } = useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:c1" });

	const workerPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));

	// Wait for delegated result to be recorded; before delivery the worker must stay open.
	await until(() => fs.existsSync(cp.result), "child result written");
	assert.equal(probeStoreLock(cp.lock).held, true, "worker stays open before parent delivery");
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "worker still open while undelivered");

	// Parent delivers the result -> worker auto-closes cleanly and records its exit.
	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });
	const exitCode = await workerPromise;
	assert.equal(exitCode, 0);
	assert.equal(probeStoreLock(cp.lock).held, false, "worker lock released cleanly");
	assertExit(cp.launchExit(1));
	assert.equal(readRecord(Records.childResult, cp.result)?.status, "done");
	assert.ok(readRecord(Records.session, cp.session)?.sessionId, "saved session preserved");
	assert.ok(readTranscript(cp.transcript).length > 0, "saved transcript preserved");

	// `/lineage` reports the auto-closed child as done + closed and reopens it via `pirex attach`.
	const nodes = buildLineageNodes(runDir, PARENT);
	const node = nodes.find(entry => entry.address === child.childId);
	assert.ok(node);
	assert.equal(node.status, "done");
	assert.equal(node.pane, "closed");

	const spawned: { argv: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
	const action = await Effect.runPromise(
		activateLineageNode(runDir, PARENT, node, {
			runInSession: (_sid, argv, opts) =>
				Effect.sync(() => {
					spawned.push({ argv, ...(opts?.env ? { env: opts.env } : {}) });
					return { windowId: "w-reopen", blockId: "block:reopened" };
				}),
		}),
	);
	assert.equal(action.action, "reopened");
	assert.ok(spawned[0]?.argv.includes("attach"));
	assert.ok(spawned[0]?.argv.includes(child.childId));

	// Reopening via `attach` (`launch: undefined`, even with OWNED_PANE_ENV=1) must NEVER auto-close!
	const originalExit = fs.readFileSync(cp.launchExit(1), "utf8");
	const reopenedPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, interactive: true }));
	await until(() => opened.length === 2, "reopened worker UI opened");
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "reopened conversation stays open");
	assert.equal(fs.readFileSync(cp.launchExit(1), "utf8"), originalExit);

	// Close the reopened worker manually to finish the test cleanly.
	opened[1]!.ui.close();
	assert.equal(await reopenedPromise, 0);
	assert.equal(fs.readFileSync(cp.launchExit(1), "utf8"), originalExit);
});

test("unsent composer draft, pending tray attachment, and open /lineage picker block autoclose; user follow-up disarms it", async () => {
	const { runDir, run } = makeRun("ui-guards");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "quick work" })),
		1,
		"block:u1",
	);
	const cp = childPaths(runDir, child.childId);
	const { opened, checkStaysOpen } = useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:u1" });

	const workerPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	await until(() => opened.length === 1 && fs.existsSync(cp.result), "worker UI and result ready");
	const { ui, mockInput } = opened[0]!;

	// Type an unsent draft into the composer before result delivery.
	await mockInput.typeText("wait check this");
	assert.equal(ui.hasPendingInteraction, true);

	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "unsent draft prevents autoclose");

	// Submitting the draft starts a post-result user follow-up and permanently disarms autoclose.
	mockInput.pressEnter();
	await until(
		() => readTranscript(cp.transcript).filter(entry => entry.kind === "idle").length >= 2,
		"follow-up turn completed",
	);
	assert.equal(ui.hasPendingInteraction, false);
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "completed user follow-up keeps pane open");

	// Leaving explicitly records a normal exit.
	assert.equal(fs.existsSync(cp.launchExit(1)), false);
	ui.close();
	assert.equal(await workerPromise, 0);
	assertExit(cp.launchExit(1));
});

test("pending and unanswered inbox messages block autoclose until the reply finishes", async () => {
	// 1. Deterministic check: undelivered and delivered-but-unanswered inbox messages both block autoclose.
	{
		const { runDir, run } = makeRun("inbox-deterministic");
		const child = await Effect.runPromise(children.createChild(runDir, run, { task: "task" }));
		const cp = childPaths(runDir, child.childId);
		const session = new FakeSession();
		const conversation = new Conversation(session, cp.transcript);
		const owner: StoreOwner = {
			role: "worker",
			pid: process.pid,
			host: os.hostname(),
			acquiredAt: new Date().toISOString(),
			runId: run.runId,
			childId: child.childId,
			launch: 1,
			interactive: true,
		};
		writeJsonAtomic(cp.result, {
			childId: child.childId,
			agent: "fake",
			model: "fake-fast",
			finishedAt: new Date().toISOString(),
			launch: 1,
			status: "done",
			answer: "done",
			reason: null,
			interrupted: false,
		} satisfies ChildResult);
		writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });

		const posted = postMessage(runDir, {
			from: PARENT,
			to: child.childId,
			kind: "message",
			text: "please clarify",
		}).message;
		const files = inboxFiles(cp.inbox, posted.id);

		let closed = 0;
		const closer = new SubagentAutoCloser({
			runDir,
			childId: child.childId,
			owner,
			conversation,
			eligible: true,
			isTaskPending: () => false,
			hasUiInteraction: () => false,
			onAutoClose: () => {
				closed++;
			},
			pollMs: 60_000,
			settleTicks: 2,
		});
		onTestFinished(() => closer.stop());
		closer.start();

		// Undelivered message blocks with inbox_pending + inbox_unanswered.
		const d1 = closer.evaluate();
		assert.equal(d1.shouldClose, false);
		assert.ok(d1.blockers.includes("inbox_pending"));
		assert.ok(d1.blockers.includes("inbox_unanswered"));
		closer.tick();
		closer.tick();
		assert.equal(closed, 0);

		// Delivered, but reply turn has not written `.answered` yet -> still blocks!
		writeJsonAtomic(files.delivered, { at: new Date().toISOString() });
		const d2 = closer.evaluate();
		assert.equal(d2.shouldClose, false);
		assert.deepEqual(d2.blockers, ["inbox_unanswered"]);
		closer.tick();
		closer.tick();
		assert.equal(closed, 0);

		// Once `.answered` is written, two clean ticks trigger autoclose.
		writeJsonAtomic(files.answered, { at: new Date().toISOString() });
		closer.tick();
		assert.equal(closed, 0);
		closer.tick();
		assert.equal(closed, 1);
	}

	// 2. End-to-end worker check: a message posted right as delivery arrives is answered before the worker auto-closes.
	const { runDir, run } = makeRun("inbox-guard");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "initial task" })),
		1,
		"block:i1",
	);
	const cp = childPaths(runDir, child.childId);
	useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:i1" });

	const workerPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	await until(() => fs.existsSync(cp.result), "initial task finished");

	const posted = postMessage(runDir, {
		from: PARENT,
		to: child.childId,
		kind: "message",
		text: "follow-up from parent",
	}).message;
	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });

	// Worker delivers the message, posts its reply to parent inbox, marks it answered, and then auto-closes cleanly.
	const code = await workerPromise;
	assert.equal(code, 0);
	assert.equal(
		fs.existsSync(inboxFiles(cp.inbox, posted.id).delivered),
		true,
		"inbox message delivered before closing",
	);
	assert.equal(fs.existsSync(inboxFiles(cp.inbox, posted.id).answered), true, "inbox message answered before closing");
	const parentReplies = readInbox(runPaths(runDir).inbox).filter(
		item => item.message.kind === "reply" && item.message.inReplyTo === posted.id,
	);
	assert.equal(parentReplies.length, 1, "reply reached parent inbox before autoclose");
	assertExit(cp.launchExit(1));
});

test("Rex launches pirex worker directly with literal arguments", () => {
	const runDir = "/tmp/a run with $spaces";
	const childId = "c-123";
	const argv = workerPaneArgv({ runDir, childId, n: 2 });
	assert.deepEqual(argv, [...PIREX_COMMAND, "worker", "--run-dir", runDir, "--child", childId, "--launch", "2"]);
	assert.doesNotMatch(path.basename(argv[0]!), /^(sh|bash)$/);
});

test("superseded workers record their refusal without touching the newer launch", async () => {
	const { runDir, run } = makeRun("superseded");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "superseded" })),
	);
	addPlacedLaunch(runDir, child, 2);
	const cp = childPaths(runDir, child.childId);
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1 })), EXIT_SUPERSEDED);
	assertExit(cp.launchExit(1), EXIT_SUPERSEDED);
	assert.equal(fs.existsSync(cp.launchExit(2)), false);
	assert.equal(fs.existsSync(cp.started), false);
});

test("worker records a startup error before propagating it", async () => {
	const { runDir, run } = makeRun("startup-error");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "invalid manifest" })),
	);
	const cp = childPaths(runDir, child.childId);
	fs.writeFileSync(cp.manifest, "invalid json");
	await assert.rejects(Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1 })), SyntaxError);
	assertExit(cp.launchExit(1), 1);
});

for (const stop of ["parent", "SIGTERM"] as const) {
	// Windows has no SIGTERM: `kill` ends the process at once, and the supervisor reports the missing exit record.
	test.skipIf(WINDOWS && stop === "SIGTERM")(`headless worker records its exit when stopped by ${stop}`, async () => {
		const { runDir, run } = makeRun("headless-stop");
		const { childId } = addPlacedLaunch(
			runDir,
			await Effect.runPromise(children.createChild(runDir, run, { task: "working [slow:30000]" })),
		);
		const cp = childPaths(runDir, childId);
		const proc = Bun.spawn(workerPaneArgv({ runDir, childId, n: 1 }), {
			env: { ...process.env, PIREX_AGENTS_FILE: path.join(tmp, "agents.json") },
			stdin: "ignore",
			stdout: "ignore",
		});
		onTestFinished(() => {
			if (proc.exitCode === null) proc.kill();
		});
		await until(() => fs.existsSync(cp.started) || proc.exitCode !== null, "headless worker started");
		assert.equal(proc.exitCode, null);
		assert.equal(fs.existsSync(cp.launchExit(1)), false);
		if (stop === "parent")
			writeJsonAtomic(cp.stop, { requestedAt: new Date().toISOString(), pid: proc.pid, closePane: true });
		else proc.kill(stop);
		const code = stop === "parent" ? 0 : 130;
		assert.equal(await proc.exited, code);
		assertExit(cp.launchExit(1), code, proc.pid);
		assert.equal(probeStoreLock(cp.lock).held, false);
	});
}

test("supervisor uses the Rex exit code when a killed worker left no exit record", async () => {
	const { runDir, run } = makeRun("killed");
	const { childId } = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "interrupted" })),
	);
	const proc = spyOn(rex, "launchProcess").mockReturnValue(
		Effect.succeed({ state: "exited", exitCode: 137, detail: {} }),
	);
	onTestFinished(() => proc.mockRestore());
	const result = await Effect.runPromise(superviseChild({ runDir, run: { ...run, maxWorkerLaunches: 1 }, childId }));
	assert.equal(result.status, "worker_missing");
	assert.match(result.reason, /worker exited \(code 137\) without a result/);
});

test("supervisor delivers result and never relaunches an auto-closed worker", async () => {
	const { runDir, run } = makeRun("no-relaunch-race");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "fast supervised task" })),
		1,
		"block:sup1",
	);
	const cp = childPaths(runDir, child.childId);
	useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:sup1" });

	const parentSession = new FakeSession();
	const parentConversation = new Conversation(parentSession, runPaths(runDir).transcript);
	const supervisor = new ChildSupervisor(runDir, run, parentConversation, () => {}, { pollMs: 30 });
	onTestFinished(async () => {
		supervisor.stop();
		await Effect.runPromise(supervisor.drain());
	});

	const workerPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	supervisor.start();

	// Supervisor delivers the result to parent -> writes delivered.json -> worker auto-closes cleanly.
	const code = await workerPromise;
	assert.equal(code, 0);
	assert.equal(fs.existsSync(cp.delivered), true);
	assertExit(cp.launchExit(1));

	// Let supervisor scan several more times: it must NEVER mark worker_missing or start launch 2!
	for (let i = 0; i < 3; i++) {
		supervisor.scan();
		await Effect.runPromise(supervisor.drain());
	}

	const manifest = requireRecord(Records.child, cp.manifest);
	assert.equal(manifest.launches.length, 1, "supervisor must not create a relaunch after autoclose");
	assert.equal(manifest.launches[0]?.ended, undefined, "completed launch must not be marked missing/ended");
	assert.equal(readRecord(Records.childResult, cp.result)?.status, "done");
	assert.equal(
		parentConversation.recorded.some(entry => entry.kind === "pirex" && entry.from === child.childId),
		true,
	);
});

test("pending tray attachment and open /lineage picker block autoclose; relaunched launch 2 auto-closes cleanly", async () => {
	// 1. Pending attachment in composer tray blocks autoclose.
	const { workspace, runDir, run } = makeRun("tray-and-relaunch");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "quick check" })),
		1,
		"block:t1",
	);
	const cp = childPaths(runDir, child.childId);
	const noteFile = path.join(workspace, "notes.txt");
	fs.writeFileSync(noteFile, "keep me open\n");
	const { opened, checkStaysOpen } = useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:t1" });

	const workerPromise = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	await until(() => opened.length === 1 && fs.existsSync(cp.result), "worker UI and result ready");
	const { ui, mockInput } = opened[0]!;
	assert.equal(ui.attachFile(noteFile), true);
	assert.equal(ui.hasPendingInteraction, true);

	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "pending tray attachment blocks autoclose");

	// Open `/lineage` picker and detach the file: open picker must ALSO keep blocking autoclose.
	ui.detach(0);
	await mockInput.typeText("/lineage");
	mockInput.pressEnter();
	await until(() => ui.hasPendingInteraction, "lineage picker open");
	checkStaysOpen();
	assert.equal(probeStoreLock(cp.lock).held, true, "open /lineage picker blocks autoclose");
	ui.close();
	assert.equal(await workerPromise, 0);

	// 2. Relaunched launch 2 after an earlier launch crashed mid-task still auto-closes.
	const child2 = await Effect.runPromise(children.createChild(runDir, run, { task: "recover on launch 2" }));
	const cp2 = childPaths(runDir, child2.childId);
	writeJsonAtomic(cp2.manifest, {
		...child2,
		launches: [
			{
				n: 1,
				at: new Date().toISOString(),
				sessionId: "session:autoclose",
				label: `pirex ${child2.childId}`,
				placement: "placed",
				blockId: "block:dead-1",
				ended: { at: new Date().toISOString(), reason: "worker exited (code 137) without a result" },
			},
			{
				n: 2,
				at: new Date().toISOString(),
				sessionId: "session:autoclose",
				label: `pirex ${child2.childId} #2`,
				placement: "placed",
				blockId: "block:live-2",
			},
		],
	});
	const relaunchWorker = Effect.runPromise(
		runWorker({ runDir, childId: child2.childId, launch: 2, interactive: true }),
	);
	await until(() => fs.existsSync(cp2.result), "launch 2 result written");
	writeJsonAtomic(cp2.delivered, { at: new Date().toISOString(), status: "done" });
	assert.equal(await relaunchWorker, 0);
	assertExit(cp2.launchExit(2));
	assert.equal(fs.existsSync(cp2.launchExit(1)), false, "launch 1 untouched");
});

test("cancelled_before_start records a clean exit", async () => {
	const { runDir, run } = makeRun("cancel-before-start");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "never starts" })),
		1,
		"block:cbs",
	);
	const cp = childPaths(runDir, child.childId);
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:cbs" });
	writeJsonAtomic(cp.cancel, { requestedAt: new Date().toISOString(), by: "parent", pid: process.pid });

	const code = await Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	assert.equal(code, 0);
	assert.equal(readRecord(Records.childResult, cp.result)?.reason, "cancelled_before_start");
	assertExit(cp.launchExit(1));
});

test("a pane whose result could not be written ends with a failure code, and its relaunch records the result", async () => {
	const { runDir, run } = makeRun("result-write-fails");
	const child = addPlacedLaunch(
		runDir,
		await Effect.runPromise(children.createChild(runDir, run, { task: "quick work" })),
		1,
		"block:w1",
	);
	const cp = childPaths(runDir, child.childId);
	useHeadlessChatUI();
	withEnv({ [OWNED_PANE_ENV]: "1", [REX_SESSION_ENV]: "session:autoclose", REX_BLOCK: "block:w1" });
	const write = spyOn(children, "recordChildResult").mockImplementationOnce(() => {
		throw new Error("no space left on device");
	});
	onTestFinished(() => write.mockRestore());

	const code = await Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 1, interactive: true }));
	assert.equal(code, 1);
	assertExit(cp.launchExit(1), 1);
	assert.equal(probeStoreLock(cp.lock).held, false);
	assert.equal(fs.existsSync(cp.result), false);
	assert.match(
		fs.readFileSync(cp.log, "utf8"),
		/could not record the delegated task's result: no space left on device/,
	);

	addPlacedLaunch(runDir, child, 2, "block:w2");
	const relaunched = Effect.runPromise(runWorker({ runDir, childId: child.childId, launch: 2, interactive: true }));
	await until(() => fs.existsSync(cp.result), "relaunched worker records the result");
	writeJsonAtomic(cp.delivered, { at: new Date().toISOString(), status: "done" });
	assert.equal(await relaunched, 0);
	assert.equal(readRecord(Records.childResult, cp.result)?.status, "done");
	assert.equal(
		readTranscript(cp.transcript).filter(entry => entry.kind === "idle").length,
		1,
		"the work is not redone",
	);
});

test("a parent pane says so when it can no longer tell whether the run is settled", async () => {
	const { runDir, run } = makeRun("watch-fails");
	writeJsonAtomic(runPaths(runDir).manifest, { ...run, task: null });
	const { opened } = useHeadlessChatUI();
	withEnv({ REX_BLOCK: undefined });
	const realScan = ChildSupervisor.prototype.scan;
	let scans = 0;
	const scan = spyOn(ChildSupervisor.prototype, "scan").mockImplementation(function (this: ChildSupervisor) {
		if (scans++ === 1) throw new Error("inbox unreadable");
		return realScan.call(this);
	});
	const note = spyOn(ChatUI.prototype, "note");
	onTestFinished(() => {
		scan.mockRestore();
		note.mockRestore();
	});
	const pane = Effect.runPromise(interactiveParent(runDir));
	await until(
		() => note.mock.calls.some(([line]) => /stopped watching for the run's result: inbox unreadable/.test(line)),
		"the failure in the pane",
	);
	opened[0]!.ui.close();
	assert.equal(await pane, 0);
});
