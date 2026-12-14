import type { MathCache } from "./latex.js";
import { MarkdownMath, type MathTextChunk, MathTextRenderable } from "./math.js";
import { MarkdownMermaid, type MermaidCache } from "./mermaid.js";
import os from "node:os";
import path from "node:path";
import {
	BoxRenderable,
	CodeRenderable,
	MAX_LINK_URL_BYTES,
	MarkdownRenderable,
	type MarkdownBlock as NativeMarkdownBlock,
	type MarkdownInlineContext,
	type MarkdownInlineSpan,
	type RenderContext,
	type Renderable,
	type StyleDefinitionInput,
	SyntaxStyle,
	TextAttributes,
	TextRenderable,
	TextTableRenderable,
	TreeSitterClient,
} from "@opentui/core";
import stringWidth from "string-width";
import { MarkdownImage, type ResolvedMarkdownImage } from "./attachments.js";
import { type ChunkLink, linksInChunks, type TranscriptLink } from "./links.js";
import { COLORS, type ColorName, span, type Span, styled } from "./style.js";
import { ScrollableTable } from "./tables.js";

// Control characters (except tab and newline) and the bidi controls that can make text display as something else.
export const clean = (text: string): string =>
	text
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

const MAY_CONTAIN_SPECIAL_BLOCK = /\$|\\[([]|(?:`{3,}|~{3,})\s*(?:math|mermaid)\b/i;

/** Whether a fenced code block has a matching closing fence (false while still streaming). */
function isClosedCodeFence(raw: string): boolean {
	const lines = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
	if (lines.length < 2) return false;
	const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(lines[0]!);
	if (!open) return false;
	const fence = open[1]!;
	const ch = fence[0]!;
	return new RegExp(`^[ ]{0,3}${ch}{${fence.length},}[ \\t]*$`).test(lines[lines.length - 1]!);
}

export type MarkdownTableBlock = {
	readonly kind: "table";
	readonly header: Span[];
	readonly body: Span[];
	readonly width: number;
	readonly rows: number;
	readonly gapBefore: number;
};

export type MarkdownImageRef = {
	readonly view: MarkdownImage;
	readonly indent: number;
};

export type RenderMarkdownOptions = {
	readonly math?: MathCache;
	readonly mermaid?: MermaidCache;
	readonly width: number;
	readonly dim?: boolean;
	readonly resolveImage?: (image: { readonly alt: string; readonly href: string }) => ResolvedMarkdownImage | undefined;
	readonly openLink?: (href: string) => void;
	readonly onChange?: () => void;
};

export type RenderedMarkdown = {
	readonly math: { view: MarkdownMath | MathTextRenderable; indent: number }[];
	readonly mermaid: { view: MarkdownMermaid; indent: number }[];
	readonly root: MarkdownRenderable;
	readonly items: (TranscriptLink | ScrollableTable | MarkdownImage | MarkdownMath | MarkdownMermaid)[];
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

function markdownStyleDefinitions(options?: {
	dim?: boolean;
	quote?: boolean;
	tableHeaderPlain?: boolean;
}): Record<string, StyleDefinitionInput> {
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
		"markup.heading": options?.tableHeaderPlain ? { bold: true } : { fg: headingPrimary, bold: true },
		"markup.heading.1": options?.tableHeaderPlain ? { bold: true } : { fg: headingPrimary, bold: true },
		"markup.heading.2": options?.tableHeaderPlain ? { bold: true } : { fg: headingPrimary, bold: true },
		"markup.heading.3": options?.tableHeaderPlain ? { bold: true } : { fg: headingSecondary, bold: true },
		"markup.heading.4": options?.tableHeaderPlain ? { bold: true } : { fg: headingSecondary, bold: true },
		"markup.heading.5": options?.tableHeaderPlain ? { bold: true } : { fg: headingSecondary, bold: true },
		"markup.heading.6": options?.tableHeaderPlain ? { bold: true } : { fg: headingSecondary, bold: true },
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
	readonly tableStyle: SyntaxStyle;
	readonly dimTableStyle: SyntaxStyle;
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
	const tableStyle = SyntaxStyle.fromStyles(markdownStyleDefinitions({ tableHeaderPlain: true }), ctx.nativeScene);
	const dimTableStyle = SyntaxStyle.fromStyles(
		markdownStyleDefinitions({ dim: true, tableHeaderPlain: true }),
		ctx.nativeScene,
	);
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
		for (const s of [style, dimStyle, quoteStyle, tableStyle, dimTableStyle]) {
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
		tableStyle,
		dimTableStyle,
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
	const destinations = new Map<number, { readonly raw: string; readonly href: string }>();
	for (const entry of processed.links) {
		const dest = { raw: entry.raw, href: entry.href };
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
			...(dest ? { href: dest.href, destination: { raw: dest.raw } } : {}),
		};
	});
}

function shareDestinations(spans: Span[], processed: ProcessedInline): Span[] {
	const shared = new Map<number, { readonly raw: string }>();
	for (const entry of processed.links) {
		const dest = { raw: entry.raw };
		for (const idx of entry.indices) shared.set(idx, dest);
	}
	return spans.map((s, idx) => {
		const dest = shared.get(idx);
		return dest ? { ...s, destination: dest } : s;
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

function buildTableBlockFromMarkdown(
	ctx: RenderContext,
	tableRaw: string,
	linkDefs: string,
	dim: boolean,
): { readonly block: MarkdownTableBlock; readonly plainText: string } {
	const resources = getMarkdownResources(ctx);
	const cellProcessed: ProcessedInline[] = [];
	const content = normalizeEmptyImages(tableRaw) + (linkDefs ? `\n\n${linkDefs}` : "");
	const tmp = new MarkdownRenderable(ctx, {
		content,
		syntaxStyle: dim ? resources.dimTableStyle : resources.tableStyle,
		fg: dim ? COLORS.dim : COLORS.text,
		conceal: true,
		extensions: ["math"],
		inlineHook: (spans, ic) => {
			if (!ic.tableCell) return spans;
			const processed = processInlineSpans(spans, ic.source, dim);
			cellProcessed.push(processed);
			return processed.spans;
		},
	});

	let alignments: ("left" | "center" | "right")[] = [];
	let rowCount = 0;
	let colCount = 0;
	const tableNode = tmp.blocks.find(b => b.kind === "table")?.renderable;
	if (tableNode instanceof TextTableRenderable) {
		alignments = [...(tableNode.columnAlignments ?? [])];
		rowCount = tableNode.content.length;
		colCount = tableNode.content[0]?.length ?? 0;
	}
	tmp.destroyRecursively();

	// Reconstruct rows from the processed cells (each cell called inlineHook in row-major order).
	const rows: Span[][][] = [];
	let cellIdx = 0;
	for (let r = 0; r < rowCount; r++) {
		const row: Span[][] = [];
		for (let c = 0; c < colCount; c++) {
			const processed = cellProcessed[cellIdx++];
			row.push(processed ? shareDestinations(processedToSpans(processed), processed) : []);
		}
		rows.push(row);
	}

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
	| { readonly kind: "image"; readonly alt: string; readonly href: string; readonly resolved: ResolvedMarkdownImage };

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
		segments.push({ kind: "image", alt: tok.alt, href: tok.href, resolved });
		cursor = tok.end;
	}

	if (!anyResolved) return undefined;
	const after = trimProseAroundImage(raw.slice(cursor), true, false);
	if (after.trim()) segments.push({ kind: "prose", source: after });
	return segments;
}

function unwrapBlockquote(raw: string): string {
	return raw
		.split("\n")
		.map(line => line.replace(/^[ ]{0,3}> ?/, ""))
		.join("\n");
}

function unwrapListItem(raw: string): string {
	const lines = raw.split("\n");
	const first = lines[0] ?? "";
	const match = /^([ ]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?[ \t]*)/.exec(first);
	const prefixLen = match ? match[1]!.length : 0;
	const strippedFirst = first.slice(prefixLen);
	const rest = lines.slice(1).map(line => {
		let cut = 0;
		while (cut < prefixLen && line[cut] === " ") cut++;
		return line.slice(cut);
	});
	return [strippedFirst, ...rest].join("\n");
}

function listIsLoose(raw: string, itemCount: number): boolean {
	if (itemCount <= 1) return false;
	return /\n[ \t]*\n/.test(raw);
}

// --- Code block presentation ---

function wrapCodeBlock(ctx: RenderContext, code: CodeRenderable, lang: string, dim: boolean): BoxRenderable {
	code.fg = dim ? COLORS.dim : COLORS.green;
	const outer = new BoxRenderable(ctx, {
		flexDirection: "column",
		flexShrink: 0,
		width: "100%",
	});
	if (lang) {
		outer.add(
			new TextRenderable(ctx, {
				content: styled([span(`╭ ${lang}`, "faint")]),
				wrapMode: "none",
				flexShrink: 0,
				selectable: false,
			}),
		);
	}
	const body = new BoxRenderable(ctx, {
		flexDirection: "column",
		flexShrink: 0,
		width: "100%",
		border: ["left"],
		borderColor: COLORS.faint,
		paddingLeft: 1,
	});
	body.add(code);
	outer.add(body);
	return outer;
}

// --- Main Markdown renderer ---

type BlockMeta =
	| { readonly kind: "code"; readonly code: CodeRenderable; readonly text: string }
	| { readonly kind: "table"; readonly table: ScrollableTable; readonly plainText: string }
	| {
			readonly kind: "composite";
			readonly items: (TranscriptLink | ScrollableTable | MarkdownImage | MarkdownMath | MarkdownMermaid)[];
			readonly tables: ScrollableTable[];
			readonly images: MarkdownImageRef[];
			readonly codeBlocks: CodeRenderable[];
			readonly plainText: string;
	  };

type InternalRenderOptions = RenderMarkdownOptions & {
	readonly mathRefs?: RenderedMarkdown["math"];
	readonly mermaidRefs?: RenderedMarkdown["mermaid"];
	readonly indent?: number;
	readonly quote?: boolean;
	readonly linkDefs?: string;
};

function renderMarkdownInternal(ctx: RenderContext, source: string, options: InternalRenderOptions): RenderedMarkdown {
	const resources = getMarkdownResources(ctx);
	const dim = options.dim === true;
	const quote = options.quote === true;
	const indent = options.indent ?? 0;
	const availableWidth = Math.max(1, options.width);
	const linkDefs = options.linkDefs ?? extractLinkDefinitions(source);
	const math = options.mathRefs ?? [];
	const mermaid = options.mermaidRefs ?? [];
	const content = normalizeEmptyImages(source);
	const nested = {
		mathRefs: math,
		mermaidRefs: mermaid,
		...(options.math ? { math: options.math } : {}),
		...(options.mermaid ? { mermaid: options.mermaid } : {}),
		...(options.openLink ? { openLink: options.openLink } : {}),
	};

	const proseQueue: ProcessedInline[] = [];
	const blockMeta = new Map<Renderable, BlockMeta>();

	const syntaxStyle = dim ? resources.dimStyle : quote ? resources.quoteStyle : resources.style;
	const baseFg = dim || quote ? COLORS.dim : COLORS.text;

	const md = new MarkdownRenderable(ctx, {
		content,
		syntaxStyle,
		fg: baseFg,
		conceal: true,
		concealCode: false,
		extensions: ["math"],
		taskMarkers: { unchecked: "[ ]", checked: "[x]" },
		treeSitterClient: resources.treeSitterClient,
		flexShrink: 0,
		width: "100%",
		inlineHook: (spans: MarkdownInlineSpan[], ic: MarkdownInlineContext) => {
			const processed = processInlineSpans(spans, ic.source, dim);
			if (!ic.tableCell) proseQueue.push(processed);
			return processed.spans;
		},
		renderBlock: (block: NativeMarkdownBlock, context) => {
			if (block.kind === "code") {
				if (block.lang === "math") {
					const latex = block.text.trim();
					const view = options.math
						? new MarkdownMath(ctx, {
								latex,
								cache: options.math,
								width: availableWidth,
								...(options.onChange ? { onChange: options.onChange } : {}),
							})
						: new TextRenderable(ctx, { content: styled([span(latex, dim ? "dim" : "cyan")]), flexShrink: 0 });
					if (view instanceof MarkdownMath) math.push({ view, indent });
					blockMeta.set(view, {
						kind: "composite",
						items: view instanceof MarkdownMath ? [view] : [],
						tables: [],
						images: [],
						codeBlocks: [],
						plainText: latex,
					});
					return view;
				}
				if (block.lang?.trim().toLowerCase() === "mermaid" && options.mermaid && isClosedCodeFence(block.raw)) {
					const view = new MarkdownMermaid(ctx, {
						source: block.text,
						cache: options.mermaid,
						width: availableWidth,
						dim,
						...(options.openLink ? { openLink: options.openLink } : {}),
						...(options.onChange ? { onChange: options.onChange } : {}),
					});
					mermaid.push({ view, indent });
					blockMeta.set(view, {
						kind: "composite",
						items: [view],
						tables: [],
						images: [],
						codeBlocks: [],
						plainText: block.text,
					});
					return view;
				}
				const def = context.defaultRender();
				if (!(def instanceof CodeRenderable)) return def;
				const wrapper = wrapCodeBlock(ctx, def, block.lang ?? "", dim);
				blockMeta.set(wrapper, { kind: "code", code: def, text: block.text });
				return wrapper;
			}

			if (block.kind === "table") {
				const { block: tableBlock, plainText } = buildTableBlockFromMarkdown(ctx, block.raw, linkDefs, dim);
				const table = new ScrollableTable(ctx, tableBlock, availableWidth, {
					dim,
					...(options.onChange ? { onChange: options.onChange } : {}),
				});
				blockMeta.set(table, { kind: "table", table, plainText });
				return table;
			}

			if (
				(options.resolveImage && block.raw.includes("![")) ||
				((block.kind === "list" || block.kind === "quote") && MAY_CONTAIN_SPECIAL_BLOCK.test(block.raw))
			) {
				if (options.resolveImage && (block.kind === "paragraph" || block.kind === "heading")) {
					const prefix = block.kind === "heading" ? `${"#".repeat(block.level ?? 1)} ` : "";
					const bodyRaw = block.kind === "heading" ? block.raw.replace(/^[ ]{0,3}#{1,6}[ \t]+/, "") : block.raw;
					const segments = splitParagraphImages(bodyRaw, options.resolveImage);
					if (segments) {
						const container = new BoxRenderable(ctx, {
							flexDirection: "column",
							flexShrink: 0,
							width: "100%",
						});
						const subItems: (TranscriptLink | ScrollableTable | MarkdownImage | MarkdownMath | MarkdownMermaid)[] = [];
						const subTables: ScrollableTable[] = [];
						const subImages: MarkdownImageRef[] = [];
						const subCodes: CodeRenderable[] = [];
						const subPlain: string[] = [];

						for (const seg of segments) {
							if (seg.kind === "prose") {
								const childSource = prefix + seg.source + (linkDefs ? `\n\n${linkDefs}` : "");
								const rendered = renderMarkdownInternal(ctx, childSource, {
									...nested,
									width: availableWidth,
									indent,
									dim,
									quote,
									linkDefs,
									...(options.onChange ? { onChange: options.onChange } : {}),
								});
								container.add(rendered.root);
								subItems.push(...rendered.items);
								subTables.push(...rendered.tables);
								subImages.push(...rendered.images);
								subCodes.push(...rendered.codeBlocks);
								if (rendered.plainText) subPlain.push(rendered.plainText);
							} else {
								const image = new MarkdownImage(ctx, {
									thumbnail: seg.resolved.thumbnail,
									source: seg.resolved.source,
									label: seg.resolved.label,
									path: seg.resolved.path,
									...(options.openLink ? { openLink: options.openLink } : {}),
									width: availableWidth,
								});
								container.add(image);
								subImages.push({ view: image, indent });
								subItems.push(image);
							}
						}
						blockMeta.set(container, {
							kind: "composite",
							items: subItems,
							tables: subTables,
							images: subImages,
							codeBlocks: subCodes,
							plainText: subPlain.join("\n"),
						});
						return container;
					}
				}

				if (block.kind === "quote") {
					const innerSource = unwrapBlockquote(block.raw);
					const rendered = renderMarkdownInternal(ctx, innerSource, {
						width: Math.max(1, availableWidth - 2),
						indent: indent + 2,
						dim,
						quote: true,
						...nested,
						...(options.resolveImage ? { resolveImage: options.resolveImage } : {}),
						linkDefs,
						...(options.onChange ? { onChange: options.onChange } : {}),
					});
					const box = new BoxRenderable(ctx, {
						flexDirection: "column",
						flexShrink: 0,
						width: "100%",
						border: ["left"],
						borderColor: COLORS.faint,
						paddingLeft: 1,
						rowGap: 1,
					});
					box.add(rendered.root);
					blockMeta.set(box, {
						kind: "composite",
						items: rendered.items,
						tables: rendered.tables,
						images: rendered.images,
						codeBlocks: rendered.codeBlocks,
						plainText: rendered.plainText,
					});
					return box;
				}

				if (block.kind === "list") {
					const ordered = block.ordered === true;
					const start = block.start ?? 1;
					const itemCount = block.children.length;
					const numWidth = ordered ? `${start + Math.max(0, itemCount - 1)}`.length + 1 : 1;
					const loose = listIsLoose(block.raw, itemCount);

					const listBox = new BoxRenderable(ctx, {
						flexDirection: "column",
						flexShrink: 0,
						width: "100%",
						rowGap: loose ? 1 : 0,
					});
					const subItems: (TranscriptLink | ScrollableTable | MarkdownImage | MarkdownMath | MarkdownMermaid)[] = [];
					const subTables: ScrollableTable[] = [];
					const subImages: MarkdownImageRef[] = [];
					const subCodes: CodeRenderable[] = [];
					const subPlain: string[] = [];

					for (let i = 0; i < itemCount; i++) {
						const item = block.children[i]!;
						const task = item.checked === undefined ? "" : item.checked ? " [x]" : " [ ]";
						const marker = (ordered ? `${start + i}.`.padStart(numWidth) : "-") + task + " ";
						const markerWidth = stringWidth(marker);
						const itemBody = unwrapListItem(item.raw);

						const row = new BoxRenderable(ctx, {
							flexDirection: "row",
							flexShrink: 0,
							width: "100%",
						});
						row.add(
							new TextRenderable(ctx, {
								content: styled([span(marker, dim ? "dim" : "cyan")]),
								flexShrink: 0,
							}),
						);
						const contentBox = new BoxRenderable(ctx, {
							flexDirection: "column",
							flexGrow: 1,
							flexShrink: 1,
						});
						const rendered = renderMarkdownInternal(ctx, itemBody, {
							width: Math.max(1, availableWidth - markerWidth),
							indent: indent + markerWidth,
							dim,
							quote,
							...nested,
							...(options.resolveImage ? { resolveImage: options.resolveImage } : {}),
							linkDefs,
							...(options.onChange ? { onChange: options.onChange } : {}),
						});
						contentBox.add(rendered.root);
						row.add(contentBox);
						listBox.add(row);

						subItems.push(...rendered.items);
						subTables.push(...rendered.tables);
						subImages.push(...rendered.images);
						subCodes.push(...rendered.codeBlocks);
						if (rendered.plainText) subPlain.push(marker + rendered.plainText);
					}

					blockMeta.set(listBox, {
						kind: "composite",
						items: subItems,
						tables: subTables,
						images: subImages,
						codeBlocks: subCodes,
						plainText: subPlain.join("\n"),
					});
					return listBox;
				}
			}

			return undefined;
		},
	});

	// Collect selectable items, tables, images, code blocks, and plain text in exact document order.
	const items: (TranscriptLink | ScrollableTable | MarkdownImage | MarkdownMath | MarkdownMermaid)[] = [];
	const tables: ScrollableTable[] = [];
	const images: MarkdownImageRef[] = [];
	const codeBlocks: CodeRenderable[] = [];
	const plainParts: string[] = [];
	const visited = new Set<Renderable>();
	let proseIdx = 0;

	for (const { kind, renderable } of md.blocks) {
		if (!renderable || visited.has(renderable)) continue;
		const meta = blockMeta.get(renderable);
		if (meta) {
			visited.add(renderable);
			if (meta.kind === "code") {
				codeBlocks.push(meta.code);
				if (meta.text) plainParts.push(meta.text);
			} else if (meta.kind === "table") {
				tables.push(meta.table);
				items.push(meta.table, ...meta.table.links);
				if (meta.plainText) plainParts.push(meta.plainText);
			} else {
				items.push(...meta.items);
				tables.push(...meta.tables);
				images.push(...meta.images);
				codeBlocks.push(...meta.codeBlocks);
				if (meta.plainText) plainParts.push(meta.plainText);
			}
			continue;
		}
		if ((kind === "paragraph" || kind === "heading") && renderable instanceof TextRenderable) {
			visited.add(renderable);
			const processed = proseQueue[proseIdx++];
			if (processed) {
				let line = renderable;
				if (options.math && processed.chunks.some(chunk => "math" in chunk)) {
					const view = new MathTextRenderable(ctx, {
						cache: options.math,
						width: availableWidth,
						chunks: processed.chunks,
					});
					// OpenTUI runs inlineHook after renderBlock. Only now are styled chunks and link ranges available.
					const parent = renderable.parent!;
					parent.add(view, parent.getChildren().indexOf(renderable));
					renderable.destroyRecursively();
					math.push({ view, indent });
					line = view;
				}
				items.push(...linksInChunks(line, processed.chunks, processed.links));
				if (processed.plainText) plainParts.push(processed.plainText);
			}
		} else if (kind === "html" && renderable instanceof TextRenderable) {
			visited.add(renderable);
			const raw = renderable.chunks.map(c => c.text).join("");
			if (raw) plainParts.push(raw);
		}
	}

	return {
		root: md,
		math,
		mermaid,
		items,
		tables,
		images,
		codeBlocks,
		plainText: plainParts.join("\n"),
	};
}

/** Render GFM Markdown via OpenTUI's native MarkdownRenderable with syntax highlighting, safe links, tables, and inline images. */
export function renderMarkdown(ctx: RenderContext, text: string, options: RenderMarkdownOptions): RenderedMarkdown {
	const source = clean(text);
	return renderMarkdownInternal(ctx, source, options);
}
