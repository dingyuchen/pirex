import { Effect } from "@/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, spyOn, test } from "bun:test";
import { OptimizedBuffer } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { render } from "@opentui/solid";
import { createSignal } from "solid-js";
import { Markdown, type RenderedMarkdown } from "@/tui/markdown.tsx";
import {
	initMermaidEngine,
	isMermaidEngineReady,
	MarkdownMermaid,
	type MarkdownMermaidOptions,
	type MarkdownMermaidView,
	MAX_MERMAID_SOURCE_LENGTH,
	MermaidCache,
	renderMermaid,
	renderMermaidSvg,
	resolveMermaidTheme,
	themeMermaidSvg,
} from "@/tui/mermaid.tsx";
import { COLORS } from "@/tui/style.ts";
import { permissions } from "../fixtures/platform.ts";

type TestSetup = Awaited<ReturnType<typeof createTestRenderer>>;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-mermaid-test-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const setups: TestSetup[] = [];
const caches: MermaidCache[] = [];

beforeAll(async () => {
	await Effect.runPromise(initMermaidEngine());
});

afterEach(() => {
	while (setups.length) {
		setups.pop()!.renderer.destroy();
	}
	while (caches.length) {
		caches.pop()!.dispose();
	}
});

async function makeRenderer(
	width = 80,
	height = 30,
	resolution?: { readonly width: number; readonly height: number },
): Promise<TestSetup> {
	const setup = await createTestRenderer({ width, height });
	if (resolution) {
		Object.defineProperty(setup.renderer, "resolution", { configurable: true, value: resolution });
	}
	setups.push(setup);
	return setup;
}

function makeCache(max?: number, exportDir?: string): MermaidCache {
	const cache = new MermaidCache({ ...(max ? { max } : {}), ...(exportDir ? { exportDir } : {}) });
	caches.push(cache);
	return cache;
}

function setResolution(setup: TestSetup, width: number, height: number): void {
	Object.defineProperty(setup.renderer, "resolution", { configurable: true, value: { width, height } });
}

function frameText(setup: TestSetup): string {
	return setup
		.captureCharFrame()
		.split("\n")
		.map(line => line.trimEnd())
		.join("\n")
		.replace(/\n+$/, "");
}

