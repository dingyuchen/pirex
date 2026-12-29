import { Effect } from "effect";
// A child worker that hits a usage limit, driven without Rex (no terminal, so the worker runs the task and exits): it
// waits for the reset with no result recorded (so the parent sees it working), and a relaunched worker picks up a
// recorded wait instead of starting the task over. The delegated child's result carries the failure kind.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished, spyOn, test } from "bun:test";
import { registerAgent } from "@/agents/registry.ts";
import * as children from "@/children.ts";
import { CONTINUE_PROMPT, Conversation } from "@/conversation.ts";
import { endsBusy, readTranscript } from "@/transcript.ts";
import { type ModelChoice, SessionBase } from "@/agents/types.ts";
import {
	type ChildManifest,
	type ChildResult,
	Records,
	type RunManifest,
	type SessionRecord,
	type UsageWait,
} from "@/domain.ts";
import { appendJsonl, readEvents, readRecord, writeJsonAtomic } from "@/fsutil.ts";
import { childPaths, runPaths } from "@/layout.ts";
import { probeStoreLock } from "@/lock.ts";
import { paneModels } from "@/models.ts";
import { ChildSupervisor, driveParent, openParent } from "@/parent.ts";
import { runWorker } from "@/worker.ts";
import { recoveryClock } from "./fixtures/recovery-clock.ts";
import { readPromptLog } from "./fixtures/prompt-log.ts";
import { removeDir } from "./fixtures/platform.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-recovery-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	process.env["PIREX_TEST_HOOKS"] = JSON.stringify({ usageJitterMs: 0 });
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
afterAll(async () => {
	delete process.env["PIREX_AGENTS_FILE"];
	delete process.env["PIREX_TEST_HOOKS"];
	await removeDir(tmp);
});

function fakeRun({ autoResume }: { autoResume?: boolean } = {}): { runDir: string; workspace: string } {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "parent task",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: "none", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
		...(autoResume === false ? { autoResume } : {}),
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	return { runDir, workspace };
}

/** A run with one child on the fake ACP agent. */
function childRun(
	task: string,
	opts?: { autoResume?: boolean },
): { runDir: string; childId: string; workspace: string } {
	const { runDir, workspace } = fakeRun(opts);
	const childId = "c-0123456789";
	const child: ChildManifest = {
		childId,
		runId: "r1",
		workspace,
		agent: "fake",
		task,
		createdAt: new Date().toISOString(),
		launches: [{ n: 1, at: new Date().toISOString(), sessionId: "none", label: "child", placement: "placed" }],
	};
	writeJsonAtomic(childPaths(runDir, childId).manifest, child);
	return { runDir, childId, workspace };
}

// Observe writes in the same process without advancing any of its recovery timers.
async function written(file: string, ready: () => boolean) {
	const { promise, resolve } = Promise.withResolvers<void>();
	const check = () => {
		if (ready()) resolve();
	};
	fs.watchFile(file, { interval: 2 }, check);
	try {
		if (!ready()) await promise;
	} finally {
		fs.unwatchFile(file, check);
	}
}

const nextLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/** Let the real parent and agent exchange messages, then tick the parent's two quiet polls. */
async function recoverParent(runDir: string, reset?: number) {
	using clock = recoveryClock();
	const paths = runPaths(runDir);
	const parent = Effect.runPromise(driveParent(runDir, { continueRun: reset !== undefined, log: () => {} }));
	await written(paths.events, () => readEvents(paths.events).some(e => e.type === "parent_opened"));
	if (reset !== undefined) clock.advance(reset - Date.now() + 1);
	await written(paths.transcript, () => readTranscript(paths.transcript).at(-1)?.kind === "idle");
	for (let i = 0; i < 2; i++) {
		clock.advance(250);
		await nextLoop();
	}
	return await parent;
}

test("worker: recover the delegated outcome before later interactive turns", async () => {
	const { runDir, childId } = childRun("build it");
	const paths = childPaths(runDir, childId);
	const at = new Date().toISOString();
	writeJsonAtomic(paths.started, { at, launch: 1, sessionId: "s-earlier" });
	const failure = { kind: "auth", message: "sign in" };
	for (const entry of [
		{ kind: "task", text: "build it" },
		{ kind: "busy" },
		{ kind: "message", text: "partial answer" },
		{ kind: "pirex", name: "recovery", text: "retry" },
		{ kind: "idle", status: "failed", text: "access denied", failure },
		{ kind: "user", text: "follow-up" },
		{ kind: "busy" },
		{ kind: "message", text: "later answer" },
		{ kind: "idle", status: "completed" },
	])
		appendJsonl(paths.transcript, { at, ...entry });

	assert.equal(await Effect.runPromise(runWorker({ runDir, childId, interactive: false })), 0);
	const result = readRecord(Records.childResult, paths.result);
	assert.equal(result?.status, "failed");
	assert.equal(result?.answer, "partial answer");
	assert.equal(result?.reason, "access denied");
	assert.deepEqual(result?.failure, failure);
});

