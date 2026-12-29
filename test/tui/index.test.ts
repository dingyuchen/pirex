// Pirex's OpenTUI interface with attachments, in OpenTUI's headless test renderer: the composer's chips with their
// previews, what is sent, the pictures in the transcript (sent, and sent back by the agent), reopening a conversation,
// and resizing. Pictures are checked cell by cell: half-block glyphs, their truecolor, and an aspect-correct size.
import { Effect, fromPromise } from "@/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, jest, spyOn, test } from "bun:test";
import {
	ImageRenderable,
	NativeImage,
	OptimizedBuffer,
	TextAttributes,
	TextRenderable,
	type CapturedFrame,
	type Renderable,
} from "@opentui/core";
import { createMockKeys, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { type IncomingMedia, type SendOptions, SessionBase } from "@/agents/types.ts";
import { Conversation } from "@/conversation.ts";
import { readTranscript } from "@/transcript.ts";
import type { Attachment } from "@/domain.ts";
import { cellAspect, fitCells, Thumbnails, thumbnailMax } from "@/images.ts";
import type { ModelSource } from "@/models.ts";
import { MAX_MARKDOWN_IMAGES, markdownImageResolver } from "@/tui/attachments.tsx";
import { ComposerInput } from "@/tui/composer.tsx";
import { type ChatOptions, chatTitle, ChatUI, COLORS, taskResultLine } from "@/tui/index.tsx";
import { initMermaidEngine } from "@/tui/mermaid.tsx";
import { encodePng, redOverBlue } from "../fixtures/png.ts";
import { linkFile, WINDOWS } from "../fixtures/platform.ts";
import { realPath } from "@/fsutil.ts";

/** An agent that records what it is sent and does nothing until told. */
class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering: "native" | "queued" = "native";
	sent: { text: string; attachments: readonly Attachment[]; immediate?: boolean }[] = [];

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		this.sent.push({ text, attachments, ...(options?.immediate ? { immediate: true } : {}) });
		this.begin();
	}
	/** The agent sends an image back (from a tool call when `toolId` is given), then ends its work. */
	reply(text: string, media?: IncomingMedia, toolId?: string): void {
		this.message(text);
		if (media) this.emit({ type: "media", media, toolId });
		this.finish("completed");
	}
	/** The agent asks for approval: resolves with the answer, which is also recorded in `answers`. */
	answers: boolean[] = [];
	ask(title: string) {
		return this.requestApproval({ title }).pipe(
			Effect.map(allow => {
				this.answers.push(allow);
				return allow;
			}),
		);
	}
	toolOutput(id: string, text: string): void {
		this.emit({ type: "tool-output", id, text });
	}
	limit(): void {
		this.finish("failed", "usage limit", {
			kind: "usage_limit",
			message: "usage limit",
			resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
	}
	end(status: "completed" | "interrupted" | "failed" = "completed"): void {
		this.finish(status);
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

type Cell = { x: number; y: number; ch: string; fg: readonly number[]; bg: readonly number[] };
type Rgb = readonly number[];

function cells(frame: CapturedFrame): Cell[] {
	const out: Cell[] = [];
	frame.lines.forEach((line, y) => {
		let x = 0;
		for (const part of line.spans) {
			for (const ch of part.text) out.push({ x: x++, y, ch, fg: part.fg.toInts(), bg: part.bg.toInts() });
		}
	});
	return out;
}

const isRed = ([r = 0, g = 0, b = 0]: Rgb): boolean => r > 200 && g < 60 && b < 60;
const isBlue = ([r = 0, g = 0, b = 0]: Rgb): boolean => b > 200 && r < 60 && g < 60;
/** The upper and lower pixel of a half-block cell. */
const pixels = (cell: Cell): { top: Rgb; bottom: Rgb } =>
	cell.ch === "▄"
		? { top: cell.bg, bottom: cell.fg }
		: cell.ch === "▀"
			? { top: cell.fg, bottom: cell.bg }
			: { top: cell.fg, bottom: cell.fg };

/** Inspect native OSC 8 targets, which aren't included in captured frame text. */
function imageLinks(node: Renderable): string[] {
	if (!node.visible) return [];
	if (node instanceof TextRenderable) {
		return node.textNode
			.toChunks()
			.filter(c => c.text === "↗ Open full resolution")
			.map(c => {
				assert.ok(c.link?.url);
				assert.ok((c.attributes ?? 0) & TextAttributes.UNDERLINE);
				return c.link.url;
			});
	}
	return node.getChildren().flatMap(imageLinks);
}

/** Check that an opened localhost link shows `file`. */
async function assertServes(url: string | undefined, file: string): Promise<void> {
	assert.match(url ?? "", /^http:\/\/localhost:\d+\/[0-9a-f]{32}\/[^/]+$/);
	const response = await fetch(url!);
	assert.equal(response.status, 200);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(file));
}

/** The pictures on screen: the bounding box of the half-block cells showing red or blue, within rows [from, to). */
function picture(
	frame: CapturedFrame,
	from = 0,
	to = Infinity,
): { x: number; y: number; cols: number; rows: number; cells: Cell[] } | undefined {
	const shown = cells(frame)
		.filter(cell => cell.y >= from && cell.y < to && "▄▀█".includes(cell.ch))
		.filter(cell => {
			const { top, bottom } = pixels(cell);
			return isRed(top) || isBlue(top) || isRed(bottom) || isBlue(bottom);
		});
	if (!shown.length) return undefined;
	const xs = shown.map(cell => cell.x);
	const ys = shown.map(cell => cell.y);
	const x = Math.min(...xs);
	const y = Math.min(...ys);
	return { x, y, cols: Math.max(...xs) - x + 1, rows: Math.max(...ys) - y + 1, cells: shown };
}

/** The picture is red above and blue below, drawn with real half-blocks. */
function assertRedOverBlue(found: NonNullable<ReturnType<typeof picture>>): void {
	const at = (x: number, y: number) => found.cells.find(cell => cell.x === x && cell.y === y);
	const topLeft = at(found.x, found.y);
	const bottomRight = at(found.x + found.cols - 1, found.y + found.rows - 1);
	assert.ok(topLeft && bottomRight, "the picture's corners are drawn");
	assert.ok(isRed(pixels(topLeft).top), `top-left is red: ${JSON.stringify(topLeft)}`);
	assert.ok(isBlue(pixels(bottomRight).bottom), `bottom-right is blue: ${JSON.stringify(bottomRight)}`);
	assert.ok(
		found.cells.every(cell => cell.ch === "▄" || cell.ch === "▀" || cell.ch === "█"),
		"every cell is a half-block (or a full block where both halves match)",
	);
}

let tmp = "";
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
beforeAll(() => {
	process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-tui-"));
});
afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function open(
	dir: string,
	{
		width = 80,
		height = 40,
		replay = false,
		clipboard,
		copied,
		opened,
		openLink,
		models,
		taskLabel,
		...pickers
	}: Pick<ChatOptions, "history" | "lineage" | "openLink"> &
		Partial<Pick<ChatOptions, "header" | "details">> & {
			copied?: string[];
			opened?: string[];
			models?: ModelSource;
			width?: number;
			height?: number;
			replay?: boolean;
			clipboard?: Buffer;
			taskLabel?: string;
		} = {},
) {
	setup = await createTestRenderer({ width, height, exitOnCtrlC: false });
	const session = new FakeSession();
	const transcript = path.join(dir, "transcript.jsonl");
	const conversation = new Conversation(session, transcript);
	ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: {
					left: chatTitle(session.agent, session.model, dir),
					right: () => ({ kind: "parent", asking: [], working: 0, waiting: 0, done: 1, failed: 0 }),
				},
				details: () => ({
					kind: "parent",
					runId: "r-test",
					agent: session.agent,
					model: session.model,
					childAgent: "fake",
					access: "test access",
					workspace: dir,
					rexSession: "test session",
				}),
				conversation,
				cwd: dir,
				...pickers,
				...(taskLabel ? { taskLabel } : {}),
				...(models ? { models } : {}),
				...(replay ? { replay: readTranscript(transcript) } : {}),
				...(clipboard ? { clipboard: () => Effect.succeed({ bytes: clipboard, mime: "image/png" }) } : {}),
				...(copied ? { copy: (text: string) => Effect.sync(() => void copied.push(text)) } : {}),
				openLink: openLink ?? (href => Effect.sync(() => void opened?.push(href))),
			},
			setup.renderer,
		),
	);
	const t = setup;
	const frame = async (until: (frame: CapturedFrame) => boolean, what: string): Promise<CapturedFrame> => {
		for (let i = 0; i < 50; i++) {
			await t.renderOnce();
			const captured = t.captureSpans();
			if (until(captured)) return captured;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${t.captureCharFrame()}`);
	};
	const type = async (text: string): Promise<void> => {
		await t.mockInput.typeText(text);
		t.mockInput.pressEnter();
	};
	return { t, session, conversation, transcript, ui, frame, type, text: () => t.captureCharFrame() };
}

function transcriptKey(t: TestRendererSetup, key: string) {
	t.mockInput.pressKey(key, { meta: true });
}

test("fitCells keeps a picture's shape for the cell's aspect ratio", () => {
	assert.deepEqual(fitCells(64, 32, 40, 8), { cols: 32, rows: 8 });
	assert.deepEqual(fitCells(64, 32, 64, 16), { cols: 64, rows: 16 }, "2:1 pixels → 64×16 cells of 1:2");
	assert.deepEqual(fitCells(1280, 800, 64, 16), { cols: 51, rows: 16 });
	assert.deepEqual(fitCells(800, 1280, 64, 16), { cols: 20, rows: 16 }, "portrait: limited by rows");
	assert.deepEqual(fitCells(4000, 100, 64, 16), { cols: 64, rows: 1 }, "very wide: at least one row");
	assert.deepEqual(fitCells(100, 100, 20, 20, 1), { cols: 20, rows: 20 }, "square cells");
	assert.deepEqual(fitCells(0, 10, 10, 10), { cols: 0, rows: 0 });
	assert.deepEqual(fitCells(16, 8, 64, 16), { cols: 16, rows: 4 }, "a small picture keeps its natural size");
	assert.deepEqual(fitCells(3, 1, 64, 16), { cols: 3, rows: 1 }, "a tiny picture still shows");
});

test("composer: /attach shows a chip with a real preview; Enter sends it; the transcript shows the picture", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "send-"));
	const png = redOverBlue(64, 32);
	fs.writeFileSync(path.join(dir, "shot.png"), png);
	fs.writeFileSync(path.join(dir, "notes.md"), "# notes\n");
	const { t, session, transcript, ui, frame, type, text } = await open(dir);
	assert.equal(cellAspect(t.renderer), 2, "the test terminal reports no pixel size: cells are taken as 1:2");

	await type("/attach shot.png notes.md");
	let screen = await frame(f => picture(f) !== undefined, "the chip's preview");
	assert.equal(ui.pending.length, 2);
	const chip = picture(screen);
	assert.ok(chip);
	assert.deepEqual({ cols: chip.cols, rows: chip.rows }, fitCells(64, 32, 10, 3));
	assertRedOverBlue(chip);
	assert.match(text(), /attached/);
	assert.match(text(), /#1 shot\.png/);
	assert.match(text(), /64×32/);
	assert.match(text(), /▤ #2 notes\.md ×/);
	assert.match(text(), / message /);
	assert.match(text(), /\[▣ shot\.png\]/);
	const corner = cells(screen).find(c => c.x === chip.x + chip.cols - 1 && c.y === chip.y);
	assert.notEqual(corner?.ch, "×", "attached image thumbnails have no × in the corner");
	assert.ok(chip.y > 25, "the chip is in the composer, under the transcript");

	await type("what is wrong here?");
	screen = await frame(f => (picture(f)?.cols ?? 0) > 16, "the picture in the transcript");
	assert.equal(session.sent.length, 1);
	assert.equal(session.sent[0]?.text, "what is wrong here?");
	assert.deepEqual(
		session.sent[0]?.attachments.map(a => [a.name, a.kind, a.mime]),
		[
			["shot.png", "image", "image/png"],
			["notes.md", "file", "text/markdown"],
		],
	);
	assert.deepEqual(ui.pending, [], "the tray empties once sent");
	const shown = picture(screen);
	assert.ok(shown);
	assert.deepEqual({ cols: shown.cols, rows: shown.rows }, { cols: 64, rows: 16 });
	assertRedOverBlue(shown);
	const captionRow = screen.lines.findIndex(l =>
		l.spans
			.map(s => s.text)
			.join("")
			.includes("▣ #1 shot.png"),
	);
	assert.ok(captionRow >= shown.y + shown.rows, "caption sits below the picture");
	assert.match(text(), /^ +what is wrong here\? ▕/m);
	assert.match(text(), /▣ #1 shot\.png/);
	assert.match(text(), /64×32 · \d+ B/);
	assert.match(text(), /▤ #2 notes\.md · text\/markdown · 8 B/);
	const [entry] = readTranscript(transcript).filter(e => e.kind === "user");
	assert.equal(entry?.attachments?.length, 2, "the transcript records what was sent");
	assert.ok(
		entry?.attachments?.every(a => a.path.startsWith(path.join(dir, "attachments"))),
		"as Pirex's own copies",
	);
});

test("composer: removing image pills with /detach and Backspace, and removing file chips with a click on ×", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "remove-"));
	for (const name of ["a.png", "b.png", "c.png"])
		fs.writeFileSync(
			path.join(dir, name),
			encodePng(8, 4, () => [name.charCodeAt(0), 0, 0, 255]),
		);
	fs.writeFileSync(path.join(dir, "notes.md"), "# notes\n");
	const { t, ui, frame, type, text } = await open(dir);
	await type("/attach a.png b.png c.png");
	await frame(
		() => ui.chips.length === 3 && text().includes("[▣ a.png][▣ b.png][▣ c.png]"),
		"three image chips and pills",
	);
	await type("/detach 2");
	await frame(() => ui.pending.length === 2 && !text().includes("[▣ b.png]"), "two chips after /detach 2");
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png", "c.png"],
	);
	assert.ok(text().includes("[▣ a.png][▣ c.png]"), "remaining pills stay intact");
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 1, "one chip after single Backspace");
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png"],
	);
	await frame(() => !/c\.png/.test(text()), "the chip and pill gone");
	// Clicking an image thumbnail does not remove it; Backspace removes its pill in one keypress.
	const [chip] = ui.chips;
	assert.ok(chip);
	await t.mockMouse.click(chip.x + 1, chip.y + 1);
	assert.equal(ui.pending.length, 1);
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 0 && !text().includes("[▣ a.png]"), "no image chips left");

	// Non-image file chips keep their clickable × in the tray.
	await type("/attach notes.md");
	const screen = await frame(() => ui.chips.length === 1 && text().includes("▤ #1 notes.md ×"), "file chip with ×");
	const fileCross = cells(screen).find(c => c.ch === "×" && c.y === ui.chips[0]!.y);
	assert.ok(fileCross, "file chip renders a clickable ×");
	await t.mockMouse.click(fileCross.x, fileCross.y);
	await frame(() => ui.pending.length === 0, "file chip removed on × click");

	await type("/detach 3");
	await frame(() => /no attachment 3/.test(text()), "the refusal");
	await type("/attach missing.png");
	await frame(() => /not attached: no such file/.test(text()), "the error");
});

test("transcript: dragging confirms the copy and Cmd-C does not copy again", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "copy-"));
	const copied: string[] = [];
	const { t, ui, frame, text } = await open(dir, { copied });
	ui.line(() => "copy this line");
	await frame(f => f.lines.some(l => l.spans.some(s => s.text.includes("copy this line"))), "the line");
	const row = text()
		.split("\n")
		.findIndex(l => l.includes("copy this line"));
	const col = text().split("\n")[row]!.indexOf("copy");
	await t.mockMouse.drag(col, row, col + 8, row);
	await frame(() => /◇ idle.*Copied to clipboard *$/m.test(text()), "copy confirmation at the right edge");
	assert.equal(copied[0], "copy this");
	// A kitty-keyboard terminal reports Cmd as super.
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressKey("c", { super: true });
	await t.renderOnce();
	assert.deepEqual(copied, ["copy this"]);
});

test("transcript: c copies the contents of the selected text block or quote", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "block-copy-")), { copied });
	conversation.record({
		kind: "message",
		text: "Draft:\n\n```text\nHi **team**,\n\n\tdone > late\n```\n\n> Quoted *words*\n> - and a list\n\nBye",
	});
	await frame(() => text().includes("Bye"), "the reply");
	transcriptKey(t, "p");
	await frame(() => text().includes("quote selected · j/k move · c copy"), "the quote");
	t.mockInput.pressKey("c");
	await frame(() => text().includes("Copied to clipboard"), "copy confirmation");
	assert.deepEqual(copied, ["Quoted *words*\n- and a list"]);
	t.mockInput.pressKey("k");
	await frame(() => text().includes("text selected"), "still selecting: k moves to the text block");
	t.mockInput.pressKey("c");
	await frame(() => copied.length === 2, "the second copy");
	assert.equal(copied[1], "Hi **team**,\n\n\tdone > late");
	t.mockInput.pressEscape();
	await frame(() => text().includes("Alt-n/p select"), "back to the composer");
	t.mockInput.pressKey("c");
	await t.renderOnce();
	assert.equal(copied.length, 2, "c is typed in the composer");
});

test("transcript: dragging inside a right-aligned user prompt highlights and copies just those words", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "prompt-copy-")), { copied });
	conversation.record({ kind: "user", text: "please copy this part" });
	await frame(() => text().includes("please copy this part ▕"), "right-aligned prompt");
	const lines = text().split("\n");
	const y = lines.findIndex(line => line.includes("please copy"));
	const x = lines[y]!.indexOf("copy");
	await t.mockMouse.drag(x, y, x + 8, y);
	await t.renderOnce();
	assert.deepEqual(copied, ["copy this"]);
	for (const background of [null, "#fafbfc", "#111213"]) {
		t.renderer.emit("palette", { defaultBackground: background });
		await t.renderOnce();
		const row = t.captureSpans().lines[y]!.spans;
		const selected = row.find(part => part.text === "copy this");
		assert.equal(selected?.attributes, TextAttributes.INVERSE);
		assert.equal(selected?.bg.intent, "default");
		assert.equal(selected?.fg.intent, "default");
		assert.equal(row.find(part => part.text === "please ")?.attributes, 0);
	}

	const bar = lines[y]!.indexOf("▕");
	await t.mockMouse.drag(1, y, 4, y);
	assert.equal(copied.length, 1, "dragging in the gutter leaves the clipboard alone");
	await t.mockMouse.drag(bar, y, 3, y);
	await t.mockMouse.drag(2, y, bar, y);
	assert.deepEqual(copied.slice(1), ["please copy this part", "please copy this part"]);
});

test("transcript: dragging across a wrapped prompt preserves its original line breaks", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "wrapped-copy-")), {
		copied,
		width: 50,
	});
	const prompt = "First line 012345678901234567890123456789 wraps here\n  indented\n\nLast line";
	conversation.record({ kind: "user", text: prompt });
	await frame(() => text().includes("Last line"), "wrapped prompt");
	const lines = text().split("\n");
	const first = lines.findIndex(line => line.includes("First line"));
	const last = lines.findIndex(line => line.includes("Last line"));
	await t.mockMouse.drag(1, first, lines[last]!.indexOf("▕"), last);
	assert.deepEqual(copied, [prompt]);
});

test("transcript: drag from the assistant bar into emphasized Markdown without copying the border", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "left-gutter-")), { copied });
	conversation.record({ kind: "message", text: "Try *emphasis* and **bold** with `code` and ▏ literal" });
	const screen = await frame(() => text().includes("Try emphasis"), "Markdown reply");
	const lines = text().split("\n");
	const y = lines.findIndex(line => line.includes("Try emphasis"));
	const line = lines[y]!;
	const bar = line.indexOf("▏");
	await t.mockMouse.drag(bar, y, bar + 1, y);
	assert.deepEqual(copied, []);
	await t.mockMouse.drag(bar, y, line.indexOf("literal") + 6, y);
	assert.deepEqual(copied, ["Try emphasis and bold with code and ▏ literal"]);
	await t.renderOnce();
	const selected = t.captureSpans().lines[y]!.spans;
	for (const [word, attribute, color] of [
		["Try ", 0, COLORS.text],
		["emphasis", TextAttributes.ITALIC, COLORS.text],
		["bold", TextAttributes.BOLD, COLORS.text],
		["code", 0, COLORS.cyan],
	] as const) {
		const before = screen.lines[y]!.spans.find(s => s.text === word);
		const after = selected.find(s => s.text === word);
		assert.deepEqual(before?.fg.buffer, color.buffer);
		assert.deepEqual(after?.fg.buffer, color.buffer, "reverse video uses each original foreground");
		assert.equal(after?.bg.intent, "default");
		assert.equal(after?.attributes, attribute | TextAttributes.INVERSE);
	}
	assert.equal(selected.find(s => s.text.includes("▏") && !s.text.includes("literal"))?.attributes, 0);
});

test("transcript: a narrow vertical drag includes the right-aligned user header and prompt", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "header-copy-")), { copied });
	conversation.record({ kind: "user", text: "right aligned prompt" });
	conversation.record({ kind: "message", text: "reply" });
	await frame(() => text().includes("reply"), "reply");
	const lines = text().split("\n");
	const header = lines.findIndex(line => line.includes("you ▕"));
	const reply = lines.findIndex(line => line.includes("reply"));
	await t.mockMouse.drag(3, header, 3, reply);
	await t.renderOnce();
	assert.match(copied[0] ?? "", /^\d\d:\d\d you\nright aligned prompt\n/);
	await t.mockMouse.drag(3, reply, 3, header);
	assert.equal(copied[1], copied[0]);
});

test("transcript: selections skip both message borders and the expanded tool gutter", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "gutter-"));
	const copied: string[] = [];
	const { t, conversation, frame, text, type } = await open(dir, { copied });
	conversation.record({ kind: "user", text: "start here" });
	conversation.record({ kind: "tool", id: "a", name: "Read" });
	conversation.record({ kind: "tool", id: "b", name: "Edit" });
	conversation.record({ kind: "message", text: "end here" });
	await type("/unfold work");
	const summary = await frame(() => text().includes("2 tool calls"), "tool summary");
	const arrow = arrowOf(summary, "2 tool calls");
	await t.mockMouse.click(arrow.x, arrow.y);
	const before = await frame(() => text().includes("▾ 2 ▸") && text().includes("end here"), "open tool list");
	const lines = text().split("\n");
	const gutter = cells(before).find(cell => cell.ch === "▾" && lines[cell.y]!.includes("▾ 2 ▸"))!;
	const start = lines.findIndex(line => line.includes("start here"));
	const end = lines.findIndex(line => line.includes("end here"));
	await t.mockMouse.drag(lines[start]!.indexOf("start here"), start, lines[end]!.indexOf("end here") + 7, end);
	const after = await frame(() => copied.length === 1, "a copy across the tool list");
	assert.match(copied[0]!, /^start here.*Read.*Edit.*end here$/s);
	assert.doesNotMatch(copied[0]!, /[▏▕]|▾ 2/);
	assert.deepEqual(cells(after).find(cell => cell.x === gutter.x && cell.y === gutter.y)?.bg, gutter.bg);
	await t.mockMouse.click(gutter.x, gutter.y);
	await frame(() => text().includes("2 tool calls"), "folded tool list");
});

test("composer: Ctrl-V attaches the clipboard's screenshot; a pasted path attaches the file", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "paste-"));
	const dropped = path.join(dir, "dropped file.png");
	fs.writeFileSync(dropped, redOverBlue(16, 8));
	const { t, ui, frame, text } = await open(dir, { clipboard: redOverBlue(32, 16) });
	t.mockInput.pressKey("v", { ctrl: true });
	await frame(() => ui.pending.length === 1, "the clipboard chip");
	assert.match(ui.pending[0]?.name ?? "", /^screenshot-\d{8}-\d{6}\.png$/);
	assert.equal(ui.pending[0]?.source, "clipboard");
	// A terminal pastes a dragged file as its path, with spaces escaped or, on Windows, the path quoted.
	t.renderer.keyInput.processPaste(new TextEncoder().encode(WINDOWS ? `"${dropped}"` : dropped.replace(/ /g, "\\ ")));
	await frame(() => ui.pending.length === 2, "the dropped file's chip");
	assert.equal(ui.pending[1]?.name, "dropped file.png");
	// Ordinary text is typed as usual.
	t.renderer.keyInput.processPaste(new TextEncoder().encode("just words"));
	await frame(() => /just words/.test(text()), "the pasted text in the input");
	assert.equal(ui.pending.length, 2);
});

test("an image the agent sends back is shown; reopening shows every picture again; resizing refits them", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "reopen-"));
	fs.writeFileSync(path.join(dir, "shot.png"), redOverBlue(64, 32));
	{
		const { t, session, frame, type, text, transcript, ui: closing } = await open(dir);
		await type("/attach shot.png");
		await type("draw it smaller");
		await frame(() => session.sent.length === 1, "the send");
		session.reply("here it is", { data: redOverBlue(16, 8) });
		await frame(() => /▣ #2/.test(text()), "the agent's image");
		const media = readTranscript(transcript).filter(entry => entry.kind === "media");
		assert.equal(media.length, 1);
		assert.equal(media[0]?.attachments?.[0]?.source, "agent");
		assert.equal(media[0]?.attachments?.[0]?.width, 16);
		assert.ok(fs.existsSync(media[0]?.attachments?.[0]?.path ?? ""));
		const composer = t.renderer.currentFocusedRenderable;
		assert.ok(composer instanceof ComposerInput);
		const resizeListeners = t.renderer.listeners("resize");
		const selectionListeners = t.renderer.listeners("selection");
		const pasteListeners = t.renderer.keyInput.listeners("paste");
		closing.close();
		ui = undefined;
		await setup?.dispose();
		setup = undefined;
		assert.equal(composer.isDestroyed, true);
		assert.equal(t.renderer.currentFocusedRenderable, null);
		assert.ok(resizeListeners.every(listener => !t.renderer.listeners("resize").includes(listener)));
		assert.ok(selectionListeners.every(listener => !t.renderer.listeners("selection").includes(listener)));
		assert.ok(pasteListeners.every(listener => !t.renderer.keyInput.listeners("paste").includes(listener)));
	}
	// Reopen: a new terminal, the same transcript.
	const { t, frame, text } = await open(dir, { replay: true, height: 60 });
	assert.ok(t.renderer.currentFocusedRenderable instanceof ComposerInput);
	let screen = await frame(f => (picture(f)?.rows ?? 0) > 16 + 1, "both pictures again");
	assert.match(text(), /draw it smaller/);
	assert.match(text(), /▣ #2/);
	assert.match(text(), /── reopened ──/);
	// The sent picture (64×32 pixels: its natural 64×16 cells) and the agent's (16×8 pixels: 16×4 cells) under it.
	const sent = picture(screen, 0, screen.rows);
	assert.ok(sent);

	const rowsOf = (from: number, to: number) => picture(screen, from, to);
	const first = rowsOf(0, sent.y + 16);
	const second = rowsOf(sent.y + 16, screen.rows);
	assert.deepEqual(first && { cols: first.cols, rows: first.rows }, { cols: 64, rows: 16 });
	assert.deepEqual(
		second && { cols: second.cols, rows: second.rows },
		{ cols: 16, rows: 4 },
		"the agent's 16×8 image at its natural size",
	);
	if (first) assertRedOverBlue(first);
	if (second) assertRedOverBlue(second);

	// A narrower terminal refits the picture to 100% of the group's inner width (48 - 2 gutter - 2 bar/pad = 44).
	t.resize(50, 60);
	screen = await frame(f => picture(f, 0, sent.y + 12)?.cols === 44, "refitted picture");
	assert.equal(picture(screen, 0, sent.y + 12)?.rows, 11);
});

test("display without Markdown stays inline on replay and supports folding, reuse and missing files", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "display-"));
	const chat = new Conversation(new FakeSession(), path.join(dir, "transcript.jsonl"));
	const image = chat.attachBytes(redOverBlue(8, 4), "plot.png", "agent");
	chat.record({ kind: "message", text: "Before" });
	chat.record({ kind: "media", display: true, attachments: [image] });
	chat.record({ kind: "message", text: "After" });
	chat.record({ kind: "idle", status: "completed" });

	const opened: string[] = [];
	const { t, conversation, ui, frame, text } = await open(dir, { replay: true, width: 100, opened });
	const screen = await frame(f => !!picture(f) && text().includes("After"), "inline display");
	const pic = picture(screen)!;
	const lines = text().split("\n");
	assert.match(lines[pic.y - 1]!, /Before/);
	assert.match(lines[pic.y + pic.rows]!, /↗ Open full resolution/);
	assert.match(lines[pic.y + pic.rows + 1]!, /After/);
	assert.deepEqual(imageLinks(t.renderer.root), [pathToFileURL(image.path).href]);
	assert.doesNotMatch(text(), /plot\.png|#1|8×4|from agent|\[a\]ttach|\[z\] fold/);

	await t.mockMouse.click(pic.x, pic.y);
	await t.renderOnce();
	assert.deepEqual(opened, []);
	assert.ok(picture(t.captureSpans()), "clicking the inline display leaves it expanded");
	transcriptKey(t, "p");
	await frame(() => text().includes("#1 selected"), "selected display");
	const focused = text().split("\n");
	for (let row = pic.y; row <= pic.y + pic.rows; row++) assert.match(focused[row]!, /^ ▌/);
	assert.match(focused[pic.y + pic.rows]!, /↗ Open full resolution/);
	assert.match(focused[pic.y + pic.rows + 1]!, /^ ▏.*After/);
	const links = imageLinks(t.renderer.root);
	t.mockInput.pressEnter();
	await t.renderOnce();
	assert.equal(opened.length, 1);
	await assertServes(opened[0], image.path);
	t.mockInput.pressKey("z");
	await frame(f => !picture(f) && text().includes("[▣ #1"), "explicitly folded display");
	assert.deepEqual(imageLinks(t.renderer.root), []);
	t.mockInput.pressKey("z");
	await frame(f => !!picture(f) && !text().includes("plot.png"), "unfolded display");
	assert.deepEqual(imageLinks(t.renderer.root), links);
	t.mockInput.pressKey("a");
	await frame(() => ui.pending[0]?.path === image.path, "reused display");

	const missing = conversation.attachBytes(redOverBlue(16, 8), "missing.png", "agent");
	fs.unlinkSync(missing.path);
	conversation.record({ kind: "media", display: true, attachments: [missing] });
	await frame(() => /missing\.png.*no preview/.test(text()), "missing display fallback");
	assert.deepEqual(imageLinks(t.renderer.root), links);
});

test("inline transcript images fit the group width and preserve their aspect ratio", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "full-width-"));
	// Width 100: transcript width 98, gutter 6 (since 98 < 100), inner = 98 - 6 - 2 = 90.
	const { t, conversation, ui, frame, text } = await open(dir, { width: 100, height: 80 });
	const wide = conversation.attachBytes(redOverBlue(320, 180), "wide.png", "agent");
	const square = conversation.attachBytes(redOverBlue(300, 300), "square.png", "agent");
	const tiny = conversation.attachBytes(redOverBlue(8, 4), "tiny.png", "agent");
	const tall = conversation.attachBytes(redOverBlue(100, 2000), "tall.png", "agent");
	const imagesOf = (node: Renderable): ImageRenderable[] =>
		node instanceof ImageRenderable ? [node] : node.getChildren().flatMap(imagesOf);

	// 1. Wide 16:9 image (right-aligned user message): fills 100% of inner width (90 cols) with stacked right-aligned caption.
	conversation.record({ kind: "user", text: "compare", attachments: [wide] });
	let screen = await frame(f => picture(f)?.cols === 90, "full-width user image");
	const widePic = picture(screen)!;
	assert.deepEqual({ cols: widePic.cols, rows: widePic.rows }, { cols: 90, rows: 25 });
	assertRedOverBlue(widePic);
	const lines = text().split("\n");
	const userCaptionY = lines.findIndex(l => l.includes("▣ #1 wide.png"));
	assert.match(lines[widePic.y + widePic.rows]!, /↗ Open full resolution ▕/);
	assert.deepEqual(imageLinks(t.renderer.root), [pathToFileURL(wide.path).href]);
	assert.equal(userCaptionY, widePic.y + widePic.rows + 1, "user caption stacks below the link");
	assert.match(lines[userCaptionY] ?? "", /▣ #1 wide\.png ▕/, "user caption stays right-aligned");

	// Resize wider (width 140 → transcript 138, gutter 12, inner 124) and narrower (width 60 → transcript 58, gutter 2, inner 54).
	t.resize(140, 80);
	screen = await frame(f => picture(f)?.cols === 124, "widened to 100% inner width");
	assert.equal(picture(screen)?.rows, 35, "16:9 aspect ratio preserved when widened");

	t.resize(60, 80);
	screen = await frame(f => picture(f)?.cols === 54, "narrowed to 100% inner width");
	assert.equal(picture(screen)?.rows, 15, "16:9 aspect ratio preserved when narrowed");

	// 2. Square 1:1, tiny 8×4, and extreme tall portrait 1:20 (left-aligned agent messages) at width 100 (inner 90).
	t.resize(100, 120);
	conversation.record({ kind: "media", attachments: [square, tiny, tall] });
	await frame(() => ui.views.length === 4 && text().includes("tall.png"), "all four attachments");

	const [wideImg, squareImg, tinyImg, tallImg] = ui.views.map(v => imagesOf(v.node)[0]!);
	assert.deepEqual({ w: wideImg!.width, h: wideImg!.height }, { w: 90, h: 25 }, "16:9 spans 100% width");
	assert.deepEqual(
		{ w: squareImg!.width, h: squareImg!.height },
		{ w: 90, h: 45 },
		"1:1 square spans 100% width without shrinking to 8 rows",
	);
	assert.deepEqual({ w: tinyImg!.width, h: tinyImg!.height }, { w: 8, h: 2 }, "tiny 8×4 image does not upscale");
	assert.deepEqual({ w: tallImg!.width, h: tallImg!.height }, { w: 90, h: 900 }, "a tall image scales by width");

	// 3. Wide tool attachment inside a multi-tool WorkGroup fits cleanly inside the group without overflowing.
	conversation.record({ kind: "tool", id: "t1", name: "Shot" });
	conversation.record({ kind: "tool", id: "t2", name: "Check" });
	conversation.record({ kind: "media", id: "t1", attachments: [wide] });
	conversation.record({ kind: "tool-done", id: "t1", ok: true as const });
	conversation.record({ kind: "tool-done", id: "t2", ok: true as const });
	await frame(() => ui.views.length === 5, "tool attachment added");
	const toolImg = imagesOf(ui.views[4]!.node)[0]!;
	// inner = 90, WorkGroup.body paddingLeft = 2, ToolGroup gutter ("▾ 2 ") = 4, attachment indent = 2 → 82 cols.
	assert.equal(toolImg.width, 82);
	assert.equal(toolImg.height, 23);
});

test("Kitty transcript images use exact pixel dimensions once the terminal reports them", async () => {
	const previous = process.env["PIREX_IMAGE_PROTOCOL"];
	process.env["PIREX_IMAGE_PROTOCOL"] = "kitty";
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const { t, conversation, frame } = await open(fs.mkdtempSync(path.join(tmp, "kitty-pixels-")), { height: 80 });
		const small = conversation.attachBytes(redOverBlue(123, 65), "small.png", "agent");
		const wide = conversation.attachBytes(redOverBlue(803, 401), "wide.png", "agent");
		const drew = (cols: number, rows: number, width: number, height: number) =>
			draw.mock.calls.some(([, , , c, r, w, h]) => c === cols && r === rows && w === width && h === height);
		conversation.record({ kind: "media", attachments: [small] });
		await frame(() => drew(70, 18, 0, 0), "initial preview before the pixel-size reply");

		Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width: 800, height: 1600 } });
		await frame(() => drew(13, 4, 130, 80), "native-size preview padded to whole Kitty cells");
		const padded = draw.mock.calls.find(([, , , c, r, w, h]) => c === 13 && r === 4 && w === 130 && h === 80)?.[0];
		assert.ok(padded);
		const { data, stride } = padded.raw();
		const alpha = (x: number, y: number) => data[y * stride + x * 4 + 3];
		assert.equal(alpha(122, 64), 255);
		assert.equal(alpha(123, 64), 0);
		assert.equal(alpha(122, 65), 0);
		conversation.record({ kind: "media", attachments: [wide] });
		await frame(() => drew(70, 18, 700, 360), "preview scaled to the inner width");

		t.resize(60, 80);
		Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width: 600, height: 1600 } });
		await frame(() => drew(54, 14, 540, 280), "preview scaled to the narrower inner width");
	} finally {
		draw.mockRestore();
		if (previous === undefined) delete process.env["PIREX_IMAGE_PROTOCOL"];
		else process.env["PIREX_IMAGE_PROTOCOL"] = previous;
	}
});

test("an image from a tool call is shown under the tool; an undecodable image says so", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tool-"));
	const broken = Buffer.concat([redOverBlue(8, 8).subarray(0, 40), Buffer.alloc(20)]);
	fs.writeFileSync(path.join(dir, "broken.png"), broken);
	const { session, frame, type, text } = await open(dir);
	await type("/attach broken.png");
	await frame(() => /#1 broken\.png/.test(text()), "the chip without a preview");
	await type("look");
	await frame(() => /no preview: /.test(text()), "the transcript's note");
	session.reply("done", { data: redOverBlue(8, 4) }, "tool-1");
	await frame(() => /\[▣ #2 .*8×4 ▸\]/.test(text()), "the folded image");
	await type("/unfold");
	await frame(f => picture(f) !== undefined, "the tool's picture");
});

test("tool starts fold earlier assistant prose within a turn, live and on replay", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "progress-"));
	const copied: string[] = [];
	const live = await open(dir, { copied });
	const { conversation } = live;
	conversation.record({ kind: "message", text: "Previous answer" });
	conversation.record({ kind: "idle", status: "completed" });
	conversation.record({ kind: "busy" });
	conversation.record({ kind: "message", text: "First update" });
	conversation.record({ kind: "tool", name: "Read", id: "a" });
	conversation.record({ kind: "tool-done", id: "a", ok: true as const });
	conversation.record({ kind: "message", text: "Checking **details** in `source.ts`" });
	await live.frame(
		() => live.text().includes("Checking details in source.ts"),
		"progress Markdown before the next tool",
	);
	conversation.record({ kind: "message", text: "Another update" });
	conversation.record({ kind: "tool", name: "Build", id: "b" });
	await live.frame(
		() => live.text().includes("2 calls · 1 running") && live.text().includes("Another update"),
		"latest inferred preview",
	);
	assert.doesNotMatch(live.text(), /First update|Checking|▏ ─/);
	conversation.record({ kind: "tool-done", id: "b", ok: true as const });
	conversation.record({ kind: "message", text: "Final answer" });
	conversation.record({ kind: "idle", status: "completed" });

	async function check(view: typeof live) {
		await view.frame(() => view.text().includes("Final answer"), "completed turn");
		assert.match(view.text(), /▸ ✓ Work · 2 calls · 3 updates *\n ▏ ──────────── *\n ▏ Final answer/);
		assert.doesNotMatch(view.text(), /First update|Checking|Another update|Answer|Working/);
		await view.type("/unfold work");
		const frame = await view.frame(() => view.text().includes("First update"), "inferred progress");
		assert.match(view.text(), /First update.*Read.*Checking.*Another update.*Build.*Final answer/s);
		const spans = frame.lines.flatMap(line => line.spans);
		const part = (text: string) => {
			const found = spans.find(s => s.text.includes(text));
			assert.ok(found, text);
			return found;
		};
		const color = (text: string) => part(text).fg.toInts();
		assert.deepEqual(color("Previous answer"), color("Final answer"));
		assert.notDeepEqual(color("Checking"), color("Final answer"));
		for (const text of ["First update", "details", "Another update"]) assert.deepEqual(color(text), color("Checking"));
		assert.notEqual(part("details").attributes, part("Checking").attributes);
		assert.deepEqual(color("source.ts"), color("Checking"));
		const lines = view.text().split("\n");
		const y = lines.findIndex(line => line.includes("Checking details"));
		await view.t.mockMouse.drag(lines[y]!.indexOf("▏"), y, lines[y]!.indexOf("details") + 6, y);
		assert.equal(copied.pop(), "Checking details");
	}
	await check(live);
	live.ui.close();
	await live.t.dispose();
	await check(await open(dir, { replay: true, copied }));
});

test("explicit phases override tool inference live and on replay", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "phases-"));
	const live = await open(dir);
	const { conversation } = live;
	conversation.record({ kind: "busy" });
	conversation.record({ kind: "message", text: "Declared answer", phase: "final_answer" });
	conversation.record({ kind: "message", text: "Null update", phase: null });
	conversation.record({ kind: "message", text: "Future update", phase: "unknown" });
	conversation.record({
		kind: "message",
		text: "Choose now",
		phase: "commentary",
		questions: [{ title: "Choose now", options: null }],
	});
	conversation.record({ kind: "tool", name: "Read", id: "read" });
	conversation.record({ kind: "tool-done", id: "read", ok: true as const });
	conversation.record({ kind: "message", text: "Ordinary answer" });
	conversation.record({ kind: "message", text: "Reading **more** in `file.ts`", phase: "commentary" });

	async function check(view: typeof live) {
		await view.frame(() => view.text().includes("Ordinary answer"), "visible prose");
		await view.type("/unfold work");
		const frame = await view.frame(() => view.text().includes("Reading more in file.ts"), "explicit commentary");
		const spans = frame.lines.flatMap(line => line.spans);
		const color = (text: string) => {
			const part = spans.find(s => s.text.includes(text));
			assert.ok(part, text);
			return part.fg.toInts();
		};
		assert.deepEqual(color("Declared answer"), color("Ordinary answer"));
		assert.deepEqual(color("Choose now"), color("Ordinary answer"));
		assert.notDeepEqual(color("Reading"), color("Ordinary answer"));
		for (const text of ["Null update", "Future update"]) assert.deepEqual(color(text), color("Ordinary answer"));
		assert.deepEqual(color("file.ts"), color("Reading"));
	}
	await check(live);
	conversation.record({ kind: "idle", status: "completed" });
	live.ui.close();
	await live.t.dispose();
	await check(await open(dir, { replay: true }));
});

test("work previews clip to cells, then give way to a bright final reply and a chronological disclosure", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "work-"));
	const { conversation, t, frame, text, type } = await open(dir, { width: 70 });
	conversation.record({ kind: "user", text: "Check it" });
	conversation.record({ kind: "busy" });
	conversation.record({ kind: "reasoning", text: "Considering " + "paths ".repeat(54) + "\u202etail-marker" });
	await frame(() => text().includes("∴ Considering"), "thought preview");
	assert.doesNotMatch(text(), /tail-marker/);
	conversation.record({
		kind: "message",
		phase: "commentary",
		text: "Checking\n   `source.ts` " + "界".repeat(40) + " end",
	});
	conversation.record({ kind: "tool", name: "Read", id: "r", text: "argument" });
	conversation.record({ kind: "reasoning", text: "Later thought" });
	transcriptKey(t, "n");
	let screen = await frame(
		() => text().includes("work selected") && text().includes("Checking source.ts"),
		"commentary wins",
	);
	assert.ok(highlighted(screen, "▸ ⚙ Working · 1 call · 1 running"));
	assert.match(text(), /Checking source\.ts 界+…/);
	assert.deepEqual(text().match(/[▏▌]/g), ["▏", "▌", "▌"]);
	assert.doesNotMatch(text(), /Later thought| end|argument/);
	t.resize(50, 40);
	await frame(() => text().includes("1 update") && !text().includes("2 thoughts"), "thought count dropped first");
	t.resize(42, 40);
	await frame(() => text().includes("1 running") && !text().includes("1 update"), "update count dropped next");
	t.resize(100, 40);
	conversation.record({ kind: "tool-done", id: "r", ok: true as const });
	conversation.record({ kind: "message", phase: "final_answer", text: "Fixed `result.ts`" });
	screen = await frame(() => text().includes("Fixed result.ts"), "final before idle");
	assert.ok(highlighted(screen, "▸ ✓ Work · 1 call · 1 update · 2 thoughts"));
	assert.match(text(), /2 thoughts *\n ▏ ──────────── *\n ▏ Fixed result.ts/);
	assert.doesNotMatch(text(), /Working|Checking|Answer|∴/);
	t.mockInput.pressKey("z");
	conversation.record({ kind: "idle", status: "completed" });
	screen = await frame(() => text().includes("tail-marker"), "full thought survives settlement");
	assert.match(text(), /∴ Considering.*tail-marker.*Checking.*source.ts.*▸ ✓ Read.*∴ Later thought.*Fixed/s);
	assert.doesNotMatch(text(), /\u202e|argument/);
	const color = (part: string) =>
		screen.lines
			.flatMap(l => l.spans)
			.find(s => s.text.includes(part))!
			.fg.toInts();
	assert.deepEqual(color("Checking"), color("source.ts"));
	assert.notDeepEqual(color("Checking"), color("Fixed"));
	assert.notDeepEqual(color("Fixed"), color("result.ts"));
	t.mockInput.pressEscape();
	await frame(() => text().includes("Alt-n/p select"), "back to composer");
	await type("/fold work");
	await frame(() => !text().includes("Checking"), "fold by command");
	await type("/unfold tools");
	await frame(() => text().includes("Checking") && text().includes("argument"), "tools open their work log");
	await type("/fold work");
	await frame(() => !text().includes("Checking"), "work hides tools");
	await type("/unfold work");
	await frame(() => text().includes("▸ ✓ Read") && !text().includes("argument"), "work reset nested tools");
	await type("/unfold tools");
	await frame(() => text().includes("argument"), "tool details reopen");
	await type("/fold tools");
	await frame(() => text().includes("▸ ✓ Read") && !text().includes("argument"), "folding tools leaves work open");
});

test("plain replies and questions stay outside work, and replay settles even an incomplete segment", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "work-questions-"));
	const live = await open(dir);
	const { conversation } = live;
	conversation.record({ kind: "message", phase: "final_answer", text: "Plain reply" });
	await live.frame(() => live.text().includes("Plain reply"), "plain reply");
	assert.doesNotMatch(live.text(), /Work|▏ ─|Answer/);
	conversation.record({ kind: "reasoning", text: "First thought" });
	conversation.record({
		kind: "message",
		text: "Choose now",
		phase: "commentary",
		questions: [{ title: "Choose now", options: null }],
	});
	conversation.record({ kind: "message", phase: "commentary", text: "Still working" });
	await live.frame(() => live.text().includes("Still working"), "new live segment");
	assert.match(live.text(), /✓ Work · 1 thought.*▏ Choose now.*⚙ Working/s);
	live.ui.close();
	await live.t.dispose();
	const replay = await open(dir, { replay: true });
	await replay.frame(() => replay.text().includes("reopened"), "settled replay");
	assert.match(replay.text(), /✓ Work · 1 thought.*▏ Choose now.*✓ Work · 1 update/s);
	assert.doesNotMatch(replay.text(), /Still working|First thought|⚙ Working/);
});

test("parent tasks, peer messages, child results and steering each start independent work", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "work-speakers-"));
	const { conversation, text, frame } = await open(dir, { taskLabel: "child pane", height: 70 });
	const prompts = [
		{ kind: "task", text: "Parent prompt" },
		{ kind: "pirex", name: "message", from: "parent", text: "Peer prompt" },
		{ kind: "pirex", name: "reply", from: "c-2", text: "Peer reply" },
		{ kind: "pirex", from: "c-3", text: await delivery("c-3", "Report") },
		{ kind: "steer", text: "Correction" },
		{ kind: "user", text: "Continue" },
	] as const;
	for (const [i, prompt] of prompts.entries()) {
		conversation.record(prompt);
		conversation.record({ kind: "message", text: "Progress " + i, phase: i % 2 ? null : "unknown" });
		conversation.record({ kind: "reasoning", text: "Processing" });
		conversation.record({ kind: "tool", id: String(i), name: "Check" });
		conversation.record({ kind: "tool-done", id: String(i), ok: true as const });
		conversation.record({ kind: "message", text: "Reply " + i });
	}
	conversation.record({ kind: "idle", status: "completed" });
	await frame(() => text().includes("Reply 5"), "all turns");
	assert.match(text(), /▏ parent .*Parent prompt.*Peer prompt.*Peer reply.*finished.*Correction.*Continue/s);
	assert.equal(
		text().match(/▸ ✓ Work · 1 call · 1 update · 1 thought *\n ▏ ──────────── *\n ▏ Reply \d/g)?.length,
		prompts.length,
	);
	assert.doesNotMatch(text(), /Progress|Processing|Working/);
});

test("the native header updates child counts and fits account limits after resizing", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "native-header-"));
	let working = 2;
	let unavailable = false;
	const { t, session, type, text, frame, ui } = await open(dir, {
		width: 160,
		header: {
			left: chatTitle("fake", "selected-model", dir),
			right: () => {
				if (unavailable) throw new Error("child records unavailable");
				return {
					kind: "parent",
					asking: ["c-one", "c-two"],
					working,
					waiting: 1,
					resumesAt: new Date(Date.now() + 3_600_000).toISOString(),
					done: 1,
					failed: 3,
				};
			},
		},
		details: () => ({
			kind: "parent",
			runId: "r-test",
			agent: "fake",
			model: "selected-model",
			childAgent: "fake:worker",
			access: "test access",
			workspace: dir,
			rexSession: "test session",
		}),
	});
	session.limits = [
		{ window: "5h", used: 94 },
		{ window: "Week", used: 22 },
	];
	ui.refresh();
	await frame(
		() =>
			/pirex  fake · selected-model.*⚠ c-one \+1 need approval  ◐ 2 working ◷ 1 waiting · resumes .* ✓ 1 done ✗ 3 failed  5h 94%  Week 22%/.test(
				text(),
			),
		"the full native header",
	);
	const header = t.captureSpans().lines[0]!.spans;
	const bold = header.find(part => part.text.includes("need approval"));
	assert.ok(bold && bold.attributes & TextAttributes.BOLD);
	assert.ok(header.find(part => part.text.includes("5h 94%"))?.fg.equals(COLORS.yellow));

	working = 0;
	ui.refresh();
	await frame(() => text().includes("need approval  ◷ 1 waiting") && !text().includes("working ◷"), "updated counts");
	t.resize(90, 40);
	await frame(() => text().includes("✗ 3 failed") && !text().includes("5h 94%"), "account limits clipped first");

	unavailable = true;
	ui.refresh();
	await frame(() => text().includes("status unavailable") && !text().includes("c-one"), "header read failure");
	await type("/status");
	await frame(
		() =>
			text().includes("Pirex  run r-test") &&
			text().includes("children: fake:worker   access: test access") &&
			text().includes("test session  (each delegated child opens its own tab here)"),
		"the native status details",
	);
});

test("the child header and its delegated result keep their native styling", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "native-child-"));
	const { t, text, frame, ui } = await open(dir, {
		width: 120,
		header: {
			left: chatTitle("fake:fallback", undefined, dir),
			right: () => ({ kind: "child", name: "", id: "c-test", launch: 2 }),
		},
	});
	await frame(() => /pirex  fake · fallback.*child c-test · launch 2/.test(text()), "the child header");
	ui.line(() => taskResultLine({ status: "done", owner: "parent", autoCloseEligible: true }));
	await frame(
		() => text().includes("✔ delegated task done; result sent to parent. Pane closes once delivered to parent;"),
		"the result line",
	);
	const marker = t
		.captureSpans()
		.lines.flatMap(line => line.spans)
		.find(part => part.text.includes("✔"));
	assert.ok(marker && marker.attributes & TextAttributes.BOLD);
	assert.ok(marker.fg.equals(COLORS.green));
});

test("edge bars, grouping, header, status and prompt history survive resizing", async () => {
	const { t, conversation, text, frame, type } = await open(fs.mkdtempSync(path.join(tmp, "groups-")), { width: 100 });
	conversation.record({ kind: "user", text: "right" });
	conversation.record({ kind: "message", text: "left" });
	conversation.record({ kind: "message", text: "second" });
	conversation.record({ kind: "idle", status: "completed" });
	conversation.record({ kind: "user", text: "again" });
	conversation.record({ kind: "idle", status: "failed" });
	await frame(() => text().includes("✗ work failed"), "failure");
	assert.match(text(), /^pirex  fake  .+✓ 1 done *\n─{100}/);
	for (const width of [100, 80, 50]) {
		t.resize(width, 40);
		await frame(
			() =>
				text()
					.split("\n")
					.some(line => line.indexOf("▕") === width - 2),
			"right bar",
		);
		const lines = text().split("\n");
		assert.equal(lines.filter(l => l.includes("▕")).length, 4);
		assert.equal(lines.filter(l => l.includes("▏")).length, 3);
		assert.ok(lines.filter(l => l.includes("▏")).every(l => l.startsWith(" ▏") && !l.includes("▕")));
		assert.equal(lines.find(l => l.includes("right"))?.trimEnd(), "right ▕".padStart(width - 1));
		assert.match(lines[lines.findIndex(l => l.includes("right")) - 1] ?? "", /\d\d:\d\d you ▕ *$/);
		assert.equal(text().match(/fake \d\d:\d\d/g)?.length, 1);
		assert.equal(text().match(/◇ idle/g)?.length, 1);
		assert.match(text(), /right +▕ *\n *\n ▏ fake/);
	}
	await type("/status");
	await frame(() => text().includes("Pirex  run r-test"), "header details");
	await t.mockInput.typeText("draft");
	t.mockInput.pressKey("p", { ctrl: true });
	await frame(() => /│ again/.test(text()), "previous message");
	t.mockInput.pressKey("n", { ctrl: true });
	await frame(() => /│ draft/.test(text()), "restored draft");
});

test("user text switches alignment when a resize wraps or unwraps it", async () => {
	const { t, conversation, text, frame } = await open(fs.mkdtempSync(path.join(tmp, "align-")), { width: 100 });
	const prompt = "First line 012345678901234567890123456789 wraps here";
	conversation.record({ kind: "user", text: prompt });
	await frame(() => text().includes(prompt + " ▕"), "right aligned");
	t.resize(50, 40);
	await frame(() => text().includes("\n   wraps here "), "wrapped lines start at the left gutter");
	t.resize(100, 40);
	await frame(() => text().includes(prompt + " ▕"), "right aligned again");
});

test("multiline user prompts preserve indentation, blank lines and word wrapping", async () => {
	const { conversation, text, frame } = await open(fs.mkdtempSync(path.join(tmp, "multiline-")), { width: 50 });
	const firstLine = "First line 012345678901234567890123456789";
	conversation.record({ kind: "user", text: `${firstLine} wraps here\n  indented\n\nLast line` });
	await frame(() => text().includes("Last line"), "the multiline prompt");
	const lines = text().split("\n");
	const start = lines.findIndex(line => line.includes(firstLine));
	assert.deepEqual(
		lines.slice(start, start + 5).map(line => line.trimEnd()),
		[firstLine, "wraps here", "  indented", "", "Last line"].map(line => `   ${line}`.padEnd(48) + "▕"),
	);
});

test("mouse folding, numbered reuse and keyboard attachment selection", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "selection-"));
	const opened: string[] = [];
	const { t, conversation, ui, text, frame, type } = await open(dir, { width: 100, height: 60, opened });
	const a = conversation.attachBytes(redOverBlue(16, 8), "a.png", "agent");
	const b = conversation.attachBytes(redOverBlue(8, 4), "b.png", "tool");
	conversation.record({ kind: "media", attachments: [a] });
	conversation.record({ kind: "media", id: "tool", attachments: [b] });
	const folded = await frame(() => text().includes("[▣ #2"), "tool chip");
	const cell = cells(folded).find(c => c.ch === "▸")!;
	await t.mockMouse.click(cell.x, cell.y);
	const expanded = await frame(() => !text().includes("[▣ #2") && text().includes("[z] fold"), "expanded");
	const pic = picture(expanded, cell.y)!;
	await t.mockMouse.click(pic.x, pic.y);
	await t.renderOnce();
	assert.deepEqual(opened, []);
	assert.ok(!text().includes("[▣ #2"), "clicking the attachment leaves it expanded");
	const foldRow = text()
		.split("\n")
		.findIndex((line, row) => row >= cell.y && line.includes("[z] fold"));
	assert.ok(foldRow >= 0, "expected [z] fold action row");
	const foldCol = text().split("\n")[foldRow]!.indexOf("[z] fold");
	await t.mockMouse.click(foldCol + 1, foldRow);
	await frame(() => text().includes("[▣ #2"), "folded");
	await type("/fold all");
	await frame(f => !picture(f), "all folded");
	await type("/unfold attachments");
	await frame(f => !!picture(f), "attachments unfolded");
	await type("/fold 9");
	await frame(() => text().includes("usage: /fold [all|attachments|tools|work]"), "numbers are no longer accepted");
	const files = () => fs.readdirSync(path.join(dir, "attachments"));
	const before = files();
	await type("/attach #1");
	assert.equal(ui.pending[0], a);
	assert.deepEqual(files(), before);
	await type("again");
	await frame(() => ui.views.length === 3, "reuse");
	assert.equal(ui.views[2]?.number, 1);
	for (const key of ["j", "k"]) {
		t.mockInput.pressKey("x", { ctrl: true });
		t.mockInput.pressKey(key);
		await t.renderOnce();
		assert.doesNotMatch(text(), /selected/, `C-x ${key} leaves focus in the composer`);
	}
	transcriptKey(t, "p");
	await frame(() => text().includes("#1 selected"), "latest");
	transcriptKey(t, "p");
	await frame(() => text().includes("#2 selected"), "previous");
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => text().includes("#1 selected"), "arrows move too");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("#2 selected"), "back");
	t.mockInput.pressKey("z");
	t.mockInput.pressKey("a");
	await frame(() => text().includes("[▣ #2") && ui.pending[0] === b, "folded and attached");
	t.mockInput.pressEscape();
	await frame(() => text().includes("Alt-n/p select"), "normal mode");
	transcriptKey(t, "n");
	await frame(() => text().includes("#1 selected"), "Alt-n starts at the oldest");
	t.mockInput.pressKey("x");
	await frame(() => text().includes("[▣ b.png]x") && text().includes("Alt-n/p select"), "typed in input");
});

/** The text of a child result, as the parent pane receives it. */
async function delivery(
	childId: string,
	answer: string,
	more: { status?: "done" | "cancelled"; reason?: string; interrupted?: boolean; task?: string } = {},
): Promise<string> {
	const { deliveryText } = await import("@/parent.ts");
	return await Effect.runPromise(
		deliveryText(more.task ?? "check UI", "codex", childId, {
			childId,
			agent: "codex",
			model: null,
			finishedAt: new Date().toISOString(),
			launch: 1,
			status: more.status ?? "done",
			answer,
			reason: more.reason ?? null,
			interrupted: more.interrupted ?? false,
		}),
	);
}

/** The `▸`/`▾` arrow of the row that contains `label`. */
function arrowOf(frame: CapturedFrame, label: string): Cell {
	const lines = frame.lines.map(l => l.spans.map(s => s.text).join(""));
	const y = lines.findIndex(line => line.includes(label));
	const arrow = cells(frame).find(c => c.y === y && (c.ch === "▸" || c.ch === "▾"));
	if (!arrow) throw new Error(`no disclosure row with ${label}:\n${lines.join("\n")}`);
	return arrow;
}

test("child results collapse to a status row; model and saved transcript keep the full delivery", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "delivery-"));
	const body = await delivery("c-1", "looks good\nsecond line");
	const file = path.join(dir, "transcript.jsonl");
	fs.writeFileSync(file, JSON.stringify({ kind: "pirex", at: new Date().toISOString(), text: body }) + "\n");
	const { conversation, frame, text, type, session } = await open(dir, { replay: true });
	const a = conversation.attachBytes(redOverBlue(8, 4), "image.png", "agent");
	conversation.send(body, "pirex", [a], { from: "c-1", agent: "codex" });
	await frame(() => text().includes("▣ 1"), "live reply row");
	assert.equal(text().match(/c-1 codex · \d\d:\d\d/g)?.length, 2, "replayed and live replies share the child's header");
	assert.equal(text().match(/▸ ✓ finished · check UI · 2 lines/g)?.length, 2);
	assert.doesNotMatch(text(), /looks good|second line|from c-1|task: check UI/, "bodies and pictures stay folded");
	assert.match(
		session.sent[0]?.text ?? "",
		/Its final message:\nlooks good\nsecond line$/,
		"the model gets everything",
	);
	assert.equal(session.sent[0]?.attachments.length, 1);
	const saved = readTranscript(file);
	assert.equal(saved[1]?.from, "c-1");
	assert.equal(saved[1]?.text, body, "the saved history keeps everything");
	assert.equal(saved[1]?.attachments?.length, 1);
	await type("/find good");
	await frame(() => /pirex +.*looks good/.test(text()), "search reaches folded replies");
	assert.equal(session.sent.length, 1);
});

test("each child result opens on click and keeps the person's choice through new entries and redraws", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "reply-choice-"));
	const { t, conversation, frame, text, type } = await open(dir);
	conversation.send(await delivery("c-1", "FIRST answer"), "pirex", [], { from: "c-1", agent: "codex" });
	conversation.send(await delivery("c-1", "SECOND answer", { task: "fix tests" }), "pirex", [], {
		from: "c-1",
		agent: "codex",
	});
	let screen = await frame(() => text().includes("fix tests"), "two rows");
	await t.mockMouse.click(arrowOf(screen, "check UI").x, arrowOf(screen, "check UI").y);
	screen = await frame(() => text().includes("FIRST answer"), "first opened");
	assert.match(
		text(),
		/▾ ✓ finished · check UI[\s\S]*task: check UI[\s\S]*FIRST answer[\s\S]*▸ ✓ finished · fix tests/,
	);
	assert.doesNotMatch(text(), /SECOND answer/, "replies open independently");

	conversation.send(
		await delivery("c-2", "THIRD answer", { status: "cancelled", reason: "stopped by user", interrupted: true }),
		"pirex",
		[],
		{ from: "c-2", agent: "codex" },
	);
	conversation.record({ kind: "tool", name: "Read", id: "r", text: "file.ts" });
	conversation.record({ kind: "tool-done", id: "r", ok: true as const });
	await type("/unfold");
	await frame(() => text().includes("▸ ✗ cancelled · check UI · ⚠ · 1 line"), "a new, cancelled reply");
	t.resize(70, 40);
	screen = await frame(() => text().includes("▾ ✓ Read"), "tools expanded after a resize");
	assert.match(text(), /FIRST answer/, "the opened reply stays open");
	assert.doesNotMatch(text(), /SECOND answer|THIRD answer|stopped by user/, "the others stay closed");

	await t.mockMouse.click(arrowOf(screen, "cancelled").x, arrowOf(screen, "cancelled").y);
	screen = await frame(() => text().includes("THIRD answer"), "third opened");
	assert.match(
		text(),
		/ended cancelled \(stopped by user\)[\s\S]*Warning: its worker stopped mid-task[\s\S]*THIRD answer/,
	);
	await t.mockMouse.click(arrowOf(screen, "check UI · 1 line").x, arrowOf(screen, "check UI · 1 line").y);
	await frame(() => !text().includes("FIRST answer"), "first closed again");
	assert.match(text(), /THIRD answer/);
	await type("/fold");
	await frame(() => text().includes("▸ ⚙ Working") && !text().includes("✓ Read"), "work collapsed");
	assert.match(text(), /THIRD answer/, "/fold leaves replies open");
});

test("j/k moves between child results; reaching a picture opens its reply; legacy replies fold", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "reply-media-"));
	const { t, conversation, frame, text, type } = await open(dir);
	conversation.send("[Pirex] an older result format\nwith BODY text", "pirex", [], { from: "c-9", agent: "claude" });
	const a = conversation.attachBytes(redOverBlue(8, 4), "image.png", "agent");
	const b = conversation.attachBytes(redOverBlue(8, 4), "other.png", "agent");
	conversation.send(await delivery("c-1", "with pictures"), "pirex", [a], { from: "c-1", agent: "codex" });
	conversation.send(await delivery("c-2", "more pictures"), "pirex", [b], { from: "c-2", agent: "codex" });
	await frame(
		() => text().includes("▸ ● report · [Pirex] an older result format") && text().match(/▣ 1/g)?.length === 2,
		"rows",
	);
	assert.doesNotMatch(text(), /BODY|from c-1|from c-2/);
	const select = async (key: "n" | "p", shows: string): Promise<void> => {
		transcriptKey(t, key);
		await frame(() => text().includes(shows), shows);
	};
	await select("n", "c-9 result selected · j/k move · z open/close");
	await select("n", "c-1 result selected");
	await select("n", "c-2 result selected");
	t.mockInput.pressKey("j");
	await t.renderOnce();
	assert.match(text(), /c-2 result selected/, "j stops at the last visible result");
	await select("n", "c-9 result selected");
	await select("p", "c-2 result selected");
	assert.doesNotMatch(text(), /more pictures|from c-2/);
	t.mockInput.pressKey("z");
	await frame(
		() => text().includes("▾ ✓ finished · check UI · 1 line · ▣ 1") && text().includes("more pictures"),
		"z opens it",
	);
	await select("n", "#2 selected");
	assert.match(text(), /from c-2/);
	t.mockInput.pressEscape();
	await frame(() => !text().includes("selected"), "back at the composer");
	await type("/unfold");
	await frame(() => text().includes("with pictures") && text().includes("from c-1"), "/unfold opens the reply");
	assert.doesNotMatch(text(), /BODY/);
	await select("p", "#2 selected");
	await select("p", "c-2 result selected");
	await select("p", "#1 selected");
	await select("p", "c-1 result selected");
	t.mockInput.pressKey(" ");
	await frame(() => !text().includes("with pictures"), "Space closes it");
	await select("p", "c-9 result selected");
	t.mockInput.pressKey(" ");
	await frame(() => text().includes("BODY"), "the legacy reply opens");
});

test("live images renumber the tray, and usage reports stay local", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tray-number-"));
	fs.writeFileSync(path.join(dir, "file.md"), "review");
	const first = Promise.withResolvers<void>();
	let reads = 0;
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("no model lookup expected")),
		usage: () =>
			Effect.gen(function* () {
				if (++reads === 1) yield* fromPromise(() => first.promise);
				return [
					{ label: "Codex", limits: [{ window: "5h", used: reads * 20, reset: 1800000000 }] },
					{ label: "Claude Code", limits: [], note: "Usage query timed out" },
				];
			}),
	};
	const { t, session, conversation, ui, type, frame, text } = await open(dir, { models });
	await type("/attach file.md");
	await frame(() => text().includes("#1 file.md"), "first pending");
	const a = conversation.attachBytes(redOverBlue(16, 8), "from-agent.png", "agent");
	conversation.record({ kind: "media", attachments: [a] });
	await frame(() => text().includes("#1 from-agent.png") && text().includes("#2 file.md"), "new number");
	await type("/detach #2");
	assert.equal(ui.pending.length, 0);
	session.limits = [{ window: "5h", used: 91, reset: 1800000000 }];
	ui.refresh();
	await type("/usage");
	await frame(() => text().includes("Checking usage…") && !text().includes("% left"), "query spinner");
	const bodyRows = () => {
		const lines = text().split("\n");
		return (
			lines.findIndex(line => line.includes("╭─ message")) - lines.findIndex(line => line.includes("Account usage")) - 1
		);
	};
	assert.equal(bodyRows(), 1);
	first.resolve();
	await frame(
		() => text().includes("5h 91%") && text().includes("80% left  Resets") && !text().includes("Checking usage"),
		"fresh account usage",
	);
	assert.match(text(), /Usage query timed out/);
	assert.equal(bodyRows(), 4);
	assert.ok(!text().includes("↑↓ scroll"));
	t.resize(70, 40);
	await frame(() => /80% left *\n +Resets/.test(text()), "resize the open picker");
	await frame(() => bodyRows() === 5, "compact reset row");
	t.resize(100, 40);
	await frame(() => bodyRows() === 4, "remove compact reset row");
	t.resize(70, 40);
	t.mockInput.pressEscape();
	await frame(
		() => !text().includes("% left") && !text().includes("Usage query timed out"),
		"dismiss without scrollback",
	);
	await type("/usage");
	await frame(() => /60% left *\n +Resets/.test(text()), "second fresh query in compact layout");
	assert.equal(reads, 2);
	assert.deepEqual(session.sent, []);
});

test("/usage cancels dismissed checks and scrolls long reports inside the picker", async () => {
	const first = Promise.withResolvers<void>();
	let cancelled: boolean | undefined;
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("no model lookup expected")),
		usage: () =>
			Effect.gen(function* () {
				if (cancelled === undefined) {
					cancelled = false;
					yield* fromPromise(() => first.promise).pipe(
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								cancelled = true;
							}),
						),
					);
					return [{ label: "Stale report", limits: [] }];
				}
				return Array.from({ length: 8 }, (_, i) => ({ label: "Provider " + i, limits: [] }));
			}),
	};
	const { t, frame, type, text } = await open(fs.mkdtempSync(path.join(tmp, "usage-scroll-")), { models, height: 16 });
	await type("/usage");
	await frame(() => text().includes("Checking usage"), "pending query");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Checking usage"), "query cancelled");
	assert.ok(cancelled);
	await type("/usage");
	await frame(() => text().includes("Provider 0"), "new query");
	assert.ok(!text().includes("Provider 7"));
	await frame(() => text().includes("↑↓ scroll"), "scroll hint for overflowing reports");
	first.resolve();
	for (let i = 0; i < 16; i++) t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => text().includes("Provider 7"), "scroll to last report");
	assert.ok(!text().includes("Stale report"));
	t.mockInput.pressEnter();
	await frame(() => !text().includes("Provider 7"), "close reports");
});

test.each([48, 100])("/usage shows model scopes, remaining quota and reset times at %i columns", async width => {
	const dir = fs.mkdtempSync(path.join(tmp, "usage-"));
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("no model lookup expected")),
		usage: () =>
			Effect.succeed([
				{
					label: "Antigravity",
					limits: [
						{ window: "Gemini · Week", used: 17, reset: Math.floor(Date.now() / 1000) + 3590 },
						{ window: "Claude and GPT · 5h", used: 100 },
					],
				},
			]),
	};
	const { type, frame, text } = await open(dir, { width, models });
	await type("/usage");
	await frame(() => text().includes("0% left"), "the account usage report");
	assert.match(text(), /Antigravity/);
	if (width === 48) {
		assert.match(text(), /Gemini · Week  █{8}░{2} +83% left *\n +Resets [^\n]+ · in 1h 0m/);
		assert.match(text(), /Claude and GPT · 5h  ░{10} +0% left/);
	} else {
		assert.match(text(), /Gemini · Week +█{13}░{3} +83% left  Resets [^\n]+ · in 1h 0m/);
		assert.match(text(), /Claude and GPT · 5h  ░{16} +0% left/);
	}
});

test("tool rows collapse arguments, output and results without hiding status or stealing input", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tools-"));
	const { t, conversation, type, text, frame } = await open(dir);
	conversation.record({ kind: "tool", name: "Read", id: "a", text: "source.ts" });
	conversation.record({ kind: "tool", name: "Bash", id: "b", text: "npm run build" });
	conversation.record({ kind: "tool-done", id: "a", ok: true as const, text: "file contents" });
	conversation.record({ kind: "tool-done", id: "b", ok: false as const, text: "compiler failed" });
	for (let i = 0; i < 5; i++) {
		conversation.record({ kind: "tool", name: "Edit" + i, id: "e" + i });
		conversation.record({ kind: "tool-done", id: "e" + i, ok: true as const });
	}
	conversation.record({ kind: "idle", status: "failed", text: "broken build" });
	const folded = await frame(() => text().includes("▸ ✗ Work · 7 calls · 1 failed (Bash)"), "failed work");
	assert.match(text(), /✗ work failed: broken build/);
	assert.doesNotMatch(text(), /Read|Edit/);
	const work = arrowOf(folded, "✗ Work");
	await t.mockMouse.click(work.x, work.y);
	const initial = await frame(() => text().includes("▸ ✗ 7 tool calls · 1 failed"), "one summary");
	assert.doesNotMatch(text(), /source.ts|npm run|compiler failed|file contents/);
	const arrow = cells(initial).find(c => c.ch === "▸")!;
	await t.mockMouse.click(arrow.x, arrow.y);
	const list = await frame(() => text().includes("▸ ✗ Bash"), "individual rows");
	assert.equal(
		text()
			.split("\n")
			.filter(line => line.includes("▸")).length,
		7,
	);
	assert.match(text(), /▾ 7 ▸ ✓ Read/);
	assert.doesNotMatch(text(), /source.ts|npm run|compiler failed|file contents/);
	const read = cells(list).find(c => c.ch === "▸")!;
	await t.mockMouse.click(read.x, read.y);
	await frame(() => text().includes("source.ts") && text().includes("file contents"), "expanded call");
	assert.doesNotMatch(text(), /compiler failed/);
	await t.mockMouse.click(arrow.x, arrow.y);
	await frame(() => text().includes("7 tool calls") && !text().includes("source.ts"), "closed list");
	await type("/unfold all");
	await frame(() => text().includes("compiler failed"), "all tools");
	await type("/fold all");
	await frame(() => text().includes("▸ ✗ Work · 7 calls") && !text().includes("source.ts"), "collapsed again");
});

test("streamed tool output buffers and truncates each call independently", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "stream-"));
	const { session, conversation, type, text, frame } = await open(dir);
	await type("/unfold");
	conversation.record({ kind: "tool", name: "Read", id: "a" });
	conversation.record({ kind: "tool", name: "Build", id: "b" });
	session.toolOutput("a", "par");
	session.toolOutput("b", "step\n".repeat(12) + "overflow");
	session.toolOutput("a", "tial\nlast");
	await frame(() => text().includes("partial") && text().includes("step"), "complete lines");
	assert.doesNotMatch(text(), /last|overflow|│ …/);
	session.toolOutput("b", "\nextra\n");
	conversation.record({ kind: "tool-done", id: "b" });
	conversation.record({ kind: "tool-done", id: "a", text: "finished" });
	await frame(() => text().includes("finished"), "flushed output");
	assert.match(text(), /partial.*last.*finished.*Build/s);
	assert.equal(text().match(/│ step/g)?.length, 12);
	assert.equal(text().match(/│ …/g)?.length, 1);
	assert.doesNotMatch(text(), /overflow|extra/);
});

test("scrollback remains accessible without a scrollbar", async () => {
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "scroll-")), {
		height: 15,
		width: 50,
	});
	for (let i = 0; i < 30; i++) conversation.record({ kind: "message", text: "row " + i });
	await frame(() => text().includes("row 29"), "last row");
	assert.doesNotMatch(text(), /row 10/);
	assert.ok(
		text()
			.split("\n")
			.slice(2, 11)
			.every(row => !row[49]?.trim()),
	);
	t.mockInput.pressKey("\x1b[5~");
	await frame(() => !text().includes("row 29"), "page up");
	t.mockInput.pressKey("\x1b[6~");
	await frame(() => text().includes("row 29"), "page down");
});

async function openKeymaps(draft = "my draft") {
	const chat = await open(fs.mkdtempSync(path.join(tmp, "keymaps-")), {
		models: {
			providers: () => [{ id: "fake", label: "Fake", current: true }],
			listModels: () => Effect.succeed([]),
			open: provider =>
				Effect.succeed({
					provider,
					context: "new" as const,
					handoff: undefined,
					models: [{ id: "large", label: "Large" }],
					close: Effect.void,
					select: () => Effect.succeed("applied" as const),
				}),
			newSession: () => Effect.void,
		},
		history: {
			threads: () => [],
			open: () => Effect.fail(new Error("unexpected thread switch")),
		},
		lineage: {
			runId: "test-run",
			current: "parent",
			snapshot: () => [],
			refresh: () => Effect.succeed([]),
			activate: () => Effect.succeed({ action: "current" as const }),
		},
	});
	const keys = chat.t.mockInput;
	await keys.typeText(draft);
	return { ...chat, keys, prefix: () => keys.pressKey("x", { ctrl: true }) };
}

test("leader cancellation and invalid continuations leave the draft intact", async () => {
	const { t, keys, prefix, ui, session } = await openKeymaps();
	prefix();
	keys.pressKey("t");
	keys.pressKey("g", { ctrl: true });
	keys.pressKey("r");
	assert.equal(ui.draftText, "my draftr");
	prefix();
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEscape();
	keys.pressKey("m");
	assert.equal(ui.draftText, "my draftrm");
	prefix();
	keys.pressKey("q");
	assert.equal(ui.draftText, "my draftrm");
	assert.deepEqual(session.sent, []);
});

test("Ctrl-B and Ctrl-F move within the draft without invoking commands", async () => {
	const { keys, ui } = await openKeymaps();
	keys.pressKey("b", { ctrl: true });
	keys.pressKey("!");
	keys.pressKey("f", { ctrl: true });
	keys.pressKey("?");
	assert.equal(ui.draftText, "my draf!t?");
});

test("Ctrl-P and Ctrl-N edit a multiline draft even when Alt-N can select work", async () => {
	const { t, keys, ui, conversation } = await openKeymaps("abc");
	conversation.record({ kind: "tool", id: "edit", name: "Read", text: "src/app.ts" });
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEnter({ shift: true });
	await keys.typeText("xyz");
	keys.pressKey("p", { ctrl: true });
	keys.pressKey("!");
	keys.pressKey("n", { ctrl: true });
	keys.pressKey("?");
	assert.equal(ui.draftText, "abc!\nxyz?");
});

test("which-key wraps upward and accepts a nested shortcut immediately after a stacked question", async () => {
	const { t, keys, prefix, text, ui, conversation } = await openKeymaps();
	prefix();
	keys.pressKey("ARROW_UP");
	keys.pressEnter();
	conversation.record({
		kind: "message",
		text: "Choose",
		questions: [{ title: "Which?", options: ["One", "Two"] }],
	});
	await t.renderOnce();
	assert.match(text(), /› One/);
	keys.pressKey("r");
	await t.renderOnce();
	assert.match(text(), /│ r/);
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEscape();
	keys.pressKey("r");
	await t.renderOnce();
	assert.match(text(), /Resume a thread/);
	assert.equal(ui.draftText, "my draft");
});

test("C-x commands work before hints appear and each picker owns subsequent keys", async () => {
	const { keys, prefix, frame, text, ui, session } = await openKeymaps();
	prefix();
	keys.pressKey("m");
	await frame(() => text().includes("Switch Model"), "model picker");
	prefix();
	keys.pressKey("l");
	await frame(() => text().includes("Search: l"), "model search");
	assert.match(text(), /Switch Model/);
	keys.pressEscape();
	await frame(() => !text().includes("Switch Model"), "model picker closed");

	prefix();
	keys.pressKey("l");
	await frame(() => text().includes("run test-run"), "lineage picker");
	prefix();
	keys.pressKey("m");
	await frame(() => text().includes("run test-run"), "lineage still active");
	assert.doesNotMatch(text(), /Switch Model/);
	keys.pressEscape();
	await frame(() => !text().includes("run test-run"), "lineage picker closed");

	prefix();
	keys.pressKey("t");
	keys.pressKey("r");
	await frame(() => text().includes("Resume a thread"), "thread picker");
	prefix();
	keys.pressKey("m");
	await frame(() => text().includes("Search: m"), "thread search");
	assert.match(text(), /Resume a thread/);
	keys.pressEscape();
	await frame(() => !text().includes("Resume a thread"), "thread picker closed");
	assert.equal(ui.draftText, "my draft");

	prefix();
	keys.pressKey("t");
	keys.pressKey("n");
	await frame(() => text().includes("new session · fresh context"), "new thread");
	assert.equal(ui.draftText, "my draft");
	keys.pressEnter();
	assert.deepEqual(session.sent, [{ text: "my draft", attachments: [] }]);
});

test("which-key waits 350 ms per prefix and arrows and Enter select a nested command", async () => {
	const { t, keys, prefix, text, ui, session } = await openKeymaps();
	jest.useFakeTimers();
	try {
		keys.pressKey("x", { meta: true });
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model/);
		prefix();
		jest.advanceTimersByTime(349);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model/);
		jest.advanceTimersByTime(1);
		await t.renderOnce();
		assert.match(text(), /> +m +Choose model/);
		assert.match(text(), /C-x +1\/4/);
		assert.match(text(), /l +Show lineage/);
		assert.match(text(), /p +Pick transcript item/);
		assert.match(text(), /t +Threads/);
		assert.match(text(), /my draft/);

		keys.pressKey("t");
		keys.pressBackspace();
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.match(text(), /C-x +1\/4/);
		keys.pressBackspace();
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model|is undefined/);
		assert.match(text(), /my draft/);
		prefix();
		jest.advanceTimersByTime(350);

		keys.pressKey("ARROW_DOWN");
		await t.renderOnce();
		assert.match(text(), /> +l +Show lineage/);
		keys.pressKey("ARROW_UP");
		await t.renderOnce();
		assert.match(text(), /> +m +Choose model/);
		keys.pressKey("ARROW_UP");
		keys.pressEnter();
		jest.advanceTimersByTime(349);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model|New thread/);
		jest.advanceTimersByTime(1);
		await t.renderOnce();
		assert.match(text(), /C-x t/);
		assert.match(text(), /> +n +New thread/);
		assert.match(text(), /r +Resume thread/);
		assert.match(text(), /Open a saved conversation/);
		assert.doesNotMatch(text(), /Choose model|Show lineage/);
		t.resize(32, 40);
		await t.renderOnce();
		assert.match(text(), /r +Resume thread/);
		assert.doesNotMatch(text(), /Open a saved/);
		keys.pressKey("ARROW_DOWN");
		keys.pressEnter();
		await t.renderOnce();
		assert.match(text(), /Resume a thread.*C-x t.*> +r +Resume thread/s);
		keys.pressKey("n");
		await t.renderOnce();
		assert.match(text(), /Search: n/);
		assert.doesNotMatch(text(), /new session/);
		keys.pressEscape();
		jest.advanceTimersByTime(50);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Resume a thread/);
		assert.match(text(), /C-x t.*> +r +Resume thread/s);
		assert.equal(ui.draftText, "my draft");
		assert.deepEqual(session.sent, []);
	} finally {
		jest.useRealTimers();
	}
});

test("model picker edits the search with OpenTUI bindings and restores composer focus on Ctrl-C", async () => {
	const { t, keys, prefix, text, ui, session } = await openKeymaps();
	prefix();
	keys.pressKey("m");
	t.renderer.keyInput.processPaste(new TextEncoder().encode("xarge bogus"));
	await t.renderOnce();
	assert.match(text(), /Search: xarge bogus.*No matches/s);
	keys.pressKey("w", { ctrl: true });
	keys.pressKey("a", { ctrl: true });
	keys.pressKey("d", { ctrl: true });
	keys.pressKey("l");
	await t.renderOnce();
	assert.match(text(), /Search: large.*> Large/s);
	keys.pressKey("e", { ctrl: true });
	keys.pressKey("u", { ctrl: true });
	keys.pressKey("f");
	await t.renderOnce();
	assert.match(text(), /Search: f +\n/);
	assert.equal(ui.draftText, "my draft");
	keys.pressKey("c", { ctrl: true });
	keys.pressKey("!");
	await t.renderOnce();
	assert.doesNotMatch(text(), /Switch Model/);
	assert.equal(ui.draftText, "my draft!");
	assert.deepEqual(session.sent, []);
});

test("model picker cycles effort with Ctrl-B and Ctrl-F while keeping Ctrl-K for search editing", async () => {
	const { t, type, text, frame } = await open(fs.mkdtempSync(path.join(tmp, "model-edit-")), {
		models: {
			providers: () => [{ id: "fake", label: "Fake" }],
			listModels: () => Effect.succeed([]),
			open: provider =>
				Effect.succeed({
					provider,
					context: "active" as const,
					handoff: undefined,
					models: [
						{ id: "one", label: "One" },
						{ id: "two", label: "Two", efforts: ["low", "high"], defaultEffort: "low" },
					],
					close: Effect.void,
					select: () => Effect.succeed("applied" as const),
				}),
		},
	});
	await type("/model");
	await frame(() => text().includes("Two"), "models loaded");
	const keys = t.mockInput;
	await keys.typeText("fake");
	keys.pressKey("n", { ctrl: true });
	keys.pressKey("b", { ctrl: true });
	await t.renderOnce();
	assert.match(text(), /Search: fake +\n.*> Two.*●─+●/s);
	keys.pressKey("f", { ctrl: true });
	await t.renderOnce();
	assert.match(text(), /Search: fake +\n.*> Two.*●─+○/s);
	keys.pressKey("a", { ctrl: true });
	keys.pressKey("k", { ctrl: true });
	await t.renderOnce();
	assert.match(text(), /Search: +\n/);
});

test("a stacked question returns focus to the model search at its previous cursor", async () => {
	const { t, keys, prefix, frame, text, ui, conversation } = await openKeymaps();
	prefix();
	await frame(() => text().includes("Choose model"), "which-key");
	keys.pressKey("m");
	await keys.typeText("arge");
	keys.pressKey("a", { ctrl: true });
	conversation.record({
		kind: "message",
		text: "Choose",
		questions: [{ title: "Which?", options: ["One", "Two"] }],
	});
	keys.pressKey("z");
	await t.renderOnce();
	assert.match(text(), /│ z/);
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEscape();
	keys.pressKey("l");
	await t.renderOnce();
	assert.match(text(), /Search: large.*> Large/s);
	assert.equal(ui.draftText, "my draft");
});

test("Escape from the model picker restores the highlighted which-key command and draft", async () => {
	const { t, keys, prefix, frame, text, ui, session } = await openKeymaps();
	prefix();
	await frame(() => text().includes("Choose model"), "which-key");
	keys.pressKey("ARROW_DOWN");
	await t.renderOnce();
	assert.match(text(), /> +l +Show lineage/);
	keys.pressKey("m");
	keys.pressKey("t");
	await t.renderOnce();
	assert.match(text(), /Switch Model.*Search: t.*> +l +Show lineage/s);
	const lines = text().split("\n");
	const row = lines.findIndex(line => line.includes("Show lineage"));
	await t.mockMouse.click(lines[row]!.indexOf("Show lineage"), row, undefined, { delayMs: 0 });
	await t.renderOnce();
	assert.match(text(), /Switch Model.*Search: t.*> +l +Show lineage/s);
	assert.doesNotMatch(text(), /run test-run/);
	keys.pressEscape();
	await frame(() => !text().includes("Switch Model"), "model closed");
	await t.renderOnce();
	assert.doesNotMatch(text(), /Switch Model|Search: t/);
	assert.match(text(), /C-x +2\/4.*> +l +Show lineage/s);
	keys.pressEnter();
	await t.renderOnce();
	assert.match(text(), /run test-run/);
	assert.equal(ui.draftText, "my draft");
	assert.deepEqual(session.sent, []);
});

test("which-key resets on blur and yields to an approval without losing the draft", async () => {
	const { t, keys, prefix, text, ui, session } = await openKeymaps();
	jest.useFakeTimers();
	try {
		prefix();
		t.renderer.emit("blur");
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model/);
		t.renderer.emit("focus");
		keys.pressKey("m");
		assert.equal(ui.draftText, "my draftm");

		prefix();
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.match(text(), /Choose model/);
		Effect.runFork(session.ask("run tests"));
		await t.renderOnce();
		assert.match(text(), /Approve\? +run tests.*y +Allow.*n +Deny.*Choose model/s);
		prefix();
		keys.pressKey("m");
		await t.renderOnce();
		assert.doesNotMatch(text(), /Switch Model/);
		keys.pressBackspace();
		keys.pressKey("n");
		assert.deepEqual(session.answers, []);
		keys.pressEnter();
		await t.renderOnce();
		assert.deepEqual(session.answers, [false]);
		assert.doesNotMatch(text(), /Approve\?/);
		assert.match(text(), /> +m +Choose model/);
		assert.equal(ui.draftText, "my draftm");
	} finally {
		jest.useRealTimers();
	}
});

test("queued approvals own Enter and navigation above a nested which-key selection", async () => {
	const { t, keys, prefix, text, ui, session } = await openKeymaps("y");
	jest.useFakeTimers();
	try {
		prefix();
		keys.pressKey("t");
		jest.advanceTimersByTime(350);
		keys.pressKey("ARROW_DOWN");
		await t.renderOnce();
		assert.match(text(), /C-x t.*> +r +Resume thread/s);

		Effect.runFork(session.ask("run tests"));
		Effect.runFork(session.ask("write file"));
		await t.renderOnce();
		assert.match(text(), /Approve\? +run tests.*C-x t.*> +r +Resume thread/s);
		keys.pressEnter();
		keys.pressKey("r");
		await t.renderOnce();
		assert.deepEqual(session.answers, [], "Enter meant for which-key must not submit the existing y draft");
		assert.doesNotMatch(text(), /Resume a thread/);

		keys.pressBackspace();
		keys.pressKey("ARROW_DOWN");
		keys.pressEnter();
		await t.renderOnce();
		assert.deepEqual(session.answers, [], "Down and Enter meant for which-key must not approve");
		assert.match(text(), /> +r +Resume thread/);
		keys.pressKey("y");
		assert.deepEqual(session.answers, [], "y requires confirmation");
		keys.pressEnter();
		await t.renderOnce();
		assert.deepEqual(session.answers, [true]);
		assert.match(text(), /Approve\? +write file.*> +r +Resume thread/s);
		keys.pressEnter();
		assert.deepEqual(session.answers, [true], "the next approval must not inherit the previous answer");
		keys.pressKey("n");
		keys.pressEnter();
		await t.renderOnce();
		assert.deepEqual(session.answers, [true, false]);
		assert.doesNotMatch(text(), /Approve\?/);
		assert.match(text(), /C-x t.*> +r +Resume thread/s);
		assert.equal(ui.draftText, "y");
		keys.pressEnter();
		await t.renderOnce();
		assert.match(text(), /Resume a thread/);
		assert.deepEqual(session.sent, []);
	} finally {
		jest.useRealTimers();
	}
});

test("a question above which-key owns arrows and Escape, then restores the selection and draft", async () => {
	const { t, keys, prefix, text, ui, session, conversation } = await openKeymaps();
	const { renderer } = t;
	const composer = renderer.currentFocusedRenderable;
	assert.ok(composer instanceof ComposerInput);
	function composers(node: Renderable): ComposerInput[] {
		return node instanceof ComposerInput ? [node] : node.getChildren().flatMap(composers);
	}
	const mounted = composers(renderer.root);
	assert.equal(mounted.length, 3);
	composer.moveCursorLeft();
	const cursor = composer.cursorIndex;
	jest.useFakeTimers();
	try {
		prefix();
		jest.advanceTimersByTime(350);
		keys.pressKey("ARROW_DOWN");
		await t.renderOnce();
		assert.match(text(), /> +l +Show lineage/);
		conversation.record({
			kind: "message",
			text: "Pick one",
			questions: [{ title: "Which?", options: ["Red", "Blue"] }],
		});
		await t.renderOnce();
		assert.match(text(), /› Red.*> +l +Show lineage/s);
		const questionComposer = renderer.currentFocusedRenderable;
		assert.ok(questionComposer instanceof ComposerInput && questionComposer !== composer);

		const approval = Effect.runPromise(session.ask("run tests"));
		assert.ok(mounted.includes(renderer.currentFocusedRenderable as ComposerInput));
		assert.notEqual(renderer.currentFocusedRenderable, questionComposer);
		assert.notEqual(renderer.currentFocusedRenderable, composer);
		keys.pressKey("n");
		keys.pressEnter();
		assert.equal(await approval, false);
		assert.equal(renderer.currentFocusedRenderable, questionComposer);

		keys.pressKey("ARROW_DOWN");
		await t.renderOnce();
		assert.match(text(), /› Blue.*> +l +Show lineage/s);
		keys.pressEscape();
		jest.advanceTimersByTime(50);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Esc dismiss/);
		assert.match(text(), /C-x +2\/4.*> +l +Show lineage/s);
		assert.equal(renderer.currentFocusedRenderable, composer);
		assert.deepEqual(composers(renderer.root), mounted);
		assert.equal(composer.cursorIndex, cursor);
		assert.equal(ui.draftText, "my draft");
		assert.equal(composer.undo(), true);
		assert.notEqual(ui.draftText, "my draft");
		assert.equal(composer.redo(), true);
		assert.equal(ui.draftText, "my draft");
		assert.deepEqual(session.sent, []);
	} finally {
		jest.useRealTimers();
	}
});

test("which-key cancels stale hints, consumes invalid strokes and returns typing to the draft", async () => {
	const { t, keys, prefix, text, ui } = await openKeymaps();
	jest.useFakeTimers();
	try {
		prefix();
		jest.advanceTimersByTime(200);
		keys.pressKey("t");
		jest.advanceTimersByTime(150);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model|New thread/);
		keys.pressEscape();
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model|New thread|undefined/);
		keys.pressKey("n");
		assert.equal(ui.draftText, "my draftn");

		prefix();
		jest.advanceTimersByTime(350);
		await t.renderOnce();
		assert.match(text(), /Choose model/);
		keys.pressKey("g", { ctrl: true });
		await t.renderOnce();
		assert.doesNotMatch(text(), /Choose model|undefined/);
		keys.pressKey("m");
		assert.equal(ui.draftText, "my draftnm");

		prefix();
		keys.pressKey("t");
		keys.pressKey("q");
		await t.renderOnce();
		assert.match(text(), /C-x t q is undefined/);
		keys.pressKey("r");
		assert.equal(ui.draftText, "my draftnmr");
		jest.advanceTimersByTime(5000);
		await t.renderOnce();
		assert.doesNotMatch(text(), /undefined|Choose model|New thread/);
	} finally {
		jest.useRealTimers();
	}
});

test("/new blocks sends during startup and clears scrollback and the tray on success", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "new-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	let ready!: () => void;
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("unexpected picker")),
		newSession: () =>
			Effect.callback<void>(resume => {
				ready = () => resume(Effect.void);
			}),
	};
	const { t, frame, type, text, ui, session, conversation } = await open(dir, { models });
	await type("old message");
	session.reply("old reply");
	conversation.record({ kind: "message", text: "Old question", questions: [{ title: "Continue?", options: null }] });
	await type("/attach notes.md");
	await type("/new");
	await frame(() => text().includes("starting a new session"), "startup");
	await type("new message");
	assert.equal(session.sent.length, 1);
	assert.equal(ui.pending.length, 1);
	ready();
	await frame(() => text().includes("new session · fresh context"), "new context divider");
	assert.doesNotMatch(text(), /old reply/);
	assert.doesNotMatch(text(), /Esc dismiss/);
	assert.equal(ui.pending.length, 0);
	t.mockInput.pressEnter();
	assert.deepEqual(session.sent[1], { text: "new message", attachments: [] });
});

test("/new reports when the pane cannot start sessions", async () => {
	const { frame, type, text, session } = await open(fs.mkdtempSync(path.join(tmp, "unavailable-")));
	await type("/new");
	await frame(() => text().includes("unavailable in this pane"), "unavailable command");
	assert.equal(session.sent.length, 0);
});

test("/clear removes rendered messages and attachments but keeps the saved transcript", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "clear-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("unexpected picker")),
		newSession: () => Effect.void,
	};
	const { frame, type, text, ui, session, transcript } = await open(dir, { models });
	await type("/attach notes.md");
	await type("old message");
	session.reply("old reply");
	await frame(() => text().includes("old reply"), "original conversation");
	assert.equal(ui.views.length, 1);
	await type("/clear");
	await frame(() => text().includes("new session · fresh context"), "fresh context");
	assert.doesNotMatch(text(), /old message|old reply|notes.md/);
	assert.equal(ui.views.length, 0);
	assert.ok(readTranscript(transcript).some(entry => entry.text === "old reply"));
	await type("next message");
	session.reply("next reply");
	await frame(() => text().includes("next reply"), "new conversation");
});

test("/clear rejects arguments and reports a refused reset without losing attachments", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "clear-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	let calls = 0;
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("unexpected picker")),
		newSession: () =>
			Effect.gen(function* () {
				calls++;
				return yield* Effect.fail(new Error("child still working"));
			}),
	};
	const { frame, type, text, ui, session } = await open(dir, { models });
	await type("/attach notes.md");
	await type("/clear now");
	await frame(() => text().includes("usage: /new"), "usage");
	assert.equal(calls, 0);
	await type("/clear");
	await frame(() => text().includes("child still working"), "refusal");
	assert.equal(calls, 1);
	assert.doesNotMatch(text(), /fresh context/);
	assert.equal(ui.pending.length, 1);
	await type("continue");
	assert.equal(session.sent[0]?.attachments.length, 1);
});

test("the picker selects the model default unless a saved effort takes precedence", async () => {
	const selected: (string | undefined)[] = [];
	const models: ModelSource = {
		providers: () => [{ id: "fake", label: "Fake" }],
		listModels: () => Effect.succeed([]),
		open: provider =>
			Effect.succeed({
				provider,
				context: "active" as const,
				handoff: undefined,
				models: [
					{
						id: "smart",
						label: "Smart",
						current: true,
						efforts: ["low", "medium", "high"],
						defaultEffort: "medium",
						...(selected.length ? { effort: "high" } : {}),
					},
				],
				close: Effect.void,
				select: (_, effort) =>
					Effect.sync(() => {
						selected.push(effort);
						return "applied" as const;
					}),
			}),
	};
	const { t, frame, type, text } = await open(fs.mkdtempSync(path.join(tmp, "effort-")), { models });
	for (const track of [/◀ +●─+●─+○ +▶/, /◀ +●─+●─+● +▶/]) {
		await type("/model fake");
		await frame(() => track.test(text()), "effective effort highlighted");
		assert.doesNotMatch(text(), /default +low/);
		t.mockInput.pressEnter();
		await frame(() => !text().includes("Switch Model"), "picked");
	}
	assert.deepEqual(selected, ["medium", "high"]);
});

test("the effort track scrolls with the selected level in a narrow pane", async () => {
	const models: ModelSource = {
		providers: () => [{ id: "fake", label: "Fake" }],
		listModels: () => Effect.succeed([]),
		open: provider =>
			Effect.succeed({
				provider,
				context: "active" as const,
				handoff: undefined,
				models: [
					{
						id: "smart",
						label: "Smart",
						current: true,
						defaultEffort: "minimal",
						efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
					},
				],
				close: Effect.void,
				select: () => Effect.succeed("applied" as const),
			}),
	};
	const { t, frame, type, text } = await open(fs.mkdtempSync(path.join(tmp, "effort-")), { models, width: 42 });
	await type("/model fake");
	await frame(
		() => /●─+○/.test(text()) && /minimal +low/.test(text()) && !text().includes("xhigh"),
		"first stops visible",
	);
	t.mockInput.pressKey("ARROW_LEFT");
	await frame(() => /high +xhigh +max/.test(text()) && !text().includes("minimal"), "last stops visible");
	assert.doesNotMatch(text(), /Extended reasoning/);
	t.mockInput.pressKey("ARROW_RIGHT");
	await frame(() => /●─+○/.test(text()) && /minimal +low/.test(text()), "right wraps to the first stop");
	t.mockInput.pressEscape();
});

test("late and unavailable providers leave the highlighted model selectable and previews close", async () => {
	const slow = Promise.withResolvers<void>();
	const opened: string[] = [];
	const closed: string[] = [];
	const chosen: string[] = [];
	const models: ModelSource = {
		providers: () => ["slow", "broken", "fast"].map(id => ({ id, label: id })),
		listModels: () => Effect.succeed([]),
		open: provider =>
			Effect.gen(function* () {
				if (provider === "broken") return yield* Effect.fail(new Error("offline"));
				if (provider === "slow") yield* fromPromise(() => slow.promise);
				opened.push(provider);
				return {
					provider,
					context: "new" as const,
					handoff: "full_thread_summary",
					models: [
						{ id: "a", label: "First" },
						{ id: "b", label: "Second" },
					],
					close: Effect.sync(() => {
						closed.push(provider);
					}),
					select: choice =>
						Effect.sync(() => {
							chosen.push(provider + ":" + choice.id);
							return "applied" as const;
						}),
				};
			}),
	};
	const { t, frame, type, text } = await open(fs.mkdtempSync(path.join(tmp, "combined-")), { models });
	await type("/model");
	await frame(
		() => text().includes("Unavailable: broken") && text().includes("Loading slow") && text().includes("First"),
		"partial results",
	);
	t.mockInput.pressKey("j", { ctrl: true });
	await frame(() => /> +Second/.test(text()), "highlight fast model");
	slow.resolve();
	await frame(() => /Switch Model +4\/4/.test(text()) && /> +Second/.test(text()), "preserve highlight");
	t.mockInput.pressEnter();
	await frame(() => !text().includes("Switch Model"), "applied" as const);
	assert.deepEqual(chosen, ["fast:b"]);
	assert.deepEqual(closed.toSorted(), opened.toSorted(), "every opened catalog is closed");
});

test("model picker filters providers and models, cancels, handles direct picks, --fresh, and opens during busy turns", async () => {
	const chosen: string[] = [];
	const opened: { provider: string; fresh: boolean }[] = [];
	const models: ModelSource = {
		providers: () => [
			{ id: "fake", label: "Fake", current: true },
			{ id: "claude", label: "Claude Code" },
		],
		listModels: () => Effect.succeed([]),
		open: (provider, options) =>
			Effect.sync(() => {
				opened.push({ provider, fresh: options?.fresh === true });
				return {
					provider,
					context: "new" as const,
					handoff: options?.fresh ? undefined : "full_thread_summary",
					models: [
						{ id: "quick", label: "Quick" },
						{ id: "large", label: "Large model with a label wider than the entire terminal", efforts: ["low", "high"] },
					],
					close: Effect.void,
					select: (choice, effort) =>
						Effect.sync(() => {
							chosen.push(provider + ":" + choice.id + (effort ? ":" + effort : ""));
							return "applied" as const;
						}),
				};
			}),
	};
	const { t, frame, type, text, session } = await open(fs.mkdtempSync(path.join(tmp, "model-")), { models, width: 50 });
	await type("/model");
	await frame(
		() => /Switch Model +1\/4/.test(text()) && text().includes("Fake") && text().includes("Claude Code"),
		"all models",
	);
	await t.mockInput.typeText("claude ");
	await frame(() => /Switch Model +1\/2/.test(text()) && !text().includes("Fake"), "filter by provider");
	assert.match(text(), /New session · the conversation is handed off/);
	t.mockInput.pressKey("j", { ctrl: true });
	await frame(
		() => /Effort +◀ +○─+○ +▶/.test(text()) && /low +high/.test(text()),
		"Ctrl-j shows effort below a long model label",
	);
	t.mockInput.pressKey("ARROW_RIGHT");
	await frame(() => /●─+○/.test(text()), "right changes effort");
	t.mockInput.pressKey("ARROW_RIGHT");
	await frame(() => /●─+●/.test(text()), "right selects high");
	t.mockInput.pressKey("ARROW_LEFT");
	await frame(() => /●─+○/.test(text()), "left selects low");
	t.mockInput.pressKey("ARROW_LEFT");
	t.mockInput.pressKey("p", { ctrl: true });
	await frame(() => /Effort +Unavailable/.test(text()), "Ctrl-P moves to Quick");
	await t.mockInput.typeText("larg");
	await frame(() => text().includes("Large") && !text().includes("Quick"), "filtered models");
	t.mockInput.pressEnter();
	await frame(() => !text().includes("Switch Model"), "picked");
	await type("/model fake");
	await frame(() => text().includes("Quick"), "direct provider");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Quick"), "cancelled");
	await type("/model fake:quick");
	await frame(() => chosen.length === 2, "direct pick");
	await type("/model fake:invalid");
	await frame(() => text().includes("does not offer"), "unknown model");
	assert.deepEqual(chosen, ["claude:large:high", "fake:quick"]);
	await type("/model claude --fresh");
	await frame(() => text().includes("no handoff (--fresh)"), "fresh");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("no handoff"), "fresh cancelled");
	await type("/model --bogus");
	await frame(() => text().includes("Unknown option --bogus"), "unknown option");
	assert.deepEqual(
		opened.map(o => o.fresh),
		[false, false, false, false, false, true],
	);
	assert.deepEqual(session.sent, []);
	// While the pane works the picker still opens: the provider queues the choice until the work ends.
	await type("work");
	await type("/model");
	await frame(() => /Switch Model +1\/4/.test(text()), "picker while busy");
	t.mockInput.pressEscape();
	assert.equal(session.sent.length, 1);
});

test("Rex uses Kitty for the tray and the transcript without an × overlay on image thumbnails", async () => {
	const old = { ...process.env };
	try {
		delete process.env["PIREX_IMAGE_PROTOCOL"];
		delete process.env["TMUX"];
		delete process.env["STY"];
		process.env["TERM_PROGRAM"] = "rex";
		const dir = fs.mkdtempSync(path.join(tmp, "kitty-"));
		fs.writeFileSync(path.join(dir, "shot.png"), redOverBlue(320, 160));
		const { ui, frame, type, text } = await open(dir);
		function images(node: Renderable): ImageRenderable[] {
			return node instanceof ImageRenderable ? [node] : node.getChildren().flatMap(images);
		}
		await type("/attach shot.png");
		const screen = await frame(() => text().includes("#1 shot.png") && text().includes("[▣ shot.png]"), "kitty tray");
		const thumb = images(ui.chips[0]!)[0]!;
		assert.equal(thumb.effectiveProtocol, "kitty");
		assert.notEqual(
			cells(screen).find(c => c.y === thumb.y && c.x === thumb.x + thumb.width)?.ch,
			"×",
			"no × button beside the Kitty thumbnail",
		);
		assert.notEqual(
			cells(screen).find(c => c.y === thumb.y && c.x === thumb.x + thumb.width - 1)?.ch,
			"×",
			"no × button in the Kitty thumbnail corner",
		);
		await type("send");
		await frame(() => ui.views.length === 1, "kitty picture");
		const transcriptImg = images(ui.views[0]!.node)[0]!;
		assert.equal(transcriptImg.effectiveProtocol, "kitty");
		// Width 80 → transcript 78, gutter 6, inner = 70: full-width inline picture, while tray chip stayed compact (≤10×3).
		assert.equal(thumb.width, 10);
		assert.equal(thumb.height, 3);
		assert.equal(transcriptImg.width, 70);
		assert.equal(transcriptImg.height, 18);

		// Kitty keeps high-resolution thumbnails sharp (up to thumbnailMax() = 2048px) while capping oversized images.
		assert.equal(thumbnailMax(), 2048);
		const thumbs = new Thumbnails();
		try {
			const hdPng = redOverBlue(1200, 16);
			const hugePng = redOverBlue(2400, 16);
			const hdPath = path.join(dir, "hd.png");
			const hugePath = path.join(dir, "huge.png");
			fs.writeFileSync(hdPath, hdPng);
			fs.writeFileSync(hugePath, hugePng);
			const hd = thumbs.get({
				name: "hd.png",
				path: hdPath,
				sha256: "hd",
				kind: "image",
				mime: "image/png",
				bytes: hdPng.length,
				width: 1200,
				height: 16,
			});
			const huge = thumbs.get({
				name: "huge.png",
				path: hugePath,
				sha256: "huge",
				kind: "image",
				mime: "image/png",
				bytes: hugePng.length,
				width: 2400,
				height: 16,
			});
			assert.ok(
				hd instanceof NativeImage && hd.width === 1200 && hd.height === 16,
				"1200px image stays full resolution on Kitty",
			);
			assert.ok(huge instanceof NativeImage && huge.width === 2048, "images over 2048px are downscaled to 2048px");
		} finally {
			thumbs.dispose();
		}
	} finally {
		process.env = old;
	}
});

test("tool images stay in their group while displays and Markdown replies split groups", async () => {
	const { conversation, type, text, frame } = await open(fs.mkdtempSync(path.join(tmp, "tools-images-")), {
		width: 50,
	});
	const image = conversation.attachBytes(redOverBlue(8, 4), "plot.png", "tool");
	conversation.record({ kind: "tool", id: "a", name: "Read" });
	conversation.record({ kind: "media", id: "a", attachments: [image] });
	conversation.record({ kind: "tool-done", id: "a", ok: true as const });
	conversation.record({ kind: "tool", id: "b", name: "Build" });
	// Older display entries carried the Markdown and image without an explicit display flag.
	conversation.record({ kind: "media", text: "**Preview**", attachments: [image] });
	conversation.record({ kind: "tool", id: "c", name: "Test" });
	conversation.record({ kind: "message", text: "## Report\n\n- *Passed* with `npm test`" });
	const screen = await frame(f => !!picture(f) && text().includes("- Passed with npm test"), "formatted reply");
	const preview = text()
		.split("\n")
		.findIndex(line => line.includes("Preview"));
	assert.equal(picture(screen)?.y, preview + 1);
	assert.match(text(), /Work · 2 calls.*Preview.*Work · 1 call/s);
	assert.doesNotMatch(text(), /plot.png|Read|Build|\*\*|## Report|▣ #|from agent|\[a\]ttach|\[z\] fold/);
	await type("/unfold attachments");
	await frame(() => !text().includes("plot.png"), "unfolding attachments leaves tools and work folded");
	await type("/unfold all");
	await frame(f => !!picture(f) && text().includes("plot.png"), "unfold all reveals the containing group and call");
	assert.match(text(), /▾ ✓ Read/);
	await type("/fold attachments");
	await frame(() => text().includes("▾ ✓ Read") && text().includes("[▣ #1"), "fold leaves the tool open");
});

test("slash suggestions: fuzzy rows with highlights, keyboard navigation, Tab, Enter and Esc", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "suggest-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "# notes\n");
	const { t, conversation, frame, type, text } = await open(dir, { width: 100 });
	const open_ = () => text().includes("Tab complete");
	const composer = () =>
		text()
			.split("\n")
			.find(line => line.startsWith("│ ")) ?? "";

	// Typing / lists every command; a fuzzy query ranks and highlights.
	await t.mockInput.typeText("/");
	await frame(open_, "the suggestion list");
	assert.match(text(), /› \/model \[PROVIDER\[:MODEL\]\] \[--fresh\] +search models across providers/);
	await t.mockInput.typeText("chg");
	let screen = await frame(() => /› \/changes +show the Git branch/.test(text()), "/chg → /changes");
	const row = screen.lines.find(line =>
		line.spans
			.map(s => s.text)
			.join("")
			.includes("/changes"),
	);
	assert.ok(row);
	const color = (piece: string) =>
		row.spans
			.find(s => s.text === piece)
			?.fg.toInts()
			.join();
	assert.ok(color("ch") && color("g"), "matched runs are drawn on their own: " + row.spans.map(s => s.text).join("|"));
	assert.equal(color("ch"), color("g"), "matched characters share the highlight");
	assert.notEqual(color("ch"), color("an"), "and differ from the unmatched ones");
	assert.ok(text().indexOf("/changes") < text().indexOf("│ /chg"), "the list sits above the composer");

	// ↑/↓ and Ctrl-p/Ctrl-n move; Enter runs the highlighted command.
	for (let i = 0; i < "/chg".length; i++) t.mockInput.pressBackspace();
	await t.mockInput.typeText("/f");
	await frame(() => /› \/fold/.test(text()) && /  \/find/.test(text()), "/f → /fold, then /find");
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => /› \/find/.test(text()), "↓ moves");
	t.mockInput.pressKey("n", { ctrl: true });
	await frame(() => !/› \/find/.test(text()) && !/› \/fold/.test(text()), "Ctrl-n moves");
	t.mockInput.pressKey("p", { ctrl: true });
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => /› \/fold/.test(text()), "Ctrl-p and ↑ move back");
	t.mockInput.pressKey("ARROW_DOWN");
	// /find needs an argument: Enter completes it instead of running it.
	t.mockInput.pressEnter();
	await frame(() => composer().startsWith("│ /find "), "Enter completes /find");
	assert.ok(!text().includes("usage: /find"));
	assert.ok(!open_(), "free text has no suggestions");
	await type("nothing-here");
	await frame(() => text().includes("No matches"), "/find ran");

	await t.mockInput.typeText("/usa");
	t.mockInput.pressEnter();
	await frame(() => text().includes("Account usage unavailable"), "Enter runs /usage");
	assert.match(composer(), /│ type a message/, "and clears the composer");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Account usage unavailable"), "close usage before typing");

	// Tab completes a command, then its argument from the known set.
	await t.mockInput.typeText("/fo");
	t.mockInput.pressTab();
	await frame(
		() => composer().startsWith("│ /fold ") && /› all/.test(text()) && text().includes("attachments"),
		"/fold arguments",
	);
	await t.mockInput.typeText("to");
	t.mockInput.pressTab();
	await frame(() => composer().startsWith("│ /fold tools ") && !open_(), "argument completed");
	for (let i = 0; i < "/fold tools ".length; i++) t.mockInput.pressBackspace();

	// File paths complete for /attach; Enter takes the highlighted one and sends the line.
	await t.mockInput.typeText("/attach no");
	await frame(() => /› notes\.md/.test(text()), "path suggestion");
	t.mockInput.pressEnter();
	await frame(() => text().includes("#1 notes.md"), "attached from the suggestion");

	// Esc closes the list and keeps the line; ↑/↓ then recall history; typing reopens it.
	conversation.record({ kind: "user", text: "earlier prompt" });
	await t.mockInput.typeText("/st");
	await frame(open_, "the list for /st");
	t.mockInput.pressEscape();
	await frame(() => !open_() && composer().startsWith("│ /st"), "Esc closes");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => composer().startsWith("│ earlier prompt"), "↑ recalls history with the list closed");
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => composer().startsWith("│ /st") && !open_(), "↓ restores the draft without reopening the list");
	await t.mockInput.typeText("a");
	await frame(() => /› \/status/.test(text()), "typing reopens it");
	t.mockInput.pressEnter();
	await frame(() => text().includes("Pirex  run r-test"), "/sta runs /status");

	// Unknown commands still say so; aliases resolve through the table.
	await type("/nope");
	await frame(() => text().includes("unknown command /nope"), "unknown command");
	await type("/help");
	await frame(() => text().includes("Esc close)") && text().includes("/diff [--staged]"), "help from the table");
});

test("slash suggestions leave the model picker and approvals alone", async () => {
	const models: ModelSource = {
		providers: () => [
			{ id: "fake", label: "Fake", current: true },
			{ id: "claude", label: "Claude Code" },
		],
		listModels: () => Effect.succeed([]),
		open: provider =>
			Effect.succeed({
				provider,
				context: "active" as const,
				handoff: undefined,
				models: [{ id: "quick", label: "Quick" }],
				close: Effect.void,
				select: () => Effect.succeed("applied" as const),
			}),
	};
	const { t, session, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "suggest-model-")), {
		models,
		width: 100,
	});
	const open_ = () => text().includes("Tab complete");
	for (const key of ["TAB", "RETURN", "SPACE"]) {
		await t.mockInput.typeText("/mo");
		await frame(() => open_() && text().includes("› /model"), "model command highlighted");
		if (key === "SPACE") {
			await t.mockInput.typeText("del ");
			await frame(
				() => text().includes("│ /model ") && !open_(),
				"trailing space leaves the composer free of provider suggestions",
			);
			t.mockInput.pressEnter();
		} else if (key === "TAB") t.mockInput.pressTab();
		else t.mockInput.pressEnter();
		await frame(() => /Switch Model +1\/2/.test(text()) && !open_(), key + " opens models directly");
		assert.doesNotMatch(text(), /› +fake +Fake|› +claude +Claude Code/);
		t.mockInput.pressKey("ARROW_DOWN");
		await frame(() => /Claude Code *\n +> +Quick/.test(text()), "↓ skips provider headings");
		t.mockInput.pressEscape();
		await frame(() => !text().includes("Switch Model") && !open_(), "picker closed");
	}
	assert.deepEqual(session.sent, []);

	const answer = Effect.runPromise(session.ask("run tests"));
	await frame(() => text().includes("allow run tests"), "approval");
	await t.mockInput.typeText("/st");
	await new Promise(resolve => setTimeout(resolve, 30));
	await t.renderOnce();
	assert.ok(!open_(), "no suggestions while an approval waits");
	for (let i = 0; i < 3; i++) t.mockInput.pressBackspace();
	await t.mockInput.typeText("y");
	t.mockInput.pressEnter();
	assert.equal(await answer, true);
});

test("Rex program status follows live work, restores working after approval, and clears on close", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "program-status-"));
	const { t, session, conversation, ui, type } = await open(dir);
	const report = spyOn(t.renderer, "setProgramStatus").mockReturnValue(true);
	conversation.send("go");
	Effect.runFork(session.ask("run npm test"));
	ui.refresh();
	await type("y");
	session.end();
	ui.refresh();
	conversation.send("again");
	session.end("failed");
	conversation.send("retry");
	session.limit();
	assert.equal(report.mock.calls.at(-1)?.[0].state, "working");
	conversation.resumeNow();
	session.end("interrupted");
	ui.close();
	assert.deepEqual(
		report.mock.calls.map(([status]) => status),
		[
			{ state: "working", app: "pirex" },
			{ state: "blocked", kind: "permission", app: "pirex", message: "allow run npm test" },
			{ state: "working", app: "pirex" },
			{ state: "done", app: "pirex" },
			{ state: "working", app: "pirex" },
			{ state: "error", app: "pirex" },
			{ state: "working", app: "pirex" },
			{ state: "idle", app: "pirex" },
			{ state: "clear" },
		],
	);
});

test("approvals: y answers the oldest question; a question withdrawn when the work ends leaves the composer", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "approvals-"));
	const { session, conversation, frame, type } = await open(dir);
	conversation.send("go");
	Effect.runFork(session.ask("run npm test"));
	Effect.runFork(session.ask("write a.txt"));
	await frame(
		f => /approve\? y \/ n/.test(f.lines.map(l => l.spans.map(s => s.text).join("")).join("\n")),
		"the approval prompt",
	);
	await type("y");
	assert.deepEqual(session.answers, [true]);
	assert.deepEqual(
		conversation.approvals.map(r => r.title),
		["write a.txt"],
	);
	session.end();
	assert.deepEqual(session.answers, [true, false], "the unanswered question is withdrawn (declined to the runtime)");
	const text = (f: CapturedFrame) => f.lines.map(l => l.spans.map(s => s.text).join("")).join("\n");
	const shown = await frame(
		f => /no longer asking: allow write a\.txt/.test(text(f)) && !/approve\? y \/ n/.test(text(f)),
		"the withdrawn question",
	);
	assert.match(text(shown), / message /, "the composer takes messages again");
	await type("hello");
	assert.equal(session.sent.at(-1)?.text, "hello", "typed text is a message again, not an answer");
});

test("a handoff shows as one line that expands to the exact text sent", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "handoff-"));
	const { t, conversation, text, frame } = await open(dir);
	conversation.record({
		kind: "handoff",
		from: "codex",
		status: "full_thread_summary",
		items: 23,
		omitted: 2,
		text: "[Pirex handoff · full_thread_summary] SENT-BODY",
	});
	const initial = await frame(() => text().includes("⇄ handed off from codex · 23 items · 2 omitted"), "handoff line");
	assert.doesNotMatch(text(), /SENT-BODY/, "collapsed by default");
	const arrow = cells(initial).find(c => c.ch === "▸")!;
	await t.mockMouse.click(arrow.x, arrow.y);
	await frame(() => text().includes("SENT-BODY") && text().includes("▾ ⇄ handed off"), "expanded");
	await t.mockMouse.click(arrow.x, arrow.y);
	await frame(() => !text().includes("SENT-BODY"), "collapsed again");
});

test("async questions stay by the composer after output and idle, then send one explicit reply", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "questions-"));
	const { t, conversation, session, frame, text, type } = await open(dir, { height: 18 });
	await type("start");
	conversation.record({
		kind: "message",
		text: "Which? Red or Blue. Why?",
		questions: [
			{ title: "Which?", options: ["Red", "Blue"] },
			{ title: "Why?", options: null },
		],
	});
	for (let i = 0; i < 24; i++) conversation.record({ kind: "message", text: "progress " + i });
	session.end();
	await frame(() => text().includes("› Red") && text().includes("idle"), "persistent options");
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => text().includes("› Blue"), "moved selection");
	t.mockInput.pressEnter();
	await frame(() => text().includes("2/2  Why?"), "next question");
	t.mockInput.pressEnter();
	assert.equal(session.sent.length, 1);
	await type("matches the sky");
	assert.equal(session.sent[1]?.text, "Which? — Blue\nWhy? — matches the sky");
	assert.equal(conversation.recorded.filter(e => e.kind === "user").length, 2);
	await frame(() => !text().includes("Esc dismiss"), "questions cleared");
});

test("async questions preserve drafts, yield to approvals, and steer with a custom answer", async () => {
	const { t, conversation, session, frame, text, type } = await open(fs.mkdtempSync(path.join(tmp, "draft-")));
	await t.mockInput.typeText("my draft");
	conversation.record({ kind: "message", text: "Where? Here", questions: [{ title: "Where?", options: ["Here"] }] });
	await frame(() => text().includes("Finish your message first"), "draft preserved");
	t.mockInput.pressEnter();
	assert.equal(session.sent[0]?.text, "my draft");
	await frame(() => text().includes("› Here"), "question ready");
	await t.mockInput.typeText("elsewhere");
	const approval = Effect.runPromise(session.ask("run tests"));
	await frame(() => text().includes("approve?") && !text().includes("Esc dismiss"), "approval takes precedence");
	await type("n");
	assert.equal(await approval, false);
	await frame(() => text().includes("│ elsewhere"), "answer restored");
	t.mockInput.pressEnter();
	assert.equal(session.sent[1]?.text, "Where? — elsewhere");
	assert.ok(conversation.recorded.some(e => e.kind === "steer" && e.text === session.sent[1]?.text));
});

test("Esc dismisses only the current async request and replay leaves old questions in the transcript", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "dismiss-"));
	const { t, conversation, session, frame, text, ui } = await open(dir);
	for (const title of ["First?", "Second?"])
		conversation.record({ kind: "message", text: title, questions: [{ title, options: null }] });
	await frame(() => text().includes("1/1  First?"), "first request");
	t.mockInput.pressEscape();
	await frame(() => text().includes("1/1  Second?"), "second request");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Esc dismiss"), "all dismissed");
	assert.equal(session.sent.length, 0);
	ui.close();
	await t.dispose();
	const reopened = await open(dir, { replay: true });
	await reopened.frame(() => reopened.text().includes("Second?"), "question transcript");
	assert.ok(!reopened.text().includes("Esc dismiss"));
});

test("async option navigation leaves slash commands available and submits only on Enter", async () => {
	const { t, conversation, session, frame, text, type } = await open(fs.mkdtempSync(path.join(tmp, "options-")), {
		height: 16,
	});
	const options = ["one", "two", "three", "four", "five", "six", "/exit"];
	conversation.record({ kind: "message", text: "Pick a label", questions: [{ title: "Label?", options }] });
	await type("/usage");
	await frame(() => text().includes("Account usage unavailable"), "usage picker");
	t.mockInput.pressEscape();
	await frame(() => text().includes("› one"), "options restored");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("› /exit"), "last option visible");
	assert.equal(session.sent.length, 0);
	t.mockInput.pressEnter();
	assert.equal(session.sent[0]?.text, "Label? — /exit");
});

test("the question panel wraps the full prompt in narrow panes", async () => {
	const { conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "wrap-question-")), { width: 50 });
	const title = "Local main is 42 commits ahead of origin/main, including the slider itself. Where should I push?";
	conversation.record({ kind: "message", text: "Push decision", questions: [{ title, options: ["Main", "Branch"] }] });
	await frame(
		() => text().replace(/\s+/g, "").includes(title.replace(/\s+/g, "")) && text().includes("› Main"),
		"wrapped title and choices",
	);
});

/** Whether a line in `frame` containing `snippet` has the selection highlight background. */
function highlighted(frame: CapturedFrame, snippet: string): boolean {
	const blue = COLORS.blue.toInts().join(",");
	return frame.lines.some(line => line.spans.some(s => s.text.includes(snippet) && s.bg.toInts().join(",") === blue));
}

test("Alt-n/p selects a single tool call, toggles its details, and preserves highlight across updates", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-single-tool-"));
	const { t, conversation, frame, text } = await open(dir, { width: 100 });
	conversation.record({ kind: "tool", id: "t1", name: "Read", text: "src/app.ts" });
	await frame(() => text().includes("▸ ⚙ Working"), "work summary");
	await t.mockInput.typeText("keepX");
	t.mockInput.pressArrow("left");
	t.mockInput.pressKey("k", { ctrl: true });
	await frame(
		() => text().includes("│ keep") && !text().includes("keepX"),
		"Ctrl-K deletes to line end with selectable work",
	);
	t.mockInput.pressKey("c", { ctrl: true });
	transcriptKey(t, "n");
	await frame(() => text().includes("work selected"), "work selected");
	t.mockInput.pressKey(" ");
	await frame(() => text().includes("▸ ⚙ Read"), "running single tool");
	assert.doesNotMatch(text(), /tool calls/, "single call has no group summary");

	t.mockInput.pressKey("j");
	let screen = await frame(
		() => text().includes("Read selected · j/k move · z open/close · Esc back"),
		"single tool selected",
	);
	assert.ok(highlighted(screen, "▸ ⚙ Read"), "running tool row is highlighted");

	// Finishing while selected keeps the highlight on the updated row.
	conversation.record({ kind: "tool-done", id: "t1", ok: true as const, text: "file contents" });
	screen = await frame(() => text().includes("▸ ✓ Read"), "finished tool");
	assert.ok(highlighted(screen, "▸ ✓ Read"), "highlight survives finish()");

	// z expands details while keeping the summary highlighted.
	t.mockInput.pressKey("z");
	screen = await frame(
		() => text().includes("▾ ✓ Read") && text().includes("src/app.ts") && text().includes("file contents"),
		"expanded with z",
	);
	assert.ok(highlighted(screen, "▾ ✓ Read"), "highlight survives expand(true)");

	// Space collapses details again while keeping selection.
	t.mockInput.pressKey(" ");
	screen = await frame(() => text().includes("▸ ✓ Read") && !text().includes("file contents"), "collapsed with Space");
	assert.ok(highlighted(screen, "▸ ✓ Read"), "highlight survives expand(false)");

	// Esc clears selection and removes the highlight.
	t.mockInput.pressEscape();
	screen = await frame(() => text().includes("Alt-n/p select"), "back to composer");
	assert.ok(!highlighted(screen, "▸ ✓ Read"), "highlight removed on Esc");
});

test("Alt-n/p selects a multi-call tool group, steps into its calls and media when opened, and skips them when folded", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-tool-group-"));
	const { t, conversation, ui, frame, text } = await open(dir, { width: 100, height: 50 });
	const img = conversation.attachBytes(redOverBlue(8, 4), "plot.png", "tool");
	conversation.record({ kind: "tool", id: "a", name: "Read", text: "first.ts" });
	conversation.record({ kind: "media", id: "a", attachments: [img] });
	conversation.record({ kind: "tool-done", id: "a", ok: true as const, text: "read ok" });
	conversation.record({ kind: "tool", id: "b", name: "Bash", text: "bun test" });
	conversation.record({ kind: "tool-done", id: "b", ok: true as const, text: "passed" });
	transcriptKey(t, "n");
	await frame(() => text().includes("work selected"), "work selected");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("▸ ✓ 2 tool calls"), "folded 2-tool group");

	// While folded, Alt-n selects the group and skips inner calls and hidden media.
	transcriptKey(t, "n");
	let screen = await frame(() => text().includes("2 tool calls selected · j/k move · z open/close"), "group selected");
	assert.ok(highlighted(screen, "▸ ✓ 2 tool calls"), "folded group highlighted");
	transcriptKey(t, "n");
	await frame(() => text().includes("work selected"), "Alt-n skips folded calls and wraps to work");
	transcriptKey(t, "p");
	await frame(() => text().includes("2 tool calls selected"), "Alt-p wraps to the folded group");

	// A 3rd call joining the batch updates the label and keeps the highlight.
	conversation.record({ kind: "tool", id: "c", name: "Edit", text: "app.ts" });
	screen = await frame(
		() => text().includes("▸ ⚙ 3 tool calls · 1 running") && text().includes("3 tool calls selected"),
		"3rd call joined",
	);
	assert.ok(highlighted(screen, "▸ ⚙ 3 tool calls · 1 running"), "highlight survives start() refresh");
	conversation.record({ kind: "tool-done", id: "c", ok: true as const });
	screen = await frame(() => text().includes("▸ ✓ 3 tool calls"), "3rd call finished");
	assert.ok(highlighted(screen, "▸ ✓ 3 tool calls"), "highlight survives finish() refresh");

	// z opens the group and keeps the group summary selected and highlighted.
	t.mockInput.pressKey("z");
	screen = await frame(
		() => text().includes("▾ 3 ▸ ✓ Read ▣") && text().includes("▸ ✓ Bash") && text().includes("▸ ✓ Edit"),
		"group opened",
	);
	assert.ok(highlighted(screen, "▾ 3"), "open group gutter highlighted");
	assert.match(text(), /3 tool calls selected/);

	// Step into Read; its hidden media is skipped while Read is collapsed.
	transcriptKey(t, "n");
	screen = await frame(() => text().includes("Read selected"), "Read selected");
	assert.ok(highlighted(screen, "▸ ✓ Read ▣"));
	transcriptKey(t, "n");
	await frame(() => text().includes("Bash selected"), "hidden tool media skipped while Read is collapsed");

	// Go back to Read, expand it to expose its media, then step into the media and fold/attach it.
	transcriptKey(t, "p");
	await frame(() => text().includes("Read selected"), "back on Read");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("first.ts") && text().includes("[▣ #1 plot.png"), "Read expanded with media chip");
	transcriptKey(t, "n");
	await frame(() => text().includes("#1 selected · j/k move · Enter open · z fold · a attach"), "media selected");
	t.mockInput.pressKey("z");
	await frame(f => picture(f) !== undefined, "media unfolded");
	t.mockInput.pressKey("a");
	await frame(() => ui.pending.length === 1, "media attached with a");

	// Continue to Bash and Edit, then walk back up with ↑ to the group and fold it with Space.
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => text().includes("Bash selected"), "down to Bash");
	t.mockInput.pressKey("ARROW_DOWN");
	await frame(() => text().includes("Edit selected"), "down to Edit");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("Bash selected"), "up to Bash");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("#1 selected"), "up to media");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("Read selected"), "up to Read");
	t.mockInput.pressKey("ARROW_UP");
	await frame(() => text().includes("3 tool calls selected"), "up to group");
	t.mockInput.pressKey(" ");
	screen = await frame(() => text().includes("▸ ✓ 3 tool calls") && !text().includes("Bash"), "folded back with Space");
	assert.ok(highlighted(screen, "▸ ✓ 3 tool calls"), "group stays selected and highlighted after folding");
	transcriptKey(t, "n");
	await frame(() => text().includes("work selected"), "Alt-n skips calls and media after refolding");
});

test("Alt-n/p selects a handoff disclosure and toggles it with z and Space", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-handoff-"));
	const { t, conversation, frame, text } = await open(dir, { width: 100 });
	conversation.record({
		kind: "handoff",
		from: "codex",
		status: "full_thread_summary",
		items: 5,
		omitted: 0,
		text: "HANDOFF-DETAIL-TEXT",
	});
	await frame(() => text().includes("▸ ⇄ handed off from codex"), "collapsed handoff");
	assert.doesNotMatch(text(), /HANDOFF-DETAIL-TEXT/);

	transcriptKey(t, "n");
	let screen = await frame(() => text().includes("handoff selected · j/k move · z open/close"), "handoff selected");
	assert.ok(highlighted(screen, "▸ ⇄ handed off from codex"), "handoff row highlighted");

	t.mockInput.pressKey("z");
	screen = await frame(
		() => text().includes("▾ ⇄ handed off from codex") && text().includes("HANDOFF-DETAIL-TEXT"),
		"handoff expanded",
	);
	assert.ok(highlighted(screen, "▾ ⇄ handed off from codex"), "highlight survives expand");

	t.mockInput.pressKey(" ");
	screen = await frame(
		() => text().includes("▸ ⇄ handed off from codex") && !text().includes("HANDOFF-DETAIL-TEXT"),
		"handoff collapsed",
	);
	assert.ok(highlighted(screen, "▸ ⇄ handed off from codex"), "highlight survives collapse");

	t.mockInput.pressEscape();
	screen = await frame(() => text().includes("Alt-n/p select"), "back at composer");
	assert.ok(!highlighted(screen, "▸ ⇄ handed off from codex"));
});

test("selection reconciles cleanly when the selected item becomes hidden", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-reconcile-"));
	const { t, conversation, frame, text } = await open(dir, { width: 100, height: 50 });

	// 1. A 2nd tool arrives while the 1st single call is selected: selection shifts to the visible ToolGroup.
	conversation.record({ kind: "tool", id: "t1", name: "Read", text: "a.ts" });
	transcriptKey(t, "n");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("▸ ⚙ Read"), "first tool");
	transcriptKey(t, "n");
	await frame(() => text().includes("Read selected"), "single Read selected");
	conversation.record({ kind: "tool", id: "t2", name: "Bash", text: "ls" });
	let screen = await frame(
		() => text().includes("▸ ⚙ 2 tool calls") && text().includes("2 tool calls selected"),
		"selection moved to group",
	);
	assert.ok(highlighted(screen, "▸ ⚙ 2 tool calls"), "group highlighted");

	// Opening the group verifies Read did not keep a stale highlight.
	t.mockInput.pressKey("z");
	screen = await frame(() => text().includes("▾ 2 ▸ ⚙ Read"), "group opened");
	assert.ok(!highlighted(screen, "▸ ⚙ Read"), "Read has no stale highlight");
	assert.ok(highlighted(screen, "▾ 2"), "group remains highlighted");

	// 2. Mouse click collapses the ToolGroup while an inner ToolCall is selected.
	transcriptKey(t, "n");
	await frame(() => text().includes("Read selected"), "Read selected inside open group");
	const groupArrow = arrowOf(screen, "▾ 2");
	await t.mockMouse.click(groupArrow.x, groupArrow.y);
	screen = await frame(
		() => text().includes("▸ ⚙ 2 tool calls") && text().includes("2 tool calls selected"),
		"mouse fold moves selection to group",
	);
	assert.ok(highlighted(screen, "▸ ⚙ 2 tool calls"));

	const workArrow = arrowOf(screen, "▾ ⚙ Working");
	await t.mockMouse.click(workArrow.x, workArrow.y);
	screen = await frame(() => text().includes("work selected"), "mouse fold moves selection to work");
	assert.ok(highlighted(screen, "▸ ⚙ Working"));

	// 3. Mouse click collapses a ChildReply while its attachment is selected.
	const a = conversation.attachBytes(redOverBlue(8, 4), "pic.png", "agent");
	conversation.send(await delivery("c-1", "done"), "pirex", [a], { from: "c-1", agent: "codex" });
	await frame(() => text().includes("▸ ✓ finished · check UI"), "child reply added");
	transcriptKey(t, "n");
	await frame(() => text().includes("c-1 result selected"), "child reply selected");
	t.mockInput.pressKey("z");
	screen = await frame(
		() => text().includes("▾ ✓ finished · check UI") && text().includes("pic.png"),
		"child reply opened",
	);
	transcriptKey(t, "n");
	await frame(() => text().includes("#1 selected"), "child attachment selected");
	const replyArrow = arrowOf(screen, "▾ ✓ finished");
	await t.mockMouse.click(replyArrow.x, replyArrow.y);
	screen = await frame(
		() => text().includes("▸ ✓ finished") && text().includes("c-1 result selected"),
		"mouse fold moves selection to reply",
	);
	assert.ok(highlighted(screen, "▸ ✓ finished"));
});

test("Alt-n/p selects mixed transcript items, scrolls nested items into view, and exits on typing", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-mixed-"));
	const { t, conversation, frame, text } = await open(dir, { width: 100, height: 14 });
	const a1 = conversation.attachBytes(redOverBlue(8, 4), "top.png", "agent");
	const a2 = conversation.attachBytes(redOverBlue(8, 4), "tool.png", "tool");
	const a3 = conversation.attachBytes(redOverBlue(8, 4), "child.png", "agent");

	// 1. Standalone attachment #1
	conversation.record({ kind: "media", attachments: [a1] });
	// 2. Single tool call (no group summary)
	conversation.record({ kind: "tool", id: "s1", name: "SingleTool", text: "solo" });
	conversation.record({ kind: "tool-done", id: "s1", ok: true as const });
	// Padding messages to force scrolling in the 14-row viewport
	for (let i = 0; i < 6; i++) conversation.record({ kind: "message", text: `spacer line ${i}` });
	// 3. Handoff disclosure
	conversation.record({
		kind: "handoff",
		from: "claude",
		status: "full_thread_summary",
		items: 2,
		omitted: 0,
		text: "BODY",
	});
	// 4. Multi-call tool group where FirstTool emits media #2 AFTER SecondTool starts (must still stay right after FirstTool!)
	conversation.record({ kind: "tool", id: "m1", name: "FirstTool", text: "one" });
	conversation.record({ kind: "tool", id: "m2", name: "SecondTool", text: "two" });
	conversation.record({ kind: "media", id: "m1", attachments: [a2] });
	conversation.record({ kind: "tool-done", id: "m1", ok: true as const });
	conversation.record({ kind: "tool-done", id: "m2", ok: true as const });
	// 5. Child reply with attachment #3
	conversation.send(await delivery("c-1", "child answer"), "pirex", [a3], { from: "c-1", agent: "codex" });
	await frame(() => text().includes("▸ ✓ finished · check UI"), "bottom rendered");

	const stepTo = async (key: "n" | "p", label: string): Promise<CapturedFrame> => {
		transcriptKey(t, key);
		return frame(() => text().includes(`${label} selected`), `${label} selected`);
	};

	// Alt-n starts at the very top (scrolling #1 into view) and walks all top-level visible items in order.
	let screen = await stepTo("n", "#1");
	assert.match(text(), /top\.png/, "scrolled top attachment into view");
	await stepTo("n", "work");
	t.mockInput.pressKey("z");
	screen = await stepTo("n", "SingleTool");
	assert.ok(highlighted(screen, "▸ ✓ SingleTool"), "scrolled single tool into view");
	screen = await stepTo("n", "handoff");
	assert.ok(highlighted(screen, "▸ ⇄ handed off from claude"), "scrolled handoff into view");
	await stepTo("n", "work");
	t.mockInput.pressKey("z");
	screen = await stepTo("n", "2 tool calls");
	assert.ok(highlighted(screen, "▸ ✓ 2 tool calls"), "scrolled tool group into view");
	screen = await stepTo("n", "c-1 result");
	assert.ok(highlighted(screen, "▸ ✓ finished"), "scrolled child result into view");

	// Open the child reply and the multi-call group + FirstTool, then verify full bottom-to-top order with Alt-p.
	t.mockInput.pressKey("z");
	await frame(() => text().includes("child answer"), "child reply opened");
	await stepTo("p", "2 tool calls");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("▸ ✓ FirstTool ▣"), "group opened");
	await stepTo("n", "FirstTool");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("tool.png"), "FirstTool opened");

	// Exit to composer, then walk from the bottom (Alt-p) all the way to the top to verify exact visual order.
	t.mockInput.pressEscape();
	await frame(() => text().includes("Alt-n/p select"), "back to composer");
	const expectedFromBottom = [
		"#3",
		"c-1 result",
		"SecondTool",
		"#2",
		"FirstTool",
		"2 tool calls",
		"work",
		"handoff",
		"SingleTool",
		"work",
		"#1",
	];
	for (const expected of expectedFromBottom) await stepTo("p", expected);

	// Typing a regular character exits selection and types into the composer.
	t.mockInput.pressKey("h");
	await frame(() => /│ h/.test(text()) && text().includes("Alt-n/p select"), "typing returns to composer");
});

test("Alt-a/e jump to the conversation's start and end while an item is selected", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-edge-"));
	const { t, ui, conversation, frame, text } = await open(dir, { width: 100, height: 14 });
	const handoff = (from: string) =>
		conversation.record({
			kind: "handoff",
			from,
			status: "full_thread_summary",
			items: 2,
			omitted: 0,
			text: "BODY",
		});
	const spacers = (label: string) => {
		for (let i = 0; i < 12; i++) conversation.record({ kind: "message", text: `${label} ${i}.` });
	};
	// Text taller than the viewport surrounds the items, so the edges lie beyond the first and last item.
	spacers("opening");
	for (const from of ["first", "middle", "last"]) handoff(from);
	spacers("closing");
	await frame(() => text().includes("closing 11."), "bottom rendered");

	// The shortcuts belong to the selection mode: from the composer they select nothing.
	transcriptKey(t, "a");
	await t.renderOnce();
	assert.match(text(), /closing 11\./);
	assert.match(text(), /Alt-n\/p select/);
	assert.equal(ui.draftText, "");

	transcriptKey(t, "p");
	await frame(() => text().includes("handed off from last"), "last item in view");
	transcriptKey(t, "a");
	await frame(() => text().includes("opening 0.") && text().includes("handoff selected"), "start of conversation");
	t.mockInput.pressKey("j");
	let screen = await frame(() => text().includes("handed off from middle"), "steps on from the first item");
	assert.ok(highlighted(screen, "▸ ⇄ handed off from middle"));

	transcriptKey(t, "e");
	await frame(() => text().includes("closing 11.") && text().includes("handoff selected"), "end of conversation");
	conversation.record({ kind: "message", text: "streamed later" });
	await frame(() => text().includes("streamed later"), "the end keeps following new output");
	t.mockInput.pressKey("k");
	screen = await frame(() => text().includes("handed off from middle"), "steps back from the last item");
	assert.ok(highlighted(screen, "▸ ⇄ handed off from middle"));
});

test("leaving transcript selection returns to the end of the log", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "select-leave-"));
	const { t, ui, conversation, frame, text } = await open(dir, { width: 100, height: 14 });
	conversation.record({
		kind: "handoff",
		from: "codex",
		status: "full_thread_summary",
		items: 2,
		omitted: 0,
		text: "BODY",
	});
	for (let i = 0; i < 20; i++) conversation.record({ kind: "message", text: `closing ${i}.` });
	await frame(() => text().includes("closing 19."), "bottom rendered");

	const leave: [string, () => void][] = [
		["Esc", () => t.mockInput.pressEscape()],
		["Enter", () => t.mockInput.pressEnter()],
		["typing", () => t.mockInput.pressKey("h")],
	];
	for (const [how, press] of leave) {
		transcriptKey(t, "p");
		await frame(() => text().includes("handoff selected") && !text().includes("closing 19."), `selected before ${how}`);
		press();
		await frame(() => text().includes("Alt-n/p select") || ui.draftText === "h", `${how} leaves`);
		await frame(() => text().includes("closing 19."), `${how} returns to the end`);
		conversation.record({ kind: "message", text: `after ${how}` });
		await frame(() => text().includes(`after ${how}`), `follows new output after ${how}`);
		conversation.record({ kind: "message", text: "closing 19." });
		await frame(() => text().includes("closing 19."), "bottom restored");
	}
	assert.equal(ui.draftText, "h");

	// Paging also leaves the selection, but scrolls from the current position.
	transcriptKey(t, "p");
	await frame(() => text().includes("handed off from codex"), "selected before paging");
	t.mockInput.pressKey("\x1b[5~");
	await frame(() => !text().includes("handoff selected"), "PageUp leaves");
	assert.match(text(), /handed off from codex/);
});

test("parent and pirex messages render Markdown while user prompts stay literal", async () => {
	const { conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "md-split-")), {
		taskLabel: "task (from parent)",
	});
	conversation.record({ kind: "task", text: "Run `bun test` and **verify**\n- first item" });
	conversation.record({ kind: "pirex", text: "Check `src/tui/index.ts` for **status**" });
	conversation.record({ kind: "user", text: "keep `literal` and **stars**" });

	const captured = await frame(
		() => text().includes("keep `literal` and **stars**"),
		"parent, pirex and user messages",
	);
	const rendered = text();
	assert.match(rendered, /Run bun test and verify/);
	assert.match(rendered, /- first item/);
	assert.match(rendered, /Check src\/tui\/index\.ts for status/);
	assert.doesNotMatch(rendered, /`bun test`|\*\*verify\*\*|`src\/tui\/index\.ts`|\*\*status\*\*/);

	const spans = captured.lines.flatMap(line => line.spans);
	const find = (needle: string) => {
		const found = spans.find(s => s.text.includes(needle));
		assert.ok(found, needle);
		return found;
	};
	assert.notDeepEqual(find("bun test").fg.toInts(), find("Run ").fg.toInts());
	assert.notEqual(find("verify").attributes, find("Run ").attributes);
	assert.notDeepEqual(find("src/tui/index.ts").fg.toInts(), find("Check ").fg.toInts());
	assert.notEqual(find("status").attributes, find("Check ").attributes);
});

test("wide Markdown tables ignore line wrap, show a thin draggable scrollbar, and pan via Alt-p + arrows or Ctrl+B/F", async () => {
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "wide-table-")), {
		width: 72,
		height: 24,
	});
	const wideTable = [
		"Intro prose that still wraps cleanly across multiple lines when the pane is narrow.",
		"",
		"| Service | Region | Build | Latency | Requests/min | Replicas | Owner | NextAction |",
		"| --- | --- | --- | ---: | ---: | :---: | --- | --- |",
		"| checkout | us-east-1 | v4.18.2 | 182 ms | 18,420 | 8 / 8 | Payments | Monitor15m |",
		"| search | eu-west-1 | v3.10.1 | 245 ms | 26,810 | 6 / 6 | Discovery | WarmCache |",
		"",
		"Trailing prose below the table.",
	].join("\n");
	const narrowTable = ["| A | B |", "| - | - |", "| 1 | 2 |"].join("\n");

	conversation.record({ kind: "message", text: narrowTable, phase: "final_answer" });
	await frame(() => text().includes("A │ B"), "narrow table rendered");
	assert.ok(!text().includes("━"), "fitting table shows no horizontal scrollbar");
	// Fitting table is not selectable with Alt-p.
	transcriptKey(t, "p");
	await frame(() => !text().includes("table selected"), "fitting table is skipped by Alt-p");

	conversation.record({ kind: "message", text: wideTable, phase: "final_answer" });
	let screen = await frame(
		() => text().includes("Trailing prose below") && text().includes("━"),
		"wide table with thin scrollbar",
	);
	// Prose wraps while wide table stays single-line per row and clips right-edge columns.
	assert.ok(text().includes("checkout"), "left columns visible initially");
	assert.ok(!text().includes("Monitor15m"), "right columns clipped initially");
	const thumbLine = () =>
		text()
			.split("\n")
			.find(line => line.includes("━")) ?? "";
	const thumbStart = () => thumbLine().indexOf("━");
	const initialThumb = thumbStart();
	assert.ok(thumbLine().includes("─"), "thin track drawn alongside thumb");

	// Select the overflowing table with Alt-p and verify header inverse highlight and status hint.
	transcriptKey(t, "p");
	screen = await frame(() => text().includes("table selected · j/k move · ←/→ pan"), "table selected");
	const blue = COLORS.blue.toInts();
	const headerHighlighted = (f: CapturedFrame, needle: string) =>
		f.lines.some(line => line.spans.some(s => s.text.includes(needle) && s.bg.toInts().every((v, i) => v === blue[i])));
	assert.ok(headerHighlighted(screen, "Service"), "selected table header has inverse highlight");

	// Right arrow pans right, and Ctrl+F pans right by the exact same step.
	t.mockInput.pressArrow("right");
	await frame(() => thumbStart() > initialThumb, "right arrow panned table");
	const afterRightArrow =
		text()
			.split("\n")
			.find(line => line.includes("us-east-1")) ?? "";
	t.mockInput.pressKey("f", { ctrl: true });
	await frame(
		() =>
			(text()
				.split("\n")
				.find(line => line.includes("us-east-1")) ?? "") !== afterRightArrow,
		"Ctrl+F panned table further right",
	);
	const afterCtrlF =
		text()
			.split("\n")
			.find(line => line.includes("us-east-1")) ?? "";
	// Ctrl+B steps back to the exact same offset as after the single right arrow.
	t.mockInput.pressKey("b", { ctrl: true });
	await frame(
		() =>
			(text()
				.split("\n")
				.find(line => line.includes("us-east-1")) ?? "") === afterRightArrow,
		"Ctrl+B is an exact alias for left arrow",
	);
	// Left arrow returns to column 0.
	t.mockInput.pressArrow("left");
	await frame(() => thumbStart() === initialThumb && text().includes("checkout"), "left arrow returned to start");
	assert.notEqual(afterCtrlF, afterRightArrow);

	// End jumps to the far right edge; Home returns to column 0.
	t.mockInput.pressKey("\x1b[F");
	await frame(() => text().includes("Monitor15m") && text().includes("WarmCache"), "End jumped to rightmost columns");
	t.mockInput.pressKey("\x1b[H");
	await frame(() => text().includes("checkout") && !text().includes("Monitor15m"), "Home returned to leftmost columns");

	// Clicking the right half of the thin scrollbar jumps directly there.
	const barY = text()
		.split("\n")
		.findIndex(line => line.includes("━"));
	const barLine = text().split("\n")[barY]!;
	const trackEndX = barLine.lastIndexOf("─");
	assert.ok(barY >= 0 && trackEndX > 0, "found thin scrollbar coordinates");
	await t.mockMouse.click(trackEndX, barY);
	await frame(() => text().includes("Monitor15m"), "clicking thin scrollbar jumped to right edge");

	// Widening the terminal until the table fits hides the scrollbar and clears selection cleanly.
	t.resize(140, 24);
	await frame(
		() => !text().includes("━") && text().includes("checkout") && text().includes("Monitor15m"),
		"widened terminal fits full table",
	);
	await frame(() => !text().includes("table selected"), "selection cleared when table stopped overflowing");

	// Narrowing again restores the thin scrollbar and selectability.
	t.resize(72, 24);
	await frame(
		() => text().includes("━") && !text().includes("Monitor15m"),
		"narrowed terminal restores thin scrollbar",
	);
	transcriptKey(t, "p");
	await frame(() => text().includes("table selected"), "re-selected after narrowing");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("table selected") && text().includes("Alt-n/p select"), "Esc returns to composer");
});

test("horizontal wheel pans only the table while vertical wheel bubbles to the transcript; child reply tables follow fold state", async () => {
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "table-wheel-")), {
		width: 64,
		height: 14,
	});
	const wideTable = [
		"| Alpha | Beta | Gamma | Delta | Epsilon | Zeta | Eta | Theta |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
		"| a-val | b-val | c-val | d-val | e-val | f-val | g-val | z-end |",
	].join("\n");
	// A child reply with a wide table stays skipped while folded, then becomes selectable when opened.
	conversation.send(await delivery("c-1", wideTable), "pirex", [], { from: "c-1", agent: "codex" });
	conversation.record({
		kind: "message",
		text: wideTable + "\n\n" + Array.from({ length: 12 }, (_, i) => `Filler line ${i}`).join("\n"),
		phase: "final_answer",
	});
	await frame(() => text().includes("Filler line 11"), "long transcript rendered");

	// Scroll transcript up so the agent's wide table is visible near the top.
	const midX = 20;
	const midY = 5;
	for (let i = 0; i < 12; i++) await t.mockMouse.scroll(midX, midY, "up");
	await frame(() => text().includes("a-val") && text().includes("━"), "wide table scrolled into view");
	const rowY = text()
		.split("\n")
		.findIndex(line => line.includes("a-val"));
	const beforeLine = text().split("\n")[rowY]!;
	// Horizontal wheel over the table pans the table without scrolling the transcript vertically.
	await t.mockMouse.scroll(midX, rowY, "right");
	await frame(() => text().split("\n")[rowY] !== beforeLine, "horizontal wheel panned table");
	// Vertical wheel over the table bubbles to the outer transcript scrollbox.
	await t.mockMouse.scroll(midX, rowY, "down");
	await frame(
		() =>
			(text().split("\n")[rowY] !== beforeLine && !text().split("\n")[rowY]?.includes("b-val")) ||
			text().includes("Filler line"),
		"vertical wheel bubbled to transcript",
	);

	// Alt-n starts on c-1 result (skipping its closed inner table) and next steps straight to the top-level wide table.
	transcriptKey(t, "n");
	await frame(() => text().includes("c-1 result selected"), "selected closed child reply");
	transcriptKey(t, "n");
	await frame(() => text().includes("table selected"), "skipped closed reply table");
	// Open c-1 result and step down into its inner wide table.
	transcriptKey(t, "p");
	await frame(() => text().includes("c-1 result selected"), "back on child reply");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("Alpha") && text().includes("a-val"), "child reply opened");
	transcriptKey(t, "n");
	await frame(() => text().includes("table selected"), "stepped into child reply's wide table");
	t.mockInput.pressKey("\x1b[F");
	await frame(() => text().includes("z-end"), "panned child reply's wide table to end");
});

test("Alt-n/p focuses individual display and assistant links, showing only the selected destination", async () => {
	const { t, conversation, frame, text, session } = await open(fs.mkdtempSync(path.join(tmp, "links-")));
	conversation.record({
		kind: "media",
		display: true,
		text: "[**One** part](https://example.org/1) [Two](https://example.org/1)",
		attachments: [conversation.attachBytes(redOverBlue(8, 4), "inline.png", "agent")],
	});
	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: "https://example.org/docs/page?q=hidden and ![shot](/tmp/a.png)",
	});
	await frame(() => text().includes("[image: shot]"), "link labels");
	assert.match(text(), /example.org\/page/);
	assert.doesNotMatch(text(), /https:|hidden|\/tmp\/a\.png/);
	const move = async (key: string, url: string) => {
		transcriptKey(t, key);
		return frame(() => text().includes(url) && text().includes("link selected"), url);
	};
	const focused = (f: CapturedFrame) =>
		f.lines
			.flatMap(l => l.spans)
			.filter(s => s.bg.toInts().join() === COLORS.blue.toInts().join())
			.map(s => s.text)
			.join("");
	assert.match(focused(await move("n", "https://example.org/1")), /One part/);
	assert.match(focused(await move("n", "https://example.org/1")), /Two/);
	transcriptKey(t, "n");
	await frame(f => !!picture(f) && text().includes("#1 selected"), "inline image after caption links");
	assert.doesNotMatch(text(), /https:|inline\.png/);
	await move("n", "https://example.org/docs/page?q=hidden");
	assert.doesNotMatch(text(), /example.org\/1/);
	await move("n", "/tmp/a.png");
	assert.doesNotMatch(text(), /https:/);
	// Alt-n wraps from the last link to the first, and Alt-p wraps back.
	assert.match(focused(await move("n", "https://example.org/1")), /One part/);
	await move("p", "/tmp/a.png");
	await move("p", "https://example.org/docs/page?q=hidden");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("hidden"), "Esc hides destination");
	assert.equal(session.sent.length, 0);
});

test("link focus follows work and child visibility and pans to table links in transcript order", async () => {
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "nested-links-")), {
		width: 68,
		height: 16,
	});
	conversation.record({ kind: "message", phase: "commentary", text: "[Working](https://example.org/work)" });
	conversation.send(await delivery("c-1", "[Answer](https://example.org/answer)"), "pirex", [], {
		from: "c-1",
		agent: "codex",
	});
	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: `| ${"A".repeat(72)} | [Header](https://example.org/head) |\n|---|---|\n| row | [Cell](https://example.org/cell) |`,
	});
	await frame(() => text().includes("▸"), "folded replies");
	const step = async (key: string, label: string) => {
		if (key === "z") t.mockInput.pressKey(key);
		else transcriptKey(t, key);
		await frame(() => text().includes(label), label);
	};
	await step("n", "work selected");
	await step("n", "c-1 result selected");
	await step("n", "table selected");
	await step("n", "https://example.org/head");
	assert.match(text(), /Header/);
	await step("n", "https://example.org/cell");
	await step("p", "https://example.org/head");
	await step("p", "table selected");
	await step("p", "c-1 result selected");
	await step("z", "Answer");
	await step("n", "https://example.org/answer");
	await step("p", "c-1 result selected");
	await step("p", "work selected");
	await step("z", "▾ ✓ Work");
	await step("n", "https://example.org/work");
});

