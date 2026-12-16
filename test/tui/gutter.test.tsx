import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { type ScrollBoxRenderable, TextAttributes } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { type Accessor, createSignal, Show } from "solid-js";
import { bindEphemeralImage, Thumbnails } from "../../src/images.ts";
import { Transcript, TranscriptView } from "../../src/tui/groups.tsx";
import { initMermaidEngine, MermaidCache } from "../../src/tui/mermaid.tsx";
import { COLORS } from "../../src/tui/style.ts";
import { redOverBlue } from "../fixtures/png.ts";

const at = "2026-01-01T12:00:00Z";

async function setup() {
	const [transcript, setTranscript] = createSignal<TranscriptView>();
	const thumbnails = new Thumbnails();
	const mermaid = new MermaidCache();
	let log!: ScrollBoxRenderable;
	const t = await testRender(
		() => (
			<scrollbox
				ref={node => {
					log = node;
					setTranscript(
						new TranscriptView(node.ctx, node, {
							agent: "codex",
							child: false,
							width: 36,
							cwd: process.cwd(),
							thumbnails,
							mermaid,
							attach: () => {},
						}),
					);
				}}
				height={12}
				width={36}
				verticalScrollbarOptions={{ visible: false }}
			>
				<Show when={transcript()}>{(view: Accessor<TranscriptView>) => <Transcript view={view()} />}</Show>
			</scrollbox>
		),
		{ width: 36, height: 14 },
	);
	return {
		t,
		view: transcript()!,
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
		const imageRows = view.views[0]!.node.height;
		assert.ok(imageRows > 1);
		assert.equal(edge(35), "▕▕" + "▐".repeat(imageRows));
		log.height = 4;
		await t.renderOnce();
		log.scrollBy(3);
		await t.renderOnce();
		assert.equal(edge(35), "▐".repeat(4));
		view.fold("attachments", true);
		await t.renderOnce();
		assert.equal(edge(35), "▕▕▐");
	} finally {
		dispose();
	}
});

test("folding a nested link moves the gutter to the containing work group", async () => {
	const { t, view, dispose } = await setup();
	try {
		view.fold("work", false);
		view.entry({ kind: "message", phase: "commentary", at, text: "first [link](https://example.org)" });
		view.entry({ kind: "message", phase: "commentary", at, text: "second" });
		await t.renderOnce();
		view.select(view.items[1]);
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▏ .*Working.*\n▌ +first link.*\n▏ +second/);
		view.fold("work", true);
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▌ .*Working.*\n▌ +second/);
		view.fold("work", false);
		view.entry({ kind: "message", phase: "commentary", at, text: "third" });
		await t.renderOnce();
		assert.match(t.captureCharFrame(), /▌ .*Working.*\n▌ +first link.*\n▌ +second.*\n▌ +third/);
	} finally {
		dispose();
	}
});

test("selected Mermaid preview keeps the gutter across the viewport and its folded source", async () => {
	await Effect.runPromise(initMermaidEngine());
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

test("streaming tool output and grouping keep the original call and selected row", async () => {
	const { t, view, dispose } = await setup();
	try {
		view.fold("all", false);
		view.entry({ kind: "tool", at, id: "one", name: "first", text: "arguments" });
		await t.renderOnce();
		const label = () =>
			t
				.captureSpans()
				.lines.flatMap(line => line.spans)
				.find(part => part.text.includes("first"))!;
		assert.ok(label().attributes & TextAttributes.BOLD);
		const call = view.items.find(item => item.name === "first");
		assert.ok(call && "node" in call);
		const node = call.node;
		view.select(call);

		view.toolChunk("one", "partial");
		view.entry({ kind: "tool", at, id: "two", name: "second", text: "other" });
		view.toolChunk("one", " output\n");
		view.entry({ kind: "tool-done", at, id: "one", ok: true as const, text: "result" });
		await t.renderOnce();

		assert.equal(view.selected, call);
		assert.equal(call.node, node);
		assert.match(t.captureCharFrame(), /✓ first/);
		assert.deepEqual(label().bg.toInts(), COLORS.blue.toInts());
		assert.equal(label().attributes & TextAttributes.BOLD, 0);
		assert.match(t.captureCharFrame(), /│ partial output/);
		assert.match(t.captureCharFrame(), /result/);

		view.select(undefined);
		await t.renderOnce();
		assert.notDeepEqual(label().bg.toInts(), COLORS.blue.toInts());
		assert.ok(label().attributes & TextAttributes.BOLD);
	} finally {
		dispose();
	}
});