test("parent: recover the latest outcome without carrying over an earlier failure", async () => {
	const { runDir } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	for (const entry of [
		{ kind: "task", text: "parent task" },
		{ kind: "busy" },
		{ kind: "idle", status: "failed", text: "error", failure: { kind: "auth", message: "sign in" } },
		{ kind: "user", text: "try again" },
		{ kind: "busy" },
		{ kind: "message", text: "final answer" },
		{ kind: "idle" },
	])
		appendJsonl(paths.transcript, { at, ...entry });

	const result = await recoverParent(runDir);
	assert.equal(result.status, "done");
	assert.equal(result.answer, "final answer");
	assert.equal(result.reason, null);
	assert.equal(result.failure, undefined);
});

test("worker: a usage limit leaves the child working until the reset, then it finishes on the same session", async () => {
	const { runDir, childId, workspace } = childRun("build it [fail:usage_limit:2]");
	const paths = childPaths(runDir, childId);
	using clock = recoveryClock();
	const worker = Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false }));
	await written(paths.usageWait, () => fs.existsSync(paths.usageWait));
	const [state] = children.listChildren(runDir);
	assert.ok(state?.usageWait, "the wait is visible to the parent");
	assert.equal(state.result, undefined, "no result while it waits");
	assert.match(children.describeChild(state), /working, paused by a usage limit: resumes by itself at \d{4}-/);

	clock.advance(Date.parse(state.usageWait.resumeAt) - Date.now() + 1);
	assert.equal(await worker, 0);
	const result = readRecord(Records.childResult, paths.result);
	assert.equal(result?.status, "done");
	assert.equal(fs.existsSync(paths.usageWait), false);
	const sessions = readPromptLog(workspace).map(prompt => prompt.sessionId);
	assert.equal(sessions.length, 2);
	assert.equal(new Set(sessions).size, 1, "resumed on the same session");
	const types = readEvents(runPaths(runDir).events).map(event => event.type);
	assert.deepEqual(
		types.filter(type => type.startsWith("usage_wait")),
		["usage_wait_started", "usage_wait_ended"],
	);
});

test("worker: a relaunched worker picks up the recorded wait instead of sending the task again", async () => {
	const { runDir, childId, workspace } = childRun("build it");
	const paths = childPaths(runDir, childId);
	// What a worker cut off mid-wait leaves: the task sent, the transcript inside its busy period, the wait recorded.
	const at = new Date().toISOString();
	writeJsonAtomic(paths.started, { at, launch: 1, sessionId: "s-earlier" });
	writeJsonAtomic(paths.session, { agent: "fake", sessionId: "s-earlier", model: null, startedAt: at, updatedAt: at });
	fs.writeFileSync(
		paths.transcript,
		[
			{ at, kind: "task", text: "build it" },
			{ at, kind: "busy" },
		]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	using clock = recoveryClock();
	const soon = new Date(Date.now() + 1500).toISOString();
	const wait: UsageWait = {
		since: at,
		resetsAt: soon,
		resumeAt: soon,
		agent: "fake",
		sessionId: "s-earlier",
		failure: { kind: "usage_limit", message: "Usage limit reached", resetsAt: soon },
	};
	writeJsonAtomic(paths.usageWait, wait);

	const worker = Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false }));
	await written(paths.transcript, () =>
		readTranscript(paths.transcript).some(e => e.kind === "notice" && e.text?.includes("waiting for usage reset")),
	);
	clock.advance(Date.parse(soon) - Date.now() + 1);
	assert.equal(await worker, 0);
	assert.equal(readRecord(Records.childResult, paths.result)?.status, "done");
	const prompts = readPromptLog(workspace);
	assert.equal(prompts.length, 1, "only the resume was sent");
	assert.equal(prompts[0]?.sessionId, "s-earlier", "on the reopened session");
	assert.equal(prompts[0]?.blocks[0]?.text ?? "", CONTINUE_PROMPT);
	assert.equal(readTranscript(paths.transcript).filter(entry => entry.kind === "task").length, 1);
	assert.equal(readTranscript(paths.transcript).filter(entry => entry.kind === "pirex").length, 0);
});

test("worker: with --no-auto-resume a usage limit fails the child, and its result says so", async () => {
	const { runDir, childId } = childRun("build it [fail:usage_limit:60]", { autoResume: false });
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false })), 0);
	const result = readRecord(Records.childResult, childPaths(runDir, childId).result);
	assert.equal(result?.status, "failed");
	assert.equal(result?.failure?.kind, "usage_limit");
	assert.ok(result?.failure?.resetsAt);
	const [state] = children.listChildren(runDir);
	assert.ok(state);
	assert.match(children.describeChild(state), /failed \[usage_limit\]/);
	const event = readEvents(runPaths(runDir).events).find(entry => entry.type === "child_result");
	assert.equal(event?.["failure"], "usage_limit");
});

