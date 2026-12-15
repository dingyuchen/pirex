// Mermaid diagram rendering engine, bounded LRU cache, and TUI renderable:
// `pele` (Mermaid → themeable SVG) → CSS variable & color-mix resolution → `@resvg/resvg-wasm` (SVG → RGBA pixels)
// → OpenTUI `NativeImage` painted via Kitty graphics (`InlineImage`).
//
// Initialization is lazy and asynchronous so startup stays fast when a session has no Mermaid blocks.
// Callers receive `{ status: "pending" }` until Pele + resvg are ready and can subscribe via
// `onMermaidEngineReady` / `MermaidCache.onReady` to upgrade from the selectable raw code fallback to inline graphics.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NativeImage, RGBA } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import { createEffect, createMemo, onCleanup, Show, untrack } from "solid-js";
import type { DiagramType } from "pele";
import { displaySafe } from "../attachments.ts";
import { errorMessage } from "../fsutil.ts";
import { cellPixels, type TerminalGeometry } from "../images.ts";
import {
	createFoldableState,
	type FoldableView,
	FullResolutionLink,
	geometryKey,
	InlineImage,
	observeRenderState,
} from "./attachments.tsx";
import type { CellPixels } from "./latex.ts";
import { fileHref } from "./links.tsx";
import {
	getResvgInitError,
	getSystemFontBuffers,
	initResvg,
	type LoadedFonts,
	type ResvgConstructor,
	unpremultiplyRgbaInPlace,
} from "./resvg.ts";
import { COLORS } from "./style.ts";

/** Default bounded LRU capacity of `MermaidCache`. */
export const MERMAID_CACHE_MAX = 32;
/** Maximum Mermaid source length accepted for rendering (bytes/chars). */
export const MAX_MERMAID_SOURCE_LENGTH = 32_768;
const MAX_MERMAID_OUTPUT_BYTES = 512_000;
const MAX_MERMAID_EDGES = 1000;
const MAX_MERMAID_WIDTH_PX = 4096;
const MAX_MERMAID_HEIGHT_PX = 2048;
const MAX_MERMAID_PIXELS = 4_000_000;
const MERMAID_EXPORT_SCALE = 2;
const MERMAID_EXPORT_PADDING = 24;
const MAX_MERMAID_EXPORT_WIDTH_PX = 4096;
const MAX_MERMAID_EXPORT_HEIGHT_PX = 4096;
const MAX_MERMAID_EXPORT_PIXELS = 16_000_000;

/** Resolved color palette injected into Pele's CSS variables before SVG rasterization. */
export type MermaidTheme = {
	readonly bg: string;
	readonly fg: string;
	readonly muted: string;
	readonly line: string;
	readonly surface: string;
	readonly surfaceAlt: string;
	readonly border: string;
	readonly accent: string;
	readonly critical: string;
	readonly error: string;
	readonly fgOnDark: string;
	readonly fgOnLight: string;
	readonly radius: string;
	readonly series: readonly string[];
};

export type MermaidThemeInput = {
	readonly fg?: string | RGBA;
	readonly bg?: string | RGBA;
	readonly mode?: "dark" | "light";
};

/** Options for rasterizing a Mermaid diagram to an RGBA bitmap. */
export type MermaidRenderOptions = {
	/** Terminal cell size in pixels (from `cellPixels(ctx)`). */
	readonly cell?: CellPixels;
	/** Explicit theme or theme inputs; defaults to dark Pirex palette. */
	readonly theme?: MermaidTheme | MermaidThemeInput;
	/** Maximum rendered width in pixels (e.g. `Math.floor(maxCols * cell.width)`). */
	readonly maxWidthPx?: number;
	/** Maximum rendered height in pixels. */
	readonly maxHeightPx?: number;
	/** Maximum columns; when `cell` is provided and `maxWidthPx` is omitted, caps width to `Math.floor(maxCols * cell.width)`. */
	readonly maxCols?: number;
	/** Dim styling (e.g. inside work/thinking or blockquotes). */
	readonly dim?: boolean;
};

type DiagramSize = {
	readonly width: number;
	readonly height: number;
	readonly svgWidth: number;
	readonly svgHeight: number;
	readonly diagramType: DiagramType;
};

export type RenderedMermaid = DiagramSize & {
	/** Straight-alpha RGBA. The cache owns images obtained via MermaidCache.get. */
	readonly image: NativeImage;
};

/** Options for exporting a Mermaid diagram as a full-resolution PNG for external viewing. */
export type MermaidPngOptions = {
	/** Explicit theme or theme inputs; defaults to dark Pirex palette. */
	readonly theme?: MermaidTheme | MermaidThemeInput;
	/** HiDPI rasterization scale multiplier (defaults to 2×). */
	readonly scale?: number;
	/** Padding around the diagram in SVG pixels (defaults to 24). */
	readonly padding?: number;
};

