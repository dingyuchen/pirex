import { Effect } from "effect";
// Handing a conversation to another provider: selection order, the budget and byte caps, tool output truncation,
// naming what was omitted, the transition policy, and (against the fake ACP agent registered under two names) a pane
// switching providers through /model's model source: the full history once, a delta on switch-back, a switch queued
// while the pane works, and `--fresh`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, spyOn, test } from "bun:test";
import { AcpSession } from "@/agents/acp.ts";
import { registerAgent, startAgent, unregisterAgent } from "@/agents/registry.ts";
import { Conversation } from "@/conversation.ts";
import { fromPromise, Result } from "@/effect.ts";
import { readTranscript } from "@/transcript.ts";
import { Records, type RunManifest, type SessionRecord, type TranscriptEntry } from "@/domain.ts";
import { runPaths } from "@/layout.ts";
import { openParent } from "@/parent.ts";
import { readRecord, writeJsonAtomic } from "@/fsutil.ts";
import {
	buildHandoff,
	capOutput,
	handoffBudget,
	handoffItems,
	handoffSummary,
	priorityOrder,
	transitionPolicy,
	withHandoff,
} from "@/handoff.ts";
import { paneModels } from "@/models.ts";
import { readPromptLog } from "./fixtures/prompt-log.ts";
import { removeDir } from "./fixtures/platform.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
const savedEnv = { ...process.env };
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-handoff-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
	registerAgent("other", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
afterAll(async () => {
	process.env = savedEnv;
	await removeDir(tmp);
});

let clock = Date.parse("2026-12-12T10:00:00Z");
const at = (): string => new Date((clock += 1000)).toISOString();
const entry = (fields: Omit<TranscriptEntry, "at">): TranscriptEntry => ({ at: at(), ...fields }) as TranscriptEntry;

/** A small conversation: a task, tool calls, messages, a steer, reasoning and an error. */
function conversation(): TranscriptEntry[] {
	return [
		entry({ kind: "task", text: "FIRST-USER build the parser" }),
		entry({ kind: "busy" }),
		entry({ kind: "reasoning", agent: "codex", text: "SECRET-REASONING" }),
		entry({ kind: "tool", agent: "codex", id: "t1", name: "shell", text: "npm test" }),
		entry({ kind: "tool-done", agent: "codex", id: "t1", ok: false, text: "exit 1", output: "1 failing\n" }),
		entry({ kind: "message", agent: "codex", text: "MIDDLE-ASSISTANT the tests fail" }),
		entry({ kind: "idle", status: "completed" }),
		entry({ kind: "user", text: "MIDDLE-USER fix it" }),
		entry({ kind: "notice", level: "info", text: "INFO-NOTICE" }),
		entry({ kind: "tool", agent: "codex", id: "t2", name: "edit", text: "update src/parser.ts" }),
		entry({ kind: "tool-done", agent: "codex", id: "t2", ok: true, text: "completed" }),
		entry({ kind: "message", agent: "codex", text: "LAST-ASSISTANT fixed" }),
		entry({ kind: "idle", status: "interrupted" }),
		entry({ kind: "user", text: "LAST-USER thanks, now document it" }),
		entry({ kind: "idle", status: "failed", text: "usage limit reached" }),
	];
}

test("handoff items: what is included, excluded, and how tool calls are folded with their results", () => {
	const items = handoffItems(conversation());
	assert.deepEqual(
		items.map(item => `${item.role}/${item.kind}`),
		[
			"user/task",
			"tool/shell",
			"assistant/message",
			"user/message",
			"tool/edit",
			"assistant/message",
			"interruption/turn interrupted",
			"user/message",
			"error/turn failed",
		],
	);
	const text =
		buildHandoff(conversation(), { strategy: "full_thread_summary", from: "codex", to: "claude" })?.text ?? "";
	assert.doesNotMatch(text, /SECRET-REASONING/, "reasoning is not handed off");
	assert.doesNotMatch(text, /INFO-NOTICE/, "informational notices are not handed off");
	assert.match(
		text,
		/\[Historical tool; shell; codex; [^\]]+\]\ncommand: npm test\nresult: failed \(exit 1\)\noutput:\n1 failing/,
	);
	assert.match(text, /\[Historical user; task; [^\]]+\]\nFIRST-USER build the parser/);
	assert.match(text, /\[Historical error; turn failed; [^\]]+\]\nusage limit reached/);
	assert.match(text, /^\[Pirex handoff · full_thread_summary\] This conversation moved to you \(claude\) from codex\./);
	assert.match(text, /context, not a new request/);
	assert.match(text, /\[End of handoff history\]$/);
	assert.equal(withHandoff("CTX", "hello"), "CTX\n\nUser message:\nhello");
});

