import { Cause, Effect, Exit } from "effect";
// The agent runtimes, driven for real: an ACP agent (the SDK-built fixture), the installed Codex app-server against a
// local fake Responses API, the installed Claude Code (through the Claude Agent SDK) against a local fake Messages API,
// and (with PIREX_LIVE=1) the signed-in Claude Code. Attachments are checked on the wire: the blocks the ACP agent
// received, the request bodies Codex and Claude Code sent upstream.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, onTestFinished, test } from "bun:test";
import { attempt, Result } from "@/effect.ts";
import { paneMcpServer } from "@/mcp.ts";
import { AcpSession } from "@/agents/acp.ts";
import { ClaudeSession, claudeBin } from "@/agents/claude.ts";
import { CodexSession, codexErrorInfo } from "@/agents/codex.ts";
import { codexEndpoint } from "@/agents/codex-server.ts";
import { OpenCodeSession } from "@/agents/opencode.ts";
import { acpFailure, antigravityFailure } from "@/agents/acp.ts";
import { classifyFailure } from "@/agents/failures.ts";
import { JsonRpcError, JsonRpcProcess } from "@/agents/jsonrpc.ts";
import { exhaustedReset } from "@/agents/limits.ts";
import { deliveryText, parseDelivery } from "@/parent.ts";
import {
	defaultModel,
	parseAgentRef,
	registerAgent,
	registeredAgents,
	resolveAgentRef,
	startAgent,
	unregisterAgent,
} from "@/agents/registry.ts";
import type { AgentEvent, AgentSession, TurnOutcome } from "@/agents/types.ts";
import { importFile } from "@/attachments.ts";
import { CONTINUE_PROMPT, Conversation, type RecoveryEvent } from "@/conversation.ts";
import { endsBusy, readTranscript } from "@/transcript.ts";
import type { Attachment, SessionRecord, TranscriptEntry } from "@/domain.ts";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parseRecord, recordKind, Records } from "@/domain.ts";
import { readRecord, writeJsonAtomic } from "@/fsutil.ts";
import { paneModels } from "@/models.ts";
import { lastUserBlocks, startFakeMessagesServer } from "./fixtures/fake-messages-server.ts";
import { readPromptLog } from "./fixtures/prompt-log.ts";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.ts";
import { cleanupTestCodex, scriptedServer, serverExited } from "./fixtures/scripted-codex.ts";
import { encodePng, redOverBlue } from "./fixtures/png.ts";
import { startFakeOpenCode } from "./fixtures/fake-opencode.ts";
import { recoveryClock, withinSeconds } from "./fixtures/recovery-clock.ts";
import { removeDir, WINDOWS, writeScript } from "./fixtures/platform.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
const fakeAcp = { command: process.execPath, args: [FAKE_ACP], env: {} };
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-agents-"));
});
afterAll(() => removeDir(tmp));
beforeEach(() => setEnv({ PIREX_CODEX_SOCKET: undefined }));

const sha = (data: Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** Attachments as the composer makes them: an image, a text file, and a binary file, stored in `dir`. */
function attachments(dir: string): { png: Buffer; image: Attachment; notes: Attachment; blob: Attachment } {
	const png = redOverBlue(24, 12);
	fs.writeFileSync(path.join(dir, "shot.png"), png);
	fs.writeFileSync(path.join(dir, "notes.md"), "# Notes\nthe header is off by 2px\n");
	fs.writeFileSync(path.join(dir, "data.bin"), Uint8Array.from([0, 1, 2, 3, 255]));
	const store = path.join(dir, "attachments");
	return {
		png,
		image: importFile("shot.png", store, { cwd: dir }),
		notes: importFile("notes.md", store, { cwd: dir }),
		blob: importFile("data.bin", store, { cwd: dir }),
	};
}

const prompts = readPromptLog;

/** A Messages API content block, as far as these tests read it. */
const ClaudeBlock = recordKind(
	"Messages API content block",
	obj(
		{
			type: str(),
			text: opt(str()),
			title: opt(str()),
			source: opt(obj({ type: str(), media_type: str(), data: str() }, { open: true })),
		},
		{ open: true },
	),
);

/**
 * Set (or with undefined, unset) environment variables for the running test; only these are put back when it ends.
 * (Restoring a whole saved `process.env` from a test that timed out would clobber the tests running after it.)
 */
test("startup prefers Codex, Claude, agy, then OpenCode before bundled Claude", () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "default-agent-"));
	setEnv({
		PATH: cwd,
		PIREX_AGENT: undefined,
		PIREX_AGENTS_FILE: path.join(cwd, "agents.json"),
		PIREX_CODEX_BIN: undefined,
		PIREX_CLAUDE_BIN: undefined,
		PIREX_OPENCODE_BIN: undefined,
	});
	for (const name of ["opencode", "agy", "claude", "codex"]) {
		const file = writeScript(path.join(cwd, name), "#!/bin/sh\n");
		assert.equal(defaultModel().agent, name);
		fs.unlinkSync(file);
	}
	for (const name of ["opencode", "agy", "claude", "codex"]) {
		writeScript(path.join(cwd, name), "#!/bin/sh\n");
		assert.equal(defaultModel().agent, name);
	}
});

function setEnv(changes: Record<string, string | undefined>): void {
	const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
	const apply = (values: Record<string, string | undefined>): void => {
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	apply(changes);
	onTestFinished(() => apply(before));
}

function collect(session: AgentSession): { events: AgentEvent[]; idle: () => Promise<TurnOutcome> } {
	const events: AgentEvent[] = [];
	const waiters: ((outcome: TurnOutcome) => void)[] = [];
	session.on(event => {
		events.push(event);
		if (event.type === "idle") for (const waiter of waiters.splice(0)) waiter(event.outcome);
	});
	return { events, idle: () => new Promise(resolve => waiters.push(resolve)) };
}

test("agent references and the ACP registry", () => {
	assert.equal(resolveAgentRef("opencode:example/org/model"), "opencode:example/org/model");
	assert.throws(() => registerAgent("opencode", fakeAcp), /built in/);
	assert.deepEqual(parseAgentRef("codex"), { name: "codex", model: undefined });
	assert.deepEqual(parseAgentRef("claude:claude-opus-5-5"), { name: "claude", model: "claude-opus-5-5" });
	assert.throws(() => parseAgentRef("not a name"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	try {
		assert.throws(() => resolveAgentRef("fake"), /unknown agent "fake"/);
		registerAgent("fake", fakeAcp);
		assert.equal(resolveAgentRef("fake:some-model"), "fake:some-model");
		assert.deepEqual(registeredAgents().get("fake"), fakeAcp);
		assert.throws(() => registerAgent("codex", fakeAcp), /built in/);
		assert.equal(unregisterAgent("fake"), true);
		assert.equal(registeredAgents().size, 0);
	} finally {
		delete process.env["PIREX_AGENTS_FILE"];
	}
});

test.skipIf(!Bun.which(process.env["PIREX_OPENCODE_BIN"] || "opencode"))(
	"native OpenCode sends a turn to a local provider and resumes it",
	async () => {
		const cwd = fs.mkdtempSync(path.join(tmp, "opencode-"));
		const requests: string[] = [];
		let invoked = false;
		const working = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const api = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = await req.text();
				requests.push(body);
				if (body.includes("Pause for interrupt") && !body.includes("Replacement prompt")) {
					working.resolve();
					await release.promise;
				}
				const tool =
					!invoked &&
					JSON.parse(body).tools?.find((t: { function: { name: string } }) =>
						t.function.name.endsWith("pirex_execute"),
					);
				if (tool) invoked = true;
				const delta = tool
					? {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_test",
									type: "function",
									function: { name: tool.function.name, arguments: JSON.stringify({ code: "return 42" }) },
								},
							],
						}
					: { role: "assistant", content: "Local reply" };
				const chunk = {
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 123,
					model: "echo",
					choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		onTestFinished(() => api.stop(true));
		setEnv({
			XDG_CONFIG_HOME: cwd,
			XDG_DATA_HOME: cwd,
			XDG_CACHE_HOME: cwd,
			XDG_STATE_HOME: cwd,
			PIREX_TEST_KEY: "fake",
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				model: "localtest/echo",
				providers: {
					localtest: {
						name: "Local",
						env: ["PIREX_TEST_KEY"],
						package: "@opencode/ai/providers/openai-compatible",
						settings: { baseURL: `${api.url}v1` },
						models: { echo: { name: "Echo" }, other: { name: "Other" } },
					},
				},
			}),
		});
		const { Service } = await import("@opencode/client/service");
		const { OpenCode } = await import("@opencode/client");
		const { openCodeState } = await import("@/agents/opencode-server.ts");
		const state = openCodeState();
		const file = path.join(state, "opencode", "service.json");
		onTestFinished(() => Service.stop({ file }));
		const mcp = paneMcpServer(cwd);
		const options = {
			cwd,
			access: "full" as const,
			instructions: "Pirex test instructions",
			mcpServers: [mcp],
		};
		const session = await Effect.runPromise(startAgent("opencode:localtest/echo", options));
		const pid = JSON.parse(fs.readFileSync(file, "utf8")).pid;
		try {
			await assert.rejects(
				Effect.runPromise(
					startAgent("opencode", {
						cwd,
						access: "full",
						resume: session.sessionId,
					}),
				),
				/already attached to another Pirex pane/,
			);
			const endpoint = await Service.discover({ file });
			assert.ok(endpoint?.auth);
			const headers = Service.headers({ url: endpoint.url, auth: endpoint.auth });
			const sibling = await Effect.runPromise(
				startAgent("opencode", { ...options, mcpServers: [paneMcpServer(cwd, "c-1234567890")] }),
			);
			try {
				assert.notEqual(session.sessionId, sibling.sessionId);
				const shared = OpenCode.make({ baseUrl: endpoint.url, headers });
				for (const sessionID of [session.sessionId, sibling.sessionId]) {
					assert.equal((await shared.session.get({ sessionID })).id, sessionID);
				}
				assert.equal(
					JSON.parse(fs.readFileSync(path.join(state, "routes", sibling.sessionId), "utf8")).childId,
					"c-1234567890",
				);
			} finally {
				await Effect.runPromise(sibling.close());
			}
			assert.ok(!fs.existsSync(path.join(state, "routes", sibling.sessionId)));
			assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, pid);
			const { idle, events } = collect(session);
			const done = idle();
			session.send("First local message");
			assert.deepEqual(await done, { status: "completed", text: "Local reply" });
			assert.ok(
				requests.some(body => body.includes("Pirex test instructions") && body.includes("First local message")),
			);
			assert.ok(events.some(e => e.type === "tool" && e.name.endsWith("pirex_execute")));
			assert.ok(events.some(e => e.type === "tool-done" && e.ok && e.output?.includes("42")));
		} finally {
			await Effect.runPromise(session.close());
		}
		assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, pid);
		const resumed = await Effect.runPromise(startAgent("opencode", { ...options, resume: session.sessionId }));
		try {
			assert.equal(resumed.model, "localtest/echo");
			const { idle, events } = collect(resumed);
			const done = idle();
			resumed.send("Second local message");
			assert.equal((await done).text, "Local reply");
			assert.ok(requests.some(body => body.includes("First local message") && body.includes("Second local message")));
			await Effect.runPromise(resumed.setModel!("localtest/other"));
			assert.equal(resumed.model, "localtest/other");
			const redirected = idle();
			resumed.send("Pause for interrupt");
			await working.promise;
			resumed.send("Replacement prompt", [], { immediate: true });
			assert.deepEqual(await redirected, { status: "completed", text: "Local reply" });
			assert.ok(requests.some(body => body.includes("Replacement prompt")));
			assert.equal(events.filter(e => e.type === "idle").length, 2);
		} finally {
			release.resolve();
			await Effect.runPromise(resumed.close());
		}
		assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, pid);
	},
	30000,
);

