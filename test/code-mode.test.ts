import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CODE_MODE_TOOL_NAME, createPirexCodeMode } from "@/code-mode.ts";
import { drainDisplays } from "@/display.ts";
import type { RunManifest, TranscriptEntry } from "@/domain.ts";
import { readEvents, writeJsonAtomic } from "@/fsutil.ts";
import { childPaths, runPaths } from "@/layout.ts";
import { paneMcpServer } from "@/mcp.ts";
import { redOverBlue } from "./fixtures/png.ts";
import { linkFile } from "./fixtures/platform.ts";

let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-codemode-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeRun(name: string, access: RunManifest["access"] = "full"): { runDir: string; workspace: string } {
	const workspace = path.join(tmp, name, "ws");
	const runDir = path.join(tmp, name, "run");
	fs.mkdirSync(workspace, { recursive: true });
	fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
	const manifest: RunManifest = {
		runId: name,
		createdAt: new Date().toISOString(),
		workspace,
		task: "code mode test",
		agent: "claude",
		childAgent: null,
		access,
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, manifest);
	return { runDir, workspace };
}

function parseResult(res: { text: string; isError: boolean }): Record<string, unknown> {
	return JSON.parse(res.text) as Record<string, unknown>;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
	const content = Array.isArray(result.content) ? result.content : [];
	const first = content[0] as { type?: string; text?: string } | undefined;
	return first?.type === "text" && typeof first.text === "string" ? first.text : "";
}

test("paneMcpServer always attaches codeMode with empty env and full tool guidance", () => {
	const { runDir } = makeRun("pane-spec");
	const spec = paneMcpServer(runDir);
	assert.deepEqual(spec.env, {});
	assert.ok(spec.codeMode);
	assert.match(spec.codeMode.description, /tools\.pirex\.delegate/);
	assert.match(spec.codeMode.description, /tools\.pirex\.agents/);
	assert.match(spec.codeMode.description, /tools\.pirex\.children/);
	assert.match(spec.codeMode.description, /tools\.pirex\.send_message/);
	assert.match(spec.codeMode.description, /tools\.pirex\.cancel_child/);
	assert.match(spec.codeMode.description, /tools\.pirex\.display/);
	assert.match(spec.codeMode.description, /Top-level `await`/);
});

test("only fresh parents can set a safe terminal title, once across runtimes", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const { runDir } = makeRun("set-title");
			const invoke = (title: string) => `return await tools.pirex.set_title({ title: ${JSON.stringify(title)} })`;
			for (const spec of [paneMcpServer(runDir), paneMcpServer(runDir, "c-1234567890", true)]) {
				assert.doesNotMatch(spec.codeMode!.description, /set_title/);
				assert.equal((yield* spec.codeMode!.execute(invoke("Blocked"))).isError, true);
			}
			const mode = paneMcpServer(runDir, undefined, true).codeMode!;
			assert.match(mode.description, /tools.pirex.set_title/);
			assert.equal((yield* mode.execute(invoke("  \n"))).isError, true);
			const result = yield* mode.execute(invoke("  Login\n tests\x07\x1b  "));
			assert.equal(result.isError, false, result.text);
			assert.equal(JSON.parse(result.text).value.title, "Login tests??");
			const other = paneMcpServer(runDir, undefined, true).codeMode!;
			assert.equal((yield* other.execute(invoke("Replacement"))).isError, true);
			assert.equal(JSON.parse(fs.readFileSync(runPaths(runDir).title, "utf8")), "Login tests??");
		}),
	));