test("parent: resume preserves a recorded usage wait even with --continue and an older failed result", async () => {
	const { runDir, workspace } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	const reset = Date.now() + 1500;
	const soon = new Date(reset).toISOString();
	writeJsonAtomic(paths.session, { agent: "fake", sessionId: "s-earlier", model: null, startedAt: at, updatedAt: at });
	writeJsonAtomic(paths.result, {
		runId: "r1",
		finishedAt: at,
		status: "failed",
		answer: "",
		reason: "earlier failure",
	});
	fs.writeFileSync(
		paths.transcript,
		[
			{ at, kind: "task", text: "parent task" },
			{ at, kind: "busy" },
			{ at, kind: "idle", status: "failed" },
			{ at, kind: "user", text: "try again" },
			{ at, kind: "busy" },
		]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	const wait: UsageWait = {
		since: at,
		resetsAt: soon,
		resumeAt: soon,
		agent: "fake",
		sessionId: "s-earlier",
		failure: { kind: "usage_limit", message: "Usage limit reached", resetsAt: soon },
	};
	writeJsonAtomic(paths.usageWait, wait);

	const result = await recoverParent(runDir, reset);
	assert.equal(result.status, "done");
	const [prompt, ...extra] = readPromptLog(workspace);
	assert.equal(extra.length, 0);
	assert.equal(prompt?.sessionId, "s-earlier");
	assert.equal(prompt?.blocks[0]?.text ?? "", CONTINUE_PROMPT);
	assert.equal(readTranscript(paths.transcript).filter(entry => entry.kind === "pirex").length, 0);
	const ended = readEvents(paths.events).find(event => event.type === "usage_wait_ended");
	assert.equal(ended?.["reason"], "reset");
	assert.ok(Date.parse(ended?.at ?? "") >= reset);
});

test("parent: reopening after /new preserves the boundary and only restarts post-reset work", async () => {
	const { runDir, workspace } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	for (const entry of [
		{ kind: "task", text: "parent task" },
		{ kind: "busy" },
		{ kind: "idle" },
		{ kind: "user", text: "CURRENT" },
		{ kind: "busy" },
	])
		appendJsonl(paths.transcript, { at, ...entry });
	writeJsonAtomic(paths.session, {
		agent: "fake",
		sessionId: "fresh",
		model: "fake-smart",
		startedAt: at,
		updatedAt: at,
		contextStart: 3,
	});
	await recoverParent(runDir);
	const session = readRecord(Records.session, paths.session);
	assert.equal(session?.contextStart, 3);
	assert.equal(session?.model, "fake-smart");
	const prompts = readPromptLog(workspace);
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0]?.sessionId, "fresh");
	const text = prompts[0]!.blocks.map(block => block.text).join("");
	assert.match(text, /CURRENT/);
	assert.doesNotMatch(text, /parent task/);
});

test("worker: an error after the worker takes its lock releases the lock and closes the agent", async () => {
	// Before the agent starts: an unreadable session record.
	{
		const { runDir, childId } = childRun("build it");
		const paths = childPaths(runDir, childId);
		fs.writeFileSync(paths.session, "{ not json");
		await assert.rejects(Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false })));
		assert.equal(probeStoreLock(paths.lock).held, false, "the lock is released");
	}
	// After it starts: the task's attachment cannot be read when it is sent.
	{
		const { runDir, childId } = childRun("build it");
		const paths = childPaths(runDir, childId);
		const child = readRecord(Records.child, paths.manifest)!;
		const missing = path.join(runDir, "gone.png");
		writeJsonAtomic(paths.manifest, {
			...child,
			attachments: [
				{ kind: "image", name: "gone.png", path: missing, mime: "image/png", bytes: 1, sha256: "0", source: missing },
			],
		});
		await assert.rejects(Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false })));
		assert.equal(probeStoreLock(paths.lock).held, false, "the lock is released");
		assert.equal(fs.existsSync(paths.approval), false, "no approvals record is left");
		assert.equal(readRecord(Records.childResult, paths.result), undefined);
	}
});

/** A session that answers each prompt with the next scripted outcome, or throws when its send is scripted to. */
class ScriptedSession extends SessionBase {
	readonly agent = "scripted";
	readonly sessionId = "s-scripted";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	constructor(private readonly script: ("ok" | "transient" | "throw")[]) {
		super();
	}
	send(text: string): void {
		const step = this.script.shift() ?? "ok";
		if (step === "throw") throw new Error("the session is closed");
		this.sent.push(text);
		this.begin();
		setTimeout(() => {
			if (step === "ok") {
				this.message("all done");
				this.finish("completed");
			} else this.finish("failed", "overloaded", { kind: "transient", message: "overloaded" });
		}, 0);
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

const settled = <T>(promise: Promise<T>, ms = 3_000): Promise<T> =>
	Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("never settled")), ms))]);

