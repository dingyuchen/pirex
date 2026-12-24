import { executePirex } from "./fixtures/execute.ts";
import { Effect, Fiber } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { checkToolPath } from "@/attachments.ts";
import { callerWorkspace, createChild, describeChild, listChildren } from "@/children.ts";
import type { Conversation } from "@/conversation.ts";
import { drainDisplays, postDisplay } from "@/display.ts";
import type { RunManifest } from "@/domain.ts";
import { attempt, Result } from "@/effect.ts";
import { realPath, writeJsonAtomic } from "@/fsutil.ts";
import { excludeStateDir } from "@/git-exclude.ts";
import { formatInspection, inspectRun } from "@/inspect.ts";
import { childPaths, runPaths } from "@/layout.ts";
import { activateLineageNode, buildLineageNodes } from "@/lineage.ts";
import { paneMcpServer } from "@/mcp.ts";
import { PARENT, readInbox, sendMessage } from "@/messages.ts";
import { ChildSupervisor, deliveryText, parseDelivery } from "@/parent.ts";
import { pruneRuns } from "@/prune.ts";
import { createWorktree, inspectWorktree, removeWorktree } from "@/worktree.ts";
import { redOverBlue } from "./fixtures/png.ts";
import { linkFile, removeDir, SHELL_PID } from "./fixtures/platform.ts";

function temporary() {
	const dir = realPath(fs.mkdtempSync(path.join(os.tmpdir(), "pirex-worktree-")));
	onTestFinished(() => removeDir(dir));
	return dir;
}

function git(dir: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", "-C", dir, ...args]);
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim();
}

function commit(dir: string, text: string) {
	fs.writeFileSync(path.join(dir, "file"), text);
	git(dir, "add", "file");
	git(dir, "commit", "-m", text);
	return git(dir, "rev-parse", "HEAD");
}

