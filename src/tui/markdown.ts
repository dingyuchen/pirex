import { MAX_LINK_URL_BYTES } from "@opentui/core";
import stringWidth from "string-width";
import { lexer, type Token, type Tokens } from "marked";
import { type ColorName, span, type Span } from "./style.js";

type Line = Span[];
type Style = Omit<Span, "text">;

// Control characters (except tab and newline) and the bidi controls that can make text display as something else.
export const clean = (text: string) =>
	text
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
const trailingNewlines = (raw: string) => raw.length - raw.replace(/\n+$/, "").length;
const width = (spans: readonly Span[]) => spans.reduce((n, s) => n + stringWidth(s.text), 0);
const tint = (lines: Line[], color: ColorName): Line[] =>
	lines.map(line => line.map(s => (s.color ? s : { ...s, color })));
const indent = (lines: Line[], first: Span, rest: Span): Line[] => lines.map((line, i) => [i ? rest : first, ...line]);

export type MarkdownProseBlock = { readonly kind: "prose"; readonly spans: Span[]; readonly gapBefore: number };
export type MarkdownTableBlock = {
	readonly kind: "table";
	readonly header: Span[];
	readonly body: Span[];
	readonly width: number;
	readonly rows: number;
	readonly gapBefore: number;
};
export type MarkdownImageBlock<T = unknown> = {
	readonly kind: "image";
	readonly alt: string;
	readonly href: string;
	readonly image: T;
	readonly indent: number;
	readonly gapBefore: number;
};
export type MarkdownBlock<T = never> = [T] extends [never]
	? MarkdownProseBlock | MarkdownTableBlock
	: MarkdownProseBlock | MarkdownTableBlock | MarkdownImageBlock<T>;
export type MarkdownBlocksOptions<T> = {
	/** Resolve a Markdown image token for inline rendering; returning undefined keeps the inline fallback link/text. */
	readonly resolveImage?: (image: { readonly alt: string; readonly href: string }) => T | undefined;
};

type Part<T> =
	| { readonly kind: "line"; readonly spans: Line }
	| { readonly kind: "image"; readonly alt: string; readonly href: string; readonly image: T; readonly indent: number };

const joinLines = (lines: readonly Line[]): Span[] => lines.flatMap((line, i) => (i ? [span("\n"), ...line] : line));

// Keep the destination available for keyboard focus and terminal hyperlinks without printing it inline.
function linked(spans: Span[], href: string): Span[] {
	const shown = spans.map(s => s.text).join("");
	const plain = () => (shown === href ? spans : [...spans, span(` (${href})`, "faint")]);
	if (href.startsWith("//") || /[\t\n\\]/.test(href)) return plain();
	const url = URL.parse(href, href.startsWith("/") ? "file:///" : undefined);
	if (!url || !["https:", "http:", "mailto:", "file:"].includes(url.protocol)) return plain();
	if ((url.protocol === "file:" && url.host) || Buffer.byteLength(url.href) > MAX_LINK_URL_BYTES) return plain();

	const destination = { raw: href };
	if (
		!shown.trim() ||
		shown === href ||
		URL.parse(shown)?.href === url.href ||
		`mailto:${shown}` === href ||
		`http://${shown}` === href
	) {
		const leaf = url.pathname.split("/").filter(Boolean).at(-1);
		const label =
			url.protocol === "mailto:"
				? `email · ${url.pathname.split("@").at(-1)}`
				: url.host
					? url.host.replace(/^www\./i, "") + (leaf ? "/" + leaf : "")
					: leaf || "file";
		const chars = [...label];
		spans = [{ ...spans[0], color: "blue", text: chars.length > 44 ? chars.slice(0, 43).join("") + "…" : label }];
	}
	return spans.map(s => ({ ...s, href: url.href, destination }));
}

/** Render GFM markdown as styled spans without loading remote content. */
export function markdown(text: string): Span[] {
	const source = clean(text);
	try {
		return joinLines(blocks(lexer(source)));
	} catch {
		// A deeply nested model response should still be readable on replay.
		return [span(source)];
	}
}