test("Enter opens the focused link without sending the draft", async () => {
	setup = await createTestRenderer({ width: 80, height: 14 });
	const session = new FakeSession();
	const dir = fs.mkdtempSync(path.join(tmp, "open-link-"));
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	const opened: string[] = [];
	ui = await Effect.runPromise(
		ChatUI.open(
			{
				conversation,
				header: { left: chatTitle(session.agent, session.model, dir) },
				openLink: href =>
					Effect.sync(() => {
						opened.push(href);
					}),
			},
			setup.renderer,
		),
	);
	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: "before\n".repeat(30) + "[Middle](https://example.org)\n" + "after\n".repeat(30),
	});
	await setup.mockInput.typeText("draft");
	await setup.renderOnce();
	transcriptKey(setup, "p");
	await setup.renderOnce();
	assert.match(setup.captureCharFrame(), /Middle/);
	setup.mockInput.pressEnter();
	await setup.renderOnce();
	assert.deepEqual(opened, ["https://example.org/"]);
	assert.equal(session.sent.length, 0);
	assert.match(setup.captureCharFrame(), /draft/);
});

test("a selected provisional link moves into work when a tool confirms progress", async () => {
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "inferred-link-")));
	conversation.record({ kind: "message", text: "[Earlier](https://example.org/early)" });
	await frame(() => text().includes("Earlier"), "provisional message");
	transcriptKey(t, "n");
	await frame(() => text().includes("https://example.org/early"), "provisional link");
	conversation.record({ kind: "message", phase: "commentary", text: "[Later](https://example.org/late)" });
	conversation.record({ kind: "tool", name: "Check", id: "c" });
	await frame(() => text().includes("work selected") && !text().includes("https:"), "selection falls back to work");
	t.mockInput.pressKey("z");
	await frame(() => text().includes("Earlier"), "expanded work");
	for (const label of ["https://example.org/early", "https://example.org/late", "Check selected"]) {
		transcriptKey(t, "n");
		await frame(() => text().includes(label), label);
	}
});