function fixture() {
	const root = temporary();
	const repo = path.join(root, "repo");
	const app = path.join(repo, "packages", "app");
	fs.mkdirSync(app, { recursive: true });
	git(repo, "init", "-b", "main");
	git(repo, "config", "user.name", "Pirex");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	const baseCommit = commit(app, "original");
	const stateDir = path.join(repo, ".pirex");
	const runDir = path.join(stateDir, "runs", "test");
	const run: RunManifest = {
		runId: "test",
		createdAt: new Date().toISOString(),
		workspace: repo,
		task: "test",
		agent: "codex",
		childAgent: null,
		access: "supervised",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	excludeStateDir(repo, stateDir);
	return { root, repo, app, stateDir, runDir, run, baseCommit };
}

test("a worktree requires a repository and a committed HEAD", async () => {
	const root = temporary();
	const create = () => Effect.runPromise(createWorktree(root, path.join(root, "checkout"), "test"));
	await assert.rejects(create, /Git repository with at least one commit/);
	git(root, "init");
	await assert.rejects(create, /Git repository with at least one commit/);
});

test("checkout starts clean at HEAD, counts pending work and preserves an unmerged branch", async () => {
	const { root, repo, app, baseCommit } = fixture();
	fs.writeFileSync(path.join(app, "file"), "local");
	const dir = path.join(root, "other checkout");
	const { worktree, workspace } = await Effect.runPromise(createWorktree(repo, dir, "topic"));
	assert.equal(workspace, dir);
	assert.deepEqual(worktree, { path: dir, branch: "topic", repoRoot: repo, baseCommit });
	assert.equal(fs.readFileSync(path.join(dir, "packages/app/file"), "utf8"), "original");
	assert.deepEqual(await Effect.runPromise(inspectWorktree(worktree)), {
		exists: true,
		branch: "topic",
		commitsAhead: 0,
		dirty: 0,
	});
	const tip = commit(dir, "new");
	fs.writeFileSync(path.join(dir, "file"), "dirty");
	fs.writeFileSync(path.join(dir, "untracked"), "new");
	assert.deepEqual(await Effect.runPromise(inspectWorktree(worktree)), {
		exists: true,
		branch: "topic",
		commitsAhead: 1,
		dirty: 2,
	});
	await Effect.runPromise(removeWorktree(worktree, { deleteBranchIfMerged: true }));
	assert.equal(git(repo, "rev-parse", "topic"), tip);
	assert.deepEqual(await Effect.runPromise(inspectWorktree(worktree)), { exists: false, commitsAhead: 0, dirty: 0 });
	await Effect.runPromise(removeWorktree(worktree));
});

test("subdirectory workspaces survive checkout and manual removal is recoverable", async () => {
	const { root, repo, app } = fixture();
	const dir = path.join(root, "checkout");
	const { worktree, workspace } = await Effect.runPromise(createWorktree(app, dir, "topic"));
	assert.equal(workspace, path.join(dir, "packages/app"));
	assert.equal(worktree.path, dir);
	fs.rmSync(path.join(dir, ".git"));
	assert.equal((await Effect.runPromise(inspectWorktree(worktree))).exists, false);
	fs.rmSync(dir, { recursive: true });
	await Effect.runPromise(removeWorktree(worktree, { deleteBranchIfMerged: true }));
	assert.equal(git(repo, "branch", "--list", "topic"), "");
	assert.ok(!path.normalize(git(repo, "worktree", "list")).includes(dir));
});

test("nested children share the caller's workspace or branch from its HEAD and import its files", async () => {
	const { repo, runDir, run, app } = fixture();
	run.workspace = app;
	const child = await Effect.runPromise(createChild(runDir, run, { task: "first", worktree: true }));
	assert.equal(child.worktree?.path, childPaths(runDir, child.childId).worktree);
	assert.equal(child.worktree?.branch, `pirex/${child.childId}`);
	const tip = commit(child.workspace, "from child");
	fs.writeFileSync(path.join(child.workspace, "note"), "attachment");
	const options = { parentId: child.childId, task: "nested", attachments: ["note"] };
	const shared = await Effect.runPromise(createChild(runDir, run, options));
	assert.equal(shared.workspace, child.workspace);
	assert.equal(shared.worktree, undefined);
	const nested = await Effect.runPromise(createChild(runDir, run, { ...options, worktree: true }));
	assert.equal(nested.worktree?.baseCommit, tip);
	assert.equal(nested.worktree?.repoRoot, child.worktree.path);
	assert.equal(fs.readFileSync(path.join(nested.workspace, "file"), "utf8"), "from child");
	assert.equal(fs.readFileSync(nested.attachments![0]!.path, "utf8"), "attachment");
	assert.ok(!fs.existsSync(path.join(nested.workspace, "note")));
	assert.equal(git(repo, "status", "--porcelain"), "");
	await Effect.runPromise(removeWorktree(nested.worktree));
	assert.equal(callerWorkspace(runDir, run, nested.childId), app);
});

test("an attachment failure after worktree creation removes the checkout and new branch", async () => {
	const { repo, runDir, run } = fixture();
	const before = git(repo, "worktree", "list");
	await assert.rejects(
		() => Effect.runPromise(createChild(runDir, run, { task: "bad", worktree: true, attachments: ["missing"] })),
		/no such file/,
	);
	assert.equal(git(repo, "worktree", "list"), before);
	assert.equal(git(repo, "branch", "--list", "pirex/*"), "");
	assert.deepEqual(fs.readdirSync(runPaths(runDir).children), []);
});

test("delivery, children and inspect report the checkout and its current state", async () => {
	const { runDir, run } = fixture();
	const { childId, workspace, worktree, task, agent } = await Effect.runPromise(
		createChild(runDir, run, { task: "edit", worktree: true }),
	);
	assert.ok(worktree);
	commit(workspace, "change");
	fs.writeFileSync(path.join(workspace, "other"), "dirty");
	const text = await Effect.runPromise(
		deliveryText(
			task,
			agent,
			childId,
			{
				childId,
				agent,
				model: null,
				status: "done",
				finishedAt: run.createdAt,
				launch: 1,
				answer: "ready",
				reason: null,
				interrupted: false,
			},
			worktree,
		),
	);
	assert.equal(parseDelivery(text)?.status, "finished");
	assert.match(text, /1 commit ahead, 1 uncommitted change/);
	assert.ok(text.includes(worktree.baseCommit));
	assert.ok(describeChild(listChildren(runDir)[0]!).includes(worktree.branch));
	const inspection = formatInspection(await Effect.runPromise(inspectRun(runDir, { rexStatus: false })));
	for (const value of [worktree.path, worktree.branch]) {
		assert.ok(inspection.includes(value));
		assert.ok(text.includes(value));
	}
});

test("supervised displays and messages use the caller's workspace and reject symlink escapes", async () => {
	const { root, runDir, run, repo } = fixture();
	const { workspace, childId } = await Effect.runPromise(createChild(runDir, run, { task: "show", worktree: true }));
	const transcript = childPaths(runDir, childId).transcript;
	const png = redOverBlue(8, 4);
	fs.writeFileSync(path.join(workspace, "plot.png"), png);
	fs.writeFileSync(path.join(root, "outside"), "private");
	const linked = linkFile(path.join(root, "outside"), path.join(workspace, "escape"));
	if (linked) assert.throws(() => checkToolPath("escape", runDir, run, workspace), /outside the workspace/);
	checkToolPath(path.join(repo, "packages/app/file"), runDir, run, workspace);
	postDisplay(transcript, runDir, run, { path: "plot.png" }, workspace);
	const files: string[] = [];
	drainDisplays(transcript, entry => files.push(entry.attachments![0]!.path));
	assert.deepEqual(fs.readFileSync(files[0]!), png);
	const message = sendMessage(runDir, run, {
		from: childId,
		to: PARENT,
		text: "plot",
		attachments: ["plot.png"],
		workspace,
	});
	assert.deepEqual(fs.readFileSync(message.attachments![0]!.path), png);
});

test("prune removes nested checkouts under the run, retaining only unmerged branches", async () => {
	const { runDir, stateDir, run, repo } = fixture();
	const child = await Effect.runPromise(createChild(runDir, run, { task: "first", worktree: true }));
	const nested = await Effect.runPromise(
		createChild(runDir, run, { task: "second", worktree: true, parentId: child.childId }),
	);
	const tip = commit(nested.workspace, "preserve");
	const removed = await Effect.runPromise(createChild(runDir, run, { task: "removed", worktree: true }));
	const orphan = await Effect.runPromise(
		createChild(runDir, run, { task: "orphan", worktree: true, parentId: removed.childId }),
	);
	await Effect.runPromise(removeWorktree(removed.worktree!));
	for (const { childId } of [child, nested, removed, orphan])
		writeJsonAtomic(childPaths(runDir, childId).delivered, { at: run.createdAt, status: "done" });
	writeJsonAtomic(runPaths(runDir).result, {
		runId: run.runId,
		finishedAt: run.createdAt,
		status: "done",
		answer: "ok",
		reason: null,
	});
	const now = Date.now() + 60 * 86400000;
	assert.equal((await Effect.runPromise(pruneRuns(stateDir, { dryRun: true, now }))).deleted.length, 1);
	assert.ok(path.normalize(git(repo, "worktree", "list")).includes(nested.workspace));
	assert.equal((await Effect.runPromise(pruneRuns(stateDir, { now }))).deleted.length, 1);
	assert.ok(!path.normalize(git(repo, "worktree", "list")).includes(runDir));
	assert.equal(git(repo, "branch", "--list", "pirex/*"), nested.worktree!.branch);
	assert.equal(git(repo, "rev-parse", nested.worktree!.branch), tip);
});

test("MCP validates worktree requests and reports a newly isolated child", async () => {
	const { runDir } = fixture();
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args] }));
	onTestFinished(() => client.close());
	const delegate = (args: Record<string, unknown>) => executePirex(client, { name: "delegate", arguments: args });
	assert.equal((await delegate({ task: "bad", worktree: "true" })).isError, true);
	assert.equal((await delegate({ child_id: "c-0123456789", effort: "high", worktree: false })).isError, true);
	assert.equal(listChildren(runDir).length, 0);
	const result = await delegate({ task: "edit", worktree: true });
	assert.equal(result.isError, false);
	const { worktree } = listChildren(runDir)[0]!.child;
	assert.ok(worktree);
	// The path is within JSON text here, and JSON escapes Windows' separator.
	const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
	assert.ok(JSON.stringify(result.content).includes(escaped(escaped(worktree.path))));
	assert.ok(JSON.stringify(result.content).includes(worktree.branch));
});