/** Render GFM markdown split at top-level tables and resolved inline images so prose wraps around them. */
export function markdownBlocks<T = never>(text: string, options?: MarkdownBlocksOptions<T>): MarkdownBlock<T>[] {
	const source = clean(text);
	let tokens: readonly Token[];
	try {
		tokens = lexer(source);
	} catch {
		return [{ kind: "prose", spans: [span(source)], gapBefore: 0 }];
	}
	const resolveImage = options?.resolveImage;
	const result: (MarkdownProseBlock | MarkdownTableBlock | MarkdownImageBlock<T>)[] = [];
	let prose: Line[] = [];
	let proseGap = 0;
	let gap = 0;
	const flushProse = (): void => {
		if (!prose.length) return;
		result.push({ kind: "prose", spans: joinLines(prose), gapBefore: proseGap });
		prose = [];
		proseGap = 0;
	};
	for (const token of tokens) {
		if (token.type === "space") {
			gap += trailingNewlines(token.raw);
			continue;
		}
		if (token.type === "checkbox" || token.type === "def") continue;
		if (token.type === "table") {
			flushProse();
			const lines = table(token as Tokens.Table);
			const [header = [], ...rest] = lines;
			result.push({
				kind: "table",
				header,
				body: joinLines(rest),
				width: Math.max(1, ...lines.map(width)),
				rows: lines.length,
				gapBefore: result.length ? Math.max(0, gap - 1) : 0,
			});
			gap = trailingNewlines(token.raw);
			continue;
		}
		if (!resolveImage) {
			if (prose.length) {
				for (let i = 1; i < gap; i++) prose.push([]);
			} else {
				proseGap = result.length ? Math.max(0, gap - 1) : 0;
			}
			prose.push(...block(token));
			gap = trailingNewlines(token.raw);
			continue;
		}
		const parts = blockParts(token, resolveImage);
		let pendingGap = result.length || prose.length ? Math.max(0, gap - 1) : 0;
		for (const part of parts) {
			if (part.kind === "line") {
				if (!prose.length && !part.spans.length) {
					if (result.length) pendingGap++;
					continue;
				}
				if (prose.length) {
					for (let i = 0; i < pendingGap; i++) prose.push([]);
				} else {
					proseGap = result.length ? pendingGap : 0;
				}
				prose.push(part.spans);
				pendingGap = 0;
			} else {
				while (prose.length && !prose.at(-1)!.length) {
					prose.pop();
					pendingGap++;
				}
				flushProse();
				result.push({
					kind: "image",
					alt: part.alt,
					href: part.href,
					image: part.image,
					indent: part.indent,
					gapBefore: result.length ? pendingGap : 0,
				});
				pendingGap = 0;
			}
		}
		gap = trailingNewlines(token.raw);
	}
	flushProse();
	return result as MarkdownBlock<T>[];
}

function split(spans: readonly Span[]): Line[] {
	const lines: Line[] = [[]];
	for (const s of spans)
		s.text.split("\n").forEach((part, i) => {
			if (i) lines.push([]);
			if (part) lines.at(-1)!.push({ ...s, text: part });
		});
	return lines;
}

const isBlankLine = (line: Line): boolean => line.every(s => /^[ \t]*$/.test(s.text));

function trimLineStart(line: Line): Line {
	const out = [...line];
	while (out.length) {
		const first = out[0]!;
		const trimmed = first.text.replace(/^[ \t]+/, "");
		if (trimmed) {
			out[0] = trimmed === first.text ? first : { ...first, text: trimmed };
			break;
		}
		out.shift();
	}
	return out;
}

function trimLineEnd(line: Line): Line {
	const out = [...line];
	while (out.length) {
		const last = out.at(-1)!;
		const trimmed = last.text.replace(/[ \t]+$/, "");
		if (trimmed) {
			out[out.length - 1] = trimmed === last.text ? last : { ...last, text: trimmed };
			break;
		}
		out.pop();
	}
	return out;
}

function linesToParts<T>(lines: readonly Line[]): Part<T>[] {
	return lines.map(spans => ({ kind: "line", spans }));
}

function blocksParts<T>(
	tokens: readonly Token[],
	resolveImage: NonNullable<MarkdownBlocksOptions<T>["resolveImage"]>,
): Part<T>[] {
	const out: Part<T>[] = [];
	let gap = 0;
	for (const token of tokens) {
		if (token.type === "space") {
			gap += trailingNewlines(token.raw);
			continue;
		}
		if (token.type === "checkbox" || token.type === "def") continue;
		if (out.length) for (let i = 1; i < gap; i++) out.push({ kind: "line", spans: [] });
		out.push(...blockParts(token, resolveImage));
		gap = trailingNewlines(token.raw);
	}
	return out;
}