test("agent replies render local Markdown images inline in order without persisting or attaching", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "md-images-reply-"));
	fs.writeFileSync(path.join(dir, "one.png"), redOverBlue(16, 8));
	fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
	const secondPath = path.join(dir, "sub", "two.png");
	fs.writeFileSync(secondPath, redOverBlue(32, 16));
	const { t, conversation, transcript, ui, frame, text } = await open(dir, { width: 80, height: 40 });

	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: `Before\n\n![first](one.png)\n\nMiddle\n\n![second](${pathToFileURL(secondPath).href})\n\nAfter`,
	});
	const screen = await frame(f => !!picture(f) && text().includes("After"), "inline Markdown images");
	const lines = text().split("\n");
	const beforeY = lines.findIndex(line => line.includes("Before"));
	const middleY = lines.findIndex(line => line.includes("Middle"));
	const afterY = lines.findIndex(line => line.includes("After"));
	assert.ok(beforeY >= 0 && middleY > beforeY && afterY > middleY, "text stays in order");

	const firstPic = picture(screen, beforeY + 1, middleY);
	const secondPic = picture(screen, middleY + 1, afterY);
	assert.ok(firstPic && secondPic, "both local Markdown images render between their surrounding paragraphs");
	assertRedOverBlue(firstPic);
	assertRedOverBlue(secondPic);
	assert.deepEqual({ cols: firstPic.cols, rows: firstPic.rows }, { cols: 16, rows: 4 });
	assert.deepEqual({ cols: secondPic.cols, rows: secondPic.rows }, { cols: 32, rows: 8 });

	// Ephemeral only: no attachment numbers, no reattach, no disk copies, no transcript attachments.
	assert.equal(ui.views.length, 0);
	assert.equal(ui.pending.length, 0);
	assert.ok(!fs.existsSync(path.join(dir, "attachments")));
	assert.equal(readTranscript(transcript)[0]?.attachments, undefined);
	assert.doesNotMatch(text(), /#1|\[a\]ttach|from agent/);

	// Select and fold with keyboard; `a` does not attach an ephemeral Markdown image.
	transcriptKey(t, "n");
	await frame(() => text().includes("image selected") && text().includes("z fold"), "selected inline image");
	t.mockInput.pressKey("a");
	await t.renderOnce();
	assert.equal(ui.pending.length, 0, "ephemeral Markdown images cannot be reattached");
	const rowOf = (needle: string) =>
		text()
			.split("\n")
			.findIndex(line => line.includes(needle));
	t.mockInput.pressKey("z");
	await frame(
		f => !picture(f, rowOf("Before") + 1, rowOf("Middle")) && text().includes("[▣ first · 16×8 ▸]"),
		"folded first Markdown image",
	);
	t.mockInput.pressKey("z");
	await frame(f => !!picture(f, rowOf("Before") + 1, rowOf("Middle")), "unfolded first Markdown image");

	// Resizing refits without re-opening image files on disk.
	const openSpy = spyOn(fs, "openSync");
	try {
		t.resize(30, 40);
		await frame(f => (picture(f, rowOf("Middle") + 1, rowOf("After"))?.cols ?? 99) < 32, "resized Markdown image");
		assert.equal(openSpy.mock.calls.length, 0, "resize refits without reloading from disk");
	} finally {
		openSpy.mockRestore();
	}
});

