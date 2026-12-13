// /continue against real sessions of the fake ACP agent (registered as two providers), through /model's model source:
// a usage wait carries on in the same session, or, with a switch to another provider queued during the wait, ends on
// that provider, which gets the handoff of the conversation before the continue prompt.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { registerAgent, startAgent } from "../../src/agents/registry.js";
import { Conversation } from "../../src/conversation.js";
import { readTranscript } from "../../src/transcript.js";
import { currentVersion, VERSIONED } from "../../src/migrate.js";
import type { SessionRecord } from "../../src/domain.js";
import { writeJsonAtomic } from "../../src/fsutil.js";
import { paneModels } from "../../src/models.js";
import { ChatUI, HANDOFF_CONTINUE_PROMPT, span } from "../../src/tui/index.js";
import { readPromptLog } from "../fixtures/prompt-log.js";

const FAKE_ACP = path.resolve(import.meta.dir, "../fixtures/fake-acp-agent.ts");
let tmp = "";
const savedEnv = { ...process.env };
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-continue-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
	registerAgent("other", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
let conversation: Conversation | undefined;
afterEach(async () => {
	ui?.close();
	ui = undefined;
	await conversation?.close().catch(() => {});
	conversation = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});
afterAll(() => {
	process.env = savedEnv;
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** A pane on the fake agent, waiting for a usage reset an hour away after its first turn hit the limit. */
async function waitingPane(name: string) {
	const dir = fs.mkdtempSync(path.join(tmp, name + "-"));
	const options = { cwd: dir, access: "full" as const };
	const session = await startAgent("fake", options);
	const now = new Date().toISOString();
	const record: SessionRecord = {
		version: currentVersion(VERSIONED.session),
		agent: "fake",
		sessionId: session.sessionId,
		model: session.model ?? null,
		startedAt: now,
		updatedAt: now,
		unused: true,
	};
	const sessionFile = path.join(dir, "session.json");
	writeJsonAtomic(sessionFile, record);
	const c = (conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), {
		jitterMs: 0,
		waitFile: path.join(dir, "usage-wait.json"),
	}));
	const models = paneModels({ conversation: c, sessionFile, record, options });
	setup = await createTestRenderer({ width: 100, height: 40 });
	ui = await ChatUI.open(
		{ header: { left: [span("pirex  fake")] }, conversation: c, models, cwd: dir },
		setup.renderer,
	);
	const t = setup;
	const type = async (line: string): Promise<void> => {
		await t.mockInput.typeText(line);
		t.mockInput.pressEnter();
	};
	await type("ORIGINAL write the parser [fail:usage_limit:3600]");
	for (let i = 0; i < 300 && !c.usageWait; i++) await new Promise(resolve => setTimeout(resolve, 10));
	assert.ok(c.usageWait, "waiting for the usage reset");
	return { dir, conversation: c, models, type, original: session };
}

const promptText = (record: { blocks: readonly { text?: string | undefined }[] }): string =>
	record.blocks.map(block => block.text ?? "").join("\n");

test("/continue during a usage wait carries on in the same session", async () => {
	const p = await waitingPane("same");
	const idle = p.conversation.nextIdle();
	await p.type("/continue");
	const outcome = await idle;
	assert.equal(outcome.status, "completed", outcome.error);
	assert.equal(p.conversation.session, p.original);
	assert.equal(p.conversation.usageWait, undefined);
	assert.equal(fs.existsSync(path.join(p.dir, "usage-wait.json")), false);
	const prompts = readPromptLog(p.dir);
	assert.equal(new Set(prompts.map(prompt => prompt.sessionId)).size, 1);
	assert.match(promptText(prompts.at(-1)!), /usage limit[\s\S]*try again now/);
	assert.doesNotMatch(promptText(prompts.at(-1)!), /Pirex handoff/);
});

test("/continue after /model to another provider during a usage wait hands the work off there", async () => {
	const p = await waitingPane("handoff");
	const catalog = await p.models.open("other", new AbortController().signal);
	assert.equal(await catalog.select(catalog.models[0]!), "queued", "the work is still in progress");
	assert.equal(p.models.hasQueuedProvider?.(), true);
	assert.equal(p.conversation.session, p.original, "nothing switches before /continue");
	const idle = p.conversation.nextIdle();
	await p.type("/continue");
	const outcome = await idle;
	assert.equal(outcome.status, "completed", outcome.error);
	assert.match(p.conversation.session.agent, /^other/);
	assert.notEqual(p.conversation.session, p.original);
	assert.equal(p.models.hasQueuedProvider?.(), false);
	assert.equal(p.conversation.usageWait, undefined);
	assert.equal(fs.existsSync(path.join(p.dir, "usage-wait.json")), false);
	const prompts = readPromptLog(p.dir);
	const last = prompts.at(-1)!;
	assert.notEqual(last.sessionId, prompts[0]!.sessionId, "sent to the new provider's session");
	const sent = promptText(last);
	assert.match(sent, /^\[Pirex handoff · full_thread_summary\][\s\S]*ORIGINAL write the parser/);
	assert.ok(sent.endsWith("User message:\n" + HANDOFF_CONTINUE_PROMPT), sent);
	const entries = readTranscript(path.join(p.dir, "transcript.jsonl"));
	assert.equal(entries.filter(e => e.kind === "handoff").length, 1);
	assert.ok(entries.some(e => e.kind === "notice" && e.text?.startsWith("Model changed to other")));
	assert.ok(entries.some(e => e.kind === "pirex" && e.text === HANDOFF_CONTINUE_PROMPT));
});