function blockParts<T>(token: Token, resolveImage: NonNullable<MarkdownBlocksOptions<T>["resolveImage"]>): Part<T>[] {
	switch (token.type) {
		case "paragraph":
		case "text":
			return "tokens" in token && token.tokens
				? inlineParts(token.tokens, {}, resolveImage)
				: linesToParts(split([span(token.text)]));
		case "heading": {
			const t = token as Tokens.Heading;
			const style: Style = { color: t.depth <= 2 ? "blue" : "cyan", bold: true };
			return inlineParts(t.tokens, style, resolveImage);
		}
		case "blockquote":
			return blocksParts((token as Tokens.Blockquote).tokens, resolveImage).map((part): Part<T> =>
				part.kind === "line"
					? {
							kind: "line",
							spans: [span("│ ", "faint"), ...part.spans.map(s => (s.color ? s : { ...s, color: "dim" as const }))],
						}
					: { ...part, indent: part.indent + 2 },
			);
		case "list": {
			const t = token as Tokens.List;
			const start = typeof t.start === "number" ? t.start : 1;
			return t.items.flatMap((item, i): Part<T>[] => {
				const marker = (t.ordered ? `${start + i}. ` : "• ") + (item.task ? (item.checked ? "[x] " : "[ ] ") : "");
				const markerWidth = [...marker].length;
				const pad = span(" ".repeat(markerWidth));
				const raw = blocksParts(item.tokens, resolveImage);
				const out: Part<T>[] = [];
				let marked = false;
				for (const part of raw) {
					if (part.kind === "line") {
						out.push({ kind: "line", spans: [marked ? pad : span(marker, "cyan"), ...part.spans] });
						marked = true;
					} else {
						if (!marked) {
							out.push({ kind: "line", spans: [span(marker.trimEnd(), "cyan")] });
							marked = true;
						}
						out.push({ ...part, indent: part.indent + markerWidth });
					}
				}
				return t.loose && i ? [{ kind: "line", spans: [] }, ...out] : out;
			});
		}
		default:
			return linesToParts(block(token));
	}
}

function inlineParts<T>(
	tokens: readonly Token[],
	style: Style,
	resolveImage: NonNullable<MarkdownBlocksOptions<T>["resolveImage"]>,
): Part<T>[] {
	const out: Part<T>[] = [];
	let spans: Span[] = [];
	let afterImage = false;
	const flush = (beforeImage: boolean): void => {
		if (!spans.length) return;
		const lines = split(spans);
		spans = [];
		if (afterImage) {
			while (lines.length && isBlankLine(lines[0]!)) lines.shift();
			if (lines.length) lines[0] = trimLineStart(lines[0]!);
		}
		if (beforeImage) {
			while (lines.length && isBlankLine(lines.at(-1)!)) lines.pop();
			if (lines.length) lines[lines.length - 1] = trimLineEnd(lines.at(-1)!);
		}
		for (const line of lines) out.push({ kind: "line", spans: line });
	};
	const visit = (list: readonly Token[], current: Style): void => {
		for (const token of list) {
			switch (token.type) {
				case "text":
					if ("tokens" in token && token.tokens) visit(token.tokens, current);
					else spans.push({ text: token.text, ...current });
					break;
				case "escape":
					spans.push({ text: token.text, ...current });
					break;
				case "strong":
					visit((token as Tokens.Strong).tokens, { ...current, bold: true });
					break;
				case "em":
					visit((token as Tokens.Em).tokens, { ...current, italic: true });
					break;
				case "del":
					visit((token as Tokens.Del).tokens, { ...current, strike: true });
					break;
				case "codespan":
					spans.push({ text: token.text, ...current, color: "cyan" });
					break;
				case "br":
					spans.push(span("\n"));
					break;
				case "link": {
					const t = token as Tokens.Link;
					spans.push(...linked(inline(t.tokens, { ...current, color: "blue" }), t.href));
					break;
				}
				case "image": {
					const t = token as Tokens.Image;
					const resolved = resolveImage({ alt: t.text, href: t.href });
					if (resolved !== undefined) {
						flush(true);
						out.push({ kind: "image", alt: t.text, href: t.href, image: resolved, indent: 0 });
						afterImage = true;
					} else {
						spans.push(...linked([span(`[image: ${t.text || "untitled"}]`, "magenta")], t.href));
					}
					break;
				}
				case "html":
					spans.push(span(token.raw, "dim"));
					break;
				default:
					spans.push({ text: token.raw, ...current });
					break;
			}
		}
	};
	visit(tokens, style);
	flush(false);
	return out;
}

