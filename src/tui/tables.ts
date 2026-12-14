// Horizontally scrollable Markdown table: prose wraps around it while the table keeps true column alignment.
// Uses a native horizontal ScrollBox (so vertical wheel bubbles up to the transcript and horizontal wheel / Shift+wheel
// pans only the table) paired with a thin 1-row draggable scrollbar (`─` track, `━` thumb) shown only when overflowing.
import { linksIn, type TranscriptLink } from "./links.js";
import { BoxRenderable, type MouseEvent, type RenderContext, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import type { MarkdownTableBlock } from "./markdown.js";
import { highlight, isVisible, type Selectable, span, type Span, styled } from "./style.js";

/** Columns panned per ← / → or Ctrl+B / Ctrl+F press while a table is selected. */
export const TABLE_PAN_STEP = 6;

export type ScrollableTableOptions = {
	dim?: boolean;
	onChange?: () => void;
};

/** One rendered Markdown table that scrolls horizontally when wider than its container. */
export class ScrollableTable extends BoxRenderable implements Selectable {
	readonly name = "table";
	readonly links: TranscriptLink[];
	readonly scrollTarget: ScrollBoxRenderable;
	readonly #header: TextRenderable;
	readonly #body: TextRenderable;
	readonly #bar: TextRenderable;
	readonly #headerSpans: readonly Span[];
	readonly #tableWidth: number;
	readonly #defaultColor: "dim" | "text";
	readonly #onChange: (() => void) | undefined;
	#viewportWidth: number;
	#scrollLeft = 0;
	#selected = false;
	#dragOffset: number | undefined;

	constructor(ctx: RenderContext, table: MarkdownTableBlock, width: number, options: ScrollableTableOptions = {}) {
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			width: "100%",
			...(table.gapBefore ? { marginTop: table.gapBefore } : {}),
		});
		this.#headerSpans = table.header;
		this.#tableWidth = Math.max(1, table.width);
		this.#viewportWidth = Math.max(1, width);
		this.#defaultColor = options.dim ? "dim" : "text";
		this.#onChange = options.onChange;

		this.scrollTarget = new ScrollBoxRenderable(ctx, {
			scrollX: true,
			scrollY: false,
			width: "100%",
			height: Math.max(1, table.rows),
			flexShrink: 0,
			verticalScrollbarOptions: { visible: false },
			horizontalScrollbarOptions: { visible: false },
		});
		this.scrollTarget.horizontalScrollBar.onChange = position => {
			const clamped = Math.max(0, Math.min(Math.round(position), this.maxScroll));
			if (clamped !== this.#scrollLeft) {
				this.#scrollLeft = clamped;
				this.#drawBar();
			}
		};

		this.#header = new TextRenderable(ctx, {
			content: styled(this.#headerSpans, this.#defaultColor),
			wrapMode: "none",
			width: this.#tableWidth,
			height: 1,
			flexShrink: 0,
		});
		this.#body = new TextRenderable(ctx, {
			content: styled(table.body, this.#defaultColor),
			wrapMode: "none",
			width: this.#tableWidth,
			height: Math.max(0, table.rows - 1),
			flexShrink: 0,
		});
		const reveal = (x: number, width: number) => {
			if (x < this.scrollLeft || x + width > this.scrollLeft + this.#viewportWidth) this.scrollTo(x);
		};
		this.links = [
			...linksIn(this.#header, table.header, this.#defaultColor, reveal),
			...linksIn(this.#body, table.body, this.#defaultColor, reveal),
		];
		this.scrollTarget.content.add(this.#header);
		if (table.rows > 1) this.scrollTarget.content.add(this.#body);

		this.#bar = new TextRenderable(ctx, {
			height: 1,
			wrapMode: "none",
			flexShrink: 0,
			visible: this.overflows,
			onMouseDown: event => this.#barDown(event),
			onMouseDrag: event => this.#barDrag(event),
			onMouseUp: () => {
				this.#dragOffset = undefined;
			},
			onMouseDragEnd: () => {
				this.#dragOffset = undefined;
			},
		});

		this.add(this.scrollTarget);
		this.add(this.#bar);
		this.#drawHeader();
		this.#drawBar();
	}

	get tableWidth(): number {
		return this.#tableWidth;
	}

	get scrollLeft(): number {
		return this.#scrollLeft;
	}

	get maxScroll(): number {
		return Math.max(0, this.#tableWidth - this.#viewportWidth);
	}

	get overflows(): boolean {
		return this.#tableWidth > this.#viewportWidth;
	}

	canSelect(): boolean {
		return this.overflows && isVisible(this);
	}

	toggle(): void {
		// Tables are always visible and pan horizontally; z/Space is a no-op.
	}

	setSelected(value: boolean): void {
		if (this.#selected === value) return;
		this.#selected = value;
		this.#drawHeader();
		this.#drawBar();
	}

	/** Pan horizontally by `delta` columns (negative = left, positive = right). */
	pan(delta: number): void {
		this.scrollTo(this.#scrollLeft + delta);
	}

	/** Scroll horizontally to column `x`, clamped to `[0, maxScroll]`. */
	scrollTo(x: number): void {
		const target = Math.max(0, Math.min(Math.round(x), this.maxScroll));
		if (target === this.#scrollLeft && this.scrollTarget.scrollLeft === target) return;
		this.#scrollLeft = target;
		this.scrollTarget.scrollTo({ x: target, y: 0 });
		this.#drawBar();
	}

	/** Refit to a new container inner width (e.g. after terminal resize). */
	refit(width: number): void {
		const next = Math.max(1, width);
		const wasOverflowing = this.overflows;
		this.#viewportWidth = next;
		const clamped = Math.max(0, Math.min(this.#scrollLeft, this.maxScroll));
		if (clamped !== this.#scrollLeft) {
			this.#scrollLeft = clamped;
			this.scrollTarget.scrollTo({ x: clamped, y: 0 });
		}
		this.#bar.visible = this.overflows;
		this.#drawBar();
		if (wasOverflowing !== this.overflows) this.#onChange?.();
	}

	#thumbGeometry(): { track: number; start: number; length: number } {
		const track = Math.max(1, this.#viewportWidth);
		if (!this.overflows || track <= 1) return { track, start: 0, length: track };
		const length = Math.max(2, Math.min(track - 1, Math.round((this.#viewportWidth / this.#tableWidth) * track)));
		const travel = track - length;
		const start = this.maxScroll > 0 ? Math.round((this.#scrollLeft / this.maxScroll) * travel) : 0;
		return { track, start: Math.max(0, Math.min(travel, start)), length };
	}

	#barDown(event: MouseEvent): void {
		if (!this.overflows) return;
		event.stopPropagation();
		const localX = event.x - this.#bar.x;
		const { track, start, length } = this.#thumbGeometry();
		if (localX >= start && localX < start + length) {
			this.#dragOffset = localX - start;
			return;
		}
		const travel = track - length;
		if (travel <= 0) return;
		this.#dragOffset = Math.floor(length / 2);
		const targetStart = Math.max(0, Math.min(travel, localX - this.#dragOffset));
		this.scrollTo((targetStart / travel) * this.maxScroll);
	}

	#barDrag(event: MouseEvent): void {
		if (!this.overflows || this.#dragOffset === undefined) return;
		event.stopPropagation();
		const localX = event.x - this.#bar.x;
		const { track, length } = this.#thumbGeometry();
		const travel = track - length;
		if (travel <= 0) return;
		const targetStart = Math.max(0, Math.min(travel, localX - this.#dragOffset));
		this.scrollTo((targetStart / travel) * this.maxScroll);
	}

	#drawHeader(): void {
		if (!this.#selected) {
			this.#header.content = styled(this.#headerSpans, this.#defaultColor);
			return;
		}
		const text = this.#headerSpans.map(part => part.text).join("");
		const pad = Math.max(0, this.#tableWidth - stringWidth(text));
		this.#header.content = highlight(pad ? text + " ".repeat(pad) : text);
	}

	#drawBar(): void {
		if (!this.overflows) return;
		const { track, start, length } = this.#thumbGeometry();
		const after = Math.max(0, track - start - length);
		const parts: Span[] = [];
		if (start > 0) parts.push(span("─".repeat(start), "faint"));
		parts.push(span("━".repeat(length), this.#selected ? "blue" : "dim"));
		if (after > 0) parts.push(span("─".repeat(after), "faint"));
		this.#bar.content = styled(parts);
	}
}