test("lineage reopens a child in its checkout and falls back when it has been removed", async () => {
	const { runDir, run } = fixture();
	const child = await Effect.runPromise(createChild(runDir, run, { task: "reopen", worktree: true }));
	writeJsonAtomic(childPaths(runDir, child.childId).delivered, { at: run.createdAt, status: "done" });
	const node = buildLineageNodes(runDir, PARENT).find(entry => entry.address === child.childId)!;
	const directories: (string | undefined)[] = [];
	const reopen = () =>
		activateLineageNode(runDir, PARENT, node, {
			runInSession: (_session, _argv, options) =>
				Effect.sync(() => {
					directories.push(options?.cwd);
					return { windowId: "test", blockId: "block:test" };
				}),
		});
	assert.equal((await Effect.runPromise(reopen())).action, "reopened");
	await Effect.runPromise(removeWorktree(child.worktree!));
	assert.equal((await Effect.runPromise(reopen())).action, "reopened");
	assert.deepEqual(directories, [child.workspace, run.workspace]);
});

test("a child MCP server resolves relative attachment paths in its own worktree", async () => {
	const { runDir, run } = fixture();
	const child = await Effect.runPromise(createChild(runDir, run, { task: "send", worktree: true }));
	fs.writeFileSync(path.join(child.workspace, "child.png"), redOverBlue(2, 2));
	const spec = paneMcpServer(runDir, child.childId);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args] }));
	onTestFinished(() => client.close());
	for (const [name, args] of [
		["display", { path: "child.png" }],
		["send_message", { to: PARENT, text: "plot", attachments: ["child.png"] }],
		["delegate", { task: "review", attachments: ["child.png"] }],
	] as const) {
		const result = await executePirex(client, { name, arguments: args });
		assert.equal(result.isError, false, JSON.stringify(result.content));
	}
	assert.equal(listChildren(runDir, child.childId)[0]!.child.workspace, child.workspace);
});

