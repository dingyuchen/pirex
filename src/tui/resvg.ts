// Shared `@resvg/resvg-wasm` lazy initializer, RGBA unpremultiplication, and system font loader
// used by both LaTeX (`latex.ts`) and Mermaid (`mermaid.ts`) SVG rasterizers.
//
// `resvg.initWasm()` can only be called once per process, so both renderers share this singleton.
import fs from "node:fs";
import resvgWasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import { errorMessage } from "../fsutil.js";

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

let resvgCtor: ResvgConstructor | undefined;
let resvgInitPromise: Promise<ResvgConstructor> | undefined;
let resvgInitFailure: Error | undefined;
let cachedFonts: LoadedFonts | undefined;

/** Whether `@resvg/resvg-wasm` has finished initializing. */
export function isResvgReady(): boolean {
	return resvgCtor !== undefined;
}

/** Synchronously return the initialized `Resvg` constructor, or `undefined` if not ready. */
export function getResvg(): ResvgConstructor | undefined {
	return resvgCtor;
}

/** Last initialization error, if `@resvg/resvg-wasm` failed to initialize. */
export function getResvgInitError(): Error | undefined {
	return resvgInitFailure;
}

/** Lazily and idempotently initialize `@resvg/resvg-wasm` once per process. */
export function initResvg(): Promise<ResvgConstructor> {
	if (resvgCtor) return Promise.resolve(resvgCtor);
	if (resvgInitPromise) return resvgInitPromise;
	resvgInitPromise = (async () => {
		try {
			const [resvg, wasmBytes] = await Promise.all([import("@resvg/resvg-wasm"), Bun.file(resvgWasmPath).bytes()]);
			await resvg.initWasm(wasmBytes);
			resvgCtor = resvg.Resvg;
			resvgInitFailure = undefined;
			return resvgCtor;
		} catch (error) {
			resvgInitFailure = error instanceof Error ? error : new Error(errorMessage(error));
			throw resvgInitFailure;
		}
	})();
	return resvgInitPromise;
}

function loadFirstFamily(
	candidates: readonly { readonly family: string; readonly files: readonly string[] }[],
): { readonly family: string; readonly buffers: Uint8Array[] } | undefined {
	for (const candidate of candidates) {
		const buffers: Uint8Array[] = [];
		for (const file of candidate.files) {
			try {
				if (!fs.existsSync(file)) continue;
				const data = fs.readFileSync(file);
				if (data.byteLength > 0) buffers.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
			} catch {
				// Ignore unreadable or missing system font files.
			}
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
