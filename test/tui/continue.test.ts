// /continue against real sessions of the fake ACP agent (registered as two providers), through /model's model source:
// a usage wait carries on in the same session, or, with a switch to another provider queued during the wait, ends on
// that provider, which gets the handoff of the conversation before the continue prompt.
import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { registerAgent, startAgent } from "../../src/agents/registry.ts";
import { Conversation } from "../../src/conversation.ts";
import { readTranscript } from "../../src/transcript.ts";
import type { SessionRecord } from "../../src/domain.ts";
import { writeJsonAtomic } from "../../src/fsutil.ts";
import { paneModels } from "../../src/models.ts";
import { ChatUI, HANDOFF_CONTINUE_PROMPT, chatTitle } from "../../src/tui/index.tsx";
import { readPromptLog } from "../fixtures/prompt-log.ts";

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
	if (conversation) await Effect.runPromise(Effect.ignore(conversation.close()));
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
	const session = await Effect.runPromise(startAgent("fake", options));
	const now = new Date().toISOString();
	const record: SessionRecord = {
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
	ui = await Effect.runPromise(
		ChatUI.open(
			{ header: { left: chatTitle(session.agent, session.model, dir) }, conversation: c, models, cwd: dir },
			setup.renderer,
		),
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
	const outcome = await Effect.runPromise(idle);
	assert.equal(outcome.status, "completed", outcome.error);
	assert.equal(p.conversation.session, p.original);
	assert.equal(p.conversation.usageWait, undefined);
	assert.equal(fs.existsSync(path.join(p.dir, "usage-wait.json")), false);
	const prompts = readPromptLog(p.dir);
	assert.equal(new Set(prompts.map(prompt => prompt.sessionId)).size, 1);
	assert.match(promptText(prompts.at(-1)!), /usage limit[\s\S]*try again now/);
	assert.doesNotMatch(promptText(prompts.at(-1)!), /Pirex handoff/);
});

test("/cancel disables auto-resume before a second /cancel ends the task", async () => {
	const p = await waitingPane("pause");
	const idle = p.conversation.nextIdle();
	await p.type("/cancel");
	assert.equal(p.conversation.usageWait?.manual, true);
	assert.equal(p.conversation.busy, true);
	assert.equal(JSON.parse(fs.readFileSync(path.join(p.dir, "usage-wait.json"), "utf8")).manual, true);
	await p.type("/cancel");
	assert.equal((await Effect.runPromise(idle)).status, "failed");
	assert.equal(p.conversation.busy, false);
	assert.equal(fs.existsSync(path.join(p.dir, "usage-wait.json")), false);
});

test("/model during a usage wait immediately hands the work off", async () => {
	const p = await waitingPane("handoff");
	const catalog = await Effect.runPromise(p.models.open("other", new AbortController().signal));
	const idle = p.conversation.nextIdle();
	assert.equal(await Effect.runPromise(catalog.select(catalog.models[0]!)), "applied");
	const outcome = await Effect.runPromise(idle);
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
