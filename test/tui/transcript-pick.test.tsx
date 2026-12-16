import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ScrollBoxRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { type Accessor, createSignal, Show } from "solid-js";
import { redOverBlue } from "../fixtures/png.ts";
import { bindEphemeralImage, Thumbnails } from "../../src/images.ts";
import { Transcript, TranscriptView } from "../../src/tui/groups.tsx";
import { ScrollableTable } from "../../src/tui/tables.tsx";
import { ToolGroup } from "../../src/tui/tools.tsx";
import { WorkGroup } from "../../src/tui/work.tsx";

const at = "2026-01-01T12:00:00Z";

async function setup() {
	const [transcript, set] = createSignal<TranscriptView>();
	const thumbnails = new Thumbnails();
	let log!: ScrollBoxRenderable;
	const t = await testRender(
		() => (
			<scrollbox
				stickyScroll
				stickyStart="bottom"
				height={6}
				width={36}
				ref={node => {
					log = node;
					set(
						new TranscriptView(node.ctx, node, {
							agent: "codex",
							child: false,
							width: 36,
							cwd: process.cwd(),
							thumbnails,
							attach: () => {},
						}),
					);
				}}
			>
				<Show when={transcript()}>{(view: Accessor<TranscriptView>) => <Transcript view={view()} />}</Show>
			</scrollbox>
		),
		{ width: 100, height: 12 },
	);
	const view = transcript()!;
	const append = () => view.entry({ kind: "user", at, text: "more\n".repeat(16) });
	return {
		t,
		log,
		view,
		append,
		[Symbol.dispose]() {
			t.renderer.destroy();
			thumbnails.dispose();
		},
	};
}

test("preview reveals only the target's ancestors, even as a single call becomes a batch", async () => {
	using fixture = await setup();
	const { t, log, view, append } = fixture;
	view.entry({ kind: "tool", at, id: "a", name: "Read", text: "arg.ts" });
	await t.renderOnce();
	const pick = view.beginPick();
	const call = pick.entries().find(entry => entry.tool)!;
	assert.equal(pick.entries().length, 2);
	pick.preview(call);
	view.entry({ kind: "tool", at, id: "b", name: "Write" });
	view.toolOutput("a", "secret output");
	view.entry({
		kind: "tool-done",
		at,
		id: "a",
		ok: false,
		text: "secret result",
		attachments: [
			{ kind: "file", name: "report.txt", mime: "text/plain", path: "/report.txt", sha256: "a", bytes: 42 },
		],
	});
	append();
	pick.preview(call);
	await t.renderOnce();
	assert.equal(view.selected, call.item);
	assert.ok(view.selected?.canSelect());
	assert.match(t.captureCharFrame(), /Read/);
	const entries = pick.entries();
	const batch = entries.find(entry => entry.item instanceof ToolGroup)!;
	const work = entries.find(entry => entry.item instanceof WorkGroup)!;
	const file = entries.find(entry => entry.label.includes("report.txt"))!;
	assert.match(entries.find(entry => entry.item === call.item)!.detail!, /failed.*arg.ts/);
	for (const { label, detail, keywords } of entries) assert.doesNotMatch([label, detail, keywords].join(" "), /secret/);
	pick.preview(file);
	assert.ok(view.selected?.canSelect());
	pick.preview(batch);
	assert.equal(view.selected, batch.item);
	assert.ok(!view.views[0]!.canSelect());
	assert.ok(batch.item instanceof ToolGroup && !batch.item.state.expanded);
	pick.preview(undefined);
	await t.renderOnce();
	assert.equal(view.selected, undefined);
	assert.ok(work.item instanceof WorkGroup && !work.item.state.expanded);
	assert.equal(log.scrollTop, log.scrollHeight - log.viewport.height);
	pick.preview(file);
	pick.finish(true);
	await t.renderOnce();
	assert.equal(view.selected, file.item);
	assert.ok(view.views[0]!.canSelect());
	assert.match(t.captureCharFrame(), /report.txt/);
});