test("selection order: last user, last assistant, first user, latest tool, then the rest newest-first", () => {
	const items = handoffItems(conversation());
	const order = priorityOrder(items).map(i => items[i]?.body.split("\n")[0] ?? "");
	assert.deepEqual(order.slice(0, 4), [
		"LAST-USER thanks, now document it",
		"LAST-ASSISTANT fixed",
		"FIRST-USER build the parser",
		"command: update src/parser.ts",
	]);
	assert.equal(order[4], "usage limit reached", "then newest first");

	// A budget that holds only a few items keeps the anchors, in their original order, and names the rest.
	const handoff = buildHandoff(conversation(), {
		strategy: "full_thread_summary",
		from: "codex",
		to: "claude",
		budget: { tokens: 1024, bytes: 1250 },
	});
	assert.ok(handoff);
	assert.ok(handoff.bytes <= 1250, `${handoff.bytes} bytes`);
	assert.ok(handoff.omitted > 0);
	assert.equal(handoff.items + handoff.omitted, items.length);
	const kept = ["FIRST-USER", "LAST-ASSISTANT", "LAST-USER"].map(marker => handoff.text.indexOf(marker));
	assert.ok(
		kept.every(i => i >= 0),
		"the anchors are kept",
	);
	assert.deepEqual(
		[...kept].sort((a, b) => a - b),
		kept,
		"shown in their original order",
	);
	assert.match(
		handoff.text,
		/\[Omitted \d+ items? here: [^\]]*(assistant message|tool shell)/,
		"omitted items are named where they were",
	);
	assert.match(
		handoff.text,
		new RegExp(`${handoff.items} of ${items.length} items are shown; ${handoff.omitted} (was|were) omitted`),
	);
});

test("budget: PIREX_HANDOFF_TOKENS is clamped, and bytes never exceed min(64,000, tokens × 4)", () => {
	assert.deepEqual(handoffBudget({}), { tokens: 16_000, bytes: 64_000 });
	assert.deepEqual(handoffBudget({ PIREX_HANDOFF_TOKENS: "10" }), { tokens: 1_024, bytes: 4_096 });
	assert.deepEqual(handoffBudget({ PIREX_HANDOFF_TOKENS: "2000" }), { tokens: 2_000, bytes: 8_000 });
	assert.deepEqual(handoffBudget({ PIREX_HANDOFF_TOKENS: "1000000" }), { tokens: 64_000, bytes: 64_000 });
	assert.deepEqual(handoffBudget({ PIREX_HANDOFF_TOKENS: "lots" }), { tokens: 16_000, bytes: 64_000 });

	const long: TranscriptEntry[] = [];
	for (let i = 0; i < 400; i++) {
		long.push(entry({ kind: "user", text: `question ${i} ${"q".repeat(300)}` }));
		long.push(entry({ kind: "message", agent: "codex", text: `answer ${i} ${"a".repeat(300)}` }));
	}
	for (const budget of [handoffBudget({}), handoffBudget({ PIREX_HANDOFF_TOKENS: "1024" })]) {
		const handoff = buildHandoff(long, { strategy: "full_thread_summary", from: "codex", to: "claude", budget });
		assert.ok(handoff);
		assert.ok(
			handoff.bytes <= budget.bytes && handoff.tokens <= budget.tokens,
			`${handoff.bytes} bytes within ${budget.bytes}`,
		);
		assert.ok(handoff.bytes > budget.bytes * 0.8, "the budget is used");
		assert.match(handoff.text, /question 399/);
		assert.match(handoff.text, /question 0 /, "the first user message is kept");
		assert.doesNotMatch(handoff.text, /question 200 /);
	}

	// An anchor larger than the whole budget is cut to its tail rather than dropped.
	const huge = [entry({ kind: "user", text: `HEAD${"x".repeat(20_000)}TAIL` })];
	const cut = buildHandoff(huge, {
		strategy: "full_thread_summary",
		from: "codex",
		to: "claude",
		budget: handoffBudget({ PIREX_HANDOFF_TOKENS: "1024" }),
	});
	assert.ok(cut && cut.bytes <= 4_096);
	assert.match(cut.text, /\[truncated\]\nx+TAIL/);
	assert.doesNotMatch(cut.text, /HEAD/);
});

