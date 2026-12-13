// Versioned records (migrate.ts) against real run directories written by an earlier Pirex (test/fixtures/runs/):
// they still open with `inspect`, `list` and `resume`, also once a (hypothetical) newer version adds an upgrade, and a
// record from a newer Pirex is refused.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "../src/domain.js";
import { readJson, writeJsonAtomic } from "../src/fsutil.js";
import { formatInspection, inspectRun, listRuns } from "../src/inspect.js";
import { childPaths, runPaths } from "../src/layout.js";
import { acquireStoreLock } from "../src/lock.js";
import {
	currentVersion,
	NewerRecordError,
	readVersioned,
	readVersionedLenient,
	requireVersioned,
	VERSIONED,
} from "../src/migrate.js";
import { driveParent } from "../src/parent.js";
import { PIREX_COMMAND } from "../src/pane.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/runs/", import.meta.url));
const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
const [pirex, ...pirexArgs] = PIREX_COMMAND;
const NEWER = /this run was written by a newer Pirex/;

const FINISHED = { fixture: "v2-finished", runId: "r20261212030452-3b18", childId: "c-2d629a1be6" };
const INTERRUPTED = { fixture: "v2-interrupted", runId: "r20261212030459-d588" };

let tmp = "";
let count = 0;
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-migrate-"));
	const agents = path.join(tmp, "agents.json");
	writeJsonAtomic(agents, { agents: { fake: { command: process.execPath, args: [FAKE_ACP] } } });
	process.env["PIREX_AGENTS_FILE"] = agents;
	delete process.env["PIREX_TEST_HOOKS"];
});
afterAll(() => {
	delete process.env["PIREX_AGENTS_FILE"];
	fs.rmSync(tmp, { recursive: true, force: true });
});
// Hypothetical upgrades pushed by a test never outlive it.
afterEach(() => {
	for (const record of Object.values(VERSIONED)) record.upgrades.length = 0;
});

/** A fresh workspace holding copies of the fixture runs, their workspace paths pointing at it. */
function workspace(): { ws: string; stateDir: string; runDir: (run: { runId: string }) => string } {
	const ws = path.join(tmp, `ws-${++count}`);
	const runs = path.join(ws, ".pirex", "runs");
	for (const { fixture, runId } of [FINISHED, INTERRUPTED]) {
		fs.cpSync(path.join(FIXTURES, fixture), path.join(runs, runId), { recursive: true });
	}
	for (const file of fs.readdirSync(runs, { recursive: true, encoding: "utf8" })) {
		const full = path.join(runs, file);
		if (!/\.jsonl?$/.test(file)) continue;
		const text = fs.readFileSync(full, "utf8");
		fs.writeFileSync(full, text.replaceAll("@WORKSPACE@", JSON.stringify(ws).slice(1, -1)));
	}
	return { ws, stateDir: path.join(ws, ".pirex"), runDir: ({ runId }) => path.join(runs, runId) };
}

/** Every file of a directory with its contents, to show that something left them alone. */
const snapshot = (dir: string): Map<string, string> =>
	new Map(
		fs
			.readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter(file => fs.statSync(path.join(dir, file)).isFile())
			.map(file => [file, fs.readFileSync(path.join(dir, file), "utf8")]),
	);

const quiet = (): void => {};
/** A field the current schema does not know (records are open). */
const extra = (record: object | null | undefined, name: string): unknown =>
	record ? Object.entries(record).find(([key]) => key === name)?.[1] : undefined;

