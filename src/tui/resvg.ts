// Shared `@resvg/resvg-wasm` lazy initializer, RGBA unpremultiplication, and system font loader
// used by both LaTeX (`latex.ts`) and Mermaid (`mermaid.ts`) SVG rasterizers.
//
// `resvg.initWasm()` can only be called once per process, so both renderers share this singleton.
import fs from "node:fs";
import { NativeImage } from "@opentui/core";
import type { ResvgRenderOptions } from "@resvg/resvg-wasm";
import resvgWasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import { attempt, Effect, fromPromise } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { fitImage, ImageCache } from "../images.ts";

export type ResvgModule = typeof import("@resvg/resvg-wasm");
export type ResvgConstructor = ResvgModule["Resvg"];

export type LoadedFonts = {
	readonly buffers: readonly Uint8Array[];
	readonly sansSerifFamily: string | undefined;
	readonly monospaceFamily: string | undefined;
};

const SANS_CANDIDATES: readonly { readonly family: string; readonly files: readonly string[] }[] = [
	{
		family: "Arial",
		files: [
			"/System/Library/Fonts/Supplemental/Arial.ttf",
			"/System/Library/Fonts/Supplemental/Arial Bold.ttf",
			"/System/Library/Fonts/Supplemental/Arial Italic.ttf",
			"/System/Library/Fonts/Supplemental/Arial Bold Italic.ttf",
		],
	},
	{
		family: "Helvetica",
		files: ["/System/Library/Fonts/Helvetica.ttc"],
	},
	{
		family: "DejaVu Sans",
		files: [
			"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
			"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
			"/usr/share/fonts/TTF/DejaVuSans.ttf",
			"/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
		],
	},
	{
		family: "Liberation Sans",
		files: [
			"/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
			"/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
			"/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
			"/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
		],
	},
	{
		family: "Noto Sans",
		files: [
			"/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
			"/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
			"/usr/share/fonts/noto/NotoSans-Regular.ttf",
			"/usr/share/fonts/noto/NotoSans-Bold.ttf",
		],
	},
];

const MONO_CANDIDATES: readonly { readonly family: string; readonly files: readonly string[] }[] = [
	{
		family: "SF Mono",
		files: ["/System/Library/Fonts/SFNSMono.ttf"],
	},
	{
		family: "Menlo",
		files: ["/System/Library/Fonts/Menlo.ttc"],
	},
	{
		family: "Courier New",
		files: [
			"/System/Library/Fonts/Supplemental/Courier New.ttf",
			"/System/Library/Fonts/Supplemental/Courier New Bold.ttf",
		],
	},
	{
		family: "DejaVu Sans Mono",
		files: [
			"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
			"/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
			"/usr/share/fonts/TTF/DejaVuSansMono.ttf",
			"/usr/share/fonts/TTF/DejaVuSansMono-Bold.ttf",
		],
	},
	{
		family: "Liberation Mono",
		files: [
			"/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
			"/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
			"/usr/share/fonts/truetype/liberation2/LiberationMono-Regular.ttf",
		],
	},
];

let cachedFonts: LoadedFonts | undefined;

/** Share a single load (including failure) across callers and notify synchronous views once. */
export function lazyEngine<T>(load: () => Effect.Effect<T, unknown>) {
	let value: T | undefined;
	let failure: Error | undefined;
	let cached: Effect.Effect<T, Error> | undefined;
	const listeners = new Set<() => void>();
	const start = Effect.suspend(load).pipe(
		Effect.mapError(error => {
			failure = error instanceof Error ? error : new Error(errorMessage(error));
			listeners.clear();
			return failure;
		}),
		Effect.map(loaded => {
			value = loaded;
			const subscribers = [...listeners];
			listeners.clear();
			// Listener failures must not break engine initialization or other subscribers.
			for (const listener of subscribers) attempt(listener);
			return loaded;
		}),
		Effect.uninterruptible,
	);
	const init = () =>
		Effect.gen(function* () {
			cached ??= yield* Effect.cached(start);
			return yield* cached;
		});
	const ensure = () => Effect.asVoid(init());
	return {
		init,
		ensure,
		current: () => value,
		error: () => failure,
		ready: () => value !== undefined,
		onReady(listener: () => void): () => void {
			if (!value && !failure) listeners.add(listener);
			return () => listeners.delete(listener);
		},
		pending(error = failure) {
			if (error) return { status: "error", error } as const;
			if (!cached) Effect.runFork(Effect.ignore(init()));
			return { status: "pending" } as const;
		},
	};
}