test("child reports render local Markdown images inside the foldable body without reloading on toggle", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "md-images-child-"));
	fs.writeFileSync(path.join(dir, "report.png"), redOverBlue(16, 8));
	const { t, conversation, ui, frame, text } = await open(dir, { width: 80, height: 30 });

	conversation.send(await delivery("c-1", "Report top\n\n![child shot](report.png)\n\nReport bottom"), "pirex", [], {
		from: "c-1",
		agent: "codex",
	});
	await frame(() => text().includes("▸ ✓ finished"), "collapsed child report");
	assert.equal(picture(t.captureSpans()), undefined, "collapsed child report hides Markdown images");
	assert.doesNotMatch(text(), /▣/, "ephemeral Markdown images are not counted as carried attachments");
	assert.equal(ui.views.length, 0);

	// Collapsed child report's image is skipped by Alt-n until expanded.
	transcriptKey(t, "n");
	await frame(() => text().includes("c-1 result selected"), "selected child report");
	transcriptKey(t, "n");
	await t.renderOnce();
	assert.match(text(), /c-1 result selected/, "hidden child image is skipped while collapsed");

	// Expand and collapse without touching disk again.
	const openSpy = spyOn(fs, "openSync");
	try {
		t.mockInput.pressKey("z");
		const screen = await frame(f => !!picture(f) && text().includes("Report bottom"), "expanded child report image");
		const lines = text().split("\n");
		const topY = lines.findIndex(line => line.includes("Report top"));
		const bottomY = lines.findIndex(line => line.includes("Report bottom"));
		const pic = picture(screen, topY + 1, bottomY);
		assert.ok(pic, "child report image renders between Report top and Report bottom");
		assertRedOverBlue(pic);

		transcriptKey(t, "n");
		await frame(() => text().includes("image selected"), "selected image inside expanded child report");
		t.mockInput.pressKey("z");
		await frame(f => !picture(f) && text().includes("[▣ child shot · 16×8 ▸]"), "folded child report image");
		transcriptKey(t, "p");
		await frame(() => text().includes("c-1 result selected"), "back on child report");
		t.mockInput.pressKey("z");
		await frame(() => !text().includes("Report top"), "re-collapsed child report");
		assert.equal(openSpy.mock.calls.length, 0, "toggling child report never reloads from disk");
	} finally {
		openSpy.mockRestore();
	}
	assert.ok(!fs.existsSync(path.join(dir, "attachments")));
});

