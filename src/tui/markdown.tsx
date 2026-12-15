import type { MathCache } from "./latex.js";
import { MarkdownMath, MathText, type MarkdownMathView, type MathTextChunk, type MathTextRenderable } from "./math.js";
import { MarkdownMermaid, type MarkdownMermaidView, type MermaidCache } from "./mermaid.js";
import os from "node:os";
import path from "node:path";
import {
	type BoxRenderable,
	type CodeRenderable,
	MAX_LINK_URL_BYTES,
	MarkdownRenderable,
	type MarkdownBlock as NativeMarkdownBlock,
	type MarkdownInlineSpan,
	type RenderContext,
	type StyleDefinitionInput,
	SyntaxStyle,
	TextAttributes,
	TextRenderable,
	TextTableRenderable,
	TreeSitterClient,
	Yoga,
	infoStringToFiletype,
} from "@opentui/core";
import { useRenderer, type JSX } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import stringWidth from "string-width";
import { MarkdownImage, type MarkdownImageView, type ResolvedMarkdownImage } from "./attachments.js";
import { type ChunkLink, linksIn, linksInChunks, type TranscriptLink } from "./links.js";
import { Spans } from "./rich-text.js";
import { COLORS, type ColorName, span, type Span } from "./style.js";
import { MarkdownTable, type ScrollableTable } from "./tables.js";

// Control characters (except tab and newline) and the bidi controls that can make text display as something else.
export const clean = (text: string): string =>
	text
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

export type MarkdownTableBlock = {
	readonly kind: "table";
	readonly header: Span[];
	readonly body: Span[];
	readonly width: number;
	readonly rows: number;
	readonly gapBefore: number;
};

export type MarkdownImageRef = {
	readonly view: MarkdownImageView;
	readonly indent: number;
};

export type RenderMarkdownOptions = {
	readonly math?: MathCache | undefined;
	readonly mermaid?: MermaidCache | undefined;
	readonly width: number;
	readonly dim?: boolean | undefined;
	readonly resolveImage?: MarkdownImageResolver | undefined;
	readonly openLink?: ((href: string) => void) | undefined;
	readonly onChange?: (() => void) | undefined;
};

type MarkdownImageResolver = (image: {
	readonly alt: string;
	readonly href: string;
}) => ResolvedMarkdownImage | undefined;

type MarkdownItem = TranscriptLink | ScrollableTable | MarkdownImageView | MarkdownMathView | MarkdownMermaidView;

export type RenderedMarkdown = {
	readonly math: { view: MarkdownMathView | MathTextRenderable; indent: number }[];
	readonly mermaid: { view: MarkdownMermaidView; indent: number }[];
	readonly root: BoxRenderable;
	readonly items: MarkdownItem[];
	readonly tables: ScrollableTable[];
	readonly images: MarkdownImageRef[];
	readonly codeBlocks: CodeRenderable[];
	readonly plainText: string;
};

/** Allow only safe http(s), mailto, and local file URLs within OpenTUI's hyperlink byte limit. */
export function safeLinkUrl(href: string): URL | undefined {
	if (href.startsWith("//") || /[\t\n\\]/.test(href)) return undefined;
	const url = URL.parse(href, href.startsWith("/") ? "file:///" : undefined);
	if (!url || !["https:", "http:", "mailto:", "file:"].includes(url.protocol)) return undefined;
	if ((url.protocol === "file:" && url.host) || Buffer.byteLength(url.href) > MAX_LINK_URL_BYTES) return undefined;
	return url;
}

/** Short display label for bare URLs, autolinks, and empty-label links. */
export function compactLinkLabel(url: URL): string {
	const leaf = url.pathname.split("/").filter(Boolean).at(-1);
	const label =
		url.protocol === "mailto:"
			? `email · ${url.pathname.split("@").at(-1)}`
			: url.host
				? url.host.replace(/^www\./i, "") + (leaf ? "/" + leaf : "")
				: leaf || "file";
	const chars = [...label];
	return chars.length > 44 ? chars.slice(0, 43).join("") + "…" : label;
}

