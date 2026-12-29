import { Effect } from "@/effect.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import { CodeRenderable, MAX_LINK_URL_BYTES, NativeImage, TextAttributes, TextRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { render } from "@opentui/solid";
import { createSignal } from "solid-js";
import { FullResolutionLink } from "@/tui/attachments.tsx";
import { CopyableBlock } from "@/tui/copyable.ts";
import { TranscriptLink } from "@/tui/links.tsx";
import {
	clean,
	compactLinkLabel,
	destroyMarkdownResources,
	Markdown,
	type RenderedMarkdown,
	type RenderMarkdownOptions,
	safeLinkUrl,
} from "@/tui/markdown.tsx";
import { COLORS } from "@/tui/style.ts";
import { ScrollableTable } from "@/tui/tables.tsx";

type TestSetup = Awaited<ReturnType<typeof createTestRenderer>>;

const setups: TestSetup[] = [];

async function makeRenderer(width = 80, height = 30, hyperlinks = false): Promise<TestSetup> {
	const setup = await createTestRenderer({ width, height });
	if (hyperlinks) {
		Object.defineProperty(setup.renderer.root.ctx, "capabilities", {
			value: { ...setup.renderer.root.ctx.capabilities, hyperlinks: true },
		});
	}
	setups.push(setup);
	return setup;
}

async function closeAll(): Promise<void> {
	while (setups.length) {
		const setup = setups.pop()!;
		const ctx = setup.renderer.root.ctx;
		setup.renderer.destroy();
		await Effect.runPromise(destroyMarkdownResources(ctx));
	}
}

afterEach(closeAll);

async function renderOne(
	source: string,
	options: Partial<RenderMarkdownOptions> & { width?: number; height?: number; hyperlinks?: boolean } = {},
): Promise<{ setup: TestSetup; rendered: RenderedMarkdown; text: string }> {
	await closeAll();
	const width = options.width ?? 80;
	const height = options.height ?? 30;
	const setup = await makeRenderer(width, height, options.hyperlinks ?? false);
	let rendered!: RenderedMarkdown;
	await render(
		() => (
			<Markdown
				{...options}
				text={source}
				width={width}
				ref={value => {
					rendered = value;
				}}
			/>
		),
		setup.renderer,
	);
	assert.ok(rendered);
	await setup.renderOnce();
	if (rendered.codeBlocks.length) {
		await Promise.all(rendered.codeBlocks.map(code => code.highlightingDone));
		await setup.renderOnce();
	}
	const text = setup
		.captureCharFrame()
		.split("\n")
		.map(line => line.trimEnd())
		.join("\n")
		.replace(/\n+$/, "");
	return { setup, rendered, text };
}

function png1x1(): NativeImage {
	return NativeImage.fromRgba(new Uint8Array([255, 0, 0, 255]), 1, 1);
}

test("Markdown formats headings, nested styles, lists, blockquotes and literal code", async () => {
	const { setup, text } = await renderOne(
		"# Title\n\n1. **strong** and *light*\n2. ~~old~~ `**literal**`\n\n> [docs](https://example.org)\n\n```js\n  let x = '*';\n```",
	);
	assert.equal(text, "Title\n\n1. strong and light\n2. old **literal**\n\n│ docs\n\n╭ js\n│   let x = '*';");
	const spans = setup.captureSpans().lines.flatMap(line => line.spans);
	const find = (needle: string) => {
		const found = spans.find(s => s.text.includes(needle));
		assert.ok(found, `expected span containing ${JSON.stringify(needle)}`);
		return found;
	};
	assert.ok((find("Title").attributes & TextAttributes.BOLD) !== 0);
	assert.ok((find("strong").attributes & TextAttributes.BOLD) !== 0);
	assert.ok((find("light").attributes & TextAttributes.ITALIC) !== 0);
	assert.ok((find("old").attributes & TextAttributes.STRIKETHROUGH) !== 0);
	assert.deepEqual(find("**literal**").fg.buffer, COLORS.cyan.buffer);
});

