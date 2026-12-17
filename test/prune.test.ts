// Run-state hygiene: `pirex prune`, the state directory's git exclude entry, and diagnostic log rotation.
import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import type { ChildManifest, ChildResult, ParentResult, RunManifest } from "../src/domain.ts";
import { appendLog, writeJsonAtomic } from "../src/fsutil.ts";
import { excludeStateDir } from "../src/git-exclude.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import { parseAge, pruneRuns } from "../src/prune.ts";
import { PIREX_COMMAND } from "../src/pane.ts";

const [pirex, ...pirexArgs] = PIREX_COMMAND;
const DAY = 86_400_000;
let tmp = "";
beforeAll(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pirex-prune-")));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
const fresh = (name: string): string => {
	const dir = path.join(tmp, `${name}-${++counter}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
};

type Shape = {
	result?: boolean;
	children?: { result?: boolean; delivered?: boolean }[];
	task?: string | null;
	ageDays?: number;
};

/** A run on disk, shaped as `shape`, with every file `ageDays` old. */
function makeRun(
	stateDir: string,
	runId: string,
	{ result = true, children = [], task = "a task", ageDays = 60 }: Shape = {},
): string {
	const runDir = path.join(stateDir, "runs", runId);
	const paths = runPaths(runDir);
	const run: RunManifest = {
		runId,
		createdAt: new Date(Date.now() - ageDays * DAY).toISOString(),
		workspace: stateDir,
		task,
		agent: "codex",
		childAgent: null,
		access: "full",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(paths.manifest, run);
	fs.mkdirSync(paths.children, { recursive: true });
	if (task)
		fs.writeFileSync(
			paths.transcript,
			`${JSON.stringify({ at: run.createdAt, kind: "task", text: task })}\n${JSON.stringify({ at: run.createdAt, kind: "idle" })}\n`,
		);
	fs.mkdirSync(path.join(runDir, "attachments"), { recursive: true });
	fs.writeFileSync(path.join(runDir, "attachments", "abc-shot.png"), Buffer.alloc(4096));
	if (result) {
		const parentResult: ParentResult = { runId, finishedAt: run.createdAt, status: "done", answer: "ok", reason: null };
		writeJsonAtomic(paths.result, parentResult);
	}
	children.forEach((shape, i) => {
		const childId = `c-${runId}-${i}`;
		const cp = childPaths(runDir, childId);
		const child: ChildManifest = {
			childId,
			runId,
			workspace: stateDir,
			agent: "codex",
			task: "sub",
			createdAt: run.createdAt,
			launches: [],
		};
		writeJsonAtomic(cp.manifest, child);
		fs.writeFileSync(cp.log, "log\n");
		if (shape.result ?? true) {
			const childResult: ChildResult = {
				childId,
				agent: "codex",
				model: null,
				finishedAt: run.createdAt,
				launch: 1,
				status: "done",
				answer: "ok",
				reason: null,
				interrupted: false,
			};
			writeJsonAtomic(cp.result, childResult);
		}
		if (shape.delivered ?? true) writeJsonAtomic(cp.delivered, { at: run.createdAt, status: "done" });
	});
	age(runDir, ageDays);
	return runDir;
}

/** Set every file under `dir` (and `dir`) to `days` old. */
function age(dir: string, days: number): void {
	const when = new Date(Date.now() - days * DAY);
	const walk = (target: string): void => {
		if (fs.statSync(target).isDirectory()) for (const name of fs.readdirSync(target)) walk(path.join(target, name));
		fs.utimesSync(target, when, when);
	};
	walk(dir);
}

test("ages parse in seconds, minutes, hours, days and weeks", () => {
	assert.equal(parseAge("30d"), 30 * DAY);
	assert.equal(parseAge("12h"), 12 * 3_600_000);
	assert.equal(parseAge("90m"), 90 * 60_000);
	assert.equal(parseAge("2w"), 14 * DAY);
	assert.equal(parseAge("0d"), 0);
	for (const bad of ["30", "d", "-1d", "1.5d", "30 days", ""]) assert.equal(parseAge(bad), undefined, bad);
});

test("prune deletes old finished runs and keeps recent, unfinished and never-ended ones", async () => {
	const state = fresh("state");
	const done = makeRun(state, "r-done", { children: [{}, {}] });
	const empty = makeRun(state, "r-empty", { result: false, task: null });
	const recent = makeRun(state, "r-recent", { ageDays: 2 });
	const noResult = makeRun(state, "r-noresult", { result: false });
	const undelivered = makeRun(state, "r-undelivered", { children: [{}, { delivered: false }] });
	const working = makeRun(state, "r-working", { children: [{ result: false, delivered: false }] });
	const cutOff = makeRun(state, "r-cutoff");
	fs.appendFileSync(runPaths(cutOff).transcript, `${JSON.stringify({ at: "x", kind: "busy" })}\n`);
	age(cutOff, 60);

	const report = await Effect.runPromise(pruneRuns(state, { olderThan: "30d" }));
	assert.deepEqual(report.deleted.map(run => run.runId).sort(), ["r-done", "r-empty"]);
	assert.ok(report.deleted.every(run => run.bytes > 0));
	assert.equal(fs.existsSync(done), false);
	assert.equal(fs.existsSync(empty), false);
	for (const dir of [recent, noResult, undelivered, working, cutOff])
		assert.ok(fs.existsSync(path.join(dir, "run.json")), dir);
	const kept = Object.fromEntries(report.kept.map(run => [run.runId, run]));
	assert.equal(kept["r-recent"]?.reason, "recent");
	assert.equal(kept["r-noresult"]?.reason, "unfinished");
	assert.equal(kept["r-undelivered"]?.reason, "unfinished");
	assert.match(kept["r-undelivered"]?.detail ?? "", /c-r-undelivered-1/);
	assert.equal(kept["r-working"]?.reason, "unfinished");
	assert.equal(kept["r-cutoff"]?.reason, "unfinished");
	assert.equal(fs.existsSync(path.join(state, ".pruning")), false);

	// Recent activity in a child (a person kept talking to it) keeps an old run.
	const talked = makeRun(state, "r-talked", { children: [{}] });
	fs.appendFileSync(childPaths(talked, "c-r-talked-0").transcript, "{}\n");
	assert.equal((await Effect.runPromise(pruneRuns(state, { olderThan: "30d" }))).deleted.length, 0);
	assert.equal(
		(await Effect.runPromise(pruneRuns(state, { olderThan: "0d" }))).deleted.map(run => run.runId).join(),
		"r-recent,r-talked",
	);
});

test("activity between the first look and taking the locks keeps the run: the cutoff is checked again under them", async () => {
	const state = fresh("state");
	const runDir = makeRun(state, "r-used", { children: [{}] });
	const report = await Effect.runPromise(
		pruneRuns(state, {
			olderThan: "30d",
			// Someone opens the run and talks to its child just before prune locks it.
			beforeLocks: dir => fs.appendFileSync(childPaths(dir, "c-r-used-0").transcript, "{}\n"),
		}),
	);
	assert.deepEqual(report.deleted, []);
	assert.equal(report.kept[0]?.reason, "recent");
	assert.ok(Date.parse(report.kept[0]?.lastActivity ?? "") > Date.now() - DAY, "reports the new activity");
	assert.ok(fs.existsSync(path.join(runDir, "run.json")));
});

const find = (...args: string[]): string => {
	const result = Bun.spawnSync(["find", ...args], { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`find ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString();
};

test("--dry-run reports what it would delete and deletes nothing", async () => {
	const state = fresh("state");
	const done = makeRun(state, "r-done", { children: [{}] });
	makeRun(state, "r-open", { result: false });
	const before = find(state);
	const report = await Effect.runPromise(pruneRuns(state, { olderThan: "30d", dryRun: true }));
	assert.equal(report.dryRun, true);
	assert.deepEqual(
		report.deleted.map(run => run.runId),
		["r-done"],
	);
	assert.deepEqual(
		report.kept.map(run => run.reason),
		["unfinished"],
	);
	assert.equal(find(state), before);
	assert.ok(fs.existsSync(done));
});

test("prune never touches a run whose parent or worker lock is held", async () => {
	const state = fresh("state");
	const parentHeld = makeRun(state, "r-parent", { children: [{}] });
	const workerHeld = makeRun(state, "r-worker", { children: [{}, {}] });
	// Locks held by another process, as a real parent or worker would hold them.
	const holder = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { acquireStoreLock } from ${JSON.stringify(new URL("../src/lock.ts", import.meta.url).href)};
			 globalThis.locks = [
			   acquireStoreLock(process.argv[1], { role: "parent" }),
			   acquireStoreLock(process.argv[2], { role: "worker" }),
			 ];
			 console.log("held");
			 setInterval(() => {}, 1000);`,
			runPaths(parentHeld).lock,
			childPaths(workerHeld, "c-r-worker-1").lock,
		],
		{ stdin: "ignore", stdout: "pipe", stderr: "inherit" },
	);
	try {
		const reader = holder.stdout.getReader();
		const decoder = new TextDecoder();
		let out = "";
		while (!out.includes("held")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`lock holder exited ${await holder.exited}`);
			out += decoder.decode(value, { stream: true });
		}
		reader.releaseLock();
		const snapshot = find(state, "-type", "f");
		for (const dryRun of [true, false]) {
			const report = await Effect.runPromise(pruneRuns(state, { olderThan: "30d", dryRun }));
			assert.equal(report.deleted.length, 0);
			const kept = Object.fromEntries(report.kept.map(run => [run.runId, run]));
			assert.equal(kept["r-parent"]?.reason, "locked");
			assert.match(kept["r-parent"]?.detail ?? "", /the parent lock is held by parent pid \d+/);
			assert.equal(kept["r-worker"]?.reason, "locked");
			assert.match(kept["r-worker"]?.detail ?? "", /child c-r-worker-1's worker lock is held by worker pid/);
		}
		assert.equal(find(state, "-type", "f"), snapshot);
	} finally {
		holder.kill("SIGKILL");
		await holder.exited;
	}
	// Released by the kernel with the holder: now both go.
	assert.deepEqual(
		(await Effect.runPromise(pruneRuns(state, { olderThan: "30d" }))).deleted.map(run => run.runId),
		["r-parent", "r-worker"],
	);
});

test("`pirex prune` on the command line: --json, --dry-run, and a bad --older-than", () => {
	const state = fresh("state");
	makeRun(state, "r-done");
	const run = (...args: string[]): string => {
		const result = Bun.spawnSync([pirex, ...pirexArgs, "prune", "--state-dir", state, ...args], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== 0) throw new Error(`pirex prune failed (${result.exitCode}): ${result.stderr.toString()}`);
		return result.stdout.toString();
	};
	assert.match(run("--dry-run"), /^Would delete 1 run \([\d.]+ KB\) last active before .*\n {2}r-done {2}/);
	const report = JSON.parse(run("--json", "--older-than", "1w")) as { deleted: { runId: string }[]; dryRun: boolean };
	assert.equal(report.dryRun, false);
	assert.deepEqual(
		report.deleted.map(r => r.runId),
		["r-done"],
	);
	assert.match(run(), /^No finished runs last active before/);
	const bad = Bun.spawnSync([pirex, ...pirexArgs, "prune", "--state-dir", state, "--older-than", "soon"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	assert.equal(bad.exitCode, 2);
});

const git = (cwd: string, ...args: string[]): string => {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString();
};

test("a fresh git workspace gets the state directory in .git/info/exclude exactly once", () => {
	const repo = fresh("repo");
	git(repo, "init", "-q");
	const state = path.join(repo, ".pirex");
	fs.mkdirSync(path.join(state, "runs", "r1"), { recursive: true });
	fs.writeFileSync(path.join(state, "runs", "r1", "run.json"), "{}");
	assert.equal(excludeStateDir(repo, state), "/.pirex/");
	assert.equal(excludeStateDir(repo, state), undefined);
	assert.equal(excludeStateDir(repo, state), undefined);
	const exclude = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
	assert.equal(exclude.split("\n").filter(line => line === "/.pirex/").length, 1);
	assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), "");
	assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false);
});

test("the exclude entry follows a workspace in a subdirectory, a custom state dir and a linked worktree", () => {
	const repo = fresh("repo");
	git(repo, "init", "-q");
	const sub = path.join(repo, "pkg", "app");
	fs.mkdirSync(path.join(sub, ".pirex"), { recursive: true });
	assert.equal(excludeStateDir(sub, path.join(sub, ".pirex")), "/pkg/app/.pirex/");
	fs.mkdirSync(path.join(repo, "state dir[1]"), { recursive: true });
	assert.equal(excludeStateDir(repo, path.join(repo, "state dir[1]")), "/state dir\\[1]/");
	fs.writeFileSync(path.join(repo, "state dir[1]", "x"), "");
	assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), "");

	// A linked worktree shares the main repository's info/exclude.
	git(repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
	const tree = path.join(tmp, `tree-${++counter}`);
	git(repo, "worktree", "add", "-q", tree);
	fs.mkdirSync(path.join(tree, "other-state"));
	assert.equal(excludeStateDir(tree, path.join(tree, "other-state")), "/other-state/");
	assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\/other-state\/$/m);
});

test("nothing is excluded when git already ignores it, it is outside the repo, or there is no repo", () => {
	const repo = fresh("repo");
	git(repo, "init", "-q");
	fs.writeFileSync(path.join(repo, ".gitignore"), ".pirex/\n");
	fs.mkdirSync(path.join(repo, ".pirex"));
	const exclude = path.join(repo, ".git", "info", "exclude");
	const original = fs.readFileSync(exclude, "utf8");
	assert.equal(excludeStateDir(repo, path.join(repo, ".pirex")), undefined);
	const outside = fresh("outside");
	assert.equal(excludeStateDir(repo, outside), undefined);
	assert.equal(fs.readFileSync(exclude, "utf8"), original);
	assert.equal(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), ".pirex/\n");

	// Re-included by the user's .gitignore: listed once, never again.
	fs.writeFileSync(path.join(repo, ".gitignore"), "!/.pirex/\n");
	fs.mkdirSync(path.join(repo, ".pirex", "runs"), { recursive: true });
	excludeStateDir(repo, path.join(repo, ".pirex"));
	excludeStateDir(repo, path.join(repo, ".pirex"));
	assert.equal(
		fs
			.readFileSync(exclude, "utf8")
			.split("\n")
			.filter(line => line === "/.pirex/").length,
		1,
	);

	const plain = fresh("plain");
	fs.mkdirSync(path.join(plain, ".pirex"));
	assert.equal(excludeStateDir(plain, path.join(plain, ".pirex")), undefined);
});

test("diagnostic logs rotate past the limit, keeping one previous file", () => {
	const dir = fresh("logs");
	const log = path.join(dir, "worker.log");
	const line = `${"x".repeat(99)}\n`;
	for (let i = 0; i < 25; i++) appendLog(log, line, 1000);
	// 25 lines of 100 bytes with a 1000-byte limit: two rotations, the second replacing the first's file.
	assert.equal(fs.statSync(log).size, 500);
	assert.equal(fs.statSync(`${log}.1`).size, 1000);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["worker.log", "worker.log.1"]);
	appendLog(path.join(dir, "new", "parent.log"), "first\n", 1000);
	assert.equal(fs.readFileSync(path.join(dir, "new", "parent.log"), "utf8"), "first\n");
});
