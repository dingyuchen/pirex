import assert from "node:assert/strict";
import { afterEach, beforeAll, spyOn, test } from "bun:test";
import { OptimizedBuffer } from "@opentui/core";
import { render } from "@opentui/solid";
import { createSignal, Show } from "solid-js";
import { createTestRenderer } from "@opentui/core/testing";
import { initMathEngine, MathCache } from "../../src/tui/latex.js";
import { linksInChunks } from "../../src/tui/links.js";
import {
	MarkdownMath,
	type MarkdownMathOptions,
	type MarkdownMathView,
	MATH_PLACEHOLDER,
	MathText,
	type MathTextChunk,
	type MathTextRenderable,
	type MathTextRenderableOptions,
} from "../../src/tui/math.js";
import { COLORS } from "../../src/tui/style.js";

type TestSetup = Awaited<ReturnType<typeof createTestRenderer>>;

const setups: TestSetup[] = [];
const caches: MathCache[] = [];

beforeAll(async () => {
	await initMathEngine();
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

function makeCache(max?: number): MathCache {
	const cache = new MathCache(max);
	caches.push(cache);
	return cache;
}

function frameText(setup: TestSetup): string {
	return setup
		.captureCharFrame()
		.split("\n")
		.map(line => line.trimEnd())
		.join("\n")
		.replace(/\n+$/, "");
}

function setResolution(setup: TestSetup, width: number, height: number): void {
	Object.defineProperty(setup.renderer, "resolution", { configurable: true, value: { width, height } });
}

function chunk(text: string, extra: Partial<MathTextChunk> = {}): MathTextChunk {
	return { __isChunk: true, text, ...extra } as MathTextChunk;
}

async function mountMath(setup: TestSetup, options: MarkdownMathOptions): Promise<MarkdownMathView> {
	let view!: MarkdownMathView;
	await render(
		() => (
			<MarkdownMath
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

async function mountInlineMath(setup: TestSetup, options: MathTextRenderableOptions): Promise<MathTextRenderable> {
	let view!: MathTextRenderable;
	await render(
		() => (
			<MathText
				{...options}
				ref={item => {
					view = item;
				}}
			/>
		),
		setup.renderer,
	);
	return view;
}

test("MarkdownMath falls back to styled raw LaTeX without resolution, cache, or on invalid LaTeX", async () => {
	const setup = await makeRenderer(80, 20);
	const cache = makeCache();

	// Headless without terminal pixel resolution -> raw fallback, not foldable/selectable.
	const noRes = await mountMath(setup, {
		latex: "\\frac{1}{2}",
		cache,
		width: 60,
	});
	await setup.renderOnce();
	assert.equal(noRes.foldable, false);
	assert.equal(noRes.canSelect(), false);
	assert.match(frameText(setup), /\\frac\{1\}\{2\}/);

	// Even with resolution, invalid LaTeX falls back cleanly to raw text.
	const invalid = await makeRenderer(80, 20, { width: 800, height: 400 });
	const broken = await mountMath(invalid, {
		latex: "\\definitelyNotARealMacro{1}",
		cache,
		width: 60,
	});
	await invalid.renderOnce();
	assert.equal(broken.foldable, false);
	assert.equal(broken.canSelect(), false);
	assert.match(frameText(invalid), /\\definitelyNotARealMacro\{1\}/);
});

test("MarkdownMath upgrades on refit/resolution, draws Kitty graphics, folds/unfolds, and highlights when selected", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const setup = await makeRenderer(80, 40);
		const cache = makeCache();
		let changes = 0;
		const view = await mountMath(setup, {
			latex: "\\frac{1}{2}",
			cache,
			width: 60,
			onChange: () => {
				changes++;
			},
		});
		await setup.renderOnce();
		assert.match(frameText(setup), /\\frac\{1\}\{2\}/);
		assert.equal(view.foldable, false);

		// Terminal pixel resolution arrives (cell = 10x20 px) -> refit upgrades to Kitty graphic.
		setResolution(setup, 800, 800);
		view.refit(60);
		await Promise.resolve();
		await setup.renderOnce();
		await setup.renderOnce();

		assert.equal(view.foldable, true);
		assert.equal(view.canSelect(), true);
		assert.ok(changes >= 1, "onChange fired when upgrading to graphic");
		assert.doesNotMatch(frameText(setup), /frac/);
		const kittyCalls = () => draw.mock.calls.filter(call => call[11] === "kitty");
		assert.ok(
			kittyCalls().some(call => call[4] > 1),
			"display fraction renders taller than 1 terminal row via Kitty protocol",
		);

		// Fold via toggle() -> shows one-line raw chip and stops painting graphic.
		view.toggle();
		await setup.renderOnce();
		assert.equal(view.folded, true);
		assert.match(frameText(setup), /\[∑ \\frac\{1\}\{2\} ▸\]/);

		// Selecting while folded highlights the chip.
		view.setSelected(true);
		await setup.renderOnce();
		const chipSpan = setup
			.captureSpans()
			.lines.flatMap(l => l.spans)
			.find(s => s.text.includes("\\frac{1}{2}"));
		assert.ok(chipSpan, "expected folded chip span");
		assert.deepEqual(chipSpan.bg.buffer, COLORS.blue.buffer);

		// Unfold via toggle() -> hides raw chip and paints Kitty graphic again.
		draw.mockClear();
		view.toggle();
		await setup.renderOnce();
		assert.equal(view.folded, false);
		assert.doesNotMatch(frameText(setup), /frac/);
		assert.ok(kittyCalls().some(call => call[4] > 1));

		// Theme color change + refit re-renders cleanly.
		draw.mockClear();
		cache.color = "#1a1b26";
		view.refit(40);
		await Promise.resolve();
		await setup.renderOnce();
		await setup.renderOnce();
		assert.ok(kittyCalls().length >= 1);
	} finally {
		draw.mockRestore();
	}
});

test("MathTextRenderable falls back without resolution, upgrades with baseline-aligned Kitty graphics, and refits cell height", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const setup = await makeRenderer(80, 40);
		const cache = makeCache();
		const chunks: MathTextChunk[] = [chunk("Before "), chunk("x^2", { math: "x^2", fg: COLORS.cyan }), chunk(" after")];
		const view = await mountInlineMath(setup, {
			chunks,
			cache,
			width: 60,
		});
		await setup.renderOnce();

		// Headless fallback shows raw LaTeX.
		assert.equal(view.graphicCount, 0);
		assert.equal(frameText(setup), "Before x^2 after");

		// Resolution arrives (10x20 cells): auto-upgrades on render/refit.
		setResolution(setup, 800, 800);
		view.refit(60);
		await setup.renderOnce();

		assert.equal(view.graphicCount, 1);
		assert.doesNotMatch(frameText(setup), /x\^2/);
		assert.ok(view.textNode.toChunks().some(part => part.text.startsWith(MATH_PLACEHOLDER)));

		const kitty = () => draw.mock.calls.filter(call => call[11] === "kitty");
		const first = kitty().at(-1);
		assert.ok(first, "expected Kitty drawImage call for inline math");
		const [img, x, y, cols, rows, pxW, pxH] = first;
		assert.equal(x, "Before ".length);
		assert.equal(y, 0);
		assert.equal(rows, 1);
		assert.equal(pxH, 20, "padded inline bitmap height matches 1 cell (20px)");
		assert.equal(pxW, Math.round(cols * 10), "padded inline bitmap width matches cols * cell.width");
		assert.equal(img.width, pxW);
		assert.equal(img.height, pxH);

		// Resize + updated cell pixel height (12x24 cells) refits bitmap height to 24px.
		draw.mockClear();
		setup.resize(60, 40);
		setResolution(setup, 720, 960);
		view.refit(50);
		await setup.renderOnce();

		const resized = kitty().at(-1);
		assert.ok(resized);
		assert.equal(resized[4], 1);
		assert.equal(resized[6], 24);
	} finally {
		draw.mockRestore();
	}
});

// Verifies atomic word wrapping via `MATH_PLACEHOLDER` (U+2800): OpenTUI's native Zig word wrapper treats U+00A0
// (NBSP) as breakable whitespace and strips it across wrap boundaries (`lineStartCols` skips the placeholder columns
// so the formula would stay clipped off the end of row 0 instead of wrapping cleanly to col 0 of row 1).
test("MathTextRenderable wraps inline formulas atomically across lines and mixes valid/invalid LaTeX", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const setup = await makeRenderer(40, 20, { width: 400, height: 400 }); // 10x20 cells
		const cache = makeCache();
		const chunks: MathTextChunk[] = [
			chunk("Alpha beta "),
			chunk("x^2 + y^2", { math: "x^2 + y^2", fg: COLORS.cyan }),
			chunk(" and "),
			chunk("\\badMacro", { math: "\\badMacro", fg: COLORS.cyan }),
			chunk(" end"),
		];
		const view = await mountInlineMath(setup, {
			chunks,
			cache,
			width: 15,
		});
		await setup.renderOnce();

		assert.equal(view.graphicCount, 1, "valid formula renders graphically while invalid one falls back");
		assert.match(frameText(setup).replace(/\n/g, ""), /\\badMacro/, "invalid formula remains visible as raw text");
		assert.doesNotMatch(frameText(setup), /x\^2/);

		const call = draw.mock.calls.find(c => c[11] === "kitty");
		assert.ok(call, "expected Kitty drawImage for wrapped formula");
		const [, x, y, cols, rows] = call;
		assert.equal(rows, 1);
		assert.ok(y >= 1, `expected formula to wrap cleanly onto row >= 1, got row=${y}`);
		assert.equal(x, 0, "wrapped atomic formula starts at column 0 of the wrapped line");
		assert.ok(x + cols <= 15, "wrapped formula fits within wrap width");
	} finally {
		draw.mockRestore();
	}
});

