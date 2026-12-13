import assert from "node:assert/strict";
import { test } from "bun:test";
import { TextAttributes } from "@opentui/core";
import { markdown } from "../../src/tui/markdown.js";
import { styled } from "../../src/tui/style.js";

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

test("Markdown links carry a safe target, underlined and hyperlinked when styled", () => {
	const href = (s: string) => markdown(s).find(p => p.href)?.href;
	assert.equal(href("[docs](https://example.org/a)"), "https://example.org/a");
	assert.equal(href("<https://example.org>"), "https://example.org/");
	assert.equal(href("see https://example.org/x"), "https://example.org/x", "bare URLs are links");
	assert.equal(href("[mail](mailto:a@example.org)"), "mailto:a@example.org");
	assert.equal(href("[f](/tmp/a.png)"), "file:///tmp/a.png");
	assert.equal(href("![shot](/tmp/a.png)"), "file:///tmp/a.png", "image references link without loading");
	for (const unsafe of [
		"[x](javascript:alert(1))",
		"[x](vscode://file/etc)",
		"[x](file://remote/share)",
		"[x](//example.org)",
		"[x](src/a.ts)",
		"[x](data:text/html,hi)",
	])
		assert.equal(href(unsafe), undefined, unsafe);
	// The target stays visible next to a label that differs from it.
	assert.equal(
		markdown("[click](https://evil.example)")
			.map(p => p.text)
			.join(""),
		"click (https://evil.example)",
	);
	assert.equal(
		markdown("| a |\n|---|\n| [x](https://example.org) |").find(p => p.href)?.href,
		"https://example.org/",
		"links keep their target in table cells",
	);
	assert.equal(markdown("> [q](https://example.org)").find(p => p.href)?.href, "https://example.org/");

	const chunks = styled(markdown("[docs](https://example.org)")).chunks;
	const linked = chunks.find(c => c.link);
	assert.equal(linked?.link?.url, "https://example.org/");
	assert.ok((linked!.attributes ?? 0) & TextAttributes.UNDERLINE, "links are underlined");
	const long = `https://example.org/${"a".repeat(600)}`;
	assert.ok(!styled(markdown(`[long](${long})`)).chunks.some(c => c.link), "over-long URLs stay plain text");
});
