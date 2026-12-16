// LaTeX fragment rendering engine and bounded LRU cache:
// `@mathlabs/mathra` (LaTeX → SVG) + `@resvg/resvg-wasm` (SVG → RGBA pixels) → OpenTUI `NativeImage`.
//
// Both `.wasm` binaries are imported with `{ type: "file" }` so Bun serves them from disk in development/tests and
// embeds them into the compiled single-file `pirex` binary. Initialization is lazy and asynchronous so startup stays
// fast when a session has no math; callers receive `{ status: "pending" }` until WASM is ready and can subscribe via
// `onMathEngineReady` / `MathCache.onReady` to upgrade from styled raw fallback to inline graphics.
import mathraWasmPath from "@mathlabs/mathra/mathra.wasm" with { type: "file" };
import { type NativeImage, RGBA } from "@opentui/core";
import { attempt, Effect, fromPromise, Result } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { cellPixels, type TerminalGeometry } from "../images.ts";
import {
	initResvg,
	unpremultiplyRgbaInPlace,
	lazyEngine,
	previewBounds,
	PreviewCache,
	type PreviewOptions,
	type CellPixels,
	rasterizeSvg,
} from "./resvg.ts";
import { COLORS } from "./style.ts";

export { unpremultiplyRgbaInPlace };

/** Rendering mode for a LaTeX fragment. */
export type MathMode = "inline" | "display";

export type { CellPixels } from "./resvg.ts";
/** Options for rasterizing a LaTeX fragment to an RGBA bitmap. */
export type MathRenderOptions = PreviewOptions & {
	/** Display (`$$...$$`) or inline (`$...$`). */
	readonly mode: MathMode;
	/** Foreground color as a CSS color string (e.g. `"#c0caf5"`) or OpenTUI `RGBA`. Defaults to `COLORS.text`. */
	readonly color?: string | RGBA;
	/** Explicit `1em` size in pixels. Overrides the default derived from `cell.height`. */
	readonly emPx?: number;
};

/** Successfully rasterized LaTeX bitmap and typographic metrics. */
export type RenderedMath = {
	/**
	 * Straight-alpha RGBA `NativeImage` on a transparent background.
	 * When obtained via `MathCache.get`, owned by the cache (LRU-disposed on eviction and on `MathCache.dispose`);
	 * callers holding a reference across renders should call `.retain()` and `.dispose()` on destroy.
	 */
	readonly image: NativeImage;
	/** Rendered pixel width. */
	readonly width: number;
	/** Rendered pixel height. */
	readonly height: number;
	/** Distance in pixels from the top edge of `image` to the typographic baseline (`0..height`). */
	readonly baselinePx: number;
	/** Natural SVG width in em (from mathra's viewBox / attributes). */
	readonly widthEm: number;
	/** Natural SVG height in em (from mathra's viewBox / attributes). */
	readonly heightEm: number;
	/** Natural depth below the typographic baseline in em (`>= 0` when glyphs descend below baseline). */
	readonly depthEm: number;
};

/** Result of a synchronous `renderLatex` / `MathCache.get` call. */
export type MathRenderResult =
	| { readonly status: "ok"; readonly math: RenderedMath }
	| { readonly status: "pending" }
	| { readonly status: "error"; readonly error: Error };

type SvgMetrics = {
	readonly widthEm: number;
	readonly heightEm: number;
	readonly depthEm: number;
	readonly baselineRatio: number;
};

/** Default bounded LRU capacity of `MathCache`. */
export const MATH_CACHE_MAX = 64;
const MAX_MATH_TEX_LENGTH = 8192;
const loader = lazyEngine(() =>
	Effect.gen(function* () {
		const [mathra, mathraBytes, Resvg] = yield* Effect.all(
			[fromPromise(() => import("@mathlabs/mathra")), fromPromise(() => Bun.file(mathraWasmPath).bytes()), initResvg()],
			{ concurrency: "unbounded" },
		);
		yield* fromPromise(() => mathra.init(mathraBytes));
		return { mathra, Resvg };
	}),
);
export const { ready: isMathEngineReady, onReady: onMathEngineReady, ensure: initMathEngine } = loader;

/**
 * Terminal cell dimensions in pixels when resolution is known, or `undefined` in headless / no-resolution
 * environments (signalling styled raw fallback). Math always renders with Kitty regardless of `PIREX_IMAGE_PROTOCOL`.
 */
