// A child worker that hits a usage limit, driven without Rex (no terminal, so the worker runs the task and exits): it
// waits for the reset with no result recorded (so the parent sees it working), and a relaunched worker picks up a
// recorded wait instead of starting the task over. The delegated child's result carries the failure kind.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { registerAgent } from "../src/agents/registry.js";
import { describeChild, listChildren } from "../src/children.js";
import { readTranscript } from "../src/conversation.js";
import type { ChildManifest, RunManifest, UsageWait } from "../src/domain.js";
import { appendJsonl, readEvents, writeJsonAtomic } from "../src/fsutil.js";
import { childPaths, runPaths } from "../src/layout.js";
import { readVersioned, VERSIONED } from "../src/migrate.js";
import { driveParent } from "../src/parent.js";
import { runWorker } from "../src/worker.js";
import { readPromptLog } from "./fixtures/prompt-log.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-recovery-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	process.env["PIREX_TEST_HOOKS"] = JSON.stringify({ usageJitterMs: 0 });
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
afterAll(() => {
	delete process.env["PIREX_AGENTS_FILE"];
	delete process.env["PIREX_TEST_HOOKS"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeRun({ autoResume }: { autoResume?: boolean } = {}): { runDir: string; workspace: string } {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		version: 2,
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
function childRun(task: string, opts?: { autoResume?: boolean }): { runDir: string; childId: string; workspace: string } {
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
	]) appendJsonl(paths.transcript, { at, ...entry });

	assert.equal(await runWorker({ runDir, childId, interactive: false }), 0);
	const result = readVersioned(VERSIONED.childResult, paths.result);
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
	]) appendJsonl(paths.transcript, { at, ...entry });

	const result = await driveParent(runDir, { log: () => {} });
	assert.equal(result.status, "done");
	assert.equal(result.answer, "final answer");
	assert.equal(result.reason, null);
	assert.equal(result.failure, undefined);
});