test("a confirmed parent choice restores the model and effort on a new session", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "model-default-"));
	const options = { cwd, access: "full" as const };
	setEnv({ PIREX_AGENTS_FILE: path.join(cwd, "agents.json"), PIREX_AGENT: undefined });
	let conversation: Conversation | undefined;
	try {
		registerAgent("fake", { ...fakeAcp, env: { FAKE_ACP_EFFORT: "1" } });
		const session = await Effect.runPromise(startAgent("fake", options));
		conversation = new Conversation(session, path.join(cwd, "transcript.jsonl"));
		const record: SessionRecord = {
			agent: "fake",
			sessionId: session.sessionId,
			model: session.model ?? null,
			startedAt: "",
			updatedAt: "",
		};
		const source = paneModels({
			conversation,
			record,
			options,
			sessionFile: path.join(cwd, "session.json"),
			updateRun() {},
		});
		const catalog = await Effect.runPromise(source.open("fake"));
		const smart = catalog.models.find(m => m.id === "fake-smart")!;
		assert.deepEqual(smart.efforts, ["low", "high"]);
		await Effect.runPromise(catalog.select(smart, "low"));
		const reopened = await Effect.runPromise(source.open("fake"));
		await Effect.runPromise(
			reopened.select(
				reopened.models.find(m => m.current)!,
				"high",
			),
		);
		assert.equal(record.effort, "high");
		const preference = defaultModel();
		assert.deepEqual(preference, { agent: "fake:fake-smart", effort: "high" });
		const next = await Effect.runPromise(startAgent(preference.agent, { ...options, effort: preference.effort }));
		try {
			assert.equal(next.model, "fake-smart");
			assert.equal((await Effect.runPromise(next.listModels!()))?.find(m => m.current)?.effort, "high");
		} finally {
			await Effect.runPromise(next.close());
		}
		process.env["PIREX_AGENT"] = "codex";
		assert.deepEqual(defaultModel(), { agent: "codex" });
	} finally {
		await Effect.runPromise(conversation?.close() ?? Effect.void);
	}
});

test("selecting the recorded effort still applies it when the live ACP effort differs", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "model-live-effort-"));
	const options = { cwd, access: "full" as const };
	setEnv({ PIREX_AGENTS_FILE: path.join(cwd, "agents.json"), PIREX_AGENT: undefined });
	let conversation: Conversation | undefined;
	try {
		registerAgent("fake", { ...fakeAcp, env: { FAKE_ACP_EFFORT: "1" } });
		const session = await Effect.runPromise(startAgent("fake", options));
		conversation = new Conversation(session, path.join(cwd, "transcript.jsonl"));
		// The record says high, but the agent itself runs on low (e.g. a config_option_update changed it).
		const record: SessionRecord = {
			agent: "fake",
			sessionId: session.sessionId,
			model: session.model ?? null,
			effort: "high",
			startedAt: "",
			updatedAt: "",
		};
		const source = paneModels({ conversation, record, options, sessionFile: path.join(cwd, "session.json") });
		const catalog = await Effect.runPromise(source.open("fake"));
		const current = catalog.models.find(m => m.current)!;
		assert.equal(current.effort, "low");
		assert.equal(await Effect.runPromise(catalog.select(current, "high")), "applied");
		assert.equal((await Effect.runPromise(session.listModels!()))?.find(m => m.current)?.effort, "high");
		assert.equal(record.effort, "high");
	} finally {
		await Effect.runPromise(conversation?.close() ?? Effect.void);
	}
});

test("ACP: a task runs to its outcome, with tool activity", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await Effect.runPromise(
		AcpSession.start("fake", fakeAcp, { cwd, access: "full", instructions: "be brief" }),
	);
	try {
		assert.ok(session.sessionId);
		const { events, idle } = collect(session);
		const done = idle();
		session.send("create hello.txt");
		const outcome = await done;
		assert.equal(outcome.status, "completed");
		assert.equal(outcome.text, "done: create hello.txt");
		assert.deepEqual(
			events.map(event => event.type),
			["busy", "prompt-accepted", "tool", "tool-output", "tool-done", "message", "idle"],
		);
		assert.equal(
			fs.readFileSync(path.join(cwd, "pirex-fixture", "create-hello-txt.txt"), "utf8"),
			"create hello.txt\n",
		);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP: only the first approval answer counts, and full access bypasses the question", async () => {
	for (const access of ["supervised", "full"] as const) {
		const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
		const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access }));
		try {
			const { events, idle } = collect(session);
			session.on(event => {
				if (event.type !== "approval") return;
				event.request.respond(false);
				event.request.respond(true);
			});
			const done = idle();
			session.send("write [ask]");
			assert.equal((await done).text, access === "full" ? "done: write" : "declined: write");
			const tools = events.flatMap(event => (event.type === "approval" ? [event.request.tool] : []));
			assert.deepEqual(tools, access === "full" ? [] : ["edit"]);
		} finally {
			await Effect.runPromise(session.close());
		}
	}
});

test("ACP: input sent while busy runs next, in the same busy period; interrupt cancels", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		const { events, idle } = collect(session);
		let done = idle();
		session.send("first");
		session.send("second");
		let outcome = await done;
		assert.equal(outcome.text, "done: second");
		assert.equal(events.filter(event => event.type === "busy").length, 1, "one busy period");
		done = idle();
		session.send("long [slow:20000]");
		await waitUntil(() => events.filter(event => event.type === "prompt-accepted").length === 3);
		await Effect.runPromise(session.interrupt());
		outcome = await done;
		assert.equal(outcome.status, "interrupted");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("claudeBin skips a directory named claude on PATH for the executable after it", () => {
	const root = fs.mkdtempSync(path.join(tmp, "claude-path-"));
	const first = path.join(root, "first");
	const second = path.join(root, "second");
	fs.mkdirSync(path.join(first, WINDOWS ? "claude.cmd" : "claude"), { recursive: true, mode: 0o755 });
	fs.mkdirSync(second);
	const claude = writeScript(path.join(second, "claude"), "#!/bin/sh\n");
	setEnv({ PATH: [first, second].join(path.delimiter), PIREX_CLAUDE_BIN: undefined });
	assert.equal(claudeBin(), claude);
});

test("JSON-RPC: closing a process that could not start returns at once", async () => {
	let reason = "";
	const rpc = new JsonRpcProcess(path.join(tmp, "no-such-agent"), [], {
		cwd: tmp,
		handlers: { exit: why => (reason = why) },
	});
	await within(Effect.runPromise(rpc.close()), "close");
	assert.match(reason, /could not start/);
	await assert.rejects(Effect.runPromise(rpc.request("ping", {})), /has ended|could not start/);
});

test("ACP: a tool's growing content is shown once per item", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		const { events, idle } = collect(session);
		const done = idle();
		session.send("[progress]");
		assert.equal((await done).status, "completed");
		const output = events.flatMap(event => (event.type === "tool-output" ? [event.text] : []));
		assert.deepEqual(output, ["line a\n", "line b\n"]);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP: a prompt queued behind a failed one settles the busy period on its own outcome", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		const { events, idle } = collect(session);
		const done = idle();
		session.send("work [fail:overloaded]");
		session.send("second");
		const outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(outcome.failure, undefined);
		assert.equal(outcome.text, "done: second");
		assert.equal(events.filter(event => event.type === "busy").length, 1, "one busy period");
	} finally {
		await Effect.runPromise(session.close());
	}
});

const hasCodex = Result.getOrElse(
	attempt(
		() => Bun.spawnSync(["codex", "--version"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0,
	),
	() => false,
);

test("Codex phases and async questions reach live and persisted messages without duplicating options", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-questions-"));
	const thought = "One line\n" + "more ".repeat(90) + "last line";
	const text = "Which scope?\n1. All\n2. Selected\n\nAny notes?\n";
	const questions = [
		{ title: "Which scope?", options: ["All", "Selected"] },
		{ title: "Any notes?", options: null },
	];
	const items = [
		{ text, delivery: "async", questions, phase: "commentary" },
		{ text: "Done", phase: "final_answer" },
		{ text: "Unspecified", phase: null },
		{ text: "Future", phase: "unknown" },
		{ text: "Malformed", delivery: "async", questions: [{ title: "Invalid", options: ["A", 1] }] },
		{ text: "Empty", delivery: "async", questions: [] },
		{ text: "Ordinary", questions },
	];
	const session = await scriptedCodex(
		cwd,
		`
		send({ id, result: { thread: { id: "thread" } } });
		if (method === "turn/start") {
			const reasoning = { type: "reasoning", summary: [${JSON.stringify(thought)}] };
			send({ method: "item/completed", params: { item: reasoning } });
			for (const item of ${JSON.stringify(items)}) {
				send({ method: "item/completed", params: { item: { type: "agentMessage", ...item } } });
			}
		}
	`,
	);
	const { events } = collect(session);
	const transcript = path.join(cwd, "transcript.jsonl");
	const conversation = new Conversation(session, transcript);
	try {
		const live: TranscriptEntry[] = [];
		conversation.on(event => {
			if (event.type === "entry" && event.entry.kind === "message") live.push(event.entry);
		});
		conversation.send("Ask me");
		await waitUntil(() => live.length === items.length);
		const expected = [
			{ text, questions, phase: "commentary" },
			{ text: "Done", phase: "final_answer" },
			{ text: "Unspecified" },
			{ text: "Future" },
			{ text: "Malformed" },
			{ text: "Empty" },
			{ text: "Ordinary" },
		];
		assert.deepEqual(
			events.filter(e => e.type === "message"),
			expected.map(message => ({ type: "message", ...message })),
		);
		assert.deepEqual(
			live.map(({ at: _at, agent: _agent, kind: _kind, ...message }) => message),
			expected,
		);
		const savedEntries = readTranscript(transcript);
		assert.deepEqual(
			savedEntries.filter(entry => entry.kind === "message"),
			live,
		);
		assert.equal(savedEntries.find(entry => entry.kind === "reasoning")?.text, thought);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

/** A Codex session on a scripted app-server (`script`: the body of its message loop, given `id`, `method`, `params`, `send`). */
async function scriptedCodex(cwd: string, script: string): Promise<CodexSession> {
	const bin = scriptedServer(
		cwd,
		`
	if (id === undefined) return;
	if (method === "initialize" || method === "thread/start") return send({ id, result: { thread: { id: "thread" } } });
	${script}
`,
	);
	const saved = process.env["PIREX_CODEX_BIN"];
	process.env["PIREX_CODEX_BIN"] = bin;
	try {
		return await Effect.runPromise(CodexSession.start("codex", { cwd, access: "full" }));
	} finally {
		if (saved === undefined) delete process.env["PIREX_CODEX_BIN"];
		else process.env["PIREX_CODEX_BIN"] = saved;
	}
}

/** `promise`, or a failure naming `what` after `ms`. */
const within = <T>(promise: Promise<T>, what: string, ms = 5_000): Promise<T> =>
	Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms)),
	]);