const resvg = lazyEngine(() =>
	Effect.gen(function* () {
		const [module, wasmBytes] = yield* Effect.all(
			[fromPromise(() => import("@resvg/resvg-wasm")), fromPromise(() => Bun.file(resvgWasmPath).bytes())],
			{ concurrency: "unbounded" },
		);
		yield* fromPromise(() => module.initWasm(wasmBytes));
		return module.Resvg;
	}),
);
export const { ready: isResvgReady, current: getResvg, error: getResvgInitError, init: initResvg } = resvg;

/** Bounded LRU of rendered previews. Disposing also unsubscribes outstanding ready listeners. */
export class PreviewCache<T extends object> extends ImageCache<T> {
	#unsubs = new Set<() => void>();

	constructor(
		max: number,
		private readonly loader: ReturnType<typeof lazyEngine<unknown>>,
		release: (value: T) => void,
	) {
		super(Math.max(1, Math.floor(max)), release);
	}

	get ready() {
		return this.loader.ready();
	}

	ensureReady(): Effect.Effect<boolean> {
		return Effect.isSuccess(this.loader.init());
	}

	onReady(listener: () => void): () => void {
		if (this.ready || this.loader.error()) return () => {};
		const unsub = this.loader.onReady(() => {
			this.#unsubs.delete(unsub);
			listener();
		});
		this.#unsubs.add(unsub);
		return () => {
			this.#unsubs.delete(unsub);
			unsub();
		};
	}

