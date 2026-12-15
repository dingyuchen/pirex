// Focused regression tests for the multiline, soft-wrapping interactive composer:
// auto-grow, Shift+Enter newlines, plain Enter submit without soft-wrap breaks, overflow scrolling,
// resizing, shrinking on clear/send/edit, history recall vs intra-composer navigation, paste,
// suggestions, attachments, async questions, approvals, and shortcuts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { render } from "@opentui/solid";
import { createMockKeys, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import type { Attachment } from "../../src/domain.ts";
import { ChatUI, chatTitle } from "../../src/tui/index.tsx";
import { type ComposerInput, composerMaxLines } from "../../src/tui/composer.tsx";
import { redOverBlue } from "../fixtures/png.ts";

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: { text: string; attachments: readonly Attachment[] }[] = [];

	send(text: string, attachments: readonly Attachment[] = []): void {
		this.sent.push({ text, attachments });
		this.begin();
	}
	ask(title: string): Promise<boolean> {
		return new Promise(resolve =>
			this.emit({
				type: "approval",
				request: { title, respond: allow => resolve(allow) },
			}),
		);
	}
	end(): void {
		this.finish("completed");
	}
	async interrupt(): Promise<void> {}
	async close(): Promise<void> {}
}

let tmp = "";
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;

beforeAll(() => {
	process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-composer-"));
});

afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Extract the lines drawn inside the bottom rounded composer box (`╭...╮` .. `╰...╯`). */
function composerRows(screen: string): string[] {
	const lines = screen.split("\n");
	const bottom = lines.findLastIndex(line => line.startsWith("╰") && line.endsWith("╯"));
	if (bottom < 0) return [];
	const top = lines.slice(0, bottom).findLastIndex(line => line.startsWith("╭") && line.endsWith("╮"));
	if (top < 0) return [];
	return lines.slice(top + 1, bottom).map(line => line.slice(2, -2).trimEnd());
}

