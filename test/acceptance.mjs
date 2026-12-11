#!/usr/bin/env node
// Offline end-to-end acceptance for Pirex, with the real Pi Durable runtime, real SQLite stores, and real Rex
// processes. Model responses come from the deterministic `pirex-offline` provider. The coding CLI is the installed
// Codex pointed at a local fake upstream (scenario 1, when `codex` is installed) and the fixture CLI elsewhere.
//
//   node test/acceptance.mjs [--keep]
//
// It creates its own Rex session ("pirex-acceptance-<time>"), passes it explicitly to every run, and kills it at the
// end unless --keep is given. Nothing else in Rex is touched. Child panes are real interactive terminals; scenarios
// 11-13 type into them (`rex send`, `rex send-key`) and read them back (`rex capture`).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, readJsonl, sleep } from "../src/fsutil.mjs";
import { inspectRun } from "../src/inspect.mjs";
import * as rex from "../src/rex.mjs";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PIREX = path.join(ROOT, "bin", "pirex.mjs");
const FIXTURE = path.join(ROOT, "test", "fixtures", "fake-codex.mjs");
const keep = process.argv.includes("--keep");

const checks = [];
const NO_HOOKS_DEFAULT = { PIREX_TEST_HOOKS: "" };
function check(name, fn) {
	try {
		fn();
		checks.push({ name, ok: true });
		console.log(`  ok   ${name}`);
	} catch (error) {
		checks.push({ name, ok: false, error });
		console.log(`  FAIL ${name}\n       ${String(error.message).split("\n").join("\n       ")}`);
	}
}

function pirex(args, { env = NO_HOOKS_DEFAULT } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [PIREX, ...args], { env: { ...process.env, ...env } });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function pirexBackground(args, { env } = {}) {
	const child = spawn(process.execPath, [PIREX, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => (stdout += d));
	child.stderr.on("data", (d) => (stderr += d));
	const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
	return { child, done };
}

async function waitFor(what, predicate, timeoutMs = 30_000) {
	const start = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
		await sleep(150);
	}
}