test("Codex: a turn that starts and completes before turn/start's response still ends the busy period", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-early-"));
	const session = await scriptedCodex(
		cwd,
		`
		const turn = { id: "t1" };
		send({ method: "turn/started", params: { threadId: "thread", turn } });
		send({ method: "item/completed", params: { threadId: "thread", item: { id: "m1", type: "agentMessage", text: "early done" } } });
		send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
		send({ id, result: { turn } });
	`,
	);
	try {
		const { idle } = collect(session);
		const done = idle();
		session.send("go");
		const outcome = await within(done, "the busy period to end");
		assert.equal(outcome.status, "completed");
		assert.equal(outcome.text, "early done");
		assert.equal(session.busy, false);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("Codex: a steer that arrives after its turn ended runs as a new busy period, and its failure is reported", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-steer-"));
	const session = await scriptedCodex(
		cwd,
		`
		const text = params?.input?.[0]?.text ?? "";
		if (method === "turn/steer") {
			// Complete the turn while the steer is in flight, then reject the steer.
			const turn = { id: "t1", status: "completed" };
			send({ method: "item/completed", params: { threadId: "thread", item: { id: "m1", type: "agentMessage", text: "first done" } } });
			send({ method: "turn/completed", params: { threadId: "thread", turn } });
			send({ id, error: { code: -32600, message: "no active turn" } });
		} else if (method === "turn/start" && text.includes("refuse")) {
			send({ id, error: { code: -32600, message: "turn refused" } });
		} else if (method === "turn/start") {
			const turn = { id: "t1" };
			send({ id, result: { turn } });
			send({ method: "turn/started", params: { threadId: "thread", turn } });
		} else send({ id, result: {} });
	`,
	);
	try {
		const { events, idle } = collect(session);
		const first = idle();
		session.send("work");
		await waitUntil(() => events.some(event => event.type === "prompt-accepted"), 5_000);
		session.send("steer, then refuse");
		assert.equal((await within(first, "the first busy period")).status, "completed");
		const second = idle();
		const outcome = await within(second, "the steer's busy period");
		assert.equal(outcome.status, "failed");
		assert.match(outcome.error ?? "", /turn refused/);
		assert.equal(events.filter(event => event.type === "busy").length, 2);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("Codex: a file change's paths given only when it completes reach its tool-done", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-paths-"));
	const session = await scriptedCodex(
		cwd,
		`
		const turn = { id: "t1" };
		send({ id, result: { turn } });
		send({ method: "turn/started", params: { threadId: "thread", turn } });
		send({ method: "item/started", params: { threadId: "thread", item: { id: "f1", type: "fileChange", status: "inProgress", changes: [] } } });
		send({ method: "item/completed", params: { threadId: "thread", item: { id: "f1", type: "fileChange", status: "completed", changes: [{ path: "src/a.ts", kind: "update" }] } } });
		send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
	`,
	);
	try {
		const { events, idle } = collect(session);
		const done = idle();
		session.send("edit");
		await within(done, "the turn");
		const finished = events.find(event => event.type === "tool-done");
		assert.ok(finished?.type === "tool-done");
		assert.deepEqual(finished.changedPaths, ["src/a.ts"]);
	} finally {
		await Effect.runPromise(session.close());
	}
});

function scriptRecorder(scripts: string[]) {
	const server = paneMcpServer(tmp);
	const mode = server.codeMode!;
	return {
		...server,
		codeMode: {
			description: mode.description,
			execute: (code: string) =>
				mode.execute(code).pipe(
					Effect.tap(result =>
						Effect.sync(() => {
							if (!result.isError && JSON.parse(result.text).value === 42) scripts.push(code);
						}),
					),
				),
		},
	};
}

test.skipIf(!hasCodex)("Codex panes share one server but isolate turns, tools and shutdown", async () => {
	const upstream = await startFakeResponsesServer();
	cleanupTestCodex("codex", path.join(tmp, "shared-home"));
	setEnv(upstream.codexHome(path.join(tmp, "shared-home")));
	const open = (scripts: string[]) =>
		Effect.runPromise(
			CodexSession.start("codex", {
				cwd: tmp,
				access: "full",
				mcpServers: [scriptRecorder(scripts)],
			}),
		);
	const sessions: CodexSession[] = [];
	const endpoint = await Effect.runPromise(codexEndpoint(tmp));
	const registration = path.join(path.dirname(endpoint.socketPath), "server.json");
	const pid = JSON.parse(fs.readFileSync(registration, "utf8")).pid;
	try {
		const a: string[] = [],
			b: string[] = [];
		const first = await open(a);
		sessions.push(first);
		const second = await open(b);
		sessions.push(second);

		assert.equal(JSON.parse(fs.readFileSync(registration, "utf8")).pid, pid);
		assert.notEqual(first.sessionId, second.sessionId);
		const left = collect(first),
			right = collect(second);
		const both = Promise.all([left.idle(), right.idle()]);
		first.send("left [pirex-execute]");
		second.send("right");
		const [one, two] = await both;
		assert.match(one.text, /handled: left/);
		assert.match(two.text, /handled: right/);
		assert.deepEqual(a, ["return 42"]);
		assert.deepEqual(b, []);
		// A copied Pirex run could have a distinct run lock but the same native ID.
		const duplicate = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"-e",
				`
			import { startPaneAgent } from ${JSON.stringify(new URL("../src/parent.ts", import.meta.url).href)};
			import { Effect } from ${JSON.stringify(new URL("../src/effect.ts", import.meta.url).href)};
			const opened = await Effect.runPromise(startPaneAgent("codex", {cwd:process.cwd(),access:"full"},
				{sessionId:${JSON.stringify(first.sessionId)}}, console.error));
			await Effect.runPromise(opened.session.close());
		`,
			],
			{ cwd: tmp, env: process.env, stderr: "pipe" },
		);
		const detail = await new Response(duplicate.stderr).text();
		assert.notEqual(await duplicate.exited, 0);
		assert.match(detail, /already attached to another Pirex pane/);
		assert.doesNotMatch(detail, /starting a new one/);
		first.send("cancel me [slow:2000]");
		const done = right.idle();
		second.send("survivor [pirex-execute]");
		await Effect.runPromise(first.close());
		assert.match((await done).text, /handled: survivor/);
		assert.deepEqual(b, ["return 42"]);
	} finally {
		for (const session of sessions) await Effect.runPromise(session.close());
		await upstream.close();
	}
	assert.equal((await Effect.runPromise(codexEndpoint(tmp))).socketPath, endpoint.socketPath);
	assert.equal(JSON.parse(fs.readFileSync(registration, "utf8")).pid, pid);
});

test("independent panes race to start one Codex and leave it available after both exit", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-start-"));
	const bin = scriptedServer(cwd, "");
	const source = Bun.pathToFileURL(path.resolve(import.meta.dir, "../src/agents/codex-server.ts")).href;
	const open = (name: string) =>
		Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"-e",
				`
		import { codexEndpoint } from ${JSON.stringify(source)};
		import { Effect } from ${JSON.stringify(new URL("../src/effect.ts", import.meta.url).href)};
		const endpoint = await Effect.runPromise(codexEndpoint(process.cwd()));
		await Bun.write(${JSON.stringify(name)}, endpoint.socketPath);
		await Bun.stdin.text();
	`,
			],
			{ cwd, env: { ...process.env, PIREX_CODEX_BIN: bin }, stdin: "pipe", stderr: "inherit" },
		);
	const first = open("first"),
		last = open("last");
	try {
		const read = (name: string) => fs.readFileSync(path.join(cwd, name), "utf8").trim();
		await waitUntil(() => ["first", "last"].every(name => fs.existsSync(path.join(cwd, name))), 5000);
		const socket = read("first");
		assert.equal(socket, read("last"));
		assert.match(read("starts"), /^\d+$/);
		first.kill("SIGKILL");
		await first.exited;
		assert.ok(fs.existsSync(socket));
		await last.stdin.end();
		assert.equal(await last.exited, 0);
		assert.ok(fs.existsSync(socket));
		setEnv({ PIREX_CODEX_BIN: bin });
		const endpoint = await Effect.runPromise(codexEndpoint(cwd));
		assert.equal(endpoint.socketPath, socket);
		assert.match(read("starts"), /^\d+$/);
	} finally {
		first.kill();
		last.kill();
	}
}, 12000);