test("conversation: a recorded wait whose resume time does not parse carries on at once", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "bad-wait-"));
	const session = new ScriptedSession(["ok"]);
	const waitFile = path.join(dir, "usage-wait.json");
	const at = new Date().toISOString();
	const wait: UsageWait = {
		since: at,
		resetsAt: at,
		resumeAt: "not-a-date",
		agent: "scripted",
		sessionId: session.sessionId,
		failure: { kind: "usage_limit", message: "Usage limit reached" },
	};
	writeJsonAtomic(waitFile, wait);
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { waitFile });
	let states = 0;
	conversation.on(event => void (event.type === "state" && states++));
	try {
		const done = Effect.runPromise(conversation.nextIdle());
		assert.ok(conversation.restoreWait());
		assert.equal((await settled(done)).status, "completed");
		assert.equal(session.sent.length, 1);
		assert.ok(states < 10, `no busy loop of timers: ${states} state events`);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("conversation: a retry or resume that cannot be sent ends the busy period with the failure", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "carry-on-"));
	const retrying = new ScriptedSession(["transient", "throw"]);
	const first = new Conversation(retrying, path.join(dir, "a", "transcript.jsonl"), { backoffMs: 1 });
	try {
		const done = Effect.runPromise(first.nextIdle());
		first.send("work");
		const outcome = await settled(done);
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "transient");
		assert.match(outcome.error ?? "", /could not carry on: the session is closed/);
		assert.equal(first.busy, false);
	} finally {
		await Effect.runPromise(first.close());
	}

	const resuming = new ScriptedSession(["throw"]);
	const waitFile = path.join(dir, "b", "usage-wait.json");
	const at = new Date().toISOString();
	writeJsonAtomic(waitFile, {
		since: at,
		resetsAt: at,
		resumeAt: at,
		agent: "scripted",
		sessionId: resuming.sessionId,
		failure: { kind: "usage_limit", message: "Usage limit reached" },
	} satisfies UsageWait);
	const second = new Conversation(resuming, path.join(dir, "b", "transcript.jsonl"), { waitFile });
	try {
		const done = Effect.runPromise(second.nextIdle());
		second.restoreWait();
		const outcome = await settled(done);
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "usage_limit");
		assert.equal(second.busy, false);
	} finally {
		await Effect.runPromise(second.close());
	}
});

test("conversation: a message that cannot be sent during a usage wait or retry delay ends the busy period", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "send-fails-"));
	// A retry delay: the message replaces the retry, and fails.
	const retrying = new ScriptedSession(["transient", "throw"]);
	const first = new Conversation(retrying, path.join(dir, "a", "transcript.jsonl"), { backoffMs: 60_000 });
	try {
		const done = Effect.runPromise(first.nextIdle());
		first.send("work");
		await settled(
			new Promise<void>(resolve => {
				const check = () => (first.retrying ? resolve() : setTimeout(check, 5));
				check();
			}),
		);
		assert.throws(() => first.send("go"), /the session is closed/);
		const outcome = await settled(done);
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "transient");
		assert.equal(first.busy, false);
		assert.equal(endsBusy(first.recorded), false, "the busy period is closed in the transcript");
	} finally {
		await Effect.runPromise(first.close());
	}

	// A usage wait: the message ends the wait, and fails.
	const waiting = new ScriptedSession(["throw"]);
	const waitFile = path.join(dir, "b", "usage-wait.json");
	const later = new Date(Date.now() + 3_600_000).toISOString();
	writeJsonAtomic(waitFile, {
		since: later,
		resetsAt: later,
		resumeAt: later,
		agent: "scripted",
		sessionId: waiting.sessionId,
		failure: { kind: "usage_limit", message: "Usage limit reached" },
	} satisfies UsageWait);
	const second = new Conversation(waiting, path.join(dir, "b", "transcript.jsonl"), { waitFile });
	try {
		const done = Effect.runPromise(second.nextIdle());
		assert.ok(second.restoreWait());
		assert.throws(() => second.send("go"), /the session is closed/);
		const outcome = await settled(done);
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "usage_limit");
		assert.equal(second.busy, false);
	} finally {
		await Effect.runPromise(second.close());
	}
});

/** A session on the "fake" provider whose model change finishes when the test says so. */
class SwitchingSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "s-switching";
	readonly model = "a";
	readonly steering = "native" as const;
	finishSwitch: (() => void) | undefined;
	send(): void {}
	listModels(): Effect.Effect<ModelChoice[]> {
		return Effect.succeed([
			{ id: "a", label: "A", current: true },
			{ id: "b", label: "B" },
		]);
	}
	setModel() {
		return Effect.callback<void>(resume => {
			this.finishSwitch = () => resume(Effect.void);
		});
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

test("models: the pane is busy while its model changes, and a change that ends after the pane closed writes nothing", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "switch-close-"));
	const session = new SwitchingSession();
	const sessionFile = path.join(dir, "session.json");
	const at = new Date().toISOString();
	const record: SessionRecord = {
		agent: "fake",
		sessionId: session.sessionId,
		model: "a",
		startedAt: at,
		updatedAt: at,
	};
	writeJsonAtomic(sessionFile, record);
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	const models = paneModels({
		conversation,
		sessionFile,
		record: { ...record },
		options: { cwd: dir, access: "full" },
	});
	const catalog = await Effect.runPromise(models.open("fake"));
	const selected = Effect.runPromise(catalog.select(catalog.models.find(m => m.id === "b")!));
	await settled(
		new Promise<void>(resolve => {
			const check = () => (session.finishSwitch ? resolve() : setTimeout(check, 5));
			check();
		}),
	);
	assert.equal(conversation.busy, true, "/resume and /new refuse while the model changes");
	const before = fs.readFileSync(sessionFile, "utf8");
	await Effect.runPromise(conversation.close());
	session.finishSwitch?.();
	await selected.catch(() => {});
	assert.equal(fs.readFileSync(sessionFile, "utf8"), before, "session.json is left as the pane left it");
});