test("a failed checkout rolls back its registration without deleting existing branches or checkouts", async () => {
	const { repo, root, baseCommit } = fixture();
	const dir = path.join(root, "checkout");
	const before = git(repo, "worktree", "list");
	const hooks = path.join(root, "hooks");
	fs.mkdirSync(hooks);
	fs.writeFileSync(path.join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	git(repo, "config", "core.hooksPath", hooks);
	await assert.rejects(() => Effect.runPromise(createWorktree(repo, dir, "failed")));
	assert.equal(git(repo, "worktree", "list"), before);
	assert.equal(git(repo, "branch", "--list", "failed"), "");
	git(repo, "branch", "existing");
	await assert.rejects(() => Effect.runPromise(createWorktree(repo, dir, "existing")));
	assert.equal(git(repo, "rev-parse", "existing"), baseCommit);
	await assert.rejects(() => Effect.runPromise(createWorktree(repo, repo, "main")));
	assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
});

/** A `post-checkout` hook for `repo` that records its process and then runs `script`. */
function checkoutHook(root: string, repo: string, script: string) {
	const hooks = path.join(root, "hooks");
	const pidFile = path.join(root, "hook.pid");
	fs.mkdirSync(hooks, { recursive: true });
	fs.writeFileSync(path.join(hooks, "post-checkout"), `#!/bin/sh\necho ${SHELL_PID} > "${pidFile}"\n${script}\n`, {
		mode: 0o755,
	});
	git(repo, "config", "core.hooksPath", hooks);
	return pidFile;
}

async function until(ready: () => boolean, label: string) {
	const deadline = Date.now() + 10_000;
	while (!ready()) {
		assert.ok(Date.now() < deadline, `timed out waiting for: ${label}`);
		await Bun.sleep(10);
	}
}

const isRunning = (pid: number) => Result.isSuccess(attempt(() => process.kill(pid, 0)));

test("timers keep firing while a slow post-checkout hook runs", async () => {
	const { root, repo, runDir, run } = fixture();
	checkoutHook(root, repo, "sleep 0.5");
	let ticks = 0;
	const timer = setInterval(() => ticks++, 10);
	onTestFinished(() => clearInterval(timer));
	const child = await Effect.runPromise(createChild(runDir, run, { task: "edit", worktree: true }));
	assert.ok(ticks >= 10, `${ticks} ticks`);
	assert.equal(fs.readFileSync(path.join(child.workspace, "packages/app/file"), "utf8"), "original");
});

for (const stage of ["checkout", "post-checkout hook"] as const) {
	test(`interrupting a delegation during its ${stage} stops Git and leaves no checkout, branch or child`, async () => {
		const { root, repo, runDir, run } = fixture();
		const before = git(repo, "worktree", "list");
		let pidFile = path.join(root, "filter.pid");
		if (stage === "checkout") {
			fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
			fs.writeFileSync(path.join(repo, ".git", "info", "attributes"), "file filter=slow\n");
			git(repo, "config", "filter.slow.smudge", `echo ${SHELL_PID} > '${pidFile}'; sleep 30; cat`);
		} else pidFile = checkoutHook(root, repo, "sleep 30");
		const creating = Effect.runFork(createChild(runDir, run, { task: "edit", worktree: true }));
		await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"), stage);
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		assert.equal(isRunning(pid), true);
		await Effect.runPromise(Fiber.interrupt(creating));
		assert.equal(isRunning(pid), false);
		assert.equal(git(repo, "worktree", "list"), before);
		assert.equal(git(repo, "branch", "--list", "pirex/*"), "");
		assert.deepEqual(fs.readdirSync(runPaths(runDir).children), []);
	});
}

test("cancelling an MCP call stops the program it runs", async () => {
	const { root, repo, runDir } = fixture();
	const pidFile = checkoutHook(root, repo, "sleep 30");
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args] }));
	onTestFinished(() => client.close());
	const abort = new AbortController();
	const code = 'return await tools.pirex.delegate({ task: "edit", worktree: true })';
	const call = client.callTool({ name: "pirex_execute", arguments: { code } }, undefined, { signal: abort.signal });
	const rejected = assert.rejects(call);
	await until(() => fs.existsSync(pidFile), "post-checkout hook");
	abort.abort();
	await rejected;
	await until(() => fs.readdirSync(runPaths(runDir).children).length === 0, "the delegation to be undone");
	assert.equal(git(repo, "branch", "--list", "pirex/*"), "");
});

