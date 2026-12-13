// Limits on a run's children: how many `delegate` may start in all and how many may work at once, how they are
// stored, refused, and shown.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	cancelChildren,
	ChildLimitError,
	childUsage,
	createChild,
	describeChildUsage,
	listChildren,
} from "../src/children.js";
import { type ChildResult, Records, type RunManifest } from "../src/domain.js";
import { readEvents, requireRecord, writeJsonAtomic } from "../src/fsutil.js";
import { formatInspection, inspectRun } from "../src/inspect.js";
import { childPaths, runPaths } from "../src/layout.js";
import { paneMcpServer } from "../src/mcp.js";
import type { Conversation } from "../src/conversation.js";
import { ChildSupervisor } from "../src/parent.js";
import { PIREX_COMMAND } from "../src/pane.js";
import { superviseChild } from "../src/supervise.js";

const [pirex, ...pirexArgs] = PIREX_COMMAND;
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-children-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fresh run directory with a manifest; `limits` are added to it as given (omit them for a run from an older Pirex). */
function makeRun(
	name: string,
	limits: Partial<Pick<RunManifest, "maxChildren" | "maxConcurrentChildren">> = {},
): { runDir: string; run: RunManifest } {
	const runDir = path.join(tmp, name);
	fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
	const run: RunManifest = {
		version: 2,
		runId: name,
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: "limits",
		agent: "claude",
		childAgent: null,
		access: "full",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: true,
		...limits,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	return { runDir, run: requireRecord(Records.run, runPaths(runDir).manifest) };
}

/** Record `childId`'s result, as its worker does when the task's work ends. */
function finish(runDir: string, childId: string): void {
	const result: ChildResult = {
		childId,
		agent: "claude",
		model: null,
		finishedAt: new Date().toISOString(),
		launch: 1,
		status: "done",
		answer: "ok",
		reason: null,
		interrupted: false,
	};
	writeJsonAtomic(childPaths(runDir, childId).result, result);
}

const refusal = (fn: () => unknown): ChildLimitError => {
	try {
		fn();
	} catch (error) {
		assert.ok(error instanceof ChildLimitError, `expected a ChildLimitError, got ${String(error)}`);
		return error;
	}
	assert.fail("expected the delegation to be refused");
};

test("a run from an older Pirex, without limits in run.json, loads and gets the defaults (8 in all, 4 at once)", () => {
	const { runDir, run } = makeRun("old");
	assert.equal(run.maxChildren, undefined);
	const usage = childUsage(run, listChildren(runDir));
	assert.deepEqual(usage, { maxChildren: 8, maxConcurrentChildren: 4, started: 0, working: 0 });
	assert.equal(describeChildUsage(usage), "0/8 started, 0/4 working");
	// Null (a value JSON could not hold) also means the default.
	const nulls = makeRun("nulls", { maxChildren: null, maxConcurrentChildren: null });
	assert.deepEqual(childUsage(nulls.run, []), { maxChildren: 8, maxConcurrentChildren: 4, started: 0, working: 0 });
	for (let i = 0; i < 4; i++) createChild(runDir, run, { task: `t${i}` });
	assert.equal(refusal(() => createChild(runDir, run, { task: "fifth" })).limit, "max_concurrent_children");
});

test("delegation past --max-children is refused, even once every child has finished", () => {
	const { runDir, run } = makeRun("total", { maxChildren: 2, maxConcurrentChildren: 4 });
	const ids = [createChild(runDir, run, { task: "one" }), createChild(runDir, run, { task: "two" })].map(
		child => child.childId,
	);
	for (const id of ids) finish(runDir, id);
	const error = refusal(() => createChild(runDir, run, { task: "three" }));
	assert.equal(error.limit, "max_children");
	assert.match(error.message, /already started 2 of its 2 allowed children \(--max-children\)/);
	assert.equal(listChildren(runDir).length, 2, "nothing was created");
	assert.equal(describeChildUsage(childUsage(run, listChildren(runDir))), "2/2 started, 0/4 working");
	// --max-children 0: the run may not delegate at all.
	const none = makeRun("none", { maxChildren: 0 });
	assert.equal(refusal(() => createChild(none.runDir, none.run, { task: "x" })).limit, "max_children");
});

test("delegation past --max-concurrent-children is refused until a child finishes and frees its slot", () => {
	const { runDir, run } = makeRun("concurrent", { maxChildren: 8, maxConcurrentChildren: 2 });
	const first = createChild(runDir, run, { task: "one" });
	const second = createChild(runDir, run, { task: "two" });
	const error = refusal(() => createChild(runDir, run, { task: "three" }));
	assert.equal(error.limit, "max_concurrent_children");
	assert.match(error.message, /2 children are already working.*--max-concurrent-children 2.*Wait for a child's result/);
	assert.equal(listChildren(runDir).length, 2);

	// A recorded result frees a slot, whether or not the parent has been told yet.
	finish(runDir, first.childId);
	const third = createChild(runDir, run, { task: "three" });
	assert.equal(refusal(() => createChild(runDir, run, { task: "four" })).limit, "max_concurrent_children");

	// So does a child the parent was told has no worker (delivered without a result).
	writeJsonAtomic(childPaths(runDir, second.childId).delivered, {
		at: new Date().toISOString(),
		status: "worker_missing",
	});
	createChild(runDir, run, { task: "four" });
	assert.equal(describeChildUsage(childUsage(run, listChildren(runDir))), "4/8 started, 2/2 working");
	assert.ok(third.childId);
});

test("the delegate tool refuses past a limit with a model-readable reason, and records delegation_refused", async () => {
	const { runDir } = makeRun("mcp", { maxChildren: 3, maxConcurrentChildren: 1 });
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());

	const delegateTool = (await client.listTools()).tools.find(tool => tool.name === "delegate");
	assert.match(delegateTool?.description ?? "", /may start 3 children in all, at most 1 working at once/);
	const textOf = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
		(result.content as { type: string; text: string }[]).map(part => part.text).join("");
	const delegate = (task: string) => client.callTool({ name: "delegate", arguments: { task } });

	const ok = await delegate("first");
	assert.equal(ok.isError, false, textOf(ok));
	const busy = await delegate("second");
	assert.equal(busy.isError, true);
	assert.match(
		textOf(busy),
		/^Delegation refused: 1 child is already working, the most this run allows at once .*Nothing was started\.$/,
	);

	finish(runDir, listChildren(runDir)[0]!.child.childId);
	assert.equal((await delegate("second")).isError, false);
	finish(runDir, listChildren(runDir)[1]!.child.childId);
	assert.equal((await delegate("third")).isError, false);
	finish(runDir, listChildren(runDir)[2]!.child.childId);
	const spent = await delegate("fourth");
	assert.equal(spent.isError, true);
	assert.match(textOf(spent), /^Delegation refused: this run has already started 3 of its 3 allowed children/);

	const children = textOf(await client.callTool({ name: "children", arguments: {} }));
	assert.match(children, /Limits: 3\/3 started, 0\/1 working\.$/);

	const refused = readEvents(runPaths(runDir).events).filter(event => event.type === "delegation_refused");
	assert.deepEqual(
		refused.map(event => event["limit"]),
		["max_concurrent_children", "max_children"],
	);
	assert.ok(refused.every(event => typeof event["reason"] === "string" && event["agent"] === null));
});

test("inspect shows the limits and how much of each is used", async () => {
	const { runDir, run } = makeRun("inspect", { maxChildren: 5, maxConcurrentChildren: 3 });
	const a = createChild(runDir, run, { task: "a" });
	createChild(runDir, run, { task: "b" });
	finish(runDir, a.childId);
	const view = await inspectRun(runDir, { rexStatus: false });
	assert.deepEqual(view.childLimits, { maxChildren: 5, maxConcurrentChildren: 3, started: 2, working: 1 });
	assert.match(formatInspection(view), /^ {2}children {3}2\/5 started, 1\/3 working/m);
});

test("the limit options take whole numbers; bad values are usage errors before anything is created", () => {
	const run = (...args: string[]) =>
		Bun.spawnSync([pirex, ...pirexArgs, "run", "--state-dir", path.join(tmp, "cli-state"), ...args, "task"], {
			stdout: "pipe",
			stderr: "pipe",
		});
	for (const [option, value] of [
		["--max-children", "x"],
		["--max-children", "-1"],
		["--max-children", "1.5"],
		["--max-concurrent-children", "0"],
		["--max-concurrent-children", ""],
	] as const) {
		const result = run(`${option}=${value}`);
		const stderr = result.stderr.toString();
		assert.equal(result.exitCode, 2, `${option}=${value}: ${stderr}`);
		assert.match(stderr, new RegExp(`${option} takes a whole number`));
	}
	assert.equal(fs.existsSync(path.join(tmp, "cli-state")), false);
});

test("supervision uses the recorded worker exit even during the startup grace period", async () => {
	const { runDir, run } = makeRun("worker-exit");
	const child = createChild(runDir, run, { task: "test" });
	const paths = childPaths(runDir, child.childId);
	const at = new Date().toISOString();
	child.launches.push({
		n: 1,
		at,
		sessionId: run.rex.sessionId,
		label: "child",
		placement: "placed",
		blockId: "unused",
	});
	writeJsonAtomic(paths.manifest, child);
	writeJsonAtomic(paths.launchExit(1), { code: 7, at, pid: process.pid });

	const result = await superviseChild({ runDir, run: { ...run, maxWorkerLaunches: 1 }, childId: child.childId });
	assert.equal(result.status, "worker_missing");
	assert.equal(result.reason, "no result after 1 worker launch(es): worker exited (code 7) without a result");
});

test("cancel_child stops only the named working child: no ID, a bad ID, or a finished child cancels nothing", async () => {
	const { runDir, run } = makeRun("cancel-child");
	const working = createChild(runDir, run, { task: "working" });
	const missing = createChild(runDir, run, { task: "missing worker" });
	writeJsonAtomic(childPaths(runDir, missing.childId).delivered, {
		at: new Date().toISOString(),
		status: "worker_missing",
	});
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());
	const cancel = (args: Record<string, unknown>) => client.callTool({ name: "cancel_child", arguments: args });
	const cancelled = () =>
		listChildren(runDir)
			.filter(state => state.cancelRequested)
			.map(state => state.child.childId);

	for (const args of [
		{},
		{ child_id: "" },
		{ child_id: "  " },
		{ child_id: `../${path.basename(runDir)}/children/${working.childId}` },
		{ child_id: missing.childId },
	]) {
		assert.equal((await cancel(args)).isError, true, JSON.stringify(args));
		assert.deepEqual(cancelled(), [], JSON.stringify(args));
	}
	assert.equal((await cancel({ child_id: working.childId })).isError, false);
	assert.deepEqual(cancelled(), [working.childId]);
	// `pirex cancel <run>` without --child still asks every working child, and only those.
	const second = createChild(runDir, run, { task: "second" });
	assert.deepEqual(cancelChildren(runDir), [working.childId, second.childId]);
});