test("Code Mode runtime executes the six shared Pirex tools with structured rows and preserves validation", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const { runDir, workspace } = makeRun("all-tools", "supervised");
			const png = redOverBlue(8, 4);
			fs.writeFileSync(path.join(workspace, "chart.png"), png);
			fs.writeFileSync(path.join(tmp, "secret.png"), png);
			// Without the right to make a file link, `escape.png` is missing, and so refused as well.
			linkFile(path.join(tmp, "secret.png"), path.join(workspace, "escape.png"));

			const parentCodeMode = createPirexCodeMode(runDir);
			const res = yield* parentCodeMode.execute(`
		const first = await tools.pirex.delegate({ name: "Auth tests", task: "Write auth tests" });
		const second = await tools.pirex.delegate({ name: "Docs pass", task: "Update README" });
		const kids = await tools.pirex.children();
		const roster = await tools.pirex.agents();
		const sent = await tools.pirex.send_message({ to: first.child_id, text: "Focus on token refresh" });
		const shown = await tools.pirex.display({ path: "chart.png", markdown: "**Chart**" });
		const cancelled = await tools.pirex.cancel_child({ child_id: second.child_id });
		return {
			ids: [first.child_id, second.child_id],
			childCount: kids.children.length,
			usage: kids.usage,
			agentRelations: roster.agents.map(a => [a.id, a.relation, a.status]),
			sentTo: sent.to,
			sentId: sent.id,
			displayed: shown.displayed,
			cancelled: cancelled.cancelled,
		};
	`);

			assert.equal(res.isError, false, res.text);
			const parsed = parseResult(res);
			assert.equal(parsed["ok"], true);
			const value = parsed["value"] as {
				ids: string[];
				childCount: number;
				usage: { started: number; working: number };
				agentRelations: [string, string, string][];
				sentTo: string;
				sentId: string;
				displayed: boolean;
				cancelled: boolean;
			};
			assert.equal(value.ids.length, 2);
			assert.match(value.ids[0]!, /^c-[0-9a-f]{10}$/);
			assert.match(value.ids[1]!, /^c-[0-9a-f]{10}$/);
			assert.equal(value.childCount, 2);
			assert.deepEqual(value.usage, { started: 2, working: 2 });
			assert.deepEqual(value.agentRelations, [
				[value.ids[0]!, "your child", "working"],
				[value.ids[1]!, "your child", "working"],
			]);
			assert.equal(value.sentTo, value.ids[0]);
			assert.ok(value.sentId.length > 0);
			assert.equal(value.displayed, true);
			assert.equal(value.cancelled, true);

			// Verify side effects: display inbox, cancel file, and child perspective of agents().
			const displayed: TranscriptEntry[] = [];
			drainDisplays(runPaths(runDir).transcript, entry => displayed.push(entry));
			assert.equal(displayed.length, 1);
			assert.equal(displayed[0]!.text, "**Chart**");
			assert.ok(fs.existsSync(childPaths(runDir, value.ids[1]!).cancel));

			const childCodeMode = createPirexCodeMode(runDir, value.ids[0]);
			const childRoster = parseResult(yield* childCodeMode.execute("await tools.pirex.agents()"));
			assert.equal(childRoster["ok"], true);
			const childAgents = (childRoster["value"] as { agents: { id: string; relation: string }[] }).agents;
			assert.deepEqual(
				childAgents.map(a => [a.id, a.relation]),
				[
					["parent", "the coordinator that delegated your task"],
					[value.ids[1]!, "sibling"],
				],
			);

			// Validation & refusal parity.
			const badAgent = yield* parentCodeMode.execute(`await tools.pirex.delegate({ agent: "claude", task: "nope" })`);
			assert.equal(badAgent.isError, true);
			assert.match(badAgent.text, /provider.*model.*effort/);

			const escapeDisplay = yield* parentCodeMode.execute(`await tools.pirex.display({ path: "escape.png" })`);
			assert.equal(escapeDisplay.isError, true);
			assert.match(escapeDisplay.text, /Display failed/);

			const badMessage = yield* parentCodeMode.execute(
				`await tools.pirex.send_message({ to: "parent", text: "self" })`,
			);
			assert.equal(badMessage.isError, true);
			assert.match(badMessage.text, /Message refused/);
			assert.ok(readEvents(runPaths(runDir).events).some(event => event.type === "message_refused"));
		}),
	));