/** Full-resolution PNG output for a Mermaid diagram. */
export type RenderedMermaidPng = DiagramSize & { readonly png: Uint8Array };

type DiagramResult<T> =
	| { readonly status: "ok"; readonly diagram: T }
	| { readonly status: "pending" }
	| { readonly status: "error"; readonly error: Error };

export type MermaidPngResult = DiagramResult<RenderedMermaidPng>;
export type MermaidRenderResult = DiagramResult<RenderedMermaid>;

type PeleModule = typeof import("pele");

type MermaidEngine = {
	readonly pele: PeleModule;
	readonly Resvg: ResvgConstructor;
	readonly fonts: LoadedFonts;
};

let engine: MermaidEngine | undefined;
let initPromise: Promise<void> | undefined;
let initFailure: Error | undefined;
const readyListeners = new Set<() => void>();

/** Whether both `pele` and `@resvg/resvg-wasm` are initialized and ready. */
export function isMermaidEngineReady(): boolean {
	return engine !== undefined;
}

/**
 * Subscribe to a notification fired once the Mermaid rendering engine finishes initializing.
 * Returns an unsubscribe function. Does not trigger initialization on its own.
 */
export function onMermaidEngineReady(listener: () => void): () => void {
	if (engine) return () => {};
	readyListeners.add(listener);
	return () => {
		readyListeners.delete(listener);
	};
}

/**
 * Lazily and idempotently initialize `pele`, `@resvg/resvg-wasm`, and system font buffers.
 * Safe to call concurrently; every caller awaits the same promise.
 */