test("MathTextRenderable preserves math placeholders across linksInChunks selection and survives cache eviction", async () => {
	const draw = spyOn(OptimizedBuffer.prototype, "drawImage");
	try {
		const setup = await makeRenderer(80, 20, { width: 800, height: 400 }); // 10x20 cells
		const cache = makeCache(1); // tiny LRU capacity to force eviction
		const chunks: MathTextChunk[] = [
			chunk("See "),
			chunk("docs", { fg: COLORS.blue }),
			chunk(" where "),
			chunk("a+b", { math: "a+b", fg: COLORS.cyan }),
			chunk(" holds"),
		];
		const [focused, setFocused] = createSignal(false);
		let view!: MathTextRenderable;
		await render(
			() => (
				<MathText
					cache={cache}
					width={60}
					chunks={
						focused()
							? chunks.map((part, index) => (index === 1 ? { ...part, fg: COLORS.bg, bg: COLORS.blue } : part))
							: chunks
					}
					ref={item => {
						view = item;
					}}
				/>
			),
			setup.renderer,
		);
		const links = linksInChunks(
			view,
			[{ href: "https://example.org", raw: "[docs](https://example.org)", indices: [1] }],
			value => setFocused(!!value),
		);
		assert.equal(links.length, 1);

		await setup.renderOnce();
		assert.equal(view.graphicCount, 1);

		// Evict "a+b" from the 1-entry MathCache by rendering another expression.
		const evicted = cache.get("c+d", { mode: "inline", cell: { width: 10, height: 20 } });
		assert.equal(evicted.status, "ok");

		// Focus the link via linksInChunks -> highlights "docs" AND keeps math placeholder + retained image intact!
		draw.mockClear();
		links[0]!.setSelected(true);
		await setup.renderOnce();

		assert.doesNotMatch(frameText(setup), /a\+b/, "link selection must not overwrite math placeholder with raw LaTeX");
		const focusedDocs = setup
			.captureSpans()
			.lines.flatMap(l => l.spans)
			.find(s => s.text.includes("docs"));
		assert.ok(focusedDocs);
		assert.deepEqual(focusedDocs.bg.buffer, COLORS.blue.buffer);

		// Painting after LRU eviction still succeeds because MathTextRenderable retains/owns its slot bitmap.
		const kittyAfterEviction = draw.mock.calls.filter(c => c[11] === "kitty");
		assert.equal(kittyAfterEviction.length, 1);

		// Unfocus link -> restores normal styling while keeping math placeholder.
		links[0]!.setSelected(false);
		await setup.renderOnce();
		assert.doesNotMatch(frameText(setup), /a\+b/);
	} finally {
		draw.mockRestore();
	}
});

test("unmounting pending math releases the readiness subscriber before the engine completes", async () => {
	const setup = await makeRenderer(80, 20, { width: 800, height: 400 });
	const cache = makeCache();
	const listeners = new Set<() => void>();
	const get = spyOn(cache, "get").mockReturnValue({ status: "pending" });
	const listen = spyOn(cache, "onReady").mockImplementation(callback => {
		listeners.add(callback);
		return () => listeners.delete(callback);
	});
	const [visible, setVisible] = createSignal(true);
	await render(
		() => (
			<Show when={visible()}>
				<MarkdownMath latex="x^2" width={60} cache={cache} />
			</Show>
		),
		setup.renderer,
	);
	assert.equal(listeners.size, 1);
	setVisible(false);
	assert.equal(listeners.size, 0);

	get.mockClear();
	for (const callback of listeners) callback();
	await setup.renderOnce();
	assert.equal(get.mock.calls.length, 0);
	listen.mockRestore();
	get.mockRestore();
});