test("Code Mode enforces bounds, restricts host capabilities, and does not leak host errors", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const { runDir } = makeRun("bounds");
			const codeMode = createPirexCodeMode(runDir, undefined, {
				maxProgramBytes: 256,
				timeoutMs: 150,
				maxToolCalls: 2,
				maxOutputBytes: 200,
			});

			// Empty input.
			const empty = yield* codeMode.execute("   ");
			assert.equal(empty.isError, true);
			assert.match(empty.text, /InvalidInput/);

			// Program size bound.
			const tooBig = yield* codeMode.execute(`return "${"x".repeat(300)}"`);
			assert.equal(tooBig.isError, true);
			assert.match(tooBig.text, /ProgramTooLarge/);

			// Capability confinement.
			const confined = parseResult(
				yield* codeMode.execute(`return [typeof process, typeof Bun, typeof fetch, typeof setTimeout].join(",")`),
			);
			assert.equal(confined["ok"], true);
			assert.equal(confined["value"], "undefined,undefined,undefined,undefined");

			const fsImport = yield* codeMode.execute(`import fs from "node:fs"; return fs`);
			assert.equal(fsImport.isError, true);
			assert.match(fsImport.text, /Cannot import/);

			// Tool call bound.
			const tooManyCalls = yield* codeMode.execute(`
		await tools.pirex.children();
		await tools.pirex.children();
		await tools.pirex.children();
	`);
			assert.equal(tooManyCalls.isError, true);
			assert.match(tooManyCalls.text, /ToolCallLimitExceeded/);

			// Timeout bound.
			const timedOut = yield* codeMode.execute(`while (true) {}`);
			assert.equal(timedOut.isError, true);
			assert.match(timedOut.text, /TimeoutExceeded/);

			// Output size bound.
			const bigOutput = parseResult(yield* codeMode.execute(`return "a".repeat(500)`));
			assert.equal(bigOutput["ok"], true);
			assert.equal(bigOutput["truncated"], true);

			// Keep the wire response parseable if JSON encoding pushes it over the response limit.
			const tinyResponse = createPirexCodeMode(runDir, undefined, { maxResponseBytes: 256 });
			const oversized = yield* tinyResponse.execute('return "x".repeat(512)');
			assert.equal(oversized.isError, true);
			assert.equal(JSON.parse(oversized.text).error.kind, "ResponseTooLarge");

			// Host error sanitization: missing manifest should not leak host path.
			const missingDir = path.join(tmp, "nonexistent-secret-dir-999");
			const brokenMode = createPirexCodeMode(missingDir);
			const failed = yield* brokenMode.execute(`await tools.pirex.agents()`);
			assert.equal(failed.isError, true);
			assert.match(failed.text, /Pirex tool failed unexpectedly/);
			assert.doesNotMatch(failed.text, /nonexistent-secret-dir-999/);
		}),
	));

test("stdio MCP server exposes only pirex_execute and runs Code Mode end-to-end", async () => {
	const { runDir } = makeRun("stdio");
	const spec = paneMcpServer(runDir);
	const client = new Client({ name: "test-codemode", version: "1" });
	await client.connect(
		new StdioClientTransport({
			command: spec.command,
			args: [...spec.args],
			stderr: "ignore",
		}),
	);
	onTestFinished(() => client.close());

	const tools = (await client.listTools()).tools;
	assert.deepEqual(
		tools.map(t => t.name),
		[CODE_MODE_TOOL_NAME],
	);
	assert.deepEqual(tools[0]!.inputSchema.required, ["code"]);

	// Legacy tool names are not exposed.
	for (const legacy of ["display", "send_message", "agents", "delegate", "children", "cancel_child"]) {
		const rejected = await client.callTool({ name: legacy, arguments: {} });
		assert.equal(rejected.isError, true);
	}

	// Non-string code argument is rejected.
	const badArg = await client.callTool({ name: CODE_MODE_TOOL_NAME, arguments: { code: 123 } });
	assert.equal(badArg.isError, true);

	// End-to-end script over stdio.
	const execRes = await client.callTool({
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `
				const job = await tools.pirex.delegate({ name: "Stdio worker", task: "Check build" });
				const kids = await tools.pirex.children();
				return { id: job.child_id, started: kids.usage.started };
			`,
		},
	});
	assert.equal(execRes.isError, false, toolText(execRes));
	const payload = JSON.parse(toolText(execRes)) as { ok: boolean; value: { id: string; started: number } };
	assert.equal(payload.ok, true);
	assert.match(payload.value.id, /^c-[0-9a-f]{10}$/);
	assert.equal(payload.value.started, 1);
});