test("parent: a thread opened but not started (an abandoned /resume) is left as it was", async () => {
	const { runDir, childId, workspace } = childRun("build it");
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	const result: ChildResult = {
		childId,
		agent: "fake",
		model: null,
		finishedAt: at,
		launch: 1,
		status: "done",
		answer: "built",
		reason: null,
		interrupted: false,
	};
	writeJsonAtomic(childPaths(runDir, childId).result, result);
	fs.writeFileSync(
		paths.transcript,
		[
			{ at, kind: "task", text: "parent task" },
			{ at, kind: "busy" },
		]
			.map(entry => JSON.stringify(entry))
			.join("\n") + "\n",
	);
	writeJsonAtomic(paths.session, { agent: "fake", sessionId: "s-earlier", model: null, startedAt: at, updatedAt: at });
	const wait: UsageWait = {
		since: at,
		resetsAt: at,
		resumeAt: at,
		agent: "fake",
		sessionId: "s-earlier",
		failure: { kind: "usage_limit", message: "Usage limit reached" },
	};
	writeJsonAtomic(paths.usageWait, wait);
	const prompts = () =>
		fs.existsSync(path.join(workspace, "pirex-fixture", "prompts.jsonl")) ? readPromptLog(workspace).length : 0;
	const delivered = childPaths(runDir, childId).delivered;
	// Last active a day ago: /resume lists threads by when their session or transcript last changed.
	const dayAgo = new Date(Date.now() - 86_400_000);
	for (const file of [paths.session, paths.manifest]) fs.utimesSync(file, dayAgo, dayAgo);
	const snapshot = () =>
		[paths.session, paths.manifest, paths.events].map(file =>
			fs.existsSync(file) ? { file, text: fs.readFileSync(file, "utf8"), mtime: fs.statSync(file).mtimeMs } : { file },
		);
	const before = snapshot();

	{
		using clock = recoveryClock();
		const abandoned = await Effect.runPromise(openParent(runDir, { log: () => {}, supervisorOptions: { pollMs: 10 } }));
		clock.advance(300);
		await nextLoop();
		await Effect.runPromise(abandoned.close());
	}
	assert.deepEqual(snapshot(), before, "session.json, run.json and events.jsonl are untouched");
	assert.equal(fs.existsSync(delivered), false, "the child's result was not delivered");
	assert.ok(fs.existsSync(paths.usageWait), "the usage wait is still recorded");
	assert.equal(prompts(), 0, "nothing was sent");
	assert.equal(probeStoreLock(paths.lock).held, false);

	// Started, the same thread takes up its work.
	const shown = await Effect.runPromise(openParent(runDir, { log: () => {}, supervisorOptions: { pollMs: 10 } }));
	try {
		shown.start();
		assert.match(fs.readFileSync(paths.events, "utf8"), /"parent_opened"/, "started, the thread records its opening");
		assert.ok(fs.statSync(paths.session).mtimeMs > dayAgo.getTime());
		assert.equal(shown.waiting, true);
		await settled(
			new Promise<void>(resolve => {
				const check = () => (fs.existsSync(delivered) ? resolve() : setTimeout(check, 10));
				check();
			}),
		);
		assert.equal(fs.existsSync(paths.usageWait), false);
	} finally {
		await Effect.runPromise(shown.close());
	}
});

test("parent: an error after the parent's agent starts releases the lock", async () => {
	const { runDir } = fakeRun();
	const paths = runPaths(runDir);
	fs.mkdirSync(paths.events, { recursive: true });
	// Opening writes nothing; taking up the work (start) fails, and the run is left unlocked.
	await assert.rejects(Effect.runPromise(driveParent(runDir, { log: () => {} })));
	assert.equal(probeStoreLock(paths.lock).held, false, "the lock is released");
});

/** A session whose sends are recorded, and fail while `fail` is set. */
class HeldSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "s-held";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	fail = false;
	attempts = 0;
	send(text: string): void {
		this.attempts++;
		if (this.fail) throw new Error("the agent went away");
		this.sent.push(text);
		this.begin();
	}
	/** The work stops on a usage limit that resets in an hour. */
	limit(): void {
		this.finish("failed", "usage limit", {
			kind: "usage_limit",
			message: "usage limit",
			resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
	}
	interrupt() {
		return Effect.sync(() => {
			if (this.busy) this.finish("interrupted");
		});
	}
	close() {
		return Effect.void;
	}
}

/** A model change in flight, finished by the test. */
function modelChange() {
	let finish!: () => void;
	const work = Effect.callback<void>(resume => {
		finish = () => resume(Effect.void);
	});
	return { work, finish: () => finish() };
}
test("parent: a child's result held back for a model change is recorded delivered only once the agent is sent it", async () => {
	for (const ending of ["sent", "closed", "failed"] as const) {
		const { runDir, childId } = childRun("build it");
		const at = new Date().toISOString();
		const result: ChildResult = {
			childId,
			agent: "fake",
			model: null,
			finishedAt: at,
			launch: 1,
			status: "done",
			answer: "built",
			reason: null,
			interrupted: false,
		};
		writeJsonAtomic(childPaths(runDir, childId).result, result);
		const delivered = childPaths(runDir, childId).delivered;
		const session = new HeldSession();
		const conversation = new Conversation(session, runPaths(runDir).transcript);
		const change = modelChange();
		Effect.runFork(conversation.hold(change.work));
		const run = readRecord(Records.run, runPaths(runDir).manifest)!;
		const supervisor = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 10 });
		using clock = recoveryClock();
		supervisor.start();
		await Effect.runPromise(supervisor.drain());
		clock.advance(150);
		await nextLoop();
		assert.equal(fs.existsSync(delivered), false, `${ending}: not delivered while held back`);
		assert.deepEqual(session.sent, []);
		if (ending === "sent") {
			change.finish();
			await nextLoop();
			assert.ok(fs.existsSync(delivered));
			assert.equal(session.sent.length, 1);
			assert.match(session.sent[0]!, /built/);
		} else if (ending === "closed") {
			// As a pane's close does: the supervisor stops, then the conversation closes before the change settles.
			supervisor.stop();
			await Effect.runPromise(conversation.close());
			change.finish();
			await nextLoop();
			assert.equal(fs.existsSync(delivered), false, "closed: the result waits for the thread to be opened again");
			assert.deepEqual(session.sent, []);
		} else {
			session.fail = true;
			change.finish();
			await nextLoop();
			assert.equal(session.attempts, 1, "the held send was attempted and failed");
			assert.equal(fs.existsSync(delivered), false, "failed: not recorded as delivered");
			session.fail = false;
			// The supervisor tries again, and this time the agent is sent the result.
			clock.advance(1000);
			await nextLoop();
			assert.ok(fs.existsSync(delivered));
			assert.equal(session.sent.length, 1);
		}
		supervisor.stop();
		await Effect.runPromise(conversation.close());
	}
});

