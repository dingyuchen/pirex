// The agent runtimes, driven for real: an ACP agent (the SDK-built fixture), the installed Codex app-server against a
// local fake Responses API, the installed Claude Code (through the Claude Agent SDK) against a local fake Messages API,
// and (with PIREX_LIVE=1) the signed-in Claude Code. Attachments are checked on the wire: the blocks the ACP agent
// received, the request bodies Codex and Claude Code sent upstream.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { AcpSession } from "../src/agents/acp.js";
import { ClaudeSession, claudeBin } from "../src/agents/claude.js";
import { CodexSession } from "../src/agents/codex.js";
import { parseAgentRef, registerAgent, registeredAgents, resolveAgentRef, startAgent, unregisterAgent } from "../src/agents/registry.js";
import type { AgentEvent, AgentSession, TurnOutcome } from "../src/agents/types.js";
import { importFile } from "../src/attachments.js";
import { Conversation, readTranscript } from "../src/conversation.js";
import type { Attachment, SessionRecord } from "../src/domain.js";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parseRecord, recordKind } from "../src/domain.js";
import { writeJsonAtomic } from "../src/fsutil.js";
import { currentVersion, readVersioned, VERSIONED } from "../src/migrate.js";
import { paneModels } from "../src/models.js";
import { lastUserBlocks, startFakeMessagesServer } from "./fixtures/fake-messages-server.js";
import { readPromptLog } from "./fixtures/prompt-log.js";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.js";
import { encodePng, redOverBlue } from "./fixtures/png.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.js", import.meta.url));
const fakeAcp = { command: process.execPath, args: [FAKE_ACP], env: {} };
let tmp = "";
before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-agents-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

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
	obj({ type: str(), text: opt(str()), title: opt(str()), source: opt(obj({ type: str(), media_type: str(), data: str() }, { open: true })) }, { open: true }),
);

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
			["busy", "prompt-accepted", "tool", "tool-output", "tool-done", "message", "idle"],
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
			assert.ok((await session.listModels()).length);
			await session.setModel("pirex-second-model");
			const { idle } = collect(session);
			const done = idle();
			session.send("Say hello from the app-server test");
			const outcome = await done;
			assert.equal(outcome.status, "completed", outcome.error);
			assert.match(outcome.text, /handled: Say hello from the app-server test/);
			assert.equal(upstream.requests.at(-1)?.model, "pirex-second-model");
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

test("ACP wire: an image block, embedded text and blob resources, and a note per attachment", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-media-"));
	const { png, image, notes, blob } = attachments(cwd);
	const session = await AcpSession.start("fake", fakeAcp, { cwd, access: "full" });
	try {
		assert.deepEqual(session.promptCapabilities, { image: true, embeddedContext: true });
		const { idle } = collect(session);
		const done = idle();
		session.send("what is wrong in this screenshot?", [image, notes, blob]);
		const outcome = await done;
		assert.equal(outcome.text, "done: what is wrong in this screenshot? [got: image image/png, resource:text text/markdown, resource:blob application/octet-stream]");
		const [prompt] = prompts(cwd);
		const [text, imageBlock, notesBlock, blobBlock] = prompt?.blocks ?? [];
		assert.match(text?.text ?? "", /^what is wrong in this screenshot\?\n\n\[Attachment 1: image "shot\.png" \(image\/png, 24x12, \d+ B\) saved at /);
		assert.match(text?.text ?? "", /\[Attachment 3: file "data\.bin" \(application\/octet-stream, 5 B\)/);
		assert.deepEqual(imageBlock, { type: "image", mimeType: "image/png", bytes: png.length, sha256: sha(png), uri: pathToFileURL(image.path).href });
		assert.deepEqual(notesBlock, { type: "resource:text", uri: pathToFileURL(notes.path).href, mimeType: "text/markdown", bytes: notes.bytes, sha256: notes.sha256 });
		assert.deepEqual(blobBlock, { type: "resource:blob", uri: pathToFileURL(blob.path).href, mimeType: "application/octet-stream", bytes: 5, sha256: blob.sha256 });
	} finally {
		await session.close();
	}
});

test("ACP wire: an agent without image or embedded-context support gets resource links", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-plain-"));
	const { image, notes } = attachments(cwd);
	const session = await AcpSession.start("plain", { ...fakeAcp, env: { FAKE_ACP_PLAIN: "1" } }, { cwd, access: "full" });
	try {
		assert.deepEqual(session.promptCapabilities, { image: false, embeddedContext: false });
		const { idle } = collect(session);
		const done = idle();
		session.send("look", [image, notes]);
		await done;
		const blocks = prompts(cwd)[0]?.blocks ?? [];
		assert.deepEqual(
			blocks.slice(1),
			[
				{ type: "resource_link", uri: pathToFileURL(image.path).href, name: "shot.png", mimeType: "image/png", bytes: image.bytes },
				{ type: "resource_link", uri: pathToFileURL(notes.path).href, name: "notes.md", mimeType: "text/markdown", bytes: notes.bytes },
			],
		);
	} finally {
		await session.close();
	}
});