test("rejected, missing, remote, invalid, display-caption, code and user-prompt image syntax never renders previews", async () => {
	const parentDir = fs.mkdtempSync(path.join(tmp, "md-images-guard-"));
	const dir = path.join(parentDir, "ws");
	fs.mkdirSync(dir, { recursive: true });
	const png = redOverBlue(16, 8);
	fs.writeFileSync(path.join(dir, "real.png"), png);
	fs.writeFileSync(path.join(dir, "corrupt.png"), "not a valid png");
	fs.writeFileSync(path.join(parentDir, "outside.png"), png);
	linkFile(path.join(parentDir, "outside.png"), path.join(dir, "escape.png"));

	const { t, conversation, frame, type, text } = await open(dir, { width: 90, height: 40 });
	await type("![prompt](real.png)");
	await frame(() => text().includes("![prompt](real.png)"), "literal user prompt");

	conversation.record({
		kind: "media",
		display: true,
		text: "Display caption ![caption](real.png)",
	});
	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: [
			"Inline `![code](real.png)` stays literal.",
			"",
			"```md",
			"![fenced](real.png)",
			"```",
			"",
			"Remote ![remote](https://example.org/pic.png) and missing ![missing](/tmp/pirex-missing-image.png).",
			"Outside ![out](../outside.png), symlink ![esc](escape.png), corrupt ![bad](corrupt.png).",
		].join("\n"),
	});
	await frame(() => text().includes("[image: bad]"), "fallback image labels");
	assert.equal(picture(t.captureSpans()), undefined, "none of the guarded references render a preview");
	assert.match(text(), /!\[prompt\]\(real\.png\)/);
	assert.match(text(), /!\[code\]\(real\.png\)/);
	assert.match(text(), /!\[fenced\]\(real\.png\)/);
	assert.match(text(), /\[image: caption\] \(real\.png\)/);
	assert.match(text(), /\[image: out\] \(\.\.\/outside\.png\)/);
	assert.match(text(), /\[image: esc\] \(escape\.png\)/);
	assert.match(text(), /\[image: bad\] \(corrupt\.png\)/);

	// Remote and missing absolute image fallbacks remain selectable links with Alt-n, after the code block.
	transcriptKey(t, "n");
	await frame(() => text().includes("code selected"), "code block");
	transcriptKey(t, "n");
	await frame(() => text().includes("https://example.org/pic.png") && text().includes("link selected"), "remote link");
	transcriptKey(t, "n");
	await frame(
		() => text().includes("/tmp/pirex-missing-image.png") && text().includes("link selected"),
		"missing link",
	);
});

