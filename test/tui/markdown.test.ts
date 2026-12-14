import assert from "node:assert/strict";
import { test } from "bun:test";
import { TextAttributes } from "@opentui/core";
import { markdown, markdownBlocks } from "../../src/tui/markdown.js";
import { styled } from "../../src/tui/style.js";

test("Markdown formats headings, nested styles, lists and literal code", () => {
	const spans = markdown(
		"# Title\n\n1. **strong** and *light*\n2. ~~old~~ `**literal**`\n\n> [docs](https://example.org)\n\n```js\n  let x = '*';\n```",
	);
	assert.equal(
		spans.map(s => s.text).join(""),
		"Title\n\n1. strong and light\n2. old **literal**\n\n│ docs\n\n╭ js\n│   let x = '*';",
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
	assert.equal(plain("![test](file:///tmp/photo.png)"), "[image: test]");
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
	// Only the label is printed until the user focuses the link.
	assert.equal(
		markdown("[click](https://evil.example)")
			.map(p => p.text)
			.join(""),
		"click",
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

test("bare links have compact labels and focused styled fragments retain terminal links", () => {
	const plain = (text: string) =>
		markdown(text)
			.map(part => part.text)
			.join("");
	assert.equal(plain("https://www.example.org/docs/start?token=hidden"), "example.org/start");
	assert.equal(plain("<file:///tmp/report.txt>"), "report.txt");
	assert.equal(plain("www.example.org"), "example.org");
	assert.equal(plain("a@example.org"), "email · example.org");
	assert.equal(plain("[https://example.org](https://example.org/)"), "example.org");
	const parts = markdown("[one **two**](https://example.org)[three](https://example.org)");
	assert.equal(parts[0]?.destination, parts[1]?.destination);
	assert.notEqual(parts[1]?.destination, parts[2]?.destination);
	const chunks = styled(parts, "text", parts[0]?.destination).chunks;
	assert.ok(chunks.every(chunk => chunk.link?.url === "https://example.org/"));
	assert.ok(chunks[0]?.bg && chunks[1]?.bg && !chunks[2]?.bg);
});

test("markdownBlocks splits resolved inline images in order and keeps unresolved, code, link and table images inline", () => {
	const seen: string[] = [];
	const allowed = new Set(["a.png", "b.png", "quote.png", "item.png"]);
	const blocks = markdownBlocks(
		[
			"Before ![first](a.png) middle ![missing](/tmp/nope.png) after.",
			"",
			"![second](b.png)",
			"",
			"> Quoted",
			"> ![q](quote.png)",
			"",
			"- ![li](item.png)",
			"- `![code](a.png)` and [![badge](a.png)](https://example.org)",
			"",
			"```md",
			"![fenced](a.png)",
			"```",
			"",
			"| col |",
			"| --- |",
			"| ![cell](a.png) |",
		].join("\n"),
		{
			resolveImage: ({ href }) => {
				seen.push(href);
				return allowed.has(href) ? `img:${href}` : undefined;
			},
		},
	);
	assert.deepEqual(seen, ["a.png", "/tmp/nope.png", "b.png", "quote.png", "item.png"]);
	const summary = blocks.map(part =>
		part.kind === "prose"
			? ["prose", part.spans.map(s => s.text).join(""), part.gapBefore]
			: part.kind === "image"
				? ["image", part.alt, part.image, part.indent, part.gapBefore]
				: ["table", part.rows, part.gapBefore],
	);
	assert.deepEqual(summary, [
		["prose", "Before", 0],
		["image", "first", "img:a.png", 0, 0],
		["prose", "middle [image: missing] after.", 0],
		["image", "second", "img:b.png", 0, 1],
		["prose", "│ Quoted", 1],
		["image", "q", "img:quote.png", 2, 0],
		["prose", "•", 1],
		["image", "li", "img:item.png", 2, 0],
		["prose", "• ![code](a.png) and [image: badge] (a.png)\n\n╭ md\n│ ![fenced](a.png)", 0],
		["table", 3, 1],
	]);
	const fallbackProse = blocks[2];
	assert.equal(fallbackProse?.kind, "prose");
	assert.equal(fallbackProse.spans.find(s => s.href)?.href, "file:///tmp/nope.png");
});
