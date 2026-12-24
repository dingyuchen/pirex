// The saved threads /resume offers: this workspace's runs from their files alone, most recently active first, with
// runs that never got a task left out, the current one and locked ones marked, and a plain word filter.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";
import type { RunManifest } from "@/domain.ts";
import { writeJsonAtomic } from "@/fsutil.ts";
import { ago, filterThreads, unavailable, workspaceThreads } from "@/history.ts";
import { runPaths } from "@/layout.ts";
import { acquireStoreLock } from "@/lock.ts";
import { linkDir } from "./fixtures/platform.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-history-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeWait(file: string) {
	const at = new Date().toISOString();
	writeJsonAtomic(file, {
		since: at,
		resetsAt: at,
		resumeAt: at,
		agent: "fake",
		sessionId: "fake",
		failure: { kind: "usage_limit", message: "wait" },
	});
}

function writeRun(
	stateDir: string,
	id: string,
	fields: Partial<RunManifest> & { workspace: string },
	activeAt?: Date,
): string {
	const run: RunManifest = {
		runId: id,
		createdAt: "2026-01-01T00:00:00.000Z",
		task: `Task ${id}`,
		agent: "codex",
		childAgent: null,
		access: "full",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: false,
		...fields,
	};
	const dir = path.join(stateDir, "runs", id);
	writeJsonAtomic(path.join(dir, "run.json"), run);
	if (activeAt) {
		fs.writeFileSync(runPaths(dir).transcript, "");
		fs.utimesSync(runPaths(dir).transcript, activeAt, activeAt);
	}
	return dir;
}

test("threads: this workspace only, most recently active first, empty runs left out except the current one", () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const state = path.join(workspace, ".pirex");
	writeRun(state, "old", { workspace, createdAt: "2026-01-01T00:00:00.000Z" }, new Date("2026-01-02T00:00:00Z"));
	writeRun(
		state,
		"busy",
		{ workspace, createdAt: "2025-06-01T00:00:00.000Z", task: "Fix the\n  flaky   test" },
		new Date("2026-03-01T00:00:00Z"),
	);
	writeRun(state, "fresh", { workspace, createdAt: "2026-02-01T00:00:00.000Z" });
	writeRun(state, "empty", { workspace, task: null });
	const current = writeRun(state, "here", { workspace, task: null, createdAt: "2025-01-01T00:00:00.000Z" });
	writeRun(state, "elsewhere", { workspace: path.join(tmp, "other") });
	writeJsonAtomic(runPaths(path.join(state, "runs", "old")).result, {
		runId: "old",
		finishedAt: "2026-01-02T00:00:00.000Z",
		status: "done",
		answer: "ok",
		reason: null,
	});
	writeWait(runPaths(path.join(state, "runs", "fresh")).usageWait);

	const threads = workspaceThreads(state, workspace, { current, probe: () => false });
	assert.deepEqual(
		threads.map(t => t.runId),
		["busy", "fresh", "old", "here"],
	);
	assert.equal(threads[0]!.title, "Fix the flaky test", "one line");
	assert.equal(threads[0]!.activeAt, "2026-03-01T00:00:00.000Z", "last activity, not creation");
	assert.equal(threads.find(t => t.runId === "old")?.status, "done");
	assert.equal(threads.find(t => t.runId === "fresh")?.status, "waiting");
	const here = threads.find(t => t.runId === "here")!;
	assert.equal(here.current, true);
	assert.equal(here.title, "(no task yet)");
	assert.equal(unavailable(here), "This pane already shows that thread");
	assert.equal(workspaceThreads(state, workspace, { probe: () => false, limit: 2 }).length, 2);
	assert.deepEqual(workspaceThreads(path.join(tmp, "missing"), workspace), []);
});