function markdownStyleDefinitions(options?: { dim?: boolean; quote?: boolean }): Record<string, StyleDefinitionInput> {
	const dim = options?.dim === true;
	const baseFg = dim || options?.quote ? COLORS.dim : COLORS.text;
	const headingPrimary = dim ? COLORS.dim : COLORS.blue;
	const headingSecondary = dim ? COLORS.dim : COLORS.cyan;
	const codeFg = dim ? COLORS.dim : COLORS.cyan;
	const codeBlockFg = dim ? COLORS.dim : COLORS.green;
	const linkFg = dim ? COLORS.dim : COLORS.blue;
	const listFg = dim ? COLORS.dim : COLORS.cyan;
	const faintFg = COLORS.faint;

	return {
		default: { fg: baseFg },
		"markup.heading": { bold: true },
		"markup.heading.1": { fg: headingPrimary, bold: true },
		"markup.heading.2": { fg: headingPrimary, bold: true },
		"markup.heading.3": { fg: headingSecondary, bold: true },
		"markup.heading.4": { fg: headingSecondary, bold: true },
		"markup.heading.5": { fg: headingSecondary, bold: true },
		"markup.heading.6": { fg: headingSecondary, bold: true },
		"markup.strong": { bold: true },
		"markup.italic": { italic: true },
		"markup.strikethrough": { strikethrough: true },
		"markup.underline": { underline: true },
		"markup.raw": { fg: codeFg },
		"markup.raw.block": { fg: codeBlockFg },
		"markup.link": { fg: linkFg },
		"markup.link.label": { fg: linkFg, underline: true },
		"markup.link.url": { fg: faintFg },
		"markup.list": { fg: listFg },
		"markup.list.checked": { fg: dim ? COLORS.dim : COLORS.green },
		"markup.list.unchecked": { fg: listFg },
		"markup.quote": { fg: COLORS.dim },
		conceal: { fg: faintFg },

		// Tree-sitter syntax scopes (JS, TS, TSX, Zig, Markdown, etc.)
		keyword: { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.return": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.operator": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.function": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.conditional": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.conditional.ternary": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.coroutine": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.directive": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.exception": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.import": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.modifier": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.repeat": { fg: dim ? COLORS.dim : COLORS.magenta },
		"keyword.type": { fg: dim ? COLORS.dim : COLORS.magenta },
		string: { fg: dim ? COLORS.dim : COLORS.green },
		"string.escape": { fg: dim ? COLORS.dim : COLORS.cyan },
		"string.regexp": { fg: dim ? COLORS.dim : COLORS.yellow },
		"string.special": { fg: dim ? COLORS.dim : COLORS.cyan },
		"string.special.url": { fg: linkFg, underline: true },
		character: { fg: dim ? COLORS.dim : COLORS.green },
		"character.special": { fg: dim ? COLORS.dim : COLORS.cyan },
		comment: { fg: faintFg, italic: true },
		"comment.documentation": { fg: COLORS.dim, italic: true },
		function: { fg: dim ? COLORS.dim : COLORS.blue },
		"function.call": { fg: dim ? COLORS.dim : COLORS.blue },
		"function.method": { fg: dim ? COLORS.dim : COLORS.blue },
		"function.method.call": { fg: dim ? COLORS.dim : COLORS.blue },
		"function.builtin": { fg: dim ? COLORS.dim : COLORS.cyan },
		constructor: { fg: dim ? COLORS.dim : COLORS.yellow },
		type: { fg: dim ? COLORS.dim : COLORS.yellow },
		"type.builtin": { fg: dim ? COLORS.dim : COLORS.cyan },
		number: { fg: dim ? COLORS.dim : COLORS.yellow },
		"number.float": { fg: dim ? COLORS.dim : COLORS.yellow },
		boolean: { fg: dim ? COLORS.dim : COLORS.yellow },
		constant: { fg: dim ? COLORS.dim : COLORS.yellow },
		"constant.builtin": { fg: dim ? COLORS.dim : COLORS.yellow },
		operator: { fg: dim ? COLORS.dim : COLORS.cyan },
		variable: { fg: baseFg },
		"variable.builtin": { fg: dim ? COLORS.dim : COLORS.red },
		"variable.parameter": { fg: baseFg, italic: true },
		"variable.member": { fg: dim ? COLORS.dim : COLORS.cyan },
		property: { fg: dim ? COLORS.dim : COLORS.cyan },
		module: { fg: dim ? COLORS.dim : COLORS.yellow },
		"module.builtin": { fg: dim ? COLORS.dim : COLORS.cyan },
		label: { fg: dim ? COLORS.dim : COLORS.blue },
		tag: { fg: dim ? COLORS.dim : COLORS.red },
		"tag.builtin": { fg: dim ? COLORS.dim : COLORS.red },
		"tag.attribute": { fg: dim ? COLORS.dim : COLORS.yellow },
		"tag.delimiter": { fg: faintFg },
		attribute: { fg: dim ? COLORS.dim : COLORS.yellow },
		punctuation: { fg: COLORS.dim },
		"punctuation.bracket": { fg: COLORS.dim },
		"punctuation.delimiter": { fg: COLORS.dim },
		"punctuation.special": { fg: dim ? COLORS.dim : COLORS.cyan },
	};
}

/** Create a SyntaxStyle configured with Pirex's ANSI palette for Markdown and Tree-sitter scopes. */
export function createMarkdownSyntaxStyle(ctx: RenderContext, options?: { dim?: boolean }): SyntaxStyle {
	return SyntaxStyle.fromStyles(markdownStyleDefinitions(options), ctx.nativeScene);
}

export type MarkdownResources = {
	readonly style: SyntaxStyle;
	readonly dimStyle: SyntaxStyle;
	readonly quoteStyle: SyntaxStyle;
	readonly treeSitterClient: TreeSitterClient;
	dispose(): Promise<void>;
};

const resourcesByContext = new WeakMap<RenderContext, MarkdownResources>();

function treeSitterDataPath(): string {
	// Tree-sitter's worker creates empty cache dirs under dataPath; bundled WASM grammars load from @opentui/core assets.
	const uid = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
	return path.join(os.tmpdir(), `pirex-opentui${uid}`);
}

/** Shared per-renderer SyntaxStyles and lazily-started TreeSitterClient, torn down automatically on renderer destroy. */
export function getMarkdownResources(ctx: RenderContext): MarkdownResources {
	const existing = resourcesByContext.get(ctx);
	if (existing) return existing;

	const style = SyntaxStyle.fromStyles(markdownStyleDefinitions(), ctx.nativeScene);
	const dimStyle = SyntaxStyle.fromStyles(markdownStyleDefinitions({ dim: true }), ctx.nativeScene);
	const quoteStyle = SyntaxStyle.fromStyles(markdownStyleDefinitions({ quote: true }), ctx.nativeScene);
	// Lazy worker startup avoids spawning a worker thread for sessions or tests without highlighted code blocks.
	const treeSitterClient = new TreeSitterClient({ dataPath: treeSitterDataPath() }, { autoStartWorker: false });

	let disposed = false;
	let disposePromise: Promise<void> | undefined;
	const originalHighlightOnce = treeSitterClient.highlightOnce.bind(treeSitterClient);
	treeSitterClient.highlightOnce = async (content, filetype) => {
		if (disposed) return { highlights: [] };
		try {
			const result = await originalHighlightOnce(content, filetype);
			if (disposed) return { highlights: [] };
			return result;
		} catch (error) {
			if (disposed) return { highlights: [] };
			throw error;
		}
	};

	const dispose = (): Promise<void> => {
		if (disposePromise) return disposePromise;
		disposed = true;
		resourcesByContext.delete(ctx);
		for (const s of [style, dimStyle, quoteStyle]) {
			try {
				s.destroy();
			} catch {}
		}
		disposePromise = treeSitterClient.destroy().catch(() => {});
		return disposePromise;
	};

	ctx.once("destroy", () => {
		void dispose();
	});

	const resources: MarkdownResources = {
		style,
		dimStyle,
		quoteStyle,
		treeSitterClient,
		dispose,
	};
	resourcesByContext.set(ctx, resources);
	return resources;
}

/** Explicitly dispose shared Markdown resources for `ctx` and wait for any Tree-sitter worker to terminate. */
export async function destroyMarkdownResources(ctx: RenderContext): Promise<void> {
	const existing = resourcesByContext.get(ctx);
	if (existing) await existing.dispose();
}

// --- Lightweight CommonMark inline scanner for link boundaries, unresolved images, and inline local images ---

const ASCII_PUNCT = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function skipCodeSpan(src: string, start: number): number {
	let ticks = 0;
	while (src[start + ticks] === "`") ticks++;
	let i = start + ticks;
	while (i < src.length) {
		if (src[i] === "`") {
			let run = 0;
			while (src[i + run] === "`") run++;
			if (run === ticks) return i + run;
			i += run;
			continue;
		}
		i++;
	}
	return start + ticks;
}

function readBracketed(src: string, open: number): { inner: string; end: number } | undefined {
	if (src[open] !== "[") return undefined;
	let depth = 0;
	let i = open;
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.test(src[i + 1]!)) {
			i += 2;
			continue;
		}
		if (ch === "`") {
			i = skipCodeSpan(src, i);
			continue;
		}
		if (ch === "[") depth++;
		else if (ch === "]") {
			depth--;
			if (depth === 0) return { inner: src.slice(open + 1, i), end: i + 1 };
		}
		i++;
	}
	return undefined;
}