test("Markdown code, text and quote blocks keep their source to copy, at any depth", async () => {
	const { setup, rendered } = await renderOne(
		"> a **b**\n> ```js\n> > x\n> ```\n>\n> > n1\n> > n2\n> lazy\n\n- item\n\n  > l1\n  > l2\n\n```\nplain\n  text\n```\n\n```\n```",
	);
	const blocks = rendered.items.filter(item => item instanceof CopyableBlock);
	assert.deepEqual(
		blocks.filter(block => block.canSelect()).map(block => [block.kind, block.content]),
		[
			["quote", "a **b**\n```js\n> x\n```\n\n> n1\n> n2\nlazy"],
			["code", "> x"],
			["quote", "n1\nn2\nlazy"],
			["quote", "l1\nl2"],
			["text", "plain\n  text"],
		],
		"an empty block has nothing to copy",
	);
	const edge = () => setup.captureSpans().lines[0]!.spans[0]!.fg;
	assert.deepEqual(edge().buffer, COLORS.faint.buffer);
	blocks[0]!.setSelected(true);
	await setup.renderOnce();
	assert.deepEqual(edge().buffer, COLORS.blue.buffer);
});

test("Markdown measures tables in cells, strips control codes and keeps image references inert", async () => {
	const table = await renderOne("| 名 | Time |\n|---|---:|\n| x | 1 |");
	assert.equal(table.text, "名 │ Time\n───┼─────\nx  │    1");

	const img = await renderOne("![test](file:///tmp/photo.png)");
	assert.equal(img.text, "[image: test]");

	assert.doesNotMatch(clean("hello\x1b]52;c;AAAA\x07"), /[\x1b\x07]/);
	const esc = await renderOne("hello\x1b]52;c;AAAA\x07");
	assert.doesNotMatch(esc.text, /[\x1b\x07]/);

	// Bidi controls could make text read as something else; the letters of right-to-left scripts stay.
	const bidi = await renderOne("run \u202etxt.exe\u202c and \u2067x\u2069 \u200f\u061c");
	assert.equal(bidi.text, "run txt.exe and x");
	const rtl = await renderOne("שלום עולם");
	assert.equal(rtl.text, "שלום עולם");
});

test("Markdown links carry a safe target, underlined and hyperlinked when styled", async () => {
	const firstLink = async (s: string) => {
		const { rendered } = await renderOne(s);
		return rendered.items.find((item): item is TranscriptLink => item instanceof TranscriptLink);
	};

	assert.equal((await firstLink("[docs](https://example.org/a)"))?.href, "https://example.org/a");
	assert.equal((await firstLink("<https://example.org>"))?.href, "https://example.org/");
	assert.equal((await firstLink("see https://example.org/x"))?.href, "https://example.org/x", "bare URLs are links");
	assert.equal((await firstLink("[mail](mailto:a@example.org)"))?.href, "mailto:a@example.org");
	assert.equal((await firstLink("[f](/tmp/a.png)"))?.href, "file:///tmp/a.png");
	assert.equal(
		(await firstLink("![shot](/tmp/a.png)"))?.href,
		"file:///tmp/a.png",
		"image references link without loading",
	);

	for (const unsafe of [
		"[x](javascript:alert(1))",
		"[x](vscode://file/etc)",
		"[x](file://remote/share)",
		"[x](//example.org)",
		"[x](src/a.ts)",
		"[x](data:text/html,hi)",
	]) {
		assert.equal(await firstLink(unsafe), undefined, unsafe);
	}

	// Only the label is printed until the user focuses the link.
	assert.equal((await renderOne("[click](https://evil.example)")).text, "click");
	assert.equal(
		(await firstLink("| a |\n|---|\n| [x](https://example.org) |"))?.href,
		"https://example.org/",
		"links keep their target in table cells",
	);
	assert.equal((await firstLink("> [q](https://example.org)"))?.href, "https://example.org/");

	// Verify OSC 8 link URL and underline attribute on rendered chunks.
	const { rendered } = await renderOne("[docs](https://example.org)");
	const linkItem = rendered.items.find((item): item is TranscriptLink => item instanceof TranscriptLink);
	assert.ok(linkItem);
	const linkedChunk = linkItem.parent.textNode.toChunks().find(c => c.link);
	assert.equal(linkedChunk?.link?.url, "https://example.org/");
	assert.ok(((linkedChunk?.attributes ?? 0) & TextAttributes.UNDERLINE) !== 0, "links are underlined");

	const long = `https://example.org/${"a".repeat(600)}`;
	assert.equal(safeLinkUrl(long), undefined, "over-long URLs are rejected");
	assert.equal(await firstLink(`[long](${long})`), undefined, "over-long URLs stay plain text");
});