test("a result is posted once however often the supervisor scans while Git reads its checkout, and not after stop", async () => {
	const { root, runDir, run } = fixture();
	const child = await Effect.runPromise(createChild(runDir, run, { task: "edit", worktree: true }));
	const calls = path.join(root, "status");
	const monitor = path.join(root, "fsmonitor");
	fs.writeFileSync(monitor, `#!/bin/sh\necho x >> "${calls}"\nsleep 0.4\nexit 1\n`, { mode: 0o755 });
	git(child.workspace, "config", "core.fsmonitor", `"${monitor.replaceAll("\\", "/")}"`);
	writeJsonAtomic(childPaths(runDir, child.childId).result, {
		childId: child.childId,
		agent: child.agent,
		model: null,
		status: "done",
		finishedAt: run.createdAt,
		launch: 1,
		answer: "ready",
		reason: null,
		interrupted: false,
	});
	const sent: string[] = [];
	const conversation = {
		deliver: (text: string) => Effect.sync(() => void sent.push(text)),
	} as unknown as Conversation;
	const supervise = () => {
		const supervisor = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 10 });
		onTestFinished(() => supervisor.stop());
		supervisor.start();
		return supervisor;
	};
	const reads = () => (fs.existsSync(calls) ? fs.statSync(calls).size : 0);

	const stopped = supervise();
	await until(() => reads() > 0, "git status");
	stopped.stop();
	await Effect.runPromise(stopped.drain());
	assert.equal(readInbox(runPaths(runDir).inbox).length, 0);
	const once = reads();

	const supervisor = supervise();
	await until(() => reads() > once, "git status again");
	for (let i = 0; i < 5; i++) assert.equal(supervisor.scan(), 1, "still awaited");
	await until(() => sent.length > 0, "delivery");
	for (let i = 0; i < 5; i++) supervisor.scan();
	await Effect.runPromise(supervisor.drain());
	assert.equal(sent.length, 1);
	assert.equal(reads(), 2 * once, "one supervision read the checkout");
});