test("tool output is capped at 2,000 characters, keeping the tail after [truncated]", () => {
	const output = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
	const capped = capOutput(output);
	assert.ok(capped.startsWith("[truncated]\n"));
	assert.equal(capped.length, "[truncated]\n".length + 2_000);
	assert.ok(capped.endsWith("line 399"));
	assert.equal(capOutput(capped), capped, "capping twice changes nothing");
	assert.equal(capOutput("short"), "short");
	const text =
		buildHandoff(
			[
				entry({ kind: "tool", id: "t", name: "shell", text: "seq 400" }),
				entry({ kind: "tool-done", id: "t", ok: true, output }),
			],
			{ strategy: "full_thread_summary", from: "codex", to: "claude" },
		)?.text ?? "";
	assert.match(text, /output:\n\[truncated\]\n/);
	assert.doesNotMatch(text, /line 0\n/);
	assert.match(text, /line 399/);
});

test("file changes list paths and status without including any diff or file content", () => {
	const items = handoffItems([
		entry({ kind: "tool", id: "c", name: "edit", changedPaths: ["src/codex.ts"] }),
		entry({ kind: "tool-done", id: "c", ok: true, output: "+ PRIVATE-DIFF" }),
		entry({ kind: "tool", id: "a", name: "replace file contents", text: "PRIVATE-INPUT" }),
		entry({ kind: "tool-done", id: "a", ok: false, text: "PRIVATE-ERROR", changedPaths: ["src/acp.ts"] }),
	]);
	assert.deepEqual(
		items.map(i => [i.kind, i.body]),
		[
			["edit", "file changes:\nsrc/codex.ts\nresult: ok"],
			["edit", "file changes:\nsrc/acp.ts\nresult: failed"],
		],
	);
});

test("delta strategy: only what happened since the provider last saw the conversation", () => {
	const entries = conversation();
	const since = 7;
	const handoff = buildHandoff(entries, {
		strategy: "delta_since_target_last_seen",
		since,
		from: "claude",
		to: "codex",
	});
	assert.ok(handoff);
	assert.match(
		handoff.text,
		/^\[Pirex handoff · delta_since_target_last_seen\] You \(codex\) worked on this conversation earlier\. It then continued with claude/,
	);
	assert.doesNotMatch(handoff.text, /FIRST-USER|MIDDLE-ASSISTANT/);
	assert.match(handoff.text, /MIDDLE-USER fix it/);
	assert.equal(
		buildHandoff(entries, {
			strategy: "delta_since_target_last_seen",
			since: entries.length,
			from: "claude",
			to: "codex",
		}),
		undefined,
		"nothing new: no handoff",
	);
	assert.equal(buildHandoff([], { strategy: "full_thread_summary", from: "a", to: "b" }), undefined);
	assert.equal(
		handoffSummary({ from: "codex", items: 23, omitted: 2 }),
		"handed off from codex · 23 items · 2 omitted",
	);
	assert.equal(handoffSummary({ from: "codex", items: 1, omitted: 0 }), "handed off from codex · 1 item");
});