test("bare links have compact labels", async () => {
	assert.equal((await renderOne("https://www.example.org/docs/start?token=hidden")).text, "example.org/start");
	assert.equal((await renderOne("<file:///tmp/report.txt>")).text, "report.txt");
	assert.equal((await renderOne("www.example.org")).text, "example.org");
	assert.equal((await renderOne("a@example.org")).text, "email · example.org");
	assert.equal((await renderOne("[https://example.org](https://example.org/)")).text, "example.org");
	assert.equal(compactLinkLabel(new URL("https://example.org/" + "a".repeat(60))).length, 44);
});

test("focusing a styled Markdown link preserves its attributes and restores its original colors", async () => {
	const href = "https://example.org/";
	const source = `[**first** *~~second~~* \`code\`](${href})[third](${href}) tail`;
	for (const hyperlinks of [false, true]) {
		const { setup, rendered } = await renderOne(source, { hyperlinks });
		const [first, third] = rendered.items.filter((item): item is TranscriptLink => item instanceof TranscriptLink);
		assert.ok(first && third);
		assert.equal(first.href, third.href);
		const chunks = () => first.parent.textNode.toChunks();
		const original = chunks();
		const expected = [
			["first", COLORS.blue, TextAttributes.BOLD],
			["second", COLORS.blue, TextAttributes.ITALIC | TextAttributes.STRIKETHROUGH],
			["code", COLORS.cyan, 0],
		] as const;
		for (const [text, color, attributes] of expected) {
			const part = original.find(chunk => chunk.text === text);
			assert.equal(part?.link?.url, href);
			assert.deepEqual(part?.fg, color);
			assert.equal(part?.attributes, attributes | TextAttributes.UNDERLINE);
		}

		first.setSelected(true);
		first.rows();
		await setup.renderOnce();
		for (const [text, , attributes] of expected) {
			const part = chunks().find(chunk => chunk.text === text);
			assert.equal(part?.link?.url, href);
			assert.deepEqual(part?.fg, COLORS.bg);
			assert.deepEqual(part?.bg, COLORS.blue);
			assert.equal(part?.attributes, attributes | TextAttributes.UNDERLINE);
		}
		assert.deepEqual(
			chunks().find(chunk => chunk.text === "third"),
			original.find(chunk => chunk.text === "third"),
		);
		const focused = setup
			.captureSpans()
			.lines.flatMap(line => line.spans)
			.find(part => part.text.includes("second"));
		assert.ok(focused?.bg.equals(COLORS.blue), "measuring the focused link leaves its repaint pending");

		first.setSelected(false);
		await setup.renderOnce();
		assert.deepEqual(chunks(), original);
	}
});

test("Markdown reacts to source and dim changes while keeping oversized URLs in plain text", async () => {
	const setup = await makeRenderer(70, 10, true);
	const [source, setSource] = createSignal("[first](https://example.org/first)");
	const [dim, setDim] = createSignal(false);
	let current!: RenderedMarkdown;
	await render(
		() => (
			<Markdown
				text={source()}
				dim={dim()}
				width={70}
				ref={value => {
					current = value;
				}}
			/>
		),
		setup.renderer,
	);
	await setup.renderOnce();
	const findLink = () => current.items.find((item): item is TranscriptLink => item instanceof TranscriptLink);
	assert.equal(findLink()?.href, "https://example.org/first");

	const nextHref = "https://example.org/next";
	const longHref = `https://example.org/${"猫".repeat(Math.floor(MAX_LINK_URL_BYTES / 3) + 1)}`;
	setSource(`[new](${nextHref}) [too long](${longHref})`);
	setDim(true);
	await setup.renderOnce();

	const next = findLink();
	assert.ok(next);
	assert.equal(next.href, nextHref);
	assert.equal(current.items.length, 1);
	assert.equal(current.plainText, `new too long (${longHref})`);
	const chunks = next.parent.textNode.toChunks();
	const [linked] = chunks.filter(chunk => chunk.link);
	assert.equal(linked?.text, "new");
	assert.equal(linked?.link?.url, nextHref);
	assert.equal(linked?.attributes, TextAttributes.UNDERLINE);
	assert.deepEqual(linked?.fg, COLORS.dim);
	const long = chunks.find(chunk => chunk.text === "too long");
	assert.equal(long?.link, undefined);
	assert.equal(long?.attributes, 0);
});

