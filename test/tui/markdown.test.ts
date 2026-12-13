import assert from "node:assert/strict";
import { test } from "bun:test";
import { markdown } from "../../src/tui/markdown.js";

test("Markdown formats headings, nested styles, lists and literal code", () => {
	const spans = markdown(
		"# Title\n\n1. **strong** and *light*\n2. ~~old~~ `**literal**`\n\n> [docs](https://example.org)\n\n```js\n  let x = '*';\n```",
	);
	assert.equal(
		spans.map(s => s.text).join(""),
		"Title\n\n1. strong and light\n2. old **literal**\n\n│ docs (https://example.org)\n\n╭ js\n│   let x = '*';",
	);
	assert.ok(spans.find(s => s.text === "Title")?.bold);
	assert.ok(spans.find(s => s.text === "strong")?.bold);
	assert.ok(spans.find(s => s.text === "light")?.italic);
	assert.ok(spans.find(s => s.text === "old")?.strike);
});

test("Markdown measures tables in cells, strips control codes and keeps image references inert", () => {
	const plain = (s: string) =>
		markdown(s)
			.map(p => p.text)
			.join("");
	assert.equal(plain("| 名 | Time |\n|---|---:|\n| x | 1 |"), "名 │ Time\n───┼─────\nx  │    1");
	assert.equal(plain("![test](file:///tmp/photo.png)"), "[image: test] (file:///tmp/photo.png)");
	assert.doesNotMatch(plain("hello\x1b]52;c;AAAA\x07"), /[\x1b\x07]/);
	// Bidi controls could make text read as something else; the letters of right-to-left scripts stay.
	assert.equal(plain("run \u202etxt.exe\u202c and \u2067x\u2069 \u200f\u061c"), "run txt.exe and x ");
	assert.equal(plain("שלום עולם"), "שלום עולם");
});
