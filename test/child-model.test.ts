import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerAgent } from "../src/agents/registry.js";
import type { ModelChoice } from "../src/agents/types.js";
import { serveChildModels, switchChildModel } from "../src/child-model.js";
import { createChild, listChildren } from "../src/children.js";
import { readTranscript } from "../src/transcript.js";
import type { RunManifest } from "../src/domain.js";
import { sleep, writeJsonAtomic } from "../src/fsutil.js";
import { childPaths, runPaths } from "../src/layout.js";
import { acquireStoreLock } from "../src/lock.js";
import { paneMcpServer } from "../src/mcp.js";
import { readInbox } from "../src/messages.js";
import type { Catalog } from "../src/models.js";
import { requireVersioned, VERSIONED } from "../src/migrate.js";
import { ChatUI } from "../src/tui/index.js";
import { runWorker } from "../src/worker.js";

const name = "delegate";
async function connect(dir: string, id?: string) {
	const spec = paneMcpServer(dir, id);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	return client;
}

async function until(ready: () => boolean) {
	const limit = Date.now() + 5000;
	while (!ready()) {
		assert.ok(Date.now() < limit, "worker did not reach expected state");
		await sleep(20);
	}
}

test("only a parent can switch its own live child, during work and after delivery", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-switch-"));
	const saved = process.env["PIREX_AGENTS_FILE"];
	process.env["PIREX_AGENTS_FILE"] = path.join(dir, "agents.json");
	const exit = Promise.withResolvers<void>();
	const ui = spyOn(ChatUI, "open").mockResolvedValue({
		// A draft keeps the original pane open for post-delivery model changes.
		hasPendingInteraction: true,
		line() {},
		close() {
			exit.resolve();
		},
		run: () => exit.promise,
	} as unknown as ChatUI);
	let parent: Client | undefined;
	let child: Client | undefined;
	let worker: Promise<number> | undefined;
	let nestedWorker: Promise<number> | undefined;
	try {
		for (const provider of ["fake", "other"])
			registerAgent(provider, {
				command: process.execPath,
				args: [path.join(import.meta.dir, "fixtures/fake-acp-agent.ts")],
				env: { FAKE_ACP_EFFORT: "1" },
			});
		const run: RunManifest = {
			version: 2,
			runId: "r1",
			createdAt: new Date().toISOString(),
			workspace: dir,
			task: "test",
			agent: "fake",
			childAgent: null,
			access: "full",
			rex: { sessionId: "none", created: false },
			maxWorkerLaunches: 2,
			keepWorkerPanes: true,
		};
		writeJsonAtomic(runPaths(dir).manifest, run);
		const manifest = createChild(dir, run, { task: "work [slow:1200]", effort: "low" });
		const { childId } = manifest;
		const paths = childPaths(dir, childId);
		const session = () => requireVersioned(VERSIONED.session, paths.session);
		parent = await connect(dir);
		child = await connect(dir, childId);
		const tools = (await parent.listTools()).tools;
		assert.ok(!tools.some(t => t.name === "switch_child_model"));
		const schema = tools.find(t => t.name === name)?.inputSchema;
		assert.ok(schema?.properties?.["child_id"]);
		assert.ok(schema?.properties?.["provider"]);
		assert.ok(schema?.properties?.["model"]);
		assert.ok(schema?.properties?.["effort"]);
		assert.equal(schema?.properties?.["agent"], undefined);
		assert.ok(!schema.required?.includes("task"));
		assert.ok((await child.listTools()).tools.some(t => t.name === name));
		const call = async (targetArgs: Record<string, unknown>, id = childId, client = parent!, error = true) => {
			const reply = await client.callTool({ name, arguments: { child_id: id, ...targetArgs } });
			assert.equal(reply.isError, error, JSON.stringify(reply));
			return JSON.stringify(reply.content);
		};
		assert.match(await call({ provider: "fake", model: "fake-smart" }, childId, child), /not your direct child/);
		assert.match(await call({ provider: "fake", model: "fake-smart" }, "../invalid"), /child_id/);
		assert.match(await call({ provider: "fake", model: "fake-smart" }, "c-0000000000"), /not a child/);
		assert.match(await call({ provider: "fake", model: "fake-smart" }), /closed or unavailable/);
		writeJsonAtomic(paths.manifest, { ...manifest, runId: "different-run" });
		assert.match(await call({ provider: "fake", model: "fake-smart" }), /not a child/);
		writeJsonAtomic(paths.manifest, manifest);
		assert.match(await call({}), /at least one of provider, model, or effort/);
		assert.match(await call({ provider: "fake:fake-smart" }), /without `:model`/);
		assert.match(await call({ model: "" }), /non-empty/);
		assert.match(await call({ model: "x y" }), /without spaces/);
		assert.match(await call({ effort: "" }), /non-empty/);
		for (const extra of [
			{ task: "new" },
			{ prompt: "new" },
			{ attachments: [] },
			{ agent: "fake:fake-smart" },
			{ child_id: null, task: "new" },
		]) {
			const reply = await parent.callTool({
				name,
				arguments: { child_id: childId, provider: "fake", model: "fake-smart", ...extra },
			});
			assert.equal(reply.isError, true);
		}
		assert.equal(listChildren(dir).length, 1);
		worker = runWorker({ runDir: dir, childId, launch: 1, interactive: true });
		await until(() => ui.mock.calls.length > 0);
		assert.equal(session().effort, "low");
		assert.match(await call({ model: "fake-smart", effort: "high" }, childId, parent, false), /queued/);
		assert.equal(session().model, "fake-fast");
		await until(() => fs.existsSync(paths.result) && session().model === "fake-smart");
		assert.equal(session().effort, "high");
		writeJsonAtomic(paths.delivered, { at: new Date().toISOString(), status: "done" });
		const result = fs.readFileSync(paths.result, "utf8");
		assert.match(await call({ provider: "fake", model: "missing" }), /does not offer/);
		assert.match(await call({ provider: "absent", model: "missing" }), /unavailable/);
		assert.match(await call({ effort: "ultra" }), /does not support effort .*ultra/);
		assert.equal(session().model, "fake-smart");
		assert.equal(session().effort, "high");
		// Effort-only switch on current provider and model.
		assert.match(await call({ effort: "low" }, childId, parent, false), /applied/);
		assert.equal(session().model, "fake-smart");
		assert.equal(session().effort, "low");
		// Cross-provider switch with model and effort.
		assert.match(
			await call({ provider: "other", model: "fake-fast", effort: "high" }, childId, parent, false),
			/applied/,
		);
		assert.equal(session().agent, "other:fake-fast");
		assert.equal(session().effort, "high");
		assert.equal(session().handoff?.state, "pending");
		assert.equal(session().handoff?.strategy, "full_thread_summary");
		assert.equal(fs.readFileSync(paths.result, "utf8"), result);
		assert.equal(readTranscript(paths.transcript).filter(e => e.kind === "busy").length, 1);
		assert.deepEqual(readInbox(paths.inbox), []);
		assert.equal(listChildren(dir).length, 1);
		const conversation = ui.mock.calls[0]![0].conversation;
		const followup = conversation.nextIdle();
		conversation.send("continue");
		assert.equal((await followup).status, "completed");
		assert.equal(session().handoff?.state, "injected");
		assert.equal(readTranscript(paths.transcript).filter(e => e.kind === "handoff").length, 1);
		assert.equal(fs.readFileSync(paths.result, "utf8"), result);
		const sibling = createChild(dir, run, { task: "sibling" });
		assert.match(await call({ effort: "low" }, sibling.childId, child), /not your direct child/);
		const nested = createChild(dir, run, { task: "nested", parentId: childId });
		nestedWorker = runWorker({ runDir: dir, childId: nested.childId, interactive: true });
		await assert.rejects(ui.mock.calls[0]![0].models!.newSession!(), /outstanding children/);
		await until(() => ui.mock.calls.length === 2);
		assert.match(await call({ effort: "low" }, nested.childId, parent), /not your direct child/);
		assert.match(await call({ effort: "low" }, nested.childId, child, false), /applied|queued/);
		const grandchild = await connect(dir, nested.childId);
		try {
			assert.match(await call({ effort: "low" }, childId, grandchild), /not your direct child/);
		} finally {
			await grandchild.close();
		}
		exit.resolve();
		assert.equal(await worker, 0);
		assert.match(await call({ provider: "fake", model: "fake-fast" }), /closed or unavailable/);
	} finally {
		exit.resolve();
		await worker;
		await nestedWorker;
		ui.mockRestore();
		await parent?.close();
		await child?.close();
		if (saved === undefined) delete process.env["PIREX_AGENTS_FILE"];
		else process.env["PIREX_AGENTS_FILE"] = saved;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an effort-only switch never picks a model for the active provider", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-switch-effort-"));
	const run: RunManifest = {
		version: 2,
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace: dir,
		task: "test",
		agent: "codex",
		childAgent: null,
		access: "full",
		rex: { sessionId: "none", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(dir).manifest, run);
	const { childId } = createChild(dir, run, { task: "work" });
	const paths = childPaths(dir, childId);
	const lock = acquireStoreLock(paths.lock, { role: "worker", info: { runId: run.runId, childId, launch: 1 } });
	const selected: { provider: string; id: string; effort: string | undefined }[] = [];
	let current = false;
	const catalog = (provider: string): Catalog => {
		const models: ModelChoice[] = [
			{ id: "a", label: "a", efforts: ["low", "high"] },
			{ id: "b", label: "b", efforts: ["low", "high"], ...(current ? { current: true } : {}) },
		];
		return {
			provider,
			context: provider === "codex" ? "active" : "new",
			handoff: undefined,
			models,
			select: async (choice, effort) => {
				selected.push({ provider, id: choice.id, effort });
				return "applied";
			},
		};
	};
	const stop = serveChildModels(
		paths.dir,
		lock.owner,
		{
			providers: () => [
				{ id: "codex", label: "codex", current: true },
				{ id: "claude", label: "claude" },
			],
			open: async provider => catalog(provider),
		},
		() => {},
	);
	try {
		await assert.rejects(switchChildModel(dir, { child_id: childId, effort: "high" }), /no current model/);
		assert.deepEqual(selected, []);
		// Another provider without a current model starts on its first.
		assert.match(await switchChildModel(dir, { child_id: childId, provider: "claude" }), /applied/);
		current = true;
		assert.match(await switchChildModel(dir, { child_id: childId, effort: "high" }), /applied/);
		assert.deepEqual(selected, [
			{ provider: "claude", id: "a", effort: undefined },
			{ provider: "codex", id: "b", effort: "high" },
		]);
	} finally {
		stop();
		lock.release();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