export function initMermaidEngine(): Promise<void> {
	if (engine) return Promise.resolve();
	if (initPromise) return initPromise;
	initPromise = (async () => {
		try {
			const [pele, Resvg] = await Promise.all([import("pele"), initResvg()]);
			const fonts = getSystemFontBuffers();
			engine = { pele, Resvg, fonts };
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

/** Terminal cell dimensions in pixels when resolution is known, else `undefined` (raw code fallback). */
export function mermaidCellPixels(ctx: TerminalGeometry): CellPixels | undefined {
	return cellPixels(ctx);
}

// --- Color parsing, mixing, and theme resolution ---

type RGB = readonly [number, number, number];

const NAMED_COLORS: Record<string, RGB> = {
	black: [0, 0, 0],
	white: [255, 255, 255],
	red: [255, 0, 0],
	green: [0, 128, 0],
	blue: [0, 0, 255],
	gray: [128, 128, 128],
	grey: [128, 128, 128],
};

function parseHexColor(input: string): RGB | undefined {
	const s = input.trim().toLowerCase();
	if (s in NAMED_COLORS) return NAMED_COLORS[s];
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
	if (hex) {
		const digits = hex[1]!.length === 3 ? hex[1]!.replace(/./g, "$&$&") : hex[1]!;
		return [parseInt(digits.slice(0, 2), 16), parseInt(digits.slice(2, 4), 16), parseInt(digits.slice(4, 6), 16)];
	}
	const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(s);
	if (rgb) {
		return [Math.min(255, Number(rgb[1])), Math.min(255, Number(rgb[2])), Math.min(255, Number(rgb[3]))];
	}
	return undefined;
}

function rgbToHex(rgb: RGB): string {
	const [r, g, b] = rgb;
	return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function mixRgb(a: RGB, b: RGB, weightA: number): RGB {
	const t = Math.max(0, Math.min(1, weightA));
	return [
		Math.round(a[0] * t + b[0] * (1 - t)),
		Math.round(a[1] * t + b[1] * (1 - t)),
		Math.round(a[2] * t + b[2] * (1 - t)),
	];
}

function relativeLuminance(rgb: RGB): number {
	const ch = (v: number) => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
}

function colorToRgb(color: string | RGBA | undefined, fallback: RGB): RGB {
	if (color instanceof RGBA) {
		const [r, g, b] = color.toInts();
		return [r, g, b];
	}
	if (typeof color === "string") {
		const parsed = parseHexColor(color);
		if (parsed) return parsed;
	}
	return fallback;
}

function isFullTheme(theme: MermaidTheme | MermaidThemeInput): theme is MermaidTheme {
	return "surface" in theme && "border" in theme && "series" in theme;
}

const DARK_SERIES = ["#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7", "#7dcfff", "#f7768e", "#ff9e64", "#73daca"] as const;
const LIGHT_SERIES = ["#2e7de9", "#587539", "#8c6c3e", "#9854f1", "#007197", "#f52a65", "#b15c00", "#118c74"] as const;

/** Derive a complete Pele color theme from terminal foreground/background and light/dark mode. */
export function resolveMermaidTheme(input?: MermaidTheme | MermaidThemeInput, dim = false): MermaidTheme {
	if (input && isFullTheme(input) && !dim) return input;
	const baseMode = input && !isFullTheme(input) ? input.mode : undefined;
	const defaultBg: RGB = baseMode === "light" ? [255, 255, 255] : [26, 27, 38];
	const defaultFg: RGB = baseMode === "light" ? [26, 27, 38] : [192, 202, 245];
	const bgRgb = colorToRgb(input?.bg, defaultBg);
	const rawFgRgb = colorToRgb(input?.fg, defaultFg);
	const fgRgb = dim ? mixRgb(rawFgRgb, bgRgb, 0.65) : rawFgRgb;
	const isLight = baseMode ? baseMode === "light" : relativeLuminance(bgRgb) > 0.45;

	const blend = (weight: number) => rgbToHex(mixRgb(fgRgb, bgRgb, weight));
	return {
		bg: rgbToHex(bgRgb),
		fg: rgbToHex(fgRgb),
		muted: blend(isLight ? 0.52 : 0.58),
		line: blend(0.72),
		surface: blend(isLight ? 0.05 : 0.09),
		surfaceAlt: blend(isLight ? 0.1 : 0.16),
		border: blend(isLight ? 0.36 : 0.42),
		accent: isLight ? "#2e7de9" : "#7aa2f7",
		critical: isLight ? "#f52a65" : "#f7768e",
		error: isLight ? "#f52a65" : "#f7768e",
		fgOnDark: "#ffffff",
		fgOnLight: "#1a1b26",
		radius: "4px",
		series: isLight ? LIGHT_SERIES : DARK_SERIES,
	};
}

// --- CSS variable, color-mix, and SVG attribute resolution for resvg ---

function resolveCssVarsInString(input: string, vars: ReadonlyMap<string, string>): string {
	let text = input;
	for (let pass = 0; pass < 8 && text.includes("var("); pass++) {
		let out = "";
		let i = 0;
		let changed = false;
		while (i < text.length) {
			const idx = text.indexOf("var(", i);
			if (idx === -1) {
				out += text.slice(i);
				break;
			}
			out += text.slice(i, idx);
			let depth = 0;
			let comma = -1;
			let end = -1;
			for (let j = idx + 4; j < text.length; j++) {
				const ch = text[j]!;
				if (ch === "(") depth++;
				else if (ch === ")") {
					if (depth === 0) {
						end = j;
						break;
					}
					depth--;
				} else if (ch === "," && depth === 0 && comma === -1) {
					comma = j;
				}
			}
			if (end === -1) {
				out += text.slice(idx);
				break;
			}
			const name = (comma === -1 ? text.slice(idx + 4, end) : text.slice(idx + 4, comma)).trim();
			const fallback = comma === -1 ? "" : text.slice(comma + 1, end).trim();
			const resolved = vars.get(name) ?? (fallback || undefined);
			out += resolved ?? text.slice(idx, end + 1);
			if (resolved !== undefined) changed = true;
			i = end + 1;
		}
		text = out;
		if (!changed) break;
	}
	return text;
}

function resolveColorMix(svg: string): string {
	if (!svg.includes("color-mix(")) return svg;
	return svg.replace(
		/color-mix\(\s*in\s+srgb\s*,\s*([^,)]+?)\s*,\s*([^)]+?)\s*\)/gi,
		(full, left: string, right: string) => {
			const parsePart = (part: string): { color: RGB | undefined; pct?: number } => {
				const m = /^(.+?)\s+([0-9.]+)%$/.exec(part.trim());
				if (m) return { color: parseHexColor(m[1]!), pct: Number(m[2]) / 100 };
				return { color: parseHexColor(part.trim()) };
			};
			const a = parsePart(left);
			const b = parsePart(right);
			if (!a.color || !b.color) return full;
			const weightA = a.pct !== undefined ? a.pct : b.pct !== undefined ? 1 - b.pct : 0.5;
			return rgbToHex(mixRgb(a.color, b.color, weightA));
		},
	);
}

/**
 * Resolve Pele's CSS custom properties (`var(--_...)`, `var(--pele-...)`), `color-mix(...)`, `currentColor`,
 * and `style="rx:..."` into standard SVG attributes compatible with `@resvg/resvg-wasm`.
 */
export function themeMermaidSvg(
	svg: string,
	theme: MermaidTheme,
	fonts?: { readonly sansSerif?: string; readonly monospace?: string },
): string {
	const sansFont = fonts?.sansSerif ?? "sans-serif";
	const monoFont = fonts?.monospace ?? "monospace";
	const vars = new Map<string, string>([
		["--pele-bg", theme.bg],
		["--pele-fg", theme.fg],
		["--pele-muted", theme.muted],
		["--pele-line", theme.line],
		["--pele-surface", theme.surface],
		["--pele-surface-alt", theme.surfaceAlt],
		["--pele-border", theme.border],
		["--pele-accent", theme.accent],
		["--pele-critical", theme.critical],
		["--pele-error", theme.error],
		["--pele-fg-on-dark", theme.fgOnDark],
		["--pele-fg-on-light", theme.fgOnLight],
		["--pele-radius", theme.radius],
		["--pele-font", sansFont],
		["--pele-font-mono", monoFont],
		["--pele-heading-weight", "bold"],
		["--pele-title-weight", "bold"],
	]);
	for (let i = 0; i < theme.series.length; i++) {
		vars.set(`--pele-series-${i + 1}`, theme.series[i]!);
	}

	// Extract root `<svg style="...">` custom property definitions (e.g. `--_bg`, `--_fg`, `--_w`, local overrides).
	const header = svg.slice(0, svg.indexOf(">") + 1);
	const style = /\bstyle="([^"]*)"/.exec(header)?.[1];
	for (const decl of style?.split(";") ?? []) {
		const colon = decl.indexOf(":");
		if (colon === -1) continue;
		const prop = decl.slice(0, colon).trim();
		const val = decl.slice(colon + 1).trim();
		// Preserve theme overrides except for internal aliases.
		if (prop.startsWith("--") && val && (prop.startsWith("--_") || !vars.has(prop))) vars.set(prop, val);
	}

	// Resolve all `var(...)` references inside the variable map itself first.
	for (const [k, v] of vars) {
		if (v.includes("var(")) vars.set(k, resolveCssVarsInString(v, vars));
	}

	let resolved = resolveCssVarsInString(svg, vars);
	resolved = resolveColorMix(resolved);
	resolved = resolved.replace(/\bcurrentColor\b/g, theme.fg);

	// Promote CSS `style="rx:<n>px"` onto SVG `rx="<n>"` attribute because resvg ignores CSS `rx` in style attributes.
	resolved = resolved.replace(
		/<rect\b([^>]*?)\sstyle="([^"]*)"([^>]*?)(\/?)>/g,
		(full, pre: string, style: string, post: string, slash: string) => {
			const rxMatch = /(?:^|;)\s*rx\s*:\s*([0-9.]+)(?:px)?\s*(?:;|$)/i.exec(style);
			if (!rxMatch) return full;
			const cleanedStyle = style
				.replace(/(?:^|;)\s*rx\s*:\s*[0-9.]+(?:px)?\s*(?=;|$)/gi, "")
				.replace(/^;+|;+$/g, "")
				.trim();
			const hasRxAttr = /\brx=/.test(pre) || /\brx=/.test(post);
			const rxAttr = hasRxAttr ? "" : ` rx="${rxMatch[1]!}"`;
			const styleAttr = cleanedStyle ? ` style="${cleanedStyle}"` : "";
			return `<rect${pre}${rxAttr}${styleAttr}${post}${slash}>`;
		},
	);

	return resolved;
}