test("a Rex that cannot place the worker counts toward --max-worker-launches, so the child ends as worker_missing", async () => {
	const { runDir, run } = makeRun("placement-fails");
	const child = createChild(runDir, run, { task: "test" });
	const saved = process.env["PIREX_REX_BIN"];
	process.env["PIREX_REX_BIN"] = "/usr/bin/false";
	onTestFinished(() => {
		if (saved === undefined) delete process.env["PIREX_REX_BIN"];
		else process.env["PIREX_REX_BIN"] = saved;
	});
	const supervise = () =>
		superviseChild({ runDir, run: { ...run, maxWorkerLaunches: 2 }, childId: child.childId, options: { pollMs: 10 } });
	// The parent's supervisor retries after each failure, as here.
	await assert.rejects(supervise, /rex run failed/);
	await assert.rejects(supervise, /rex run failed/);
	const result = await supervise();
	assert.equal(result.status, "worker_missing");
	assert.match(result.reason ?? "", /^no result after 2 worker launch\(es\): placement failed: rex run failed/);
	const launches = requireRecord(Records.child, childPaths(runDir, child.childId).manifest).launches;
	assert.deepEqual(
		launches.map(launch => launch.placement),
		["failed", "failed"],
	);
});

test("a stopped child supervisor starts no more supervision, however often it is asked to scan", async () => {
	const { runDir, run } = makeRun("stopped-supervisor");
	const child = createChild(runDir, run, { task: "test" });
	const saved = process.env["PIREX_REX_BIN"];
	process.env["PIREX_REX_BIN"] = "/usr/bin/false";
	onTestFinished(() => {
		if (saved === undefined) delete process.env["PIREX_REX_BIN"];
		else process.env["PIREX_REX_BIN"] = saved;
	});
	const sent: string[] = [];
	const conversation = { deliver: async (text: string) => void sent.push(text) } as unknown as Conversation;
	const supervisor = new ChildSupervisor(runDir, { ...run, maxWorkerLaunches: 50 }, conversation, () => {}, {
		pollMs: 10,
	});
	supervisor.start();
	supervisor.stop();
	assert.equal(supervisor.stopped, true);
	await new Promise(resolve => setTimeout(resolve, 100));
	const launches = () => requireRecord(Records.child, childPaths(runDir, child.childId).manifest).launches.length;
	const before = launches();
	assert.ok(before <= 1, `at most the launch begun before stop: ${before}`);
	for (let i = 0; i < 5; i++) {
		assert.equal(supervisor.scan(), 0);
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	assert.equal(launches(), before, "no launches after stop");
	assert.deepEqual(sent, []);
});