test("Codex recovers the same thread on the next send after a shared server crash", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-crash-"));
	const bin = scriptedServer(
		cwd,
		`
		if (method === "initialize") return send({ id, result: {} });
		if (method === "thread/start") return send({ id, result: { thread: { id: "original" } } });
		if (method === "thread/resume") {
			globalThis.resumed = params.threadId;
			return send({ id, result: { thread: { id: params.threadId } } });
		}
		if (method === "turn/start") {
			if (!globalThis.resumed) return process.exit(1);
			const turn = { id: "t1", status: "completed" };
			send({ id, result: { turn } });
			send({ method: "item/completed", params: { item: { type: "agentMessage", text: globalThis.resumed } } });
			send({ method: "turn/completed", params: { turn } });
		}
	`,
	);
	setEnv({ PIREX_CODEX_BIN: bin });
	const session = await Effect.runPromise(CodexSession.start("codex", { cwd, access: "full" }));
	try {
		const { idle } = collect(session);
		const failed = idle();
		session.send("first");
		assert.equal((await failed).status, "failed");
		await serverExited(bin, cwd);
		const next = idle();
		session.send("continue");
		assert.equal((await next).text, "original");
		assert.equal(fs.readFileSync(path.join(cwd, "starts"), "utf8").trim().split("\n").length, 2);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test.skipIf(!hasCodex)("Codex native Pirex namespace", async () => {
	const upstream = await startFakeResponsesServer();
	const cwd = fs.mkdtempSync(path.join(tmp, "native-"));
	fs.mkdirSync(path.join(cwd, "children"));
	fs.writeFileSync(
		path.join(cwd, "run.json"),
		JSON.stringify({
			runId: "native",
			createdAt: new Date().toISOString(),
			workspace: cwd,
			task: "test",
			agent: "codex",
			childAgent: null,
			access: "full",
			rex: { sessionId: "unused", created: false },
			maxWorkerLaunches: null,
			keepWorkerPanes: true,
		}),
	);
	cleanupTestCodex("codex", path.join(cwd, "home"));
	setEnv(upstream.codexHome(path.join(cwd, "home")));
	try {
		let resume: string | undefined;
		for (const turn of ["start", "resume"]) {
			const session = await Effect.runPromise(
				CodexSession.start("codex", { cwd, resume, access: "full", mcpServers: [paneMcpServer(cwd)] }),
			);
			try {
				resume = session.sessionId;
				const done = collect(session).idle();
				session.send(`${turn} [native-pirex]`);
				const result = await done;
				assert.equal(result.status, "completed", result.error);
				const output = upstream.requests.at(-1)?.execOutput ?? "";
				assert.match(output, /No children yet/);
				assert.match(output, /Display failed/);
			} finally {
				await Effect.runPromise(session.close());
			}
		}
	} finally {
		await upstream.close();
	}
});

test.skipIf(!hasCodex)(
	"Codex app-server (the installed CLI, offline upstream): turns, and reopening the thread",
	async () => {
		const upstream = await startFakeResponsesServer();
		cleanupTestCodex("codex", path.join(tmp, "codex-home"));
		setEnv(upstream.codexHome(path.join(tmp, "codex-home")));
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-"));
		try {
			const scripts: string[] = [];
			const mcpServers = [scriptRecorder(scripts)];
			let session = await Effect.runPromise(
				CodexSession.start("codex", { cwd, access: "full", instructions: "be brief", mcpServers }),
			);
			const threadId = session.sessionId;
			try {
				assert.ok(threadId);
				assert.equal(session.model, upstream.model);
				const choice = (await Effect.runPromise(session.listModels())).find(
					m => m.defaultEffort && m.defaultEffort !== "high" && m.efforts?.includes("high"),
				);
				assert.ok(choice);
				await Effect.runPromise(session.setModel(choice.id, "high"));
				const { idle } = collect(session);
				const done = idle();
				session.send("Say hello from the app-server test [pirex-execute]");
				const outcome = await done;
				assert.equal(outcome.status, "completed", outcome.error);
				assert.match(outcome.text, /handled: Say hello from the app-server test/);
				assert.deepEqual(scripts, ["return 42"]);
				assert.equal(upstream.requests.at(-1)?.model, choice.id);
				assert.equal(upstream.requests.at(-1)?.effort, "high");
				await Effect.runPromise(session.setModel(choice.id));
				const reset = idle();
				session.send("Use the default effort");
				await reset;
				assert.equal(upstream.requests.at(-1)?.effort, choice.defaultEffort);
			} finally {
				await Effect.runPromise(session.close());
			}
			session = await Effect.runPromise(
				CodexSession.start("codex", { cwd, access: "full", resume: threadId, mcpServers }),
			);
			try {
				assert.equal(session.sessionId, threadId);
				const { idle } = collect(session);
				const done = idle();
				session.send("And again [pirex-execute]");
				assert.match((await done).text, /handled: And again/);
				assert.deepEqual(scripts, ["return 42", "return 42"]);
			} finally {
				await Effect.runPromise(session.close());
			}
			assert.ok(upstream.requests.length >= 2);
		} finally {
			await upstream.close();
		}
	},
);

test.skipIf(process.env["PIREX_LIVE"] !== "1")(
	"Claude (live, your Claude Code login): a turn and a mid-turn steer",
	async () => {
		const cwd = fs.mkdtempSync(path.join(tmp, "claude-"));
		const session = await Effect.runPromise(
			ClaudeSession.start("claude:claude-haiku-5-5", {
				cwd,
				access: "full",
				model: "claude-haiku-5-5",
			}),
		);
		try {
			const { events, idle } = collect(session);
			const done = idle();
			session.send("Run the shell command `sleep 6` with your Bash tool, then reply with exactly: FIRST");
			setTimeout(() => session.send("Before you reply, also create steer.txt containing the word steered."), 3000);
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.equal(fs.readFileSync(path.join(cwd, "steer.txt"), "utf8").trim(), "steered");
			assert.equal(events.filter(event => event.type === "busy").length, 1, "the steer joined the same busy period");
		} finally {
			await Effect.runPromise(session.close());
		}
	},
);

test("ACP wire: an image block, embedded text and blob resources, and a note per attachment", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-media-"));
	const { png, image, notes, blob } = attachments(cwd);
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		assert.deepEqual(session.promptCapabilities, { image: true, embeddedContext: true });
		const { idle } = collect(session);
		const done = idle();
		session.send("what is wrong in this screenshot?", [image, notes, blob]);
		const outcome = await done;
		assert.equal(
			outcome.text,
			"done: what is wrong in this screenshot? [got: image image/png, resource:text text/markdown, resource:blob application/octet-stream]",
		);
		const [prompt] = prompts(cwd);
		const [text, imageBlock, notesBlock, blobBlock] = prompt?.blocks ?? [];
		assert.match(
			text?.text ?? "",
			/^what is wrong in this screenshot\?\n\n\[Attachment 1: image "shot\.png" \(image\/png, 24x12, \d+ B\) saved at /,
		);
		assert.match(text?.text ?? "", /\[Attachment 3: file "data\.bin" \(application\/octet-stream, 5 B\)/);
		assert.deepEqual(imageBlock, {
			type: "image",
			mimeType: "image/png",
			bytes: png.length,
			sha256: sha(png),
			uri: Bun.pathToFileURL(image.path).href,
		});
		assert.deepEqual(notesBlock, {
			type: "resource:text",
			uri: Bun.pathToFileURL(notes.path).href,
			mimeType: "text/markdown",
			bytes: notes.bytes,
			sha256: notes.sha256,
		});
		assert.deepEqual(blobBlock, {
			type: "resource:blob",
			uri: Bun.pathToFileURL(blob.path).href,
			mimeType: "application/octet-stream",
			bytes: 5,
			sha256: blob.sha256,
		});
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP wire: an agent without image or embedded-context support gets resource links", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-plain-"));
	const { image, notes } = attachments(cwd);
	const session = await Effect.runPromise(
		AcpSession.start("plain", { ...fakeAcp, env: { FAKE_ACP_PLAIN: "1" } }, { cwd, access: "full" }),
	);
	try {
		assert.deepEqual(session.promptCapabilities, { image: false, embeddedContext: false });
		const { idle } = collect(session);
		const done = idle();
		session.send("look", [image, notes]);
		await done;
		const blocks = prompts(cwd)[0]?.blocks ?? [];
		assert.deepEqual(blocks.slice(1), [
			{
				type: "resource_link",
				uri: Bun.pathToFileURL(image.path).href,
				name: "shot.png",
				mimeType: "image/png",
				bytes: image.bytes,
			},
			{
				type: "resource_link",
				uri: Bun.pathToFileURL(notes.path).href,
				name: "notes.md",
				mimeType: "text/markdown",
				bytes: notes.bytes,
			},
		]);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP: an image sent while busy is queued with its prompt; images the agent sends back are stored and recorded", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-busy-"));
	const { png, image } = attachments(cwd);
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"));
	try {
		let done = Effect.runPromise(conversation.nextIdle());
		conversation.send("first", "user");
		conversation.send("also check this", "user", [image]);
		let outcome = await done;
		assert.equal(outcome.text, "done: also check this [got: image image/png]");
		const queued = prompts(cwd)[1]?.blocks.find(block => block.type === "image");
		assert.equal(queued?.sha256, sha(png), "the queued prompt carried the image");
		const steer = readTranscript(conversation.transcript).find(entry => entry.kind === "steer");
		assert.equal(steer?.attachments?.[0]?.sha256, image.sha256, "recorded as a steer with its attachment");

		done = Effect.runPromise(conversation.nextIdle());
		conversation.send("draw the fix [reply-image]", "user");
		outcome = await done;
		assert.equal(outcome.status, "completed");
		const media = readTranscript(conversation.transcript).filter(entry => entry.kind === "media");
		assert.deepEqual(
			media.map(entry => [
				entry.id ?? "agent",
				entry.attachments?.[0]?.kind,
				entry.attachments?.[0]?.mime,
				entry.attachments?.[0]?.width,
			]),
			[
				["write", "image", "image/png", 8],
				["agent", "image", "image/png", 8],
			],
			"one from the tool call, one from the agent's message",
		);
		for (const entry of media) {
			const stored = entry.attachments?.[0];
			assert.ok(
				stored && stored.path.startsWith(path.join(cwd, "convo", "attachments")),
				"stored beside the transcript",
			);
			assert.equal(sha(fs.readFileSync(stored.path)), stored.sha256);
		}
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

/** Hold the upstream response until the steer has been sent to the running CLI. */
function holdReply(prompt: string) {
	const received = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	return {
		received: received.promise,
		release: reply.resolve,
		async beforeReply(text: string) {
			if (!text.includes(prompt)) return;
			received.resolve();
			await reply.promise;
		},
	};
}

test.skipIf(!hasCodex)(
	"Codex wire (the installed CLI, offline upstream): images as input_image, text files inline, steering with an image",
	async () => {
		const turn = holdReply("think about it");
		const upstream = await startFakeResponsesServer(turn.beforeReply);
		cleanupTestCodex("codex", path.join(tmp, "codex-media-home"));
		setEnv(upstream.codexHome(path.join(tmp, "codex-media-home")));
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-media-"));
		const { png, image, notes } = attachments(cwd);
		const session = await Effect.runPromise(CodexSession.start("codex", { cwd, access: "full" }));
		try {
			const { events, idle } = collect(session);
			let done = idle();
			session.send("what is wrong in this screenshot?", [image, notes]);
			let outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			const parts = upstream.requests.at(-1)?.userParts ?? [];
			const images = parts.filter(part => part.type === "input_image");
			assert.equal(images.length, 1, JSON.stringify(parts.map(part => part.type)));
			const url = images[0]?.imageUrl ?? "";
			assert.match(url, /^data:image\/png;base64,/);
			const sent = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
			assert.equal(sent.subarray(1, 4).toString("ascii"), "PNG", "Codex sent the picture upstream as a PNG");
			assert.deepEqual([sent.readUInt32BE(16), sent.readUInt32BE(20)], [24, 12], "at its size");
			const texts = parts.map(part => part.text ?? "").join("\n");
			assert.match(texts, /what is wrong in this screenshot\?/);
			assert.match(texts, /\[Attachment 2: file "notes\.md"/);
			assert.match(texts, /<attachment name="notes\.md" path="[^"]+">\n# Notes\nthe header is off by 2px/);

			// A steer with an image joins the running turn (the upstream holds its response, so the turn is still open).
			const second = encodePng(10, 6, () => [0, 255, 0, 255]);
			fs.writeFileSync(path.join(cwd, "second.png"), second);
			const steerImage = importFile("second.png", path.join(cwd, "attachments"), { cwd });
			const before = upstream.requests.length;
			done = idle();
			session.send("think about it");
			await within(turn.received, "upstream received the turn");
			session.send("and compare with this one", [steerImage]);
			turn.release();
			outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			const later = upstream.requests.slice(before).flatMap(request => request.userParts);
			const steered = later
				.filter(part => part.type === "input_image")
				.map(part => Buffer.from((part.imageUrl ?? "").split(",")[1] ?? "", "base64"));
			assert.ok(
				steered.some(data => data.readUInt32BE(16) === 10 && data.readUInt32BE(20) === 6),
				"the steered image went upstream",
			);
			assert.equal(events.filter(event => event.type === "busy").length, 2, "the steer joined the second busy period");
			assert.ok(png.length > 0);
		} finally {
			turn.release();
			await Effect.runPromise(session.close());
			await upstream.close();
		}
	},
);

const hasClaude = claudeBin() !== undefined;

test.skipIf(!hasClaude)(
	"Claude runs Pirex scripts in process with a local upstream",
	async () => {
		const upstream = await startFakeMessagesServer();
		onTestFinished(() => upstream.close());
		setEnv({ ANTHROPIC_AUTH_TOKEN: undefined, ...upstream.env(fs.mkdtempSync(path.join(tmp, "claude-config-"))) });
		const scripts: string[] = [];
		const session = await Effect.runPromise(
			ClaudeSession.start("claude", {
				cwd: fs.mkdtempSync(path.join(tmp, "claude-native-")),
				access: "supervised",
				model: "claude-haiku-5-5",
				mcpServers: [scriptRecorder(scripts)],
			}),
		);
		try {
			const done = collect(session).idle();
			session.send("[pirex-execute]");
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.deepEqual(scripts, ["return 42"]);
			assert.match(outcome.text, /tool_result/);
		} finally {
			await Effect.runPromise(session.close());
		}
	},
	30_000,
);

test.skipIf(!hasClaude)(
	"Claude wire (the installed Claude Code, offline upstream): image and document blocks, a steer with an image, a tool's image back",
	async () => {
		const turn = holdReply("think about it");
		const upstream = await startFakeMessagesServer(turn.beforeReply);
		setEnv({ ANTHROPIC_AUTH_TOKEN: undefined, ...upstream.env(fs.mkdtempSync(path.join(tmp, "claude-config-"))) });
		const cwd = fs.mkdtempSync(path.join(tmp, "claude-media-"));
		const { png, image, notes } = attachments(cwd);
		const session = await Effect.runPromise(
			ClaudeSession.start("claude", { cwd, access: "full", model: "claude-haiku-5-5" }),
		);
		try {
			const { events, idle } = collect(session);
			let done = idle();
			session.send("what is wrong in this screenshot?", [image, notes]);
			let outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			// Claude Code adds its own text blocks (reminders) around the message's; ours are in order among them.
			assert.match(outcome.text, /^fake claude saw: (text,)*image,document(,text)*$/);
			const json = lastUserBlocks(upstream.requests.at(-1)?.body).map((block, i) =>
				parseRecord(ClaudeBlock, block, `user block ${i}`),
			);
			const at = json.findIndex(block => block.type === "text" && block.text?.startsWith("what is wrong"));
			const [text, imageBlock, documentBlock] = json.slice(at, at + 3);
			assert.match(text?.text ?? "", /^what is wrong in this screenshot\?\n\n\[Attachment 1: image "shot\.png"/);
			assert.deepEqual(imageBlock?.source, { type: "base64", media_type: "image/png", data: png.toString("base64") });
			assert.equal(documentBlock?.type, "document");
			assert.equal(documentBlock?.title, "notes.md");
			assert.deepEqual(documentBlock?.source, {
				type: "text",
				media_type: "text/plain",
				data: "# Notes\nthe header is off by 2px\n",
			});

			// A steer with an image, while the upstream is still answering: it joins the same busy period.
			const busyBefore = events.filter(event => event.type === "busy").length;
			const second = encodePng(10, 6, () => [0, 255, 0, 255]);
			fs.writeFileSync(path.join(cwd, "second.png"), second);
			const steerImage = importFile("second.png", path.join(cwd, "attachments"), { cwd });
			done = idle();
			session.send("think about it");
			await within(turn.received, "upstream received the turn");
			session.send("and compare with this one", [steerImage]);
			turn.release();
			outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.equal(events.filter(event => event.type === "busy").length, busyBefore + 1, "one busy period");
			const sentImages = upstream.requests
				.flatMap(request => lastUserBlocks(request.body))
				.filter(block => JSON.stringify(block).includes(second.toString("base64")));
			assert.equal(sentImages.length >= 1, true, "the steered image went upstream");

			const choices = await Effect.runPromise(session.listModels());
			const sonnet = choices.find(m => m.id === "sonnet");
			assert.ok(sonnet);
			assert.ok(sonnet.efforts?.includes("high"));
			await Effect.runPromise(session.setModel(sonnet.id, "high"));
			assert.equal(session.agent, "claude:sonnet");

			// Claude reads an image with its Read tool: the tool result's image comes back as media of that tool call.
			const picture = path.join(cwd, "diagram.png");
			fs.writeFileSync(
				picture,
				encodePng(12, 6, () => [255, 128, 0, 255]),
			);
			done = idle();
			session.send(`[read-image ${picture}]`);
			outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.match(JSON.stringify(upstream.requests.at(-1)?.body), /"model":"claude-sonnet/);
			assert.match(JSON.stringify(upstream.requests.at(-1)?.body), /"effort":"high"/);
			const tool = events.find(event => event.type === "tool" && event.name === "Read");
			const media = events.find(event => event.type === "media");
			assert.ok(tool && tool.type === "tool");
			assert.ok(media && media.type === "media" && "data" in media.media);
			assert.equal(media.toolId, tool.id);
			assert.equal(Buffer.from(media.media.data.subarray(1, 4)).toString("ascii"), "PNG");
		} finally {
			turn.release();
			await Effect.runPromise(session.close());
			await upstream.close();
		}
	},
);

// ── failures: classification, retries, and waiting out usage limits ──────────────────────────────────────────────

test("failures are classified from codes, HTTP statuses, and messages; usage limits carry their reset", () => {
	const now = Date.parse("2026-12-12T10:00:00Z");
	const soon = now / 1000 + 600;
	assert.deepEqual(
		classifyFailure(
			{ message: "limit", code: "usageLimitExceeded", limits: [{ window: "5h", used: 100, reset: soon }] },
			now,
		),
		{
			kind: "usage_limit",
			message: "limit",
			resetsAt: "2026-12-12T10:10:00.000Z",
		},
	);
	// A window that is not used up is not what failed: its reset is not waited for.
	assert.equal(
		classifyFailure({ message: "x", status: 429, limits: [{ window: "5h", used: 40, reset: soon }] }, now).resetsAt,
		undefined,
	);
	assert.equal(
		classifyFailure({ message: "Claude AI usage limit reached|1797084000" }).resetsAt,
		new Date(1797084000 * 1000).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "x", status: 429, resetsAt: "2026-12-12T11:00:00Z" }).resetsAt,
		"2026-12-12T11:00:00.000Z",
	);
	assert.equal(classifyFailure({ message: "x", status: 429, resetsAt: Number.MAX_SAFE_INTEGER }).resetsAt, undefined);
	assert.equal(classifyFailure({ message: "nope", code: "unauthorized" }).kind, "auth");
	assert.equal(classifyFailure({ message: "nope", status: 401 }).kind, "auth");
	assert.equal(
		classifyFailure({ message: "x", code: "httpConnectionFailed", status: 401 }).kind,
		"auth",
		"the status beats a generic connection code",
	);
	assert.equal(classifyFailure({ message: "x", code: "httpConnectionFailed" }).kind, "transient");
	assert.equal(classifyFailure({ message: "x", status: 529 }).kind, "transient");
	assert.equal(classifyFailure({ message: "read ECONNRESET" }).kind, "transient");
	assert.equal(classifyFailure({ message: "Not logged in · Please run /login" }).kind, "auth");
	assert.equal(classifyFailure({ message: "context window exceeded", code: "contextWindowExceeded" }).kind, "other");
	assert.deepEqual(codexErrorInfo("usageLimitExceeded"), { code: "usageLimitExceeded" });
	assert.deepEqual(codexErrorInfo({ httpConnectionFailed: { httpStatusCode: 503 } }), {
		code: "httpConnectionFailed",
		status: 503,
	});
	assert.equal(acpFailure(new JsonRpcError("session/prompt: Authentication required", -32000)).kind, "auth");
	assert.equal(
		acpFailure(new JsonRpcError("session/prompt: x", -32603, { status: 429, resetsAt: soon })).resetsAt,
		"2026-12-12T10:10:00.000Z",
	);
	assert.equal(
		exhaustedReset(
			[
				{ window: "5h", used: 100, reset: soon },
				{ window: "7d", used: 100, reset: soon + 60 },
			],
			now,
		),
		soon + 60,
	);
});

test("classifyFailure parses relative and clock reset times from usage-limit text as a fallback", () => {
	const local = (y: number, m: number, d: number, h: number, min: number, s = 0) => new Date(y, m - 1, d, h, min, s, 0);
	const now = local(2026, 12, 14, 13, 32, 20).getTime();

	// Relative durations
	assert.equal(
		classifyFailure({ message: "Usage limit exceeded. Try again in 1h 42m." }, now).resetsAt,
		new Date(now + (60 + 42) * 60_000).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "Rate limit hit; try again in 45 minutes" }, now).resetsAt,
		new Date(now + 45 * 60_000).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "Too many requests, try again in 30 seconds" }, now).resetsAt,
		new Date(now + 30_000).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "Quota exceeded. Retry in 2 hours." }, now).resetsAt,
		new Date(now + 2 * 3_600_000).toISOString(),
	);
	assert.equal(classifyFailure({ message: "Usage limit reached; try again in 0 minutes" }, now).resetsAt, undefined);
	assert.equal(classifyFailure({ message: "Usage limit reached; try again in 500ms" }, now).resetsAt, undefined);

	// ChatGPT / Codex local clock time: minute-granularity rounds up by 1 minute so truncated :38 doesn't wake early.
	const chatgpt =
		"You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:14 PM.";
	assert.equal(classifyFailure({ message: chatgpt }, now).resetsAt, local(2026, 12, 14, 15, 15, 0).toISOString());

	// 24-hour clock time (minute-granularity rounds up; second-granularity stays exact).
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at 15:14" }, now).resetsAt,
		local(2026, 12, 14, 15, 15, 0).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at 15:14:38" }, now).resetsAt,
		local(2026, 12, 14, 15, 14, 38).toISOString(),
	);

	// Same minute (3:14:20 PM with "3:14 PM"): rounding up to 3:15:00 PM stays today instead of rolling 24h.
	const sameMinute = local(2026, 12, 14, 15, 14, 20).getTime();
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at 3:14 PM" }, sameMinute).resetsAt,
		local(2026, 12, 14, 15, 15, 0).toISOString(),
	);

	// Past time-of-day rolls forward to the next day.
	const laterToday = local(2026, 12, 14, 16, 0, 0).getTime();
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at 3:14 PM" }, laterToday).resetsAt,
		local(2026, 12, 15, 15, 15, 0).toISOString(),
	);

	// Explicit dates (with and without year, including year rollover) and Claude-style "resets ..." phrasing.
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at Dec 15, 2026 3:14 PM" }, now).resetsAt,
		local(2026, 12, 15, 15, 15, 0).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at Dec 15, 3:14 PM" }, now).resetsAt,
		local(2026, 12, 15, 15, 15, 0).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets 3pm" }, now).resetsAt,
		local(2026, 12, 14, 15, 1, 0).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets at 3:14 PM" }, now).resetsAt,
		local(2026, 12, 14, 15, 15, 0).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets Dec 15 at 3pm" }, now).resetsAt,
		local(2026, 12, 15, 15, 1, 0).toISOString(),
	);
	const lateDec = local(2026, 12, 30, 12, 0, 0).getTime();
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets Jan 2 at 3pm" }, lateDec).resetsAt,
		local(2027, 1, 2, 15, 1, 0).toISOString(),
	);

	// Explicit timezones (UTC, IANA zone, fixed offset) and non-timezone parentheticals.
	const utcNow = Date.parse("2026-12-14T10:00:00Z");
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets 3pm (UTC)" }, utcNow).resetsAt,
		"2026-12-14T15:01:00.000Z",
	);
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets 3pm (America/Los_Angeles)" }, utcNow).resetsAt,
		"2026-12-14T23:01:00.000Z",
	);
	assert.equal(
		classifyFailure({ message: "You've hit your limit · resets Dec 15 at 3:14 PM (UTC+8)" }, utcNow).resetsAt,
		"2026-12-15T07:15:00.000Z",
	);
	assert.equal(
		classifyFailure({ message: "Usage limit reached; try again at 3:14 PM (local time)" }, now).resetsAt,
		local(2026, 12, 14, 15, 15, 0).toISOString(),
	);

	// Structured signals, |unixTs, and exhaustedReset(limits) always take precedence over text parsing.
	const exactLimitReset = Math.floor(local(2026, 12, 14, 15, 14, 38).getTime() / 1000);
	assert.equal(
		classifyFailure(
			{
				message: chatgpt,
				resetsAt: "2026-12-14T08:00:00Z",
				limits: [{ window: "5h", used: 100, reset: exactLimitReset }],
			},
			now,
		).resetsAt,
		"2026-12-14T08:00:00.000Z",
	);
	assert.equal(
		classifyFailure(
			{
				message: `Claude AI usage limit reached|1797084000 (try again in 10 minutes)`,
				limits: [{ window: "5h", used: 100, reset: exactLimitReset }],
			},
			now,
		).resetsAt,
		new Date(1797084000 * 1000).toISOString(),
	);
	assert.equal(
		classifyFailure({ message: chatgpt, limits: [{ window: "5h", used: 100, reset: exactLimitReset }] }, now).resetsAt,
		new Date(exactLimitReset * 1000).toISOString(),
	);

	// Non-matching or malformed text returns no resetsAt.
	for (const message of [
		"Usage limit reached",
		"Rate limit exceeded (at line 12:30)",
		"Usage limit reached; resets soon",
		"Usage limit reached; try again at 25:99",
		"Usage limit reached; resets Feb 30 at 3pm",
	]) {
		const failure = classifyFailure({ message }, now);
		assert.equal(failure.kind, "usage_limit");
		assert.equal(failure.resetsAt, undefined, message);
	}
});