test("Markdown splits resolved inline images in order and keeps unresolved, code, link and table images inline", async () => {
	const seen: string[] = [];
	const allowed = new Set(["a.png", "b.png", "quote.png", "item.png"]);
	const thumb = png1x1();
	try {
		const { rendered, text } = await renderOne(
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
				height: 50,
				resolveImage: ({ alt, href }) => {
					seen.push(href);
					return allowed.has(href)
						? { thumbnail: thumb, source: { width: 1, height: 1 }, label: alt, path: href }
						: undefined;
				},
			},
		);

		assert.deepEqual(seen, ["a.png", "/tmp/nope.png", "b.png", "quote.png", "item.png"]);
		assert.equal(rendered.images.length, 4);
		assert.deepEqual(
			rendered.images.map(img => img.indent),
			[0, 0, 2, 2],
		);
		assert.equal(rendered.tables.length, 1);

		// Verify transcript item order: first image -> fallback link -> second image -> quote -> its image -> list image -> badge link -> code -> table.
		const itemKinds = rendered.items.map(item =>
			item.kind === "image"
				? "image"
				: item instanceof ScrollableTable
					? "table"
					: "href" in item
						? `link:${item.href}`
						: item.kind,
		);
		assert.deepEqual(itemKinds, [
			"image",
			"link:file:///tmp/nope.png",
			"image",
			"quote",
			"image",
			"image",
			"link:https://example.org/",
			"code",
			"table",
		]);

		assert.match(text, /Before/);
		assert.match(text, /middle \[image: missing\] after\./);
		assert.match(text, /│ Quoted/);
		assert.match(text, /- !\[code\]\(a\.png\) and \[image: badge\] \(a\.png\)/);
		assert.match(text, /╭ md\n│ !\[fenced\]\(a\.png\)/);
		assert.match(text, /\[image: cell\] \(a\.png\)/);
	} finally {
		thumb.dispose();
	}
});

test("full-resolution image links retarget and respect the URL byte limit", async () => {
	const setup = await makeRenderer(80, 10, true);
	const [href, setHref] = createSignal("file:///tmp/first.png");
	await render(() => <FullResolutionLink href={href()} right />, setup.renderer);
	const caption = () => setup.renderer.root.getChildren().find(child => child instanceof TextRenderable);
	await setup.renderOnce();
	assert.equal(caption()?.textAlign, "right");
	assert.equal(caption()?.textNode.toChunks()[0]?.link?.url, href());
	assert.ok((caption()?.textNode.toChunks()[0]?.attributes ?? 0) & TextAttributes.UNDERLINE);

	setHref("file:///tmp/second.png");
	await setup.renderOnce();
	assert.equal(caption()?.textNode.toChunks()[0]?.link?.url, href());

	setHref(`file:///${"é".repeat(MAX_LINK_URL_BYTES / 2)}`);
	await setup.renderOnce();
	assert.equal(caption(), undefined);

	setHref("");
	await setup.renderOnce();
	const plain = caption()?.textNode.toChunks()[0];
	assert.equal(plain?.text, "↗ Open full resolution");
	assert.equal(plain.link, undefined);
});

