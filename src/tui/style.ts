import { MAX_LINK_URL_BYTES, RGBA, type Renderable } from "@opentui/core";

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
export type Span = {
	readonly text: string;
	readonly color?: ColorName;
	readonly bold?: boolean;
	readonly italic?: boolean;
	readonly strike?: boolean;
	readonly href?: string;
	/** Shared by every styled fragment of one Markdown link occurrence. */
	readonly destination?: { readonly raw: string };
};
export const span = (text: string, color?: ColorName, style: Pick<Span, "bold" | "italic" | "strike"> = {}): Span => ({
	text,
	...(color ? { color } : {}),
	...style,
});

export function spanHref(part: Span): string | undefined {
	return part.href && Buffer.byteLength(part.href) <= MAX_LINK_URL_BYTES ? part.href : undefined;
}

/** Whether `node` and every ancestor above it are visible. */
export function isVisible(node: Renderable): boolean {
	for (let cur: Renderable | null = node; cur; cur = cur.parent) {
		if (!cur.visible) return false;
	}
	return true;
}

/** Any interactable transcript item Alt-n/p can select. */
export interface Selectable {
	readonly node: Renderable;
	readonly kind?: string;
	/** Short label shown in the status line while selected. */
	readonly name: string;
	/** Whether this item is currently visible and reachable with Alt-n/p. */
	canSelect(): boolean;
	readonly openImage?: () => void;
	/** The renderable to scroll into view when selected (defaults to the item itself). */
	readonly scrollTarget?: Renderable;
	/** Toggle the item's open or folded state (z or Space). */
	toggle(): void;
	/** Highlight the item while Alt-n/p has it selected. */
	setSelected(value: boolean): void;
}