function blocks(tokens: readonly Token[]): Line[] {
	const out: Line[] = [];
	let gap = 0;
	for (const token of tokens) {
		if (token.type === "space") {
			gap += trailingNewlines(token.raw);
			continue;
		}
		if (token.type === "checkbox" || token.type === "def") continue;
		if (out.length) for (let i = 1; i < gap; i++) out.push([]);
		out.push(...block(token));
		gap = trailingNewlines(token.raw);
	}
	return out;
}

function block(token: Token): Line[] {
	switch (token.type) {
		case "paragraph":
		case "text":
			return split("tokens" in token && token.tokens ? inline(token.tokens) : [span(token.text)]);
		case "heading": {
			const t = token as Tokens.Heading;
			const style: Style = { color: t.depth <= 2 ? "blue" : "cyan", bold: true };
			return split(inline(t.tokens, style));
		}
		case "code": {
			const t = token as Tokens.Code;
			const body = t.text
				.split("\n")
				.map((line): Line => [span("│ ", "faint"), ...(line ? [span(line, "green")] : [])]);
			return t.lang ? [[span(`╭ ${t.lang}`, "faint")], ...body] : body;
		}
		case "blockquote":
			return indent(tint(blocks((token as Tokens.Blockquote).tokens), "dim"), span("│ ", "faint"), span("│ ", "faint"));
		case "list": {
			const t = token as Tokens.List;
			const start = typeof t.start === "number" ? t.start : 1;
			return t.items.flatMap((item, i) => {
				const marker = (t.ordered ? `${start + i}. ` : "• ") + (item.task ? (item.checked ? "[x] " : "[ ] ") : "");
				const lines = indent(blocks(item.tokens), span(marker, "cyan"), span(" ".repeat([...marker].length)));
				return t.loose && i ? [[], ...lines] : lines;
			});
		}
		case "table":
			return table(token as Tokens.Table);
		case "hr":
			return [[span("─".repeat(40), "faint")]];
		case "html":
			return split([span(token.raw.replace(/\n+$/, ""), "dim")]);
		default:
			return split([span(token.raw.replace(/\n+$/, ""))]);
	}
}

function table(t: Tokens.Table): Line[] {
	const header = t.header.map(cell => inline(cell.tokens, { bold: true }));
	const rows = t.rows.map(row => row.map(cell => inline(cell.tokens)));
	// Bound padding so a single long value cannot inflate every other row.
	const widths = header.map((cell, c) =>
		Math.min(
			80,
			rows.reduce((w, row) => Math.max(w, width(row[c] ?? [])), width(cell)),
		),
	);
	const pad = (cell: Span[], c: number): Span[] => {
		const extra = Math.max(0, widths[c]! - width(cell));
		const left = t.align[c] === "right" ? extra : t.align[c] === "center" ? extra >> 1 : 0;
		return [span(" ".repeat(left)), ...cell, span(" ".repeat(extra - left))];
	};
	const row = (cells: Span[][]): Line =>
		cells.flatMap((cell, c) => [...(c ? [span(" │ ", "faint")] : []), ...pad(cell, c)]);
	return [row(header), [span(widths.map(w => "─".repeat(w)).join("─┼─"), "faint")], ...rows.map(row)];
}

function inline(tokens: readonly Token[], style: Style = {}): Span[] {
	return tokens.flatMap((token): Span[] => {
		switch (token.type) {
			case "text":
				return "tokens" in token && token.tokens ? inline(token.tokens, style) : [{ text: token.text, ...style }];
			case "escape":
				return [{ text: token.text, ...style }];
			case "strong":
				return inline((token as Tokens.Strong).tokens, { ...style, bold: true });
			case "em":
				return inline((token as Tokens.Em).tokens, { ...style, italic: true });
			case "del":
				return inline((token as Tokens.Del).tokens, { ...style, strike: true });
			case "codespan":
				return [{ text: token.text, ...style, color: "cyan" }];
			case "br":
				return [span("\n")];
			case "link": {
				const t = token as Tokens.Link;
				return linked(inline(t.tokens, { ...style, color: "blue" }), t.href);
			}
			case "image": {
				const t = token as Tokens.Image;
				return linked([span(`[image: ${t.text || "untitled"}]`, "magenta")], t.href);
			}
			case "html":
				return [span(token.raw, "dim")];
			default:
				return [{ text: token.raw, ...style }];
		}
	});
}
