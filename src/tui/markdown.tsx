import { attempt, Effect, fromPromise, runDetached } from "@/effect.ts";
import type { MathCache } from "./latex.ts";
import { InlineSpans, MarkdownMath, MathText, type MarkdownMathView, type MathTextRenderable } from "./math.tsx";
import { MarkdownMermaid, type MarkdownMermaidView, type MermaidCache } from "./mermaid.tsx";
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
import { MarkdownImage, type MarkdownImageView, type ResolvedMarkdownImage } from "./attachments.tsx";
import { CopyableBlock, quoteSource } from "./copyable.ts";
import { type ChunkLink, linksInChunks, type TranscriptLink } from "./links.tsx";
import { COLORS } from "./style.ts";
import { MarkdownTable, type ScrollableTable } from "./tables.tsx";

// Control characters (except tab and newline) and the bidi controls that can make text display as something else.
export const clean = (text: string): string =>
	text
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

export type MarkdownTableBlock = {
	readonly kind: "table";
	readonly header: ProcessedInline;
	readonly body: ProcessedInline;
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

export type MarkdownItem =
	| TranscriptLink
	| CopyableBlock
	| ScrollableTable
	| MarkdownImageView
	| MarkdownMathView
	| MarkdownMermaidView;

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
	const styles: Record<string, StyleDefinitionInput> = { default: { fg: baseFg } };
	function color(fg: typeof COLORS.text, ...scopes: string[]) {
		for (const scope of scopes) styles[scope] = { fg: dim ? COLORS.dim : fg };
	}

	color(
		COLORS.magenta,
		"keyword",
		"keyword.return",
		"keyword.operator",
		"keyword.function",
		"keyword.conditional",
		"keyword.conditional.ternary",
		"keyword.coroutine",
		"keyword.directive",
		"keyword.exception",
		"keyword.import",
		"keyword.modifier",
		"keyword.repeat",
		"keyword.type",
	);
	color(COLORS.green, "markup.raw.block", "markup.list.checked", "string", "character");
	color(COLORS.blue, "markup.link", "function", "function.call", "function.method", "function.method.call", "label");
	color(
		COLORS.cyan,
		"markup.raw",
		"markup.list",
		"markup.list.unchecked",
		"string.escape",
		"string.special",
		"character.special",
		"function.builtin",
		"type.builtin",
		"operator",
		"variable.member",
		"property",
		"module.builtin",
		"punctuation.special",
	);
	color(
		COLORS.yellow,
		"string.regexp",
		"constructor",
		"type",
		"number",
		"number.float",
		"boolean",
		"constant",
		"constant.builtin",
		"module",
		"tag.attribute",
		"attribute",
	);
	color(COLORS.red, "variable.builtin", "tag", "tag.builtin");
	color(COLORS.dim, "markup.quote", "punctuation", "punctuation.bracket", "punctuation.delimiter");
	for (let level = 1; level <= 6; level++) {
		styles[`markup.heading.${level}`] = { fg: dim ? COLORS.dim : level <= 2 ? COLORS.blue : COLORS.cyan, bold: true };
	}
	const link = { fg: dim ? COLORS.dim : COLORS.blue, underline: true };

	return {
		...styles,
		"markup.heading": { bold: true },
		"markup.strong": { bold: true },
		"markup.italic": { italic: true },
		"markup.strikethrough": { strikethrough: true },
		"markup.underline": { underline: true },
		"markup.link.label": link,
		"markup.link.url": { fg: COLORS.faint },
		conceal: { fg: COLORS.faint },
		"string.special.url": link,
		comment: { fg: COLORS.faint, italic: true },
		"comment.documentation": { fg: COLORS.dim, italic: true },
		variable: { fg: baseFg },
		"variable.parameter": { fg: baseFg, italic: true },
		"tag.delimiter": { fg: COLORS.faint },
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
	dispose(): Effect.Effect<void>;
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
	let disposal: Effect.Effect<void> | undefined;
	const originalHighlightOnce = treeSitterClient.highlightOnce.bind(treeSitterClient);
	treeSitterClient.highlightOnce = (content, filetype) =>
		Effect.runPromise(
			Effect.gen(function* () {
				if (disposed) return { highlights: [] };
				const result = yield* Effect.result(fromPromise(() => originalHighlightOnce(content, filetype)));
				if (disposed) return { highlights: [] };
				return yield* Effect.fromResult(result);
			}),
		);

	const dispose = () =>
		Effect.gen(function* () {
			if (disposal) return yield* disposal;
			disposed = true;
			resourcesByContext.delete(ctx);
			for (const s of [style, dimStyle, quoteStyle]) {
				attempt(() => s.destroy());
			}
			disposal = yield* Effect.cached(Effect.ignore(fromPromise(() => treeSitterClient.destroy())));
			yield* disposal;
		});

	ctx.once("destroy", () => {
		runDetached(dispose());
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
export function destroyMarkdownResources(ctx: RenderContext): Effect.Effect<void> {
	return Effect.suspend(() => resourcesByContext.get(ctx)?.dispose() ?? Effect.void);
}

// --- Lightweight CommonMark inline scanner for link boundaries, unresolved images, and inline local images ---

const ASCII_PUNCT = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function codeSpan(src: string, start: number) {
	let ticks = 1;
	while (src[start + ticks] === "`") ticks++;
	let i = start + ticks;
	while ((i = src.indexOf("`", i)) !== -1) {
		const close = i;
		while (src[i] === "`") i++;
		if (i - close === ticks) return { ticks, end: i };
	}
	return { ticks, end: start + ticks };
}

function escapedPunctuation(src: string, i: number) {
	return src[i] === "\\" && ASCII_PUNCT.test(src[i + 1] ?? "");
}

function readBracketed(src: string, open: number): { inner: string; end: number } | undefined {
	if (src[open] !== "[") return undefined;
	let depth = 0;
	let i = open;
	while (i < src.length) {
		const ch = src[i]!;
		if (escapedPunctuation(src, i)) {
			i += 2;
			continue;
		}
		if (ch === "`") {
			i = codeSpan(src, i).end;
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
			if (escapedPunctuation(src, i)) {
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
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (escapedPunctuation(raw, i)) {
			out += raw[++i];
		} else if (ch === "`") {
			const { ticks, end } = codeSpan(raw, i);
			const inner = raw.slice(i + ticks, end - ticks);
			if (end === i + ticks) out += raw.slice(i, end);
			else if (inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()) out += inner.slice(1, -1);
			else out += inner;
			i = end - 1;
		} else if (!"*_~".includes(ch)) {
			out += ch;
		}
	}
	return out;
}

type InlineToken = {
	kind: "image" | "linked-image" | "link";
	start: number;
	end: number;
	label: string;
	href: string | undefined;
	imgHref?: string;
};

function parseSingleImage(raw: string): { alt: string; href: string } | undefined {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("![")) return undefined;
	const bracket = readBracketed(trimmed, 1);
	if (!bracket) return undefined;
	const dest = readParenDest(trimmed, bracket.end);
	if (!dest || dest.end !== trimmed.length) return undefined;
	return { alt: stripInlineSyntax(bracket.inner), href: dest.href };
}

function scanInlineTokens(src: string): InlineToken[] {
	const tokens: InlineToken[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i]!;
		if (escapedPunctuation(src, i)) {
			i += 2;
			continue;
		}
		if (ch === "`") {
			i = codeSpan(src, i).end;
			continue;
		}
		if (ch === "<") {
			const close = src.indexOf(">", i + 1);
			if (close > i + 1 && !/[ \t\n<]/.test(src.slice(i + 1, close))) {
				i = close + 1;
				continue;
			}
		}
		const start = i++;
		const image = ch === "!";
		if (!image && ch !== "[") continue;
		const bracket = readBracketed(src, image ? i : start);
		if (!bracket) continue;
		const dest = readParenDest(src, bracket.end);
		const end = dest?.end ?? readBracketed(src, bracket.end)?.end;
		if (end === undefined) continue;

		const inner = !image && parseSingleImage(bracket.inner);
		const target = { start, end, href: dest?.href };
		if (inner) tokens.push({ ...target, kind: "linked-image", label: inner.alt, imgHref: inner.href });
		else tokens.push({ ...target, kind: image ? "image" : "link", label: stripInlineSyntax(bracket.inner) });
		i = end;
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
		if (tok.kind === "image" && tok.label === "") {
			out += src.slice(cursor, tok.start) + "![untitled]" + src.slice(tok.start + 3, tok.end);
			cursor = tok.end;
		} else if (tok.kind === "linked-image" && tok.label === "") {
			const replaced = src.slice(tok.start, tok.end).replace("![]", "![untitled]");
			out += src.slice(cursor, tok.start) + replaced;
			cursor = tok.end;
		}
	}
	return cursor === 0 ? src : out + src.slice(cursor);
}

// --- InlineHook link safety, compact labels, image fallback labels, and occurrence tracking ---

type ProcessedInline = {
	readonly spans: readonly MarkdownInlineSpan[];
	readonly links: readonly ChunkLink[];
	readonly plainText: string;
};

function urlTrailer(spans: readonly MarkdownInlineSpan[], index: number, expectedUrl?: string): string | undefined {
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

function processInlineSpans(input: readonly MarkdownInlineSpan[], source: string, dim: boolean): ProcessedInline {
	const tokens = scanInlineTokens(source);
	let tokenIndex = 0;
	const spans: MarkdownInlineSpan[] = [];
	const links: ChunkLink[] = [];
	const imageColor = dim ? COLORS.dim : COLORS.magenta;

	function emit(parts: MarkdownInlineSpan[], raw: string, image = false) {
		const url = safeLinkUrl(raw);
		const shown = parts.map(s => s.text).join("");
		if (!url) {
			for (const { link: _link, ...part } of parts) {
				part.attributes = (part.attributes ?? 0) & ~TextAttributes.UNDERLINE;
				if (image) part.fg = imageColor;
				spans.push(part);
			}
			if (shown !== raw) spans.push({ text: ` (${raw})`, fg: COLORS.faint, code: false });
			return;
		}

		const bare =
			!image &&
			(!shown.trim() ||
				shown === raw ||
				URL.parse(shown)?.href === url.href ||
				`mailto:${shown}` === raw ||
				`http://${shown}` === raw);
		if (bare) {
			parts = [{ text: compactLinkLabel(url), attributes: parts[0]?.attributes ?? 0, code: false }];
		}
		const indices: number[] = [];
		for (const part of parts) {
			indices.push(spans.length);
			spans.push({
				...part,
				fg: image ? imageColor : dim ? COLORS.dim : part.code ? COLORS.cyan : COLORS.blue,
				attributes: (part.attributes ?? 0) | TextAttributes.UNDERLINE,
				link: { url: url.href },
			});
		}
		if (indices.length) links.push({ href: url.href, raw, label: parts.map(part => part.text).join(""), indices });
	}

	for (let i = 0; i < input.length;) {
		const part = input[i]!;
		const url = part.link?.url || (part.text === " " && urlTrailer(input, i));
		if (!url) {
			spans.push(part.math !== undefined ? { ...part, fg: dim ? COLORS.dim : COLORS.cyan } : part);
			i++;
			continue;
		}
		const start = i;
		while (input[i]?.link?.url === url) i++;
		let remaining = input.slice(start, i);
		const trailer = urlTrailer(input, i, url);
		if (trailer) i += 4;

		// Native runs can merge adjacent links to the same URL. Recover occurrence boundaries from the source.
		for (let guard = 0; guard < 64; guard++) {
			const token = tokens[tokenIndex];
			const text = remaining.map(s => s.text).join("");
			const matches = token && (token.href === undefined || token.href === url);
			if (!matches || (token.kind !== "link" && !text.startsWith(token.label))) {
				emit(remaining, url);
				break;
			}
			tokenIndex++;
			const label = token.label;
			if (token.kind === "link" && (trailer || !label || label.length >= text.length || !text.startsWith(label))) {
				emit(remaining, url);
				break;
			}
			const { head, tail } = sliceSpansByChars(remaining, label.length);
			if (token.kind === "link") {
				emit(head, url);
			} else {
				const text = `[image: ${label || "untitled"}]`;
				const image: MarkdownInlineSpan[] = [{ text, fg: imageColor, code: false }];
				if (token.imgHref !== undefined && !safeLinkUrl(token.imgHref) && text !== token.imgHref) {
					image.push({ text: ` (${token.imgHref})`, fg: COLORS.faint, code: false });
				}
				emit(image, url, token.kind === "image");
			}
			if (!tail.length) break;
			remaining = tail;
		}
	}
	return { spans, links, plainText: spans.map(s => s.text).join("") };
}

// --- Table conversion from OpenTUI's native Zig GFM table parser to ScrollableTable ---

const spanWidth = (spans: readonly MarkdownInlineSpan[]) =>
	spans.reduce((width, part) => width + stringWidth(part.text), 0);

function extractLinkDefinitions(source: string): string {
	const defs: string[] = [];
	for (const line of source.split("\n")) {
		if (/^[ ]{0,3}\[[^\]]+\]:[ \t]+\S/.test(line)) defs.push(line);
	}
	return defs.join("\n");
}

function buildTableBlock(
	rows: readonly (readonly (ProcessedInline | undefined)[])[],
	alignments: readonly ("left" | "center" | "right")[],
): { readonly block: MarkdownTableBlock; readonly plainText: string } {
	// Bound padding so a single long value cannot inflate every other row.
	const cellWidths = rows.map(row => row.map(cell => spanWidth(cell?.spans ?? [])));
	const widths = (cellWidths[0] ?? []).map((_, column) =>
		Math.min(
			80,
			cellWidths.reduce((max, row) => Math.max(max, row[column] ?? 0), 0),
		),
	);
	const divider = widths.map(width => "─".repeat(width)).join("─┼─");
	let width = Math.max(1, stringWidth(divider));
	const formatRows = (first: number, end: number, includeDivider: boolean): ProcessedInline => {
		const spans: MarkdownInlineSpan[] = [];
		const links: ChunkLink[] = [];
		if (includeDivider) spans.push({ text: divider, fg: COLORS.faint, code: false });

		for (let row = first; row < end; row++) {
			if (row || includeDivider) spans.push({ text: "\n", code: false });
			const rowStart = spans.length;
			for (const [column, cell] of rows[row]!.entries()) {
				if (column) spans.push({ text: " │ ", fg: COLORS.faint, code: false });
				const extra = Math.max(0, widths[column]! - cellWidths[row]![column]!);
				const align = alignments[column];
				const left = align === "right" ? extra : align === "center" ? extra >> 1 : 0;
				if (left) spans.push({ text: " ".repeat(left), code: false });
				if (cell) {
					const offset = spans.length;
					spans.push(...cell.spans);
					for (const link of cell.links) {
						links.push({ ...link, indices: link.indices.map(index => index + offset) });
					}
				}
				if (extra > left) spans.push({ text: " ".repeat(extra - left), code: false });
			}
			width = Math.max(width, spanWidth(spans.slice(rowStart)));
		}
		return { spans, links, plainText: spans.map(part => part.text).join("") };
	};

	const header = formatRows(0, Math.min(1, rows.length), false);
	const body = formatRows(1, rows.length, true);
	const block: MarkdownTableBlock = { kind: "table", header, body, width, rows: rows.length + 1, gapBefore: 0 };
	return { block, plainText: `${header.plainText}\n${body.plainText}` };
}

// --- Inline local image splitting for paragraphs, headings, blockquotes, and lists ---

type SplitSegment =
	| { readonly kind: "prose"; readonly source: string }
	| { readonly kind: "image"; readonly resolved: ResolvedMarkdownImage };

function trimProseAroundImage(text: string, trimStart: boolean, trimEnd: boolean): string {
	if (trimStart) text = text.replace(/^[ \t\n]+/, "");
	if (trimEnd) text = text.replace(/(?<![ \t\n])[ \t\n]+$/, "");
	return text;
}

function splitParagraphImages(
	raw: string,
	resolveImage: NonNullable<RenderMarkdownOptions["resolveImage"]>,
): SplitSegment[] | undefined {
	const tokens = scanInlineTokens(raw);
	const segments: SplitSegment[] = [];
	let cursor = 0;

	for (const tok of tokens) {
		if (tok.kind !== "image" || tok.href === undefined) continue;
		const resolved = resolveImage({ alt: tok.label, href: tok.href });
		if (!resolved) continue;
		const before = trimProseAroundImage(raw.slice(cursor, tok.start), segments.length > 0, true);
		if (before.trim()) segments.push({ kind: "prose", source: before });
		segments.push({ kind: "image", resolved });
		cursor = tok.end;
	}

	if (!segments.length) return undefined;
	const after = trimProseAroundImage(raw.slice(cursor), true, false);
	if (after.trim()) segments.push({ kind: "prose", source: after });
	return segments;
}

type ListRow = { readonly marker: string; readonly children: readonly DocumentBlock[] };

type DocumentBlock =
	| { readonly kind: "prose"; readonly inline: ProcessedInline }
	| { readonly kind: "math" | "mermaid" | "html"; readonly text: string }
	| { readonly kind: "rule" }
	| { readonly kind: "code"; readonly text: string; readonly lang: string }
	| { readonly kind: "image"; readonly image: ResolvedMarkdownImage }
	| { readonly kind: "table"; readonly table: MarkdownTableBlock; readonly text: string }
	| { readonly kind: "quote"; readonly source: string; readonly children: readonly DocumentBlock[] }
	| { readonly kind: "imageParagraph"; readonly children: readonly DocumentBlock[] }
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
		const convert = (block: NativeMarkdownBlock, quotes = 0): DocumentBlock[] => {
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
					return [{ kind: "prose", inline: parsed.inline }];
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
							return column < row.children.length ? cells[cellIndex++] : undefined;
						}),
					);
					const { block: table, plainText } = buildTableBlock(rows, node.columnAlignments ?? []);
					return [{ kind: "table", table, text: plainText }];
				}
				case "quote":
					return [
						{
							kind: "quote",
							source: quoteSource(block.raw, quotes + 1),
							children: block.children.flatMap(child => convert(child, quotes + 1)),
						},
					];
				case "list": {
					const start = block.start ?? 1;
					const markerWidth = block.ordered ? `${start + Math.max(0, block.children.length - 1)}`.length + 1 : 1;
					const rows = block.children.map((item, i) => {
						const task = item.checked === undefined ? "" : item.checked ? " [x]" : " [ ]";
						const marker = (block.ordered ? `${start + i}.`.padStart(markerWidth) : "-") + task + " ";
						return { marker, children: item.children.flatMap(child => convert(child, quotes)) };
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

/** Render native Markdown fragments while highlighting just the focused link occurrence. */
export function MarkdownInline(props: {
	readonly inline: ProcessedInline;
	readonly focus: ChunkLink | undefined;
	readonly dim?: boolean | undefined;
}): JSX.Element {
	return <InlineSpans spans={props.inline.spans} dim={props.dim} focus={props.focus} />;
}

function Prose(props: {
	readonly block: Extract<DocumentBlock, { kind: "prose" }>;
	readonly width: number;
	readonly indent: number;
	readonly dim: boolean;
	readonly cache: MathCache | undefined;
	readonly register: (refs: BlockRefs) => void;
}): JSX.Element {
	const [focus, setFocus] = createSignal<ChunkLink>();
	return (
		<Show
			when={props.cache && props.block.inline.spans.some(part => part.math !== undefined) ? props.cache : undefined}
			keyed
			fallback={
				<text
					wrapMode="word"
					flexShrink={0}
					ref={node => props.register({ items: linksInChunks(node, props.block.inline.links, setFocus) })}
				>
					<MarkdownInline inline={props.block.inline} dim={props.dim} focus={focus()} />
				</text>
			}
		>
			{(cache: MathCache) => (
				<MathText
					cache={cache}
					width={props.width}
					dim={props.dim}
					spans={props.block.inline.spans}
					focus={focus()}
					ref={view =>
						props.register({
							items: linksInChunks(view, props.block.inline.links, setFocus),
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
			const kind = !block.lang || block.lang === "text" ? "text" : "code";
			const [selected, setSelected] = createSignal(false);
			const edge = () => (selected() ? COLORS.blue : COLORS.faint);
			return (
				<box flexDirection="column" flexShrink={0} width="100%">
					<Show when={block.lang}>
						<text fg={edge()} wrapMode="none" flexShrink={0} selectable={false}>{`╭ ${block.lang}`}</text>
					</Show>
					<box
						flexDirection="column"
						flexShrink={0}
						width="100%"
						border={["left"]}
						borderColor={edge()}
						paddingLeft={1}
					>
						<code
							ref={code =>
								register({ codeBlocks: [code], items: [new CopyableBlock(code, kind, block.text, setSelected)] })
							}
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
		case "quote": {
			const [selected, setSelected] = createSignal(false);
			return (
				<box
					ref={node => register({ items: [new CopyableBlock(node, "quote", block.source, setSelected)] })}
					flexDirection="column"
					flexShrink={0}
					width="100%"
					minHeight={1}
					border={["left"]}
					borderColor={selected() ? COLORS.blue : COLORS.faint}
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
		}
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
