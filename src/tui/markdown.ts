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
export type MarkdownBlock = MarkdownProseBlock | MarkdownTableBlock;

const joinLines = (lines: readonly Line[]): Span[] => lines.flatMap((line, i) => (i ? [span("\n"), ...line] : line));

// Let the terminal open links on demand. Never pass arbitrary application schemes through.
function linked(spans: Span[], href: string): Span[] {
	if (href.startsWith("//") || /[\t\n\\]/.test(href)) return spans;
	const url = URL.parse(href, href.startsWith("/") ? "file:///" : undefined);
	if (!url || !["https:", "http:", "mailto:", "file:"].includes(url.protocol)) return spans;
	if (url.protocol === "file:" && url.host) return spans;
	return spans.map(s => ({ ...s, href: url.href }));
}

/** Render GFM markdown as styled spans; text is kept literal and URLs are shown, never loaded. */
export function markdown(text: string): Span[] {
	const source = clean(text);
	try {
		return joinLines(blocks(lexer(source)));
	} catch {
		// A deeply nested model response should still be readable on replay.
		return [span(source)];
	}
}

/** Render GFM markdown split at top-level tables so prose wraps while tables scroll horizontally. */
export function markdownBlocks(text: string): MarkdownBlock[] {
	const source = clean(text);
	let tokens: readonly Token[];
	try {
		tokens = lexer(source);
	} catch {
		return [{ kind: "prose", spans: [span(source)], gapBefore: 0 }];
	}
	const result: MarkdownBlock[] = [];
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
		if (prose.length) {
			for (let i = 1; i < gap; i++) prose.push([]);
		} else {
			proseGap = result.length ? Math.max(0, gap - 1) : 0;
		}
		prose.push(...block(token));
		gap = trailingNewlines(token.raw);
	}
	flushProse();
	return result;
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
				const label = linked(inline(t.tokens, { ...style, color: "blue" }), t.href);
				const shown = label.map(s => s.text).join("");
				return shown === t.href || `mailto:${shown}` === t.href ? label : [...label, span(` (${t.href})`, "faint")];
			}
			case "image": {
				const t = token as Tokens.Image;
				return [
					...linked([span(`[image: ${t.text || "untitled"}]`, "magenta")], t.href),
					span(` (${t.href})`, "faint"),
				];
			}
			case "html":
				return [span(token.raw, "dim")];
			default:
				return [{ text: token.raw, ...style }];
		}
	});
}