	override dispose() {
		for (const unsub of this.#unsubs) unsub();
		this.#unsubs.clear();
		super.dispose();
	}
}

function loadFirstFamily(
	candidates: readonly { readonly family: string; readonly files: readonly string[] }[],
): { readonly family: string; readonly buffers: Uint8Array[] } | undefined {
	for (const candidate of candidates) {
		const buffers: Uint8Array[] = [];
		for (const file of candidate.files) {
			// Ignore unreadable or missing system font files.
			attempt(() => {
				if (!fs.existsSync(file)) return;
				const data = fs.readFileSync(file);
				if (data.byteLength > 0) buffers.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
			});
		}
		if (buffers.length > 0) return { family: candidate.family, buffers };
	}
	return undefined;
}

/** Load and cache system sans-serif and monospace font buffers for resvg text rendering. */
export function getSystemFontBuffers(): LoadedFonts {
	if (cachedFonts) return cachedFonts;
	const sans = loadFirstFamily(SANS_CANDIDATES);
	const mono = loadFirstFamily(MONO_CANDIDATES);
	cachedFonts = {
		buffers: [...(sans?.buffers ?? []), ...(mono?.buffers ?? [])],
		sansSerifFamily: sans?.family,
		monospaceFamily: mono?.family,
	};
	return cachedFonts;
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

/** Terminal cell dimensions in pixels (same shape as cellPixels(ctx)). */
export type CellPixels = { readonly width: number; readonly height: number };

export type PreviewOptions = {
	readonly cell?: CellPixels;
	readonly maxWidthPx?: number;
	readonly maxHeightPx?: number;
	/** Caps the width in terminal cells when maxWidthPx is omitted. */
	readonly maxCols?: number;
};

export function previewBounds(options: PreviewOptions, validateCell = true) {
	const { cell, maxWidthPx, maxHeightPx, maxCols } = options;
	if (validateCell && cell && ![cell.width, cell.height].every(n => Number.isFinite(n) && n > 0)) {
		return new Error("invalid terminal cell dimensions");
	}
	let capWidth = 4096;
	let capHeight = 2048;
	if (maxWidthPx !== undefined) {
		if (!Number.isFinite(maxWidthPx) || maxWidthPx < 1) return new Error("invalid maxWidthPx");
		capWidth = Math.min(capWidth, Math.floor(maxWidthPx));
	} else if (maxCols !== undefined && cell) {
		if (!Number.isFinite(maxCols) || maxCols <= 0) return new Error("invalid maxCols");
		capWidth = Math.min(capWidth, Math.max(1, Math.floor(maxCols * cell.width)));
	}
	if (maxHeightPx !== undefined) {
		if (!Number.isFinite(maxHeightPx) || maxHeightPx < 1) return new Error("invalid maxHeightPx");
		capHeight = Math.min(capHeight, Math.floor(maxHeightPx));
	}
	return { capWidth, capHeight };
}

function computeFitTarget(
	svgWidth: number,
	svgHeight: number,
	scale: number,
	capWidth: number,
	capHeight: number,
	maxPixels: number,
): { readonly mode: "width" | "height"; readonly value: number } {
	const naturalWidth = svgWidth * scale;
	const naturalHeight = svgHeight * scale;
	const widthScale = Math.min(1, capWidth / naturalWidth);
	const byHeight = naturalHeight * widthScale > capHeight;
	let fitScale = byHeight ? capHeight / naturalHeight : widthScale;
	const scaledArea = naturalWidth * fitScale * (naturalHeight * fitScale);
	if (scaledArea > maxPixels) {
		fitScale *= Math.sqrt(maxPixels / scaledArea);
	}

	const width = naturalWidth * fitScale;
	const rounded = fitScale < 1 || byHeight ? Math.floor(width) : Math.round(width);
	const fitWidth = Math.max(1, Math.min(capWidth, rounded));
	const fitHeight = Math.max(1, Math.min(capHeight, Math.floor(naturalHeight * fitScale)));
	const useHeight = byHeight
		? Math.ceil((fitHeight * svgWidth) / svgHeight) <= capWidth
		: Math.ceil((fitWidth * svgHeight) / svgWidth) > capHeight;
	return useHeight ? { mode: "height", value: fitHeight } : { mode: "width", value: fitWidth };
}

type RasterTarget = {
	name: string;
	width: number;
	height: number;
	scale: number;
	capWidth: number;
	capHeight: number;
	font: NonNullable<ResvgRenderOptions["font"]>;
};
type RasterSize = { width: number; height: number };
type Preview = RasterSize & { image: NativeImage };
type Png = RasterSize & { png: Uint8Array };

/** Fit before allocating pixels, then clamp any rounding overshoot. Only exports encode PNG. */
export function rasterizeSvg(Resvg: ResvgConstructor, svg: string, target: RasterTarget): Preview;
export function rasterizeSvg(
	Resvg: ResvgConstructor,
	svg: string,
	target: RasterTarget,
	background: string | undefined,
): Preview | Png;
export function rasterizeSvg(
	Resvg: ResvgConstructor,
	svg: string,
	target: RasterTarget,
	background?: string,
): Preview | Png {
	const { width: w, height: h, scale, capWidth, capHeight, font } = target;
	if (![w * scale, h * scale].every(n => Number.isFinite(n) && n > 0)) {
		throw new Error(`${target.name === "math" ? "LaTeX" : "Mermaid"} produced invalid SVG dimensions`);
	}
	const maxPixels = background === undefined ? 4_000_000 : 16_000_000;
	const renderer = new Resvg(svg, {
		...(background === undefined ? {} : { background }),
		fitTo: computeFitTarget(w, h, scale, capWidth, capHeight, maxPixels),
		font,
	});
	let rendered: ReturnType<typeof renderer.render> | undefined;
	try {
		rendered = renderer.render();
		const { width, height } = rendered;
		if (width <= 0 || height <= 0 || width * height > maxPixels) {
			throw new Error(`rasterized ${target.name} ${width}×${height} exceeds safe pixel limits`);
		}
		if (background !== undefined) return { width, height, png: rendered.asPng() };
		const pixels = rendered.pixels;
		unpremultiplyRgbaInPlace(pixels);
		const image = fitImage(NativeImage.fromRgba(pixels, width, height), capWidth, capHeight);
		return { image, width: image.width, height: image.height };
	} finally {
		rendered?.free();
		renderer.free();
	}
}
