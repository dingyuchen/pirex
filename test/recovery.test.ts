// A child worker that hits a usage limit, driven without Rex (no terminal, so the worker runs the task and exits): it
// waits for the reset with no result recorded (so the parent sees it working), and a relaunched worker picks up a
// recorded wait instead of starting the task over. The delegated child's result carries the failure kind.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { registerAgent } from "../src/agents/registry.js";
import { describeChild, listChildren } from "../src/children.js";
import { readTranscript } from "../src/conversation.js";
import { type ChildManifest, Records, type RunManifest, type UsageWait } from "../src/domain.js";
import { readEvents, readRecord, writeJsonAtomic } from "../src/fsutil.js";
import { childPaths, runPaths } from "../src/layout.js";
import { runWorker } from "../src/worker.js";
import { readPromptLog } from "./fixtures/prompt-log.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.js", import.meta.url));
let tmp = "";
before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-recovery-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	process.env["PIREX_TEST_HOOKS"] = JSON.stringify({ usageJitterMs: 0 });
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
after(() => {
	delete process.env["PIREX_AGENTS_FILE"];
	delete process.env["PIREX_TEST_HOOKS"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** A run with one child on the fake ACP agent, written as `pirex run` and `delegate` would. */
function childRun(task: string, { autoResume }: { autoResume?: boolean } = {}): { runDir: string; childId: string; workspace: string } {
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
	const result = readRecord(Records.childResult, paths.result);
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
	assert.equal(readRecord(Records.childResult, paths.result)?.status, "done");
	const prompts = readPromptLog(workspace);
	assert.equal(prompts.length, 1, "only the resume was sent");
	assert.equal(prompts[0]?.sessionId, "s-earlier", "on the reopened session");
	assert.match(prompts[0]?.blocks[0]?.text ?? "", /paused because the account hit its usage limit/);
	assert.equal(readTranscript(paths.transcript).filter((entry) => entry.kind === "task").length, 1);
});

test("worker: with --no-auto-resume a usage limit fails the child, and its result says so", async () => {
	const { runDir, childId } = childRun("build it [fail:usage_limit:60]", { autoResume: false });
	assert.equal(await runWorker({ runDir, childId, launch: 1, interactive: false }), 0);
	const result = readRecord(Records.childResult, childPaths(runDir, childId).result);
	assert.equal(result?.status, "failed");
	assert.equal(result?.failure?.kind, "usage_limit");
	assert.ok(result?.failure?.resetsAt);
	const [state] = listChildren(runDir);
	assert.ok(state);
	assert.match(describeChild(state), /failed \[usage_limit\]/);
	const event = readEvents(runPaths(runDir).events).find((entry) => entry.type === "child_result");
	assert.equal(event?.["failure"], "usage_limit");
});
