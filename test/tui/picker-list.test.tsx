import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import { TextAttributes, TextRenderable } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";
import { testRender } from "@opentui/solid";
import stringWidth from "string-width";
import {
	ApprovalPicker,
	PickerFooter,
	PickerList,
	PickerRows,
	PickerTitle,
	WhichKey,
} from "../../src/tui/picker-list.tsx";
import { COLORS } from "../../src/tui/style.ts";

let setup: TestRendererSetup | undefined;
afterEach(async () => {
	await setup?.dispose();
	setup = undefined;
});

async function open(width: number, height: number) {
	const picked: string[] = [];
	const view = new WhichKey(key => picked.push(key));
	const approval = new ApprovalPicker(answer => picked.push(answer));
	const t = (setup = await testRender(
		() => (
			<>
				<view.View />
				<approval.View />
			</>
		),
		{ width, height },
	));
	const frame = async () => {
		await t.renderOnce();
		return t
			.captureCharFrame()
			.split("\n")
			.map(line => line.trimEnd());
	};
	return { t, view, approval, frame, picked };
}

test("which-key aligns columns by cell across the full list and clicks the visible candidate", async () => {
	const { t, view, frame, picked } = await open(74, 13);
	const rows = [
		{ key: "C-x", label: "Long command", annotation: "one" },
		{ key: "漢", label: "操作", annotation: "two" },
		{ key: "x", label: "Show", annotation: "three" },
		{ key: "y", label: "Run", annotation: "four" },
	];
	view.show("C-x", rows, 0);
	const before = await frame();
	const label = (text: string) =>
		t.renderer.root
			.getChildren()
			.flatMap(picker => picker.getChildren())
			.flatMap(line => (line instanceof TextRenderable ? line.textNode.toChunks() : []))
			.find(chunk => chunk.text === text)!;
	assert.match(before[1]!, /C-x +1\/4$/);
	assert.match(before[2]!, /> C-x +Long command +one$/);
	assert.match(before[5]!, /↑\/↓ Navigate +enter Select +esc Close/);
	assert.deepEqual(label("Long command").fg, COLORS.blue);
	assert.equal(label("Long command").attributes, TextAttributes.BOLD);
	assert.deepEqual(label("操作").fg, COLORS.text);
	assert.equal(label("操作").attributes, 0);
	view.show("C-x", rows, 3);
	const after = await frame();
	assert.match(after[1]!, /C-x +4\/4$/);
	assert.match(after[4]!, /> y +Run +four$/);
	assert.ok(!after.join("").includes("Long command"));
	assert.deepEqual(label("Run").fg, COLORS.blue);
	assert.equal(label("Run").attributes, TextAttributes.BOLD);
	for (const [line, row] of [
		[before[2]!, rows[0]!],
		[after[2]!, rows[1]!],
		[after[3]!, rows[2]!],
	] as const) {
		assert.equal(stringWidth(line.slice(0, line.indexOf(row.label))), 8);
		assert.equal(stringWidth(line.slice(0, line.indexOf(row.annotation))), 22);
	}
	await t.mockMouse.click(8, 3);
	assert.deepEqual(picked, ["x"]);
	view.close();
	assert.equal((await frame()).join(""), "");
});

test("which-key hides annotations before shortening labels on resize", async () => {
	const { t, view, frame } = await open(60, 17);
	view.show("C-x t  Threads", [{ key: "r", label: "Resume thread", annotation: "Open a saved conversation" }], 0);
	assert.match((await frame())[2]!, /Resume thread +Open a saved conversation/);
	t.resize(21, 17);
	const narrow = await frame();
	assert.match(narrow[1]!, /C-x t  Threads +1\/1$/);
	assert.match(narrow[2]!, /> r +Resume thread$/);
	assert.match(narrow[3]!, /↑\/↓ enter esc/);
	t.resize(12, 17);
	const tiny = await frame();
	assert.match(tiny[1]!, /C-x t +… +1\/1$/);
	assert.match(tiny[2]!, /> r Resume…$/);
	view.show("C-x", [], 0);
	assert.equal((await frame()).join(""), "");
});

test("group headers repeat after scrolling without taking a selection index", async () => {
	const a = {},
		b = {};
	const rows = [a, a, a, b].map((group, i) => ({
		group,
		heading: group === a ? "First" : "Second",
		label: "Model " + i,
	}));
	const picked: number[] = [];
	const t = (setup = await testRender(
		() => (
			<PickerList visible>
				<PickerTitle title="Switch Model" index={2} length={rows.length} />
				<PickerRows rows={rows} index={2} budget={5} width={79} onPick={index => picked.push(index)} />
				<PickerFooter width={79} effort />
			</PickerList>
		),
		{ width: 80, height: 20 },
	));
	await t.renderOnce();
	const screen = t.captureCharFrame();
	assert.match(
		screen,
		/Switch Model +3\/4\s+First\s+Model 1\s+> Model 2\s+Second\s+Model 3\s+Keyboard: ↑\/↓ Navigate +←\/→ Ctrl-B\/F Effort/,
	);
	await t.mockMouse.click(4, 6);
	assert.deepEqual(picked, [3]);
});

test("approval has no default and clicking either answer leaves it open for confirmation", async () => {
	const { t, view, approval, frame, picked } = await open(50, 20);
	view.show("C-x", [{ key: "t", label: "Threads" }], 0);
	const before = await frame();
	approval.show("run tests", "bun test");
	const lines = await frame();
	assert.deepEqual(
		lines.slice(5, 10).map(line => line.trim()),
		["Approve?  run tests", "bun test", "y  Allow", "n  Deny", "Enter to confirm"],
	);
	assert.deepEqual(picked, []);
	await t.mockMouse.click(4, 7);
	await t.mockMouse.click(1, 8);
	assert.deepEqual(picked, ["y", "n"]);
	assert.deepEqual(await frame(), lines);
	approval.close();
	assert.deepEqual(await frame(), before);
});

test("approval clips by cell on resize and replaces optional detail", async () => {
	const { t, approval, frame } = await open(60, 14);
	approval.show("run\ntests today", "操作操作操作操作");
	t.resize(10, 14);
	assert.deepEqual(
		(await frame()).slice(1, 6).map(line => line.trim()),
		["run test…", "操作操作…", "y  Allow", "n  Deny", "Enter"],
	);
	approval.show("write");
	assert.deepEqual(
		(await frame()).slice(1, 5).map(line => line.trim()),
		["write", "y  Allow", "n  Deny", "Enter"],
	);
});

test("approval consumes arrows without choosing an answer and leaves Enter to the composer", async () => {
	const { approval, picked } = await open(40, 14);
	const key = (name: string) => approval.key({ name, ctrl: false, meta: false, shift: false, sequence: "" });
	approval.show("run tests");
	for (const arrow of ["down", "up"]) {
		assert.equal(key(arrow), true);
		assert.equal(key("return"), false);
		assert.deepEqual(picked, []);
	}
	assert.equal(key("y"), false);
	assert.equal(key("n"), false);
	approval.close();
	assert.equal(key("up"), false);
});