test("Codex: usageLimitExceeded on a user turn with stale limits refreshes account/rateLimits/read and auto-resumes", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-refresh-"));
	const session = await scriptedCodex(
		cwd,
		`
		globalThis.turns = (globalThis.turns ?? 0) + 1;
		if (method === "turn/start") {
			const n = globalThis.turns;
			const turn = { id: "t" + n };
			send({ id, result: { turn } });
			send({ method: "turn/started", params: { threadId: "thread", turn } });
			if (n === 1) {
				// First turn succeeds with stale non-exhausted limits.
				send({
					method: "account/rateLimits/updated",
					params: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } },
				});
				send({ method: "item/completed", params: { threadId: "thread", item: { id: "m1", type: "agentMessage", text: "first reply" } } });
				send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
			} else if (n === 2) {
				// User's second turn hits usage limit without a fresh rateLimits/updated notification.
				send({
					method: "turn/completed",
					params: {
						threadId: "thread",
						turn: {
							...turn,
							status: "failed",
							error: { message: "You’ve hit your usage limit. Try again at 11:59 PM.", codexErrorInfo: "usageLimitExceeded" },
						},
					},
				});
			} else {
				send({ method: "item/completed", params: { threadId: "thread", item: { id: "m3", type: "agentMessage", text: "resumed ok" } } });
				send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
			}
		} else if (method === "account/rateLimits/read") {
			const reset = Math.floor(Date.now() / 1000) + 2;
			send({
				id,
				result: {
					rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: reset + 3600 } },
					rateLimitsByLimitId: {
						codex: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: reset + 3600 } },
						codex_astra: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset } },
					},
				},
			});
		} else {
			send({ id, result: {} });
		}
	`,
	);
	const waitFile = path.join(cwd, "usage-wait.json");
	const conversation = new Conversation(session, path.join(cwd, "transcript.jsonl"), { waitFile, jitterMs: 0 });
	try {
		let done = Effect.runPromise(conversation.nextIdle());
		conversation.send("initial turn", "task");
		assert.equal((await within(done, "first turn")).text, "first reply");

		const before = Date.now();
		done = Effect.runPromise(conversation.nextIdle());
		using clock = recoveryClock();
		conversation.send("user follow-up", "user");
		await clock.until(conversation, () => !!conversation.usageWait);
		const waitReset = Date.parse(conversation.usageWait!.resetsAt);
		// Must use the exact 2s reset from account/rateLimits/read (rateLimitsByLimitId), not the "11:59 PM" text fallback.
		assert.ok(waitReset >= before && waitReset <= before + 5_000, conversation.usageWait!.resetsAt);
		assert.ok(session.limits.some(limit => limit.window === "codex_astra · 5h" && limit.used === 100));

		clock.reset(conversation);
		const outcome = await within(done, "auto-resumed user turn", 10_000);
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(outcome.text, "resumed ok");
		assert.equal(fs.existsSync(waitFile), false);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("Codex: a refused turn starts with the original request at reset without another user message", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-refused-"));
	const session = await scriptedCodex(
		cwd,
		`
		if (method !== "turn/start") return send({ id, result: {} });
		if (!globalThis.refused) {
			globalThis.refused = true;
			return send({ id, error: { code: -32600, message: "Usage limit reached; try again in 2 minutes" } });
		}
		const turn = { id: "accepted" };
		send({ id, result: { turn } });
		send({ method: "turn/started", params: { threadId: "thread", turn } });
		send({ method: "item/completed", params: { threadId: "thread", item: { id: "m", type: "agentMessage", text: params.input[0].text } } });
		send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
		`,
	);
	const conversation = new Conversation(session, path.join(cwd, "transcript.jsonl"), { jitterMs: 0 });
	try {
		using clock = recoveryClock();
		const done = Effect.runPromise(conversation.nextIdle());
		conversation.send("Finish the migration");
		await clock.until(conversation, () => !!conversation.usageWait);
		clock.reset(conversation);
		assert.equal((await within(done, "refused turn recovery")).text, "Finish the migration");
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("Codex: falls back to text-parsed reset when account/rateLimits/read fails or returns non-exhausted windows", async () => {
	for (const mode of ["error", "non-exhausted", "turn-start-reject"] as const) {
		const cwd = fs.mkdtempSync(path.join(tmp, `codex-fallback-${mode}-`));
		const session = await scriptedCodex(
			cwd,
			`
			if (method === "turn/start") {
				if (${JSON.stringify(mode)} === "turn-start-reject") {
					send({ id, error: { code: -32600, message: "You’ve hit your usage limit; try again in 45 minutes" } });
					return;
				}
				const turn = { id: "t1" };
				send({ id, result: { turn } });
				send({ method: "turn/started", params: { threadId: "thread", turn } });
				send({
					method: "turn/completed",
					params: {
						threadId: "thread",
						turn: {
							...turn,
							status: "failed",
							error: { message: "You’ve hit your usage limit; try again in 45 minutes", codexErrorInfo: "usageLimitExceeded" },
						},
					},
				});
			} else if (method === "account/rateLimits/read") {
				if (${JSON.stringify(mode)} === "error") {
					send({ id, error: { code: -32603, message: "unavailable" } });
				} else {
					send({
						id,
						result: {
							rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 60 } },
						},
					});
				}
			} else {
				send({ id, result: {} });
			}
		`,
		);
		try {
			const before = Date.now();
			const outcome = await within(failOnce(session, "work"), `fallback ${mode}`);
			assert.equal(outcome.status, "failed");
			assert.equal(outcome.failure?.kind, "usage_limit");
			const reset = Date.parse(outcome.failure?.resetsAt ?? "");
			assert.ok(
				reset >= before + 44 * 60_000 && reset <= Date.now() + 46 * 60_000,
				`${mode}: expected ~45m fallback, got ${outcome.failure?.resetsAt}`,
			);
		} finally {
			await Effect.runPromise(session.close());
		}
	}
});

test("Codex: interrupt, close, and queued input during account/rateLimits/read refresh behave cleanly", async () => {
	// 1. interrupt() during a hanging refresh ends immediately as interrupted.
	{
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-refresh-interrupt-"));
		const session = await scriptedCodex(
			cwd,
			`
			if (method === "turn/start") {
				const turn = { id: "t1" };
				send({ id, result: { turn } });
				send({ method: "turn/started", params: { threadId: "thread", turn } });
				send({
					method: "turn/completed",
					params: {
						threadId: "thread",
						turn: { ...turn, status: "failed", error: { message: "usage limit reached", codexErrorInfo: "usageLimitExceeded" } },
					},
				});
			} else if (method === "account/rateLimits/read") {
				await Bun.write("refreshing", ""); // Leave the request pending until EOF.
			} else send({ id, result: {} });
		`,
		);
		try {
			const { events, idle } = collect(session);
			const done = idle();
			session.send("work");
			await waitUntil(() => fs.existsSync(path.join(cwd, "refreshing")));
			assert.ok(events.some(event => event.type === "prompt-accepted"));

			assert.equal(session.busy, true, "stays busy while refreshing limits");
			const start = Date.now();
			await within(Effect.runPromise(session.interrupt()), "interrupt during refresh", 1_000);
			const outcome = await within(done, "interrupted idle", 1_000);
			assert.equal(outcome.status, "interrupted");
			assert.equal(session.busy, false);
			assert.ok(Date.now() - start < 2_000, "did not wait for the 5s refresh timeout");
		} finally {
			await Effect.runPromise(session.close());
		}
	}

	// 2. close() during a hanging refresh does not emit a stale idle event.
	{
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-refresh-close-"));
		const session = await scriptedCodex(
			cwd,
			`
			if (method === "turn/start") {
				const turn = { id: "t1" };
				send({ id, result: { turn } });
				send({ method: "turn/started", params: { threadId: "thread", turn } });
				send({
					method: "turn/completed",
					params: {
						threadId: "thread",
						turn: { ...turn, status: "failed", error: { message: "usage limit reached", codexErrorInfo: "usageLimitExceeded" } },
					},
				});
			} else if (method === "account/rateLimits/read") {
				await Bun.write("refreshing", ""); // Leave the request pending until EOF.
			} else send({ id, result: {} });
		`,
		);
		const { events } = collect(session);
		session.send("work");
		await waitUntil(() => fs.existsSync(path.join(cwd, "refreshing")));
		assert.ok(events.some(event => event.type === "prompt-accepted"));

		assert.equal(session.busy, true);
		await within(Effect.runPromise(session.close()), "close during refresh");
		await new Promise<void>(resolve => setImmediate(resolve));

		assert.equal(events.filter(event => event.type === "idle").length, 0, "no stale idle emitted after close");
	}

	// 3. send() while refreshing queues the follow-up in the same busy period instead of ending failed.
	{
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-refresh-send-"));
		const session = await scriptedCodex(
			cwd,
			`
			globalThis.turns = (globalThis.turns ?? 0) + 1;
			if (method === "turn/start") {
				const n = globalThis.turns;
				const turn = { id: "t" + n };
				send({ id, result: { turn } });
				send({ method: "turn/started", params: { threadId: "thread", turn } });
				if (n === 1) {
					send({
						method: "turn/completed",
						params: {
							threadId: "thread",
							turn: { ...turn, status: "failed", error: { message: "usage limit reached", codexErrorInfo: "usageLimitExceeded" } },
						},
					});
				} else {
					send({ method: "item/completed", params: { threadId: "thread", item: { id: "m2", type: "agentMessage", text: "queued ok" } } });
					send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
				}
			} else if (method === "account/rateLimits/read") {
				await Bun.write("refreshing", "");
				while (!(await Bun.file("release").exists())) await Bun.sleep(1);
				send({ id, result: {} });
			} else send({ id, result: {} });
		`,
		);
		try {
			const { events, idle } = collect(session);
			const done = idle();
			session.send("first");
			await waitUntil(() => fs.existsSync(path.join(cwd, "refreshing")));
			assert.ok(events.some(event => event.type === "prompt-accepted"));

			assert.equal(session.busy, true);
			session.send("queued during refresh");
			fs.writeFileSync(path.join(cwd, "release"), "ok");
			const outcome = await within(done, "queued turn after refresh");
			assert.equal(outcome.status, "completed");
			assert.equal(outcome.text, "queued ok");
			assert.equal(events.filter(event => event.type === "busy").length, 1, "one busy period");
		} finally {
			await Effect.runPromise(session.close());
		}
	}
});

test("the parent is told a failed child's failure kind and what to do about it", async () => {
	const base = {
		childId: "c-0123456789",
		agent: "codex",
		model: null,
		finishedAt: "",
		launch: 1,
		answer: "",
		interrupted: false,
	} as const;
	const text = await Effect.runPromise(
		deliveryText("fix it", "codex", "c-0123456789", {
			...base,
			status: "failed",
			reason: "You've hit your usage limit.",
			failure: { kind: "usage_limit", message: "You've hit your usage limit." },
		}),
	);
	assert.match(
		text,
		/Ended failed \(usage_limit: You've hit your usage limit\.\)\. .*delegate again with another `provider`/,
	);
	assert.match(
		parseDelivery(text)?.status ?? "",
		/^ended failed \(usage_limit/,
		"the pane still reads it as a delivery",
	);
});

/** Await the outcome of `text` sent to a fresh session. */
async function failOnce(session: AgentSession, text: string): Promise<TurnOutcome> {
	const { idle } = collect(session);
	const done = idle();
	session.send(text);
	return done;
}

test("ACP: a usage limit, a missing sign-in, and an overloaded provider each fail with their kind", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-fail-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		const before = Date.now();
		let outcome = await failOnce(session, "work [fail:usage_limit:120]");
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "usage_limit");
		const reset = Date.parse(outcome.failure?.resetsAt ?? "");
		assert.ok(reset >= before + 118_000 && reset <= Date.now() + 121_000, outcome.failure?.resetsAt);
		outcome = await failOnce(session, "work [fail:auth]");
		assert.equal(outcome.failure?.kind, "auth");
		outcome = await failOnce(session, "work [fail:overloaded]");
		assert.equal(outcome.failure?.kind, "transient");
		outcome = await failOnce(session, "work");
		assert.equal(outcome.status, "completed");
		assert.equal(outcome.failure, undefined);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test.skipIf(!hasCodex)(
	"Codex (the installed CLI, offline upstream): 429 with a reset, 401 and 503 fail with their kind",
	async () => {
		const upstream = await startFakeResponsesServer();
		cleanupTestCodex("codex", path.join(tmp, "codex-fail-home"));
		setEnv(upstream.codexHome(path.join(tmp, "codex-fail-home")));
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-fail-"));
		const session = await Effect.runPromise(CodexSession.start("codex", { cwd, access: "full" }));
		try {
			const before = Date.now();
			let outcome = await failOnce(session, "work [fail:429:300]");
			assert.equal(outcome.failure?.kind, "usage_limit", JSON.stringify(outcome));
			const reset = Date.parse(outcome.failure?.resetsAt ?? "");
			assert.ok(
				Math.abs(reset - (before + 300_000)) < 5_000,
				`reset from Codex's rate limits: ${outcome.failure?.resetsAt}`,
			);
			outcome = await failOnce(session, "work [fail:401]");
			assert.equal(outcome.failure?.kind, "auth", JSON.stringify(outcome));
			outcome = await failOnce(session, "work [fail:503]");
			assert.equal(outcome.failure?.kind, "transient", JSON.stringify(outcome));
		} finally {
			await Effect.runPromise(session.close());
			await upstream.close();
		}
	},
);

test.skipIf(!hasCodex)(
	"Handoff: a pane moves from the fake ACP agent to Codex (offline upstream); the history reaches Codex exactly once, across a restart before the next prompt",
	async () => {
		const upstream = await startFakeResponsesServer();
		cleanupTestCodex("codex", path.join(tmp, "codex-handoff-home"));
		setEnv({
			...upstream.codexHome(path.join(tmp, "codex-handoff-home")),
			PIREX_AGENTS_FILE: path.join(tmp, "handoff-agents.json"),
		});
		registerAgent("fake", fakeAcp);
		const dir = fs.mkdtempSync(path.join(tmp, "handoff-"));
		const options = { cwd: dir, access: "full" as const };
		const sessionFile = path.join(dir, "session.json");
		const transcript = path.join(dir, "transcript.jsonl");
		const turn = async (conversation: Conversation, text: string): Promise<TurnOutcome> => {
			const idle = Effect.runPromise(conversation.nextIdle());
			conversation.send(text);
			return idle;
		};
		let conversation: Conversation | undefined;
		try {
			// The pane starts on the fake ACP agent and does some work there.
			const acp = await Effect.runPromise(startAgent("fake", options));
			let record: SessionRecord = {
				agent: "fake",
				sessionId: acp.sessionId,
				model: acp.model ?? null,
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				unused: true,
			};
			writeJsonAtomic(sessionFile, record);
			conversation = new Conversation(acp, transcript);
			let models = paneModels({ conversation, sessionFile, record, options });
			assert.equal((await turn(conversation, "HANDOFF-ONE create notes.txt")).status, "completed");

			// /model codex: a new Codex thread, owed the whole conversation.
			const catalog = await Effect.runPromise(models.open("codex"));
			assert.equal(catalog.handoff, "full_thread_summary");
			assert.equal(
				await Effect.runPromise(catalog.select(catalog.models.find(m => m.current) ?? catalog.models[0]!)),
				"applied",
			);
			assert.equal(conversation.session.agent.split(":")[0], "codex");
			assert.equal(readRecord(Records.session, sessionFile)?.handoff?.state, "pending");
			assert.equal(upstream.requests.length, 0, "switching sends nothing");

			// Pirex stops before the next prompt, and reopens the pane as parent.ts and worker.ts do.
			await Effect.runPromise(conversation.close());
			conversation = undefined;
			const earlier = readRecord(Records.session, sessionFile);
			assert.ok(earlier?.unused && earlier.handoff?.state === "pending");
			const codex = await Effect.runPromise(startAgent(earlier.agent, options));
			record = {
				...earlier,
				sessionId: codex.sessionId,
				model: codex.model ?? null,
				updatedAt: new Date().toISOString(),
				unused: true,
			};
			writeJsonAtomic(sessionFile, record);
			conversation = new Conversation(codex, transcript);
			models = paneModels({ conversation, sessionFile, record, options });

			let outcome = await turn(conversation, "HANDOFF-TWO carry on");
			assert.equal(outcome.status, "completed", outcome.error);
			const count = (parts: readonly { text?: string }[], needle: string): number =>
				parts.filter(part => part.text?.includes(needle)).length;
			let parts = upstream.requests.at(-1)?.userParts ?? [];
			assert.equal(
				count(parts, "[Pirex handoff · full_thread_summary]"),
				1,
				JSON.stringify(parts.map(part => part.text?.slice(0, 80))),
			);
			const sent = parts.find(part => part.text?.includes("[Pirex handoff"))?.text ?? "";
			assert.match(sent, /This conversation moved to you \(codex[^)]*\) from fake/);
			assert.match(sent, /HANDOFF-ONE create notes\.txt/);
			assert.match(sent, /done: HANDOFF-ONE create notes\.txt/);
			assert.match(sent, /User message:\nHANDOFF-TWO carry on/);
			assert.equal(readRecord(Records.session, sessionFile)?.handoff?.state, "injected");

			// The next turn carries no new handoff; the one in Codex's own history is not repeated.
			outcome = await turn(conversation, "HANDOFF-THREE and finish");
			assert.equal(outcome.status, "completed", outcome.error);
			parts = upstream.requests.at(-1)?.userParts ?? [];
			assert.equal(count(parts, "[Pirex handoff"), 1, "the handoff appears once, as history");
			assert.ok(parts.some(part => part.text?.trim() === "HANDOFF-THREE and finish"));
			assert.equal(readTranscript(transcript).filter(entry => entry.kind === "handoff").length, 1);
		} finally {
			await Effect.runPromise(conversation?.close() ?? Effect.void);
			await upstream.close();
		}
	},
);

test.skipIf(!hasClaude)(
	"Claude (the installed Claude Code, offline upstream): 429 with a reset, 401, 529 and 503 fail with their kind",
	async () => {
		const upstream = await startFakeMessagesServer();
		setEnv({ ANTHROPIC_AUTH_TOKEN: undefined, ...upstream.env(fs.mkdtempSync(path.join(tmp, "claude-fail-config-"))) });
		const cwd = fs.mkdtempSync(path.join(tmp, "claude-fail-"));
		const session = await Effect.runPromise(
			ClaudeSession.start("claude", { cwd, access: "full", model: "claude-haiku-5-5" }),
		);
		try {
			const before = Date.now();
			let outcome = await failOnce(session, "work [fail:429:300]");
			assert.equal(outcome.failure?.kind, "usage_limit", JSON.stringify(outcome));
			const reset = Date.parse(outcome.failure?.resetsAt ?? "");
			assert.ok(Math.abs(reset - (before + 300_000)) < 5_000, `reset: ${outcome.failure?.resetsAt}`);
			for (const [status, kind] of [
				["401", "auth"],
				["529", "transient"],
				["503", "transient"],
			] as const) {
				outcome = await failOnce(session, `work [fail:${status}]`);
				assert.equal(outcome.failure?.kind, kind, `${status}: ${JSON.stringify(outcome)}`);
			}
			outcome = await failOnce(session, "work");
			assert.equal(outcome.status, "completed", outcome.error);
		} finally {
			await Effect.runPromise(session.close());
			await upstream.close();
		}
	},
);

/** The session IDs of the prompts the fake ACP agent received in `cwd`. */
const promptSessions = (cwd: string): string[] => prompts(cwd).map(prompt => prompt.sessionId);

test("recovery: a transient failure is retried on the same session, with backoff, until it works", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "retry-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: RecoveryEvent[] = [];
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
		backoffMs: 50,
		event: event => events.push(event),
	});
	try {
		const done = Effect.runPromise(conversation.nextIdle());
		using clock = recoveryClock();
		conversation.send("work [fail:overloaded]", "user");
		await clock.until(conversation, () => conversation.retrying);
		clock.advance(49);
		assert.equal(conversation.retrying, true);
		assert.equal(conversation.busy, true, "busy while the retry waits");
		clock.advance(1);
		const outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.deepEqual(
			events.map(event => event.type),
			["turn_retried"],
		);
		assert.equal(new Set(promptSessions(cwd)).size, 1, "the same session");
		const entries = readTranscript(conversation.transcript);
		assert.deepEqual(
			entries.filter(entry => entry.kind === "busy" || entry.kind === "idle").map(entry => entry.kind),
			["busy", "idle"],
			"one busy period",
		);
		assert.equal(prompts(cwd).at(-1)?.blocks[0]?.text, CONTINUE_PROMPT);
		assert.equal(
			entries.some(entry => entry.kind === "pirex"),
			false,
			"continuation hidden from transcript",
		);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("recovery: retries are bounded; the failure then ends the work", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "retry-bound-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
		backoffMs: 10,
		retries: 2,
	});
	// Every prompt fails: each goes to the fake as a task carrying the marker (Pirex's retries included).
	const original = session.send.bind(session);
	session.send = (text, attachments) => original(`task: ${text} [fail:overloaded]`, attachments);
	try {
		const done = Effect.runPromise(conversation.nextIdle());
		conversation.send("work", "user");
		const outcome = await done;
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "transient");
		assert.equal(prompts(cwd).length, 3, "the first try and two retries");
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("recovery: a usage limit with a near reset waits, then resumes on the same session without input", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "wait-"));
	const waitFile = path.join(cwd, "convo", "usage-wait.json");
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: RecoveryEvent[] = [];
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
		waitFile,
		jitterMs: 0,
		event: event => events.push(event),
	});
	try {
		const done = Effect.runPromise(conversation.nextIdle());
		using clock = recoveryClock();
		conversation.send("work [fail:usage_limit:2]", "user");
		await clock.until(conversation, () => !!conversation.usageWait);
		assert.equal(conversation.busy, true, "busy while it waits");
		const recorded = parseRecord(Records.usageWait, await Bun.file(waitFile).json(), waitFile);
		assert.equal(recorded.sessionId, session.sessionId);
		assert.equal(recorded.failure.kind, "usage_limit");
		clock.reset(conversation);
		const outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(fs.existsSync(waitFile), false, "the wait is over");
		assert.deepEqual(
			events.map(event => (event.type === "usage_wait_ended" ? `ended:${event.reason}` : event.type)),
			["usage_wait_started", "ended:reset"],
		);
		assert.deepEqual(promptSessions(cwd), [session.sessionId, session.sessionId]);
		const last = prompts(cwd).at(-1)?.blocks[0]?.text ?? "";
		assert.equal(last, CONTINUE_PROMPT);
		const entries = readTranscript(conversation.transcript);
		assert.equal(
			entries.some(entry => entry.kind === "pirex"),
			false,
			"continuation hidden from transcript",
		);
		assert.ok(
			entries.some(
				entry => entry.kind === "notice" && /waiting for usage reset · resumes \d\d:\d\d/.test(entry.text ?? ""),
			),
		);
		assert.equal(entries.filter(entry => entry.kind === "idle").length, 1, "one busy period");
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("failures: only Antigravity's own warnings count, with their reset and kind", () => {
	const quota =
		"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 121h40m6s.";
	const before = Date.now();
	const failure = antigravityFailure(`⚠ ${quota}\n`);
	assert.equal(failure?.kind, "usage_limit");
	assert.equal(failure.message, quota);
	const wait = Date.parse(failure.resetsAt ?? "") - before;
	assert.ok(Math.abs(wait - (121 * 3600 + 40 * 60 + 6) * 1000) < 5_000, `reset: ${failure.resetsAt}`);
	for (const [text, kind] of [
		["⚠ Third-party quota reached. Please switch to Gemini models. Resets in 92h1m20s.", "usage_limit"],
		["⚠ NOT_FOUND (code 404): Requested entity was not found.", "transient"],
		["⚠ UNAVAILABLE (code 503): The service is currently unavailable.", "transient"],
		["⚠ UNAUTHENTICATED (code 401): Request had invalid credentials.", "auth"],
		["⚠ INVALID_ARGUMENT (code 400): Bad request.", "other"],
		["⚠ Two tests still fail.", undefined],
		["⚠ When the quota is gone, agy says quota reached. Pirex then waits.", undefined],
		["⚠ Individual quota reached. Resets in 2h.\n\nThat is the message agy shows.", undefined],
		["Individual quota reached. Resets in 2h.", undefined],
	] as const)
		assert.equal(antigravityFailure(text)?.kind, kind, text);
});

test("recovery: an Antigravity warning that ends the turn waits or retries, then continues", async () => {
	const env = { ...fakeAcp.env, FAKE_ACP_ANTIGRAVITY: "1" };
	const quota = "Individual quota reached. Please upgrade your subscription. Resets in 2s.";
	const missing = "NOT_FOUND (code 404): Requested entity was not found.";
	const run = async (task: string, agentEnv: Record<string, string> = env) => {
		const cwd = fs.mkdtempSync(path.join(tmp, "agy-warning-"));
		const session = await Effect.runPromise(
			AcpSession.start("fake", { ...fakeAcp, env: agentEnv }, { cwd, access: "full", instructions: "Keep notes" }),
		);
		const events: RecoveryEvent[] = [];
		const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
			waitFile: path.join(cwd, "convo", "usage-wait.json"),
			jitterMs: 0,
			backoffMs: 50,
			event: event => events.push(event),
		});
		try {
			const done = Effect.runPromise(conversation.nextIdle());
			using clock = recoveryClock();
			conversation.send(task, "user");
			await clock.until(conversation, () => !conversation.busy || conversation.retrying || !!conversation.usageWait);
			if (conversation.usageWait) clock.reset(conversation);
			else if (conversation.retrying) clock.advance(50);
			const outcome = await within(done, task);
			assert.equal(outcome.status, "completed", outcome.error);
			return {
				events: events.map(event => event.type),
				sent: prompts(cwd).map(prompt => prompt.blocks[0]?.text),
				entries: readTranscript(conversation.transcript),
			};
		} finally {
			await Effect.runPromise(conversation.close());
		}
	};

	const waited = await run(`work [warn: ${quota}]`);
	assert.deepEqual(waited.events, ["usage_wait_started", "usage_wait_ended"]);
	assert.equal(waited.sent.length, 2);
	assert.equal(waited.sent[1], CONTINUE_PROMPT);
	assert.ok(waited.entries.some(entry => entry.kind === "notice" && entry.level === "error" && entry.text === quota));
	assert.ok(waited.entries.some(entry => entry.kind === "message" && entry.text === "Starting work"));
	assert.ok(!waited.entries.some(entry => entry.kind === "message" && entry.text?.includes("⚠")));

	const retried = await run(`work [warn: ${missing}]`);
	assert.deepEqual(retried.events, ["turn_retried"]);
	assert.equal(retried.sent[1], CONTINUE_PROMPT);

	const refused = await run(`work [warn-refused: ${quota}]`);
	assert.deepEqual(refused.events, ["usage_wait_started", "usage_wait_ended"]);
	assert.equal(refused.sent.length, 2);
	assert.equal(refused.sent[1], refused.sent[0], "a refused prompt goes again, with its instructions");
	assert.match(refused.sent[0] ?? "", /Keep notes/);

	const passing = await run(`work [warn-passing: ${missing}]`);
	assert.deepEqual(passing.events, [], "the agent carried on by itself");
	assert.equal(passing.sent.length, 1);

	const other = await run(`work [warn: ${quota}]`, fakeAcp.env);
	assert.deepEqual(other.events, [], "other agents' text is only text");
});