test("inline Markdown images bound attempts and previews per message and clean up on provisional work promotion", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "md-images-bounds-"));
	const png = redOverBlue(8, 4);
	for (let i = 0; i < MAX_MARKDOWN_IMAGES + 3; i++) {
		fs.writeFileSync(path.join(dir, `img-${i}.png`), png);
	}

	// Unit check of attempt bounding and per-message deduplication.
	const thumbs = new Thumbnails();
	try {
		const calls: string[] = [];
		const resolve = markdownImageResolver(dir, thumbs, href => {
			calls.push(href);
			return undefined;
		});
		// Remote URLs never invoke the local loader or consume local attempts.
		assert.equal(resolve({ alt: "r", href: "https://example.org/a.png" }), undefined);
		assert.equal(calls.length, 0);
		// Duplicate hrefs only invoke the loader once.
		assert.equal(resolve({ alt: "d1", href: "dup.png" }), undefined);
		assert.equal(resolve({ alt: "d2", href: "dup.png" }), undefined);
		assert.equal(calls.length, 1);
		for (let i = 0; i < MAX_MARKDOWN_IMAGES + 5; i++) resolve({ alt: `m${i}`, href: `missing-${i}.png` });
		assert.equal(calls.length, MAX_MARKDOWN_IMAGES, "distinct load attempts are capped per message");
	} finally {
		thumbs.dispose();
	}

	// UI check: message with more than MAX_MARKDOWN_IMAGES local images caps previews and falls back cleanly.
	const { t, conversation, frame, text } = await open(dir, { width: 80, height: 60 });
	const lines = Array.from({ length: MAX_MARKDOWN_IMAGES + 3 }, (_, i) => `![p${i}](img-${i}.png)`).join("\n");
	conversation.record({ kind: "message", phase: "final_answer", text: lines });
	await frame(() => text().includes(`[image: p${MAX_MARKDOWN_IMAGES}]`), "overflow images fall back");
	const countImages = (node: Renderable): number =>
		(node instanceof ImageRenderable ? 1 : 0) + node.getChildren().reduce((n, c) => n + countImages(c), 0);
	assert.equal(countImages(t.renderer.root), MAX_MARKDOWN_IMAGES, "rendered inline previews are capped per message");
	assert.match(text(), new RegExp(`\\[image: p${MAX_MARKDOWN_IMAGES + 2}\\]`));

	// Provisional message with an inline Markdown image reconciles cleanly when a later tool promotes it to work.
	conversation.record({ kind: "message", text: "Checking ![prov](img-0.png)" });
	await frame(() => countImages(t.renderer.root) === MAX_MARKDOWN_IMAGES + 1, "provisional image rendered");
	transcriptKey(t, "p");
	await frame(() => text().includes("image selected"), "selected provisional image");
	conversation.record({ kind: "tool", name: "Inspect", id: "t1" });
	await frame(() => text().includes("work selected"), "selection falls back to work on promotion");
	assert.equal(countImages(t.renderer.root), MAX_MARKDOWN_IMAGES, "promoted provisional image is destroyed");
});

