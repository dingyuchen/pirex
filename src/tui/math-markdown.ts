import { Marked, type Token } from "marked";

export type MarkdownMathBlock = { kind: "math"; latex: string; display: boolean };

// Keep math opaque to OpenTUI's Markdown parser (especially backslashes, underscores and pipes).
const lexer = new Marked({
	extensions: [
		{
			name: "displayMath",
			level: "block",
			start(src) {
				return src.search(/\n {0,3}(?:\$\$|\\\[)/) + 1 || undefined;
			},
			tokenizer(src) {
				const match = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(src);
				if (match) return { type: "displayMath", raw: match[0], text: (match[1] ?? match[2]!).trim() };
				return undefined;
			},
		},
		{
			name: "inlineMath",
			level: "inline",
			start(src) {
				const index = src.search(/\$|\\\(/);
				return index < 0 ? undefined : index;
			},
			tokenizer(src) {
				const match = /^(?:\\\((.+?)\\\)|\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?![\d$]))/.exec(src);
				if (match) return { type: "inlineMath", raw: match[0], text: match[1] ?? match[2]! };
				return undefined;
			},
		},
	],
});

export function protectMath(source: string) {
	const formulas = new Map<string, MarkdownMathBlock>();
	let prefix = "\uE000";
	while (source.includes(prefix)) prefix += "\uE001";
	const pattern = new RegExp("(" + prefix + "[0-9]+\\uE002)", "g");
	function marker(latex: string, display: boolean) {
		const key = prefix + formulas.size + "\uE002";
		formulas.set(key, { kind: "math", latex, display });
		return key;
	}
	function replace(token: Token): string {
		if (token.type === "inlineMath") return marker(String(token["text"]), false);
		if (token.type === "displayMath" || (token.type === "code" && token.lang?.trim() === "math"))
			return "\n\n" + marker(token.text, true) + "\n\n";
		// Lists and quotes are parsed recursively after removing their markers.
		if (
			!["paragraph", "heading", "em", "strong", "del", "link", "text"].includes(token.type) ||
			!("tokens" in token) ||
			!token.tokens
		)
			return token.raw;
		let offset = 0,
			result = "";
		for (const child of token.tokens) {
			const index = token.raw.indexOf(child.raw, offset);
			if (index < 0) continue;
			result += token.raw.slice(offset, index) + replace(child);
			offset = index + child.raw.length;
		}
		return result + token.raw.slice(offset);
	}
	const content = /\$|\\[([]|(?:`{3,}|~{3,})\s*math/.test(source) ? lexer.lexer(source).map(replace).join("") : source;
	return { content, formulas, pattern };
}
