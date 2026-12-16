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
import { type NativeImage, RGBA } from "@opentui/core";
import { createMemo, Show } from "solid-js";
import type { DiagramType } from "pele";
import { displaySafe } from "../attachments.ts";
import { attempt, Effect, fromPromise, Result } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { cellPixels, type TerminalGeometry } from "../images.ts";
import {
	createGraphic,
	FoldedImage,
	type GraphicOptions,
	type FoldableView,
	FullResolutionLink,
	InlineImage,
} from "./attachments.tsx";
import { fileHref } from "./links.tsx";
import {
	getResvgInitError,
	getSystemFontBuffers,
	initResvg,
	type LoadedFonts,
	lazyEngine,
	previewBounds,
	PreviewCache,
	type PreviewOptions,
	type CellPixels,
	rasterizeSvg,
} from "./resvg.ts";
import { COLORS } from "./style.ts";

/** Default bounded LRU capacity of `MermaidCache`. */
export const MERMAID_CACHE_MAX = 32;
/** Maximum Mermaid source length accepted for rendering (bytes/chars). */
export const MAX_MERMAID_SOURCE_LENGTH = 32_768;
const MAX_MERMAID_OUTPUT_BYTES = 512_000;
const MAX_MERMAID_EDGES = 1000;
const MERMAID_EXPORT_SCALE = 2;
const MERMAID_EXPORT_PADDING = 24;
const MAX_MERMAID_EXPORT_WIDTH_PX = 4096;
const MAX_MERMAID_EXPORT_HEIGHT_PX = 4096;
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
export type MermaidRenderOptions = PreviewOptions & {
	/** Explicit theme or theme inputs; defaults to dark Pirex palette. */
	readonly theme?: MermaidTheme | MermaidThemeInput;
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

const loader = lazyEngine(() =>
	Effect.gen(function* () {
		const [pele, Resvg] = yield* Effect.all([fromPromise(() => import("pele")), initResvg()], {
			concurrency: "unbounded",
		});
		return { pele, Resvg, fonts: getSystemFontBuffers() };
	}),
);
export const { ready: isMermaidEngineReady, onReady: onMermaidEngineReady, ensure: initMermaidEngine } = loader;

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
	const bounds = previewBounds(options);
	if (bounds instanceof Error) return bounds;
	const scale = options.cell ? Math.max(1, Math.min(2.5, (options.cell.height * 0.75) / 16)) : 1;
	const explicit = options.maxWidthPx !== undefined || (options.maxCols !== undefined && options.cell);
	const layoutMaxWidth = explicit ? Math.max(160, Math.floor(bounds.capWidth / scale)) : undefined;
	return { theme, themeKey: themeFingerprint(theme), scale, layoutMaxWidth, ...bounds };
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
): DiagramResult<RenderedMermaid | RenderedMermaidPng> {
	const engine = loader.current();
	if (!engine) return loader.pending(loader.error() ?? getResvgInitError());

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
	const rendered = attempt(() => {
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
		const { fonts } = engine;
		if (svg.includes("<text") && !fonts.buffers.length) {
			throw new Error("no system fonts available for Mermaid text rendering");
		}
		const themed = themeMermaidSvg(svg, theme, {
			...(fonts.sansSerifFamily ? { sansSerif: fonts.sansSerifFamily } : {}),
			...(fonts.monospaceFamily ? { monospace: fonts.monospaceFamily } : {}),
		});
		const result = rasterizeSvg(
			engine.Resvg,
			themed,
			{
				name: png ? "Mermaid PNG" : "Mermaid",
				width: svgWidth,
				height: svgHeight,
				scale,
				capWidth,
				capHeight,
				font: resvgFontOptions(fonts),
			},
			png ? theme.bg : undefined,
		);
		return { status: "ok" as const, diagram: { svgWidth, svgHeight, diagramType, ...result } };
	});
	return Result.getOrElse(rendered, error => ({
		status: "error" as const,
		error: error instanceof Error ? error : new Error(errorMessage(error)),
	}));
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
		attempt(() => fs.rmSync(dir, { recursive: true, force: true }));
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
	const dir = Result.getOrUndefined(attempt(getMermaidExportDir));
	if (!dir) return undefined;
	const target = path.join(dir, `mermaid-${hash}.png`);
	const cached = attempt(() => fs.statSync(target).size);
	if (Result.isSuccess(cached) && cached.success > 0) return target;
	const result = renderMermaidPng(source, { ...options, theme, scale, padding });
	if (result.status !== "ok") return undefined;
	const tmpFile = path.join(dir, `.mermaid-${hash}-${process.pid}-${Date.now()}.tmp`);
	const written = attempt(() => {
		fs.writeFileSync(tmpFile, result.diagram.png, { mode: 0o600 });
		fs.renameSync(tmpFile, target);
	});
	if (Result.isSuccess(written)) return target;
	attempt(() => fs.unlinkSync(tmpFile));
	return undefined;
}

// --- Bounded LRU Cache ---

/**
 * Bounded LRU cache of rasterized Mermaid diagrams keyed by source, theme, scale, and pixel bounds.
 * Least recently used entries have their `NativeImage` disposed on eviction; `dispose()` releases every entry.
 */
export class MermaidCache extends PreviewCache<MermaidRenderResult> {
	#theme: MermaidTheme;

	constructor(max = MERMAID_CACHE_MAX, theme?: MermaidTheme | MermaidThemeInput) {
		super(max, loader, result => {
			if (result.status === "ok") result.diagram.image.dispose();
		});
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

	/**
	 * Look up or rasterize a Mermaid diagram.
	 * Returns `{ status: "pending" }` (and kicks off lazy init) before the engine is ready.
	 */
	get(source: string, options: MermaidRenderOptions = {}): MermaidRenderResult {
		const effectiveOptions: MermaidRenderOptions =
			options.theme === undefined ? { ...options, theme: this.#theme } : options;
		const sizing = resolveSizing(effectiveOptions);
		if (sizing instanceof Error) return { status: "error", error: sizing };
		if (!this.ready) return rasterizeMermaid(source, sizing);

		const key = `${sizing.themeKey}\0${Math.round(sizing.scale * 100)}\0${sizing.capWidth}\0${sizing.capHeight}\0${source.trim()}`;
		return this.lookup(key, () => rasterizeMermaid(source, sizing));
	}
}

export type MarkdownMermaidOptions = GraphicOptions & {
	/** Raw Mermaid diagram source (without outer ```mermaid fence delimiters). */
	readonly source: string;
	/** Shared LRU Mermaid cache; when omitted, renders selectable raw Mermaid source fallback. */
	readonly cache?: MermaidCache;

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
	const { state, graphic, maxCols, revision } = createGraphic(
		props,
		() => props.cache?.themeKey,
		(cell, maxCols) => {
			const next = props.cache?.get(props.source, { cell, maxCols, dim: props.dim ?? false });
			return next?.status === "ok" ? next.diagram : next?.status === "pending" ? "pending" : undefined;
		},
	);
	const exportTheme = createMemo(() => {
		revision();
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
		return `◇ ${type ? `${type} · ` : ""}${preview}`;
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
			<FoldedImage state={state} label={label()} dim={props.dim ?? false} selectable={false} />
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