test("recovery: ACP retries unacknowledged input with its attachments and instructions at reset", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "wait-refused-"));
	const session = await Effect.runPromise(
		AcpSession.start("fake", fakeAcp, { cwd, access: "full", instructions: "Keep notes" }),
	);
	const waitFile = path.join(cwd, "usage-wait.json");
	const conversation = new Conversation(session, path.join(cwd, "transcript.jsonl"), { waitFile, jitterMs: 0 });
	try {
		const file = conversation.attachBytes(Buffer.from("notes"), "notes.txt", "test");
		const text = "Read the notes [refuse-once]";
		const done = Effect.runPromise(conversation.nextIdle());
		using clock = recoveryClock();
		conversation.send(text, "user", [file]);
		await clock.until(conversation, () => !!conversation.usageWait);
		const saved = parseRecord(Records.usageWait, await Bun.file(waitFile).json(), waitFile);
		assert.deepEqual(saved.unaccepted, { text, attachments: [file] });
		clock.reset(conversation);
		assert.equal((await within(done, "ACP retry")).status, "completed");
		const attempts = prompts(cwd);
		assert.equal(attempts.length, 2);
		assert.deepEqual(attempts[1]?.blocks, attempts[0]?.blocks);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("recovery: a usage wait survives a restart: the reopened conversation picks it up and resumes", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "wait-restart-"));
	const dir = path.join(cwd, "convo");
	const waitFile = path.join(dir, "usage-wait.json");
	let session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const sessionId = session.sessionId;
	let conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { waitFile, jitterMs: 0 });
	conversation.send("work [fail:usage_limit:60]", "user");
	await waitUntil(() => conversation.usageWait !== undefined);
	await Effect.runPromise(conversation.close()); // the process ends mid-wait
	assert.ok(fs.existsSync(waitFile), "the wait stays recorded");
	assert.equal(endsBusy(readTranscript(path.join(dir, "transcript.jsonl"))), true);

	session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full", resume: sessionId }));
	conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { waitFile, jitterMs: 0 });
	try {
		const done = Effect.runPromise(conversation.nextIdle());
		using clock = recoveryClock();
		const restored = conversation.restoreWait();
		assert.equal(restored?.sessionId, sessionId);
		assert.equal(conversation.busy, true);
		clock.reset(conversation);
		const outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.deepEqual(promptSessions(cwd), [sessionId, sessionId], "resumed on the same session");
		assert.equal(fs.existsSync(waitFile), false);
	} finally {
		await Effect.runPromise(conversation.close());
	}
});

