#!/usr/bin/env node
// Offline end-to-end acceptance for Pirex, with the real Pi Durable runtime, real SQLite stores, and real Rex
// processes. Model responses come from the deterministic `pirex-offline` provider. The coding CLI is the installed
// Codex pointed at a local fake upstream (scenario 1, when `codex` is installed) and the fixture CLI elsewhere.
//
//   node test/acceptance.mjs [--keep]
//
// It creates its own Rex session ("pirex-acceptance-<time>"), passes it explicitly to every run, and kills it at the
// end unless --keep is given. Nothing else in Rex is touched.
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

function pirex(args, { env } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [PIREX, ...args], { env: { ...process.env, ...env } });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function pirexBackground(args) {
	const child = spawn(process.execPath, [PIREX, ...args], { stdio: ["ignore", "pipe", "pipe"] });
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
	check("workers ran as Rex blocks in the explicit session, without taking focus", () => {
		for (const child of [small, large]) {
			const blockId = child.launches[0].blockId;
			const block = blocks.find((b) => b.block_id === blockId);
			assert.ok(block, `block ${blockId} in ${sessionId}`);
			assert.equal(block.label, `pirex ${child.childId}`);
			assert.equal(child.launches[0].sessionId, sessionId);
			assert.equal(child.rex.state, "exited");
			assert.equal(child.rex.exitCode, 0);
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
	const p3 = pirexBackground(["run", ...baseArgs(s3), ...fixtureArgs(log3), "delegate: migrate the schema [slow:60000]"]);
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
	process.kill(workerPid, "SIGKILL");
	process.kill(codexPid, "SIGKILL"); // the orphan a killed worker leaves behind
	const e3 = await p3.done;
	const view3 = await inspectRun(run3);
	const [child3] = view3.children;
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
	process.kill(codexCalls(log4)[0].pid, "SIGKILL");
	const e4 = await p4.done;
	const view4 = await inspectRun(run4);
	check("worker_missing is delivered to the parent instead of a silent retry", () => {
		assert.equal(e4.code, 0, e4.stderr);
		assert.equal(view4.children[0].launches.length, 1);
		assert.equal(view4.parent.store.doc.children[view4.children[0].childId].status, "worker_missing");
		assert.match(readJson(path.join(run4, "result.json")).answer, /has no worker: no result after 1 worker launch/);
	});

	// ── Scenario 5: explicit cancellation stops the child and its Codex process ─────────────────────────────────────
	console.log("\nScenario 5: pirex cancel");
	const s5 = path.join(tmp, "s5");
	const log5 = path.join(tmp, "s5-codex.jsonl");
	const p5 = pirexBackground(["run", ...baseArgs(s5), ...fixtureArgs(log5), "delegate: wait forever [hang]"]);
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
		assert.match(readJson(path.join(run5, "result.json")).answer, /ended cancelled/);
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