function unescapeMarkdown(text: string): string {
	return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

function readParenDest(src: string, open: number): { href: string; end: number } | undefined {
	if (src[open] !== "(") return undefined;
	let i = open + 1;
	while (i < src.length && /[ \t\n]/.test(src[i]!)) i++;
	if (i >= src.length) return undefined;
	let href = "";
	if (src[i] === "<") {
		i++;
		const start = i;
		while (i < src.length && src[i] !== ">" && src[i] !== "\n") {
			if (src[i] === "\\" && i + 1 < src.length) {
				i += 2;
				continue;
			}
			i++;
		}
		if (src[i] !== ">") return undefined;
		href = unescapeMarkdown(src.slice(start, i));
		i++;
	} else {
		const start = i;
		let parens = 0;
		while (i < src.length) {
			const ch = src[i]!;
			if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.test(src[i + 1]!)) {
				i += 2;
				continue;
			}
			if (/[ \t\n]/.test(ch)) break;
			if (ch === "(") parens++;
			else if (ch === ")") {
				if (parens === 0) break;
				parens--;
			}
			i++;
		}
		href = unescapeMarkdown(src.slice(start, i));
	}
	while (i < src.length && /[ \t\n]/.test(src[i]!)) i++;
	// Optional link/image title: "...", '...', or (...)
	if (i < src.length && (src[i] === '"' || src[i] === "'" || src[i] === "(")) {
		const close = src[i] === "(" ? ")" : src[i]!;
		i++;
		while (i < src.length && src[i] !== close) {
			if (src[i] === "\\" && i + 1 < src.length) {
				i += 2;
				continue;
			}
			i++;
		}
		if (src[i] !== close) return undefined;
		i++;
		while (i < src.length && /[ \t\n]/.test(src[i]!)) i++;
	}
	if (src[i] !== ")") return undefined;
	return { href, end: i + 1 };
}

function stripInlineSyntax(raw: string): string {
	let out = "";
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i]!;
		if (ch === "\\" && i + 1 < raw.length && ASCII_PUNCT.test(raw[i + 1]!)) {
			out += raw[i + 1]!;
			i += 2;
			continue;
		}
		if (ch === "`") {
			let ticks = 0;
			while (raw[i + ticks] === "`") ticks++;
			const end = skipCodeSpan(raw, i);
			if (end > i + ticks) {
				let inner = raw.slice(i + ticks, end - ticks);
				if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0) {
					inner = inner.slice(1, -1);
				}
				out += inner;
				i = end;
				continue;
			}
			out += raw.slice(i, i + ticks);
			i += ticks;
			continue;
		}
		if (ch === "*" || ch === "_" || ch === "~") {
			i++;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

type InlineToken =
	| {
			readonly kind: "image";
			readonly start: number;
			readonly end: number;
			readonly alt: string;
			readonly href: string | undefined;
	  }
	| {
			readonly kind: "linked-image";
			readonly start: number;
			readonly end: number;
			readonly alt: string;
			readonly imgHref: string;
			readonly linkHref: string | undefined;
	  }
	| {
			readonly kind: "link";
			readonly start: number;
			readonly end: number;
			readonly plainLabel: string;
			readonly href: string | undefined;
	  };

function parseSingleImage(raw: string): { alt: string; href: string } | undefined {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("![")) return undefined;
	const bracket = readBracketed(trimmed, 1);
	if (!bracket || trimmed[bracket.end] !== "(") return undefined;
	const dest = readParenDest(trimmed, bracket.end);
	if (!dest || dest.end !== trimmed.length) return undefined;
	return { alt: stripInlineSyntax(bracket.inner), href: dest.href };
}

function scanInlineTokens(src: string): InlineToken[] {
	const tokens: InlineToken[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.test(src[i + 1]!)) {
			i += 2;
			continue;
		}
		if (ch === "`") {
			i = skipCodeSpan(src, i);
			continue;
		}
		if (ch === "<") {
			const close = src.indexOf(">", i + 1);
			if (close > i + 1 && !/[ \t\n<]/.test(src.slice(i + 1, close))) {
				i = close + 1;
				continue;
			}
		}
		if (ch === "!" && src[i + 1] === "[") {
			const bracket = readBracketed(src, i + 1);
			if (bracket) {
				if (src[bracket.end] === "(") {
					const dest = readParenDest(src, bracket.end);
					if (dest) {
						tokens.push({
							kind: "image",
							start: i,
							end: dest.end,
							alt: stripInlineSyntax(bracket.inner),
							href: dest.href,
						});
						i = dest.end;
						continue;
					}
				} else if (src[bracket.end] === "[") {
					const ref = readBracketed(src, bracket.end);
					if (ref) {
						tokens.push({
							kind: "image",
							start: i,
							end: ref.end,
							alt: stripInlineSyntax(bracket.inner),
							href: undefined,
						});
						i = ref.end;
						continue;
					}
				}
			}
		}
		if (ch === "[") {
			const bracket = readBracketed(src, i);
			if (bracket) {
				let end = -1;
				let href: string | undefined;
				if (src[bracket.end] === "(") {
					const dest = readParenDest(src, bracket.end);
					if (dest) {
						end = dest.end;
						href = dest.href;
					}
				} else if (src[bracket.end] === "[") {
					const ref = readBracketed(src, bracket.end);
					if (ref) {
						end = ref.end;
						href = undefined;
					}
				}
				if (end >= 0) {
					const innerImg = parseSingleImage(bracket.inner);
					if (innerImg) {
						tokens.push({
							kind: "linked-image",
							start: i,
							end,
							alt: innerImg.alt,
							imgHref: innerImg.href,
							linkHref: href,
						});
					} else {
						tokens.push({
							kind: "link",
							start: i,
							end,
							plainLabel: stripInlineSyntax(bracket.inner),
							href,
						});
					}
					i = end;
					continue;
				}
			}
		}
		i++;
	}
	return tokens;
}