export function mathCellPixels(ctx: TerminalGeometry): CellPixels | undefined {
	return cellPixels(ctx);
}

const SAFE_CSS_COLOR = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/+-]+\)|[a-zA-Z]{1,32})$/;

function mathColorHex(color?: string | RGBA): string {
	if (typeof color === "string") {
		const trimmed = color.trim();
		if (SAFE_CSS_COLOR.test(trimmed)) return trimmed;
	}
	const rgba = color instanceof RGBA ? color : COLORS.text;
	const [r, g, b] = rgba.toInts();
	return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function defaultMathEmPx(cell: CellPixels, mode: MathMode): number {
	const factor = mode === "inline" ? 0.78 : 0.95;
	const min = mode === "inline" ? 8 : 10;
	return Math.max(min, Math.round(cell.height * factor));
}

/**
 * Replace `currentColor` and default dark/black foregrounds in a mathra SVG with `color` while preserving explicit
 * colors (e.g. `\color{red}{...}`) and a transparent background, and strip the invisible copy-paste `<text>` overlay.
 */
export function recolorMathSvg(svg: string, color: string): string {
	return (
		svg
			// Replace mathra's root dark-ink stylesheet rule (`svg:root{color:#111}`) with the target foreground.
			.replace(/<style>[^<]*svg:root\s*\{\s*color\s*:\s*[^;}<]+;?\s*\}[^<]*<\/style>/gi, "")
			// Replace currentColor and default black fills/strokes with the target foreground color.
			.replace(/\bcurrentColor\b/g, color)
			.replace(/\b(fill|stroke)="(?:#111(?:111)?|#000(?:000)?|black)"/gi, `$1="${color}"`)
			// Strip the hidden copy-paste `<text ... fill="transparent">` overlay so resvg does not need system fonts.
			.replace(/<text\b[^>]*\bfill="transparent"[^>]*>[\s\S]*?<\/text>/gi, "")
	);
}

function parseSvgMetrics(svg: string): SvgMetrics | undefined {
	const openEnd = svg.indexOf(">");
	if (openEnd === -1) return undefined;
	const header = svg.slice(0, openEnd + 1);

	const vbMatch = /\bviewBox="([^"]+)"/.exec(header);
	let vbMinY: number | undefined;
	let vbWidth: number | undefined;
	let vbHeight: number | undefined;
	if (vbMatch) {
		const nums = vbMatch[1]!
			.trim()
			.split(/[\s,]+/)
			.map(Number);
		if (nums.length === 4 && nums.every(Number.isFinite)) {
			vbMinY = nums[1]!;
			vbWidth = nums[2]!;
			vbHeight = nums[3]!;
		}
	}

	const widthMatch = /\bwidth="([0-9.+-]+)em"/.exec(header);
	const heightMatch = /\bheight="([0-9.+-]+)em"/.exec(header);
	const widthAttr = widthMatch ? Number(widthMatch[1]) : undefined;
	const heightAttr = heightMatch ? Number(heightMatch[1]) : undefined;

	const widthEm =
		widthAttr !== undefined && Number.isFinite(widthAttr) && widthAttr > 0
			? widthAttr
			: vbWidth !== undefined && vbWidth > 0
				? vbWidth / 1000
				: undefined;
	const heightEm =
		heightAttr !== undefined && Number.isFinite(heightAttr) && heightAttr > 0
			? heightAttr
			: vbHeight !== undefined && vbHeight > 0
				? vbHeight / 1000
				: undefined;
	if (widthEm === undefined || heightEm === undefined || widthEm <= 0 || heightEm <= 0) return undefined;

	let depthEm: number;
	let baselineRatio: number;
	if (vbMinY !== undefined && vbHeight !== undefined && vbHeight > 0) {
		const unitsPerEm = vbHeight / heightEm;
		depthEm = unitsPerEm > 0 ? (vbMinY + vbHeight) / unitsPerEm : 0;
		baselineRatio = Math.max(0, Math.min(1, -vbMinY / vbHeight));
	} else {
		const vaMatch = /\bvertical-align:\s*([0-9.+-]+)em/.exec(header);
		const va = vaMatch ? Number(vaMatch[1]) : 0;
		depthEm = Number.isFinite(va) ? -va : 0;
		baselineRatio = Math.max(0, Math.min(1, (heightEm - depthEm) / heightEm));
	}

	return { widthEm, heightEm, depthEm, baselineRatio };
}

