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
import { BoxRenderable, NativeImage, type RenderContext, RGBA, type StyledText, TextRenderable } from "@opentui/core";
import type { DiagramType } from "pele";
import { displaySafe } from "../attachments.js";
import { errorMessage } from "../fsutil.js";
import { cellPixels, type TerminalGeometry } from "../images.js";
import { fullResolutionLink, InlineImage } from "./attachments.js";
import type { CellPixels } from "./latex.js";
import { fileHref } from "./links.js";
import {
	getResvgInitError,
	getSystemFontBuffers,
	initResvg,
	type LoadedFonts,
	type ResvgConstructor,
	unpremultiplyRgbaInPlace,
} from "./resvg.js";
import { COLORS, highlight, isVisible, type Selectable, span, styled } from "./style.js";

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

/** Successfully rasterized Mermaid diagram bitmap and metadata. */
export type RenderedMermaid = {
	/**
	 * Straight-alpha RGBA `NativeImage`.
	 * When obtained via `MermaidCache.get`, owned by the cache (LRU-disposed on eviction and on `MermaidCache.dispose`).
	 */
	readonly image: NativeImage;
	/** Rendered pixel width. */
	readonly width: number;
	/** Rendered pixel height. */
	readonly height: number;
	/** Natural SVG width reported by Pele. */
	readonly svgWidth: number;
	/** Natural SVG height reported by Pele. */
	readonly svgHeight: number;
	/** Diagram type detected by Pele (e.g. `"flowchart"`, `"sequence"`). */
	readonly diagramType: DiagramType;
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
export type RenderedMermaidPng = {
	readonly png: Uint8Array;
	readonly width: number;
	readonly height: number;
	readonly svgWidth: number;
	readonly svgHeight: number;
	readonly diagramType: DiagramType;
};

/** Result of a synchronous `renderMermaidPng` call. */
export type MermaidPngResult =
	| { readonly status: "ok"; readonly diagram: RenderedMermaidPng }
	| { readonly status: "pending" }
	| { readonly status: "error"; readonly error: Error };

/** Result of a synchronous `renderMermaid` / `MermaidCache.get` call. */
export type MermaidRenderResult =
	| { readonly status: "ok"; readonly diagram: RenderedMermaid }
	| { readonly status: "pending" }
	| { readonly status: "error"; readonly error: Error };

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
		const digits = hex[1]!;
		if (digits.length === 3) {
			return [
				parseInt(digits[0]! + digits[0]!, 16),
				parseInt(digits[1]! + digits[1]!, 16),
				parseInt(digits[2]! + digits[2]!, 16),
			];
		}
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

	return {
		bg: rgbToHex(bgRgb),
		fg: rgbToHex(fgRgb),
		muted: rgbToHex(mixRgb(fgRgb, bgRgb, isLight ? 0.52 : 0.58)),
		line: rgbToHex(mixRgb(fgRgb, bgRgb, isLight ? 0.72 : 0.72)),
		surface: rgbToHex(mixRgb(fgRgb, bgRgb, isLight ? 0.05 : 0.09)),
		surfaceAlt: rgbToHex(mixRgb(fgRgb, bgRgb, isLight ? 0.1 : 0.16)),
		border: rgbToHex(mixRgb(fgRgb, bgRgb, isLight ? 0.36 : 0.42)),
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
			const resolved = vars.get(name);
			if (resolved !== undefined) {
				out += resolved;
				changed = true;
			} else if (fallback) {
				out += fallback;
				changed = true;
			} else {
				out += text.slice(idx, end + 1);
			}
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
	const openEnd = svg.indexOf(">");
	if (openEnd !== -1) {
		const header = svg.slice(0, openEnd + 1);
		const styleMatch = /\bstyle="([^"]*)"/.exec(header);
		if (styleMatch) {
			for (const decl of styleMatch[1]!.split(";")) {
				const colon = decl.indexOf(":");
				if (colon === -1) continue;
				const prop = decl.slice(0, colon).trim();
				const val = decl.slice(colon + 1).trim();
				if (prop.startsWith("--") && val) {
					// Preserve theme overrides for `--pele-*` unless the diagram sets an internal `--_*` alias.
					if (prop.startsWith("--_") || !vars.has(prop)) {
						vars.set(prop, val);
					}
				}
			}
		}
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
): { readonly fitMode: "width" | "height"; readonly fitValue: number } {
	const naturalWidth = svgWidth * scale;
	const naturalHeight = svgHeight * scale;
	let fitScale = 1;
	let fitMode: "width" | "height" = "width";
	if (naturalWidth > capWidth) {
		fitScale = capWidth / naturalWidth;
		fitMode = "width";
	}
	if (naturalHeight * fitScale > capHeight) {
		fitScale = capHeight / naturalHeight;
		fitMode = "height";
	}
	const scaledArea = naturalWidth * fitScale * (naturalHeight * fitScale);
	if (scaledArea > maxPixels) {
		fitScale *= Math.sqrt(maxPixels / scaledArea);
	}

	const scaledWidth = naturalWidth * fitScale;
	const scaledHeight = naturalHeight * fitScale;
	let fitValue: number;
	if (fitMode === "height") {
		fitValue = Math.max(1, Math.min(capHeight, Math.floor(scaledHeight)));
		if (Math.ceil((fitValue * svgWidth) / svgHeight) > capWidth) {
			fitMode = "width";
			fitValue = Math.max(1, Math.min(capWidth, Math.floor(scaledWidth)));
		}
	} else {
		const rounded = fitScale < 1 ? Math.floor(scaledWidth) : Math.round(scaledWidth);
		fitValue = Math.max(1, Math.min(capWidth, rounded));
		if (Math.ceil((fitValue * svgHeight) / svgWidth) > capHeight) {
			fitMode = "height";
			fitValue = Math.max(1, Math.min(capHeight, Math.floor(scaledHeight)));
		}
	}
	return { fitMode, fitValue };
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

function rasterizeMermaid(source: string, sizing: ResolvedMermaidSizing): MermaidRenderResult {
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

	let peleResult: ReturnType<PeleModule["render"]>;
	try {
		peleResult = engine.pele.render(trimmed, {
			...(sizing.layoutMaxWidth !== undefined ? { maxWidth: sizing.layoutMaxWidth } : {}),
			padding: 8,
			fontSize: 16,
			limit: MAX_MERMAID_SOURCE_LENGTH,
			outputLimit: MAX_MERMAID_OUTPUT_BYTES,
			maxEdges: MAX_MERMAID_EDGES,
			links: false,
			images: false,
		});
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	}

	const svgWidth = peleResult.width;
	const svgHeight = peleResult.height;
	if (!Number.isFinite(svgWidth) || !Number.isFinite(svgHeight) || svgWidth <= 0 || svgHeight <= 0) {
		return { status: "error", error: new Error("Mermaid produced invalid SVG dimensions") };
	}

	// If the diagram contains text labels and no system fonts are available, fall back to readable source.
	if (peleResult.svg.includes("<text") && engine.fonts.buffers.length === 0) {
		return { status: "error", error: new Error("no system fonts available for Mermaid text rendering") };
	}

	const themedSvg = themeMermaidSvg(peleResult.svg, sizing.theme, {
		...(engine.fonts.sansSerifFamily ? { sansSerif: engine.fonts.sansSerifFamily } : {}),
		...(engine.fonts.monospaceFamily ? { monospace: engine.fonts.monospaceFamily } : {}),
	});

	const { fitMode, fitValue } = computeFitTarget(
		svgWidth,
		svgHeight,
		sizing.scale,
		sizing.capWidth,
		sizing.capHeight,
		MAX_MERMAID_PIXELS,
	);

	let resvg: InstanceType<ResvgConstructor> | undefined;
	let rendered: ReturnType<InstanceType<ResvgConstructor>["render"]> | undefined;
	try {
		resvg = new engine.Resvg(themedSvg, {
			fitTo: { mode: fitMode, value: fitValue },
			font: resvgFontOptions(engine.fonts),
		});
		rendered = resvg.render();
		const width = rendered.width;
		const height = rendered.height;
		if (width <= 0 || height <= 0 || width * height > MAX_MERMAID_PIXELS) {
			return {
				status: "error",
				error: new Error(`rasterized Mermaid ${width}×${height} exceeds safe pixel limits`),
			};
		}
		const pixels = rendered.pixels;
		unpremultiplyRgbaInPlace(pixels);
		let image = NativeImage.fromRgba(pixels, width, height);
		if (width > sizing.capWidth || height > sizing.capHeight) {
			const clampScale = Math.min(sizing.capWidth / width, sizing.capHeight / height);
			const nextWidth = Math.max(1, Math.min(sizing.capWidth, Math.floor(width * clampScale)));
			const nextHeight = Math.max(1, Math.min(sizing.capHeight, Math.floor(height * clampScale)));
			const resized = image.resize({ width: nextWidth, height: nextHeight, kernel: "area" });
			image.dispose();
			image = resized;
		}
		return {
			status: "ok",
			diagram: {
				image,
				width: image.width,
				height: image.height,
				svgWidth,
				svgHeight,
				diagramType: peleResult.type,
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

	const scale = options.scale ?? MERMAID_EXPORT_SCALE;
	if (!Number.isFinite(scale) || scale <= 0) {
		return { status: "error", error: new Error("invalid export scale") };
	}
	const padding = options.padding ?? MERMAID_EXPORT_PADDING;
	if (!Number.isFinite(padding) || padding < 0) {
		return { status: "error", error: new Error("invalid export padding") };
	}

	const theme = resolveMermaidTheme(options.theme, false);

	let peleResult: ReturnType<PeleModule["render"]>;
	try {
		peleResult = engine.pele.render(trimmed, {
			padding,
			fontSize: 16,
			limit: MAX_MERMAID_SOURCE_LENGTH,
			outputLimit: MAX_MERMAID_OUTPUT_BYTES,
			maxEdges: MAX_MERMAID_EDGES,
			links: false,
			images: false,
		});
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	}

	const svgWidth = peleResult.width;
	const svgHeight = peleResult.height;
	if (!Number.isFinite(svgWidth) || !Number.isFinite(svgHeight) || svgWidth <= 0 || svgHeight <= 0) {
		return { status: "error", error: new Error("Mermaid produced invalid SVG dimensions") };
	}

	if (peleResult.svg.includes("<text") && engine.fonts.buffers.length === 0) {
		return { status: "error", error: new Error("no system fonts available for Mermaid text rendering") };
	}

	const themedSvg = themeMermaidSvg(peleResult.svg, theme, {
		...(engine.fonts.sansSerifFamily ? { sansSerif: engine.fonts.sansSerifFamily } : {}),
		...(engine.fonts.monospaceFamily ? { monospace: engine.fonts.monospaceFamily } : {}),
	});

	const { fitMode, fitValue } = computeFitTarget(
		svgWidth,
		svgHeight,
		scale,
		MAX_MERMAID_EXPORT_WIDTH_PX,
		MAX_MERMAID_EXPORT_HEIGHT_PX,
		MAX_MERMAID_EXPORT_PIXELS,
	);

	let resvg: InstanceType<ResvgConstructor> | undefined;
	let rendered: ReturnType<InstanceType<ResvgConstructor>["render"]> | undefined;
	try {
		resvg = new engine.Resvg(themedSvg, {
			background: theme.bg,
			fitTo: { mode: fitMode, value: fitValue },
			font: resvgFontOptions(engine.fonts),
		});
		rendered = resvg.render();
		const width = rendered.width;
		const height = rendered.height;
		if (width <= 0 || height <= 0 || width * height > MAX_MERMAID_EXPORT_PIXELS) {
			return {
				status: "error",
				error: new Error(`rasterized Mermaid PNG ${width}×${height} exceeds safe pixel limits`),
			};
		}
		const png = rendered.asPng();
		return {
			status: "ok",
			diagram: {
				png,
				width,
				height,
				svgWidth,
				svgHeight,
				diagramType: peleResult.type,
			},
		};
	} catch (error) {
		return { status: "error", error: error instanceof Error ? error : new Error(errorMessage(error)) };
	} finally {
		rendered?.free();
		resvg?.free();
	}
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

type CacheEntry =
	| { readonly status: "ok"; readonly diagram: RenderedMermaid }
	| { readonly status: "error"; readonly error: Error };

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
		let unsub: (() => void) | undefined;
		const wrapped = (): void => {
			if (unsub) this.#unsubs.delete(unsub);
			listener();
		};
		unsub = onMermaidEngineReady(wrapped);
		this.#unsubs.add(unsub);
		return () => {
			if (unsub) {
				this.#unsubs.delete(unsub);
				unsub();
			}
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
		if (!engine) {
			const failure = initFailure ?? getResvgInitError();
			if (failure) return { status: "error", error: failure };
			void initMermaidEngine().catch(() => {});
			return { status: "pending" };
		}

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

// --- TUI Renderable ---

function renderStateKey(
	cell: CellPixels | undefined,
	cache: MermaidCache | undefined,
	width: number,
	dim: boolean,
): string {
	const cw = cell ? Math.round(cell.width * 100) : 0;
	const ch = cell ? Math.round(cell.height * 100) : 0;
	const ready = cache?.ready ? 1 : 0;
	const theme = cache?.themeKey ?? "";
	return `${cw}:${ch}:${ready}:${dim ? 1 : 0}:${theme}:${width}`;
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
	/** Open the full-resolution rendered diagram (like Markdown links) when clicked. */
	readonly openLink?: (href: string) => void;
};

/**
 * Selectable Mermaid diagram block:
 * - Renders inline Kitty graphics via Pele + resvg when terminal pixel resolution and engine are ready.
 * - Clicking the graphic opens a full-resolution PNG via `openLink`.
 * - `z` / `Space` folds the graphic to a clickable header chip plus the selectable/copyable raw Mermaid source.
 * - Falls back seamlessly to a selectable/copyable `mermaid` code block on unsupported terminals, errors, or pending init.
 */
export class MarkdownMermaid extends BoxRenderable implements Selectable {
	readonly name = "mermaid";
	readonly source: string;
	readonly #cache: MermaidCache | undefined;
	readonly #indent: number;
	readonly #dim: boolean;
	readonly #onChange: (() => void) | undefined;
	readonly #openLink: ((href: string) => void) | undefined;
	readonly #foldedLine: TextRenderable;
	readonly #fallbackHeader: TextRenderable;
	readonly #sourceBody: BoxRenderable;
	readonly #preview: string;
	#diagramType: string | undefined;
	#foldedText = "";
	#foldedContent: StyledText;
	#image: InlineImage | undefined;
	#link: TextRenderable | undefined;
	#exportTheme: MermaidTheme | undefined;
	#sourceImage: NativeImage | undefined;
	#sourceDims: { readonly width: number; readonly height: number } | undefined;
	#width: number;
	#hasGraphic = false;
	#folded = false;
	#selected = false;
	#stateKey = "";
	#unsubReady: (() => void) | undefined;

	constructor(ctx: RenderContext, options: MarkdownMermaidOptions) {
		const indent = options.indent ?? 0;
		const width = Math.max(1, options.width);
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			maxWidth: width,
			width: "100%",
			alignSelf: "flex-start",
			...(indent ? { paddingLeft: indent } : {}),
			...(options.marginTop ? { marginTop: options.marginTop } : {}),
		});
		this.source = options.source;
		this.#cache = options.cache;
		this.#indent = indent;
		this.#dim = options.dim === true;
		this.#onChange = options.onChange;
		this.#openLink = options.openLink;
		this.#width = width;

		const firstLine =
			this.source
				.split("\n")
				.map(line => line.trim())
				.find(Boolean) ?? "mermaid";
		this.#preview = displaySafe(firstLine, 72) || "mermaid";
		this.#foldedText = `[◇ ${this.#preview} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, this.#dim ? "dim" : "cyan")]);

		this.#foldedLine = new TextRenderable(ctx, {
			content: this.#foldedContent,
			maxWidth: "100%",
			wrapMode: "none",
			flexShrink: 0,
			selectable: false,
			visible: false,
			onMouseDown: () => this.setFolded(false),
		});

		this.#fallbackHeader = new TextRenderable(ctx, {
			content: styled([span("╭ mermaid", "faint")]),
			wrapMode: "none",
			flexShrink: 0,
			selectable: false,
			visible: true,
		});

		this.#sourceBody = new BoxRenderable(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			width: "100%",
			border: ["left"],
			borderColor: COLORS.faint,
			paddingLeft: 1,
			visible: true,
		});
		this.#sourceBody.add(
			new TextRenderable(ctx, {
				content: styled([span(this.source, this.#dim ? "dim" : "green")]),
				maxWidth: "100%",
				wrapMode: "word",
				flexShrink: 0,
			}),
		);

		this.add(this.#foldedLine);
		this.add(this.#fallbackHeader);
		this.add(this.#sourceBody);

		// Re-check cell resolution / engine readiness / theme before painting so async upgrades take effect.
		this.renderBefore = () => {
			this.#syncIfNeeded();
		};

		this.#refresh();
	}

	get folded(): boolean {
		return this.#folded;
	}

	/** Whether Kitty graphics are currently active (enabling folding between diagram and source). */
	get foldable(): boolean {
		return this.#hasGraphic;
	}

	/** Detected Mermaid diagram type when rendered, else `undefined`. */
	get diagramType(): string | undefined {
		return this.#diagramType;
	}

	canSelect(): boolean {
		return this.#hasGraphic && isVisible(this);
	}

	/** Refit to a new container inner width (cells) and upgrade from raw fallback if graphics are now ready. */
	refit(width: number): void {
		const next = Math.max(1, width);
		this.#width = next;
		this.maxWidth = next;
		this.#refresh();
	}

	setFolded(value: boolean): void {
		if (!this.#hasGraphic || value === this.#folded) return;
		this.#folded = value;
		this.#show();
	}

	toggle(): void {
		this.setFolded(!this.#folded);
	}

	setSelected(value: boolean): void {
		if (this.#selected === value) return;
		this.#selected = value;
		this.#paintSelection();
	}

	#updateFoldedLabel(diagramType?: string): void {
		this.#diagramType = diagramType;
		const prefix = diagramType ? `${diagramType} · ` : "";
		this.#foldedText = `[◇ ${prefix}${this.#preview} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, this.#dim ? "dim" : "cyan")]);
	}

	#syncIfNeeded(): void {
		if (this.isDestroyed) return;
		const cell = mermaidCellPixels(this._ctx);
		const key = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		if (key !== this.#stateKey) this.#refresh();
	}

	#subscribeReady(): void {
		if (!this.#cache || this.#cache.ready || this.#unsubReady) return;
		this.#unsubReady = this.#cache.onReady(() => {
			this.#unsubReady = undefined;
			if (!this.isDestroyed) this.refit(this.#width);
		});
	}

	#refresh(): void {
		const cell = mermaidCellPixels(this._ctx);
		this.#stateKey = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		const maxCols = Math.max(1, this.#width - this.#indent);
		const wasGraphic = this.#hasGraphic;

		let rendered: RenderedMermaid | undefined;
		if (cell && this.#cache) {
			const res = this.#cache.get(this.source, {
				cell,
				maxCols,
				dim: this.#dim,
			});
			if (res.status === "ok") {
				rendered = res.diagram;
			} else if (res.status === "pending") {
				this.#subscribeReady();
			}
		}

		if (rendered) {
			this.#hasGraphic = true;
			this.#sourceDims = { width: rendered.width, height: rendered.height };
			if (this.#diagramType !== rendered.diagramType) {
				this.#updateFoldedLabel(rendered.diagramType);
			}
			if (!this.#image) {
				this.#sourceImage = rendered.image;
				const img = new InlineImage(
					this._ctx,
					{
						source: rendered.image,
						width: 1,
						height: 1,
						protocol: "kitty",
						fit: "fill",
						flexShrink: 0,
						onMouseDown: event => {
							if (event.button !== 0 || event.modifiers.ctrl) return;
							event.preventDefault();
							event.stopPropagation();
							this.openImage();
						},
						onLoad: () => {
							if (!this.isDestroyed && this.#image === img && this.#sourceDims) {
								img.refit(this.#sourceDims, Math.max(1, this.#width - this.#indent));
							}
						},
					},
					false,
				);
				this.#image = img;
				this.insertBefore(img, this.#foldedLine);
			} else if (this.#sourceImage !== rendered.image) {
				this.#sourceImage = rendered.image;
				this.#image.source = rendered.image;
			}
			this.#image.refit(this.#sourceDims, maxCols);
			// The export is independent of terminal size. Cache even a failed attempt across refits.
			if (this.#cache && this.#exportTheme !== this.#cache.theme) {
				this.#exportTheme = this.#cache.theme;
				this.#link?.destroy();
				const exported = exportMermaidPng(this.source, { theme: this.#exportTheme });
				this.#link = exported ? fullResolutionLink(this._ctx, fileHref(exported)) : undefined;
				if (this.#link) this.insertBefore(this.#link, this.#foldedLine);
			}
		} else {
			this.#hasGraphic = false;
		}

		this.#show();
		if (wasGraphic !== this.#hasGraphic) this.#onChange?.();
	}

	openImage(): void {
		if (!this.#openLink) return;
		const exported = exportMermaidPng(this.source, this.#cache ? { theme: this.#cache.theme } : {});
		if (exported) this.#openLink(fileHref(exported));
	}

	#show(): void {
		const expanded = this.#hasGraphic && !this.#folded;
		if (this.#image) this.#image.visible = expanded;
		if (this.#link) this.#link.visible = expanded;
		this.#foldedLine.visible = this.#hasGraphic && this.#folded;
		this.#fallbackHeader.visible = !this.#hasGraphic;
		// Keep the selectable/copyable Mermaid source visible both in fallback mode and when folded.
		this.#sourceBody.visible = !this.#hasGraphic || this.#folded;
		this.#paintSelection();
		this.requestRender();
	}

	#paintSelection(): void {
		this.#foldedLine.content =
			this.#selected && this.#hasGraphic && this.#folded ? highlight(this.#foldedText) : this.#foldedContent;
	}

	protected override destroySelf(): void {
		this.#unsubReady?.();
		this.#unsubReady = undefined;
		this.#sourceImage = undefined;
		super.destroySelf();
	}
}