const onlyRun = (stateDir) => {
	const runs = fs.readdirSync(path.join(stateDir, "runs"));
	assert.equal(runs.length, 1);
	return path.join(stateDir, "runs", runs[0]);
};
const codexCalls = (log) => readJsonl(log);
const hooksEnv = (hooks) => ({ PIREX_TEST_HOOKS: JSON.stringify(hooks) });
const NO_HOOKS = { PIREX_TEST_HOOKS: "" };
const onlyChildDir = (runDir) => path.join(runDir, "children", fs.readdirSync(path.join(runDir, "children"))[0]);
const groupGone = (pgid) => {
	try {
		process.kill(-pgid, 0);
		return false;
	} catch (error) {
		return error.code === "ESRCH";
	}
};
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acceptance-"));
const workspace = path.join(tmp, "workspace");
fs.mkdirSync(workspace);
const hasCodex = (() => {
	try {
		execFileSync("codex", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

console.log(`Pirex acceptance in ${tmp}`);
const sessionId = await rex.createSession(`pirex-acceptance-${Date.now()}`, { cwd: workspace });
console.log(`Rex session ${sessionId} (created for this test)`);
const activeWindowBefore = JSON.parse(execFileSync("rex", ["session", "inspect", sessionId, "--json"])).active_window_id;
let upstream;

const baseArgs = (stateDir) => [
	"--workspace",
	workspace,
	"--state-dir",
	stateDir,
	"--rex-session",
	sessionId,
	"--model",
	"pirex-offline/planner",
	"--child-model",
	"coder-small",
];
const fixtureArgs = (log) => ["--codex-bin", FIXTURE, "--codex-env", `FAKE_CODEX_LOG=${log}`];

try {
	// ── Scenario 1: delegation, child model selection, separate stores, result delivery, Rex hosting ──────────────
	console.log(`\nScenario 1: delegate two tasks and one invalid model (${hasCodex ? "real codex, offline upstream" : "fixture codex"})`);
	const s1 = path.join(tmp, "s1");
	const log1 = path.join(tmp, "s1-codex.jsonl");
	let codexArgs1 = fixtureArgs(log1);
	if (hasCodex) {
		upstream = await startFakeResponsesServer();
		const home = path.join(tmp, "codex-home");
		fs.mkdirSync(home);
		codexArgs1 = ["--codex-bin", "codex", ...upstream.codexArgs.map((arg) => `--codex-arg=${arg}`)];
		for (const [name, value] of Object.entries(upstream.codexEnv(home))) codexArgs1.push("--codex-env", `${name}=${value}`);
	}
	const task1 = [
		"Prepare the greeting module.",
		"delegate: create greeting.txt with a friendly hello",
		"delegate[model=pirex-offline/coder-large]: create farewell.txt with a polite goodbye",
		"delegate[model=pirex-offline/no-such-model]: this one must be refused",
	].join("\n");
	const r1 = await pirex(["run", ...baseArgs(s1), ...codexArgs1, task1, "--json"]);
	const run1 = onlyRun(s1);
	const view1 = await inspectRun(run1);
	const children1 = Object.fromEntries(view1.children.map((child) => [child.input, child]));
	const small = children1["create greeting.txt with a friendly hello"];
	const large = children1["create farewell.txt with a polite goodbye"];

	check("run exits 0 with a done result", () => {
		assert.equal(r1.code, 0, r1.stderr);
		assert.equal(JSON.parse(r1.stdout).status, "done");
		assert.equal(readJson(path.join(run1, "result.json")).status, "done");
	});
	check("parent and each child have their own SQLite store", () => {
		const stores = [path.join(run1, "parent.sqlite"), small.paths.store, large.paths.store];
		for (const store of stores) assert.ok(fs.statSync(store).size > 0, store);
		assert.equal(new Set(stores.map((store) => fs.realpathSync(store))).size, 3);
		const parentKinds = new Set(view1.parent.store.transcript.map((entry) => entry.kind));
		assert.ok(!view1.parent.store.transcript.some((entry) => entry.kind === "pi.user" && entry.text.startsWith("create ")),
			"child inputs are not in the parent store");
		assert.ok(parentKinds.has("pi.tool-result"));
		assert.equal(small.store.userInputs, 1);
		assert.equal(large.store.userInputs, 1);
	});
	check("child model selection: default child model and per-delegation override", () => {
		assert.equal(small.model, "pirex-offline/coder-small");
		assert.equal(small.store.model, "pirex-offline/coder-small");
		assert.equal(large.model, "pirex-offline/coder-large");
		assert.equal(large.store.model, "pirex-offline/coder-large");
		// What the provider itself reported answering with, in each child's own transcript:
		const answeredBy = (child) => new Set(child.store.transcript.filter((e) => e.model).map((e) => e.model));
		assert.deepEqual([...answeredBy(small)], ["pirex-offline/coder-small"]);
		assert.deepEqual([...answeredBy(large)], ["pirex-offline/coder-large"]);
		assert.deepEqual([...new Set(view1.parent.store.transcript.filter((e) => e.model).map((e) => e.model))], ["pirex-offline/planner"]);
	});
	check("invalid child model is refused before any worker launch", () => {
		assert.equal(view1.children.length, 2, "only two children were created");
		const refused = view1.events.filter((event) => event.type === "delegation_refused");
		assert.equal(refused.length, 1);
		assert.match(refused[0].reason, /no-such-model/);
		assert.equal(view1.events.filter((event) => event.type === "worker_launched").length, 2);
	});
	check("child identity and parent relationship persisted in each child store", () => {
		for (const child of [small, large]) {
			const doc = child.store.doc;
			assert.equal(doc.childId, child.childId);
			assert.equal(doc.requestId, child.requestId);
			assert.equal(doc.parent.runId, view1.run.runId);
			assert.equal(doc.parent.agentId, view1.run.agentId);
			assert.equal(doc.parent.toolCallId, child.parentToolCallId);
			assert.equal(doc.input, child.input);
			assert.equal(`${doc.model.provider}/${doc.model.modelId}`, child.model);
		}
	});
	check("recorded child results are what the parent's tool received", () => {
		const toolResults = view1.parent.store.transcript.filter((entry) => entry.kind === "pi.tool-result");
		for (const child of [small, large]) {
			assert.equal(child.result.status, "done");
			const delivered = toolResults.find((entry) => entry.text.includes(child.childId));
			assert.ok(delivered, `tool result for ${child.childId}`);
			assert.ok(delivered.text.replace(/\s+/g, " ").includes(child.result.answer.replace(/\s+/g, " ").slice(0, 100)));
			assert.equal(view1.parent.store.doc.children[child.childId].status, "delivered");
		}
		assert.ok(JSON.parse(r1.stdout).answer.includes(small.childId));
		assert.ok(JSON.parse(r1.stdout).answer.includes(large.childId));
	});
	if (hasCodex) {
		check("the real Codex CLI ran each child's task through `codex exec --json`", () => {
			for (const child of [small, large]) {
				assert.match(child.result.answer, /real codex \(offline upstream\) handled:/);
				assert.ok(child.result.answer.includes(child.input.slice(0, 40)));
			}
			assert.ok(upstream.requests.length >= 2);
		});
	} else {
		check("fixture Codex ran once per child", () => assert.equal(codexCalls(log1).length, 2));
	}
	const blocks = await rex.listBlocks(sessionId);
	check("workers run as interactive Rex panes in the explicit session, without taking focus, and outlive delivery", () => {
		for (const child of [small, large]) {
			const blockId = child.launches[0].blockId;
			const block = blocks.find((b) => b.block_id === blockId);
			assert.ok(block, `block ${blockId} in ${sessionId}`);
			assert.equal(block.label, `pirex ${child.childId}`);
			assert.equal(child.launches[0].sessionId, sessionId);
			// The parent answered while each child's conversation stays open at its prompt in a live pane.
			assert.equal(child.rex.state, "running");
			assert.equal(child.lock.held, true, "the interactive worker still holds its store");
			assert.equal(child.lock.owner.interactive, true);
			assert.equal(child.launches[0].workerExit, null, "the worker has not exited");
		}
		const after = JSON.parse(execFileSync("rex", ["session", "inspect", sessionId, "--json"])).active_window_id;
		assert.equal(after, activeWindowBefore, "the session's active tab is unchanged");
	});

	// Reopen the finished run: nothing is submitted, generated, launched, or run again.
	const upstreamBefore = upstream?.requests.length;
	const r1b = await pirex(["resume", run1, "--json"]);
	const view1b = await inspectRun(run1);
	check("resume of a finished run submits nothing twice", () => {
		assert.equal(r1b.code, 0, r1b.stderr);
		assert.equal(JSON.parse(r1b.stdout).submissionId, JSON.parse(r1.stdout).submissionId);
		assert.equal(view1b.parent.store.userInputs, 1);
		assert.equal(view1b.parent.store.transcript.length, view1.parent.store.transcript.length);
		for (const child of view1b.children) {
			assert.equal(child.launches.length, 1);
			assert.equal(child.store.userInputs, 1);
		}
		if (upstream) assert.equal(upstream.requests.length, upstreamBefore);
		else assert.equal(codexCalls(log1).length, 2);
	});

	// ── Scenario 2: the parent is killed while its child works; the child finishes alone; resume delivers ──────────
	console.log("\nScenario 2: SIGKILL the parent mid-delegation, then resume");
	const s2 = path.join(tmp, "s2");
	const log2 = path.join(tmp, "s2-codex.jsonl");
	const p2 = pirexBackground(["run", ...baseArgs(s2), ...fixtureArgs(log2), "delegate: build the parser [slow:3000]"]);
	await waitFor("codex to start", () => codexCalls(log2).length === 1);
	p2.child.kill("SIGKILL");
	const e2 = await p2.done;
	const run2 = onlyRun(s2);
	const killedView = await inspectRun(run2);
	check("parent died while the child was still working", () => {
		assert.equal(e2.signal, "SIGKILL");
		assert.equal(killedView.parent.lock.held, false, "the OS released the parent's store lock");
		assert.equal(killedView.parent.result, null);
		assert.equal(killedView.children[0].result, null);
	});
	await waitFor("the orphaned worker's result", () => readJson(path.join(killedView.children[0].paths.dir, "result.json")), 30_000);
	const r2 = await pirex(["resume", run2, "--json"]);
	const view2 = await inspectRun(run2);
	check("resume delivers the recorded child result without resubmitting", () => {
		assert.equal(r2.code, 0, r2.stderr);
		assert.match(JSON.parse(r2.stdout).answer, /codex completed: Wrote pirex-fixture\/build-the-parser\.txt/);
		assert.equal(view2.parent.store.userInputs, 1);
		const [child] = view2.children;
		assert.equal(child.launches.length, 1, "no second worker");
		assert.equal(child.store.userInputs, 1, "no second child submission");
		assert.equal(codexCalls(log2).length, 1, "codex ran once");
		assert.equal(view2.parent.store.doc.children[child.childId].status, "delivered");
	});

	// ── Scenario 3: the worker dies mid-Codex; concurrent writers are refused; the parent relaunches ───────────────
	console.log("\nScenario 3: SIGKILL the worker during a Codex call");
	const s3 = path.join(tmp, "s3");
	const log3 = path.join(tmp, "s3-codex.jsonl");
	const p3 = pirexBackground(["run", ...baseArgs(s3), ...fixtureArgs(log3), "delegate: migrate the schema [slow:8000]"]);
	await waitFor("codex to start", () => codexCalls(log3).length === 1);
	const run3 = onlyRun(s3);
	const childId3 = fs.readdirSync(path.join(run3, "children"))[0];
	const childDir3 = path.join(run3, "children", childId3);
	const resumeWhileRunning = await pirex(["resume", run3]);
	const secondWorker = await pirex(["worker", "--run-dir", run3, "--child", childId3]);
	check("a second writer for a live store is refused", () => {
		assert.equal(resumeWhileRunning.code, 3);
		assert.match(resumeWhileRunning.stderr, /locked by another writer \(parent pid/);
		assert.equal(secondWorker.code, 3);
	});
	const workerPid = readJson(path.join(childDir3, "child.sqlite.owner.json")).pid;
	const codexPid = codexCalls(log3)[0].pid;
	const codexStarted = Date.parse(codexCalls(log3)[0].at);
	const group3 = readJson(path.join(childDir3, "codex.json"));
	process.kill(workerPid, "SIGKILL"); // only the worker: its Codex must not outlive it
	const e3 = await p3.done;
	const view3 = await inspectRun(run3);
	const [child3] = view3.children;
	const codexAliveAtSettle = alive(codexPid);
	await sleep(Math.max(0, codexStarted + 9000 - Date.now())); // past the moment the fixture would have written
	check("the killed worker's Codex group is gone before recovery reports it, and its delayed write never happens", () => {
		assert.ok(group3?.pgid, "the worker recorded the Codex process group");
		assert.equal(codexAliveAtSettle, false, "Codex was gone when the parent settled");
		assert.ok(groupGone(group3.pgid), "the whole process group is gone");
		assert.equal(fs.existsSync(path.join(workspace, "pirex-fixture", "migrate-the-schema.txt")), false);
		assert.equal(fs.existsSync(path.join(childDir3, "codex.json")), false, "the group record was cleared by recovery");
	});
	check("the parent noticed the missing worker and relaunched it", () => {
		assert.equal(e3.code, 0, e3.stderr);
		assert.equal(child3.launches.length, 2);
		assert.match(child3.launches[0].ended.reason, /without a result|pane is gone/);
		assert.ok(view3.events.some((event) => event.type === "worker_relaunched"));
		assert.notEqual(child3.launches[1].blockId, child3.launches[0].blockId);
	});
	check("the interrupted Codex call is reported as ambiguous and not re-run", () => {
		assert.equal(codexCalls(log3).length, 1, "codex was not invoked again");
		assert.equal(child3.store.userInputs, 1, "the relaunched worker found the same submission");
		assert.equal(child3.result.ambiguousOperations.length, 1);
		assert.equal(child3.result.ambiguousOperations[0].tool, "codex");
		assert.equal(child3.result.ambiguousOperations[0].reason, "interrupted");
		assert.match(readJson(path.join(run3, "result.json")).answer, /WARNING: external operation codex \(codex_1\) was interrupted/);
	});

	// ── Scenario 4: a worker that keeps disappearing is reported, explicitly, after the launch limit ───────────────
	console.log("\nScenario 4: launch limit for a missing worker");
	const s4 = path.join(tmp, "s4");
	const log4 = path.join(tmp, "s4-codex.jsonl");
	const p4 = pirexBackground(["run", ...baseArgs(s4), ...fixtureArgs(log4), "--max-worker-launches", "1", "delegate: index the docs [slow:60000]"]);
	await waitFor("codex to start", () => codexCalls(log4).length === 1);
	const run4 = onlyRun(s4);
	const childDir4 = path.join(run4, "children", fs.readdirSync(path.join(run4, "children"))[0]);
	process.kill(readJson(path.join(childDir4, "child.sqlite.owner.json")).pid, "SIGKILL");
	const e4 = await p4.done;
	const view4 = await inspectRun(run4);
	check("worker_missing is delivered to the parent instead of a silent retry", () => {
		assert.equal(e4.code, 0, e4.stderr);
		assert.equal(view4.children[0].launches.length, 1);
		assert.equal(view4.parent.store.doc.children[view4.children[0].childId].status, "worker_missing");
		assert.match(readJson(path.join(run4, "result.json")).answer, /has no worker: no result after 1 worker launch/);
		assert.equal(alive(codexCalls(log4)[0].pid), false, "no Codex is left running after worker_missing");
	});

	// ── Scenario 5: explicit cancellation stops the child and its Codex process ─────────────────────────────────────
	console.log("\nScenario 5: pirex cancel");
	const s5 = path.join(tmp, "s5");
	const log5 = path.join(tmp, "s5-codex.jsonl");
	const p5 = pirexBackground(["run", ...baseArgs(s5), ...fixtureArgs(log5), "delegate: wait forever [descendant] [hang]"]);
	await waitFor("codex to start", () => codexCalls(log5).length === 1);
	const run5 = onlyRun(s5);
	const c5 = await pirex(["cancel", run5]);
	const e5 = await p5.done;
	const view5 = await inspectRun(run5);
	check("cancellation ends the child, kills Codex, and reaches the parent", () => {
		assert.equal(c5.code, 0);
		assert.equal(e5.code, 0, e5.stderr);
		assert.equal(view5.children[0].result.status, "cancelled");
		assert.equal(view5.children[0].result.ambiguousOperations[0]?.reason, "aborted");
		assert.equal(alive(codexCalls(log5)[0].pid), false);
		assert.ok(codexCalls(log5)[0].descendantPid);
		assert.equal(alive(codexCalls(log5)[0].descendantPid), false, "the descendant that ignores SIGTERM is gone too");
		assert.match(readJson(path.join(run5, "result.json")).answer, /ended cancelled/);
	});

	// ── Scenario 6: a successful --continue stays the run's outcome ──────────────────────────────────────────────────
	console.log("\nScenario 6: resume --continue after a model error, then resume again");
	const s6 = path.join(tmp, "s6");
	const log6 = path.join(tmp, "s6-codex.jsonl");
	const gate6 = path.join(tmp, "s6-model-ok");
	const r6 = await pirex(["run", ...baseArgs(s6), ...fixtureArgs(log6), `delegate: write the changelog\n[model-error-unless:${gate6}]`, "--json"]);
	const run6 = onlyRun(s6);
	fs.writeFileSync(gate6, "");
	const r6c = await pirex(["resume", run6, "--continue", "--json"]);
	const view6c = await inspectRun(run6);
	const r6r = await pirex(["resume", run6, "--json"]);
	const r6cc = await pirex(["resume", run6, "--continue", "--json"]);
	const view6 = await inspectRun(run6);
	check("the first run ends unanswered and --continue answers it", () => {
		assert.equal(r6.code, 4, r6.stderr);
		assert.equal(JSON.parse(r6.stdout).reason, "model_error");
		assert.equal(r6c.code, 0, r6c.stderr);
		assert.equal(JSON.parse(r6c.stdout).status, "done");
		assert.equal(JSON.parse(r6c.stdout).continuations, 1);
	});
	check("later resumes, plain or --continue, return the continuation's answer and do no more work", () => {
		const continued = JSON.parse(r6c.stdout);
		for (const again of [r6r, r6cc]) {
			assert.equal(again.code, 0, again.stderr);
			const result = JSON.parse(again.stdout);
			assert.equal(result.status, "done");
			assert.equal(result.submissionId, continued.submissionId);
			assert.equal(result.answer, continued.answer);
		}
		assert.equal(readJson(path.join(run6, "result.json")).submissionId, continued.submissionId);
		assert.equal(view6.parent.store.transcript.length, view6c.parent.store.transcript.length, "no model call");
		assert.equal(view6.parent.store.userInputs, 1);
		assert.equal(view6.children.length, 1);
		assert.equal(view6.children[0].launches.length, 1);
		assert.equal(codexCalls(log6).length, 1);
	});

	// ── Scenario 7: a worker that starts after its launch timed out runs nothing ──────────────────────────────────────
	console.log("\nScenario 7: worker starts after the startup timeout");
	const s7 = path.join(tmp, "s7");
	const log7 = path.join(tmp, "s7-codex.jsonl");
	const hold7 = path.join(tmp, "s7-release");
	const r7 = await pirex(
		["run", ...baseArgs(s7), ...fixtureArgs(log7), "--max-worker-launches", "1", "delegate: tidy the imports", "--json"],
		{ env: hooksEnv({ startupTimeoutMs: 2000, holdWorkerUntil: hold7 }) },
	);
	const run7 = onlyRun(s7);
	const childDir7 = onlyChildDir(run7);
	const block7 = readJson(path.join(childDir7, "child.json")).launches[0].blockId;
	fs.writeFileSync(hold7, ""); // now let the late worker go
	// The pane goes on as a shell, so the worker's exit comes from the exit record its pane wrapper writes.
	const late7 = await waitFor("the late worker to exit", () => readJson(path.join(childDir7, "launch-1.exit.json")));
	const pane7 = await rex.blockProcess(sessionId, block7);
	check("the parent reports worker_missing and the late worker refuses to run", () => {
		assert.equal(r7.code, 0, r7.stderr);
		assert.match(JSON.parse(r7.stdout).answer, /has no worker: no result after 1 worker launch\(es\): worker did not start within 2000 ms/);
		assert.equal(late7.code, 5, "the late worker exits with 5");
		assert.equal(pane7.state, "running", "its pane is left as a live shell");
		assert.equal(codexCalls(log7).length, 0, "zero Codex invocations");
		assert.equal(readJson(path.join(childDir7, "result.json")), undefined, "no conflicting child result");
		assert.ok(readJsonl(path.join(run7, "events.jsonl")).some((event) => event.type === "worker_refused"));
	});

	// ── Scenario 8: the parent dies between Rex placing a worker and recording it ────────────────────────────────────
	console.log("\nScenario 8: parent killed right after a worker placement");
	const s8 = path.join(tmp, "s8");
	const log8 = path.join(tmp, "s8-codex.jsonl");
	const hold8 = path.join(tmp, "s8-release");
	const p8 = pirexBackground(["run", ...baseArgs(s8), ...fixtureArgs(log8), "delegate: bump the version"], {
		env: hooksEnv({ crashAfterPlacement: true, holdWorkerUntil: hold8 }),
	});
	const e8 = await p8.done;
	const run8 = onlyRun(s8);
	const childDir8 = onlyChildDir(run8);
	const childId8 = path.basename(childDir8);
	const before8 = readJson(path.join(childDir8, "child.json")).launches;
	const resume8 = pirexBackground(["resume", run8, "--json"], { env: NO_HOOKS });
	await waitFor("the resumed parent to adopt the placement", () =>
		readJson(path.join(childDir8, "child.json")).launches[0]?.blockId !== undefined,
	);
	fs.writeFileSync(hold8, "");
	const r8 = await resume8.done;
	const view8 = await inspectRun(run8);
	const blocks8 = (await rex.listBlocks(sessionId)).filter((block) => block.label?.startsWith(`pirex ${childId8}`));
	check("the unrecorded placement is adopted: one block, one launch, one Codex call", () => {
		assert.equal(e8.signal, "SIGKILL");
		assert.equal(before8.length, 1);
		assert.equal(before8[0].placement, "pending");
		assert.equal(before8[0].blockId, undefined, "the parent died before recording the block");
		assert.equal(r8.code, 0, r8.stderr);
		assert.match(JSON.parse(r8.stdout).answer, /codex completed/);
		assert.equal(blocks8.length, 1, "Rex holds one worker block for the child");
		assert.equal(view8.children[0].launches.length, 1, "one recorded launch");
		assert.equal(view8.children[0].launches[0].blockId, blocks8[0].block_id);
		assert.equal(view8.children[0].launches[0].placement, "adopted");
		assert.equal(codexCalls(log8).length, 1);
	});

	// ── Scenario 9: cancellation requested before the worker starts ─────────────────────────────────────────────────
	console.log("\nScenario 9: pirex cancel before the worker starts");
	const s9 = path.join(tmp, "s9");
	const log9 = path.join(tmp, "s9-codex.jsonl");
	const hold9 = path.join(tmp, "s9-release");
	const p9 = pirexBackground(["run", ...baseArgs(s9), ...fixtureArgs(log9), "delegate: rewrite the docs"], {
		env: hooksEnv({ holdWorkerUntil: hold9 }),
	});
	await waitFor("the child record", () => {
		const runs = fs.existsSync(path.join(s9, "runs")) ? fs.readdirSync(path.join(s9, "runs")) : [];
		const children = runs.length === 1 ? path.join(s9, "runs", runs[0], "children") : undefined;
		return children && fs.existsSync(children) && fs.readdirSync(children).some((id) => fs.existsSync(path.join(children, id, "child.json")));
	});
	const run9 = onlyRun(s9);
	const c9 = await pirex(["cancel", run9]);
	fs.writeFileSync(hold9, "");
	const e9 = await p9.done;
	const view9 = await inspectRun(run9);
	check("a cancellation already present when the worker starts: cancelled, zero Codex invocations", () => {
		assert.equal(c9.code, 0, c9.stderr);
		assert.equal(e9.code, 0, e9.stderr);
		assert.equal(view9.children[0].result.status, "cancelled");
		assert.equal(view9.children[0].result.reason, "cancelled_before_start");
		assert.equal(view9.children[0].store.userInputs, 0);
		assert.equal(codexCalls(log9).length, 0);
	});

	// ── Scenario 10: recorded answers survive lost credentials ──────────────────────────────────────────────────────
	console.log("\nScenario 10: credentials removed after the answers were recorded");
	const KEY = { PIREX_OFFLINE_API_KEY: "offline-test-key" };
	const NO_KEY = { PIREX_OFFLINE_API_KEY: "", ...NO_HOOKS };
	const s10 = path.join(tmp, "s10");
	const log10 = path.join(tmp, "s10-codex.jsonl");
	const keyedParent = ["--model", "pirex-offline-keyed/planner", "--child-model", "pirex-offline/coder-small"];
	const base10 = baseArgs(s10).slice(0, 6); // workspace, state dir, Rex session
	const r10 = await pirex(["run", ...base10, ...keyedParent, ...fixtureArgs(log10), "delegate: format the code", "--json"], { env: KEY });
	const run10 = onlyRun(s10);
	const view10 = await inspectRun(run10);
	const r10b = await pirex(["resume", run10, "--json"], { env: NO_KEY });
	const view10b = await inspectRun(run10);
	const refused10 = await pirex(["run", ...base10, "--state-dir", path.join(tmp, "s10-control"), ...keyedParent, ...fixtureArgs(log10), "x"], { env: NO_KEY });
	check("a settled parent is delivered by resume after its key is removed, without a model call", () => {
		assert.equal(r10.code, 0, r10.stderr);
		assert.equal(r10b.code, 0, r10b.stderr);
		assert.equal(JSON.parse(r10b.stdout).answer, JSON.parse(r10.stdout).answer);
		assert.equal(JSON.parse(r10b.stdout).submissionId, JSON.parse(r10.stdout).submissionId);
		assert.equal(view10b.parent.store.transcript.length, view10.parent.store.transcript.length);
		assert.equal(refused10.code, 2, "control: new work without the key is refused");
	});

	const s11 = path.join(tmp, "s11");
	const log11 = path.join(tmp, "s11-codex.jsonl");
	const keyedChild = ["--model", "pirex-offline/planner", "--child-model", "pirex-offline-keyed/coder-small"];
	const base11 = baseArgs(s11).slice(0, 6);
	const p11 = pirexBackground(["run", ...base11, ...keyedChild, ...fixtureArgs(log11), "delegate: lint the tests [slow:2500]"], {
		env: { ...KEY, ...hooksEnv({ workerEnv: KEY }) },
	});
	await waitFor("codex to start", () => codexCalls(log11).length === 1);
	p11.child.kill("SIGKILL");
	await p11.done;
	const run11 = onlyRun(s11);
	const childDir11 = onlyChildDir(run11);
	await waitFor("the orphaned worker's result", () => readJson(path.join(childDir11, "result.json")));
	const r11 = await pirex(["resume", run11, "--json"], { env: NO_KEY });
	const view11 = await inspectRun(run11);
	check("a finished child is delivered after the child model's key is removed, not refused", () => {
		assert.equal(r11.code, 0, r11.stderr);
		const answer = JSON.parse(r11.stdout).answer;
		assert.match(answer, /pirex-offline-keyed\/coder-small\) finished/);
		assert.doesNotMatch(answer, /Delegation refused/);
		assert.equal(view11.children[0].launches.length, 1);
		assert.equal(view11.children[0].store.userInputs, 1);
		assert.equal(codexCalls(log11).length, 1);
		assert.equal(view11.parent.store.doc.children[view11.children[0].childId].status, "delivered");
	});

	// ── Scenario 11: the delegated child is an interactive Pirex conversation in its pane, driven by real keystrokes ──
	console.log("\nScenario 11: interactive child pane: task shown and started, keyboard steering, follow-up, /exit to a shell");
	const s12 = path.join(tmp, "s12");
	const log12 = path.join(tmp, "s12-codex.jsonl");
	const p12 = pirexBackground(["run", ...baseArgs(s12), ...fixtureArgs(log12), "delegate: build the parser [slow:5000]", "--json"], {
		env: NO_HOOKS,
	});
	const childDir12 = await waitFor("the child's pane to be placed", () => {
		const runs = fs.existsSync(path.join(s12, "runs")) ? fs.readdirSync(path.join(s12, "runs")) : [];
		if (runs.length !== 1) return undefined;
		const children = path.join(s12, "runs", runs[0], "children");
		const id = fs.existsSync(children) ? fs.readdirSync(children)[0] : undefined;
		const manifest = id && readJson(path.join(children, id, "child.json"));
		return manifest?.launches[0]?.blockId ? path.join(children, id) : undefined;
	});
	const run12 = onlyRun(s12);
	const childId12 = path.basename(childDir12);
	const pane12 = readJson(path.join(childDir12, "child.json")).launches[0].blockId;
	// Rex wraps long lines at the pane width; join rows so a wrapped line still matches.
	const screen = async () => (await rex.capture(sessionId, pane12)).replace(/\n/g, "");
	const type = async (text) => {
		await rex.send(sessionId, pane12, text);
		await rex.sendKey(sessionId, pane12, "enter");
	};
	const shown = (what, text, timeoutMs) => waitFor(`the pane to show ${what}`, async () => ((await screen()).includes(text) ? true : undefined), timeoutMs);

	// Nobody presses anything: the pane shows the actual task and model, and the task is already running.
	await shown("the running codex tool call", "⚙ codex build the parser");
	await shown("Codex's live progress", "│ turn.started");
	const startScreen = await screen();
	const callsBeforeTyping = codexCalls(log12).length;
	const resultBeforeSteer = readJson(path.join(childDir12, "result.json"));
	// While it works: /exit is refused (the parent is waiting), and a typed line steers the same conversation.
	await type("/exit");
	await shown("the refused /exit", "The parent is still waiting for this delegated task");
	await type("also write the lexer");
	await shown("the steer joining the run", "steer ▸ also write the lexer");
	await shown("the agent acting on the steer", "⚙ codex also write the lexer", 20_000);
	const e12 = await p12.done;
	const result12 = JSON.parse(e12.stdout || "{}");
	const childResult12 = readJson(path.join(childDir12, "result.json"));
	const lockAtDelivery = (await inspectRun(run12)).children[0].lock;
	check("the pane shows the delegated task, its model, and live tool activity, and starts it without a key press", () => {
		assert.match(startScreen, /Pirex child agent c-[0-9a-f]{10}/);
		assert.ok(startScreen.includes("pirex-offline/coder-small"), "the child model is shown");
		assert.ok(startScreen.includes("task (from parent) ▸ build the parser [slow:5000]"), "the actual task is shown");
		assert.ok(startScreen.includes("│ turn.started"), "Codex's live progress is shown");
		assert.equal(callsBeforeTyping, 1, "Codex was already running before any key was sent");
		assert.equal(resultBeforeSteer, undefined, "the child was still working when the operator typed");
	});
	check("keyboard steering reaches the same active conversation and the parent receives the steered outcome", () => {
		assert.equal(e12.code, 0, e12.stderr);
		const calls = codexCalls(log12);
		assert.equal(calls.length, 2, "the task's Codex call, then the steer's");
		assert.equal(calls[1].prompt.trim(), "also write the lexer");
		assert.equal(childResult12.status, "done");
		assert.match(childResult12.answer, /after steering \("also write the lexer"\): codex completed: Wrote pirex-fixture\/also-write-the-lexer\.txt/);
		assert.match(result12.answer, /after steering \("also write the lexer"\): codex completed: Wrote pirex-fixture\/also-write-the-lexer\.txt/);
		assert.ok(fs.existsSync(path.join(workspace, "pirex-fixture", "also-write-the-lexer.txt")));
		assert.equal(lockAtDelivery.held, true, "the parent got the result while the child's conversation stayed open");
	});

	// After delivery the child stays at its prompt: a further turn of the same conversation.
	await shown("the result delivery note", "result delivered to the parent");
	await type("add a readme");
	await shown("the follow-up turn's answer", "codex completed: Wrote pirex-fixture/add-a-readme.txt");
	const view12 = await inspectRun(run12);
	check("after delivery the operator keeps talking to the same child conversation", () => {
		assert.equal(codexCalls(log12).length, 3);
		assert.equal(view12.children[0].store.userInputs, 2, "the delegated task and the follow-up");
		assert.equal(view12.children[0].store.steers, 1);
		assert.deepEqual(readJson(path.join(childDir12, "result.json")), childResult12, "the delivered result is unchanged");
		assert.equal(view12.children[0].launches.length, 1);
	});

	// /exit leaves for a real shell in the workspace; the pane stays usable.
	await type("/exit");
	const exit12 = await waitFor("the worker's exit record", () => readJson(path.join(childDir12, "launch-1.exit.json")));
	await shown("the shell handover", "[pirex] worker exited (code 0)");
	await sleep(1500); // let the login shell draw its prompt
	await type("pwd > shell-pwd.txt");
	const shellPwd = await waitFor("the shell command's output file", () => {
		const file = path.join(workspace, "shell-pwd.txt");
		return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : undefined;
	});
	const proc12 = await rex.blockProcess(sessionId, pane12);
	check("/exit ends the worker (exit record 0) and leaves a usable shell in the child's workspace", () => {
		assert.equal(exit12.code, 0);
		assert.equal(fs.realpathSync(shellPwd), fs.realpathSync(workspace));
		assert.equal(proc12.state, "running");
		assert.notEqual(proc12.detail?.foreground?.name, "node", "the pane's foreground program is the shell");
	});
	fs.rmSync(path.join(workspace, "shell-pwd.txt"), { force: true });

	// From that shell, re-enter the same conversation.
	await type(`${PIREX} attach ${run12} --child ${childId12}`);
	await shown("the re-attached conversation", "already has its result (done)");
	await type("/exit");
	await waitFor("the re-attached worker to leave", async () => ((await inspectRun(run12, { rexStatus: false })).children[0].lock.held ? undefined : true));
	check("pirex attach reopens the child's conversation from its shell", () => {
		assert.equal(codexCalls(log12).length, 3, "attaching ran nothing");
	});

	// ── Scenario 12: --close-worker-panes closes the pane when the operator leaves ───────────────────────────────────
	console.log("\nScenario 12: --close-worker-panes");
	const s13 = path.join(tmp, "s13");
	const log13 = path.join(tmp, "s13-codex.jsonl");
	const r13 = await pirex(["run", ...baseArgs(s13), ...fixtureArgs(log13), "--close-worker-panes", "delegate: sort the imports", "--json"]);
	const childDir13 = onlyChildDir(onlyRun(s13));
	const pane13 = readJson(path.join(childDir13, "child.json")).launches[0].blockId;
	const before13 = await rex.blockProcess(sessionId, pane13);
	await rex.send(sessionId, pane13, "/exit");
	await rex.sendKey(sessionId, pane13, "enter");
	const closed13 = await waitFor("the pane to close", async () => {
		const proc = await rex.blockProcess(sessionId, pane13);
		return proc.state === "gone" || proc.state === "exited" ? proc : undefined;
	});
	check("with --close-worker-panes the result is delivered first, and /exit closes the pane instead of opening a shell", () => {
		assert.equal(r13.code, 0, r13.stderr);
		assert.match(JSON.parse(r13.stdout).answer, /codex completed: Wrote pirex-fixture\/sort-the-imports\.txt/);
		assert.equal(before13.state, "running", "the child stayed interactive after delivery");
		assert.ok(["gone", "exited"].includes(closed13.state));
		assert.equal(readJson(path.join(childDir13, "launch-1.exit.json")).code, 0);
	});

	// ── Scenario 13: plain `pirex` on a terminal is the interactive parent; its children open beside it ─────────────
	console.log("\nScenario 13: plain `pirex` in a Rex pane");
	const s14 = path.join(tmp, "s14");
	const log14 = path.join(tmp, "s14-codex.jsonl");
	const { blockId: pane14 } = await rex.runInSession(
		sessionId,
		[process.execPath, PIREX, "--workspace", workspace, "--state-dir", s14, "--model", "pirex-offline/planner", "--child-model", "coder-small", ...fixtureArgs(log14)],
		{ cwd: workspace, label: "pirex interactive parent", env: { PIREX_TEST_HOOKS: "" } },
	);
	const screen14 = async () => (await rex.capture(sessionId, pane14)).replace(/\n/g, "");
	const shown14 = (what, text) => waitFor(`the parent pane to show ${what}`, async () => ((await screen14()).includes(text) ? true : undefined));
	await shown14("its prompt", "Describe the work");
	await rex.send(sessionId, pane14, "delegate: write the changelog entry");
	await rex.sendKey(sessionId, pane14, "enter");
	await shown14("the delegated child's answer", "Delegation summary (1 delegated)");
	const run14 = onlyRun(s14);
	const view14 = await inspectRun(run14);
	await rex.send(sessionId, pane14, "/exit");
	await rex.sendKey(sessionId, pane14, "enter");
	const closed14 = await waitFor("the parent pane to close", async () => {
		const proc = await rex.blockProcess(sessionId, pane14);
		return proc.state === "gone" || proc.state === "exited" ? proc : undefined;
	});
	check("plain `pirex` takes the first typed line as the run's task, delegates into the caller's Rex session, and records the answer", () => {
		assert.equal(view14.run.task, "delegate: write the changelog entry");
		assert.equal(view14.run.rex.sessionId, sessionId, "children open in the session holding the caller's pane");
		assert.equal(view14.run.rex.created, false);
		assert.equal(readJson(path.join(run14, "result.json")).status, "done");
		assert.equal(view14.children.length, 1);
		assert.equal(view14.children[0].launches[0].sessionId, sessionId);
		assert.equal(codexCalls(log14).length, 1);
		assert.ok(["gone", "exited"].includes(closed14.state), "/exit leaves the parent");
	});

	// ── inspect CLI ────────────────────────────────────────────────────────────────────────────────────────────────
	const i1 = await pirex(["inspect", run1]);
	check("pirex inspect prints the run", () => {
		assert.equal(i1.code, 0, i1.stderr);
		assert.match(i1.stdout, /Children \(2\)/);
		assert.match(i1.stdout, /pirex-offline\/coder-large/);
	});
} finally {
	await upstream?.close();
	if (keep) {
		console.log(`\nKept Rex session ${sessionId} and ${tmp}`);
	} else {
		await rex.killSession(sessionId).catch((error) => console.log(`could not kill ${sessionId}: ${error.message}`));
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