test("ACP: an image sent while busy is queued with its prompt; images the agent sends back are stored and recorded", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-busy-"));
	const { png, image } = attachments(cwd);
	const session = await AcpSession.start("fake", fakeAcp, { cwd, access: "full" });
	const conversation = new Conversation(session, path.join(cwd, "convo", "transcript.jsonl"));
	try {
		let done = conversation.nextIdle();
		conversation.send("first [slow:600]", "user");
		conversation.send("also check this", "user", [image]);
		let outcome = await done;
		assert.equal(outcome.text, "done: also check this [got: image image/png]");
		const queued = prompts(cwd)[1]?.blocks.find((block) => block.type === "image");
		assert.equal(queued?.sha256, sha(png), "the queued prompt carried the image");
		const steer = readTranscript(conversation.transcript).find((entry) => entry.kind === "steer");
		assert.equal(steer?.attachments?.[0]?.sha256, image.sha256, "recorded as a steer with its attachment");

		done = conversation.nextIdle();
		conversation.send("draw the fix [reply-image]", "user");
		outcome = await done;
		assert.equal(outcome.status, "completed");
		const media = readTranscript(conversation.transcript).filter((entry) => entry.kind === "media");
		assert.deepEqual(
			media.map((entry) => [entry.id ?? "agent", entry.attachments?.[0]?.kind, entry.attachments?.[0]?.mime, entry.attachments?.[0]?.width]),
			[
				["write", "image", "image/png", 8],
				["agent", "image", "image/png", 8],
			],
			"one from the tool call, one from the agent's message",
		);
		for (const entry of media) {
			const stored = entry.attachments?.[0];
			assert.ok(stored && stored.path.startsWith(path.join(cwd, "convo", "attachments")), "stored beside the transcript");
			assert.equal(sha(fs.readFileSync(stored.path)), stored.sha256);
		}
	} finally {
		await conversation.close();
	}
});