/** Replace empty-alt `![](href)` with `![untitled](href)` outside code spans so OpenTUI preserves the image span. */
function normalizeEmptyImages(src: string): string {
	if (!src.includes("![](") && !src.includes("![][")) return src;
	const tokens = scanInlineTokens(src);
	let out = "";
	let cursor = 0;
	for (const tok of tokens) {
		if (tok.kind === "image" && tok.alt === "") {
			out += src.slice(cursor, tok.start) + "![untitled]" + src.slice(tok.start + 3, tok.end);
			cursor = tok.end;
		} else if (tok.kind === "linked-image" && tok.alt === "") {
			const replaced = src.slice(tok.start, tok.end).replace("![]", "![untitled]");
			out += src.slice(cursor, tok.start) + replaced;
			cursor = tok.end;
		}
	}
	return cursor === 0 ? src : out + src.slice(cursor);
}

// --- InlineHook link safety, compact labels, image fallback labels, and occurrence tracking ---

type ProcessedInline = {
	readonly spans: MarkdownInlineSpan[];
	readonly chunks: MathTextChunk[];
	readonly links: ChunkLink[];
	plainText: string;
};

type SpanGroup =
	| { readonly kind: "plain"; readonly span: MarkdownInlineSpan }
	| {
			readonly kind: "link";
			readonly url: string;
			readonly spans: MarkdownInlineSpan[];
			readonly hasTrailer: boolean;
	  };

function isUrlTrailer(spans: readonly MarkdownInlineSpan[], index: number, expectedUrl?: string): string | undefined {
	const space = spans[index];
	const open = spans[index + 1];
	const mid = spans[index + 2];
	const close = spans[index + 3];
	if (!space || !open || !mid || !close) return undefined;
	const url = open.link?.url;
	if (!url || (expectedUrl !== undefined && url !== expectedUrl)) return undefined;
	if (
		space.text === " " &&
		!space.link &&
		open.text === "(" &&
		mid.text === url &&
		mid.link?.url === url &&
		close.text === ")" &&
		close.link?.url === url
	) {
		return url;
	}
	return undefined;
}

function groupLinkedSpans(spans: readonly MarkdownInlineSpan[]): SpanGroup[] {
	const groups: SpanGroup[] = [];
	let i = 0;
	while (i < spans.length) {
		const cur = spans[i]!;
		if (cur.link?.url) {
			const url = cur.link.url;
			const run: MarkdownInlineSpan[] = [];
			while (i < spans.length && spans[i]!.link?.url === url) {
				run.push(spans[i]!);
				i++;
			}
			const hasTrailer = isUrlTrailer(spans, i, url) !== undefined;
			if (hasTrailer) i += 4;
			groups.push({ kind: "link", url, spans: run, hasTrailer });
			continue;
		}
		const emptyTrailerUrl = isUrlTrailer(spans, i);
		if (emptyTrailerUrl) {
			groups.push({ kind: "link", url: emptyTrailerUrl, spans: [], hasTrailer: true });
			i += 4;
			continue;
		}
		groups.push({ kind: "plain", span: cur });
		i++;
	}
	return groups;
}

function sliceSpansByChars(
	spans: readonly MarkdownInlineSpan[],
	count: number,
): { head: MarkdownInlineSpan[]; tail: MarkdownInlineSpan[] } {
	const head: MarkdownInlineSpan[] = [];
	const tail: MarkdownInlineSpan[] = [];
	let remaining = count;
	for (const s of spans) {
		if (remaining <= 0) {
			tail.push(s);
		} else if (s.text.length <= remaining) {
			head.push(s);
			remaining -= s.text.length;
		} else {
			head.push({ ...s, text: s.text.slice(0, remaining) });
			tail.push({ ...s, text: s.text.slice(remaining) });
			remaining = 0;
		}
	}
	return { head, tail };
}

function applyLinkPolicy(
	labelSpans: readonly MarkdownInlineSpan[],
	rawHref: string,
	dim: boolean,
	isImage: boolean,
): { readonly spans: MarkdownInlineSpan[]; readonly link?: { readonly href: string; readonly raw: string } } {
	const url = safeLinkUrl(rawHref);
	const shown = labelSpans.map(s => s.text).join("");
	if (!url) {
		const out: MarkdownInlineSpan[] = labelSpans.map(s => {
			const next: MarkdownInlineSpan = {
				text: s.text,
				code: s.code,
				attributes: (s.attributes ?? 0) & ~TextAttributes.UNDERLINE,
			};
			if (isImage) next.fg = dim ? COLORS.dim : COLORS.magenta;
			else if (s.fg) next.fg = s.fg;
			if (s.bg) next.bg = s.bg;
			if (s.math !== undefined) next.math = s.math;
			return next;
		});
		if (shown !== rawHref) {
			out.push({ text: ` (${rawHref})`, fg: COLORS.faint, code: false });
		}
		return { spans: out };
	}

	const bare =
		!isImage &&
		(!shown.trim() ||
			shown === rawHref ||
			URL.parse(shown)?.href === url.href ||
			`mailto:${shown}` === rawHref ||
			`http://${shown}` === rawHref);

	let out: MarkdownInlineSpan[];
	if (bare) {
		out = [
			{
				text: compactLinkLabel(url),
				fg: dim ? COLORS.dim : COLORS.blue,
				attributes: (labelSpans[0]?.attributes ?? 0) | TextAttributes.UNDERLINE,
				link: { url: url.href },
				code: false,
			},
		];
	} else {
		out = labelSpans.map(s => {
			const next: MarkdownInlineSpan = {
				text: s.text,
				fg: isImage ? (dim ? COLORS.dim : COLORS.magenta) : dim ? COLORS.dim : s.code ? COLORS.cyan : COLORS.blue,
				attributes: (s.attributes ?? 0) | TextAttributes.UNDERLINE,
				link: { url: url.href },
				code: s.code,
			};
			if (s.bg) next.bg = s.bg;
			if (s.math !== undefined) next.math = s.math;
			return next;
		});
	}
	return { spans: out, link: { href: url.href, raw: rawHref } };
}