test("fenced code blocks apply language-specific Tree-sitter syntax highlighting for TS, JS, and Zig", async () => {
	const tsSource = [
		"```ts",
		"// greet helper",
		"const count: number = 42;",
		'function greet(name: string) { return "hi"; }',
		"```",
	].join("\n");
	const ts = await renderOne(tsSource);
	assert.equal(ts.rendered.codeBlocks.length, 1);
	assert.ok(ts.rendered.codeBlocks[0] instanceof CodeRenderable);
	assert.equal(ts.rendered.codeBlocks[0].filetype, "typescript");

	const tsSpans = ts.setup.captureSpans().lines.flatMap(line => line.spans);
	const findColor = (spans: typeof tsSpans, needle: string) => {
		const found = spans.find(s => s.text.trim() === needle);
		assert.ok(found, `expected span matching ${JSON.stringify(needle)}`);
		return found;
	};
	const kw = findColor(tsSpans, "const");
	const num = findColor(tsSpans, "42");
	const str = findColor(tsSpans, '"hi"');
	const fn = findColor(tsSpans, "greet");
	const comment = findColor(tsSpans, "// greet helper");
	assert.deepEqual(kw.fg.buffer, COLORS.magenta.buffer, "TS keyword is magenta");
	assert.deepEqual(num.fg.buffer, COLORS.yellow.buffer, "TS number is yellow");
	assert.deepEqual(str.fg.buffer, COLORS.green.buffer, "TS string is green");
	assert.deepEqual(fn.fg.buffer, COLORS.blue.buffer, "TS function is blue");
	assert.deepEqual(comment.fg.buffer, COLORS.faint.buffer, "TS comment is faint");
	assert.ok((comment.attributes & TextAttributes.ITALIC) !== 0, "TS comment is italic");

	// Zig highlighting
	const zig = await renderOne("```zig\nconst answer: u32 = 7;\n```");
	assert.equal(zig.rendered.codeBlocks[0]?.filetype, "zig");
	const zigSpans = zig.setup.captureSpans().lines.flatMap(line => line.spans);
	assert.deepEqual(findColor(zigSpans, "const").fg.buffer, COLORS.magenta.buffer, "Zig keyword is magenta");
	assert.deepEqual(findColor(zigSpans, "u32").fg.buffer, COLORS.cyan.buffer, "Zig builtin type is cyan");
	assert.deepEqual(findColor(zigSpans, "7").fg.buffer, COLORS.yellow.buffer, "Zig number is yellow");

	// JavaScript highlighting
	const js = await renderOne('```js\nexport const msg = "ok";\n```');
	assert.equal(js.rendered.codeBlocks[0]?.filetype, "javascript");
	const jsSpans = js.setup.captureSpans().lines.flatMap(line => line.spans);
	assert.deepEqual(findColor(jsSpans, "export").fg.buffer, COLORS.magenta.buffer, "JS keyword is magenta");
	assert.deepEqual(findColor(jsSpans, '"ok"').fg.buffer, COLORS.green.buffer, "JS string is green");
});

test("unrecognized and plain fenced code blocks render cleanly without crashing", async () => {
	const unknown = await renderOne("```not-a-real-lang\nalpha = 1\n```\n\n```\nplain fence\n```");
	assert.match(unknown.text, /╭ not-a-real-lang\n│ alpha = 1/);
	assert.match(unknown.text, /│ plain fence/);
	const spans = unknown.setup.captureSpans().lines.flatMap(line => line.spans);
	const plainLine = spans.find(s => s.text.includes("plain fence"));
	assert.ok(plainLine);
	assert.deepEqual(plainLine.fg.buffer, COLORS.green.buffer, "plain code block uses green fallback");
	const unknownLine = spans.find(s => s.text.includes("alpha = 1"));
	assert.ok(unknownLine);
	assert.deepEqual(unknownLine.fg.buffer, COLORS.green.buffer, "unrecognized language uses green fallback");
});

test("dimmed Markdown renders prose dimmed while preserving focusable links", async () => {
	const { rendered, setup } = await renderOne("Checking [docs](https://example.org)", { dim: true });
	const links = rendered.items.filter((item): item is TranscriptLink => item instanceof TranscriptLink);
	assert.equal(links.length, 1);
	assert.equal(links[0]!.href, "https://example.org/");
	assert.ok(links[0]!.parent instanceof TextRenderable);
	const spans = setup.captureSpans().lines.flatMap(line => line.spans);
	const checking = spans.find(s => s.text.includes("Checking"));
	assert.ok(checking);
	assert.deepEqual(checking.fg.buffer, COLORS.dim.buffer);
});

import { MathCache } from "@/tui/latex.ts";

test("math delimiters respect escapes, code, URLs and currency", async () => {
	const math = new MathCache();
	try {
		for (const source of [
			"$5–$10",
			"$5 - $10",
			"$HOME",
			"\\$x$",
			"$ x$",
			"$x $",
			"$x$2",
			"`$x$`",
			"[link](https://example.org/$x$)",
			"https://example.org/$x$",
			"    $x$",
			"```tex\n$x$\n```",
			"```latex\n$x$\n```",
		]) {
			const { rendered } = await renderOne(source, { math });
			assert.equal(rendered.math.length, 0, source);
		}
		const inline = await renderOne("**$x_i$** and \\(a+b\\) with $a\\$b$", { math });
		assert.equal(inline.rendered.math.length, 1);
		assert.match(inline.text, /x_i and a\+b with a\\\$b/);

		const display = await renderOne("$$a$$\n\\[b\\]\n```math\nc\n```", { math });
		assert.equal(display.rendered.math.length, 3);
		assert.equal(display.rendered.plainText, "a\nb\nc");
	} finally {
		math.dispose();
	}
});

