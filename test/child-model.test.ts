import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerAgent } from "../src/agents/registry.js";
import { createChild, listChildren } from "../src/children.js";
import { readTranscript } from "../src/conversation.js";
import type { RunManifest } from "../src/domain.js";
import { sleep, writeJsonAtomic } from "../src/fsutil.js";
import { childPaths, runPaths } from "../src/layout.js";
import { paneMcpServer } from "../src/mcp.js";
import { readInbox } from "../src/messages.js";
import { requireVersioned, VERSIONED } from "../src/migrate.js";
import { ChatUI } from "../src/tui.js";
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
	try {
		for (const provider of ["fake", "other"])
			registerAgent(provider, {
				command: process.execPath,
				args: [path.join(import.meta.dir, "fixtures/fake-acp-agent.ts")],
				env: {},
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
			maxChildren: 2,
		};
		writeJsonAtomic(runPaths(dir).manifest, run);
		const manifest = createChild(dir, run, { task: "work [slow:1200]" });
		const { childId } = manifest;
		const paths = childPaths(dir, childId);
		const session = () => requireVersioned(VERSIONED.session, paths.session);
		parent = await connect(dir);
		child = await connect(dir, childId);
		const tools = (await parent.listTools()).tools;
		assert.ok(!tools.some(t => t.name === "switch_child_model"));
		const schema = tools.find(t => t.name === name)?.inputSchema;
		assert.ok(schema?.properties?.["child_id"]);
		assert.ok(!schema.required?.includes("task"));
		assert.ok(!(await child.listTools()).tools.some(t => t.name === name));
		const call = async (model: unknown, id = childId, client = parent!, error = true) => {
			const reply = await client.callTool({ name, arguments: { child_id: id, agent: model } });
			assert.equal(reply.isError, error, JSON.stringify(reply));
			return JSON.stringify(reply.content);
		};
		assert.match(await call("fake:fake-smart", childId, child), /not available/);
		assert.match(await call("fake:fake-smart", "../invalid"), /child_id/);
		assert.match(await call("fake:fake-smart", "c-0000000000"), /not a child/);
		assert.match(await call("fake:fake-smart"), /closed or unavailable/);
		writeJsonAtomic(paths.manifest, { ...manifest, runId: "different-run" });
		assert.match(await call("fake:fake-smart"), /not a child/);
		writeJsonAtomic(paths.manifest, manifest);
		for (const model of [null, "", "fake:", "fake", "fake:x y"]) assert.match(await call(model), /PROVIDER:MODEL/);
		for (const extra of [{ task: "new" }, { prompt: "new" }, { attachments: [] }, { child_id: null, task: "new" }]) {
			const reply = await parent.callTool({
				name,
				arguments: { child_id: childId, agent: "fake:fake-smart", ...extra },
			});
			assert.equal(reply.isError, true);
		}
		assert.equal(listChildren(dir).length, 1);
		writeJsonAtomic(runPaths(dir).manifest, { ...run, maxChildren: 1 });
		worker = runWorker({ runDir: dir, childId, launch: 1, interactive: true });
		await until(() => ui.mock.calls.length > 0);
		assert.match(await call("fake:fake-smart", childId, parent, false), /queued/);
		assert.equal(session().model, "fake-fast");
		await until(() => fs.existsSync(paths.result) && session().model === "fake-smart");
		writeJsonAtomic(paths.delivered, { at: new Date().toISOString(), status: "done" });
		const result = fs.readFileSync(paths.result, "utf8");
		assert.match(await call("fake:missing"), /does not offer/);
		assert.match(await call("absent:missing"), /unavailable/);
		assert.equal(session().model, "fake-smart");
		assert.match(await call("other:fake-fast", childId, parent, false), /applied/);
		assert.equal(session().agent, "other:fake-fast");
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
		exit.resolve();
		assert.equal(await worker, 0);
		assert.match(await call("fake:fake-fast"), /closed or unavailable/);
	} finally {
		exit.resolve();
		await worker;
		ui.mockRestore();
		await parent?.close();
		await child?.close();
		if (saved === undefined) delete process.env["PIREX_AGENTS_FILE"];
		else process.env["PIREX_AGENTS_FILE"] = saved;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