test("cancel restores manual scroll and selection; a bottom follower continues following new messages", async () => {
	using fixture = await setup();
	const { t, log, view, append } = fixture;
	view.entry({ kind: "pirex", at, from: "child", text: "[docs](https://example.org)" });
	append();
	view.entry({ kind: "tool", at, name: "Help" });
	await t.renderOnce();
	const pick = view.beginPick();
	const link = pick.entries().find(entry => entry.label === "docs")!;
	pick.preview(link);
	await t.renderOnce();
	assert.match(t.captureCharFrame(), /docs/);
	append();
	pick.finish(false);
	await t.renderOnce();
	append();
	await t.renderOnce();
	assert.equal(log.scrollTop, log.scrollHeight - log.viewport.height);
	view.select(view.items[0]);
	await t.renderOnce();
	log.scrollTo(5);
	await t.renderOnce();
	const other = view.beginPick();
	other.preview(other.entries().find(entry => entry.tool));
	await t.renderOnce();
	assert.notEqual(log.scrollTop, 5);
	append();
	other.finish(false);
	await t.renderOnce();
	assert.equal(view.selected, view.items[0]);
	assert.equal(log.scrollTop, 5);
});

test("hidden tables follow resize eligibility and link previews restore horizontal pan", async () => {
	using fixture = await setup();
	const { t, log, view } = fixture;
	view.entry({
		kind: "message",
		phase: "commentary",
		at,
		text: "| Header | Link |\n|---|---|\n|" + "x".repeat(48) + "| [target](https://example.org) |",
	});
	await t.renderOnce();
	const pick = view.beginPick();
	const table = pick.entries().find(entry => entry.item instanceof ScrollableTable)!;
	assert.match(table.detail!, /Header/);
	assert.ok(table.item instanceof ScrollableTable);
	pick.preview(table);
	await t.renderOnce();
	table.item.scrollTo(3);
	pick.preview(pick.entries().find(entry => entry.label === "target"));
	await t.renderOnce();
	assert.ok(table.item.scrollLeft > 3);
	pick.preview(table);
	assert.equal(table.item.scrollLeft, 3);
	log.width = 96;
	view.relayout(96);
	await t.renderOnce();
	assert.ok(!pick.entries().some(entry => entry.item === table.item));
	pick.finish(false);
});

test("a stale preview cannot reopen a provisional link replaced by streaming work", async () => {
	using fixture = await setup();
	const { t, view } = fixture;
	view.entry({ kind: "message", at, text: "[docs](https://example.org)" });
	await t.renderOnce();
	const pick = view.beginPick();
	const link = pick.entries()[0]!;
	pick.preview(link);
	view.entry({ kind: "tool", at, name: "Read" });
	pick.preview(link);
	await t.renderOnce();
	assert.equal(view.selected, undefined);
	assert.ok(!pick.entries().some(entry => entry.item === link.item));
	pick.finish(false);
});

test("a folded image remains folded when previewed inside a tool", async () => {
	using fixture = await setup();
	const { t, view } = fixture;
	view.entry({ kind: "tool", at, id: "img", name: "plot" });
	const bytes = redOverBlue(12, 10);
	const image = {
		kind: "image" as const,
		name: "chart.png",
		path: "/chart.png",
		mime: "image/png",
		bytes: bytes.length,
		sha256: "foo",
		width: 12,
		height: 10,
	};
	bindEphemeralImage(image, bytes);
	view.entry({ kind: "media", at, id: "img", attachments: [image] });
	await t.renderOnce();
	const pick = view.beginPick();
	const entry = pick.entries().find(entry => entry.label.includes("chart.png"))!;
	pick.preview(entry);
	await t.renderOnce();
	assert.equal(view.selected, view.views[0]);
	assert.ok(view.views[0]!.folded);
	assert.ok(view.views[0]!.canSelect());
	pick.finish(false);
	assert.ok(!view.views[0]!.canSelect());
});
