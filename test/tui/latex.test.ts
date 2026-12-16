import { Effect } from "../../src/effect.ts";
import { describe, expect, test } from "bun:test";
import { NativeImage, RGBA } from "@opentui/core";
import {
	initMathEngine,
	isMathEngineReady,
	MATH_CACHE_MAX,
	MathCache,
	mathCellPixels,
	onMathEngineReady,
	recolorMathSvg,
	renderLatex,
	unpremultiplyRgbaInPlace,
} from "../../src/tui/latex.ts";
import { COLORS } from "../../src/tui/style.ts";

describe("tui/latex", () => {
	test("initializes WASM lazily and notifies ready subscribers once loaded", async () => {
		// Other TUI tests may have already warmed the shared engine.
		const warm = isMathEngineReady();

		const cache = new MathCache();
		expect(cache.ready).toBe(warm);
		expect(cache.color).toBe("#c0caf5");

		let engineReadyFired = 0;
		let cacheReadyFired = 0;
		const unsubEngine = onMathEngineReady(() => {
			engineReadyFired++;
		});
		const unsubCache = cache.onReady(() => {
			cacheReadyFired++;
		});

		const pending = cache.get("x^2 + 1", { mode: "inline", cell: { width: 10, height: 20 } });
		expect(pending.status).toBe(warm ? "ok" : "pending");
		expect(cache.size).toBe(warm ? 1 : 0);

		// Concurrent init calls share one promise and settle cleanly.
		await Effect.runPromise(
			Effect.all([initMathEngine(), initMathEngine(), cache.ensureReady()], { concurrency: "unbounded" }),
		);

		expect(isMathEngineReady()).toBe(true);
		expect(cache.ready).toBe(true);
		expect(engineReadyFired).toBe(warm ? 0 : 1);
		expect(cacheReadyFired).toBe(warm ? 0 : 1);

		unsubEngine();
		unsubCache();
		cache.dispose();
	});

	test("replaces currentColor and default black while preserving explicit colors and stripping hidden text", () => {
		const synthetic =
			'<svg><style>svg:root{color:#111}</style><g fill="currentColor" stroke="currentColor"><path fill="#000" stroke="black"/><path fill="red"/></g><text fill="transparent">x</text></svg>';
		const recolored = recolorMathSvg(synthetic, "#c0caf5");
		expect(recolored).not.toContain("currentColor");
		expect(recolored).not.toContain("svg:root{color:#111}");
		expect(recolored).not.toContain('fill="transparent"');
		expect(recolored).toContain('fill="#c0caf5"');
		expect(recolored).toContain('stroke="#c0caf5"');
		expect(recolored).toContain('fill="red"');
	});

	test("unpremultiplies RGBA pixels in place accurately", () => {
		// Pixel 0: transparent with garbage RGB -> zeroed
		// Pixel 1: opaque -> unchanged
		// Pixel 2: premultiplied #c0caf5 (192,202,245) at alpha=32 -> [24, 26, 31, 32]
		// Pixel 3: channel > alpha (defensive clamp to 255)
		const pixels = new Uint8Array([99, 88, 77, 0, 192, 202, 245, 255, 24, 26, 31, 32, 200, 50, 25, 100]);
		unpremultiplyRgbaInPlace(pixels);

		expect(Array.from(pixels.slice(0, 4))).toEqual([0, 0, 0, 0]);
		expect(Array.from(pixels.slice(4, 8))).toEqual([192, 202, 245, 255]);
		expect(pixels[8]).toBeGreaterThanOrEqual(190);
		expect(pixels[8]).toBeLessThanOrEqual(193);
		expect(pixels[9]).toBeGreaterThanOrEqual(205);
		expect(pixels[9]).toBeLessThanOrEqual(209);
		expect(pixels[10]).toBeGreaterThanOrEqual(245);
		expect(pixels[10]).toBeLessThanOrEqual(249);
		expect(pixels[11]).toBe(32);
		expect(pixels[12]).toBe(255);
		expect(pixels[15]).toBe(100);
	});

	test("rasterizes inline and display LaTeX with cellPixels scaling, baseline metrics, and caps", async () => {
		await Effect.runPromise(initMathEngine());

		const cell1x = { width: 10, height: 20 };
		const cell2x = { width: 20, height: 40 };

		const display1x = renderLatex("\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", {
			mode: "display",
			color: COLORS.text,
			cell: cell1x,
			maxCols: 60,
		});
		expect(display1x.status).toBe("ok");
		if (display1x.status !== "ok") return;

		expect(display1x.math.image).toBeInstanceOf(NativeImage);
		expect(display1x.math.width).toBeGreaterThan(40);
		expect(display1x.math.height).toBeGreaterThan(20);
		expect(display1x.math.width).toBeLessThanOrEqual(60 * cell1x.width);
		expect(display1x.math.baselinePx).toBeGreaterThan(0);
		expect(display1x.math.baselinePx).toBeLessThanOrEqual(display1x.math.height);
		expect(display1x.math.widthEm).toBeGreaterThan(5);
		expect(display1x.math.heightEm).toBeGreaterThan(1.5);
		expect(display1x.math.depthEm).toBeGreaterThan(0.3);

		// HiDPI cell geometry scales output roughly 2x when uncapped.
		const display2x = renderLatex("\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", {
			mode: "display",
			color: RGBA.fromInts(192, 202, 245, 255),
			cell: cell2x,
			maxCols: 60,
		});
		expect(display2x.status).toBe("ok");
		if (display2x.status === "ok") {
			expect(display2x.math.width).toBeGreaterThan(display1x.math.width * 1.7);
			expect(display2x.math.height).toBeGreaterThan(display1x.math.height * 1.7);
			display2x.math.image.dispose();
		}
		display1x.math.image.dispose();

		// Tight width & height caps (e.g. single-row inline fraction) are strictly enforced.
		const inlineCapped = renderLatex("\\frac{1}{2} + \\frac{3}{4}", {
			mode: "inline",
			cell: cell1x,
			maxWidthPx: 60,
			maxHeightPx: cell1x.height,
		});
		expect(inlineCapped.status).toBe("ok");
		if (inlineCapped.status === "ok") {
			expect(inlineCapped.math.width).toBeLessThanOrEqual(60);
			expect(inlineCapped.math.height).toBeLessThanOrEqual(cell1x.height);
			expect(inlineCapped.math.baselinePx).toBeGreaterThan(0);
			expect(inlineCapped.math.baselinePx).toBeLessThanOrEqual(inlineCapped.math.height);
			inlineCapped.math.image.dispose();
		}

		// Very wide expression is capped to maxCols * cell.width without overflowing.
		const wide = renderLatex("x + ".repeat(80) + "x", {
			mode: "display",
			cell: cell1x,
			maxCols: 40,
		});
		expect(wide.status).toBe("ok");
		if (wide.status === "ok") {
			expect(wide.math.width).toBeLessThanOrEqual(40 * cell1x.width);
			expect(wide.math.height).toBeGreaterThanOrEqual(1);
			wide.math.image.dispose();
		}
	});

	test("returns errors cleanly on empty, invalid, or oversized LaTeX and invalid sizing", async () => {
		await Effect.runPromise(initMathEngine());

		for (const badTex of ["", "   ", "\\nonexistentcommand{1}", "\\frac{1}{", "x".repeat(9000)]) {
			const res = renderLatex(badTex, { mode: "inline", cell: { width: 10, height: 20 } });
			expect(res.status).toBe("error");
		}

		expect(renderLatex("x", { mode: "inline", emPx: 0 }).status).toBe("error");
		expect(renderLatex("x", { mode: "inline", maxWidthPx: 0 }).status).toBe("error");
		expect(renderLatex("x", { mode: "inline", maxHeightPx: -5 }).status).toBe("error");
		expect(renderLatex("x", { mode: "inline", cell: { width: 0, height: 20 } }).status).toBe("error");
	});

	test("mathCellPixels uses any known resolution and ignores PIREX_IMAGE_PROTOCOL", () => {
		expect(mathCellPixels({ resolution: null, terminalWidth: 80, terminalHeight: 24 })).toBeUndefined();
		expect(
			mathCellPixels({ resolution: { width: 0, height: 0 }, terminalWidth: 80, terminalHeight: 24 }),
		).toBeUndefined();

		const prev = process.env["PIREX_IMAGE_PROTOCOL"];
		try {
			process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
			expect(
				mathCellPixels({ resolution: { width: 800, height: 480 }, terminalWidth: 80, terminalHeight: 24 }),
			).toEqual({
				width: 10,
				height: 20,
			});
		} finally {
			if (prev === undefined) delete process.env["PIREX_IMAGE_PROTOCOL"];
			else process.env["PIREX_IMAGE_PROTOCOL"] = prev;
		}
	});

	test("MathCache caches by content/mode/color/scale, evicts LRU with disposal, and tracks cache.color", async () => {
		await Effect.runPromise(initMathEngine());

		expect(MATH_CACHE_MAX).toBeGreaterThan(0);
		const cache = new MathCache(2);
		const cell = { width: 10, height: 20 };

		// Unsafe color assignment falls back safely to default text color.
		cache.color = 'red" onload="alert(1)';
		expect(cache.color).toBe("#c0caf5");

		// Hit returns identical object and NativeImage.
		const a1 = cache.get("a + b", { mode: "inline", cell });
		const a2 = cache.get("a + b", { mode: "inline", cell });
		expect(a1.status).toBe("ok");
		expect(a2.status).toBe("ok");
		if (a1.status === "ok" && a2.status === "ok") {
			expect(a2.math).toBe(a1.math);
			expect(a2.math.image).toBe(a1.math.image);
		}
		expect(cache.size).toBe(1);

		// Different mode creates distinct entry.
		const b1 = cache.get("a + b", { mode: "display", cell });
		expect(b1.status).toBe("ok");
		if (a1.status === "ok" && b1.status === "ok") {
			expect(b1.math).not.toBe(a1.math);
		}
		expect(cache.size).toBe(2);

		// Retain B so we can verify LRU eviction keeps A (after touching A) and evicts B.
		const retainedB = b1.status === "ok" ? b1.math.image.retain() : undefined;

		// Touch A to make it MRU, then insert C (via theme color change on cache.color).
		const aTouch = cache.get("a + b", { mode: "inline", cell });
		expect(aTouch.status).toBe("ok");

		cache.color = "#1a1b26";
		expect(cache.color).toBe("#1a1b26");
		const c1 = cache.get("a + b", { mode: "inline", cell });
		expect(c1.status).toBe("ok");
		expect(cache.size).toBe(2);
		if (a1.status === "ok" && c1.status === "ok") {
			expect(c1.math).not.toBe(a1.math);
		}

		// A is still cached under the original color; B was evicted.
		const aStillCached = cache.get("a + b", { mode: "inline", color: "#c0caf5", cell });
		expect(aStillCached.status).toBe("ok");
		if (a1.status === "ok" && aStillCached.status === "ok") {
			expect(aStillCached.math).toBe(a1.math);
		}

		// Retained clone of evicted B remains valid until caller disposes it.
		if (retainedB) {
			expect(retainedB.width).toBeGreaterThan(0);
			retainedB.dispose();
		}

		// Errors are cached too without crashing dispose().
		const err1 = cache.get("\\boguscmd{1}", { mode: "inline", cell });
		const err2 = cache.get("\\boguscmd{1}", { mode: "inline", cell });
		expect(err1.status).toBe("error");
		expect(err2.status).toBe("error");
		if (err1.status === "error" && err2.status === "error") {
			expect(err2.error).toBe(err1.error);
		}

		cache.dispose();
		expect(cache.size).toBe(0);
	});
});