// --- Sizing & Rasterization ---

type ResolvedMermaidSizing = {
	readonly theme: MermaidTheme;
	readonly themeKey: string;
	readonly scale: number;
	readonly layoutMaxWidth: number | undefined;
	readonly capWidth: number;
	readonly capHeight: number;
};

function themeFingerprint(theme: MermaidTheme): string {
	return `${theme.bg}:${theme.fg}:${theme.surface}:${theme.border}:${theme.accent}`;
}

function resolveSizing(options: MermaidRenderOptions): ResolvedMermaidSizing | Error {
	const theme = resolveMermaidTheme(options.theme, options.dim === true);
	let scale = 1;
	if (options.cell) {
		if (
			!Number.isFinite(options.cell.width) ||
			!Number.isFinite(options.cell.height) ||
			options.cell.width <= 0 ||
			options.cell.height <= 0
		) {
			return new Error("invalid terminal cell dimensions");
		}
		scale = Math.max(1, Math.min(2.5, (options.cell.height * 0.75) / 16));
	}

	let capWidth = MAX_MERMAID_WIDTH_PX;
	let hasExplicitWidth = false;
	if (options.maxWidthPx !== undefined) {
		if (!Number.isFinite(options.maxWidthPx) || options.maxWidthPx < 1) return new Error("invalid maxWidthPx");
		capWidth = Math.min(capWidth, Math.floor(options.maxWidthPx));
		hasExplicitWidth = true;
	} else if (options.maxCols !== undefined && options.cell) {
		if (!Number.isFinite(options.maxCols) || options.maxCols <= 0) return new Error("invalid maxCols");
		capWidth = Math.min(capWidth, Math.max(1, Math.floor(options.maxCols * options.cell.width)));
		hasExplicitWidth = true;
	}

	let capHeight = MAX_MERMAID_HEIGHT_PX;
	if (options.maxHeightPx !== undefined) {
		if (!Number.isFinite(options.maxHeightPx) || options.maxHeightPx < 1) return new Error("invalid maxHeightPx");
		capHeight = Math.min(capHeight, Math.floor(options.maxHeightPx));
	}

	if (capWidth < 1 || capHeight < 1) return new Error("invalid mermaid bounds");
	const layoutMaxWidth = hasExplicitWidth ? Math.max(160, Math.floor(capWidth / scale)) : undefined;
	return {
		theme,
		themeKey: themeFingerprint(theme),
		scale,
		layoutMaxWidth,
		capWidth,
		capHeight,
	};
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

function resvgFontOptions(fonts: LoadedFonts) {
	return fonts.buffers.length > 0
		? {
				fontBuffers: [...fonts.buffers],
				...(fonts.sansSerifFamily
					? {
							defaultFontFamily: fonts.sansSerifFamily,
							sansSerifFamily: fonts.sansSerifFamily,
						}
					: {}),
				...(fonts.monospaceFamily ? { monospaceFamily: fonts.monospaceFamily } : {}),
			}
		: { loadSystemFonts: false };
}

function rasterizeMermaid(source: string, sizing: ResolvedMermaidSizing): MermaidRenderResult;
function rasterizeMermaid(source: string, sizing: { export: MermaidPngOptions }): MermaidPngResult;
function rasterizeMermaid(
	source: string,
	sizing: ResolvedMermaidSizing | { export: MermaidPngOptions },
): MermaidRenderResult | MermaidPngResult {
	if (!engine) {
		const failure = initFailure ?? getResvgInitError();
		if (failure) return { status: "error", error: failure };
		void initMermaidEngine().catch(() => {});
		return { status: "pending" };
	}

	const trimmed = source.trim();
	if (!trimmed) return { status: "error", error: new Error("empty Mermaid diagram") };
	if (trimmed.length > MAX_MERMAID_SOURCE_LENGTH) {
		return { status: "error", error: new Error("Mermaid diagram exceeds length limit") };
	}

	const png = "export" in sizing;
	const preview = png ? undefined : sizing;
	const scale = png ? (sizing.export.scale ?? MERMAID_EXPORT_SCALE) : sizing.scale;
	const padding = png ? (sizing.export.padding ?? MERMAID_EXPORT_PADDING) : 8;
	if (!Number.isFinite(scale) || scale <= 0) return { status: "error", error: new Error("invalid export scale") };
	if (!Number.isFinite(padding) || padding < 0) return { status: "error", error: new Error("invalid export padding") };

	const theme = png ? resolveMermaidTheme(sizing.export.theme) : sizing.theme;
	const capWidth = preview?.capWidth ?? MAX_MERMAID_EXPORT_WIDTH_PX;
	const capHeight = preview?.capHeight ?? MAX_MERMAID_EXPORT_HEIGHT_PX;
	const maxPixels = preview ? MAX_MERMAID_PIXELS : MAX_MERMAID_EXPORT_PIXELS;
	let resvg: InstanceType<ResvgConstructor> | undefined;
	let rendered: ReturnType<InstanceType<ResvgConstructor>["render"]> | undefined;
	try {
		const {
			width: svgWidth,
			height: svgHeight,
			type: diagramType,
			svg,
		} = engine.pele.render(trimmed, {
			...(preview?.layoutMaxWidth !== undefined ? { maxWidth: preview.layoutMaxWidth } : {}),
			padding,
			fontSize: 16,
			limit: MAX_MERMAID_SOURCE_LENGTH,
			outputLimit: MAX_MERMAID_OUTPUT_BYTES,
			maxEdges: MAX_MERMAID_EDGES,
			links: false,
			images: false,
		});
		if (!Number.isFinite(svgWidth) || !Number.isFinite(svgHeight) || svgWidth <= 0 || svgHeight <= 0) {
			throw new Error("Mermaid produced invalid SVG dimensions");
		}
		const { fonts } = engine;
		if (svg.includes("<text") && !fonts.buffers.length) {
			throw new Error("no system fonts available for Mermaid text rendering");
		}
		const themed = themeMermaidSvg(svg, theme, {
			...(fonts.sansSerifFamily ? { sansSerif: fonts.sansSerifFamily } : {}),
			...(fonts.monospaceFamily ? { monospace: fonts.monospaceFamily } : {}),
		});
		resvg = new engine.Resvg(themed, {
			...(png ? { background: theme.bg } : {}),
			fitTo: computeFitTarget(svgWidth, svgHeight, scale, capWidth, capHeight, maxPixels),
			font: resvgFontOptions(fonts),
		});
		rendered = resvg.render();
		const { width, height } = rendered;
		if (width <= 0 || height <= 0 || width * height > maxPixels) {
			throw new Error(`rasterized Mermaid${png ? " PNG" : ""} ${width}×${height} exceeds safe pixel limits`);
		}
		const metadata = { svgWidth, svgHeight, diagramType };
		if (png) return { status: "ok", diagram: { ...metadata, width, height, png: rendered.asPng() } };

		const pixels = rendered.pixels;
		unpremultiplyRgbaInPlace(pixels);
		let image = NativeImage.fromRgba(pixels, width, height);
		if (width > capWidth || height > capHeight) {
			const original = image;
			const factor = Math.min(capWidth / width, capHeight / height);
			try {
				image = original.resize({
					width: Math.max(1, Math.min(capWidth, Math.floor(width * factor))),
					height: Math.max(1, Math.min(capHeight, Math.floor(height * factor))),
					kernel: "area",
				});
			} finally {
				original.dispose();
			}
		}
		return { status: "ok", diagram: { ...metadata, image, width: image.width, height: image.height } };
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	} finally {
		rendered?.free();
		resvg?.free();
	}
}

/**
 * Synchronously rasterize a Mermaid diagram without caching.
 * - Returns `{ status: "pending" }` and starts lazy async engine init if not ready yet.
 * - On `{ status: "ok", diagram }`, the caller owns `diagram.image` and must call `diagram.image.dispose()`.
 */
export function renderMermaid(source: string, options: MermaidRenderOptions = {}): MermaidRenderResult {
	const sizing = resolveSizing(options);
	if (sizing instanceof Error) return { status: "error", error: sizing };
	return rasterizeMermaid(source, sizing);
}

/**
 * Synchronously render a Mermaid diagram as a full-resolution PNG (unconstrained layout, 2× HiDPI by default,
 * with solid theme background) suitable for opening in an external image viewer.
 */
export function renderMermaidPng(source: string, options: MermaidPngOptions = {}): MermaidPngResult {
	return rasterizeMermaid(source, { export: options });
}

let mermaidExportDir: string | undefined;

function getMermaidExportDir(): string {
	if (mermaidExportDir && fs.existsSync(mermaidExportDir)) return mermaidExportDir;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-mermaid-"));
	// Links can outlive a renderable or cache entry, so retain their targets until exit.
	process.once("exit", () => {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	});
	mermaidExportDir = dir;
	return mermaidExportDir;
}

/**
 * Export a Mermaid diagram to a content-addressed, full-resolution PNG file in a private temp directory.
 * Returns the file path on success, or `undefined` if the diagram cannot be rendered or written.
 */
export function exportMermaidPng(source: string, options: MermaidPngOptions = {}): string | undefined {
	const theme = resolveMermaidTheme(options.theme, false);
	const scale = options.scale ?? MERMAID_EXPORT_SCALE;
	const padding = options.padding ?? MERMAID_EXPORT_PADDING;
	const hash = new Bun.CryptoHasher("sha256")
		.update(`${themeFingerprint(theme)}\0${scale}\0${padding}\0${source.trim()}`)
		.digest("hex")
		.slice(0, 16);
	let dir: string;
	try {
		dir = getMermaidExportDir();
	} catch {
		return undefined;
	}
	const target = path.join(dir, `mermaid-${hash}.png`);
	try {
		if (fs.statSync(target).size > 0) return target;
	} catch {
		// File does not exist yet; render below.
	}
	const result = renderMermaidPng(source, { ...options, theme, scale, padding });
	if (result.status !== "ok") return undefined;
	const tmpFile = path.join(dir, `.mermaid-${hash}-${process.pid}-${Date.now()}.tmp`);
	try {
		fs.writeFileSync(tmpFile, result.diagram.png, { mode: 0o600 });
		fs.renameSync(tmpFile, target);
		return target;
	} catch {
		try {
			fs.unlinkSync(tmpFile);
		} catch {
			// Best-effort cleanup.
		}
		return undefined;
	}
}

// --- Bounded LRU Cache ---

type CacheEntry = Exclude<MermaidRenderResult, { status: "pending" }>;

/**
 * Bounded LRU cache of rasterized Mermaid diagrams keyed by source, theme, scale, and pixel bounds.
 * Least recently used entries have their `NativeImage` disposed on eviction; `dispose()` releases every entry.
 */
export class MermaidCache {
	#cache = new Map<string, CacheEntry>();
	#max: number;
	#theme: MermaidTheme;
	#unsubs = new Set<() => void>();

	constructor(max = MERMAID_CACHE_MAX, theme?: MermaidTheme | MermaidThemeInput) {
		this.#max = Math.max(1, Math.floor(max));
		this.#theme = resolveMermaidTheme(theme);
	}

	/** Current resolved theme used when `options.theme` is omitted (tracks live terminal theme). */
	get theme(): MermaidTheme {
		return this.#theme;
	}

	/** Fingerprint of the current theme (used by renderables to detect live theme changes). */
	get themeKey(): string {
		return themeFingerprint(this.#theme);
	}

	/** Update the cache's default theme from live terminal foreground/background/mode. Returns true if changed. */
	setTheme(input: MermaidTheme | MermaidThemeInput): boolean {
		const next = resolveMermaidTheme(input);
		if (themeFingerprint(next) === themeFingerprint(this.#theme)) return false;
		this.#theme = next;
		return true;
	}

	/** Whether Pele and resvg are initialized and ready for synchronous rendering. */
	get ready(): boolean {
		return isMermaidEngineReady();
	}

	/** Number of entries currently stored in this cache. */
	get size(): number {
		return this.#cache.size;
	}

	/** Start or await lazy engine initialization. Resolves to `true` when ready, `false` on failure. */
	async ensureReady(): Promise<boolean> {
		try {
			await initMermaidEngine();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Register a listener called once the Mermaid engine finishes initializing.
	 * Automatically unsubscribed when `dispose()` is called on this cache.
	 */
	onReady(listener: () => void): () => void {
		if (isMermaidEngineReady()) return () => {};
		const unsub = onMermaidEngineReady(() => {
			this.#unsubs.delete(unsub);
			listener();
		});
		this.#unsubs.add(unsub);
		return () => {
			this.#unsubs.delete(unsub);
			unsub();
		};
	}

	/**
	 * Look up or rasterize a Mermaid diagram.
	 * Returns `{ status: "pending" }` (and kicks off lazy init) before the engine is ready.
	 */
	get(source: string, options: MermaidRenderOptions = {}): MermaidRenderResult {
		const effectiveOptions: MermaidRenderOptions =
			options.theme === undefined ? { ...options, theme: this.#theme } : options;
		const sizing = resolveSizing(effectiveOptions);
		if (sizing instanceof Error) return { status: "error", error: sizing };
		if (!engine) return rasterizeMermaid(source, sizing);

		const key = `${sizing.themeKey}\0${Math.round(sizing.scale * 100)}\0${sizing.capWidth}\0${sizing.capHeight}\0${source.trim()}`;
		const cached = this.#cache.get(key);
		if (cached) {
			this.#cache.delete(key);
			this.#cache.set(key, cached);
			return cached;
		}

		const result = rasterizeMermaid(source, sizing);
		if (result.status === "pending") return result;

		this.#cache.set(key, result);
		while (this.#cache.size > this.#max) {
			const [oldestKey, oldest] = this.#cache.entries().next().value ?? [];
			if (oldestKey === undefined) break;
			this.#cache.delete(oldestKey);
			if (oldest?.status === "ok") oldest.diagram.image.dispose();
		}
		return result;
	}

	/** Dispose all cached `NativeImage` instances, clear entries, and unsubscribe ready listeners. */
	dispose(): void {
		for (const unsub of this.#unsubs) unsub();
		this.#unsubs.clear();
		for (const entry of this.#cache.values()) {
			if (entry.status === "ok") entry.diagram.image.dispose();
		}
		this.#cache.clear();
	}
}

export type MarkdownMermaidOptions = {
	/** Raw Mermaid diagram source (without outer ```mermaid fence delimiters). */
	readonly source: string;
	/** Shared LRU Mermaid cache; when omitted, renders selectable raw Mermaid source fallback. */
	readonly cache?: MermaidCache;
	/** Container inner width in cells. */
	readonly width: number;
	/** Indentation in cells (e.g. inside lists or blockquotes). */
	readonly indent?: number;
	/** Blank rows before the block. */
	readonly marginTop?: number;
	/** Dim styling (e.g. inside thinking/work or blockquotes). */
	readonly dim?: boolean;
	/** Called when foldability/graphics state changes so transcript selection can reconcile. */
	readonly onChange?: () => void;
	/** Open the full-resolution rendered diagram (like Markdown links) on Enter. */
	readonly openLink?: (href: string) => void;
};

export interface MarkdownMermaidView extends FoldableView {
	readonly kind: "mermaid";
	readonly source: string;
	readonly diagramType: string | undefined;
}

/** Render a diagram when graphics are available, with selectable raw source in fallback and folded modes. */
export function MarkdownMermaid(props: MarkdownMermaidOptions & { itemRef?: (item: MarkdownMermaidView) => void }) {
	const renderer = useRenderer();
	const renderState = observeRenderState(
		() => `${geometryKey(renderer)}:${props.cache?.ready}:${props.cache?.themeKey}`,
	);
	const state = createFoldableState(props, () => !!graphic(), renderState.sync);
	const maxCols = () => Math.max(1, state.width() - (props.indent ?? 0));
	const result = createMemo(() => {
		renderState.revision();
		const cell = mermaidCellPixels(renderer);
		const next = cell && props.cache?.get(props.source, { cell, maxCols: maxCols(), dim: props.dim ?? false });
		if (next?.status !== "ok") return next;
		// A sibling may evict this cache entry before Solid applies the image source.
		const image = next.diagram.image.retain();
		onCleanup(() => image.dispose());
		return { status: "ok" as const, diagram: { ...next.diagram, image } };
	});
	const graphic = createMemo(() => {
		const next = result();
		return next?.status === "ok" ? next.diagram : undefined;
	});
	createEffect(() => {
		if (result()?.status === "pending" && props.cache) onCleanup(props.cache.onReady(renderState.refresh));
	});
	let wasGraphic = false;
	createEffect(() => {
		const active = !!graphic();
		if (active === wasGraphic) return;
		wasGraphic = active;
		untrack(() => props.onChange?.());
	});

	const exportTheme = createMemo(() => {
		renderState.revision();
		return props.cache?.theme;
	});
	const canExport = createMemo(() => !!graphic());
	const href = createMemo(() => {
		if (!canExport()) return undefined;
		const theme = exportTheme();
		const exported = exportMermaidPng(props.source, theme ? { theme } : {});
		return exported ? fileHref(exported) : undefined;
	});
	const label = () => {
		const firstLine =
			props.source
				.split("\n")
				.map(line => line.trim())
				.find(Boolean) ?? "mermaid";
		const preview = displaySafe(firstLine, 72) || "mermaid";
		const type = graphic()?.diagramType;
		return `[◇ ${type ? `${type} · ` : ""}${preview} ▸]`;
	};
	const expanded = () => !!graphic() && !state.folded();
	return (
		<box
			ref={box => {
				const view = state.bind(box, "mermaid", "mermaid", () => !!graphic());
				const item = Object.assign(view, {
					source: props.source,
					openImage: () => {
						if (!props.openLink) return;
						const theme = props.cache?.theme;
						const exported = exportMermaidPng(props.source, theme ? { theme } : {});
						if (exported) props.openLink(fileHref(exported));
					},
				});
				props.itemRef?.(
					Object.defineProperty(item, "diagramType", { get: () => graphic()?.diagramType }) as MarkdownMermaidView,
				);
			}}
			flexDirection="column"
			flexShrink={0}
			width="100%"
			maxWidth={state.width()}
			alignSelf="flex-start"
			paddingLeft={props.indent ?? 0}
			marginTop={props.marginTop ?? 0}
		>
			<Show when={graphic()}>
				{(diagram: () => RenderedMermaid) => (
					<InlineImage
						image={diagram().image}
						source={diagram()}
						maxCols={maxCols()}
						protocol="kitty"
						visible={expanded()}
					/>
				)}
			</Show>
			<Show when={expanded() ? href() : undefined}>{(url: () => string) => <FullResolutionLink href={url()} />}</Show>
			<text
				maxWidth="100%"
				wrapMode="none"
				flexShrink={0}
				selectable={false}
				visible={!!graphic() && state.folded()}
				onMouseDown={() => state.setFolded(false)}
			>
				<span
					style={{
						fg: state.selected() ? COLORS.bg : props.dim ? COLORS.dim : COLORS.cyan,
						bg: state.selected() ? COLORS.blue : undefined,
					}}
				>
					{label()}
				</span>
			</text>
			<text fg={COLORS.faint} wrapMode="none" flexShrink={0} selectable={false} visible={!graphic()}>
				╭ mermaid
			</text>
			<box
				flexDirection="column"
				flexShrink={0}
				width="100%"
				border={["left"]}
				borderColor={COLORS.faint}
				paddingLeft={1}
				visible={!graphic() || state.folded()}
			>
				<text fg={props.dim ? COLORS.dim : COLORS.green} maxWidth="100%" wrapMode="word" flexShrink={0}>
					{props.source}
				</text>
			</box>
		</box>
	);
}