test("math in nested quotes and lists retains indentation and raw fallback", async () => {
	const math = new MathCache();
	try {
		const { rendered, text } = await renderOne("> - $x_i$ here\n>\n>   $$y^2$$\n\n```math\nz_1\n```", { math });
		assert.match(text, /x_i/);
		assert.match(text, /y\^2/);
		assert.match(text, /z_1/);
		assert.deepEqual(
			rendered.math.map(ref => ref.indent),
			[4, 4, 0],
		);
		assert.deepEqual(
			rendered.items.map(item => item.kind),
			["quote", "math", "math"],
		);
	} finally {
		math.dispose();
	}
});

test("table panning and link identity survive focus and reactive width changes", async () => {
	const setup = await makeRenderer(28, 12, true);
	const [width, setWidth] = createSignal(28);
	const source = [
		"| A | B | [Header](https://example.org) |",
		"| --- | --- | --- |",
		"| [left](https://example.org) | the middle column is quite long | [right **link**](https://example.org) |",
	].join("\n");
	let current!: RenderedMarkdown;
	await render(
		() => (
			<Markdown
				text={source}
				width={width()}
				ref={value => {
					current = value;
				}}
			/>
		),
		setup.renderer,
	);
	await setup.renderOnce();

	const [table] = current.tables;
	assert.ok(table);
	assert.ok(table.canSelect());
	const [header, left, right] = table.links;
	assert.ok(header && left && right);
	assert.equal(header.href, left.href);
	assert.equal(left.href, right.href);
	// Focus the offscreen occurrence and retain its link, focus and scroll position when refit.
	right.setSelected(true);
	await setup.renderOnce();
	assert.equal(table.scrollLeft, table.maxScroll);
	assert.equal(table.scrollTarget.scrollLeft, table.scrollLeft);
	assert.match(setup.captureCharFrame(), /right link/);
	setWidth(24);
	setup.resize(24, 12);
	await setup.renderOnce();
	assert.equal(current.tables[0], table);
	assert.equal(current.items.at(-1), right);
	assert.ok(right.parent.textNode.toChunks().some(chunk => chunk.text === "right " && chunk.bg?.equals(COLORS.blue)));
	assert.ok(table.scrollTarget.scrollLeft > 0);

	right.setSelected(false);
	left.setSelected(true);
	await setup.renderOnce();
	assert.equal(table.scrollLeft, 0);
	assert.match(setup.captureCharFrame(), /left/);
	assert.ok(!right.parent.textNode.toChunks().some(chunk => chunk.text === "right " && chunk.bg?.equals(COLORS.blue)));

	left.setSelected(false);
	table.setSelected(true);
	await setup.renderOnce();
	table.setSelected(false);
	header.setSelected(true);
	await setup.renderOnce();
	assert.equal(table.scrollLeft, table.maxScroll);
	assert.ok(header.parent.textNode.toChunks().some(chunk => chunk.text === "Header" && chunk.bg?.equals(COLORS.blue)));
	assert.match(setup.captureCharFrame(), /Header/);
	header.setSelected(false);

	setWidth(100);
	setup.resize(100, 12);
	await setup.renderOnce();
	assert.equal(table.canSelect(), false);
	assert.equal(current.tables[0], table);
	assert.doesNotMatch(setup.captureCharFrame(), /━/);
});

test("nested tables keep alignment and links with missing cells and adjacent tables", async () => {
	const nested = await renderOne(
		[
			"> | Left | Right |",
			"> | --- | ---: |",
			"> | x |",
			"> | [first](https://example.org) | 1 |",
			"",
			"| next |",
			"| --- |",
			"| [second](https://example.net) |",
		].join("\n"),
	);
	assert.equal(nested.rendered.tables.length, 2);
	assert.match(nested.text, /│ first │ {5}1/);
	assert.deepEqual(
		nested.rendered.tables.map(table => table.links.map(link => link.href)),
		[["https://example.org/"], ["https://example.net/"]],
	);
});
