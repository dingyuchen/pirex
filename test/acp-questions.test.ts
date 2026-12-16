import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { AcpSession } from "../src/agents/acp.ts";
import {
	acpToolQuestions,
	buildElicitationResponse,
	isAskQuestionTool,
	isQuestionTextDump,
	parseElicitationForm,
} from "../src/agents/acp/questions.ts";
import type { AgentEvent } from "../src/agents/types.ts";
import { Conversation } from "../src/conversation.ts";
import { readTranscript } from "../src/transcript.ts";
import { ChatUI, chatTitle } from "../src/tui/index.tsx";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
const fakeAcp = { command: process.execPath, args: [FAKE_ACP], env: {} };

let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acp-questions-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function waitUntil(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve, reject) => {
		const check = () => {
			if (predicate()) return resolve();
			if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
			setTimeout(check, 20);
		};
		check();
	});
}

test("parseElicitationForm pairs _other write-in fields and maps all schema types", () => {
	const parsed = parseElicitationForm({
		message: "The agent has 2 questions.",
		requestedSchema: {
			type: "object",
			properties: {
				q1: {
					type: "string",
					title: "Pick a fruit?",
					oneOf: [
						{ const: "1", title: "Apple" },
						{ const: "2", title: "Banana" },
					],
				},
				q1_other: {
					type: "string",
					title: "Other",
					description: "Optional free-form answer to: Pick a fruit?",
				},
				q2: {
					type: "array",
					title: "Pick colors?",
					items: {
						anyOf: [
							{ const: "1", title: "Red" },
							{ const: "2", title: "Blue" },
							{ const: "3", title: "Green" },
						],
					},
				},
				q2_other: {
					type: "string",
					title: "Other",
					description: "Optional free-form answer to: Pick colors?",
				},
			},
		},
	});
	assert.ok(parsed);
	assert.deepEqual(parsed.questions, [
		{ title: "Pick a fruit?", options: ["Apple", "Banana"] },
		{ title: "Pick colors?", options: ["Red", "Blue", "Green"] },
	]);
	assert.equal(parsed.fields.length, 2);
	assert.equal(parsed.fields[0]?.otherKey, "q1_other");
	assert.equal(parsed.fields[1]?.otherKey, "q2_other");

	const generic = parseElicitationForm({
		message: "Configure",
		requestedSchema: {
			type: "object",
			properties: {
				confirm: { type: "boolean", title: "Proceed?" },
				retries: { type: "integer", title: "Retry count" },
				tag: { type: "string", title: "Tag" },
				mode: { type: "string", title: "Mode", enum: ["fast", "safe"] },
			},
		},
	});
	assert.ok(generic);
	assert.deepEqual(generic.questions, [
		{ title: "Proceed?", options: ["Yes", "No"] },
		{ title: "Retry count", options: null },
		{ title: "Tag", options: null },
		{ title: "Mode", options: ["fast", "safe"] },
	]);

	assert.equal(parseElicitationForm({ requestedSchema: { type: "object", properties: {} } }), undefined);
});

test("buildElicitationResponse handles QuestionList answers, commas/em-dashes, multi-select, and write-in Other", () => {
	const agyForm = parseElicitationForm({
		requestedSchema: {
			type: "object",
			properties: {
				q1: {
					type: "string",
					title: "Which scope should be migrated?",
					oneOf: [
						{ const: "1", title: "(Recommended) Full repo (src/, scripts/, test/) — keep node:assert/strict in tests" },
						{ const: "2", title: "scripts/build.ts only" },
					],
				},
				q1_other: { type: "string", title: "Other" },
				q2: {
					type: "array",
					title: "Pick colors?",
					items: {
						anyOf: [
							{ const: "1", title: "Red" },
							{ const: "2", title: "Blue" },
							{ const: "3", title: "Green" },
						],
					},
				},
				q2_other: { type: "string", title: "Other" },
			},
		},
	})!;

	// Exact QuestionList selection with commas and ` — ` inside the option label + multi-select.
	assert.deepEqual(
		buildElicitationResponse(
			agyForm,
			"Which scope should be migrated? — (Recommended) Full repo (src/, scripts/, test/) — keep node:assert/strict in tests\nPick colors? — Red, Blue",
		),
		{ action: "accept", content: { q1: "1", q2: ["1", "2"] } },
	);

	// Custom "Other" write-in for single-select + mixed options and write-in for multi-select.
	assert.deepEqual(
		buildElicitationResponse(agyForm, "Which scope should be migrated? — src/ only\nPick colors? — Red, 3, Purple"),
		{ action: "accept", content: { q1_other: "src/ only", q2: ["1", "3"], q2_other: "Purple" } },
	);

	// Manual numbered lines (e.g. after pressing Esc in QuestionList).
	assert.deepEqual(buildElicitationResponse(agyForm, "1. 2\n2. Blue, Green"), {
		action: "accept",
		content: { q1: "2", q2: ["2", "3"] },
	});

	// Generic boolean, integer, text, enum fields.
	const generic = parseElicitationForm({
		requestedSchema: {
			type: "object",
			properties: {
				confirm: { type: "boolean", title: "Proceed?" },
				retries: { type: "integer", title: "Retry count" },
				tag: { type: "string", title: "Tag" },
			},
		},
	})!;
	assert.deepEqual(buildElicitationResponse(generic, "Proceed? — Yes\nRetry count — 3\nTag — v1.0"), {
		action: "accept",
		content: { confirm: true, retries: 3, tag: "v1.0" },
	});
});