function toTextChunk(s: MarkdownInlineSpan): MathTextChunk {
	const chunk: MathTextChunk = {
		__isChunk: true,
		text: s.text,
		...(s.fg ? { fg: s.fg } : {}),
		...(s.bg ? { bg: s.bg } : {}),
		...(s.attributes !== undefined ? { attributes: s.attributes } : {}),
		...(s.link ? { link: s.link } : {}),
		...(s.math !== undefined ? { math: s.math } : {}),
	};
	return chunk;
}

function processInlineSpans(inputSpans: readonly MarkdownInlineSpan[], source: string, dim: boolean): ProcessedInline {
	const groups = groupLinkedSpans(inputSpans);
	const sourceTokens = scanInlineTokens(source);
	let tokIdx = 0;

	const outSpans: MarkdownInlineSpan[] = [];
	const links: ChunkLink[] = [];

	const emitPolicy = (labelSpans: readonly MarkdownInlineSpan[], rawHref: string, isImage: boolean): void => {
		const startIdx = outSpans.length;
		const applied = applyLinkPolicy(labelSpans, rawHref, dim, isImage);
		outSpans.push(...applied.spans);
		if (applied.link && applied.spans.length > 0) {
			const indices: number[] = [];
			for (let k = startIdx; k < outSpans.length; k++) indices.push(k);
			links.push({ href: applied.link.href, raw: applied.link.raw, indices });
		}
	};

	for (const group of groups) {
		if (group.kind === "plain") {
			outSpans.push(group.span.math !== undefined ? { ...group.span, fg: dim ? COLORS.dim : COLORS.cyan } : group.span);
			continue;
		}

		let remaining = group.spans;
		const url = group.url;
		let guard = 0;

		while (guard++ < 64) {
			const remainingText = remaining.map(s => s.text).join("");
			const tok = sourceTokens[tokIdx];

			if (
				tok?.kind === "linked-image" &&
				(tok.linkHref === undefined || tok.linkHref === url) &&
				remainingText.startsWith(tok.alt)
			) {
				tokIdx++;
				const { tail } = sliceSpansByChars(remaining, tok.alt.length);
				const label = `[image: ${tok.alt || "untitled"}]`;
				const innerSpans: MarkdownInlineSpan[] = [{ text: label, fg: dim ? COLORS.dim : COLORS.magenta, code: false }];
				if (!safeLinkUrl(tok.imgHref) && label !== tok.imgHref) {
					innerSpans.push({ text: ` (${tok.imgHref})`, fg: COLORS.faint, code: false });
				}
				emitPolicy(innerSpans, url, false);
				if (!tail.length) break;
				remaining = tail;
				continue;
			}

			if (tok?.kind === "image" && (tok.href === undefined || tok.href === url) && remainingText.startsWith(tok.alt)) {
				tokIdx++;
				const { tail } = sliceSpansByChars(remaining, tok.alt.length);
				const label = `[image: ${tok.alt || "untitled"}]`;
				emitPolicy([{ text: label, fg: dim ? COLORS.dim : COLORS.magenta, code: false }], url, true);
				if (!tail.length) break;
				remaining = tail;
				continue;
			}

			if (tok?.kind === "link" && (tok.href === undefined || tok.href === url)) {
				tokIdx++;
				if (!group.hasTrailer && tok.plainLabel.length > 0 && tok.plainLabel.length < remainingText.length) {
					if (remainingText.startsWith(tok.plainLabel)) {
						const { head, tail } = sliceSpansByChars(remaining, tok.plainLabel.length);
						emitPolicy(head, url, false);
						remaining = tail;
						continue;
					}
				}
				emitPolicy(remaining, url, false);
				break;
			}

			// Autolink or bare URL (or unmatched reference link): consume the whole run.
			emitPolicy(remaining, url, false);
			break;
		}
	}

	const chunks = outSpans.map(toTextChunk);
	const plainText = outSpans.map(s => s.text).join("");
	return { spans: outSpans, chunks, links, plainText };
}

// --- Table conversion from OpenTUI's native Zig GFM table parser to ScrollableTable ---

const COLOR_ENTRIES = Object.entries(COLORS) as [ColorName, (typeof COLORS)[ColorName]][];

function colorNameFor(rgba: MarkdownInlineSpan["fg"]): ColorName | undefined {
	if (!rgba) return undefined;
	for (const [name, candidate] of COLOR_ENTRIES) {
		if (candidate.equals(rgba)) return name;
	}
	return undefined;
}

function processedToSpans(processed: ProcessedInline): Span[] {
	const destinations = new Map<number, { href: string; destination: NonNullable<Span["destination"]> }>();
	for (const entry of processed.links) {
		const dest = { href: entry.href, destination: { raw: entry.raw } };
		for (const idx of entry.indices) destinations.set(idx, dest);
	}
	return processed.spans.map((s, idx): Span => {
		const color = colorNameFor(s.fg);
		const attrs = s.attributes ?? 0;
		const dest = destinations.get(idx);
		return {
			text: s.text,
			...(color ? { color } : {}),
			...(attrs & TextAttributes.BOLD ? { bold: true } : {}),
			...(attrs & TextAttributes.ITALIC ? { italic: true } : {}),
			...(attrs & TextAttributes.STRIKETHROUGH ? { strike: true } : {}),
			...dest,
		};
	});
}

const spanWidth = (spans: readonly Span[]) => spans.reduce((n, s) => n + stringWidth(s.text), 0);
const joinLines = (lines: readonly Span[][]): Span[] => lines.flatMap((line, i) => (i ? [span("\n"), ...line] : line));

function extractLinkDefinitions(source: string): string {
	const defs: string[] = [];
	for (const line of source.split("\n")) {
		if (/^[ ]{0,3}\[[^\]]+\]:[ \t]+\S/.test(line)) defs.push(line);
	}
	return defs.join("\n");
}

