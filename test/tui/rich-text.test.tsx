import assert from "node:assert/strict";
import { test } from "bun:test";
import { MAX_LINK_URL_BYTES, TextAttributes, type TextRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { Spans } from "../../src/tui/rich-text.js";
import { COLORS, type ColorName, type Span } from "../../src/tui/style.js";

test("Spans preserves the styles and URL of a multi-span link after focus clears", async () => {
	const href = "https://example.com/first";
	const destination = { raw: href };
	const [focus, setFocus] = createSignal<Span["destination"]>();
	const [color, setColor] = createSignal<ColorName>();
	const [parts, setParts] = createSignal<readonly Span[]>([
		{ text: "first", color: "cyan", bold: true, href, destination },
		{ text: "second", italic: true, strike: true, href, destination },
		{ text: "tail" },
	]);
	let text!: TextRenderable;
	const { renderer, renderOnce, captureCharFrame } = await testRender(
		() => (
			<text ref={node => (text = node)}>
				<Spans spans={parts()} color={color()} focus={focus()} />
			</text>
		),
		{ width: 40, height: 3 },
	);
	const chunks = () => text.textNode.toChunks();
	try {
		await renderOnce();
		assert.equal(captureCharFrame().trim(), "firstsecondtail");
		const original = chunks();
		assert.deepEqual(
			original.map(chunk => chunk.text),
			["first", "second", "tail"],
		);
		assert.deepEqual(
			original.map(chunk => chunk.link?.url),
			[href, href, undefined],
		);
		assert.deepEqual(
			original.map(chunk => chunk.fg),
			[COLORS.cyan, COLORS.text, COLORS.text],
		);
		assert.deepEqual(
			original.map(chunk => chunk.attributes),
			[
				TextAttributes.BOLD | TextAttributes.UNDERLINE,
				TextAttributes.ITALIC | TextAttributes.STRIKETHROUGH | TextAttributes.UNDERLINE,
				0,
			],
		);

		setFocus(destination);
		await renderOnce();
		assert.deepEqual(
			chunks().map(chunk => chunk.fg),
			[COLORS.bg, COLORS.bg, COLORS.text],
		);
		assert.deepEqual(
			chunks().map(chunk => chunk.bg),
			[COLORS.blue, COLORS.blue, original[2]?.bg],
		);
		assert.deepEqual(
			chunks().map(chunk => chunk.link?.url),
			[href, href, undefined],
		);

		setFocus(undefined);
		await renderOnce();
		assert.deepEqual(chunks(), original);

		const nextHref = "https://example.com/next";
		setColor("yellow");
		setParts([
			{ text: "new", href: nextHref },
			{ text: "too long", href: "猫".repeat(Math.floor(MAX_LINK_URL_BYTES / 3) + 1) },
		]);
		await renderOnce();
		assert.equal(captureCharFrame().trim(), "newtoo long");
		assert.deepEqual(
			chunks().map(chunk => chunk.text),
			["new", "too long"],
		);
		assert.deepEqual(
			chunks().map(chunk => chunk.link?.url),
			[nextHref, undefined],
		);
		assert.deepEqual(
			chunks().map(chunk => chunk.fg),
			[COLORS.yellow, COLORS.yellow],
		);
		assert.deepEqual(
			chunks().map(chunk => chunk.attributes),
			[TextAttributes.UNDERLINE, 0],
		);
	} finally {
		renderer.destroy();
	}
});