test("threads: a later turn waiting for a usage reset shows as waiting, though an earlier turn left a result", () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const state = path.join(workspace, ".pirex");
	const dir = writeRun(state, "later", { workspace });
	writeJsonAtomic(runPaths(dir).result, {
		runId: "later",
		finishedAt: "2026-01-02T00:00:00.000Z",
		status: "done",
		answer: "first turn",
		reason: null,
	});
	fs.writeFileSync(runPaths(dir).usageWait, "{}");
	assert.equal(workspaceThreads(state, workspace, { probe: () => false })[0]?.status, "done");
	writeWait(runPaths(dir).usageWait);
	assert.equal(workspaceThreads(state, workspace, { probe: () => false })[0]?.status, "waiting");
});

test("threads: a thread another process holds is marked locked and cannot be opened", () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const state = path.join(workspace, ".pirex");
	const held = writeRun(state, "held", { workspace });
	writeRun(state, "free", { workspace });
	const lock = acquireStoreLock(runPaths(held).lock, { role: "parent" });
	try {
		const threads = workspaceThreads(state, workspace);
		const locked = threads.find(t => t.runId === "held")!;
		assert.equal(locked.locked, true);
		assert.match(unavailable(locked) ?? "", /open in another Pirex process/);
		assert.equal(threads.find(t => t.runId === "free")?.locked, false);
		assert.equal(unavailable(threads.find(t => t.runId === "free")!), undefined);
	} finally {
		lock.release();
	}
	assert.equal(workspaceThreads(state, workspace).find(t => t.runId === "held")?.locked, false, "released");
});

test("threads: a saved version field does not affect availability", () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const state = path.join(workspace, ".pirex");
	writeRun(state, "legacy", { workspace, version: 2 });
	const [thread] = workspaceThreads(state, workspace);
	assert.equal(thread?.runId, "legacy");
	assert.equal(unavailable(thread!), undefined);
});

test("filterThreads keeps recency order and matches every word in task, ID, agent or status", () => {
	const base = { runDir: "", createdAt: "", activeAt: "", current: false, locked: false };
	const threads = [
		{ ...base, runId: "r1", title: "Fix the login form", agent: "claude", status: "open" },
		{ ...base, runId: "r2", title: "Refactor login service", agent: "codex", status: "done" },
		{ ...base, runId: "r3", title: "Write docs", agent: "codex", status: "failed" },
	];
	assert.deepEqual(
		filterThreads(threads, "login").map(t => t.runId),
		["r1", "r2"],
	);
	assert.deepEqual(
		filterThreads(threads, "LOGIN codex").map(t => t.runId),
		["r2"],
	);
	assert.deepEqual(
		filterThreads(threads, "r3").map(t => t.runId),
		["r3"],
	);
	assert.deepEqual(filterThreads(threads, "  ").length, 3);
});

test("ago reads as a short relative time", () => {
	const now = Date.parse("2026-12-13T12:00:00Z");
	assert.equal(ago("2026-12-13T11:59:40Z", now), "just now");
	assert.equal(ago("2026-12-13T11:55:00Z", now), "5m ago");
	assert.equal(ago("2026-12-13T09:00:00Z", now), "3h ago");
	assert.equal(ago("2026-12-11T12:00:00Z", now), "2d ago");
	assert.equal(ago("2026-10-01T12:00:00Z", now), "2026-10-01");
	assert.equal(ago("nonsense", now), "");
});

test("threads: paths compare as the files they name, so a symlinked workspace or current run still matches", () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const link = path.join(tmp, `link-${path.basename(workspace)}`);
	linkDir(workspace, link);
	const state = path.join(workspace, ".pirex");
	writeRun(state, "linked", { workspace: link });
	writeRun(state, "real", { workspace: fs.realpathSync(workspace) });
	const current = path.join(link, ".pirex", "runs", "linked");
	for (const [here, from] of [
		[workspace, current],
		[link, path.join(fs.realpathSync(workspace), ".pirex", "runs", "linked")],
	] as const) {
		const threads = workspaceThreads(state, here, { current: from, probe: () => false });
		assert.deepEqual(threads.map(t => t.runId).sort(), ["linked", "real"]);
		assert.equal(threads.find(t => t.runId === "linked")?.current, true);
		assert.equal(threads.find(t => t.runId === "real")?.current, false);
	}
});