function buildTableBlock(
	rows: readonly Span[][][],
	alignments: readonly ("left" | "center" | "right")[],
): { readonly block: MarkdownTableBlock; readonly plainText: string } {
	const headerCells = rows[0] ?? [];
	const bodyRows = rows.slice(1);
	// Bound padding so a single long value cannot inflate every other row.
	const widths = headerCells.map((cell, c) =>
		Math.min(
			80,
			bodyRows.reduce((w, row) => Math.max(w, spanWidth(row[c] ?? [])), spanWidth(cell)),
		),
	);
	const pad = (cell: Span[], c: number): Span[] => {
		const extra = Math.max(0, (widths[c] ?? 0) - spanWidth(cell));
		const align = alignments[c] ?? "left";
		const left = align === "right" ? extra : align === "center" ? extra >> 1 : 0;
		return [span(" ".repeat(left)), ...cell, span(" ".repeat(extra - left))];
	};
	const formatRow = (cells: Span[][]): Span[] =>
		cells.flatMap((cell, c) => [...(c ? [span(" │ ", "faint")] : []), ...pad(cell, c)]);
	const lines: Span[][] = [
		formatRow(headerCells),
		[span(widths.map(w => "─".repeat(w)).join("─┼─"), "faint")],
		...bodyRows.map(formatRow),
	];
	const [header = [], ...rest] = lines;
	const block: MarkdownTableBlock = {
		kind: "table",
		header,
		body: joinLines(rest),
		width: Math.max(1, ...lines.map(spanWidth)),
		rows: lines.length,
		gapBefore: 0,
	};
	const plainText = lines.map(line => line.map(s => s.text).join("")).join("\n");
	return { block, plainText };
}

// --- Inline local image splitting for paragraphs, headings, blockquotes, and lists ---

type SplitSegment =
	| { readonly kind: "prose"; readonly source: string }
	| { readonly kind: "image"; readonly resolved: ResolvedMarkdownImage };

function trimProseAroundImage(text: string, trimStart: boolean, trimEnd: boolean): string {
	const lines = text.split("\n");
	if (trimStart) {
		while (lines.length && /^[ \t]*$/.test(lines[0]!)) lines.shift();
		if (lines.length) lines[0] = lines[0]!.replace(/^[ \t]+/, "");
	}
	if (trimEnd) {
		while (lines.length && /^[ \t]*$/.test(lines.at(-1)!)) lines.pop();
		if (lines.length) lines[lines.length - 1] = lines.at(-1)!.replace(/[ \t]+$/, "");
	}
	return lines.join("\n");
}

function splitParagraphImages(
	raw: string,
	resolveImage: NonNullable<RenderMarkdownOptions["resolveImage"]>,
): SplitSegment[] | undefined {
	const tokens = scanInlineTokens(raw);
	const segments: SplitSegment[] = [];
	let cursor = 0;
	let anyResolved = false;

	for (const tok of tokens) {
		if (tok.kind !== "image" || tok.href === undefined) continue;
		const resolved = resolveImage({ alt: tok.alt, href: tok.href });
		if (!resolved) continue;
		anyResolved = true;
		const before = trimProseAroundImage(raw.slice(cursor, tok.start), segments.length > 0, true);
		if (before.trim()) segments.push({ kind: "prose", source: before });
		segments.push({ kind: "image", resolved });
		cursor = tok.end;
	}

	if (!anyResolved) return undefined;
	const after = trimProseAroundImage(raw.slice(cursor), true, false);
	if (after.trim()) segments.push({ kind: "prose", source: after });
	return segments;
}

type ListRow = { readonly marker: string; readonly children: readonly DocumentBlock[] };

type DocumentBlock =
	| { readonly kind: "prose"; readonly inline: ProcessedInline; readonly spans: readonly Span[] }
	| { readonly kind: "math" | "mermaid" | "html"; readonly text: string }
	| { readonly kind: "rule" }
	| { readonly kind: "code"; readonly text: string; readonly lang: string }
	| { readonly kind: "image"; readonly image: ResolvedMarkdownImage }
	| { readonly kind: "table"; readonly table: MarkdownTableBlock; readonly text: string }
	| { readonly kind: "quote" | "imageParagraph"; readonly children: readonly DocumentBlock[] }
	| { readonly kind: "list"; readonly rows: readonly ListRow[]; readonly gap: number };

type ParseOptions = Pick<RenderMarkdownOptions, "dim" | "resolveImage" | "mermaid">;

/** Read a document snapshot from OpenTUI's native GFM parser. Its temporary tree supplies parser
 * output and layout metadata and is disposed before Solid renders the document. */