describe("Mermaid Pele engine & SVG theming", () => {
	test("themeMermaidSvg resolves CSS variables, color-mix, currentColor, and style rx", () => {
		const theme = resolveMermaidTheme({ fg: "#c0caf5", bg: "#1a1b26", mode: "dark" });
		const raw =
			'<svg style="--_bg:var(--pele-bg,#fff);--_fg:var(--pele-fg,#111);--_a:var(--pele-surface-alt,#eee);--_r:var(--pele-radius,4px)" fill="var(--_fg)">' +
			'<rect x="0" y="0" width="40" height="20" fill="var(--_bg)" stroke="currentColor" style="rx:var(--_r)"/>' +
			'<path stroke="color-mix(in srgb,var(--_a) 50%,var(--_bg))"/>' +
			"</svg>";
		const out = themeMermaidSvg(raw, theme, { sansSerif: "Arial", monospace: "SF Mono" });
		assert.doesNotMatch(out, /var\(--/);
		assert.doesNotMatch(out, /color-mix\(/);
		assert.doesNotMatch(out, /\bcurrentColor\b/);
		assert.match(out, /fill="#c0caf5"/);
		assert.match(out, /fill="#1a1b26"/);
		assert.match(out, /rx="4"/);
		assert.doesNotMatch(out, /style="rx:/);
	});

	test("renderMermaid rasterizes flowchart, sequence, and subgraph diagrams within bounds", () => {
		assert.equal(isMermaidEngineReady(), true);
		const samples = [
			{
				src: "flowchart LR\n  A[Start] --> B{Check}\n  B -->|Yes| C[Done]\n  B -->|No| A",
				type: "flowchart",
			},
			{
				src: "sequenceDiagram\n  Alice->>Bob: Request\n  Bob-->>Alice: Response",
				type: "sequence",
			},
			{
				src: "flowchart TD\n  subgraph Core\n    A[Parser] --> B[Layout]\n  end\n  B --> C[SVG]",
				type: "flowchart",
			},
		];
		for (const sample of samples) {
			const res = renderMermaid(sample.src, {
				cell: { width: 10, height: 20 },
				maxCols: 60,
				maxHeightPx: 400,
			});
			assert.equal(res.status, "ok", `expected ${sample.type} to render`);
			try {
				assert.equal(res.diagram.diagramType, sample.type);
				assert.ok(res.diagram.width > 0 && res.diagram.width <= 600);
				assert.ok(res.diagram.height > 0 && res.diagram.height <= 400);
			} finally {
				res.diagram.image.dispose();
			}
		}
	});

	test("renderMermaid rejects empty, invalid, and oversized input safely", () => {
		assert.equal(renderMermaid("   ").status, "error");
		assert.equal(renderMermaid("not-a-valid-mermaid-diagram\n???").status, "error");
		const huge = "flowchart LR\n" + "A --> B\n".repeat(Math.ceil(MAX_MERMAID_SOURCE_LENGTH / 7) + 10);
		const res = renderMermaid(huge);
		assert.equal(res.status, "error");
		assert.match(res.error.message, /length limit/i);
	});

	test("MermaidCache caches by source/theme/bounds and evicts LRU with disposal", () => {
		const cache = makeCache(2);
		const opts = { cell: { width: 10, height: 20 }, maxCols: 60 };

		const a1 = cache.get("flowchart LR\n  A --> B", opts);
		const a2 = cache.get("flowchart LR\n  A --> B", opts);
		assert.equal(a1.status, "ok");
		assert.equal(a2.status, "ok");
		assert.equal(a1.diagram.image, a2.diagram.image, "cache hit returns same NativeImage");
		assert.equal(cache.size, 1);

		const b = cache.get("sequenceDiagram\n  A->>B: hi", opts);
		assert.equal(b.status, "ok");
		assert.equal(cache.size, 2);

		// Touch A so B becomes least recently used, then insert C -> B is evicted.
		cache.get("flowchart LR\n  A --> B", opts);
		const c = cache.get("stateDiagram-v2\n  [*] --> Active", opts);
		assert.equal(c.status, "ok");
		assert.equal(cache.size, 2);

		// Changing theme produces a distinct cached bitmap.
		assert.equal(cache.setTheme({ fg: "#1a1b26", bg: "#ffffff", mode: "light" }), true);
		assert.equal(cache.setTheme({ fg: "#1a1b26", bg: "#ffffff", mode: "light" }), false);
		const lightA = cache.get("flowchart LR\n  A --> B", opts);
		assert.equal(lightA.status, "ok");
		assert.notEqual(lightA.diagram.image, a1.diagram.image);
	});

	test("renderMermaidSvg gives a standalone SVG with the theme's background and no unresolved CSS", () => {
		const wideDiagram =
			"flowchart LR\n  A[Start Process] --> B[Validate Input] --> C[Transform Data] --> D[Write Output] --> E[Done]";
		const terminal = renderMermaid(wideDiagram, { cell: { width: 8, height: 16 }, maxCols: 60 });
		assert.equal(terminal.status, "ok");
		terminal.diagram.image.dispose();

		const theme = resolveMermaidTheme({ bg: "#fffafa", mode: "light" });
		const exported = renderMermaidSvg(wideDiagram, { theme });
		assert.equal(exported.status, "ok");
		assert.match(exported.diagram, /^<svg [^>]*><rect width="100%" height="100%" fill="#fffafa"\/>/);
		assert.match(exported.diagram, /<\/svg>\s*$/);
		assert.doesNotMatch(exported.diagram, /var\(|color-mix\(|currentColor/);
		assert.match(exported.diagram, /Validate Input/);
		const width = Number(/ width="([0-9.]+)"/.exec(exported.diagram)?.[1]);
		assert.ok(width > terminal.diagram.svgWidth, "the layout is not narrowed to the terminal");
		assert.notEqual(renderMermaidSvg("not a diagram").status, "ok");
	});

	test("a diagram has one stored SVG, which follows the theme and is written again only when needed", () => {
		const dir = path.join(tmp, "one-file");
		const source = "flowchart LR\n  A --> B";
		const cache = makeCache(undefined, dir);
		cache.setTheme({ mode: "dark" });
		const file = cache.exportSvg(source)!;
		assert.equal(path.dirname(file), dir);
		assert.equal(permissions(file, 0o600), 0o600);
		const dark = fs.readFileSync(file);
		const written = fs.statSync(file).ino;
		assert.equal(cache.exportSvg(`\n${source}\n`), file);
		assert.equal(fs.statSync(file).ino, written, "an unchanged diagram is not written again");

		cache.setTheme({ mode: "light" });
		assert.equal(cache.exportSvg(source), file);
		assert.notDeepEqual(fs.readFileSync(file), dark, "the SVG follows the theme");
		// A reopened conversation starts with a new cache and may have another theme.
		const reopened = makeCache(undefined, dir);
		reopened.setTheme({ mode: "dark" });
		assert.equal(reopened.exportSvg(source), file);
		assert.deepEqual(fs.readFileSync(file), dark);
		assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);

		fs.unlinkSync(file);
		assert.equal(reopened.exportSvg(source), file);
		assert.ok(fs.existsSync(file), "a deleted SVG is written again");
		assert.notEqual(reopened.exportSvg("flowchart LR\n  A --> C"), file);
		assert.equal(makeCache().exportSvg(source), undefined);
	});
});

async function mountMermaid(setup: TestSetup, options: MarkdownMermaidOptions): Promise<MarkdownMermaidView> {
	let view!: MarkdownMermaidView;
	await render(
		() => (
			<MarkdownMermaid
				{...options}
				itemRef={item => {
					view = item;
				}}
			/>
		),
		setup.renderer,
	);
	return view;
}

describe("MarkdownMermaid renderable & Markdown integration", () => {
	test("MarkdownMermaid falls back to selectable raw code block without resolution or on syntax errors", async () => {
		const setup = await makeRenderer(80, 24);
		const cache = makeCache();

		// Unsupported/headless terminal (no pixel resolution) -> raw fallback.
		const noRes = await mountMermaid(setup, {
			source: "flowchart LR\n  A[Start] --> B[End]",
			cache,
			width: 60,
		});
		await setup.renderOnce();
		assert.equal(noRes.foldable, false);
		assert.equal(noRes.canSelect(), false);
		assert.match(frameText(setup), /╭ mermaid/);
		assert.match(frameText(setup), /A\[Start\] --> B\[End\]/);

		// Even with pixel resolution, invalid Mermaid syntax falls back cleanly to raw source.
		const invalid = await makeRenderer(80, 24, { width: 800, height: 480 });
		const broken = await mountMermaid(invalid, {
			source: "completely invalid diagram syntax !!!",
			cache,
			width: 60,
		});
		await invalid.renderOnce();
		assert.equal(broken.foldable, false);
		assert.equal(broken.canSelect(), false);
		assert.match(frameText(invalid), /completely invalid diagram syntax/);
	});

	test("MarkdownMermaid upgrades on resolution, paints Kitty graphics, and folds to chip + copyable source", async () => {
		const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
		try {
			const setup = await makeRenderer(80, 40);
			const cache = makeCache();
			let changes = 0;
			const view = await mountMermaid(setup, {
				source: "flowchart LR\n  A[Start] --> B[Done]",
				cache,
				width: 60,
				onChange: () => {
					changes++;
				},
			});
			await setup.renderOnce();
			assert.equal(view.foldable, false);
			assert.match(frameText(setup), /A\[Start\] --> B\[Done\]/);

			// Terminal resolution arrives -> upgrades to Kitty graphic.
			setResolution(setup, 800, 800);
			await Promise.resolve();
			await setup.renderOnce();
			await setup.renderOnce();

			assert.equal(view.foldable, true);
			assert.equal(view.canSelect(), true);
			assert.equal(view.diagramType, "flowchart");
			assert.ok(changes >= 1, "onChange fired on graphic upgrade");
			assert.doesNotMatch(frameText(setup), /A\[Start\]/);
			const kittyCalls = () => draw.mock.calls.filter(call => call[11] === "kitty");
			assert.ok(kittyCalls().length >= 1, "renders Mermaid diagram via Kitty graphics");

			// Fold via toggle() -> shows clickable chip AND selectable/copyable raw Mermaid source.
			view.toggle();
			await setup.renderOnce();
			assert.equal(view.folded, true);
			const foldedFrame = frameText(setup);
			assert.match(foldedFrame, /\[◇ flowchart · flowchart LR ▸\]/);
			assert.match(foldedFrame, /A\[Start\] --> B\[Done\]/);

			// Selecting while folded highlights the chip.
			view.setSelected(true);
			await setup.renderOnce();
			const chipSpan = setup
				.captureSpans()
				.lines.flatMap(l => l.spans)
				.find(s => s.text.includes("flowchart LR ▸"));
			assert.ok(chipSpan, "expected folded chip span");
			assert.deepEqual(chipSpan.bg.buffer, COLORS.blue.buffer);

			// Unfold -> hides chip/source and paints Kitty graphic again.
			draw.mockClear();
			view.toggle();
			await setup.renderOnce();
			assert.equal(view.folded, false);
			assert.doesNotMatch(frameText(setup), /A\[Start\]/);
			assert.ok(kittyCalls().length >= 1);
		} finally {
			draw.mockRestore();
		}
	});

	test("diagrams preserve loaded images when a sibling evicts their cache entry during the same frame", async () => {
		const setup = await makeRenderer(80, 40);
		const cache = makeCache(1);
		const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
		try {
			await render(
				() => (
					<>
						<MarkdownMermaid source="flowchart LR; A --> B" width={60} cache={cache} />
						<MarkdownMermaid source="flowchart LR; B --> C" width={60} cache={cache} />
					</>
				),
				setup.renderer,
			);
			await setup.renderOnce();
			setResolution(setup, 800, 800);
			await setup.renderOnce();
			const rows = draw.mock.calls.filter(call => call[11] === "kitty").map(call => call[2]);
			assert.equal(new Set(rows).size, 2);
			assert.equal(cache.size, 1);
		} finally {
			draw.mockRestore();
		}
	});

	test("failed SVG export keeps the diagram usable and retries on theme change", async () => {
		const setup = await makeRenderer(80, 40, { width: 800, height: 800 });
		const cache = makeCache(undefined, path.join(tmp, "retry"));
		const write = spyOn(fs, "writeFileSync").mockImplementation(() => {
			throw new Error("read-only directory");
		});
		try {
			const view = await mountMermaid(setup, {
				source: "flowchart LR\n  A[Export failure] --> B[Retry]",
				cache,
				width: 60,
			});
			view.refit(50);
			await setup.renderOnce();
			assert.equal(view.foldable, true);
			assert.doesNotMatch(frameText(setup), /Open full resolution/);
			assert.equal(write.mock.calls.length, 1, "resize does not retry failed exports");
			write.mockRestore();

			cache.setTheme({ bg: "#fffafa", mode: "light" });
			view.refit(50);
			await setup.renderOnce();
			assert.match(frameText(setup), /↗ Open full resolution/);
		} finally {
			write.mockRestore();
		}
	});

	test("renderMarkdown hooks closed mermaid fences (including lists/quotes) and falls back for incomplete streaming", async () => {
		const setup = await makeRenderer(80, 40, { width: 800, height: 800 });
		const cache = makeCache();

		const [text, setText] = createSignal("Before\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nAfter");
		let markdown!: RenderedMarkdown;
		await render(
			() => (
				<Markdown
					text={text()}
					width={60}
					mermaid={cache}
					ref={value => {
						markdown = value;
					}}
				/>
			),
			setup.renderer,
		);

		// Closed fenced Mermaid block exposes the diagram and its plain text.
		assert.equal(markdown.mermaid.length, 1);
		assert.ok(markdown.items.some(item => item.kind === "mermaid"));
		assert.match(markdown.plainText, /flowchart LR/);
		assert.match(markdown.plainText, /A --> B/);

		// An incomplete streaming fence keeps the raw code block.
		setText("```mermaid\nflowchart LR\n  A --> B");
		assert.equal(markdown.mermaid.length, 0);
		assert.equal(markdown.codeBlocks.length, 1);
		assert.match(markdown.plainText, /A --> B/);

		setText(
			"- Item\n\n  ```Mermaid\n  flowchart LR\n    X --> Y\n  ```\n\n> ```mermaid\n> sequenceDiagram\n>   A->>B: hi\n> ```",
		);
		assert.equal(markdown.mermaid.length, 2);
		assert.ok(markdown.mermaid.every(ref => ref.indent > 0));
	});

	test("MarkdownMermaid ignores clicks on the graphic and retains explicit opening and folding", async () => {
		const setup = await makeRenderer(80, 40, { width: 640, height: 640 });
		const cache = makeCache(undefined, path.join(tmp, "opened"));
		const opened: string[] = [];
		const src = "flowchart LR\n  A[Start Process] --> B[Validate Input] --> C[Transform Data] --> D[Done]";
		const view = await mountMermaid(setup, {
			source: src,
			cache,
			width: 50,
			openLink: href => {
				opened.push(href);
			},
		});
		await setup.renderOnce();
		await setup.renderOnce();
		assert.equal(view.foldable, true);
		assert.equal(view.folded, false);

		// Right-click and Ctrl-click do not open or fold.
		await setup.mockMouse.click(view.node.x + 1, view.node.y + 1, 2);
		await setup.mockMouse.click(view.node.x + 1, view.node.y + 1, 0, { modifiers: { ctrl: true } });
		assert.equal(opened.length, 0);
		assert.equal(view.folded, false);

		// Only explicit activation opens the full-size SVG.
		await setup.mockMouse.click(view.node.x + 1, view.node.y + 1);
		assert.equal(opened.length, 0);
		assert.equal(view.folded, false);
		view.openImage?.();
		assert.equal(opened.length, 1);
		assert.equal(view.folded, false);
		assert.match(opened[0]!, /^file:\/\/\/.*\.svg$/);
		assert.match(fs.readFileSync(Bun.fileURLToPath(opened[0]!), "utf8"), /^<svg .*Validate Input/s);

		// Folding via toggle() and unfolding by clicking the folded chip still work.
		view.toggle();
		await setup.renderOnce();
		assert.equal(view.folded, true);
		assert.match(frameText(setup), /\[◇ flowchart/);
		await setup.mockMouse.click(view.node.x + 1, view.node.y);
		await setup.renderOnce();
		assert.equal(view.folded, false);
	});
});