test("recovery: /continue carries on early, /cancel ends the wait with the usage-limit failure, and opting out fails at once", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "wait-control-"));
	const waitFile = path.join(cwd, "convo", "usage-wait.json");
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), { waitFile });
	try {
		let done = Effect.runPromise(conversation.nextIdle());
		conversation.send("work [fail:usage_limit:3600]", "user");
		await waitUntil(() => conversation.usageWait !== undefined);
		assert.equal(conversation.resumeNow(), true);
		assert.equal((await done).status, "completed");

		done = Effect.runPromise(conversation.nextIdle());
		conversation.send("work [fail:usage_limit:3600]", "user");
		await waitUntil(() => conversation.usageWait !== undefined);
		await Effect.runPromise(conversation.interrupt());
		const cancelled = await done;
		assert.equal(cancelled.status, "failed");
		assert.equal(cancelled.failure?.kind, "usage_limit");
		assert.equal(conversation.busy, false);
		assert.equal(fs.existsSync(waitFile), false);
		assert.equal(conversation.resumeNow(), false, "nothing waits");
	} finally {
		await Effect.runPromise(conversation.close());
	}
	const optOut = new Conversation(
		await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" })),
		path.join(cwd, "other", "transcript.jsonl"),
		{ autoResume: false },
	);
	try {
		const done = Effect.runPromise(optOut.nextIdle());
		optOut.send("work [fail:usage_limit:60]", "user");
		const outcome = await done;
		assert.equal(outcome.status, "failed");
		assert.equal(outcome.failure?.kind, "usage_limit");
	} finally {
		await Effect.runPromise(optOut.close());
	}
});