test("a command that breaks says so, and an interrupted one stays quiet", async () => {
	let start: Effect.Effect<void> = Effect.interrupt;
	const { frame, text, type } = await open(fs.mkdtempSync(path.join(tmp, "defect-")), {
		details: () => {
			throw new Error("result.json is malformed");
		},
		models: {
			providers: () => [],
			listModels: () => Effect.succeed([]),
			open: () => Effect.die("unused"),
			newSession: () => start,
		},
	});
	await type("/status");
	await frame(() => text().includes("· result.json is malformed"), "the defect");
	await type("/new");
	await frame(() => !text().includes("starting a new session"), "the composer back after the interruption");
	start = Effect.die(new Error("provider broke"));
	await type("/new");
	await frame(() => text().includes("· provider broke"), "the second defect");
	assert.equal(text().match(/^ *· /gm)?.length, 2, "nothing about the interruption");
});

test("a pane that fails to open gives the terminal back first", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "open-fails-"));
	const conversation = new Conversation(new FakeSession(), path.join(dir, "transcript.jsonl"));
	const header = { left: chatTitle("fake", undefined, dir) };
	const fails = async (options: ChatOptions, message: string) => {
		setup = await createTestRenderer({ width: 80, height: 20 });
		const { renderer } = setup;
		let closed = false;
		void renderer.closed.then(() => (closed = true));
		const error = await Effect.runPromise(Effect.flip(ChatUI.open(options, renderer)));
		assert.ok(error instanceof Error);
		assert.equal(error.message, message);
		assert.ok(renderer.isDestroyed && closed);
	};

	const serve = spyOn(Bun, "serve").mockImplementation(() => {
		throw new Error("no free port");
	});
	try {
		await fails({ header, conversation, cwd: dir }, "no free port");
	} finally {
		serve.mockRestore();
	}
	const broken = {
		header,
		conversation,
		cwd: dir,
		get replay(): never {
			throw new Error("bad transcript");
		},
	};
	await fails(broken, "bad transcript");
});

test("busy Enter queues above the composer and idle sends FIFO without consuming the next draft", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "queue-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	const { session, ui, frame, text, type, t } = await open(dir);
	await type("work");
	ui.attachFile("notes.md");
	await type("first addition");
	await type("second addition");
	await frame(() => text().includes("queued (2)") && text().includes("second addition"), "two queued previews");
	assert.ok(text().indexOf("first addition") < text().indexOf("second addition"));
	assert.ok(text().indexOf("second addition") < text().indexOf("Enter queues · Ctrl+Enter steers now"));
	assert.ok(text().includes("[notes.md]"));
	assert.equal(session.sent.length, 1);
	assert.ok(ui.hasPendingInteraction);
	assert.equal(ui.pending.length, 0);
	await t.mockInput.typeText("still writing");
	session.end();
	await frame(() => text().includes("queued (1)"), "one left");
	assert.equal(session.sent.length, 2);
	assert.equal(session.sent[1]?.text, "first addition");
	assert.equal(session.sent[1]?.attachments[0]?.name, "notes.md");
	session.end();
	await frame(() => !text().includes("queued (") && text().includes("│ still writing"), "draft intact");
	assert.deepEqual(session.sent[2], { text: "second addition", attachments: [] });
});

test("Backspace edits the last queued steer with its pill and Ctrl+Enter flushes FIFO plus draft once", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "flush-"));
	fs.writeFileSync(path.join(dir, "shot.png"), redOverBlue(64, 32));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	const { session, ui, frame, text, type, t } = await open(dir);
	await type("work");
	await type("one");
	await t.mockInput.typeText("see ");
	ui.attachFile("shot.png");
	await type(" here");
	await frame(() => text().includes("[shot.png] see here"), "preview with image");
	assert.equal(ui.pending.length, 0);
	ui.attachFile("notes.md");
	t.mockInput.pressBackspace();
	assert.equal(ui.pending.length, 0);
	t.mockInput.pressBackspace();
	await frame(() => text().includes("see [▣ shot.png] here") && text().includes("queued (1)"), "restored pill");
	await type(" too");
	ui.attachFile("notes.md");
	await t.mockInput.typeText("three");
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEnter({ ctrl: true });
	await frame(() => !text().includes("queued (") && !ui.pending.length, "queue flushed");
	assert.equal(session.sent.length, 2);
	assert.equal(session.sent[1]?.immediate, true);
	assert.equal(session.sent[1]?.text, "one\n\nsee here too\n\nthree");
	assert.deepEqual(
		session.sent[1]?.attachments.map(a => a.name),
		["shot.png", "notes.md"],
	);
	assert.equal(ui.hasPendingInteraction, false);
});