test("conversation: /cancel drops the prompts held back for a model change", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "held-cancel-"));
	const session = new HeldSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	const change = modelChange();
	Effect.runFork(conversation.hold(change.work));
	conversation.send("typed while switching");
	const delivery = Effect.runPromise(conversation.deliver("a child's result"));
	assert.equal(conversation.busy, true);
	await Effect.runPromise(conversation.interrupt());
	await assert.rejects(delivery, /cancelled/, "the result is not lost: its supervisor delivers it again");
	assert.ok(
		conversation.recorded.some(
			entry => entry.kind === "notice" && /message waiting for the model change cancelled/.test(entry.text ?? ""),
		),
	);
	change.finish();
	await nextLoop();
	assert.deepEqual(session.sent, [], "nothing cancelled is sent once the change settles");
	assert.equal(conversation.busy, false);
	await Effect.runPromise(conversation.close());
});

test("conversation: /cancel of a message that ended a usage wait, held back for a model change, ends the busy period", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "held-wait-"));
	const session = new HeldSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { jitterMs: 0 });
	conversation.send("work");
	session.limit();
	assert.ok(conversation.usageWait, "waiting for the usage reset");
	const idle = Effect.runPromise(conversation.nextIdle());
	const change = modelChange();
	Effect.runFork(conversation.hold(change.work));
	conversation.send("go on");
	assert.equal(conversation.usageWait, undefined, "the message ended the wait");
	await Effect.runPromise(conversation.interrupt());
	const outcome = await settled(idle);
	assert.equal(outcome.status, "failed");
	assert.equal(outcome.failure?.kind, "usage_limit");
	change.finish();
	await nextLoop();
	assert.deepEqual(session.sent, ["work"]);
	assert.equal(conversation.busy, false);
	await Effect.runPromise(conversation.close());
});