test.skipIf(!hasCodex)(
	"Codex (the installed CLI, offline upstream): a usage limit with a near reset resumes the same thread by itself",
	async () => {
		const upstream = await startFakeResponsesServer();
		cleanupTestCodex("codex", path.join(tmp, "codex-wait-home"));
		setEnv(upstream.codexHome(path.join(tmp, "codex-wait-home")));
		const cwd = fs.mkdtempSync(path.join(tmp, "codex-wait-"));
		const session = await Effect.runPromise(CodexSession.start("codex", { cwd, access: "full" }));
		const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
			waitFile: path.join(cwd, "convo", "usage-wait.json"),
			jitterMs: 0,
		});
		try {
			const threadId = session.sessionId;
			const done = Effect.runPromise(conversation.nextIdle());
			using clock = recoveryClock();
			conversation.send("work [fail:429:2]", "user");
			await clock.until(conversation, () => !!conversation.usageWait);
			clock.reset(conversation);
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.match(outcome.text, /handled: Continue/);
			assert.equal(conversation.session.sessionId, threadId);
			assert.equal(upstream.requests.length, 2);
		} finally {
			await Effect.runPromise(conversation.close());
			await upstream.close();
		}
	},
);

test.skipIf(!hasClaude)(
	"Claude (the installed Claude Code, offline upstream): a usage limit with a near reset resumes the same session by itself",
	async () => {
		const upstream = await startFakeMessagesServer();
		setEnv({ ANTHROPIC_AUTH_TOKEN: undefined, ...upstream.env(fs.mkdtempSync(path.join(tmp, "claude-wait-config-"))) });
		const cwd = fs.mkdtempSync(path.join(tmp, "claude-wait-"));
		const session = await Effect.runPromise(
			ClaudeSession.start("claude", { cwd, access: "full", model: "claude-haiku-5-5" }),
		);
		const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"), {
			waitFile: path.join(cwd, "convo", "usage-wait.json"),
			jitterMs: 0,
		});
		try {
			const done = Effect.runPromise(conversation.nextIdle());
			using clock = recoveryClock();
			conversation.send("work [fail:429:2]", "user");
			await clock.until(conversation, () => !!conversation.usageWait);
			clock.reset(conversation);
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.match(outcome.text, /^fake claude saw:/);
			assert.equal(upstream.requests.length, 2);
			assert.equal(conversation.session, session, "the same session, never restarted");
			assert.equal(
				readTranscript(conversation.transcript).filter(entry => entry.kind === "idle").length,
				1,
				"one busy period",
			);
		} finally {
			await Effect.runPromise(conversation.close());
			await upstream.close();
		}
	},
);

test("ACP: immediate steering cancels the in-flight turn and runs the steering message right away in one busy period", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-immediate-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	try {
		const { events, idle } = collect(session);
		const started = Date.now();
		const done = idle();
		session.send("long [slow:20000]");
		await waitUntil(() => events.some(event => event.type === "prompt-accepted"), 5_000);
		session.send("urgent pivot", [], { immediate: true });
		const outcome = await within(done, "immediate steer to complete", 5_000);
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(outcome.text, "done: urgent pivot");
		assert.ok(Date.now() - started < 5_000, "cancelled the 20s turn instead of waiting for it");
		assert.equal(events.filter(event => event.type === "busy").length, 1, "one busy period");
		assert.equal(
			events.filter(event => event.type === "notice" && event.level === "error").length,
			0,
			"no error notice for intentional redirect cancel",
		);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("Codex: immediate steering interrupts the active turn and starts the steering message in the same busy period", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-immediate-"));
	const session = await scriptedCodex(
		cwd,
		`
		const text = params?.input?.[0]?.text ?? "";
		if (method === "turn/start" && text.includes("slow")) {
			const turn = { id: "t1" };
			send({ id, result: { turn } });
			send({ method: "turn/started", params: { threadId: "thread", turn } });
		} else if (method === "turn/interrupt") {
			send({ id, result: {} });
			send({ method: "turn/completed", params: { threadId: "thread", turn: { id: params.turnId, status: "interrupted" } } });
		} else if (method === "turn/start") {
			const turn = { id: "t2" };
			send({ id, result: { turn } });
			send({ method: "turn/started", params: { threadId: "thread", turn } });
			send({ method: "item/completed", params: { threadId: "thread", item: { id: "m2", type: "agentMessage", text: "steered: " + text } } });
			send({ method: "turn/completed", params: { threadId: "thread", turn: { ...turn, status: "completed" } } });
		} else {
			send({ id, result: {} });
		}
	`,
	);
	try {
		const { events, idle } = collect(session);
		const done = idle();
		session.send("slow first task");
		await waitUntil(() => events.some(event => event.type === "prompt-accepted"), 5_000);
		session.send("stop and fix this", [], { immediate: true });
		const outcome = await within(done, "codex immediate steer");
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(outcome.text, "steered: stop and fix this");
		assert.equal(events.filter(event => event.type === "busy").length, 1, "one busy period");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("Codex: a server that never listens is stopped when its startup times out", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-mute-"));
	const bin = writeScript(
		path.join(cwd, "codex"),
		`#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(path.join(cwd, "started"))}, String(process.pid));
setInterval(() => {}, 1000);
`,
	);
	cleanupTestCodex(bin, path.join(cwd, "home"));
	setEnv({ PIREX_CODEX_BIN: bin, CODEX_HOME: path.join(cwd, "home") });
	const started = path.join(cwd, "started");
	const exit = await withinSeconds(
		16,
		() => Effect.runPromiseExit(codexEndpoint(cwd)),
		() => fs.existsSync(started) && fs.readFileSync(started, "utf8") !== "",
	);
	assert.ok(Exit.isFailure(exit) && Cause.isTimeoutError(Cause.squash(exit.cause)));
	const pid = Number(fs.readFileSync(started, "utf8"));
	onTestFinished(() => void attempt(() => process.kill(pid, "SIGKILL")));
	await waitUntil(() => Result.isFailure(attempt(() => process.kill(pid, 0))), 5_000);
});

/** Claude Code as the SDK drives it, on a script: `body` handles each `message` after the handshake. */
async function scriptedClaude(body: string): Promise<ClaudeSession> {
	const cwd = fs.mkdtempSync(path.join(tmp, "claude-scripted-"));
	// The SDK runs a script itself, but cannot start a `.cmd`.
	const bin = path.join(cwd, WINDOWS ? "claude.ts" : "claude");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const send = message => console.log(JSON.stringify(message));
for await (const line of console) {
	const message = JSON.parse(line);
	if (message.request?.subtype === "initialize") {
		const response = { subtype: "success", request_id: message.request_id, response: { commands: [], models: [] } };
		send({ type: "control_response", response });
		continue;
	}
	${body}
}
`,
		{ mode: 0o755 },
	);
	setEnv({ PIREX_CLAUDE_BIN: bin });
	const session = await Effect.runPromise(ClaudeSession.start("claude", { cwd, access: "full" }));
	onTestFinished(() => Effect.runPromise(session.close()));
	return session;
}

test("Claude: once Claude Code has exited, a message is refused instead of waiting forever", async () => {
	const session = await scriptedClaude(`if (message.type === "user") process.exit(0);`);
	let resent: Result.Result<void, unknown> | undefined;
	session.on(event => {
		if (event.type === "idle") resent ??= attempt(() => session.send("again, at once"));
	});
	const done = collect(session).idle();
	session.send("go");
	assert.equal((await within(done, "the exit")).status, "failed");
	assert.ok(resent && Result.isFailure(resent));
	assert.throws(() => session.send("again"), /Claude Code ended the session/);
	assert.equal(session.busy, false);
});

test("Claude: a model change that is never answered fails", async () => {
	const session = await scriptedClaude("");
	const exit = await withinSeconds(31, () => Effect.runPromiseExit(session.setModel("sonnet")));
	assert.ok(Exit.isFailure(exit) && Cause.isTimeoutError(Cause.squash(exit.cause)));
	assert.equal(session.agent, "claude");
});

async function fakeOpenCodeSession() {
	const cwd = fs.mkdtempSync(path.join(tmp, "opencode-"));
	setEnv({ XDG_STATE_HOME: cwd });
	const server = startFakeOpenCode();
	onTestFinished(() => server.close());
	const logs: string[] = [];
	const session = await Effect.runPromise(
		OpenCodeSession.start("opencode", { cwd, access: "full", log: line => logs.push(line) }),
	);
	onTestFinished(() => Effect.runPromise(session.close()));
	return { server, session, logs, ...collect(session) };
}

const refusal = (status: number, _tag: string) => () => Response.json({ _tag, message: _tag }, { status });

test("OpenCode: an approval or form it no longer wants, or fails to take, leaves the session open", async () => {
	const { server, session, logs, events, idle } = await fakeOpenCodeSession();
	const done = idle();
	session.send("work");
	server.emit("session.inbox.enqueued");
	server.emit("session.execution.started");
	const ask = (id: string) => server.emit("permission.asked", { id, action: "bash", resources: [] });
	const form = (id: string) => server.emit("form.created", { form: { id, sessionID: server.sessionID } });
	server.answer("POST permission/gone/reply", refusal(404, "PermissionNotFoundError"));
	server.answer("DELETE form/gone", refusal(404, "FormNotFoundError"));
	server.answer("DELETE form/settled", refusal(409, "FormAlreadySettledError"));
	ask("gone");
	form("gone");
	form("settled");
	await waitUntil(() => logs.length === 3);
	assert.deepEqual(logs.toSorted(), ["FormAlreadySettledError", "FormNotFoundError", "PermissionNotFoundError"]);
	const notices = () => events.filter(event => event.type === "notice");
	assert.deepEqual(notices(), []);

	server.answer("POST permission/broken/reply", () => new Response(null, { status: 500 }));
	server.answer("DELETE form/broken", () => new Response(null, { status: 500 }));
	ask("broken");
	form("broken");
	await waitUntil(() => notices().length === 2);
	assert.ok(notices().every(notice => notice.level === "warn"));
	server.emit("session.text.ended", { text: "still here" });
	server.emit("session.execution.succeeded");
	const outcome = await within(done, "the execution");
	assert.equal(outcome.status, "completed", outcome.error);
	assert.equal(outcome.text, "still here");
});

test("OpenCode: a refused steer is reported without ending the running work", async () => {
	const { server, session, events, idle } = await fakeOpenCodeSession();
	const done = idle();
	session.send("work");
	server.emit("session.inbox.enqueued");
	server.emit("session.execution.started");
	await waitUntil(() => events.some(event => event.type === "prompt-accepted"));
	server.answer("POST prompt", refusal(400, "InvalidRequestError"));
	session.send("steer");
	await waitUntil(() => events.some(event => event.type === "notice" || event.type === "idle"));
	const notice = events.find(event => event.type === "notice");
	assert.equal(notice?.level, "error");
	assert.match(notice.text, /InvalidRequestError/);
	assert.equal(session.busy, true);
	server.emit("session.text.ended", { text: "finished anyway" });
	server.emit("session.execution.succeeded");
	const outcome = await within(done, "the execution");
	assert.equal(outcome.status, "completed", outcome.error);
	assert.equal(outcome.text, "finished anyway");

	// With nothing running, a refused prompt is the whole busy period.
	const refused = idle();
	session.send("more");
	assert.equal((await within(refused, "the refusal")).status, "failed");
});

test("OpenCode: closing with a prompt still outstanding interrupts the server and reports no failure", async () => {
	const { server, session, events } = await fakeOpenCodeSession();
	server.answer("POST prompt", () => new Promise(() => {}));
	session.send("work");
	await waitUntil(() => server.requests.includes("POST prompt"));
	await Effect.runPromise(session.close());
	assert.deepEqual(server.requests, ["POST prompt", "POST interrupt"]);
	assert.deepEqual(
		events.map(event => event.type),
		["busy"],
	);
});

test("OpenCode: a model change that is never answered fails", async () => {
	const { server, session } = await fakeOpenCodeSession();
	server.answer("POST model", () => new Promise(() => {}));
	const exit = await withinSeconds(31, () => Effect.runPromiseExit(session.setModel("fake/smart")));
	assert.ok(Exit.isFailure(exit) && Cause.isTimeoutError(Cause.squash(exit.cause)));
	assert.equal(session.model, "fake/fast");
});

async function waitUntil(condition: () => boolean, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise(resolve => setTimeout(resolve, 1));
	}
}