test("queued steers survive approvals and commands, guard thread changes and clear on cancel", async () => {
	const { session, ui, frame, text, type } = await open(fs.mkdtempSync(path.join(tmp, "queue-commands-")));
	await type("work");
	await type("later");
	for (const reply of ["y", "n"]) {
		const approval = Effect.runPromise(session.ask("continue"));
		await type(reply);
		assert.equal(await approval, reply === "y");
	}
	await type("/status");
	await frame(() => text().includes("Pirex  run r-test"), "status");
	for (const command of ["/new", "/resume"]) {
		await type(command);
		await frame(() => text().includes("Send or remove queued steers first"), command);
	}
	assert.equal(session.sent.length, 1);
	assert.ok(ui.hasPendingInteraction);
	await type("/cancel");
	await frame(() => text().includes("cleared queued steers") && !ui.hasPendingInteraction, "cancelled");
	session.end();
	await Promise.resolve();
	assert.equal(session.sent.length, 1);
});

test("queued steer waits for the model picker to close and model changes to settle", async () => {
	const models: ModelSource = {
		providers: () => [{ id: "fake", label: "Fake", current: true }],
		listModels: () => Effect.succeed([]),
		open: provider =>
			Effect.succeed({
				provider,
				context: "active" as const,
				handoff: undefined,
				models: [{ id: "quick", label: "Quick" }],
				close: Effect.void,
				select: () => Effect.succeed("applied" as const),
			}),
	};
	const { session, conversation, frame, text, type, t } = await open(fs.mkdtempSync(path.join(tmp, "queue-picker-")), {
		models,
	});
	await type("work");
	await type("later");
	await type("/model");
	await frame(() => text().includes("Switch Model"), "picker");
	session.end();
	await t.renderOnce();
	assert.equal(session.sent.length, 1);
	let release!: () => void;
	Effect.runFork(
		conversation.hold(
			Effect.callback<void>(resume => {
				release = () => resume(Effect.void);
			}),
		),
	);
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Switch Model"), "picker closed");
	assert.equal(session.sent.length, 1);
	release();
	await frame(() => session.sent.length === 2, "queued steer after model change");
	assert.equal(session.sent[1]?.text, "later");
});

test("an oversized immediate batch preserves attachment-only steers and the draft", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "queue-limit-"));
	fs.writeFileSync(path.join(dir, "notes.md"), "notes");
	const { session, ui, frame, text, type, t } = await open(dir);
	await type("work");
	for (let i = 0; i < 10; i++) {
		ui.attachFile("notes.md");
		t.mockInput.pressEnter();
	}
	ui.attachFile("notes.md");
	await t.mockInput.typeText("last");
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressEnter({ ctrl: true });
	await frame(() => text().includes("at most 10 attachments") && text().includes("│ last"), "batch refused");
	assert.equal(session.sent.length, 1);
	assert.equal(ui.pending.length, 1);
	assert.ok(text().includes("queued (10)"));
	session.end();
	await frame(() => text().includes("queued (9)"), "oldest attachment sent separately");
	assert.equal(session.sent[1]?.text, "");
	assert.equal(session.sent[1]?.attachments[0]?.name, "notes.md");
});

test("a message during a usage wait wakes the agent immediately", async () => {
	const { session, conversation, type } = await open(fs.mkdtempSync(path.join(tmp, "wake-")));
	await type("work");
	session.limit();
	assert.ok(conversation.usageWait);
	await type("try this");
	assert.equal(conversation.usageWait, undefined);
	// The agent never took "work": the limit refused it, so it goes along.
	assert.deepEqual(session.sent[1], { text: "work\n\ntry this", attachments: [] });
});

test("Ctrl+Enter sends an immediate steering message while busy, withdraws pending approvals, and sends normally when idle", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "ctrl-enter-"));
	const { t, session, conversation, frame, text } = await open(dir, { width: 100, height: 30 });
	const kitty = createMockKeys(t.renderer, { kittyKeyboard: true });

	// When idle, Ctrl+Enter sends normally without setting immediate.
	await t.mockInput.typeText("first task");
	kitty.pressEnter({ ctrl: true });
	await frame(() => session.sent.length === 1 && text().includes("Ctrl+Enter steers now"), "first task sent and busy");
	assert.equal(session.sent[0]?.text, "first task");
	assert.equal(session.sent[0]?.immediate, undefined);

	// Plain Enter holds the steer until Ctrl+Enter with an empty composer.
	await t.mockInput.typeText("normal steer");
	t.mockInput.pressEnter();
	await frame(() => text().includes("queued (1)"), "normal steer queued");
	assert.equal(session.sent.length, 1);
	kitty.pressEnter({ ctrl: true });
	await frame(() => session.sent.length === 2, "queued steer sent");
	assert.equal(session.sent[1]?.text, "normal steer");
	assert.equal(session.sent[1]?.immediate, true);

	// Ctrl+Enter (Kitty CSI u) while busy sends an immediate steer and withdraws any pending approval.
	const approval = Effect.runPromise(session.ask("run rm -rf tmp"));
	await frame(() => text().includes("approve? y / n"), "approval prompt shown");
	await t.mockInput.typeText("stop, do not run that");
	kitty.pressEnter({ ctrl: true });
	await frame(() => session.sent.length === 3, "immediate steer sent");
	assert.equal(await approval, false, "pending approval declined when immediately steering");
	assert.equal(session.sent[2]?.text, "stop, do not run that");
	assert.equal(session.sent[2]?.immediate, true);
	assert.ok(
		conversation.recorded.some(e => e.kind === "steer" && e.text === "stop, do not run that"),
		"recorded as a steer in the transcript",
	);

	// modifyOtherKeys Ctrl+Enter (\x1b[27;5;13~) also triggers immediate steering.
	await t.mockInput.typeText("second urgent steer");
	t.renderer.stdin.emit("data", Buffer.from("\x1b[27;5;13~"));
	await frame(() => session.sent.length === 4, "modifyOtherKeys immediate steer sent");
	assert.equal(session.sent[3]?.text, "second urgent steer");
	assert.equal(session.sent[3]?.immediate, true);

	// /help documents Ctrl+Enter.
	session.end();
	await frame(() => text().includes("idle"), "idle again");
	await t.mockInput.typeText("/help");
	t.mockInput.pressEnter();
	await frame(() => text().includes("Ctrl+Enter"), "/help lists Ctrl+Enter");
});

test("image pills act as 1 atomic character across arrows, Backspace, Delete, Ctrl-W/U/C, and Undo", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "pills-atomic-"));
	for (const name of ["a.png", "b.png", "c.png"]) {
		fs.writeFileSync(
			path.join(dir, name),
			encodePng(8, 4, () => [name.charCodeAt(0), 60, 120, 255]),
		);
	}
	const { t, ui, frame, type, text } = await open(dir, { width: 90, height: 30 });

	// 1. Attaching an image inserts a bold cyan-background pill with no trailing space.
	await type("/attach a.png");
	const pillFrame = await frame(() => ui.pending.length === 1 && text().includes("[▣ a.png]"), "pill rendered");
	assert.equal(ui.hasPendingInteraction, true);
	const pillSpan = pillFrame.lines.flatMap(l => l.spans).find(s => s.text.includes("[▣ a.png]"));
	assert.ok(pillSpan, "pill span rendered");
	assert.deepEqual(pillSpan.fg.toInts(), COLORS.bg.toInts());
	assert.deepEqual(pillSpan.bg.toInts(), COLORS.cyan.toInts());
	assert.equal(pillSpan.attributes & TextAttributes.BOLD, TextAttributes.BOLD);
	assert.match(text(), /⌫\/Del pill removes/);

	// 2. Left jumps straight across the entire pill; typing inserts before it (never inside).
	t.mockInput.pressArrow("left");
	await t.mockInput.typeText("X");
	await frame(() => text().includes("X[▣ a.png]"), "Left jumped over entire pill");

	// 3. Right jumps straight across the entire pill; typing inserts after it (never inside).
	t.mockInput.pressArrow("right");
	await t.mockInput.typeText("Y");
	await frame(() => text().includes("X[▣ a.png]Y"), "Right jumped over entire pill");

	// 4. Delete at the left edge deletes the entire pill in 1 keypress and removes it from ui.pending.
	t.mockInput.pressArrow("left"); // before Y (at right edge of pill)
	t.mockInput.pressArrow("left"); // jumps to left edge of pill (between X and pill)
	t.mockInput.pressKey("DELETE");
	await frame(
		() => ui.pending.length === 0 && text().includes("XY") && !text().includes("[▣ a.png]"),
		"Delete removed pill",
	);
	assert.equal(ui.chips.length, 0);

	// 5. Undo (Cmd+Z via Kitty keyboard) restores both the pill extmark and the pending image attachment.
	createMockKeys(t.renderer, { kittyKeyboard: true }).pressKey("z", { super: true });
	await frame(() => ui.pending.length === 1 && text().includes("X[▣ a.png]Y"), "Undo restored pill and pending image");
	assert.equal(ui.pending[0]?.name, "a.png");

	// 6. Ctrl-C clears the composer and removes all image attachments.
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => ui.pending.length === 0 && text().includes("type a message"), "Ctrl-C cleared pill and tray");
	assert.equal(ui.hasPendingInteraction, false);

	// 7. Backspace immediately after attaching removes the pill in 1 keypress (no stray space).
	await type("/attach a.png b.png c.png");
	await frame(() => ui.pending.length === 3 && text().includes("[▣ a.png][▣ b.png][▣ c.png]"), "three pills");

	// Deleting the middle pill removes only b.png, keeping a.png and c.png intact.
	t.mockInput.pressArrow("left"); // jumps before c.png (right edge of b.png)
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 2 && !text().includes("[▣ b.png]"), "Backspace deleted middle pill");
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png", "c.png"],
	);
	assert.ok(text().includes("[▣ a.png][▣ c.png]"));

	// Ctrl-D at the left edge of c.png deletes c.png (and does NOT exit while pills exist).
	t.mockInput.pressKey("d", { ctrl: true });
	await frame(() => ui.pending.length === 1 && !text().includes("[▣ c.png]"), "Ctrl-D deleted c.png forward");
	assert.equal(ui.exitReason, undefined);
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png"],
	);

	// Ctrl-W deletes the entire pill cleanly without leaving partial pill text.
	t.mockInput.pressArrow("right"); // at right edge of a.png
	t.mockInput.pressKey("w", { ctrl: true });
	await frame(() => ui.pending.length === 0 && text().includes("type a message"), "Ctrl-W deleted whole pill");

	// Ctrl-U removes pills before the cursor on the line.
	await type("/attach a.png b.png");
	await frame(() => ui.pending.length === 2, "two pills before Ctrl-U");
	t.mockInput.pressKey("u", { ctrl: true });
	await frame(() => ui.pending.length === 0 && text().includes("type a message"), "Ctrl-U removed all pills on line");
});

test("image pills strip cleanly on send and interoperate with slash commands and @ mentions", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "pills-send-"));
	for (const name of ["shot.png", "a.png", "b.png", "d.png", "foo @2x.png"]) {
		fs.writeFileSync(
			path.join(dir, name),
			encodePng(8, 4, () => [name.charCodeAt(0), 100, 180, 255]),
		);
	}
	fs.writeFileSync(path.join(dir, "readme.txt"), "hello\n");
	const { t, session, ui, frame, type, text } = await open(dir, { width: 90, height: 30 });

	// 1. Sending only an image pill sends text: "" with the attachment.
	await type("/attach shot.png");
	await frame(() => ui.pending.length === 1 && text().includes("[▣ shot.png]"), "shot pill attached");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1 && ui.pending.length === 0, "sent image-only message");
	assert.equal(session.sent[0]?.text, "");
	assert.deepEqual(
		session.sent[0]?.attachments.map(a => a.name),
		["shot.png"],
	);
	session.end();

	// 2. Typing "look at <pill> please" collapses redundant double space cleanly.
	await t.mockInput.typeText("look at ");
	ui.attachFile("shot.png");
	await t.mockInput.typeText(" please");
	await frame(() => text().includes("look at [▣ shot.png] please"), "inline pill between words");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 2 && ui.pending.length === 0, "sent inline pill prompt");
	assert.equal(session.sent[1]?.text, "look at please");
	assert.deepEqual(
		session.sent[1]?.attachments.map(a => a.name),
		["shot.png"],
	);
	session.end();

	// 3. Slash commands (/attach, /detach, /help, Tab completion) work alongside existing image pills without wiping them.
	await type("/attach a.png b.png");
	await frame(() => ui.pending.length === 2 && text().includes("[▣ a.png][▣ b.png]"), "two pills ready");
	await t.mockInput.typeText("/att");
	await frame(
		() => text().includes("/attach") && text().includes("Tab complete"),
		"slash suggestion opens after pills",
	);
	t.mockInput.pressTab();
	await frame(() => text().includes("[▣ a.png][▣ b.png]/attach "), "Tab completed command without wiping pills");
	await t.mockInput.typeText("d.png");
	t.mockInput.pressEnter();
	await frame(
		() => ui.pending.length === 3 && text().includes("[▣ a.png][▣ b.png][▣ d.png]"),
		"added third pill via /attach",
	);
	await type("/detach 2");
	await frame(() => ui.pending.length === 2 && !text().includes("[▣ b.png]"), "detached middle pill via /detach");
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png", "d.png"],
	);
	await type("/help");
	await frame(
		() => text().includes("delete an image pill"),
		"/help works with pills present and documents pill deletion",
	);
	assert.deepEqual(
		ui.pending.map(a => a.name),
		["a.png", "d.png"],
	);
	await type("/detach all");
	await frame(() => ui.pending.length === 0 && !text().includes("[▣"), "/detach all cleared pills and tray");

	// 4. @ mention detection never falsely triggers on "@" inside an image pill filename,
	//    but typing "@read" after a pill DOES trigger and inserts cleanly without disturbing the pill.
	ui.attachFile("foo @2x.png");
	await frame(() => ui.pending.length === 1 && text().includes("[▣ foo @2x.png]"), "pill with @ in filename");
	assert.doesNotMatch(text(), /Tab\/Enter insert/, "@ inside image pill must not trigger mention picker");
	await t.mockInput.typeText("check");
	await frame(() => text().includes("[▣ foo @2x.png]check"), "text after pill with @");
	assert.doesNotMatch(text(), /Tab\/Enter insert/, "typing after pill with @ must not trigger mention picker");
	await t.mockInput.typeText(" @read");
	await frame(() => text().includes("@readme.txt") && text().includes("Tab/Enter insert"), "mention picker opens");
	t.mockInput.pressTab();
	await frame(() => text().includes("[▣ foo @2x.png]check @readme.txt "), "mention inserted while preserving pill");
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 3 && ui.pending.length === 0, "sent mention + pill");
	assert.equal(session.sent[2]?.text, "check @readme.txt");
	assert.deepEqual(
		session.sent[2]?.attachments.map(a => a.name),
		["foo @2x.png"],
	);
});

test("fenced code blocks in assistant replies syntax-highlight via Tree-sitter and copy without frame chrome", async () => {
	const copied: string[] = [];
	const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "md-code-hl-")), { copied });
	conversation.record({
		kind: "message",
		phase: "final_answer",
		text: '```ts\nconst answer: number = 42;\nconst label = "ok";\n```',
	});
	const screen = await frame(f => {
		const spans = f.lines.flatMap(l => l.spans);
		const kw = spans.find(s => s.text.trim() === "const");
		const str = spans.find(s => s.text.trim() === '"ok"');
		return (
			kw?.fg.buffer.every((v, i) => v === COLORS.magenta.buffer[i]) === true &&
			str?.fg.buffer.every((v, i) => v === COLORS.green.buffer[i]) === true
		);
	}, "syntax-highlighted TypeScript code block");
	assert.match(text(), /╭ ts/);
	const spans = screen.lines.flatMap(l => l.spans);
	const num = spans.find(s => s.text.trim() === "42");
	assert.ok(num);
	assert.deepEqual(num.fg.buffer, COLORS.yellow.buffer, "number token highlighted yellow");

	const lines = text().split("\n");
	const firstY = lines.findIndex(line => line.includes("const answer"));
	const secondY = lines.findIndex(line => line.includes("const label"));
	assert.ok(firstY >= 0 && secondY === firstY + 1);
	const barX = lines[firstY]!.indexOf("▏");
	await t.mockMouse.drag(barX, firstY, lines[secondY]!.indexOf(";") + 1, secondY);
	assert.deepEqual(copied, ['const answer: number = 42;\nconst label = "ok";']);
});

test("math upgrades after resolution, refits, and folds independently of inline graphics", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "math-")));
		conversation.record({ kind: "message", text: "Before $x^2$ after\n\n$$\\frac{1}{2}$$" });
		await frame(() => text().includes("x^2") && text().includes("frac"), "headless math source");
		const resolution = (width: number, height: number) =>
			Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width, height } });
		resolution(800, 800);
		const kitty = () => draw.mock.calls.filter(call => call[11] === "kitty");
		await frame(
			() => kitty().some(call => call[4] === 1 && call[6] === 20) && kitty().some(call => call[4] > 1),
			"both Kitty formulas",
		);
		assert.doesNotMatch(text(), /x\^2|frac/);
		draw.mockClear();
		t.renderer.emit("palette", { defaultForeground: "#ff0000" });
		await frame(() => kitty().some(call => call[4] === 1), "recolored inline math");
		const pixels = kitty()
			.find(call => call[4] === 1)![0]
			.raw().data;
		assert.ok(
			pixels.some(
				(red, i) => i % 4 === 0 && red === 255 && pixels[i + 1] === 0 && pixels[i + 2] === 0 && pixels[i + 3]! > 128,
			),
		);
		transcriptKey(t, "p");
		await t.renderOnce();
		t.mockInput.pressKey("z");
		await frame(() => text().includes("frac"), "folded display source");
		assert.ok(!text().includes("x^2"));
		t.mockInput.pressKey(" ");
		await frame(() => !text().includes("frac"), "expanded display");
		t.resize(60, 40);
		resolution(720, 960);
		await frame(() => kitty().some(call => call[4] === 1 && call[6] === 24), "refitted inline math");
	} finally {
		draw.mockRestore();
	}
});

test("peer messages, display captions and opened child replies draw inline math", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const { t, conversation, frame, text } = await open(fs.mkdtempSync(path.join(tmp, "math-senders-")));
		Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width: 800, height: 800 } });
		const drawn = () =>
			new Set(draw.mock.calls.filter(call => call[11] === "kitty" && call[4] === 1).map(call => call[2])).size;
		conversation.record({ kind: "pirex", name: "message", from: "parent", text: "Peer $a^2$" });
		conversation.record({ kind: "media", text: "Caption $b^2$" });
		await frame(() => drawn() >= 2 && text().includes("Peer") && text().includes("Caption"), "peer and display math");
		conversation.send(await delivery("c-1", "Answer $c^2$"), "pirex", [], { from: "c-1", agent: "codex" });
		await frame(() => text().includes("▸ ✓ finished"), "child report");
		assert.ok(!text().includes("Answer"));
		transcriptKey(t, "p");
		await frame(() => text().includes("c-1 result selected"), "child selected");
		draw.mockClear();
		t.mockInput.pressKey("z");
		await frame(() => drawn() >= 3 && text().includes("Answer"), "math inside child report");
	} finally {
		draw.mockRestore();
	}
});

test("image surfaces ignore clicks while full-resolution links and Enter remain available", async () => {
	await Effect.runPromise(initMermaidEngine());
	const dir = fs.mkdtempSync(path.join(tmp, "click-open-images-"));
	const localImg = path.join(dir, "diagram.png");
	fs.writeFileSync(localImg, redOverBlue(16, 8));
	const childImg = path.join(dir, "child.png");
	fs.writeFileSync(childImg, redOverBlue(16, 8));

	const opened: string[] = [];
	const { t, conversation, frame, text } = await open(dir, { width: 80, height: 40, opened });

	// 1. Markdown preview in an agent reply.
	conversation.record({ kind: "message", phase: "final_answer", text: "See ![Local](diagram.png)" });
	const mdScreen = await frame(f => !!picture(f) && text().includes("See"), "local Markdown image");
	const mdPic = picture(mdScreen)!;
	await t.mockMouse.click(mdPic.x, mdPic.y);
	await t.renderOnce();
	assert.deepEqual(opened, []);
	assert.deepEqual(imageLinks(t.renderer.root), [pathToFileURL(realPath(localImg)).href]);
	assert.ok(picture(t.captureSpans()), "Markdown image stays expanded on click");

	transcriptKey(t, "p");
	await frame(() => text().includes("image selected"), "Markdown image selected");
	const localLink = pathToFileURL(realPath(localImg)).href;
	t.mockInput.pressEnter();
	await t.renderOnce();
	assert.equal(opened.length, 1);
	await assertServes(opened[0], localImg);
	t.mockInput.pressKey("z");
	const foldedMd = await frame(f => !picture(f) && text().includes("[▣ Local"), "Markdown image folded");
	assert.deepEqual(imageLinks(t.renderer.root), []);
	const mdChip = cells(foldedMd).find(c => c.ch === "▸")!;
	await t.mockMouse.click(mdChip.x, mdChip.y);
	await frame(f => !!picture(f) && !text().includes("[▣ Local"), "Markdown image unfolded by clicking chip");
	assert.deepEqual(imageLinks(t.renderer.root), [localLink]);

	// 2. Markdown preview inside an opened child report.
	conversation.send(await delivery("c-1", "Child ![Shot](child.png)"), "pirex", [], { from: "c-1", agent: "codex" });
	const replyRow = await frame(() => text().includes("▸ ✓ finished"), "child report");
	const replyArrow = cells(replyRow).find(c => c.ch === "▸")!;
	await t.mockMouse.click(replyArrow.x, replyArrow.y);
	const childScreen = await frame(f => !!picture(f, replyArrow.y) && text().includes("Child"), "child Markdown image");
	const childPic = picture(childScreen, replyArrow.y)!;
	await t.mockMouse.click(childPic.x, childPic.y);
	await t.renderOnce();
	assert.equal(opened.length, 1);
	const links = [localLink, pathToFileURL(realPath(childImg)).href];
	assert.deepEqual(imageLinks(t.renderer.root), links);

	t.mockInput.pressKey("ESCAPE");
	await t.renderOnce();
	// 3. Rendered Mermaid diagram opens a full-size SVG via openLink without folding.
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width: 640, height: 640 } });
		const wideMermaid =
			"```mermaid\nflowchart LR\n  A[Start Process] --> B[Validate Input] --> C[Transform Data] --> D[Done]\n```";
		conversation.record({ kind: "message", phase: "final_answer", text: wideMermaid });
		await frame(() => draw.mock.calls.some(call => call[11] === "kitty"), "Mermaid Kitty graphic rendered");
		const mermaidCall = draw.mock.calls.findLast(call => call[11] === "kitty")!;
		const clickX = mermaidCall[1] as number;
		const clickY = mermaidCall[2] as number;
		await t.mockMouse.click(clickX + 1, clickY + 1);
		await t.renderOnce();
		assert.equal(opened.length, 1);
		const diagram = imageLinks(t.renderer.root)[2]!;
		assert.match(diagram, /^file:\/\/\/.*\.svg$/);
		const exportedPath = Bun.fileURLToPath(diagram);
		assert.equal(path.dirname(exportedPath), conversation.attachments);
		assert.ok(!text().includes("[◇ flowchart"), "Mermaid diagram stays expanded on click");

		// Keyboard fold still folds the Mermaid diagram to its chip + source.
		transcriptKey(t, "p");
		await frame(() => text().includes("mermaid selected"), "Mermaid selected");
		t.mockInput.pressEnter();
		await t.renderOnce();
		assert.equal(opened.length, 2);
		await assertServes(opened[1], exportedPath);
		t.mockInput.pressKey("z");
		await frame(() => text().includes("[◇ flowchart") && text().includes("Start Process"), "Mermaid folded");
		assert.deepEqual(imageLinks(t.renderer.root), links);
	} finally {
		draw.mockRestore();
	}
});

test("failing openLink on Enter for a selected image reports the same notice as Markdown links", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "click-open-fail-"));
	const { t, conversation, frame, text } = await open(dir, {
		width: 80,
		height: 30,
		openLink: () => Effect.fail(new Error("Could not open link")),
	});
	const image = conversation.attachBytes(redOverBlue(16, 8), "fail.png", "agent");
	conversation.record({ kind: "media", display: true, attachments: [image] });
	await frame(f => !!picture(f), "display image");
	transcriptKey(t, "p");
	t.mockInput.pressEnter();
	await frame(() => text().includes("Could not open link"), "open failure notice");
	assert.ok(picture(t.captureSpans()), "image remains expanded when open fails");
});