for (const state of ["missing", "damaged", "unused"] as const) {
	test(`parent: recover the latest prompt and history with a ${state} session record`, async () => {
		const { runDir, workspace } = fakeRun();
		const paths = runPaths(runDir);
		const at = new Date().toISOString();
		for (const entry of [
			{ kind: "task", text: "parent task" },
			{ kind: "busy" },
			{ kind: "message", text: "remember this detail" },
			{ kind: "idle" },
			{ kind: "user", text: "NEW REQUEST" },
		])
			appendJsonl(paths.transcript, { at, ...entry });
		fs.appendFileSync(paths.transcript, '{"kind":"bu');
		if (state === "damaged") fs.writeFileSync(paths.session, "{incomplete");
		if (state === "unused")
			writeJsonAtomic(paths.session, {
				agent: "fake",
				sessionId: "unused",
				model: null,
				startedAt: at,
				updatedAt: at,
				unused: true,
			});
		writeJsonAtomic(paths.result, { runId: "r1", finishedAt: at, status: "done", answer: "old", reason: null });
		fs.writeFileSync(paths.usageWait, "{");
		const abandoned = await Effect.runPromise(openParent(runDir, { log: () => {} }));
		await Effect.runPromise(abandoned.close());
		assert.equal(fs.existsSync(paths.usageWait), true);
		assert.equal(
			fs.readdirSync(runDir).some(file => file.includes(".damaged-")),
			false,
		);
		await recoverParent(runDir);
		assert.equal(fs.existsSync(paths.usageWait), false);
		const prompts = readPromptLog(workspace);
		assert.equal(prompts.length, 1);
		const text = prompts[0]!.blocks.map(b => b.text).join("");
		assert.match(text, /remember this detail/);
		assert.match(text, /carry on with the user's request:\s+NEW REQUEST/);
		assert.equal(readTranscript(paths.transcript).filter(e => e.kind === "pirex").length, 1);
		if (state === "damaged")
			assert.equal(
				fs.readFileSync(
					path.join(
						runDir,
						fs.readdirSync(runDir).find(file => file.includes(".damaged-"))!,
					),
					"utf8",
				),
				"{incomplete",
			);
	});
}

test("parent: a completed follow-up supersedes an older result and usage wait", async () => {
	const { runDir } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	const old = new Date(Date.now() - 5000).toISOString();
	const future = new Date(Date.now() + 86400000).toISOString();
	writeJsonAtomic(paths.result, { runId: "r1", finishedAt: old, status: "done", answer: "old", reason: null });
	writeJsonAtomic(paths.usageWait, {
		since: old,
		resetsAt: future,
		resumeAt: future,
		agent: "fake",
		sessionId: "stale",
		failure: { kind: "usage_limit", message: "wait" },
	});
	for (const entry of [
		{ kind: "task", text: "parent task" },
		{ kind: "busy" },
		{ kind: "message", text: "old" },
		{ kind: "idle" },
		{ kind: "user", text: "follow-up" },
		{ kind: "busy" },
		{ kind: "message", text: "NEW ANSWER" },
		{ kind: "idle" },
	])
		appendJsonl(paths.transcript, { at, ...entry });
	const result = await recoverParent(runDir);
	assert.equal(result.answer, "NEW ANSWER");
	assert.equal(fs.existsSync(paths.usageWait), false);
});

test("worker: a damaged session does not strand a started task with a transcript", async () => {
	const { runDir, childId, workspace } = childRun("build it");
	const paths = childPaths(runDir, childId);
	const at = new Date().toISOString();
	writeJsonAtomic(paths.started, { at, launch: 1, sessionId: "lost" });
	fs.writeFileSync(paths.session, "not JSON");
	for (const entry of [{ kind: "task", text: "build it" }, { kind: "busy" }, { kind: "message", text: "partial work" }])
		appendJsonl(paths.transcript, { at, ...entry });
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false })), 0);
	assert.match(
		readPromptLog(workspace)[0]!
			.blocks.map(b => b.text)
			.join(""),
		/partial work/,
	);
	assert.equal(readRecord(Records.childResult, paths.result)?.interrupted, true);
});

/** A session whose turns the test ends by hand. `accept` confirms the prompt, as the runtimes do. */
class ManualSession extends SessionBase {
	readonly agent = "manual";
	readonly sessionId = "s-manual";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: { text: string; files: number }[] = [];
	closes = 0;
	closing: Effect.Effect<void> = Effect.void;
	changing: Effect.Effect<void, unknown> = Effect.void;
	send(text: string, attachments: readonly unknown[] = []): void {
		this.sent.push({ text, files: attachments.length });
		this.begin();
	}
	accept(): void {
		this.emit({ type: "prompt-accepted" });
	}
	end(kind?: "transient" | "usage_limit"): void {
		if (!kind) return this.finish("completed");
		const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
		this.finish("failed", kind, { kind, message: kind, ...(kind === "usage_limit" ? { resetsAt } : {}) });
	}
	listModels() {
		return Effect.succeed([{ id: "m", label: "M" }]);
	}
	setModel() {
		return this.changing;
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		this.closes++;
		return this.closing;
	}
}

