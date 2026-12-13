import { RGBA, StyledText, type TextChunk, bold as boldChunk, fg, italic, strikethrough } from "@opentui/core";

// Keep ANSI indices and default color intents intact so live terminal theme changes repaint existing rows.
// Snapshots are fallbacks for renderers that need RGB (e.g. headless tests).
export const COLORS = {
	text: RGBA.defaultForeground("#c0caf5"),
	bg: RGBA.defaultBackground("#1a1b26"),
	dim: RGBA.fromIndex(8, "#8a92bd"),
	faint: RGBA.fromIndex(8, "#565f89"),
	cyan: RGBA.fromIndex(6, "#7dcfff"),
	blue: RGBA.fromIndex(4, "#7aa2f7"),
	green: RGBA.fromIndex(2, "#9ece6a"),
	red: RGBA.fromIndex(1, "#f7768e"),
	yellow: RGBA.fromIndex(3, "#e0af68"),
	magenta: RGBA.fromIndex(5, "#bb9af7"),
} as const;
export type ColorName = keyof typeof COLORS;

/** A piece of a line: text in a color, with optional text attributes. */
export type Span = { readonly text: string; readonly color?: ColorName; readonly bold?: boolean; readonly italic?: boolean; readonly strike?: boolean };
export const span = (text: string, color?: ColorName, style: Pick<Span, "bold" | "italic" | "strike"> = {}): Span => ({
	text,
	...(color ? { color } : {}),
	...style,
});

export function styled(spans: readonly Span[], defaultColor: ColorName = "text"): StyledText {
	const chunks: TextChunk[] = spans.map((part) => {
		let chunk = fg(COLORS[part.color ?? defaultColor])(part.text);
		if (part.bold) chunk = boldChunk(chunk);
		if (part.italic) chunk = italic(chunk);
		if (part.strike) chunk = strikethrough(chunk);
		return chunk;
	});
	return new StyledText(chunks);
}