type ResolvedSizing = {
	readonly colorHex: string;
	readonly emPx: number;
	readonly capWidth: number;
	readonly capHeight: number;
};

function resolveSizing(options: MathRenderOptions): ResolvedSizing | Error {
	const colorHex = mathColorHex(options.color);
	if (options.emPx !== undefined && (!Number.isFinite(options.emPx) || options.emPx <= 0))
		return new Error("invalid math emPx");
	const bounds = previewBounds(options, options.emPx === undefined);
	if (bounds instanceof Error) return bounds;
	const emPx =
		options.emPx ?? (options.cell ? defaultMathEmPx(options.cell, options.mode) : options.mode === "inline" ? 16 : 20);
	return { colorHex, emPx, ...bounds };
}

function rasterizeWithSizing(tex: string, mode: MathMode, sizing: ResolvedSizing): MathRenderResult {
	const engine = loader.current();
	if (!engine) return loader.pending();

	const trimmed = tex.trim();
	if (!trimmed) return { status: "error", error: new Error("empty LaTeX expression") };
	if (trimmed.length > MAX_MATH_TEX_LENGTH) {
		return { status: "error", error: new Error("LaTeX expression exceeds length limit") };
	}

	const rendered = attempt(() => {
		const svg = recolorMathSvg(
			engine.mathra.texToSvg(trimmed, { display: mode === "display", strict: true }),
			sizing.colorHex,
		);
		const metrics = parseSvgMetrics(svg);
		if (!metrics) throw new Error("LaTeX rendered an empty SVG");
		const { baselineRatio, ...dimensions } = metrics;
		const bitmap = rasterizeSvg(engine.Resvg, svg, {
			name: "math",
			width: metrics.widthEm,
			height: metrics.heightEm,
			scale: sizing.emPx,
			...sizing,
			font: { loadSystemFonts: false },
		});
		const baselinePx = Math.max(0, Math.min(bitmap.height, Math.round(bitmap.height * baselineRatio)));
		return { status: "ok" as const, math: { ...bitmap, baselinePx, ...dimensions } };
	});
	return Result.getOrElse(rendered, error => ({
		status: "error" as const,
		error: error instanceof Error ? error : new Error(errorMessage(error)),
	}));
}

/**
 * Synchronously rasterize a LaTeX fragment without caching.
 * - Returns `{ status: "pending" }` and starts lazy async WASM init if the engine is not ready yet.
 * - On `{ status: "ok", math }`, the caller owns `math.image` and must call `math.image.dispose()`.
 */
export function renderLatex(tex: string, options: MathRenderOptions): MathRenderResult {
	const sizing = resolveSizing(options);
	if (sizing instanceof Error) return { status: "error", error: sizing };
	return rasterizeWithSizing(tex, options.mode, sizing);
}

/**
 * Bounded LRU cache of rasterized LaTeX bitmaps keyed by content, mode, foreground color, scale, and pixel bounds.
 * Least recently used entries have their `NativeImage` disposed on eviction; `dispose()` releases every entry.
 */
export class MathCache extends PreviewCache<MathRenderResult> {
	#color: string;

	constructor(max = MATH_CACHE_MAX, color: string | RGBA = COLORS.text) {
		super(max, loader, result => {
			if (result.status === "ok") result.math.image.dispose();
		});
		this.#color = mathColorHex(color);
	}

	/** Default foreground color used by `get()` when `options.color` is omitted (tracks live terminal theme). */
	get color(): string {
		return this.#color;
	}

	set color(value: string | RGBA) {
		this.#color = mathColorHex(value);
	}

	/**
	 * Look up or rasterize a LaTeX fragment.
	 * Returns `{ status: "pending" }` (and kicks off lazy WASM init) before the engine is ready.
	 */
	get(tex: string, options: MathRenderOptions): MathRenderResult {
		const effectiveOptions: MathRenderOptions =
			options.color === undefined ? { ...options, color: this.#color } : options;
		const sizing = resolveSizing(effectiveOptions);
		if (sizing instanceof Error) return { status: "error", error: sizing };
		if (!this.ready) return loader.pending();

		const key = `${effectiveOptions.mode}\0${sizing.colorHex}\0${Math.round(sizing.emPx * 100)}\0${sizing.capWidth}\0${sizing.capHeight}\0${tex.trim()}`;
		return this.lookup(key, () => rasterizeWithSizing(tex, effectiveOptions.mode, sizing));
	}
}
