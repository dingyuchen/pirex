import assert from "node:assert/strict";
import { test } from "bun:test";
import { ScrollBoxRenderable, TextAttributes } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { bindEphemeralImage, Thumbnails } from "../../src/images.js";
import { TranscriptView } from "../../src/tui/groups.js";
import { initMermaidEngine, MermaidCache } from "../../src/tui/mermaid.js";
import { redOverBlue } from "../fixtures/png.js";

const at = "2026-01-01T12:00:00Z";

async function setup() {
	const t = await createTestRenderer({ width: 36, height: 14 });
	const ctx = t.renderer.root.ctx;
	const log = new ScrollBoxRenderable(ctx, { height: 12, width: 36, verticalScrollbarOptions: { visible: false } });
	t.renderer.root.add(log);
	const thumbnails = new Thumbnails();
	const mermaid = new MermaidCache();
	const view = new TranscriptView(ctx, log, {
		agent: "codex",
		child: false,
		width: 36,
		cwd: process.cwd(),
		thumbnails,
		mermaid,
		attach: () => {},
	});
	return {
		t,
		view,
		log,
		edge(column = 0) {
			return t
				.captureCharFrame()
				.split("\n")
				.map(line => line[column])
				.join("")
				.trimEnd();
		},
		dispose() {
			t.renderer.destroy();
			thumbnails.dispose();
			mermaid.dispose();
		},
	};
}

test("only the rows of the selected multi-style link have a bold edge, even after rewrap", async () => {
	const { t, view, log, edge, dispose } = await setup();
	try {
		view.entry({
			kind: "message",
			at,
			text:
				"before ".repeat(6) +
				"[alpha **bravo** charlie delta echo foxtrot golf hotel](https://example.org) " +
				"after ".repeat(9),
		});
		await t.renderOnce();
		view.select(view.items[0]);
		await t.renderOnce();
		assert.equal(edge(), "▏▏▌▌▌▏");
		assert.equal(t.captureSpans().lines[2]!.spans[0]!.attributes, TextAttributes.BOLD);
		log.width = 26;
		view.relayout(26);
		await t.renderOnce();
		assert.equal(edge(), "▏▏▏▌▌▌▏▏▏");
		view.select(undefined);
		await t.renderOnce();
		assert.doesNotMatch(edge(), /▌/);
	} finally {
		dispose();
	}
});

test("the right edge tracks the whole selected image and caption through folding and clipping", async () => {
	const { t, view, log, edge, dispose } = await setup();
	try {
		const bytes = redOverBlue(12, 10);
		const image = {
			kind: "image" as const,
			name: "test.png",
			path: "/test.png",
			mime: "image/png",
			bytes: bytes.length,
			sha256: "foo",
			width: 12,
			height: 10,
		};
		bindEphemeralImage(image, bytes);
		view.entry({ kind: "user", at, text: "above", attachments: [image] });
		await t.renderOnce();
		view.select(view.items[0]);
		await t.renderOnce();
		const imageRows = view.views[0]!.height;
		assert.ok(imageRows > 1);
		assert.equal(edge(35), "▕▕" + "▐".repeat(imageRows));
		log.height = 4;
		await t.renderOnce();
		log.scrollBy(3);
		await t.renderOnce();
		assert.equal(edge(35), "▐".repeat(4));
		view.fold(1, true);
		await t.renderOnce();
		assert.equal(edge(35), "▕▕▐");
	} finally {
		dispose();
	}
});

test("folding a nested link moves the gutter to the containing work group", async () => {
	const { t, view, dispose } = await setup();
	try {
		view.work("expand");
		view.entry({ kind: "message", phase: "commentary", at, text: "first [link](https://example.org)" });
		view.entry({ kind: "message", phase: "commentary", at, text: "second" });
		await t.renderOnce();
		view.select(view.items[1]);
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▏ .*Working.*\n▌ +first link.*\n▏ +second/);
		view.work("collapse");
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▌ .*Working.*\n▌ +second/);
		view.work("expand");
		view.entry({ kind: "message", phase: "commentary", at, text: "third" });
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▌ .*Working.*\n▌ +first link.*\n▌ +second.*\n▌ +third/);
	} finally {
		dispose();
	}
});

test("selected Mermaid preview keeps the gutter across the viewport and its folded source", async () => {
	await initMermaidEngine();
	const { t, view, edge, dispose } = await setup();
	try {
		Object.defineProperty(t.renderer, "resolution", { configurable: true, value: { width: 360, height: 280 } });
		view.entry({ kind: "message", at, text: "```mermaid\nflowchart TD\nA --> B\nB --> C\nC --> D\n```" });
		await t.renderOnce();
		const diagram = view.items[0]!;
		assert.ok(diagram.canSelect());
		view.select(diagram);
		await t.renderOnce();
		assert.equal(edge(), "▌".repeat(12));
		assert.ok("toggle" in diagram);
		diagram.toggle();
		await t.renderOnce();
		assert.equal(edge(), "▏▌▌▌▌▌");
	} finally {
		dispose();
	}
});