function parseDocument(
	ctx: RenderContext,
	source: string,
	options: ParseOptions,
	linkDefs = extractLinkDefinitions(source),
): DocumentBlock[] {
	const resources = getMarkdownResources(ctx);
	const dim = options.dim === true;
	const parsedBlocks = new Map<number, NativeMarkdownBlock>();
	const prose: { source: string; inline: ProcessedInline }[] = [];
	const cells: ProcessedInline[] = [];
	const parser = new MarkdownRenderable(ctx, {
		content: normalizeEmptyImages(source),
		syntaxStyle: dim ? resources.dimStyle : resources.style,
		fg: dim ? COLORS.dim : COLORS.text,
		conceal: true,
		extensions: ["math"],
		treeSitterClient: resources.treeSitterClient,
		taskMarkers: { unchecked: "[ ]", checked: "[x]" },
		renderBlock: block => {
			parsedBlocks.set(block.index, block);
			return undefined;
		},
		inlineHook: (spans, context) => {
			const inline = processInlineSpans(spans, context.source, dim);
			if (context.tableCell) cells.push(inline);
			else prose.push({ source: context.source, inline });
			return spans;
		},
	});
	try {
		const nodes = parser.blocks;
		let proseIndex = 0;
		let cellIndex = 0;
		const convert = (block: NativeMarkdownBlock): DocumentBlock[] => {
			const node = nodes[block.index]?.renderable;
			switch (block.kind) {
				case "paragraph":
				case "heading": {
					const parsed = prose[proseIndex++];
					if (!parsed) return [];
					const segments = options.resolveImage && splitParagraphImages(parsed.source, options.resolveImage);
					if (segments) {
						const prefix = block.kind === "heading" ? `${"#".repeat(block.level ?? 1)} ` : "";
						const children = segments.flatMap((segment): DocumentBlock[] => {
							if (segment.kind === "image") return [{ kind: "image", image: segment.resolved }];
							const childSource = prefix + segment.source + (linkDefs ? `\n\n${linkDefs}` : "");
							return parseDocument(ctx, childSource, { dim, mermaid: options.mermaid }, linkDefs);
						});
						return [{ kind: "imageParagraph", children }];
					}
					return [{ kind: "prose", inline: parsed.inline, spans: processedToSpans(parsed.inline) }];
				}
				case "html":
					return [
						{ kind: "html", text: node instanceof TextRenderable ? node.chunks.map(chunk => chunk.text).join("") : "" },
					];
				case "rule":
					return [{ kind: "rule" }];
				case "code": {
					const lang = block.lang ?? "";
					if (lang === "math") return [{ kind: "math", text: block.text.trim() }];
					if (options.mermaid && block.closed && lang.toLowerCase() === "mermaid") {
						return [{ kind: "mermaid", text: block.text }];
					}
					return [{ kind: "code", text: block.text, lang }];
				}
				case "table": {
					if (!(node instanceof TextTableRenderable)) return [];
					const columns = node.content[0]?.length ?? 0;
					const rows = block.children.map(row =>
						Array.from({ length: columns }, (_, column) => {
							if (column >= row.children.length) return [];
							const inline = cells[cellIndex++];
							return inline ? processedToSpans(inline) : [];
						}),
					);
					const { block: table, plainText } = buildTableBlock(rows, node.columnAlignments ?? []);
					return [{ kind: "table", table, text: plainText }];
				}
				case "quote":
					return [{ kind: "quote", children: block.children.flatMap(convert) }];
				case "list": {
					const start = block.start ?? 1;
					const markerWidth = block.ordered ? `${start + Math.max(0, block.children.length - 1)}`.length + 1 : 1;
					const rows = block.children.map((item, i) => {
						const task = item.checked === undefined ? "" : item.checked ? " [x]" : " [ ]";
						const marker = (block.ordered ? `${start + i}.`.padStart(markerWidth) : "-") + task + " ";
						return { marker, children: item.children.flatMap(convert) };
					});
					const gap = node?.getGap(Yoga.Gutter.Row).value;
					return [{ kind: "list", rows, gap: gap || 0 }];
				}
				case "row":
				case "cell":
				case "item":
					return [];
			}
		};
		return [...parsedBlocks.values()].flatMap(block =>
			nodes[block.index]?.renderable?.parent === parser ? convert(block) : [],
		);
	} finally {
		parser.destroyRecursively();
	}
}

function documentText(blocks: readonly DocumentBlock[]): string {
	return blocks
		.flatMap(block => {
			switch (block.kind) {
				case "prose":
					return block.inline.plainText;
				case "math":
				case "mermaid":
				case "html":
				case "code":
				case "table":
					return block.text;
				case "quote":
				case "imageParagraph":
					return documentText(block.children);
				case "list":
					return block.rows.map(row => documentText(row.children));
				case "image":
				case "rule":
					return [];
			}
		})
		.filter(Boolean)
		.join("\n");
}

export function markdownPlainText(ctx: RenderContext, text: string, options: ParseOptions = {}): string {
	return documentText(parseDocument(ctx, clean(text), options));
}

type BlockRefs = Partial<Pick<RenderedMarkdown, "items" | "tables" | "images" | "math" | "mermaid" | "codeBlocks">>;

function collectRefs(
	blocks: readonly DocumentBlock[],
	refs: ReadonlyMap<DocumentBlock, BlockRefs>,
	result: RenderedMarkdown,
): void {
	for (const block of blocks) {
		const entry = refs.get(block);
		if (entry?.items) result.items.push(...entry.items);
		if (entry?.tables) result.tables.push(...entry.tables);
		if (entry?.images) result.images.push(...entry.images);
		if (entry?.math) result.math.push(...entry.math);
		if (entry?.mermaid) result.mermaid.push(...entry.mermaid);
		if (entry?.codeBlocks) result.codeBlocks.push(...entry.codeBlocks);
		if (block.kind === "quote" || block.kind === "imageParagraph") collectRefs(block.children, refs, result);
		if (block.kind === "list") {
			for (const row of block.rows) collectRefs(row.children, refs, result);
		}
	}
}

type BlockProps = {
	readonly block: DocumentBlock;
	readonly options: RenderMarkdownOptions;
	readonly resources: MarkdownResources;
	readonly width: number;
	readonly indent: number;
	readonly quote: boolean;
	readonly register: (block: DocumentBlock, refs: BlockRefs | undefined) => void;
};

function Prose(props: {
	readonly block: Extract<DocumentBlock, { kind: "prose" }>;
	readonly width: number;
	readonly indent: number;
	readonly dim: boolean;
	readonly cache: MathCache | undefined;
	readonly register: (refs: BlockRefs) => void;
}): JSX.Element {
	const [focus, setFocus] = createSignal<Span["destination"]>();
	const [chunkFocus, setChunkFocus] = createSignal<ChunkLink>();
	const chunks = createMemo(() => {
		const current = chunkFocus();
		const base = props.block.inline.chunks;
		if (!current) return base;
		const indices = new Set(current.indices);
		return base.map((chunk, i) => (indices.has(i) ? { ...chunk, fg: COLORS.bg, bg: COLORS.blue } : chunk));
	});
	return (
		<Show
			when={props.cache && props.block.inline.chunks.some(chunk => chunk.math !== undefined) ? props.cache : undefined}
			keyed
			fallback={
				<text
					wrapMode="word"
					flexShrink={0}
					ref={node => props.register({ items: linksIn(node, props.block.spans, setFocus) })}
				>
					<Spans spans={props.block.spans} color={props.dim ? "dim" : "text"} focus={focus()} />
				</text>
			}
		>
			{(cache: MathCache) => (
				<MathText
					cache={cache}
					width={props.width}
					dim={props.dim}
					chunks={chunks()}
					ref={view =>
						props.register({
							items: linksInChunks(view, props.block.inline.links, setChunkFocus),
							math: [{ view, indent: props.indent }],
						})
					}
				/>
			)}
		</Show>
	);
}