test("v2 runs written by an earlier Pirex open with inspect, list and resume", async () => {
	const { stateDir, runDir } = workspace();
	const finished = runDir(FINISHED);
	const before = snapshot(finished);

	const view = await inspectRun(finished, { rexStatus: false });
	assert.equal(view.run.version, 2);
	assert.equal(view.parent.result?.status, "done");
	assert.equal(view.parent.session?.version, 2, "a record without a version is read as the first version");
	const [child] = view.children;
	assert.equal(child?.childId, FINISHED.childId);
	assert.equal(child?.result?.status, "done");
	assert.equal(child?.result?.answer, "done: create alpha");
	assert.equal(child?.delivered, true);
	assert.match(formatInspection(view), /result {5}done: parent saw: done: create alpha/);
	assert.deepEqual(snapshot(finished), before, "inspect is read-only");

	assert.deepEqual(
		listRuns(stateDir, "").map(({ runId, status }) => [runId, status]),
		[
			[INTERRUPTED.runId, "open"],
			[FINISHED.runId, "done"],
		],
	);

	// The interrupted run was cut off mid-turn: resume reopens its session and carries on.
	const interrupted = runDir(INTERRUPTED);
	const sessionId = requireVersioned(VERSIONED.session, runPaths(interrupted).session).sessionId;
	const result = await driveParent(interrupted, { log: quiet });
	assert.equal(result.status, "done");
	assert.equal(result.version, currentVersion(VERSIONED.parentResult));
	const session = requireVersioned(VERSIONED.session, runPaths(interrupted).session);
	assert.equal(session.sessionId, sessionId, "the parent's session was reopened");
	assert.equal(session.version, currentVersion(VERSIONED.session));
	// A finished run is not reopened.
	assert.equal((await driveParent(finished, { log: quiet })).answer, "parent saw: done: create alpha");
});

test("a hypothetical v3 upgrade carries the v2 runs through inspect, list and resume", async () => {
	const { stateDir, runDir } = workspace();
	// v3 groups the run's limits; a v3 child result notes the Pirex that recorded it.
	VERSIONED.run.upgrades.push(run => ({ ...run, limits: { workerLaunches: run["maxWorkerLaunches"] ?? null } }));
	VERSIONED.childResult.upgrades.push(result => ({ ...result, recordedBy: "pirex v2" }));
	assert.equal(currentVersion(VERSIONED.run), 3);
	const finished = runDir(FINISHED);
	const interrupted = runDir(INTERRUPTED);
	const before = snapshot(finished);

	const view = await inspectRun(finished, { rexStatus: false });
	assert.equal(view.run.version, 3);
	assert.deepEqual(extra(view.run, "limits"), { workerLaunches: 2 });
	assert.equal(view.children[0]?.result?.version, 3);
	assert.equal(extra(view.children[0]?.result, "recordedBy"), "pirex v2");
	assert.equal(view.children[0]?.result?.status, "done");
	assert.deepEqual(snapshot(finished), before, "without the lock nothing is rewritten");

	assert.deepEqual(
		listRuns(stateDir, "alpha").map(({ runId, status }) => [runId, status]),
		[[FINISHED.runId, "done"]],
	);

	// Resume holds the parent's lock, so it upgrades the run's own records on disk.
	const result = await driveParent(interrupted, { log: quiet });
	assert.equal(result.status, "done");
	const onDisk = readJson(runPaths(interrupted).manifest) as JsonObject;
	assert.equal(onDisk["version"], 3);
	assert.deepEqual(onDisk["limits"], { workerLaunches: 2 });
	assert.equal(onDisk["runId"], INTERRUPTED.runId);

	// The same Pirex without the upgrade (an older one) refuses the upgraded run, and lists it as newer.
	VERSIONED.run.upgrades.length = 0;
	await assert.rejects(inspectRun(interrupted, { rexStatus: false }), NEWER);
	assert.deepEqual(
		listRuns(stateDir, "").map(({ runId, status }) => [runId, status]),
		[
			[INTERRUPTED.runId, "newer"],
			[FINISHED.runId, "done"],
		],
	);
});

