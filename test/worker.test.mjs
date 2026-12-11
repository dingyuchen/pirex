// The worker process on its own (no Rex, no parent): cancellation before start, launch fencing, and recording an
// already-settled submission without credentials. Each test builds a child record by hand and runs `pirex worker`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readJson, readJsonl, writeJsonAtomic } from "../src/fsutil.mjs";
import { readStore } from "../src/inspect.mjs";
import { ChildDoc } from "../src/docs.mjs";
import { loadModels } from "../src/models.mjs";

const PIREX = fileURLToPath(new URL("../bin/pirex.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
let tmp;
let count = 0;

before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-worker-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A run with one child, as the parent would have recorded it. */
function makeChild({ launches = [{ n: 1, at: new Date().toISOString(), label: "pirex c-test", placement: "placed" }], model } = {}) {
	const runDir = path.join(tmp, `run-${++count}`);
	const workspace = path.join(runDir, "workspace");
	fs.mkdirSync(workspace, { recursive: true });
	const log = path.join(runDir, "codex.jsonl");
	const runId = `rtest${count}`;
	writeJsonAtomic(path.join(runDir, "run.json"), { version: 1, runId, workspace, rex: { sessionId: "unused" } });
	const childDir = path.join(runDir, "children", "c-test");
	writeJsonAtomic(path.join(childDir, "child.json"), {
		childId: "c-test",
		agentId: `pirex:${runId}:c-test`,
		requestId: `pirex:${runId}:c-test:input`,
		runId,
		workspace,
		model: model ?? { provider: "pirex-offline", modelId: "coder-small" },
		input: "create notes.txt",
		parent: { runId, agentId: `pirex:${runId}:parent`, toolCallId: "delegate_0_1" },
		codex: { bin: FIXTURE, args: [], env: { FAKE_CODEX_LOG: log } },
		createdAt: new Date().toISOString(),
		launches,
	});
	return { runDir, childDir, workspace, log };
}

function worker(runDir, { launch, env = {} } = {}) {
	const args = [PIREX, "worker", "--run-dir", runDir, "--child", "c-test"];
	if (launch !== undefined) args.push("--launch", String(launch));
	return new Promise((resolve) => {
		const child = spawn(process.execPath, args, { env: { ...process.env, PIREX_TEST_HOOKS: "", ...env } });
		let output = "";
		child.stdout.on("data", (d) => (output += d));
		child.stderr.on("data", (d) => (output += d));
		child.on("close", (code) => resolve({ code, output }));
	});
}

test("control: a current launch runs the task once", async () => {
	const { runDir, childDir, log } = makeChild();
	const { code, output } = await worker(runDir, { launch: 1 });
	assert.equal(code, 0, output);
	assert.equal(readJson(path.join(childDir, "result.json")).status, "done");
	assert.equal(readJsonl(log).length, 1);
	assert.equal(fs.existsSync(path.join(childDir, "codex.json")), false, "no group record is left behind");
});

test("cancellation requested before the worker starts: cancelled, nothing submitted, Codex never runs", async () => {
	const { runDir, childDir, log, workspace } = makeChild();
	writeJsonAtomic(path.join(childDir, "cancel.json"), { requestedAt: new Date().toISOString() });
	const { code, output } = await worker(runDir, { launch: 1 });
	assert.equal(code, 0, output);
	const result = readJson(path.join(childDir, "result.json"));
	assert.equal(result.status, "cancelled");
	assert.equal(result.reason, "cancelled_before_start");
	assert.equal(readJsonl(log).length, 0, "zero Codex invocations");
	assert.equal(fs.existsSync(path.join(workspace, "pirex-fixture")), false, "the workspace is untouched");
	const store = await readStore(path.join(childDir, "child.sqlite"), await loadModels({ offlineOnly: true }), ChildDoc);
	assert.equal(store.userInputs, 0, "the input was never submitted");
});

test("a launch the parent gave up on refuses to run (exit 5)", async () => {
	const { runDir, childDir, log } = makeChild({
		launches: [{ n: 1, at: new Date().toISOString(), label: "pirex c-test", ended: { at: new Date().toISOString(), reason: "worker did not start within 1000 ms" } }],
	});
	const { code, output } = await worker(runDir, { launch: 1 });
	assert.equal(code, 5, output);
	assert.match(output, /gave up on launch 1/);
	assert.equal(readJson(path.join(childDir, "result.json")), undefined, "no conflicting child result");
	assert.equal(readJsonl(log).length, 0);
	assert.ok(readJsonl(path.join(runDir, "events.jsonl")).some((event) => event.type === "worker_refused"));
});

test("a superseded launch refuses to run, and so does a worker started by hand afterwards", async () => {
	const now = new Date().toISOString();
	const { runDir, childDir, log } = makeChild({
		launches: [
			{ n: 1, at: now, label: "pirex c-test" },
			{ n: 2, at: now, label: "pirex c-test #2", ended: { at: now, reason: "worker exited (code 1) without a result" } },
		],
	});
	const stale = await worker(runDir, { launch: 1 });
	assert.equal(stale.code, 5, stale.output);
	assert.match(stale.output, /superseded by launch 2/);
	const manual = await worker(runDir);
	assert.equal(manual.code, 5, manual.output);
	assert.equal(readJson(path.join(childDir, "result.json")), undefined);
	assert.equal(readJsonl(log).length, 0);
});

test("a settled submission is recorded without credentials and without running anything again", async () => {
	const model = { provider: "pirex-offline-keyed", modelId: "coder-small" };
	const { runDir, childDir, log } = makeChild({ model });
	const first = await worker(runDir, { launch: 1, env: { PIREX_OFFLINE_API_KEY: "test-key" } });
	assert.equal(first.code, 0, first.output);
	const done = readJson(path.join(childDir, "result.json"));
	assert.equal(done.status, "done");
	// The worker died after its submission settled but before result.json was written; the key is gone since.
	fs.rmSync(path.join(childDir, "result.json"));
	const env = { PIREX_OFFLINE_API_KEY: "" };
	const second = await worker(runDir, { launch: 1, env });
	assert.equal(second.code, 0, second.output);
	const again = readJson(path.join(childDir, "result.json"));
	assert.equal(again.status, "done");
	assert.equal(again.answer, done.answer);
	assert.equal(again.submissionId, done.submissionId);
	assert.equal(readJsonl(log).length, 1, "Codex ran once");
	// Control: without the key, new work is refused.
	const fresh = makeChild({ model });
	const refused = await worker(fresh.runDir, { launch: 1, env });
	assert.equal(refused.code, 1, refused.output);
	assert.match(readJson(path.join(fresh.childDir, "result.json")).reason, /invalid_model: .*no credentials/);
});
