import { executePirex } from "./fixtures/execute.ts";
import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	cancelChildren,
	childPaneLabel,
	childUsage,
	createChild,
	currentChoice,
	describeChild,
	describeChildUsage,
	listChildren,
} from "../src/children.ts";
import { type ChildResult, Records, type RunManifest } from "../src/domain.ts";
import { readEvents, requireRecord, writeJsonAtomic } from "../src/fsutil.ts";
import { formatInspection, inspectRun } from "../src/inspect.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import { paneMcpServer } from "../src/mcp.ts";
import type { Conversation } from "../src/conversation.ts";
import { ChildSupervisor } from "../src/parent.ts";
import { PIREX_COMMAND } from "../src/pane.ts";
import { superviseChild } from "../src/supervise.ts";

const [pirex, ...pirexArgs] = PIREX_COMMAND;
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-children-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeRun(name: string): { runDir: string; run: RunManifest } {
	const runDir = path.join(tmp, name);
	fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
	const run: RunManifest = {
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

test("working counts exclude completed and missing workers", async () => {
	const { runDir, run } = makeRun("counts");
	assert.deepEqual(childUsage([]), { started: 0, working: 0 });
	const first = await Effect.runPromise(createChild(runDir, run, { task: "one" }));
	const second = await Effect.runPromise(createChild(runDir, run, { task: "two" }));
	await Effect.runPromise(createChild(runDir, run, { task: "three" }));
	finish(runDir, first.childId);
	writeJsonAtomic(childPaths(runDir, second.childId).delivered, {
		at: new Date().toISOString(),
		status: "worker_missing",
	});
	assert.equal(describeChildUsage(childUsage(listChildren(runDir))), "3 started, 1 working");
});

test("new runs support more than four outstanding children", async () => {
	const { runDir, run } = makeRun("new");
	for (let i = 0; i < 6; i++) await Effect.runPromise(createChild(runDir, run, { task: `task ${i}` }));
	assert.deepEqual(childUsage(listChildren(runDir)), { started: 6, working: 6 });
});

test("delegate ignores both limits in a legacy manifest", async () => {
	const { runDir, run } = makeRun("mcp");
	writeJsonAtomic(runPaths(runDir).manifest, { ...run, maxChildren: 2, maxConcurrentChildren: 1 });
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());

	const executeTool = (await client.listTools()).tools.find(tool => tool.name === "pirex_execute");
	assert.doesNotMatch(executeTool?.description ?? "", /working at once|children in all/);
	const textOf = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
		(result.content as { type: string; text: string }[]).map(part => part.text).join("");
	const delegate = (task: string) => executePirex(client, { name: "delegate", arguments: { task } });

	for (let i = 0; i < 10; i++) {
		const result = await delegate(`task ${i}`);
		assert.equal(result.isError, false, textOf(result));
	}
	const children = textOf(await executePirex(client, { name: "children", arguments: {} }));
	assert.deepEqual(JSON.parse(children).value.usage, { started: 10, working: 10 });
	assert.equal(
		readEvents(runPaths(runDir).events).some(event => event.type === "delegation_refused"),
		false,
	);
});

test("delegate accepts provider, model, and effort and rejects legacy agent", async () => {
	const { runDir, run } = makeRun("provider-model-effort");
	writeJsonAtomic(runPaths(runDir).manifest, { ...run, agent: "claude:claude-sonnet-4-5" });
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());

	const executeTool = (await client.listTools()).tools.find(tool => tool.name === "pirex_execute");
	assert.deepEqual(executeTool?.inputSchema.required, ["code"]);
	assert.deepEqual(Object.keys(executeTool?.inputSchema.properties ?? {}), ["code"]);

	const textOf = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
		(result.content as { type: string; text: string }[]).map(part => part.text).join("");
	const call = (args: Record<string, unknown>) => executePirex(client, { name: "delegate", arguments: args });

	// Reject legacy `agent` and bad field shapes.
	assert.equal((await call({ task: "x", agent: "claude:opus" })).isError, true);
	assert.equal((await call({ task: "x", provider: "claude:opus" })).isError, true);
	assert.equal((await call({ task: "x", provider: " " })).isError, true);
	assert.equal((await call({ task: "x", model: "bad model" })).isError, true);
	assert.equal((await call({ task: "x", effort: "" })).isError, true);

	// Provider + model + effort.
	const full = await call({
		task: "one",
		name: " Login\n tests ",
		provider: "codex",
		model: "gpt-6-luna",
		effort: "low",
	});
	assert.equal(full.isError, false, textOf(full));
	assert.match(textOf(full), /codex:gpt-6-luna · low/);

	const named = listChildren(runDir)[0]!.child;
	assert.equal(named.name, "Login tests");
	assert.equal(childPaneLabel(named.childId, named.name, 2), `Login tests ${named.childId} #2`);
	assert.equal(childPaneLabel(named.childId), `pirex ${named.childId}`);

	// Provider alone must not inherit the parent's model.
	const providerOnly = await call({ task: "two", provider: "codex" });
	assert.equal(providerOnly.isError, false, textOf(providerOnly));

	// Model alone uses the default child provider.
	const modelOnly = await call({ task: "three", model: "claude-opus-5-5" });
	assert.equal(modelOnly.isError, false, textOf(modelOnly));

	// Effort alone keeps the default child agent.
	const effortOnly = await call({ task: "four", effort: "high" });
	assert.equal(effortOnly.isError, false, textOf(effortOnly));

	const created = Object.fromEntries(
		listChildren(runDir).map(s => [s.child.task, { agent: s.child.agent, effort: s.child.effort }]),
	);
	assert.deepEqual(created, {
		one: { agent: "codex:gpt-6-luna", effort: "low" },
		two: { agent: "codex", effort: undefined },
		three: { agent: "claude:claude-opus-5-5", effort: undefined },
		four: { agent: "claude:claude-sonnet-4-5", effort: "high" },
	});
	const childCreatedEvents = readEvents(runPaths(runDir).events).filter(e => e.type === "child_created");
	assert.equal(childCreatedEvents.find(e => e["agent"] === "codex:gpt-6-luna")?.["effort"], "low");
});

