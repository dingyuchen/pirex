import assert from "node:assert/strict";
import { test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import { testRender } from "@opentui/solid";
import type { TranscriptView } from "../../src/tui/groups.tsx";
import type { PickEntry } from "../../src/tui/pick-types.ts";
import { Picker } from "../../src/tui/pick.tsx";
import { COLORS } from "../../src/tui/style.ts";

function open(entries: PickEntry[]) {
	const previews: (PickEntry | undefined)[] = [];
	const closed: boolean[] = [];
	let exits = 0;
	const session = {
		entries: () => entries.map(entry => ({ ...entry })),
		preview: (entry: PickEntry | undefined) => previews.push(entry),
		finish: (confirm: boolean) => closed.push(confirm),
	};
	const picker = new Picker({ beginPick: () => session } as unknown as TranscriptView, () => exits++);
	const press = (name: string, ctrl = false) =>
		picker.handle({ name, ctrl, meta: false, shift: false, sequence: name.length === 1 ? name : "" } as KeyEvent);
	return { picker, press, previews, closed, exits: () => exits, current: () => previews.at(-1)?.item };
}

test("pick ranks plain fuzzy queries, keeps newer ties first and follows item identity on refresh", async () => {
	const a = { item: {}, label: "alpha" };
	const b = { item: {}, label: "alpha" };
	const c = { item: {}, label: "alphabet soup" };
	const entries = [a, b, c];
	const { picker, press, current, closed, exits } = open(entries);
	const t = await testRender(() => <picker.View />);
	try {
		assert.equal(current(), c.item);
		await t.mockInput.typeText("ah");
		assert.equal(current(), b.item);
		press("n", true);
		assert.equal(current(), a.item);
		entries.push({ item: {}, label: "ah" });
		a.label = "alpha changed";
		picker.refresh();
		assert.equal(current(), a.item);
		press("p", true);
		assert.equal(current(), c.item);
		t.renderer.keyInput.processPaste(new TextEncoder().encode("!😀"));
		assert.equal(current(), undefined);
		press("return");
		assert.deepEqual(closed, []);
		t.mockInput.pressBackspace();
		t.mockInput.pressBackspace();
		assert.equal(current(), entries.at(-1)?.item);
		t.mockInput.pressKey("u", { ctrl: true });
		await t.mockInput.typeText("alpha");
		press("return");
		picker.cancel();
		assert.deepEqual(closed, [true]);
		assert.equal(exits(), 1);
	} finally {
		await t.dispose();
	}
});

test("the tool header leaves preview untouched and expanding previews the best tool", async () => {
	const a = { item: {}, label: "Run", keywords: "xyz", tool: true };
	const b = { item: {}, label: "Build", tool: true };
	const entries = [a, b, { item: {}, label: "Chat" }];
	const { picker, press, previews, current, closed } = open(entries);
	const t = await testRender(() => <picker.View />);
	try {
		press("down");
		assert.equal(previews.length, 1);
		press("return");
		assert.equal(current(), b.item);
		press("down");
		assert.equal(current(), a.item);
		press("b", true);
		assert.equal(current(), a.item);
		press("f", true);
		assert.equal(current(), b.item);
		await t.mockInput.typeText("x");
		assert.equal(current(), a.item);
		entries.push({ item: {}, label: "x" });
		picker.refresh();
		assert.equal(current(), a.item);
		press("g", true);
		assert.deepEqual(closed, [false]);
	} finally {
		await t.dispose();
	}
});

test("pick limits rows, highlights detail matches and accepts a tool by mouse", async () => {
	const entries: PickEntry[] = Array.from({ length: 10 }, (_, i) => ({ item: {}, label: "Chat " + i }));
	const tool = { item: {}, label: "Run", detail: "bun test", tool: true };
	entries.push(tool, { item: {}, label: "Edit", tool: true });
	const { picker, press, current, closed } = open(entries);
	const t = await testRender(() => <picker.View />, { width: 60, height: 24 });
	try {
		const frame = async () => {
			await t.renderOnce();
			return t.captureCharFrame();
		};
		const initial = await frame();
		assert.match(initial, /▸ Tools \(2\)/);
		assert.equal(initial.match(/Chat /g)?.length, 7);
		assert.doesNotMatch(initial, /Run/);
		await t.mockMouse.scroll(6, 4, "down");
		assert.match(await frame(), /› Chat 9/);
		await t.mockMouse.click(6, 3);
		assert.match(await frame(), /▾ Tools \(2\)[\s\S]*› +Edit/);
		press("left");
		await t.mockInput.typeText("ts");
		assert.match(await frame(), /▾ Tools \(1\)[\s\S]*› +Run +bun test/);
		const chunks = t.captureSpans().lines.flatMap(line => line.spans);
		assert.deepEqual(chunks.find(chunk => chunk.text === "s")?.fg, COLORS.cyan);
		tool.detail = "very long directory/".repeat(8) + "key";
		t.mockInput.pressKey("u", { ctrl: true });
		await t.mockInput.typeText("key");
		assert.match(await frame(), /Run.*…key/);
		await t.mockMouse.click(6, 4);
		assert.equal(current(), tool.item);
		assert.deepEqual(closed, [true]);
	} finally {
		await t.dispose();
	}
});