test("transition policy: reuse, switch the model in-session, resume with a delta, or start new with a handoff", () => {
	assert.deepEqual(transitionPolicy({ sameProvider: true, sameModel: true, resumable: false }), { session: "reuse" });
	assert.deepEqual(transitionPolicy({ sameProvider: true, sameModel: false, resumable: true }), {
		session: "switch_model",
	});
	assert.deepEqual(transitionPolicy({ sameProvider: false, sameModel: false, resumable: true }), {
		session: "resume",
		handoff: "delta_since_target_last_seen",
	});
	assert.deepEqual(transitionPolicy({ sameProvider: false, sameModel: false, resumable: false }), {
		session: "new",
		handoff: "full_thread_summary",
	});
	assert.deepEqual(transitionPolicy({ sameProvider: false, sameModel: false, resumable: true, fresh: true }), {
		session: "new",
	});
});

/** A pane on the fake ACP agent, as parent.ts and worker.ts open one. */
async function pane(dir: string, agent = "fake", hasOutstandingChildren?: () => boolean) {
	const options = { cwd: dir, access: "full" as const };
	const session = await Effect.runPromise(startAgent(agent, options));
	const record: SessionRecord = {
		agent,
		sessionId: session.sessionId,
		model: session.model ?? null,
		startedAt: at(),
		updatedAt: at(),
		unused: true,
	};
	const sessionFile = path.join(dir, "session.json");
	writeJsonAtomic(sessionFile, record);
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	const models = paneModels({
		conversation,
		sessionFile,
		record,
		options,
		...(hasOutstandingChildren ? { hasOutstandingChildren } : {}),
	});
	const turn = async (text: string) => {
		const idle = Effect.runPromise(conversation.nextIdle());
		conversation.send(text);
		return idle;
	};
	const switchTo = async (provider: string, fresh = false) => {
		const catalog = await Effect.runPromise(models.open(provider, { fresh }));
		return { catalog, result: await Effect.runPromise(catalog.select(catalog.models[0]!)) };
	};
	return {
		conversation,
		models,
		record,
		sessionFile,
		turn,
		switchTo,
		saved: () => readRecord(Records.session, sessionFile),
	};
}

const promptText = (record: { blocks: readonly { text?: string | undefined }[] }): string =>
	record.blocks.map(block => block.text ?? "").join("\n");

