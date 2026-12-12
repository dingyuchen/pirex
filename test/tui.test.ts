// Pirex's OpenTUI interface with attachments, in OpenTUI's headless test renderer: the composer's chips with their
// previews, what is sent, the pictures in the transcript (sent, and sent back by the agent), reopening a conversation,
// and resizing. Pictures are checked cell by cell: half-block glyphs, their truecolor, and an aspect-correct size.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { CapturedFrame } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { type IncomingMedia, SessionBase } from "../src/agents/types.js";
import { Conversation, readTranscript } from "../src/conversation.js";
import type { Attachment } from "../src/domain.js";
import { cellAspect, fitCells } from "../src/images.js";
import { ChatUI, span } from "../src/tui.js";
import { encodePng, redOverBlue } from "./fixtures/png.js";

/** An agent that records what it is sent and does nothing until told. */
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
	/** The agent sends an image back (from a tool call when `toolId` is given), then ends its work. */
	reply(text: string, media?: IncomingMedia, toolId?: string): void {
		this.message(text);
		if (media) this.emit({ type: "media", media, toolId });
		this.finish("completed");
	}
	async interrupt(): Promise<void> {}
	async close(): Promise<void> {}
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
	cell.ch === "▄" ? { top: cell.bg, bottom: cell.fg } : cell.ch === "▀" ? { top: cell.fg, bottom: cell.bg } : { top: cell.fg, bottom: cell.fg };

/** The pictures on screen: the bounding box of the half-block cells showing red or blue, within rows [from, to). */
function picture(frame: CapturedFrame, from = 0, to = Infinity): { x: number; y: number; cols: number; rows: number; cells: Cell[] } | undefined {
	const shown = cells(frame).filter((cell) => cell.y >= from && cell.y < to && "▄▀█".includes(cell.ch)).filter((cell) => {
		const { top, bottom } = pixels(cell);
		return isRed(top) || isBlue(top) || isRed(bottom) || isBlue(bottom);
	});
	if (!shown.length) return undefined;
	const xs = shown.map((cell) => cell.x);
	const ys = shown.map((cell) => cell.y);
	const x = Math.min(...xs);
	const y = Math.min(...ys);
	return { x, y, cols: Math.max(...xs) - x + 1, rows: Math.max(...ys) - y + 1, cells: shown };
}

/** The picture is red above and blue below, drawn with real half-blocks. */
function assertRedOverBlue(found: NonNullable<ReturnType<typeof picture>>): void {
	const at = (x: number, y: number) => found.cells.find((cell) => cell.x === x && cell.y === y);
	const topLeft = at(found.x, found.y);
	const bottomRight = at(found.x + found.cols - 1, found.y + found.rows - 1);
	assert.ok(topLeft && bottomRight, "the picture's corners are drawn");
	assert.ok(isRed(pixels(topLeft).top), `top-left is red: ${JSON.stringify(topLeft)}`);
	assert.ok(isBlue(pixels(bottomRight).bottom), `bottom-right is blue: ${JSON.stringify(bottomRight)}`);
	assert.ok(
		found.cells.every((cell) => cell.ch === "▄" || cell.ch === "▀" || cell.ch === "█"),
		"every cell is a half-block (or a full block where both halves match)",
	);
}