function MarkdownBlockView(props: BlockProps): JSX.Element {
	const block = props.block;
	const options = props.options;
	const dim = () => options.dim === true;
	const register = (refs: BlockRefs) => props.register(block, refs);
	onCleanup(() => props.register(block, undefined));
	switch (block.kind) {
		case "prose":
			return (
				<Prose
					block={block}
					width={props.width}
					indent={props.indent}
					dim={dim() || props.quote}
					cache={options.math}
					register={register}
				/>
			);
		case "html":
			return (
				<text fg={dim() || props.quote ? COLORS.dim : COLORS.text} wrapMode="word" flexShrink={0}>
					{block.text}
				</text>
			);
		case "rule":
			return <box width="100%" height={1} border={["top"]} borderColor={COLORS.faint} flexShrink={0} />;
		case "code": {
			const filetype = infoStringToFiletype(block.lang);
			return (
				<box flexDirection="column" flexShrink={0} width="100%">
					<Show when={block.lang}>
						<text fg={COLORS.faint} wrapMode="none" flexShrink={0} selectable={false}>{`╭ ${block.lang}`}</text>
					</Show>
					<box
						flexDirection="column"
						flexShrink={0}
						width="100%"
						border={["left"]}
						borderColor={COLORS.faint}
						paddingLeft={1}
					>
						<code
							ref={code => register({ codeBlocks: [code] })}
							content={block.text}
							{...(filetype ? { filetype } : {})}
							fg={dim() ? COLORS.dim : COLORS.green}
							syntaxStyle={
								dim() ? props.resources.dimStyle : props.quote ? props.resources.quoteStyle : props.resources.style
							}
							treeSitterClient={props.resources.treeSitterClient}
							conceal={false}
							width="100%"
							flexShrink={0}
							drawUnstyledText
						/>
					</box>
				</box>
			);
		}
		case "math":
			return (
				<Show
					when={options.math}
					keyed
					fallback={
						<text fg={dim() ? COLORS.dim : COLORS.cyan} flexShrink={0}>
							{block.text}
						</text>
					}
				>
					{(cache: MathCache) => (
						<MarkdownMath
							latex={block.text}
							cache={cache}
							width={props.width}
							onChange={() => options.onChange?.()}
							itemRef={view => register({ items: [view], math: [{ view, indent: props.indent }] })}
						/>
					)}
				</Show>
			);
		case "mermaid":
			return (
				<Show when={options.mermaid} keyed>
					{(cache: MermaidCache) => (
						<MarkdownMermaid
							source={block.text}
							cache={cache}
							width={props.width}
							dim={dim()}
							{...(options.openLink ? { openLink: options.openLink } : {})}
							onChange={() => options.onChange?.()}
							itemRef={view => register({ items: [view], mermaid: [{ view, indent: props.indent }] })}
						/>
					)}
				</Show>
			);
		case "image":
			return (
				<MarkdownImage
					{...block.image}
					width={props.width}
					{...(options.openLink ? { openLink: options.openLink } : {})}
					itemRef={view => register({ items: [view], images: [{ view, indent: props.indent }] })}
				/>
			);
		case "table":
			return (
				<MarkdownTable
					table={block.table}
					width={props.width}
					dim={dim()}
					onChange={options.onChange}
					ref={table => register({ tables: [table], items: [table, ...table.links] })}
				/>
			);
		case "quote":
			return (
				<box
					flexDirection="column"
					flexShrink={0}
					width="100%"
					minHeight={1}
					border={["left"]}
					borderColor={COLORS.faint}
					paddingLeft={1}
					rowGap={1}
				>
					<For each={block.children}>
						{child => (
							<MarkdownBlockView
								{...props}
								block={child}
								indent={props.indent + 2}
								width={Math.max(1, props.width - 2)}
								quote
							/>
						)}
					</For>
				</box>
			);
		case "imageParagraph":
			return (
				<box flexDirection="column" flexShrink={0} width="100%">
					<For each={block.children}>{child => <MarkdownBlockView {...props} block={child} />}</For>
				</box>
			);
		case "list":
			return (
				<box flexDirection="column" flexShrink={0} width="100%" rowGap={block.gap}>
					<For each={block.rows}>
						{row => {
							const markerWidth = stringWidth(row.marker);
							return (
								<box flexDirection="row" flexShrink={0} width="100%">
									<text fg={dim() ? COLORS.dim : COLORS.cyan} flexShrink={0}>
										{row.marker}
									</text>
									<box flexDirection="column" flexGrow={1} flexShrink={1} rowGap={block.gap}>
										<For each={row.children}>
											{child => (
												<MarkdownBlockView
													{...props}
													block={child}
													indent={props.indent + markerWidth}
													width={Math.max(1, props.width - markerWidth)}
												/>
											)}
										</For>
									</box>
								</box>
							);
						}}
					</For>
				</box>
			);
	}
}

export type MarkdownProps = RenderMarkdownOptions & {
	readonly text: string;
	readonly ref?: (rendered: RenderedMarkdown) => void;
};

/** GFM Markdown with native syntax parsing, syntax highlighting, and interactive transcript items. */
export function Markdown(props: MarkdownProps): JSX.Element {
	const ctx = useRenderer().root.ctx;
	const resources = getMarkdownResources(ctx);
	const blocks = createMemo(() => parseDocument(ctx, clean(props.text), props));
	const text = createMemo(() => documentText(blocks()));
	const refs = new Map<DocumentBlock, BlockRefs>();
	const [revision, setRevision] = createSignal(0);
	let root!: BoxRenderable;
	const register = (block: DocumentBlock, entry: BlockRefs | undefined) => {
		if (entry) refs.set(block, entry);
		else if (!refs.delete(block)) return;
		setRevision(value => value + 1);
	};

	createEffect(() => {
		const source = blocks();
		revision();
		const rendered: RenderedMarkdown = {
			root,
			items: [],
			tables: [],
			images: [],
			math: [],
			mermaid: [],
			codeBlocks: [],
			plainText: text(),
		};
		collectRefs(source, refs, rendered);
		untrack(() => props.ref?.(rendered));
	});

	return (
		<box
			ref={node => {
				root = node;
			}}
			flexDirection="column"
			flexShrink={0}
			width="100%"
			rowGap={1}
		>
			<For each={blocks()}>
				{block => (
					<MarkdownBlockView
						block={block}
						options={props}
						resources={resources}
						width={Math.max(1, props.width)}
						indent={0}
						quote={false}
						register={register}
					/>
				)}
			</For>
		</box>
	);
}
