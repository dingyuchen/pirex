import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { Effect } from "effect";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { claudeCodeServer } from "@/agents/claude.ts";
import { CodexSession } from "@/agents/codex.ts";
import { removeDir } from "./fixtures/platform.ts";
import { scriptedServer } from "./fixtures/scripted-codex.ts";

const codeMode = {
	description: "Execute code",
	execute: (code: string) => Effect.succeed({ text: code, isError: code === "fail" }),
};

test("Claude SDK serves only pirex_execute and validates code in process", async () => {
	const { instance } = claudeCodeServer("pirex", codeMode);
	const client = new Client({ name: "test", version: "1" });
	const [host, peer] = InMemoryTransport.createLinkedPair();
	await instance.connect(host);
	try {
		await client.connect(peer);
		const { tools } = await client.listTools();
		assert.deepEqual(
			tools.map(t => t.name),
			["pirex_execute"],
		);
		assert.deepEqual(tools[0]?.inputSchema.required, ["code"]);
		for (const code of ["ok", "fail", 123]) {
			const result = await client.callTool({ name: "pirex_execute", arguments: { code } });
			assert.equal(result.isError, code !== "ok");
			if (typeof code === "string") assert.deepEqual(result.content, [{ type: "text", text: code }]);
		}
	} finally {
		await client.close();
		await instance.close();
	}
});

test("Codex registers one dynamic tool on start and serves it on start and resume", async () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "native-codex-"));
	const bin = scriptedServer(
		cwd,
		`
	if (method === "initialize") {
		init = params;
		send({id, result: {}});
	} else if (method === "thread/start" || method === "thread/resume") {
		start = params;
		send({id, result: {thread: {id: "native-code-mode"}}});
	} else if (method === "model/list") {
		pending = id;
		send({id: "call", method: "item/tool/call", params: {threadId: "native-code-mode", tool: "pirex_execute", arguments: {code: start.threadId ? "fail" : "ok"}}});
	} else if (id === "call") {
		send({id: pending, result: {data: [{id: JSON.stringify({init, start, result})}]}});
	}
`,
	);
	onTestFinished(() => removeDir(cwd));

	const socket = process.env["PIREX_CODEX_SOCKET"];
	delete process.env["PIREX_CODEX_SOCKET"];
	const saved = process.env["PIREX_CODEX_BIN"];
	process.env["PIREX_CODEX_BIN"] = bin;
	try {
		for (const resume of [undefined, "native-code-mode"]) {
			const server = { command: "unused", args: [], env: {} };
			const session = await Effect.runPromise(
				CodexSession.start("codex", {
					cwd,
					access: "supervised",
					resume,
					mcpServers: [
						{ ...server, name: "pirex", codeMode },
						{ ...server, name: "other" },
					],
				}),
			);
			try {
				const [model] = await Effect.runPromise(session.listModels());
				const { init, start, result } = JSON.parse(model!.id);
				assert.equal(init.capabilities.experimentalApi, true);
				assert.deepEqual(Object.keys(start.config.mcp_servers), ["other"]);
				if (resume) assert.equal(start.dynamicTools, undefined);
				else {
					assert.equal(start.dynamicTools.length, 1);
					assert.equal(start.dynamicTools[0].name, "pirex_execute");
					assert.deepEqual(start.dynamicTools[0].inputSchema.required, ["code"]);
				}
				assert.deepEqual(result, {
					success: !resume,
					contentItems: [{ type: "inputText", text: resume ? "fail" : "ok" }],
				});
			} finally {
				await Effect.runPromise(session.close());
			}
		}
	} finally {
		if (socket) process.env["PIREX_CODEX_SOCKET"] = socket;
		if (saved === undefined) delete process.env["PIREX_CODEX_BIN"];
		else process.env["PIREX_CODEX_BIN"] = saved;
	}
});

test("cancelling a Claude tool call interrupts its program", async () => {
	const running = Promise.withResolvers<void>();
	const interrupted = Promise.withResolvers<void>();
	const { instance } = claudeCodeServer("pirex", {
		...codeMode,
		execute: () =>
			Effect.sync(running.resolve).pipe(
				Effect.andThen(Effect.never),
				Effect.onInterrupt(() => Effect.sync(interrupted.resolve)),
			),
	});
	const client = new Client({ name: "test", version: "1" });
	const [host, peer] = InMemoryTransport.createLinkedPair();
	await instance.connect(host);
	onTestFinished(async () => {
		await client.close();
		await instance.close();
	});
	await client.connect(peer);
	const abort = new AbortController();
	const call = client.callTool({ name: "pirex_execute", arguments: { code: "wait" } }, undefined, {
		signal: abort.signal,
	});
	const rejected = assert.rejects(call);
	await running.promise;
	abort.abort();
	await rejected;
	await interrupted.promise;
});
