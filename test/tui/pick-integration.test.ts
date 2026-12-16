import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, jest, spyOn, test } from "bun:test";
import { createMockKeys, createTestRenderer } from "@opentui/core/testing";
import { SessionBase } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import { ChatUI, chatTitle } from "../../src/tui/index.tsx";
import { Picker } from "../../src/tui/pick.tsx";

class Session extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "test";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	send(text: string): void {
		this.sent.push(text);
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

let cleanup: () => Promise<void>;
afterEach(async () => cleanup());

async function open() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-pick-"));
	const t = await createTestRenderer({ width: 100, height: 32, exitOnCtrlC: false });
	const session = new Session();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	const ui = await Effect.runPromise(
		ChatUI.open({ header: { left: chatTitle("fake", undefined, dir) }, conversation, cwd: dir }, t.renderer),
	);
	cleanup = async () => {
		ui.close();
		await t.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	const screen = async () => {
		await t.renderOnce();
		return t.captureCharFrame();
	};
	const keys = createMockKeys(t.renderer, { kittyKeyboard: true });
	const shortcut = () => {
		keys.pressKey("x", { ctrl: true });
		keys.pressKey("p");
	};
	return { t, session, conversation, ui, keys, screen, shortcut };
}

test("/pick previews matches as they arrive and Enter keeps the navigated selection", async () => {
	const { conversation, ui, keys, session, screen } = await open();
	conversation.record({ kind: "tool", id: "a", name: "Read", text: "needle.ts" });
	await keys.typeText("/pick");
	keys.pressEnter();
	await keys.typeText("needle");
	assert.match(await screen(), /Read selected/);
	assert.ok(ui.hasPendingInteraction);
	conversation.record({ kind: "tool", id: "b", name: "Edit", text: "needle.ts" });
	const live = await screen();
	assert.match(live, /Tools \(2\)/);
	assert.match(live, /Read selected/);
	keys.pressArrow("up");
	assert.match(await screen(), /Edit selected/);
	keys.pressEnter();
	const confirmed = await screen();
	assert.doesNotMatch(confirmed, /Search:/);
	assert.match(confirmed, /Edit selected/);
	assert.equal(ui.draftText, "");
	assert.deepEqual(session.sent, []);
});

test("Ctrl-X p routes pasted search text and Escape restores selection, draft, focus and cursor", async () => {
	const { t, conversation, ui, keys, screen, shortcut } = await open();
	conversation.record({ kind: "tool", id: "a", name: "Read", text: "needle.ts" });
	await keys.typeText("draft");
	keys.pressArrow("left");
	const composer = t.renderer.currentFocusedRenderable;
	t.mockInput.pressKey("n", { meta: true });
	assert.match(await screen(), /work selected/);
	shortcut();
	assert.notEqual(t.renderer.currentFocusedRenderable, composer);
	await keys.typeText("dle");
	keys.pressKey("a", { ctrl: true });
	t.renderer.keyInput.processPaste(new TextEncoder().encode("nee"));
	const searching = await screen();
	assert.match(searching, /Search: needle/);
	assert.match(searching, /Read selected/);
	keys.pressEscape();
	const cancelled = await screen();
	assert.doesNotMatch(cancelled, /Search:/);
	assert.match(cancelled, /work selected/);
	assert.equal(t.renderer.currentFocusedRenderable, composer);
	keys.pressKey("x");
	assert.equal(ui.draftText, "drafxt");
});

test("/pick rejects arguments and leaves the composer available", async () => {
	const { keys, ui, screen } = await open();
	await keys.typeText("/pick query");
	keys.pressEnter();
	assert.match(await screen(), /usage: \/pick/);
	assert.equal(ui.hasPendingInteraction, false);
	keys.pressKey("x");
	assert.equal(ui.draftText, "x");
});

test("an unexpected renderer shutdown cancels an active transcript preview", async () => {
	const { t, conversation, keys, screen, shortcut } = await open();
	conversation.record({ kind: "tool", id: "a", name: "Read", text: "needle.ts" });
	shortcut();
	await keys.typeText("needle");
	assert.match(await screen(), /Read selected/);
	const cancel = spyOn(Picker.prototype, "cancel");
	try {
		t.renderer.destroy();
		await t.renderer.closed;
		assert.equal(cancel.mock.calls.length, 1);
	} finally {
		cancel.mockRestore();
	}
});

test("choosing Pick from visible shortcuts consumes the prefix, even with an empty transcript", async () => {
	const { ui, keys, screen } = await open();
	jest.useFakeTimers();
	try {
		keys.pressKey("x", { ctrl: true });
		jest.advanceTimersByTime(350);
	} finally {
		jest.useRealTimers();
	}
	assert.match(await screen(), /Pick transcript item/);
	keys.pressKey("p");
	assert.match(await screen(), /No matches/);
	assert.ok(ui.hasPendingInteraction);
	keys.pressEscape();
	assert.equal(ui.hasPendingInteraction, false);
	keys.pressKey("m");
	assert.equal(ui.draftText, "m");
});