let tmp = "";
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
before(() => {
	process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-tui-"));
});
afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function open(dir: string, { width = 80, height = 40, replay = false, clipboard }: { width?: number; height?: number; replay?: boolean; clipboard?: Buffer } = {}) {
	setup = await createTestRenderer({ width, height });
	const session = new FakeSession();
	const transcript = path.join(dir, "transcript.jsonl");
	const conversation = new Conversation(session, transcript);
	ui = await ChatUI.open(
		{
			header: [[span("Pirex test", "text", { bold: true })]],
			conversation,
			cwd: dir,
			...(replay ? { replay: readTranscript(transcript) } : {}),
			...(clipboard ? { clipboard: () => Promise.resolve({ bytes: clipboard, mime: "image/png" }) } : {}),
		},
		setup.renderer,
	);
	const t = setup;
	const frame = async (until: (frame: CapturedFrame) => boolean, what: string): Promise<CapturedFrame> => {
		for (let i = 0; i < 50; i++) {
			await t.renderOnce();
			const captured = t.captureSpans();
			if (until(captured)) return captured;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${t.captureCharFrame()}`);
	};
	const type = async (text: string): Promise<void> => {
		await t.mockInput.typeText(text);
		t.mockInput.pressEnter();
	};
	return { t, session, conversation, transcript, ui, frame, type, text: () => t.captureCharFrame() };
}

test("fitCells keeps a picture's shape for the cell's aspect ratio", () => {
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
	let screen = await frame((f) => picture(f) !== undefined, "the chip's preview");
	assert.equal(ui.pending.length, 2);
	const chip = picture(screen);
	assert.ok(chip);
	// A 64×32 picture in a chip of at most 18×4 cells: 4 rows of 2 pixels, 16 columns, its shape kept.
	assert.deepEqual({ cols: chip.cols, rows: chip.rows }, { cols: 16, rows: 4 });
	assertRedOverBlue(chip);
	assert.match(text(), /╭─ 1 ─/, "the chip is numbered");
	assert.match(text(), /─ ✕ ─╯/, "and says it can be removed");
	assert.match(text(), /shot\.png/);
	assert.match(text(), /64×32 · /);
	assert.match(text(), /notes\.md/);
	assert.match(text(), /text\/markdown · 8 B/);
	assert.match(text(), /\+ 2 attachments \(⌫ removes\)/, "the input box says what goes with the line");
	assert.ok(chip.y > 25, "the chip is in the composer, under the transcript");

	await type("what is wrong here?");
	screen = await frame((f) => (picture(f)?.cols ?? 0) > 16, "the picture in the transcript");
	assert.equal(session.sent.length, 1);
	assert.equal(session.sent[0]?.text, "what is wrong here?");
	assert.deepEqual(
		session.sent[0]?.attachments.map((a) => [a.name, a.kind, a.mime]),
		[
			["shot.png", "image", "image/png"],
			["notes.md", "file", "text/markdown"],
		],
	);
	assert.deepEqual(ui.pending, [], "the tray empties once sent");
	const shown = picture(screen);
	assert.ok(shown);
	assert.deepEqual({ cols: shown.cols, rows: shown.rows }, { cols: 64, rows: 16 }, "at most 64×16 cells in the transcript, shape kept");
	assertRedOverBlue(shown);
	assert.match(text(), /you ▸ what is wrong here\?/);
	assert.match(text(), /▣ shot\.png · 64×32 · \d+ B/);
	assert.match(text(), /▤ notes\.md · text\/markdown · 8 B/);
	const [entry] = readTranscript(transcript).filter((e) => e.kind === "user");
	assert.equal(entry?.attachments?.length, 2, "the transcript records what was sent");
	assert.ok(entry?.attachments?.every((a) => a.path.startsWith(path.join(dir, "attachments"))), "as Pirex's own copies");
});

test("composer: removing chips with /detach, Backspace on an empty line, and a click", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "remove-"));
	for (const name of ["a.png", "b.png", "c.png"]) fs.writeFileSync(path.join(dir, name), encodePng(8, 4, () => [name.charCodeAt(0), 0, 0, 255]));
	const { t, ui, frame, type, text } = await open(dir);
	await type("/attach a.png b.png c.png");
	await frame(() => ui.chips.length === 3, "three chips");
	await type("/detach 2");
	await frame(() => ui.pending.length === 2, "two chips");
	assert.deepEqual(ui.pending.map((a) => a.name), ["a.png", "c.png"]);
	t.mockInput.pressBackspace();
	await frame(() => ui.pending.length === 1, "one chip");
	assert.deepEqual(ui.pending.map((a) => a.name), ["a.png"]);
	await frame(() => !/c\.png/.test(text()), "the chip gone");
	const [chip] = ui.chips;
	assert.ok(chip);
	await t.mockMouse.click(chip.x + 1, chip.y + 1);
	await frame(() => ui.pending.length === 0, "no chips");
	await type("/detach 3");
	await frame(() => /no attachment 3/.test(text()), "the refusal");
	await type("/attach missing.png");
	await frame(() => /not attached: no such file/.test(text()), "the error");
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
	// A terminal pastes a dragged file as its path, spaces escaped.
	t.renderer.keyInput.processPaste(new TextEncoder().encode(dropped.replace(/ /g, "\\ ")));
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
		const { session, frame, type, text, transcript } = await open(dir);
		await type("/attach shot.png");
		await type("draw it smaller");
		await frame(() => session.sent.length === 1, "the send");
		session.reply("here it is", { data: redOverBlue(16, 8) });
		await frame(() => /the agent sent:/.test(text()), "the agent's image");
		const media = readTranscript(transcript).filter((entry) => entry.kind === "media");
		assert.equal(media.length, 1);
		assert.equal(media[0]?.attachments?.[0]?.source, "agent");
		assert.equal(media[0]?.attachments?.[0]?.width, 16);
		assert.ok(fs.existsSync(media[0]?.attachments?.[0]?.path ?? ""));
		ui?.close();
		ui = undefined;
		await setup?.dispose();
		setup = undefined;
	}
	// Reopen: a new terminal, the same transcript.
	const { t, frame, text } = await open(dir, { replay: true, height: 60 });
	let screen = await frame((f) => (picture(f)?.rows ?? 0) > 16 + 1, "both pictures again");
	assert.match(text(), /you ▸ draw it smaller/);
	assert.match(text(), /● the agent sent:/);
	assert.match(text(), /── reopened ──/);
	// The sent picture (64×16 cells) and the agent's (16×8 pixels: its natural 16×4 cells) under it.
	const sent = picture(screen, 0, screen.rows);
	assert.ok(sent);
	assert.equal(sent.cols, 64);
	const rowsOf = (from: number, to: number) => picture(screen, from, to);
	const first = rowsOf(0, sent.y + 16);
	const second = rowsOf(sent.y + 16, screen.rows);
	assert.deepEqual(first && { cols: first.cols, rows: first.rows }, { cols: 64, rows: 16 });
	assert.deepEqual(second && { cols: second.cols, rows: second.rows }, { cols: 16, rows: 4 }, "the agent's 16×8 image at its natural size");
	if (first) assertRedOverBlue(first);
	if (second) assertRedOverBlue(second);

	// A narrower terminal: the pictures are sized again for it (at most width - 8 columns).
	t.resize(40, 60);
	screen = await frame((f) => (picture(f)?.cols ?? 99) <= 32, "the refitted pictures");
	const narrow = picture(screen, 0, screen.rows);
	assert.ok(narrow);
	assert.equal(narrow.cols, 32);
	const top = picture(screen, narrow.y, narrow.y + 8);
	assert.deepEqual(top && { cols: top.cols, rows: top.rows }, { cols: 32, rows: 8 }, "64×32 pixels in 32 columns: 8 rows");
});

test("an image from a tool call is shown under the tool; an undecodable image says so", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tool-"));
	const broken = Buffer.concat([redOverBlue(8, 8).subarray(0, 40), Buffer.alloc(20)]);
	fs.writeFileSync(path.join(dir, "broken.png"), broken);
	const { session, frame, type, text } = await open(dir);
	await type("/attach broken.png");
	await frame(() => /no preview/.test(text()), "the chip without a preview");
	await type("look");
	await frame(() => /no preview: /.test(text()), "the transcript's note");
	session.reply("done", { data: redOverBlue(8, 4) }, "tool-1");
	await frame(() => /│ the tool returned:/.test(text()), "the tool's image");
	await frame((f) => picture(f) !== undefined, "the tool's picture");
});