test("a record from a newer Pirex is refused by inspect, resume and list", async () => {
	const { stateDir, runDir } = workspace();
	const interrupted = runDir(INTERRUPTED);
	const manifest = runPaths(interrupted).manifest;
	writeJsonAtomic(manifest, { ...(readJson(manifest) as JsonObject), version: 99, renamed: "fields" });
	const before = snapshot(interrupted);

	await assert.rejects(inspectRun(interrupted, { rexStatus: false }), NEWER);
	await assert.rejects(driveParent(interrupted, { log: quiet }), NEWER);
	assert.throws(
		() => requireVersioned(VERSIONED.run, manifest),
		(error: unknown) => {
			assert.ok(error instanceof NewerRecordError);
			assert.equal(error.version, 99);
			assert.match(error.message, /run manifest version 99; this Pirex reads up to version 2/);
			return true;
		},
	);
	assert.throws(() => readVersionedLenient(VERSIONED.run, manifest), NEWER, "lenient reads still refuse");
	assert.deepEqual(snapshot(interrupted), before, "nothing was rewritten");
	const listed = listRuns(stateDir, "").find(run => run.runId === INTERRUPTED.runId);
	assert.equal(listed?.status, "newer");
	assert.equal(listed?.task, "write the release notes [slow:30000]");

	// One newer record in an older run is enough.
	const finished = runDir(FINISHED);
	const result = childPaths(finished, FINISHED.childId).result;
	writeJsonAtomic(result, { ...(readJson(result) as JsonObject), version: 99 });
	await assert.rejects(inspectRun(finished, { rexStatus: false }), NEWER);

	// The command line says so, and fails.
	const cli = await new Promise<{ code: number | null; stderr: string }>(resolve => {
		const child = spawn(pirex, [...pirexArgs, "resume", interrupted], { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("close", code => resolve({ code, stderr }));
	});
	assert.equal(cli.code, 1, cli.stderr);
	assert.match(cli.stderr, NEWER);
});

test("readVersioned upgrades in order, validates, and rewrites only under a held lock", () => {
	const dir = path.join(tmp, "unit");
	const file = path.join(dir, "result.json");
	const lockBase = path.join(dir, "parent");
	const v2 = { runId: "r1", finishedAt: "2026-01-01T00:00:00Z", status: "done", answer: "ok", reason: null };
	writeJsonAtomic(file, v2);

	const steps: number[] = [];
	VERSIONED.parentResult.upgrades.push(
		record => (steps.push(record["version"] as number), { ...record, answer: `${String(record["answer"])} (v3)` }),
		record => (steps.push(record["version"] as number), { ...record, answer: `${String(record["answer"])} (v4)` }),
	);
	const upgraded = readVersioned(VERSIONED.parentResult, file);
	assert.deepEqual(steps, [2, 3], "each upgrade sees the version it upgrades from");
	assert.equal(upgraded?.version, 4);
	assert.equal(upgraded?.answer, "ok (v3) (v4)");
	assert.deepEqual(readJson(file), v2, "no lock: the file is left alone");

	const lock = acquireStoreLock(lockBase, { role: "parent" });
	try {
		readVersioned(VERSIONED.parentResult, file, { lock });
	} finally {
		lock.release();
	}
	assert.deepEqual(readJson(file), { ...v2, version: 4, answer: "ok (v3) (v4)" }, "under the lock: rewritten");
	steps.length = 0;
	assert.equal(readVersioned(VERSIONED.parentResult, file)?.answer, "ok (v3) (v4)");
	assert.deepEqual(steps, [], "a current record is not upgraded again");

	// An upgrade that produces an invalid record is an error naming the file and the version it came from.
	VERSIONED.parentResult.upgrades.push(record => ({ ...record, status: 42 }));
	assert.throws(
		() => readVersioned(VERSIONED.parentResult, file),
		/result\.json is not a valid run result \(upgraded from version 4\): \/status/,
	);
	VERSIONED.parentResult.upgrades.length = 0;

	for (const [version, message] of [
		[1, /older than this Pirex reads \(2 to 2\)/],
		["2", /\/version must be a positive integer/],
		[2.5, /\/version must be a positive integer/],
	] as const) {
		writeJsonAtomic(file, { ...v2, version });
		assert.throws(() => readVersioned(VERSIONED.parentResult, file), message);
	}
	writeJsonAtomic(file, ["not", "a", "record"]);
	assert.throws(() => readVersioned(VERSIONED.parentResult, file), /not a JSON object/);
	assert.equal(readVersionedLenient(VERSIONED.parentResult, file), undefined);
	assert.equal(readVersioned(VERSIONED.parentResult, path.join(dir, "missing.json")), undefined);
});
