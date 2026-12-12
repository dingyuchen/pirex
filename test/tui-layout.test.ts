import assert from "node:assert/strict";
import { test } from "node:test";
import { agentLabel, attachmentKey, clock, foldedByDefault, gutter, originOf, speakerOf } from "../src/tui-layout.js";
import { deliveryText, parseDelivery } from "../src/parent.js";
import type { Attachment, ChildResult, TranscriptEntry } from "../src/domain.js";
import { COLORS } from "../src/tui-style.js";

const at = "2026-11-02T04:05:00Z";
const child = { childId: "c-1", agent: "codex", model: null, finishedAt: at, launch: 1, status: "done", answer: "yes\nline two", interrupted: false, reason: null } satisfies ChildResult;
const image: Attachment = { name: "a.png", path: "/a.png", sha256: "abc", kind: "image", mime: "image/png", bytes: 123, source: "clipboard" };

test("terminal palette, geometry, local timestamps and speaker identities", () => {
	assert.equal(COLORS.text.intent, "default");
	assert.equal(COLORS.magenta.intent, "indexed");
	assert.deepEqual([50, 59, 60, 80, 99, 100].map(gutter), [2, 2, 6, 6, 6, 12]);
	assert.equal(clock(at), new Date(at).toTimeString().slice(0, 5));
	assert.equal(agentLabel("claude:opus"), "claude");
	assert.equal(agentLabel("codex"), "codex");
	const expected = { task: "you", user: "you", steer: "you", pirex: "pirex", tool: "agent", "tool-done": "agent",
		media: "agent", message: "agent", reasoning: "agent", busy: "hidden", idle: "hidden", notice: "system" } satisfies Record<TranscriptEntry["kind"], string>;
	for (const kind of Object.keys(expected) as TranscriptEntry["kind"][]) {
		for (const child of [true, false]) assert.equal(speakerOf({ kind, at }, { child }), child && kind === "task" ? "parent" : expected[kind]);
	}
	assert.equal(speakerOf({ at, kind: "idle", status: "failed" }, {child: true}), "system");
	assert.equal(speakerOf({ at, kind: "pirex", from: "c-1" }, {child: false}), "child");
	assert.equal(attachmentKey(image), "abc\0a.png");
	assert.equal(originOf(image, { kind: "user", at }), "pasted");
	assert.equal(foldedByDefault({ kind: "media", at }), false);
	assert.equal(foldedByDefault({ kind: "media", id: "id", at }), true);
});

test("legacy child deliveries recover status, interruption, images and full answer", () => {
	for (const result of [child, { ...child, status: "failed", reason: "bad input", answer: "" } as const,
		{ ...child, interrupted: true, attachments: [image] }, { childId: "c-1", status: "worker_missing", reason: "lost" } as const]) {
		const text = deliveryText("test\n this", "codex", "c-1", result);
		const parsed = parseDelivery(text);
		assert.equal(parsed?.summary, "test this");
		assert.equal(parsed?.status, result.status === "done" ? "finished" : result.status === "failed" ? "ended failed (bad input)" : "worker missing: lost");
		assert.equal(parsed?.answer, "answer" in result ? result.answer : "");
		assert.equal(Boolean(parsed?.warning), "interrupted" in result && result.interrupted);
		assert.equal(speakerOf({ kind: "pirex", at, text }, {child: false}), "child");
		assert.equal(originOf(image, { kind: "pirex", at, text }), "from c-1");
	}
	assert.equal(parseDelivery("[Pirex] Continue"), undefined);
});