test("Codex wire (the installed CLI, offline upstream): images as input_image, text files inline, steering with an image", { skip: !hasCodex && "codex not installed" }, async () => {
	const upstream = await startFakeResponsesServer();
	const saved = { ...process.env };
	Object.assign(process.env, upstream.codexHome(path.join(tmp, "codex-media-home")));
	const cwd = fs.mkdtempSync(path.join(tmp, "codex-media-"));
	const { png, image, notes } = attachments(cwd);
	const session = await CodexSession.start("codex", { cwd, access: "full" });
	try {
		const { events, idle } = collect(session);
		let done = idle();
		session.send("what is wrong in this screenshot?", [image, notes]);
		let outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		const parts = upstream.requests.at(-1)?.userParts ?? [];
		const images = parts.filter((part) => part.type === "input_image");
		assert.equal(images.length, 1, JSON.stringify(parts.map((part) => part.type)));
		const url = images[0]?.imageUrl ?? "";
		assert.match(url, /^data:image\/png;base64,/);
		const sent = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
		assert.equal(sent.subarray(1, 4).toString("ascii"), "PNG", "Codex sent the picture upstream as a PNG");
		assert.deepEqual([sent.readUInt32BE(16), sent.readUInt32BE(20)], [24, 12], "at its size");
		const texts = parts.map((part) => part.text ?? "").join("\n");
		assert.match(texts, /what is wrong in this screenshot\?/);
		assert.match(texts, /\[Attachment 2: file "notes\.md"/);
		assert.match(texts, /<attachment name="notes\.md" path="[^"]+">\n# Notes\nthe header is off by 2px/);

		// A steer with an image joins the running turn (the upstream answers slowly, so the turn is still open).
		const second = encodePng(10, 6, () => [0, 255, 0, 255]);
		fs.writeFileSync(path.join(cwd, "second.png"), second);
		const steerImage = importFile("second.png", path.join(cwd, "attachments"), { cwd });
		const before = upstream.requests.length;
		done = idle();
		session.send("think about it [slow:2500]");
		await new Promise((resolve) => setTimeout(resolve, 1200));
		session.send("and compare with this one", [steerImage]);
		outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		const later = upstream.requests.slice(before).flatMap((request) => request.userParts);
		const steered = later.filter((part) => part.type === "input_image").map((part) => Buffer.from((part.imageUrl ?? "").split(",")[1] ?? "", "base64"));
		assert.ok(steered.some((data) => data.readUInt32BE(16) === 10 && data.readUInt32BE(20) === 6), "the steered image went upstream");
		assert.equal(events.filter((event) => event.type === "busy").length, 2, "the steer joined the second busy period");
		assert.ok(png.length > 0);
	} finally {
		await session.close();
		process.env = saved;
		await upstream.close();
	}
});

const hasClaude = claudeBin() !== undefined;

test("Claude wire (the installed Claude Code, offline upstream): image and document blocks, a steer with an image, a tool's image back", { skip: !hasClaude && "claude not installed" }, async () => {
	const upstream = await startFakeMessagesServer();
	const saved = { ...process.env };
	delete process.env["ANTHROPIC_AUTH_TOKEN"];
	Object.assign(process.env, upstream.env(fs.mkdtempSync(path.join(tmp, "claude-config-"))));
	const cwd = fs.mkdtempSync(path.join(tmp, "claude-media-"));
	const { png, image, notes } = attachments(cwd);
	const session = await ClaudeSession.start("claude", { cwd, access: "full", model: "claude-haiku-5-5" });
	try {
		const { events, idle } = collect(session);
		let done = idle();
		session.send("what is wrong in this screenshot?", [image, notes]);
		let outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		// Claude Code adds its own text blocks (reminders) around the message's; ours are in order among them.
		assert.match(outcome.text, /^fake claude saw: (text,)*image,document(,text)*$/);
		const json = lastUserBlocks(upstream.requests.at(-1)?.body).map((block, i) => parseRecord(ClaudeBlock, block, `user block ${i}`));
		const at = json.findIndex((block) => block.type === "text" && block.text?.startsWith("what is wrong"));
		const [text, imageBlock, documentBlock] = json.slice(at, at + 3);
		assert.match(text?.text ?? "", /^what is wrong in this screenshot\?\n\n\[Attachment 1: image "shot\.png"/);
		assert.deepEqual(imageBlock?.source, { type: "base64", media_type: "image/png", data: png.toString("base64") });
		assert.equal(documentBlock?.type, "document");
		assert.equal(documentBlock?.title, "notes.md");
		assert.deepEqual(documentBlock?.source, { type: "text", media_type: "text/plain", data: "# Notes\nthe header is off by 2px\n" });

		// A steer with an image, while the upstream is still answering: it joins the same busy period.
		const busyBefore = events.filter((event) => event.type === "busy").length;
		const second = encodePng(10, 6, () => [0, 255, 0, 255]);
		fs.writeFileSync(path.join(cwd, "second.png"), second);
		const steerImage = importFile("second.png", path.join(cwd, "attachments"), { cwd });
		done = idle();
		session.send("think about it [slow:2000]");
		await new Promise((resolve) => setTimeout(resolve, 800));
		session.send("and compare with this one", [steerImage]);
		outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.equal(events.filter((event) => event.type === "busy").length, busyBefore + 1, "one busy period");
		const sentImages = upstream.requests.flatMap((request) => lastUserBlocks(request.body)).filter((block) => JSON.stringify(block).includes(second.toString("base64")));
		assert.equal(sentImages.length >= 1, true, "the steered image went upstream");

		const choices = await session.listModels();
		const sonnet = choices.find(m => m.id === "sonnet");
		assert.ok(sonnet);
		await session.setModel(sonnet.id);
		assert.equal(session.agent, "claude:sonnet");

		// Claude reads an image with its Read tool: the tool result's image comes back as media of that tool call.
		const picture = path.join(cwd, "diagram.png");
		fs.writeFileSync(picture, encodePng(12, 6, () => [255, 128, 0, 255]));
		done = idle();
		session.send(`[read-image ${picture}]`);
		outcome = await done;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.match(JSON.stringify(upstream.requests.at(-1)?.body), /"model":"claude-sonnet/);
		const tool = events.find((event) => event.type === "tool" && event.name === "Read");
		const media = events.find((event) => event.type === "media");
		assert.ok(tool && tool.type === "tool");
		assert.ok(media && media.type === "media" && "data" in media.media);
		assert.equal(media.toolId, tool.id);
		assert.equal(Buffer.from(media.media.data.subarray(1, 4)).toString("ascii"), "PNG");
	} finally {
		await session.close();
		process.env = saved;
		await upstream.close();
	}
});

test("Handoff: a pane moves from the fake ACP agent to Codex (offline upstream); the history reaches Codex exactly once, across a restart before the next prompt", { skip: !hasCodex && "codex not installed" }, async () => {
	const upstream = await startFakeResponsesServer();
	const saved = { ...process.env };
	Object.assign(process.env, upstream.codexHome(path.join(tmp, "codex-handoff-home")));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "handoff-agents.json");
	registerAgent("fake", fakeAcp);
	const dir = fs.mkdtempSync(path.join(tmp, "handoff-"));
	const options = { cwd: dir, access: "full" as const };
	const sessionFile = path.join(dir, "session.json");
	const transcript = path.join(dir, "transcript.jsonl");
	const turn = async (conversation: Conversation, text: string): Promise<TurnOutcome> => {
		const idle = conversation.nextIdle();
		conversation.send(text);
		return idle;
	};
	let conversation: Conversation | undefined;
	try {
		// The pane starts on the fake ACP agent and does some work there.
		const acp = await startAgent("fake", options);
		let record: SessionRecord = { version: currentVersion(VERSIONED.session), agent: "fake", sessionId: acp.sessionId, model: acp.model ?? null, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), unused: true };
		writeJsonAtomic(sessionFile, record);
		conversation = new Conversation(acp, transcript);
		let models = paneModels({ conversation, sessionFile, record, options });
		assert.equal((await turn(conversation, "HANDOFF-ONE create notes.txt")).status, "completed");

		// /model codex: a new Codex thread, owed the whole conversation.
		const catalog = await models.open("codex", new AbortController().signal);
		assert.equal(catalog.handoff, "full_thread_summary");
		assert.equal(await catalog.select(catalog.models.find((m) => m.current) ?? catalog.models[0]!), "applied");
		assert.equal(conversation.session.agent.split(":")[0], "codex");
		assert.equal(readVersioned(VERSIONED.session, sessionFile)?.handoff?.state, "pending");
		assert.equal(upstream.requests.length, 0, "switching sends nothing");

		// Pirex stops before the next prompt, and reopens the pane as parent.ts and worker.ts do.
		await conversation.close();
		conversation = undefined;
		const earlier = readVersioned(VERSIONED.session, sessionFile);
		assert.ok(earlier?.unused && earlier.handoff?.state === "pending");
		const codex = await startAgent(earlier.agent, options);
		record = { ...earlier, sessionId: codex.sessionId, model: codex.model ?? null, updatedAt: new Date().toISOString(), unused: true };
		writeJsonAtomic(sessionFile, record);
		conversation = new Conversation(codex, transcript);
		models = paneModels({ conversation, sessionFile, record, options });

		let outcome = await turn(conversation, "HANDOFF-TWO carry on");
		assert.equal(outcome.status, "completed", outcome.error);
		const count = (parts: readonly { text?: string }[], needle: string): number => parts.filter((part) => part.text?.includes(needle)).length;
		let parts = upstream.requests.at(-1)?.userParts ?? [];
		assert.equal(count(parts, "[Pirex handoff · full_thread_summary]"), 1, JSON.stringify(parts.map((part) => part.text?.slice(0, 80))));
		const sent = parts.find((part) => part.text?.includes("[Pirex handoff"))?.text ?? "";
		assert.match(sent, /This conversation moved to you \(codex[^)]*\) from fake/);
		assert.match(sent, /HANDOFF-ONE create notes\.txt/);
		assert.match(sent, /done: HANDOFF-ONE create notes\.txt/);
		assert.match(sent, /User message:\nHANDOFF-TWO carry on/);
		assert.equal(readVersioned(VERSIONED.session, sessionFile)?.handoff?.state, "injected");

		// The next turn carries no new handoff; the one in Codex's own history is not repeated.
		outcome = await turn(conversation, "HANDOFF-THREE and finish");
		assert.equal(outcome.status, "completed", outcome.error);
		parts = upstream.requests.at(-1)?.userParts ?? [];
		assert.equal(count(parts, "[Pirex handoff"), 1, "the handoff appears once, as history");
		assert.ok(parts.some((part) => part.text?.trim() === "HANDOFF-THREE and finish"));
		assert.equal(readTranscript(transcript).filter((entry) => entry.kind === "handoff").length, 1);
	} finally {
		await conversation?.close();
		process.env = saved;
		await upstream.close();
	}
});
