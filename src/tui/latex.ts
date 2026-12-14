// LaTeX fragment rendering engine and bounded LRU cache:
// `@mathlabs/mathra` (LaTeX → SVG) + `@resvg/resvg-wasm` (SVG → RGBA pixels) → OpenTUI `NativeImage`.
//
// Both `.wasm` binaries are imported with `{ type: "file" }` so Bun serves them from disk in development/tests and
// embeds them into the compiled single-file `pirex` binary. Initialization is lazy and asynchronous so startup stays
// fast when a session has no math; callers receive `{ status: "pending" }` until WASM is ready and can subscribe via
// `onMathEngineReady` / `MathCache.onReady` to upgrade from styled raw fallback to inline graphics.
import mathraWasmPath from "@mathlabs/mathra/mathra.wasm" with { type: "file" };
import resvgWasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import { NativeImage, RGBA } from "@opentui/core";
import { errorMessage } from "../fsutil.js";
import { cellPixels, type TerminalGeometry } from "../images.js";
import { COLORS } from "./style.js";

/** Rendering mode for a LaTeX fragment. */
export type MathMode = "inline" | "display";

/** Terminal cell dimensions in pixels (same shape as `cellPixels(ctx)`). */
export type CellPixels = { readonly width: number; readonly height: number };

/** Options for rasterizing a LaTeX fragment to an RGBA bitmap. */
export type MathRenderOptions = {
	/** Display (`$$...$$`) or inline (`$...$`). */
	readonly mode: MathMode;
	/** Foreground color as a CSS color string (e.g. `"#c0caf5"`) or OpenTUI `RGBA`. Defaults to `COLORS.text`. */
	readonly color?: string | RGBA;
	/** Terminal cell size in pixels (typically from `mathCellPixels(ctx)` / `cellPixels(ctx)`). */
	readonly cell?: CellPixels;
	/** Explicit `1em` size in pixels. Overrides the default derived from `cell.height`. */
	readonly emPx?: number;
	/** Maximum rendered width in pixels (e.g. `Math.floor(maxCols * cell.width)`). */
	readonly maxWidthPx?: number;
	/** Maximum rendered height in pixels (e.g. `Math.round(cell.height)` for single-line inline math). */
	readonly maxHeightPx?: number;
	/** Maximum columns; when `cell` is provided and `maxWidthPx` is omitted, caps width to `Math.floor(maxCols * cell.width)`. */
	readonly maxCols?: number;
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
const MAX_MATH_WIDTH_PX = 4096;
const MAX_MATH_HEIGHT_PX = 2048;
const MAX_MATH_PIXELS = 4_000_000;

type MathraModule = typeof import("@mathlabs/mathra");
type ResvgModule = typeof import("@resvg/resvg-wasm");

type MathEngine = {
	readonly mathra: MathraModule;
	readonly Resvg: ResvgModule["Resvg"];
};

let engine: MathEngine | undefined;
let initPromise: Promise<void> | undefined;
let initFailure: Error | undefined;
const readyListeners = new Set<() => void>();

/** Whether both `@mathlabs/mathra` and `@resvg/resvg-wasm` WASM modules are initialized and ready. */
export function isMathEngineReady(): boolean {
	return engine !== undefined;
}

/**
 * Subscribe to a notification fired once the WASM math engine finishes initializing.
 * Returns an unsubscribe function. Does not trigger initialization on its own.
 */
export function onMathEngineReady(listener: () => void): () => void {
	if (engine) return () => {};
	readyListeners.add(listener);
	return () => {
		readyListeners.delete(listener);
	};
}

/**
 * Lazily and idempotently initialize the mathra and resvg WebAssembly modules.
 * Safe to call concurrently; every caller awaits the same promise.
 */
export function initMathEngine(): Promise<void> {
	if (engine) return Promise.resolve();
	if (initPromise) return initPromise;
	initPromise = (async () => {
		try {
			const [mathra, resvg, mathraBytes, resvgBytes] = await Promise.all([
				import("@mathlabs/mathra"),
				import("@resvg/resvg-wasm"),
				Bun.file(mathraWasmPath).bytes(),
				Bun.file(resvgWasmPath).bytes(),
			]);
			await Promise.all([mathra.init(mathraBytes), resvg.initWasm(resvgBytes)]);
			engine = { mathra, Resvg: resvg.Resvg };
			initFailure = undefined;
			const listeners = [...readyListeners];
			readyListeners.clear();
			for (const listener of listeners) {
				try {
					listener();
				} catch {
					// Listener failures must not break engine initialization or other subscribers.
				}
			}
		} catch (error) {
			initFailure = error instanceof Error ? error : new Error(errorMessage(error));
			readyListeners.clear();
			throw initFailure;
		}
	})();
	return initPromise;
}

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
 * Convert premultiplied RGBA pixels (as returned by `@resvg/resvg-wasm`) to straight-alpha RGBA in place,
 * as required by OpenTUI's `NativeImage.fromRgba`.
 */
export function unpremultiplyRgbaInPlace(pixels: Uint8Array): void {
	const len = pixels.length;
	for (let i = 0; i + 3 < len; i += 4) {
		const a = pixels[i + 3]!;
		if (a === 0) {
			pixels[i] = 0;
			pixels[i + 1] = 0;
			pixels[i + 2] = 0;
		} else if (a < 255) {
			const half = a >> 1;
			const r = Math.trunc((pixels[i]! * 255 + half) / a);
			const g = Math.trunc((pixels[i + 1]! * 255 + half) / a);
			const b = Math.trunc((pixels[i + 2]! * 255 + half) / a);
			pixels[i] = r > 255 ? 255 : r;
			pixels[i + 1] = g > 255 ? 255 : g;
			pixels[i + 2] = b > 255 ? 255 : b;
		}
	}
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
	let emPx: number;
	if (options.emPx !== undefined) {
		if (!Number.isFinite(options.emPx) || options.emPx <= 0) return new Error("invalid math emPx");
		emPx = options.emPx;
	} else if (options.cell) {
		if (
			!Number.isFinite(options.cell.width) ||
			!Number.isFinite(options.cell.height) ||
			options.cell.width <= 0 ||
			options.cell.height <= 0
		) {
			return new Error("invalid terminal cell dimensions");
		}
		emPx = defaultMathEmPx(options.cell, options.mode);
	} else {
		emPx = options.mode === "inline" ? 16 : 20;
	}

	let capWidth = MAX_MATH_WIDTH_PX;
	if (options.maxWidthPx !== undefined) {
		if (!Number.isFinite(options.maxWidthPx) || options.maxWidthPx < 1) return new Error("invalid maxWidthPx");
		capWidth = Math.min(capWidth, Math.floor(options.maxWidthPx));
	} else if (options.maxCols !== undefined && options.cell) {
		if (!Number.isFinite(options.maxCols) || options.maxCols <= 0) return new Error("invalid maxCols");
		capWidth = Math.min(capWidth, Math.max(1, Math.floor(options.maxCols * options.cell.width)));
	}

	let capHeight = MAX_MATH_HEIGHT_PX;
	if (options.maxHeightPx !== undefined) {
		if (!Number.isFinite(options.maxHeightPx) || options.maxHeightPx < 1) return new Error("invalid maxHeightPx");
		capHeight = Math.min(capHeight, Math.floor(options.maxHeightPx));
	}

	if (capWidth < 1 || capHeight < 1) return new Error("invalid math bounds");
	return { colorHex, emPx, capWidth, capHeight };
}

function rasterizeWithSizing(tex: string, mode: MathMode, sizing: ResolvedSizing): MathRenderResult {
	if (!engine) {
		if (initFailure) return { status: "error", error: initFailure };
		void initMathEngine().catch(() => {});
		return { status: "pending" };
	}

	const trimmed = tex.trim();
	if (!trimmed) return { status: "error", error: new Error("empty LaTeX expression") };
	if (trimmed.length > MAX_MATH_TEX_LENGTH) {
		return { status: "error", error: new Error("LaTeX expression exceeds length limit") };
	}

	let svg: string;
	try {
		svg = recolorMathSvg(
			engine.mathra.texToSvg(trimmed, { display: mode === "display", strict: true }),
			sizing.colorHex,
		);
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	}

	const metrics = parseSvgMetrics(svg);
	if (!metrics) return { status: "error", error: new Error("LaTeX rendered an empty SVG") };

	const naturalWidth = metrics.widthEm * sizing.emPx;
	const naturalHeight = metrics.heightEm * sizing.emPx;
	if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth <= 0 || naturalHeight <= 0) {
		return { status: "error", error: new Error("LaTeX produced invalid SVG dimensions") };
	}

	let scale = 1;
	let fitMode: "width" | "height" = "width";
	if (naturalWidth > sizing.capWidth) {
		const s = sizing.capWidth / naturalWidth;
		if (s < scale) {
			scale = s;
			fitMode = "width";
		}
	}
	if (naturalHeight * scale > sizing.capHeight) {
		scale = sizing.capHeight / naturalHeight;
		fitMode = "height";
	}
	const scaledArea = naturalWidth * scale * (naturalHeight * scale);
	if (scaledArea > MAX_MATH_PIXELS) {
		scale *= Math.sqrt(MAX_MATH_PIXELS / scaledArea);
	}

	const scaledWidth = naturalWidth * scale;
	const scaledHeight = naturalHeight * scale;
	let fitValue: number;
	if (fitMode === "height") {
		fitValue = Math.max(1, Math.min(sizing.capHeight, Math.floor(scaledHeight)));
		// Guard against rounding pushing width past capWidth.
		if (Math.ceil((fitValue * metrics.widthEm) / metrics.heightEm) > sizing.capWidth) {
			fitMode = "width";
			fitValue = Math.max(1, Math.min(sizing.capWidth, Math.floor(scaledWidth)));
		}
	} else {
		const rounded = scale < 1 ? Math.floor(scaledWidth) : Math.round(scaledWidth);
		fitValue = Math.max(1, Math.min(sizing.capWidth, rounded));
		// Guard against rounding pushing height past capHeight.
		if (Math.ceil((fitValue * metrics.heightEm) / metrics.widthEm) > sizing.capHeight) {
			fitMode = "height";
			fitValue = Math.max(1, Math.min(sizing.capHeight, Math.floor(scaledHeight)));
		}
	}

	let resvg: InstanceType<ResvgModule["Resvg"]> | undefined;
	let rendered: ReturnType<InstanceType<ResvgModule["Resvg"]>["render"]> | undefined;
	try {
		resvg = new engine.Resvg(svg, {
			fitTo: { mode: fitMode, value: fitValue },
			font: { loadSystemFonts: false },
		});
		rendered = resvg.render();
		const width = rendered.width;
		const height = rendered.height;
		if (width <= 0 || height <= 0 || width * height > MAX_MATH_PIXELS) {
			return { status: "error", error: new Error(`rasterized math ${width}×${height} exceeds safe pixel limits`) };
		}
		const pixels = rendered.pixels;
		unpremultiplyRgbaInPlace(pixels);
		let image = NativeImage.fromRgba(pixels, width, height);
		// Final defensive clamp if SVG stroke/rounding still exceeded capWidth or capHeight by a pixel.
		if (width > sizing.capWidth || height > sizing.capHeight) {
			const clampScale = Math.min(sizing.capWidth / width, sizing.capHeight / height);
			const nextWidth = Math.max(1, Math.min(sizing.capWidth, Math.floor(width * clampScale)));
			const nextHeight = Math.max(1, Math.min(sizing.capHeight, Math.floor(height * clampScale)));
			const resized = image.resize({ width: nextWidth, height: nextHeight, kernel: "area" });
			image.dispose();
			image = resized;
		}
		const baselinePx = Math.max(0, Math.min(image.height, Math.round(image.height * metrics.baselineRatio)));
		return {
			status: "ok",
			math: {
				image,
				width: image.width,
				height: image.height,
				baselinePx,
				widthEm: metrics.widthEm,
				heightEm: metrics.heightEm,
				depthEm: metrics.depthEm,
			},
		};
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	} finally {
		rendered?.free();
		resvg?.free();
	}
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

type CacheEntry =
	| { readonly status: "ok"; readonly math: RenderedMath }
	| { readonly status: "error"; readonly error: Error };

/**
 * Bounded LRU cache of rasterized LaTeX bitmaps keyed by content, mode, foreground color, scale, and pixel bounds.
 * Least recently used entries have their `NativeImage` disposed on eviction; `dispose()` releases every entry.
 */
export class MathCache {
	#cache = new Map<string, CacheEntry>();
	#max: number;
	#color: string;
	#unsubs = new Set<() => void>();

	constructor(max = MATH_CACHE_MAX, color: string | RGBA = COLORS.text) {
		this.#max = Math.max(1, Math.floor(max));
		this.#color = mathColorHex(color);
	}

	/** Default foreground color used by `get()` when `options.color` is omitted (tracks live terminal theme). */
	get color(): string {
		return this.#color;
	}

	set color(value: string | RGBA) {
		this.#color = mathColorHex(value);
	}

	/** Whether the WASM engine is ready for synchronous rendering. */
	get ready(): boolean {
		return isMathEngineReady();
	}

	/** Number of entries currently stored in this cache. */
	get size(): number {
		return this.#cache.size;
	}

	/** Start or await lazy WASM initialization. Resolves to `true` when ready, `false` on failure. */
	async ensureReady(): Promise<boolean> {
		try {
			await initMathEngine();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Register a listener called once the WASM math engine finishes initializing.
	 * Automatically unsubscribed when `dispose()` is called on this cache.
	 */
	onReady(listener: () => void): () => void {
		if (isMathEngineReady()) return () => {};
		let unsub: (() => void) | undefined;
		const wrapped = (): void => {
			if (unsub) this.#unsubs.delete(unsub);
			listener();
		};
		unsub = onMathEngineReady(wrapped);
		this.#unsubs.add(unsub);
		return () => {
			if (unsub) {
				this.#unsubs.delete(unsub);
				unsub();
			}
		};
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
		if (!engine) {
			if (initFailure) return { status: "error", error: initFailure };
			void initMathEngine().catch(() => {});
			return { status: "pending" };
		}

		const key = `${effectiveOptions.mode}\0${sizing.colorHex}\0${Math.round(sizing.emPx * 100)}\0${sizing.capWidth}\0${sizing.capHeight}\0${tex.trim()}`;
		const cached = this.#cache.get(key);
		if (cached) {
			this.#cache.delete(key);
			this.#cache.set(key, cached);
			return cached;
		}

		const result = rasterizeWithSizing(tex, effectiveOptions.mode, sizing);
		if (result.status === "pending") return result;

		this.#cache.set(key, result);
		while (this.#cache.size > this.#max) {
			const [oldestKey, oldest] = this.#cache.entries().next().value ?? [];
			if (oldestKey === undefined) break;
			this.#cache.delete(oldestKey);
			if (oldest?.status === "ok") oldest.math.image.dispose();
		}
		return result;
	}

	/** Dispose all cached `NativeImage` instances, clear entries, and unsubscribe ready listeners. */
	dispose(): void {
		for (const unsub of this.#unsubs) unsub();
		this.#unsubs.clear();
		for (const entry of this.#cache.values()) {
			if (entry.status === "ok") entry.math.image.dispose();
		}
		this.#cache.clear();
	}
}