test("inspect shows total starts and concurrent usage", async () => {
	const { runDir, run } = makeRun("inspect");
	const a = await Effect.runPromise(createChild(runDir, run, { task: "a" }));
	await Effect.runPromise(createChild(runDir, run, { task: "b" }));
	finish(runDir, a.childId);
	const view = await Effect.runPromise(inspectRun(runDir, { rexStatus: false }));
	assert.deepEqual(view.childLimits, { started: 2, working: 1 });
	assert.match(formatInspection(view), /^ {2}children {3}2 started, 1 working/m);
});

test("removed child limit options are rejected", () => {
	for (const flag of ["--max-children", "--max-concurrent-children"]) {
		const result = Bun.spawnSync([pirex, ...pirexArgs, "run", flag + "=1", "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		assert.notEqual(result.exitCode, 0);
		assert.match(result.stderr.toString(), /Unknown option/);
	}
});

test("supervision uses the recorded worker exit even during the startup grace period", async () => {
	const { runDir, run } = makeRun("worker-exit");
	const child = await Effect.runPromise(createChild(runDir, run, { task: "test" }));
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

	const result = await Effect.runPromise(
		superviseChild({ runDir, run: { ...run, maxWorkerLaunches: 1 }, childId: child.childId }),
	);
	assert.equal(result.status, "worker_missing");
	assert.equal(result.reason, "no result after 1 worker launch(es): worker exited (code 7) without a result");
});

test("cancel_child stops only the named working child: no ID, a bad ID, or a finished child cancels nothing", async () => {
	const { runDir, run } = makeRun("cancel-child");
	const working = await Effect.runPromise(createChild(runDir, run, { task: "working" }));
	const missing = await Effect.runPromise(createChild(runDir, run, { task: "missing worker" }));
	writeJsonAtomic(childPaths(runDir, missing.childId).delivered, {
		at: new Date().toISOString(),
		status: "worker_missing",
	});
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());
	const cancel = (args: Record<string, unknown>) => executePirex(client, { name: "cancel_child", arguments: args });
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
	const second = await Effect.runPromise(createChild(runDir, run, { task: "second" }));
	assert.deepEqual(cancelChildren(runDir), [working.childId, second.childId]);
});

test("a Rex that cannot place the worker counts toward --max-worker-launches, so the child ends as worker_missing", async () => {
	const { runDir, run } = makeRun("placement-fails");
	const child = await Effect.runPromise(createChild(runDir, run, { task: "test" }));
	const saved = process.env["PIREX_REX_BIN"];
	process.env["PIREX_REX_BIN"] = "/usr/bin/false";
	onTestFinished(() => {
		if (saved === undefined) delete process.env["PIREX_REX_BIN"];
		else process.env["PIREX_REX_BIN"] = saved;
	});
	const supervise = () =>
		Effect.runPromise(
			superviseChild({
				runDir,
				run: { ...run, maxWorkerLaunches: 2 },
				childId: child.childId,
				options: { pollMs: 10 },
			}),
		);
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
	const child = await Effect.runPromise(createChild(runDir, run, { task: "test" }));
	const saved = process.env["PIREX_REX_BIN"];
	process.env["PIREX_REX_BIN"] = "/usr/bin/false";
	onTestFinished(() => {
		if (saved === undefined) delete process.env["PIREX_REX_BIN"];
		else process.env["PIREX_REX_BIN"] = saved;
	});
	const sent: string[] = [];
	const conversation = {
		deliver: (text: string) => Effect.sync(() => void sent.push(text)),
	} as unknown as Conversation;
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

test("child listings show the agent and effort a child runs on now, not those it was delegated with", async () => {
	const { runDir, run } = makeRun("live-choice");
	const child = await Effect.runPromise(
		createChild(runDir, run, { task: "switch me", provider: "codex", model: "gpt-6-luna", effort: "low" }),
	);
	const state = () => listChildren(runDir).find(s => s.child.childId === child.childId)!;
	assert.match(describeChild(state(), currentChoice(runDir, child)), /\[codex:gpt-6-luna · low\]/);
	writeJsonAtomic(childPaths(runDir, child.childId).session, {
		agent: "claude:claude-opus-5-5",
		sessionId: "s1",
		model: "claude-opus-5-5",
		effort: "high",
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	});
	assert.match(describeChild(state(), currentChoice(runDir, child)), /\[claude:claude-opus-5-5 · high\]/);
});

test("a supervisor outlives an inbox it cannot read", async () => {
	const { runDir, run } = makeRun("unreadable-inbox");
	const logs: string[] = [];
	const conversation = {} as Conversation;
	const supervisor = new ChildSupervisor(runDir, run, conversation, line => logs.push(line), { pollMs: 10 });
	onTestFinished(() => supervisor.stop());
	supervisor.start();
	fs.writeFileSync(runPaths(runDir).inbox, "not a directory");
	const deadline = Date.now() + 5000;
	while (logs.filter(line => /^could not look for .*ENOTDIR/.test(line)).length < 2) {
		assert.ok(Date.now() < deadline, logs.join("\n"));
		await Bun.sleep(10);
	}
});