test("conversation: a retry sends a prompt the agent never took again, and only then asks it to continue", async () => {
	const session = new ManualSession();
	const dir = fs.mkdtempSync(path.join(tmp, "unaccepted-"));
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { backoffMs: 60_000 });
	const file = path.join(dir, "notes.txt");
	fs.writeFileSync(file, "notes");
	try {
		conversation.send("ORIGINAL TASK", "task", [conversation.attach(file)]);
		session.end("transient");
		conversation.resumeNow();
		assert.deepEqual(session.sent[1], { text: "ORIGINAL TASK", files: 1 });
		session.accept();
		session.end("transient");
		conversation.resumeNow();
		assert.equal(session.sent[2]!.text, CONTINUE_PROMPT);
		assert.equal(
			conversation.recorded.some(entry => entry.kind === "pirex"),
			false,
			"hidden from transcript",
		);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("conversation: uses session.continueTurn when available, falling back when unaccepted or handing off", async () => {
	class ContinuableSession extends ManualSession {
		continued = 0;
		continueTurn(): void {
			this.continued++;
			this.begin();
		}
	}
	const session = new ContinuableSession();
	const dir = fs.mkdtempSync(path.join(tmp, "continue-turn-"));
	const waitFile = path.join(dir, "usage-wait.json");
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), {
		waitFile,
		backoffMs: 60_000,
		jitterMs: 0,
	});
	try {
		// Unaccepted prompt: resends the original prompt instead of continueTurn.
		conversation.send("ORIGINAL TASK", "task");
		session.end("usage_limit");
		conversation.resumeNow("reset");
		assert.equal(session.continued, 0);
		assert.equal(session.sent.at(-1)?.text, "ORIGINAL TASK");

		// Accepted prompt + usage limit: calls continueTurn directly without sending any prompt.
		session.accept();
		session.end("usage_limit");
		conversation.resumeNow("reset");
		assert.equal(session.continued, 1);
		assert.equal(session.sent.length, 2);

		// Accepted prompt + transient failure: calls continueTurn directly.
		session.end("transient");
		conversation.resumeNow();
		assert.equal(session.continued, 2);
		assert.equal(session.sent.length, 2);

		// With a pending handoff prelude: sends CONTINUE_PROMPT carrying the handoff instead of continueTurn.
		let handoffAccepted = false;
		conversation.prelude = () =>
			handoffAccepted
				? undefined
				: {
						context: "[Pirex handoff]\ncontext\n[End of handoff history]",
						entry: { agent: "manual" },
						accept: () => {
							handoffAccepted = true;
						},
					};
		session.end("usage_limit");
		conversation.resumeNow("resumed");
		assert.equal(session.continued, 2);
		assert.equal(session.sent.length, 3);
		assert.ok(session.sent.at(-1)?.text.endsWith(`User message:\n${CONTINUE_PROMPT}`));
		session.accept();
		assert.equal(handoffAccepted, true);
		session.end();

		assert.equal(
			conversation.recorded.some(entry => entry.kind === "pirex"),
			false,
			"no extra pirex recovery entries recorded",
		);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("conversation: a failed synthetic Continue does not become an unaccepted user prompt", async () => {
	const session = new ManualSession();
	const dir = fs.mkdtempSync(path.join(tmp, "continue-unaccepted-"));
	const waitFile = path.join(dir, "usage-wait.json");
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { waitFile, jitterMs: 0 });
	try {
		conversation.send("ORIGINAL TASK", "task");
		session.accept();
		session.end("usage_limit");
		// First resume sends CONTINUE_PROMPT and hits another usage limit before prompt-accepted.
		conversation.resumeNow("reset");
		assert.equal(session.sent.at(-1)?.text, CONTINUE_PROMPT);
		session.end("usage_limit");
		const saved = readRecord(Records.usageWait, waitFile);
		assert.equal(saved?.unaccepted, undefined, "synthetic Continue is not stored as unaccepted");
		// A user message sent during the second wait is sent verbatim, without CONTINUE_PROMPT prepended.
		conversation.send("do something else", "user");
		assert.equal(session.sent.at(-1)?.text, "do something else");
		session.accept();
		session.end();
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("conversation: a message during recovery takes a prompt the agent never took along", async () => {
	for (const failure of ["transient", "usage_limit"] as const) {
		const session = new ManualSession();
		const dir = fs.mkdtempSync(path.join(tmp, "owed-"));
		const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { backoffMs: 60_000 });
		try {
			conversation.send("ORIGINAL TASK", "task");
			session.end(failure);
			await Effect.runPromise(conversation.deliver("CHILD RESULT"));
			assert.equal(session.sent[1]?.text, "ORIGINAL TASK\n\nCHILD RESULT");
			// Refused again: the wait holds both.
			session.end("usage_limit");
			conversation.resumeNow("reset");
			assert.equal(session.sent[2]?.text, "ORIGINAL TASK\n\nCHILD RESULT");
			session.accept();
			session.end("usage_limit");
			conversation.send("next");
			assert.equal(session.sent[3]?.text, "next");
			const texts = conversation.recorded.filter(entry => entry.kind === "task" || entry.kind === "user");
			assert.deepEqual(
				texts.map(entry => entry.text),
				["ORIGINAL TASK", "next"],
			);
		} finally {
			await Effect.runPromise(conversation.close());
		}
	}
});

test("conversation: closing waits for the sessions it replaced", async () => {
	const old = new ManualSession();
	const release = Promise.withResolvers<void>();
	old.closing = Effect.promise(() => release.promise);
	const dir = fs.mkdtempSync(path.join(tmp, "retire-"));
	const conversation = new Conversation(old, path.join(dir, "transcript.jsonl"));
	const next = new ManualSession();
	conversation.replaceSession(next);
	let closed = false;
	const closing = Effect.runPromise(conversation.close()).then(() => (closed = true));
	await Bun.sleep(20);
	assert.deepEqual([old.closes, next.closes, closed], [1, 1, false]);
	release.resolve();
	await closing;
});

test("a cancelled child whose interrupt fails is interrupted again, and its delegates are cancelled once", async () => {
	const { runDir, childId } = childRun("long work [slow:60000]");
	const paths = childPaths(runDir, childId);
	const interrupt = spyOn(Conversation.prototype, "interrupt").mockImplementationOnce(() =>
		Effect.fail(new Error("the server went away")),
	);
	const cancelDelegates = spyOn(children, "cancelChildren");
	onTestFinished(() => {
		interrupt.mockRestore();
		cancelDelegates.mockRestore();
	});
	const worker = Effect.runPromise(runWorker({ runDir, childId, launch: 1, interactive: false }));
	await written(paths.started, () => fs.existsSync(paths.started));
	writeJsonAtomic(paths.cancel, { requestedAt: new Date().toISOString(), by: "parent", pid: process.pid });
	assert.equal(await worker, 0);
	assert.equal(readRecord(Records.childResult, paths.result)?.status, "cancelled");
	assert.equal(interrupt.mock.calls.length, 2);
	assert.equal(cancelDelegates.mock.calls.length, 1);
	assert.match(fs.readFileSync(paths.log, "utf8"), /could not stop the agent: the server went away/);
});