test("a pane switching providers: the history once, a delta on switch-back, and no handoff with --fresh", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "switch-"));
	const p = await pane(dir);
	try {
		assert.equal((await p.turn("ALPHA write the parser")).text, "done: ALPHA write the parser");
		const fakeSession = p.conversation.session.sessionId;

		const { catalog } = await p.switchTo("other");
		assert.equal(catalog.context, "new");
		assert.equal(catalog.handoff, "full_thread_summary");
		assert.equal(p.conversation.session.agent.split(":")[0], "other");
		assert.equal(p.saved()?.handoff?.state, "pending");
		assert.equal(p.saved()?.previous?.[0]?.sessionId, fakeSession);

		assert.equal((await p.turn("BETA add tests")).text, "done: BETA add tests [model: fake-fast] [handoff]");
		let prompts = readPromptLog(dir);
		const first = promptText(prompts.at(-1)!);
		assert.match(
			first,
			/^\[Pirex handoff · full_thread_summary\] This conversation moved to you \(other[^)]*\) from fake/,
		);
		assert.match(first, /\[Historical user; task|\[Historical user; message/);
		assert.match(first, /ALPHA write the parser/);
		assert.match(first, /done: ALPHA write the parser/);
		assert.match(first, /\n\nUser message:\nBETA add tests$/);
		assert.equal(p.saved()?.handoff?.state, "injected");
		assert.equal(p.saved()?.unused, false);
		const handoffs = readTranscript(path.join(dir, "transcript.jsonl")).filter(e => e.kind === "handoff");
		assert.equal(handoffs.length, 1);
		assert.equal(
			withHandoff(handoffs[0]?.text ?? "", "BETA add tests"),
			first,
			"the transcript keeps exactly what was sent",
		);
		assert.equal(handoffs[0]?.from, "fake");

		await p.turn("GAMMA no handoff now");
		prompts = readPromptLog(dir);
		assert.equal(promptText(prompts.at(-1)!), "GAMMA no handoff now", "the handoff goes once");

		// Back to the first provider: its session is resumed and gets only what it missed.
		const back = await p.switchTo("fake");
		assert.equal(back.catalog.context, "resumed");
		assert.equal(back.catalog.handoff, "delta_since_target_last_seen");
		assert.equal(p.conversation.session.sessionId, fakeSession);
		await p.turn("DELTA wrap up");
		const delta = promptText(readPromptLog(dir).at(-1)!);
		assert.match(
			delta,
			/^\[Pirex handoff · delta_since_target_last_seen\] You \(fake[^)]*\) worked on this conversation earlier/,
		);
		assert.match(delta, /BETA add tests/);
		assert.match(delta, /GAMMA no handoff now/);
		assert.doesNotMatch(delta, /ALPHA write the parser/, "what it saw is not sent again");
		assert.doesNotMatch(delta, /\n\[Pirex handoff · full_thread_summary\]/, "earlier handoffs are not handed off");

		// --fresh: a new session with no history.
		const fresh = await p.switchTo("other", true);
		assert.equal(fresh.catalog.context, "new");
		assert.equal(fresh.catalog.handoff, undefined);
		assert.equal(p.saved()?.handoff, undefined);
		await p.turn("EPSILON clean slate");
		assert.equal(promptText(readPromptLog(dir).at(-1)!), "EPSILON clean slate");
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a switch chosen while the pane works is queued and applies when the work ends", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "queued-"));
	const p = await pane(dir);
	try {
		const idle = Effect.runPromise(p.conversation.nextIdle());
		p.conversation.send("SLOW work [slow:1500]");
		const { result } = await p.switchTo("other");
		assert.equal(result, "queued");
		assert.equal(p.conversation.session.agent.split(":")[0], "fake", "no switch mid-turn");
		await idle;
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.equal(p.conversation.session.agent.split(":")[0], "other", "applied once the work ended");
		await p.turn("NEXT go on");
		const sent = promptText(readPromptLog(dir).at(-1)!);
		assert.match(sent, /SLOW work/);
		assert.match(sent, /User message:\nNEXT go on$/);
		const notices = readTranscript(path.join(dir, "transcript.jsonl"))
			.filter(e => e.kind === "notice")
			.map(e => e.text);
		assert.ok(notices.some(text => text?.startsWith("Switch to other") && text.includes("queued")));
		assert.ok(notices.some(text => text?.startsWith("Model changed to other")));
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a prompt sent as a queued model switch on the same provider applies waits for the switch, then uses the new model", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "queued-model-"));
	const p = await pane(dir);
	try {
		const idle = Effect.runPromise(p.conversation.nextIdle());
		p.conversation.send("SLOW work [slow:600]");
		const catalog = await Effect.runPromise(p.models.open("fake"));
		assert.equal(await Effect.runPromise(catalog.select(catalog.models.find(m => m.id === "fake-smart")!)), "queued");
		await idle;
		// At once, as a child's result is delivered when the work ends.
		const next = Effect.runPromise(p.conversation.nextIdle());
		p.conversation.send("NEXT go on");
		assert.equal(p.conversation.busy, true, "a prompt waiting for the switch keeps the pane busy");
		const outcome = await next;
		assert.equal(outcome.status, "completed", outcome.error);
		assert.match(outcome.text, /^done: NEXT go on \[model: fake-smart\]$/);
		assert.equal(p.conversation.session.agent, "fake:fake-smart");
		const entries = readTranscript(p.conversation.transcript);
		const changed = entries.findIndex(
			e => e.kind === "notice" && e.text?.startsWith("Model changed to fake:fake-smart"),
		);
		const sent = entries.findIndex(e => e.kind === "user" && e.text === "NEXT go on");
		assert.ok(changed >= 0 && changed < sent, "the switch is recorded before the prompt that waited for it");
		assert.equal(entries.filter(e => e.kind === "notice" && e.level === "error").length, 0);
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a queued switch that comes due during another selection applies once that one fails", async () => {
	registerAgent("third", { command: process.execPath, args: [FAKE_ACP], env: {} });
	const p = await pane(fs.mkdtempSync(path.join(tmp, "due-")));
	const gate = Promise.withResolvers<void>();
	try {
		const done = p.turn("work [slow:60000]");
		assert.equal((await p.switchTo("other")).result, "queued");
		const second = await Effect.runPromise(p.models.open("third"));
		const setModel = spyOn(AcpSession.prototype, "setModel").mockReturnValue(fromPromise(() => gate.promise));
		const selecting = Effect.runPromise(Effect.result(second.select(second.models[0]!)));
		setModel.mockRestore();
		await Effect.runPromise(p.conversation.interrupt());
		await done;
		assert.equal(p.conversation.session.agent.split(":")[0], "fake", "the other selection is still in progress");
		gate.reject(new Error("no such model"));
		assert.ok(Result.isFailure(await selecting));
		await Effect.runPromise(second.close);
		assert.equal(p.conversation.session.agent.split(":")[0], "other");
	} finally {
		unregisterAgent("third");
		await Effect.runPromise(p.conversation.close());
	}
});

test("a switch during usage recovery continues the original turn on the new provider", async () => {
	const p = await pane(fs.mkdtempSync(path.join(tmp, "queued-recovery-")));
	const original = p.conversation.session;
	try {
		const done = p.turn("work [fail:usage_limit:3600]");
		for (let i = 0; i < 200 && !p.conversation.usageWait; i++) await new Promise(resolve => setTimeout(resolve, 10));
		assert.ok(p.conversation.usageWait);
		assert.equal((await p.switchTo("other")).result, "applied");
		assert.notEqual(p.conversation.session, original);
		assert.equal((await done).status, "completed");
		assert.equal(p.conversation.session.agent.split(":")[0], "other");
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a rejected prompt leaves the handoff pending until a prompt is accepted", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "rejected-"));
	const p = await pane(dir);
	try {
		await p.turn("ORIGINAL context");
		await p.switchTo("other");
		assert.equal((await p.turn("[reject-prompt]")).status, "failed");
		assert.equal(p.saved()?.handoff?.state, "pending");
		assert.equal(readTranscript(p.conversation.transcript).filter(e => e.kind === "handoff").length, 0);

		assert.equal((await p.turn("CONTINUE with the context")).status, "completed");
		assert.equal(p.saved()?.handoff?.state, "injected");
		assert.match(
			promptText(readPromptLog(dir).at(-1)!),
			/ORIGINAL context[\s\S]*User message:\nCONTINUE with the context$/,
		);
		assert.equal(readTranscript(p.conversation.transcript).filter(e => e.kind === "handoff").length, 1);
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a child result starts the queued provider's next turn with the handoff", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "children-"));
	const p = await pane(dir, "fake", () => true);
	try {
		await p.turn("ORIGINAL context");
		assert.equal((await p.switchTo("other")).result, "queued");
		assert.equal(p.conversation.session.agent, "fake");

		const idle = Effect.runPromise(p.conversation.nextIdle());
		p.conversation.send("CHILD RESULT", "pirex");
		assert.equal((await idle).status, "completed");
		assert.match(p.conversation.session.agent, /^other/);
		assert.match(promptText(readPromptLog(dir).at(-1)!), /ORIGINAL context[\s\S]*User message:\nCHILD RESULT$/);
		assert.equal(p.saved()?.handoff?.state, "injected");
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("/new keeps the selected model and effort, archives history and bounds full and delta handoffs", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "new-"));
	registerAgent("thinking", { command: process.execPath, args: [FAKE_ACP], env: { FAKE_ACP_EFFORT: "1" } });
	const p = await pane(dir);
	try {
		await p.turn("ARCHIVED");
		const original = p.record.sessionId;
		const catalog = await Effect.runPromise(p.models.open("thinking"));
		await Effect.runPromise(
			catalog.select(
				catalog.models.find(m => m.id === "fake-smart")!,
				"high",
			),
		);
		assert.equal(p.saved()?.handoff?.state, "pending");
		const stale = p.record.previous!;
		const active = p.conversation.session;
		const before = readTranscript(p.conversation.transcript);
		let events = 0;
		p.conversation.on(event => {
			if (event.type === "session") events++;
		});
		await Effect.runPromise(p.models.newSession!());
		assert.equal(events, 1);
		assert.equal(p.conversation.lastOutcome, undefined);
		assert.deepEqual(readTranscript(p.conversation.transcript), before);
		assert.deepEqual(p.saved(), p.record);
		assert.equal(p.record.contextStart, before.length);
		assert.equal(p.record.previous, undefined);
		assert.equal(p.record.handoff, undefined);
		assert.equal(p.record.unused, true);
		assert.notEqual(p.record.sessionId, active.sessionId);
		assert.equal(p.record.agent, "thinking:fake-smart");
		assert.equal(p.record.effort, "high");
		const current = (await Effect.runPromise(p.conversation.session.listModels!())).find(m => m.current);
		assert.equal(current?.id, "fake-smart");
		assert.equal(current?.effort, "high");
		const fresh = p.record.sessionId;
		assert.equal(readPromptLog(dir).length, 1);
		await p.turn("BRAVO");
		assert.equal(promptText(readPromptLog(dir).at(-1)!), "BRAVO");

		// Even a stale previous entry cannot resurrect a session that saw earlier work.
		p.record.previous = stale;
		assert.equal((await p.switchTo("fake")).catalog.context, "new");
		assert.notEqual(p.record.sessionId, original);
		assert.equal(p.saved()?.contextStart, before.length);
		await p.turn("CHARLIE");
		const full = promptText(readPromptLog(dir).at(-1)!);
		assert.match(full, /BRAVO/);
		assert.doesNotMatch(full, /ARCHIVED/);
		assert.equal((await p.switchTo("thinking")).catalog.context, "resumed");
		assert.equal(p.record.sessionId, fresh);
		await p.turn("DELTA");
		const delta = promptText(readPromptLog(dir).at(-1)!);
		assert.match(delta, /CHARLIE/);
		assert.doesNotMatch(delta, /ARCHIVED|BRAVO/);
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("/new refuses work, outstanding children and concurrent switches, and checks again after startup", async () => {
	let children = true;
	const p = await pane(fs.mkdtempSync(path.join(tmp, "guards-")), "fake", () => children);
	try {
		const active = p.conversation.session;
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /children/);
		children = false;
		const turn = p.turn("working [slow:100]");
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /idle/);
		await turn;
		const catalog = await Effect.runPromise(p.models.open("fake"));
		const reset = Effect.runPromise(p.models.newSession!());
		children = true;
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /in progress/);
		await assert.rejects(Effect.runPromise(catalog.select(catalog.models[1]!)), /in progress/);
		await assert.rejects(reset, /children/);
		assert.equal(p.conversation.session, active);
		children = false;
		const switching = Effect.runPromise(catalog.select(catalog.models[1]!));
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /in progress/);
		await switching;
		await Effect.runPromise(p.models.newSession!());
		await assert.rejects(Effect.runPromise(catalog.select(catalog.models[0]!)), /refresh/);
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("/new leaves the original session usable when persistence fails", async () => {
	const p = await pane(fs.mkdtempSync(path.join(tmp, "failure-")));
	try {
		const active = p.conversation.session;
		const before = p.saved();
		fs.renameSync(p.sessionFile, p.sessionFile + ".saved");
		fs.mkdirSync(p.sessionFile);
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /EISDIR|ENOTDIR|EPERM|directory/i);
		assert.equal(p.conversation.session, active);
		assert.deepEqual(p.record, before);
		fs.rmdirSync(p.sessionFile);
		fs.renameSync(p.sessionFile + ".saved", p.sessionFile);
		assert.equal((await p.turn("still here")).text, "done: still here");
		await Effect.runPromise(p.models.newSession!());
		assert.notEqual(p.conversation.session, active);
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("/new preserves the existing session on startup failure and refuses a queued switch", async () => {
	registerAgent("temporary", { command: process.execPath, args: [FAKE_ACP], env: {} });
	let children = false;
	const p = await pane(fs.mkdtempSync(path.join(tmp, "startup-")), "temporary", () => children);
	try {
		const before = p.saved();
		unregisterAgent("temporary");
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /unknown agent/);
		assert.deepEqual(p.saved(), before);
		assert.equal((await p.turn("still working")).text, "done: still working");
		children = true;
		assert.equal((await p.switchTo("fake")).result, "queued");
		children = false;
		await assert.rejects(Effect.runPromise(p.models.newSession!()), /queued/);
		await p.turn("continue");
		assert.equal(p.record.agent, "fake:fake-fast");
	} finally {
		await Effect.runPromise(p.conversation.close());
	}
});

test("a reopened thread whose handed-off session cannot be reloaded hands the whole history to its new session", async () => {
	registerAgent("noload", { command: process.execPath, args: [FAKE_ACP], env: { FAKE_ACP_NO_LOAD: "1" } });
	const workspace = fs.mkdtempSync(path.join(tmp, "reopen-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "parent task",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: "none", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	const send = async (parent: Effect.Success<ReturnType<typeof openParent>>, text: string) => {
		const idle = Effect.runPromise(parent.conversation.nextIdle());
		parent.conversation.send(text);
		return idle;
	};
	let parent = await Effect.runPromise(openParent(runDir, { log: () => {} }));
	try {
		parent.start();
		await send(parent, "ALPHA before the switch");
		const catalog = await Effect.runPromise(parent.models.open("noload"));
		await Effect.runPromise(catalog.select(catalog.models[0]!));
		await send(parent, "BETA after the switch");
		assert.match(promptText(readPromptLog(workspace).at(-1)!), /ALPHA before the switch[\s\S]*User message:\nBETA/);
		assert.equal(readRecord(Records.session, runPaths(runDir).session)?.handoff?.state, "injected");
	} finally {
		await Effect.runPromise(parent.close());
	}

	// /resume reopens the thread: the agent cannot reload its session, so the new one gets the history again.
	parent = await Effect.runPromise(openParent(runDir, { log: () => {} }));
	try {
		parent.start();
		assert.equal(parent.resumed, false);
		await send(parent, "GAMMA after reopening");
		const sent = promptText(readPromptLog(workspace).at(-1)!);
		assert.match(sent, /\[Pirex handoff · full_thread_summary\] Your earlier noload[^ ]* session/);
		assert.match(sent, /ALPHA before the switch/);
		assert.match(sent, /BETA after the switch/);
		assert.match(sent, /\n\nUser message:\nGAMMA after reopening$/);
		await send(parent, "DELTA once only");
		assert.equal(promptText(readPromptLog(workspace).at(-1)!), "DELTA once only");
	} finally {
		await Effect.runPromise(parent.close());
		unregisterAgent("noload");
	}
});
