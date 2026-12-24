import { Effect } from "@/effect.ts";
import { executePirex } from "./fixtures/execute.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SessionBase } from "@/agents/types.ts";
import { Conversation } from "@/conversation.ts";
import { readTranscript } from "@/transcript.ts";
import type { RunManifest } from "@/domain.ts";
import { childPaths, runPaths } from "@/layout.ts";
import { paneMcpServer } from "@/mcp.ts";
import { redOverBlue } from "./fixtures/png.ts";
import { linkFile } from "./fixtures/platform.ts";

class Session extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "test";
	readonly model = undefined;
	readonly steering = "native" as const;
	send(): void {}
	interrupt(): Effect.Effect<void> {
		return Effect.void;
	}
	close(): Effect.Effect<void> {
		return Effect.void;
	}
	call(name: string, ok = true): void {
		this.emit({ type: "tool", name, detail: "args", id: "same-id" });
		this.emit({ type: "tool-output", id: "same-id", text: ok ? "ack" : "bad image" });
		this.emit({ type: "tool-done", id: "same-id", ok });
	}
}

test("stdio display posts to the correct conversation, survives reopening and respects supervised access", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-display-"));
	onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const workspace = path.join(tmp, "ws");
	const runDir = path.join(workspace, "run");
	const childId = "c-0123456789";
	fs.mkdirSync(runDir, { recursive: true });
	const manifest: RunManifest = {
		runId: "test",
		workspace,
		agent: "fake",
		childAgent: null,
		createdAt: new Date().toISOString(),
		task: null,
		rex: { sessionId: "test", created: false },
		access: "supervised",
		maxWorkerLaunches: null,
		keepWorkerPanes: true,
	};
	const paths = runPaths(runDir);
	fs.writeFileSync(paths.manifest, JSON.stringify(manifest));
	const png = redOverBlue(8, 4);
	fs.writeFileSync(path.join(workspace, "plot.png"), png);
	fs.writeFileSync(path.join(tmp, "outside.png"), png);
	linkFile(path.join(tmp, "outside.png"), path.join(workspace, "link.png"));
	const connect = async (id?: string) => {
		const spec = paneMcpServer(runDir, id);
		const client = new Client({ name: "test", version: "1" });
		await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args] }));
		onTestFinished(() => client.close());
		return client;
	};
	const client = await connect();
	assert.ok((await client.listTools()).tools.some(tool => tool.name === "pirex_execute"));
	const display = (args: Record<string, unknown>) => executePirex(client, { name: "display", arguments: args });
	for (const args of [{}, { markdown: " " }, { path: "link.png" }, { path: "run/run.json" }, { path: 1 }]) {
		assert.ok((await display(args)).isError);
	}
	const session = new Session();
	const chat = new Conversation(session, paths.transcript);
	assert.equal(chat.recorded.length, 0);
	const result = await display({ path: "plot.png", markdown: "**Plot**" });
	assert.equal(result.isError, false);
	fs.unlinkSync(path.join(workspace, "plot.png"));
	session.call("pirex_execute");
	assert.equal((await display({ markdown: "caption only" })).isError, false);
	session.call("mcp__pirex__pirex_execute");
	assert.deepEqual(
		chat.recorded.map(e => [e.kind, e.text]),
		[
			["tool", "args"],
			["media", "**Plot**"],
			["tool-done", undefined],
			["tool", "args"],
			["media", "caption only"],
			["tool-done", undefined],
		],
	);
	assert.equal(chat.recorded[1]!.display, true);
	assert.deepEqual(fs.readFileSync(chat.recorded[1]!.attachments![0]!.path), png);
	assert.deepEqual(readTranscript(paths.transcript), chat.recorded);
	const child = await connect(childId);
	assert.deepEqual(
		(await child.listTools()).tools.map(tool => tool.name),
		["pirex_execute"],
	);
	assert.equal((await executePirex(child, { name: "children", arguments: {} })).isError, false);
	await executePirex(child, { name: "display", arguments: { markdown: "child only" } });
	assert.equal(new Conversation(new Session(), paths.transcript).recorded.length, 0);
	const file = childPaths(runDir, childId).transcript;
	assert.equal(new Conversation(new Session(), file).recorded[0]?.text, "child only");
	assert.equal(new Conversation(new Session(), file).recorded.length, 0);
});
