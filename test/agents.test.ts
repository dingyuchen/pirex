// The agent runtimes, driven for real: an ACP agent (the SDK-built fixture), the installed Codex app-server against a
// local fake Responses API, and (with PIREX_LIVE=1) the signed-in Claude Code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpSession } from "../src/agents/acp.js";
import { ClaudeSession } from "../src/agents/claude.js";
import { CodexSession } from "../src/agents/codex.js";
import { parseAgentRef, registerAgent, registeredAgents, resolveAgentRef, unregisterAgent } from "../src/agents/registry.js";
import type { AgentEvent, AgentSession, TurnOutcome } from "../src/agents/types.js";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.js", import.meta.url));
const fakeAcp = { command: process.execPath, args: [FAKE_ACP], env: {} };
let tmp = "";
before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-agents-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function collect(session: AgentSession): { events: AgentEvent[]; idle: () => Promise<TurnOutcome> } {
	const events: AgentEvent[] = [];
	const waiters: ((outcome: TurnOutcome) => void)[] = [];
	session.on((event) => {
		events.push(event);
		if (event.type === "idle") for (const waiter of waiters.splice(0)) waiter(event.outcome);
	});
	return { events, idle: () => new Promise((resolve) => waiters.push(resolve)) };
}

test("agent references and the ACP registry", () => {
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

test("ACP: a task runs to its outcome, with tool activity", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await AcpSession.start("fake", fakeAcp, { cwd, access: "full", instructions: "be brief" });
	try {
		assert.ok(session.sessionId);
		const { events, idle } = collect(session);
		const done = idle();
		session.send("create hello.txt");
		const outcome = await done;
		assert.equal(outcome.status, "completed");
		assert.equal(outcome.text, "done: create hello.txt");
		assert.deepEqual(
			events.map((event) => event.type),
			["busy", "tool", "tool-output", "tool-done", "message", "idle"],
		);
		assert.equal(fs.readFileSync(path.join(cwd, "pirex-fixture", "create-hello-txt.txt"), "utf8"), "create hello.txt\n");
	} finally {
		await session.close();
	}
});

test("ACP: input sent while busy runs next, in the same busy period; interrupt cancels", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-"));
	const session = await AcpSession.start("fake", fakeAcp, { cwd, access: "full" });
	try {
		const { events, idle } = collect(session);
		let done = idle();
		session.send("first [slow:600]");
		session.send("second");
		let outcome = await done;
		assert.equal(outcome.text, "done: second");
		assert.equal(events.filter((event) => event.type === "busy").length, 1, "one busy period");
		done = idle();
		session.send("long [slow:20000]");
		await new Promise((resolve) => setTimeout(resolve, 300));
		await session.interrupt();
		outcome = await done;
		assert.equal(outcome.status, "interrupted");
	} finally {
		await session.close();
	}
});

const hasCodex = (() => {
	try {
		execFileSync("codex", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

test("Codex app-server (the installed CLI, offline upstream): turns, and reopening the thread", { skip: !hasCodex && "codex not installed" }, async () => {
	const upstream = await startFakeResponsesServer();
	const saved = { ...process.env };
	Object.assign(process.env, upstream.codexHome(path.join(tmp, "codex-home")));
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-"));
	try {
		let session = await CodexSession.start("codex", { cwd, access: "full", instructions: "be brief" });
		const threadId = session.sessionId;
		try {
			assert.ok(threadId);
			assert.equal(session.model, upstream.model);
			const { idle } = collect(session);
			const done = idle();
			session.send("Say hello from the app-server test");
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.match(outcome.text, /handled: Say hello from the app-server test/);
		} finally {
			await session.close();
		}
		session = await CodexSession.start("codex", { cwd, access: "full", resume: threadId });
		try {
			assert.equal(session.sessionId, threadId);
			const { idle } = collect(session);
			const done = idle();
			session.send("And again");
			assert.match((await done).text, /handled: And again/);
		} finally {
			await session.close();
		}
		assert.ok(upstream.requests.length >= 2);
	} finally {
		process.env = saved;
		await upstream.close();
	}
});

test("Claude (live, your Claude Code login): a turn and a mid-turn steer", { skip: process.env["PIREX_LIVE"] !== "1" && "set PIREX_LIVE=1" }, async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "claude-"));
	const session = await ClaudeSession.start("claude:claude-haiku-5-5", { cwd, access: "full", model: "claude-haiku-5-5" });
	try {
		const { events, idle } = collect(session);
		const done = idle();
		session.send("Run the shell command `sleep 6` with your Bash tool, then reply with exactly: FIRST");
		setTimeout(() => session.send("Before you reply, also create steer.txt containing the word steered."), 3000);
		const outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(fs.readFileSync(path.join(cwd, "steer.txt"), "utf8").trim(), "steered");
		assert.equal(events.filter((event) => event.type === "busy").length, 1, "the steer joined the same busy period");
	} finally {
		await session.close();
	}
});