test("isAskQuestionTool, acpToolQuestions, and isQuestionTextDump recognize ACP ask_question payloads", () => {
	const update = {
		name: "ask_question",
		title: "Run ask_question",
		rawInput: {
			questions: [
				{
					question: "Which scope?",
					options: ["Full repo", "src/ only"],
					is_multi_select: false,
				},
				{
					question: "Any notes?",
				},
			],
		},
	};
	assert.equal(isAskQuestionTool(update), true);
	assert.equal(isAskQuestionTool({ title: "Run ask_question" }), true);
	assert.equal(isAskQuestionTool({ name: "read_file", title: "File src/app.ts" }), false);

	const questions = acpToolQuestions(update);
	assert.deepEqual(questions, [
		{ title: "Which scope?", options: ["Full repo", "src/ only"] },
		{ title: "Any notes?", options: null },
	]);

	assert.equal(
		isQuestionTextDump("\nWhich scope?\n- [1] Full repo\n- [2] src/ only\n\nAny notes?\n", questions!),
		true,
	);
	assert.equal(isQuestionTextDump("Before deciding, note that tests pass.\nWhich scope?", questions!), false);
});

test("AcpSession handles ask_question via ACP elicitation/create without hanging tool rows", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-elicit-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: AgentEvent[] = [];
	session.on(e => events.push(e));
	try {
		session.send("[ask-question]");
		await waitUntil(
			() => events.some(e => e.type === "message" && Boolean(e.questions?.length)),
			"elicitation questions",
		);
		const questionEvent = events.find(e => e.type === "message" && e.questions?.length);
		assert.ok(questionEvent && questionEvent.type === "message");
		assert.deepEqual(questionEvent.questions, [
			{ title: "Pick a fruit?", options: ["Apple", "Banana"] },
			{ title: "Pick colors?", options: ["Red", "Blue", "Green"] },
		]);
		assert.equal(questionEvent.text, "Pick a fruit?\nPick colors?");
		assert.equal(
			events.some(e => e.type === "tool" || e.type === "tool-done"),
			false,
			"ask_question should not emit a hanging tool row",
		);

		session.send("Pick a fruit? — Banana\nPick colors? — Red, Blue");
		await waitUntil(() => events.some(e => e.type === "idle"), "turn completed");
		const idle = events.find(e => e.type === "idle");
		assert.ok(idle && idle.type === "idle");
		assert.equal(idle.outcome.status, "completed");
		assert.equal(idle.outcome.text, "A1: Banana\nA2: Red, Blue");
		assert.equal(
			events.some(e => e.type === "tool" || e.type === "tool-done"),
			false,
			"ask_question completion should also stay suppressed",
		);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("AcpSession routes custom Other answers, mixed multi-select, and em-dash options over elicitation/create", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-elicit-other-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: AgentEvent[] = [];
	session.on(e => events.push(e));
	try {
		session.send("[ask-question]");
		await waitUntil(() => events.some(e => e.type === "message" && Boolean(e.questions?.length)), "first elicitation");
		session.send("Pick a fruit? — Mango\nPick colors? — Red, Green, Purple");
		await waitUntil(() => events.some(e => e.type === "idle"), "first turn done");
		const firstIdle = events.find(e => e.type === "idle");
		assert.ok(firstIdle && firstIdle.type === "idle");
		assert.equal(firstIdle.outcome.text, "A1: Mango\nA2: Red, Green, Purple");

		// Second turn: single question whose option contains commas and ` — `.
		events.length = 0;
		session.send("[ask-question-single]");
		await waitUntil(() => events.some(e => e.type === "message" && Boolean(e.questions?.length)), "single elicitation");
		session.send(
			"Which scope should be migrated? — (Recommended) Full repo (src/, scripts/, test/) — keep node:assert/strict in tests",
		);
		await waitUntil(() => events.some(e => e.type === "idle"), "second turn done");
		const secondIdle = events.find(e => e.type === "idle");
		assert.ok(secondIdle && secondIdle.type === "idle");
		assert.equal(
			secondIdle.outcome.text,
			"A1: (Recommended) Full repo (src/, scripts/, test/) — keep node:assert/strict in tests",
		);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("AcpSession interrupt cancels a pending elicitation cleanly", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-elicit-cancel-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: AgentEvent[] = [];
	session.on(e => events.push(e));
	try {
		session.send("[ask-question]");
		await waitUntil(
			() => events.some(e => e.type === "message" && Boolean(e.questions?.length)),
			"elicitation arrived",
		);
		await Effect.runPromise(session.interrupt());
		await waitUntil(() => events.some(e => e.type === "idle"), "interrupted turn settled");
		const idle = events.find(e => e.type === "idle");
		assert.ok(idle && idle.type === "idle");
		assert.equal(idle.outcome.status, "interrupted");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("AcpSession converts fallback ask_question tool calls without elicitation into AsyncQuestion[] and suppresses dumps", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-fallback-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const events: AgentEvent[] = [];
	session.on(e => events.push(e));
	try {
		session.send("[ask-question-fallback]");
		await waitUntil(() => events.some(e => e.type === "idle"), "fallback turn completed");
		assert.equal(
			events.some(e => e.type === "tool" || e.type === "tool-done"),
			false,
			"fallback ask_question should not emit tool events",
		);
		const messages = events.filter(e => e.type === "message");
		assert.equal(messages.length, 2);
		assert.equal(messages[0]?.text, "Before I proceed, a quick question.");
		assert.equal(messages[1]?.text, "Pick a fruit?\nPick colors?");
		assert.deepEqual(messages[1]?.questions, [
			{ title: "Pick a fruit?", options: ["Apple", "Banana"] },
			{ title: "Pick colors?", options: ["Red", "Blue", "Green"] },
		]);

		// Answering on the next turn completes the suppressed tool call without an orphan tool-done.
		events.length = 0;
		session.send("Pick a fruit? — Banana\nPick colors? — Red");
		await waitUntil(() => events.some(e => e.type === "idle"), "followup turn completed");
		assert.equal(
			events.some(e => e.type === "tool" || e.type === "tool-done"),
			false,
			"completion of fallback ask_question should stay suppressed",
		);
		const idle = events.find(e => e.type === "idle");
		assert.ok(idle && idle.type === "idle");
		assert.equal(idle.outcome.text, "fallback answered: Pick a fruit? — Banana\nPick colors? — Red");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP ask_question renders interactively in ChatUI QuestionList and delivers structured answers", async () => {
	const cwd = fs.mkdtempSync(path.join(tmp, "acp-tui-"));
	const session = await Effect.runPromise(AcpSession.start("fake", fakeAcp, { cwd, access: "full" }));
	const transcriptPath = path.join(cwd, "transcript.jsonl");
	const conversation = new Conversation(session, transcriptPath);
	const t = await createTestRenderer({ width: 90, height: 22 });
	const ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: { left: chatTitle(session.agent, session.model, cwd) },
				conversation,
				cwd,
			},
			t.renderer,
		),
	);
	const renderText = async () => {
		await t.renderOnce();
		return t.captureCharFrame();
	};
	const frame = async (ok: (screen: string) => boolean, label: string) => {
		const deadline = Date.now() + 8000;
		let screen = "";
		while (Date.now() < deadline) {
			screen = await renderText();
			if (ok(screen)) return screen;
			await new Promise(resolve => setTimeout(resolve, 25));
		}
		assert.fail(`timed out waiting for ${label}\n${screen}`);
	};
	try {
		await t.mockInput.typeText("[ask-question]");
		t.mockInput.pressEnter();

		const q1Screen = await frame(
			s => s.includes("1/2  Pick a fruit?") && s.includes("› Apple") && s.includes("Banana"),
			"first question in QuestionList",
		);
		assert.equal(q1Screen.includes("Run ask_question"), false, "no hanging Run ask_question tool row");
		assert.equal(q1Screen.includes("- [1] Apple"), false, "no duplicate plain-text option dump");

		t.mockInput.pressKey("ARROW_DOWN");
		await frame(s => s.includes("› Banana"), "selected Banana");
		t.mockInput.pressEnter();

		await frame(s => s.includes("2/2  Pick colors?") && s.includes("› Red"), "second question in QuestionList");
		await t.mockInput.typeText("Red, Blue");
		t.mockInput.pressEnter();

		await frame(
			s => s.includes("A1: Banana") && s.includes("A2: Red, Blue") && !s.includes("Esc dismiss"),
			"structured answers delivered and QuestionList cleared",
		);

		const saved = readTranscript(transcriptPath);
		assert.equal(
			saved.some(e => e.kind === "tool" || e.kind === "tool-done"),
			false,
			"transcript contains no ask_question tool rows",
		);
		assert.ok(saved.some(e => e.kind === "message" && e.questions?.length === 2));
	} finally {
		ui.close();
		await t.dispose();
		await Effect.runPromise(session.close());
	}
});