test("worker: a usage limit leaves the child working until the reset, then it finishes on the same session", async () => {
	const { runDir, childId, workspace } = childRun("build it [fail:usage_limit:2]");
	const paths = childPaths(runDir, childId);
	const worker = runWorker({ runDir, childId, launch: 1, interactive: false });
	const deadline = Date.now() + 10_000;
	while (!fs.existsSync(paths.usageWait) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	const [state] = listChildren(runDir);
	assert.ok(state?.usageWait, "the wait is visible to the parent");
	assert.equal(state.result, undefined, "no result while it waits");
	assert.match(describeChild(state), /working, paused by a usage limit: resumes by itself at \d{4}-/);

	assert.equal(await worker, 0);
	const result = readVersioned(VERSIONED.childResult, paths.result);
	assert.equal(result?.status, "done");
	assert.equal(fs.existsSync(paths.usageWait), false);
	const sessions = readPromptLog(workspace).map((prompt) => prompt.sessionId);
	assert.equal(sessions.length, 2);
	assert.equal(new Set(sessions).size, 1, "resumed on the same session");
	const types = readEvents(runPaths(runDir).events).map((event) => event.type);
	assert.deepEqual(types.filter((type) => type.startsWith("usage_wait")), ["usage_wait_started", "usage_wait_ended"]);
});

test("worker: a relaunched worker picks up the recorded wait instead of sending the task again", async () => {
	const { runDir, childId, workspace } = childRun("build it");
	const paths = childPaths(runDir, childId);
	// What a worker cut off mid-wait leaves: the task sent, the transcript inside its busy period, the wait recorded.
	const at = new Date().toISOString();
	writeJsonAtomic(paths.started, { at, launch: 1, sessionId: "s-earlier" });
	writeJsonAtomic(paths.session, { agent: "fake", sessionId: "s-earlier", model: null, startedAt: at, updatedAt: at });
	fs.writeFileSync(paths.transcript, [{ at, kind: "task", text: "build it" }, { at, kind: "busy" }].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	const soon = new Date(Date.now() + 1500).toISOString();
	const wait: UsageWait = { since: at, resetsAt: soon, resumeAt: soon, agent: "fake", sessionId: "s-earlier", failure: { kind: "usage_limit", message: "Usage limit reached", resetsAt: soon } };
	writeJsonAtomic(paths.usageWait, wait);

	assert.equal(await runWorker({ runDir, childId, launch: 1, interactive: false }), 0);
	assert.equal(readVersioned(VERSIONED.childResult, paths.result)?.status, "done");
	const prompts = readPromptLog(workspace);
	assert.equal(prompts.length, 1, "only the resume was sent");
	assert.equal(prompts[0]?.sessionId, "s-earlier", "on the reopened session");
	assert.match(prompts[0]?.blocks[0]?.text ?? "", /paused because the account hit its usage limit/);
	assert.equal(readTranscript(paths.transcript).filter((entry) => entry.kind === "task").length, 1);
});

test("worker: with --no-auto-resume a usage limit fails the child, and its result says so", async () => {
	const { runDir, childId } = childRun("build it [fail:usage_limit:60]", { autoResume: false });
	assert.equal(await runWorker({ runDir, childId, launch: 1, interactive: false }), 0);
	const result = readVersioned(VERSIONED.childResult, childPaths(runDir, childId).result);
	assert.equal(result?.status, "failed");
	assert.equal(result?.failure?.kind, "usage_limit");
	assert.ok(result?.failure?.resetsAt);
	const [state] = listChildren(runDir);
	assert.ok(state);
	assert.match(describeChild(state), /failed \[usage_limit\]/);
	const event = readEvents(runPaths(runDir).events).find((entry) => entry.type === "child_result");
	assert.equal(event?.["failure"], "usage_limit");
});

test("parent: resume preserves a recorded usage wait even with --continue and an older failed result", async () => {
	const { runDir, workspace } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	const reset = Date.now() + 1500;
	const soon = new Date(reset).toISOString();
	writeJsonAtomic(paths.session, { agent: "fake", sessionId: "s-earlier", model: null, startedAt: at, updatedAt: at });
	writeJsonAtomic(paths.result, { runId: "r1", finishedAt: at, status: "failed", answer: "", reason: "earlier failure" });
	fs.writeFileSync(paths.transcript, [
		{ at, kind: "task", text: "parent task" },
		{ at, kind: "busy" },
		{ at, kind: "idle", status: "failed" },
		{ at, kind: "user", text: "try again" },
		{ at, kind: "busy" },
	].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	const wait: UsageWait = { since: at, resetsAt: soon, resumeAt: soon, agent: "fake", sessionId: "s-earlier", failure: { kind: "usage_limit", message: "Usage limit reached", resetsAt: soon } };
	writeJsonAtomic(paths.usageWait, wait);

	const result = await driveParent(runDir, { continueRun: true, log: () => {} });
	assert.equal(result.status, "done");
	const [prompt, ...extra] = readPromptLog(workspace);
	assert.equal(extra.length, 0);
	assert.equal(prompt?.sessionId, "s-earlier");
	assert.match(prompt?.blocks[0]?.text ?? "", /paused because the account hit its usage limit/);
	const ended = readEvents(paths.events).find((event) => event.type === "usage_wait_ended");
	assert.equal(ended?.["reason"], "reset");
	assert.ok(Date.parse(ended?.at ?? "") >= reset);
});

test("parent: reopening after /new preserves the boundary and only restarts post-reset work", async () => {
	const { runDir, workspace } = fakeRun();
	const paths = runPaths(runDir);
	const at = new Date().toISOString();
	for (const entry of [
		{ kind: "task", text: "parent task" }, { kind: "busy" }, { kind: "idle" },
		{ kind: "user", text: "CURRENT" }, { kind: "busy" },
	]) appendJsonl(paths.transcript, { at, ...entry });
	writeJsonAtomic(paths.session, {
		agent: "fake", sessionId: "fresh", model: "fake-smart", startedAt: at, updatedAt: at, contextStart: 3,
	});
	await driveParent(runDir, { log: () => {} });
	const session = readVersioned(VERSIONED.session, paths.session);
	assert.equal(session?.contextStart, 3);
	assert.equal(session?.model, "fake-smart");
	const prompts = readPromptLog(workspace);
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0]?.sessionId, "fresh");
	const text = prompts[0]!.blocks.map(block => block.text).join("");
	assert.match(text, /CURRENT/);
	assert.doesNotMatch(text, /parent task/);
});