async function open({ width = 44, height = 24 }: { width?: number; height?: number } = {}) {
	const dir = fs.mkdtempSync(path.join(tmp, "case-"));
	setup = await createTestRenderer({ width, height, exitOnCtrlC: false });
	const session = new FakeSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	ui = await ChatUI.open(
		{
			header: { left: chatTitle(session.agent, session.model, dir) },
			conversation,
			cwd: dir,
		},
		setup.renderer,
	);
	const t = setup;
	const text = () => t.captureCharFrame();
	const frame = async (until: () => boolean, what: string): Promise<string> => {
		for (let i = 0; i < 60; i++) {
			await t.renderOnce();
			const screen = text();
			if (until()) return screen;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${text()}`);
	};
	const kitty = createMockKeys(t.renderer, { kittyKeyboard: true });
	const shiftEnter = () => kitty.pressEnter({ shift: true });
	return { dir, t, session, conversation, ui, text, frame, kitty, shiftEnter };
}

test("soft-wraps long lines, grows to show the entire prompt, sends without wrap breaks, and shrinks back", async () => {
	const { t, session, frame, text } = await open({ width: 34, height: 20 });
	const prompt = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
	await frame(() => composerRows(text()).length === 1, "initial 1-line composer");

	await t.mockInput.typeText(prompt);
	const wrapped = await frame(
		() => composerRows(text()).length >= 3 && composerRows(text()).join(" ").includes("lambda mu"),
		"wrapped multi-row composer",
	);
	const rows = composerRows(wrapped);
	assert.ok(rows.length >= 3, `expected at least 3 rows, got ${rows.length}: ${JSON.stringify(rows)}`);
	assert.equal(rows.join(" ").replace(/\s+/g, " "), prompt, "entire wrapped prompt is visible");

	t.mockInput.pressEnter();
	await frame(
		() => session.sent.length === 1 && composerRows(text()).length === 1 && text().includes("type a message"),
		"sent and shrunk back to 1 row",
	);
	assert.equal(session.sent[0]?.text, prompt, "plain Enter sends exact single line with no soft-wrap newlines");

	session.end();
	// Long unbroken tokens (no spaces) also wrap cleanly and submit without injected newlines.
	const token = "https://example.com/" + "a".repeat(52);
	await t.mockInput.typeText(token);
	await frame(() => composerRows(text()).length >= 3, "long unbroken token wrapped");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 2 && composerRows(text()).length === 1, "token sent and shrunk");
	assert.equal(session.sent[1]?.text, token);
});

test("Shift+Enter inserts newlines, preserves indentation and blank lines, and plain Enter sends full multiline prompt", async () => {
	const { t, session, frame, text, shiftEnter } = await open({ width: 44, height: 24 });

	await t.mockInput.typeText("first line");
	shiftEnter();
	await t.mockInput.typeText("  indented line");
	// Also verify modifyOtherKeys Shift+Enter, raw LF (linefeed), Alt+Enter, and Ctrl+J.
	t.renderer.stdin.emit("data", Buffer.from("\x1b[27;2;13~"));
	t.renderer.stdin.emit("data", Buffer.from("\n"));
	await t.mockInput.typeText("after blank");
	t.mockInput.pressEnter({ meta: true });
	await t.mockInput.typeText("via alt");
	t.mockInput.pressKey("j", { ctrl: true });
	await t.mockInput.typeText("via ctrl-j");

	const screen = await frame(() => composerRows(text()).length === 6, "6-line composer");
	assert.deepEqual(composerRows(screen), ["first line", "  indented line", "", "after blank", "via alt", "via ctrl-j"]);
	assert.equal(session.sent.length, 0, "newline shortcuts never submit");

	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1 && composerRows(text()).length === 1, "submitted and shrunk");
	assert.equal(session.sent[0]?.text, "first line\n  indented line\n\nafter blank\nvia alt\nvia ctrl-j");
});

test("composer shrinks on Backspace edits and Ctrl-C clear", async () => {
	const { t, ui, frame, text, shiftEnter } = await open({ width: 44, height: 20 });

	await t.mockInput.typeText("one");
	shiftEnter();
	await t.mockInput.typeText("two");
	shiftEnter();
	await t.mockInput.typeText("three");
	await frame(() => composerRows(text()).length === 3, "3 rows");

	// Delete "three" and the preceding newline -> shrinks to 2 rows.
	for (let i = 0; i < 6; i++) t.mockInput.pressBackspace();
	await frame(() => composerRows(text()).length === 2, "shrunk to 2 rows after Backspace");
	assert.deepEqual(composerRows(text()), ["one", "two"]);

	// Ctrl-C clears the multiline draft and shrinks to 1 row.
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => composerRows(text()).length === 1 && text().includes("type a message"), "cleared to 1 row");
	assert.equal(ui.hasPendingInteraction, false);
});

test("keeps cursor and full draft accessible when taller than the available screen", async () => {
	const { t, session, frame, text } = await open({ width: 40, height: 14 });
	const lines = Array.from({ length: 20 }, (_, i) => `row-${String(i + 1).padStart(2, "0")}`);
	const draft = lines.join("\n");

	t.renderer.keyInput.processPaste(new TextEncoder().encode(draft));
	const cap = composerMaxLines(14);
	const bottomScreen = await frame(
		() => composerRows(text()).length === cap && composerRows(text()).at(-1) === "row-20",
		"clamped tall composer showing bottom cursor line",
	);
	const screenLines = bottomScreen.replace(/\n$/, "").split("\n");
	assert.equal(screenLines.length, 14, "layout fits strictly inside terminal height");
	assert.ok(screenLines[0]?.includes("pirex  fake"), "header remains visible at top");
	assert.ok(bottomScreen.includes("◇ idle"), "status bar remains visible");
	assert.ok(screenLines.at(-1)?.startsWith("╰"), "bottom border stays on screen");

	for (let i = 0; i < 19; i++) t.mockInput.pressArrow("up");
	await frame(() => composerRows(text())[0] === "row-01", "scrolled to top row");
	t.mockInput.pressKey("a", { ctrl: true });
	await t.mockInput.typeText("TOP:");
	await frame(() => composerRows(text())[0] === "TOP:row-01", "edited top row");

	// End jumps back to the bottom row so the end of the draft is visible again.
	t.mockInput.pressKey("END");
	await frame(() => composerRows(text()).at(-1) === "row-20", "jumped back to bottom row");

	// Plain Enter sends the complete 20-line draft (including top edit) and shrinks back to 1 row.
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1 && composerRows(text()).length === 1, "sent tall draft and shrunk");
	assert.equal(session.sent[0]?.text, ["TOP:row-01", ...lines.slice(1)].join("\n"));
});

test("handles narrowing, widening, shortening, and lengthening terminal resizes", async () => {
	const { t, frame, text } = await open({ width: 80, height: 24 });
	const line = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
	await t.mockInput.typeText(line);
	await frame(() => composerRows(text()).length === 1, "fits on 1 line at width 80");

	// Narrowing wraps the line and grows the composer.
	t.resize(28, 24);
	await frame(() => composerRows(text()).length >= 3, "grew when narrowed to 28 cols");
	assert.equal(composerRows(text()).join(" ").replace(/\s+/g, " "), line);

	// Widening unwraps and shrinks back to 1 line.
	t.resize(80, 24);
	await frame(() => composerRows(text()).length === 1, "shrunk back when widened to 80 cols");

	// Tall multiline draft clamps when terminal shortens and expands when it grows taller.
	t.mockInput.pressKey("c", { ctrl: true });
	const many = Array.from({ length: 12 }, (_, i) => `item ${i + 1}`).join("\n");
	t.renderer.keyInput.processPaste(new TextEncoder().encode(many));
	await frame(() => composerRows(text()).length === 12, "all 12 lines visible at height 24");

	t.resize(50, 10);
	const shortCap = composerMaxLines(10);
	const shortScreen = await frame(
		() => composerRows(text()).length === shortCap && composerRows(text()).at(-1) === "item 12",
		"clamped at height 10 with cursor visible",
	);
	assert.equal(shortScreen.replace(/\n$/, "").split("\n").length, 10);
	assert.ok(shortScreen.split("\n")[0]?.includes("pirex  fake"));

	t.resize(50, 24);
	await frame(
		() => composerRows(text()).length === 12 && composerRows(text())[0] === "item 1",
		"re-expanded to show all 12 lines at height 24",
	);
});

test("Up/Down move inside multiline and wrapped drafts before recalling history, and recall resizes the composer", async () => {
	const { t, session, frame, text, shiftEnter } = await open({ width: 32, height: 22 });

	await t.mockInput.typeText("first prompt");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1, "first sent");
	session.end();

	await t.mockInput.typeText("multi 1");
	shiftEnter();
	await t.mockInput.typeText("multi 2");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 2, "multiline sent");
	session.end();

	t.mockInput.pressKey("p", { ctrl: true });
	await frame(() => composerRows(text()).includes("multi 2"), "Ctrl-P recalls history");
	t.mockInput.pressKey("p", { ctrl: true });
	await t.mockInput.typeText("!");
	await frame(() => composerRows(text()).includes("multi 1!"), "Ctrl-P moves up inside the draft");
	t.mockInput.pressBackspace();
	t.mockInput.pressKey("n", { ctrl: true });
	await t.mockInput.typeText("!");
	await frame(() => composerRows(text()).includes("multi 2!"), "Ctrl-N moves down inside the draft");
	t.mockInput.pressKey("c", { ctrl: true });

	// Draft with soft-wrap: ArrowUp moves to wrapped row 1 first, then recalls history on the next ArrowUp.
	const wrappedDraft = "one two three four five six seven eight";
	await t.mockInput.typeText(wrappedDraft);
	await frame(() => composerRows(text()).length === 2, "wrapped 2-row draft");

	t.mockInput.pressArrow("up");
	await t.renderOnce();
	assert.equal(
		composerRows(text()).join(" ").replace(/\s+/g, " "),
		wrappedDraft,
		"first Up stays inside the wrapped draft",
	);

	t.mockInput.pressArrow("up");
	await frame(
		() => composerRows(text()).length === 2 && composerRows(text())[0] === "multi 1",
		"second Up recalls multiline history",
	);

	// Cursor is at end of "multi 2": first Up moves to "multi 1", second Up recalls "first prompt".
	t.mockInput.pressArrow("up");
	await t.renderOnce();
	assert.deepEqual(composerRows(text()), ["multi 1", "multi 2"], "Up moves to first line of recalled multiline");

	t.mockInput.pressArrow("up");
	await frame(
		() => composerRows(text()).length === 1 && composerRows(text())[0] === "first prompt",
		"Up from top line recalls older single-line entry and shrinks",
	);

	// Down steps forward through history and restores the wrapped draft.
	t.mockInput.pressArrow("down");
	await frame(() => composerRows(text())[0] === "multi 1", "Down returns to multiline entry");
	t.mockInput.pressArrow("down");
	await frame(
		() => composerRows(text()).join(" ").replace(/\s+/g, " ") === wrappedDraft,
		"Down from bottom line restores saved draft",
	);
});

test("preserves paste (multiline text + file paths), attachments, suggestions, questions, approvals, and shortcuts", async () => {
	const { dir, t, session, conversation, ui, frame, text, shiftEnter } = await open({ width: 64, height: 24 });

	// 1. Multiline CRLF paste normalizes to LF and sends intact; pasted file path still attaches to tray.
	const img = path.join(dir, "pic.png");
	fs.writeFileSync(img, redOverBlue(16, 8));
	t.renderer.keyInput.processPaste(new TextEncoder().encode(img));
	await frame(() => ui.pending.length === 1, "pasted path attaches");
	t.renderer.keyInput.processPaste(new TextEncoder().encode("pasted 1\r\npasted 2"));
	await frame(() => composerRows(text()).length === 2, "multiline paste grew composer");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1 && ui.pending.length === 0, "sent multiline paste with attachment");
	assert.equal(session.sent[0]?.text, "pasted 1\npasted 2");
	assert.equal(session.sent[0]?.attachments.length, 1);
	session.end();

	// 2. Backspace on empty composer still removes pending attachment; Ctrl-D on non-empty deletes forward, not exits.
	ui.attachFile("pic.png");
	await frame(() => ui.pending.length === 1, "attached again");
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 0, "Backspace detached chip on empty composer");

	await t.mockInput.typeText("ab");
	t.mockInput.pressArrow("left");
	t.mockInput.pressKey("d", { ctrl: true });
	await frame(() => composerRows(text())[0] === "a", "Ctrl-D deletes forward char when non-empty");
	assert.equal(ui.exitReason, undefined);
	t.mockInput.pressKey("c", { ctrl: true });

	// 3. Slash suggestions close on Shift+Enter and multiline text starting with / sends as a normal prompt.
	await t.mockInput.typeText("/st");
	await frame(() => text().includes("Tab complete"), "suggestions opened");
	shiftEnter();
	await t.mockInput.typeText("not a command");
	await frame(() => !text().includes("Tab complete") && composerRows(text()).length === 2, "suggestions closed");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 2, "multiline slash text sent as prompt");
	assert.equal(session.sent[1]?.text, "/st\nnot a command");
	session.end();

	// 4. /help lists Shift+Enter.
	await t.mockInput.typeText("/help");
	t.mockInput.pressEnter();
	await frame(() => text().includes("Shift+Enter") && text().includes("insert a new line"), "/help lists Shift+Enter");

	// 5. Async questions allow multiline custom answers and approvals preserve/restore multiline drafts.
	conversation.record({
		kind: "message",
		text: "Explain?",
		questions: [{ title: "Explain?", options: ["Short"] }],
	});
	await frame(() => text().includes("› Short"), "question visible");
	await t.mockInput.typeText("part 1");
	shiftEnter();
	await t.mockInput.typeText("part 2");
	await frame(() => composerRows(text()).length === 2, "multiline custom answer");
	t.mockInput.pressArrow("up");
	await t.mockInput.typeText("!");
	await frame(() => composerRows(text())[0]?.includes("!") ?? false, "Up edits first line of custom answer");

	const approval = session.ask("run check");
	await frame(() => text().includes("approve?") && composerRows(text()).length === 1, "approval shrinks composer");
	await t.mockInput.typeText("y");
	t.mockInput.pressEnter();
	assert.equal(await approval, true);
	await frame(() => composerRows(text()).length === 2, "multiline answer draft restored with full height");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 3, "multiline custom answer submitted");
	assert.match(session.sent[2]?.text ?? "", /^Explain\? — .*part 1.*\npart 2$/);

	// 6. Tall draft with an open attachment tray shrinks to fit the screen without pushing borders off-screen.
	ui.attachFile("pic.png");
	const tall = Array.from({ length: 18 }, (_, i) => `tray-line-${i + 1}`).join("\n");
	t.renderer.keyInput.processPaste(new TextEncoder().encode(tall));
	const trayScreen = await frame(
		() => text().includes("pic.png") && composerRows(text()).at(-1) === "tray-line-18",
		"tall draft with attachment tray",
	);
	const trayLines = trayScreen.replace(/\n$/, "").split("\n");
	assert.equal(trayLines.length, 24);
	assert.ok(trayLines[0]?.includes("pirex  fake"));
	assert.ok(trayLines.at(-1)?.startsWith("╰"));

	// Clear draft + detach tray, then Ctrl-D on empty composer exits cleanly.
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => composerRows(text()).length === 1, "cleared before exit");
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 0, "detached before exit");
	t.mockInput.pressKey("d", { ctrl: true });
	await frame(() => ui.exitReason === "exit", "Ctrl-D exits on empty composer");
});

test("the JSX composer enforces its input limit and skips atomic pills during cursor movement", async () => {
	setup = await createTestRenderer({ width: 60, height: 10 });
	let input: ComposerInput | undefined;
	let changed = "";
	let submits = 0;
	await render(
		() => (
			<composer
				ref={node => {
					input = node;
				}}
				maxLength={32}
				focused
				onInput={value => {
					changed = value;
				}}
				onSubmit={() => {
					submits++;
				}}
			/>
		),
		setup.renderer,
	);
	assert.ok(input);

	input.insertText("AB");
	assert.equal(input.insertPill("p1", "[▣ a.png]"), true);
	assert.equal(input.insertPill("p2", "[▣ 截图.png]"), true);
	input.insertText("CD");
	const [p1, p2] = input.pills();
	assert.ok(p1 && p2);
	assert.equal(p1.start, 2);
	assert.equal(p2.start, p1.end);

	// Sweep Left from end to 0: stops are end-1, p2.end, p1.end (= p2.start), p1.start, 1, 0 — never strictly inside either pill.
	const leftStops: number[] = [];
	for (let i = 0; i < 6; i++) {
		input.moveCursorLeft();
		leftStops.push(input.cursorOffset);
		assert.ok(!(input.cursorOffset > p1.start && input.cursorOffset < p1.end), "never inside pill 1");
		assert.ok(!(input.cursorOffset > p2.start && input.cursorOffset < p2.end), "never inside pill 2");
	}
	assert.deepEqual(leftStops, [p2.end + 1, p2.end, p1.end, p1.start, 1, 0]);

	// Sweep Right from 0 to end: exact mirror stops.
	const rightStops: number[] = [];
	for (let i = 0; i < 6; i++) {
		input.moveCursorRight();
		rightStops.push(input.cursorOffset);
		assert.ok(!(input.cursorOffset > p1.start && input.cursorOffset < p1.end), "never inside pill 1");
		assert.ok(!(input.cursorOffset > p2.start && input.cursorOffset < p2.end), "never inside pill 2");
	}
	assert.deepEqual(rightStops, [1, p1.start, p1.end, p2.end, p2.end + 1, p2.end + 2]);

	// Multiline Up/Down targeting a column inside pill 1 snaps outside the pill.
	input.gotoBufferEnd();
	input.newLine();
	input.insertText("012345"); // col 6, strictly inside p1 [2, 11) on row 0
	input.moveCursorUp();
	assert.ok(!(input.cursorOffset > p1.start && input.cursorOffset < p1.end), "Up never lands inside pill 1");
	assert.ok(!(input.cursorOffset > p2.start && input.cursorOffset < p2.end), "Up never lands inside pill 2");
	input.moveCursorDown();
	assert.equal(input.logicalCursor.row, 1);

	input.gotoBufferEnd();
	input.insertText("a".repeat(64));
	assert.equal(input.value.length, 32);
	assert.equal(changed, input.value);
	assert.equal(input.insertPill("p3", "[▣ extra.png]"), false);
	setup.mockInput.pressEnter();
	assert.equal(submits, 1);
});
