import type { BoxRenderable, MouseEvent, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import stringWidth from "string-width";
import { linksIn, type TranscriptLink } from "./links.js";
import type { MarkdownTableBlock } from "./markdown.js";
import { Spans } from "./rich-text.js";
import { COLORS, isVisible, type Selectable, span, type Span } from "./style.js";

/** Columns panned per ← / → or Ctrl+B / Ctrl+F press while a table is selected. */
export const TABLE_PAN_STEP = 6;

export type ScrollableTableOptions = {
	dim?: boolean | undefined;
	onChange?: (() => void) | undefined;
};

/** Interaction handle for one rendered Markdown table. */
export class ScrollableTable implements Selectable {
	readonly kind = "table";
	readonly name = "table";
	readonly #viewport;
	readonly #position = createSignal(0);
	readonly #selection = createSignal(false);

	constructor(
		readonly node: BoxRenderable,
		readonly scrollTarget: ScrollBoxRenderable,
		readonly tableWidth: number,
		width: number,
		readonly links: TranscriptLink[],
		private readonly onChange?: () => void,
	) {
		this.#viewport = createSignal(Math.max(1, width));
	}

	get viewportWidth(): number {
		return this.#viewport[0]();
	}

	get scrollLeft(): number {
		return this.#position[0]();
	}

	get selected(): boolean {
		return this.#selection[0]();
	}

	get maxScroll(): number {
		return Math.max(0, this.tableWidth - this.viewportWidth);
	}

	get overflows(): boolean {
		return this.maxScroll > 0;
	}

	canSelect(): boolean {
		return this.overflows && isVisible(this.node);
	}

	toggle(): void {
		// Tables pan horizontally. z and Space have no effect.
	}

	setSelected(value: boolean): void {
		this.#selection[1](value);
	}

	/** Pan horizontally by `delta` columns (negative = left, positive = right). */
	pan(delta: number): void {
		this.scrollTo(this.scrollLeft + delta);
	}

	/** Scroll horizontally to column `x`, clamped to `[0, maxScroll]`. */
	scrollTo(x: number): void {
		const target = this.acceptScroll(x);
		if (this.scrollTarget.scrollLeft !== target) this.scrollTarget.scrollTo({ x: target, y: 0 });
	}

	/** Synchronize the visible thumb when the native scrollbox pans. */
	acceptScroll(x: number): number {
		const target = Math.max(0, Math.min(Math.round(x), this.maxScroll));
		this.#position[1](target);
		return target;
	}

	reveal(x: number, width: number): void {
		if (x < this.scrollLeft || x + width > this.scrollLeft + this.viewportWidth) this.scrollTo(x);
	}

	/** Refit to a new container inner width. Retain the pan position when it still fits. */
	refit(width: number): void {
		const wasOverflowing = this.overflows;
		const left = this.scrollLeft;
		this.#viewport[1](Math.max(1, width));
		this.scrollTo(left);
		if (wasOverflowing !== this.overflows) this.onChange?.();
	}
}

type MarkdownTableProps = ScrollableTableOptions & {
	readonly table: MarkdownTableBlock;
	readonly width: number;
	readonly ref?: (table: ScrollableTable) => void;
};

/** Native horizontal scroll with a compact, draggable one-row thumb. */
export function MarkdownTable(props: MarkdownTableProps): JSX.Element {
	const [table, setTable] = createSignal<ScrollableTable>();
	const [headerFocus, setHeaderFocus] = createSignal<Span["destination"]>();
	const [bodyFocus, setBodyFocus] = createSignal<Span["destination"]>();
	let root!: BoxRenderable;
	let scroll!: ScrollBoxRenderable;
	let header!: TextRenderable;
	let body: TextRenderable | undefined;
	let bar!: TextRenderable;
	let dragOffset: number | undefined;
	const tableWidth = Math.max(1, props.table.width);
	const color = () => (props.dim ? "dim" : "text");
	const overflows = () => table()?.overflows ?? tableWidth > props.width;
	const selected = () => table()?.selected ?? false;
	const thumb = createMemo(() => {
		const current = table();
		const track = current?.viewportWidth ?? Math.max(1, props.width);
		if (track <= 1 || !overflows()) return { track, start: 0, length: track };
		const length = Math.min(track - 1, Math.max(2, Math.round((track / tableWidth) * track)));
		const travel = track - length;
		const start = current ? Math.round((current.scrollLeft / current.maxScroll) * travel) : 0;
		return { track, start, length };
	});
	const thumbSpans = createMemo(() => {
		const { track, start, length } = thumb();
		return [
			span("─".repeat(start), "faint"),
			span("━".repeat(length), selected() ? "blue" : "dim"),
			span("─".repeat(track - start - length), "faint"),
		];
	});
	const headerText = createMemo(() => {
		const text = props.table.header.map(part => part.text).join("");
		return text + " ".repeat(Math.max(0, tableWidth - stringWidth(text)));
	});

	createEffect(() => {
		const width = props.width;
		untrack(() => {
			const current = table();
			if (current) {
				current.refit(width);
				return;
			}
			const reveal = (x: number, columns: number) => table()?.reveal(x, columns);
			const links = [
				...linksIn(header, props.table.header, setHeaderFocus, reveal),
				...(body ? linksIn(body, props.table.body, setBodyFocus, reveal) : []),
			];
			const handle = new ScrollableTable(root, scroll, tableWidth, width, links, () => props.onChange?.());
			setTable(handle);
			props.ref?.(handle);
		});
	});

	const drag = (event: MouseEvent) => {
		if (!overflows() || dragOffset === undefined) return;
		event.stopPropagation();
		const { track, length } = thumb();
		const travel = track - length;
		const current = table();
		if (travel <= 0 || !current) return;
		const target = Math.max(0, Math.min(travel, event.x - bar.x - dragOffset));
		current.scrollTo((target / travel) * current.maxScroll);
	};

	return (
		<box
			ref={value => {
				root = value;
			}}
			flexDirection="column"
			flexShrink={0}
			width="100%"
			marginTop={props.table.gapBefore}
		>
			<scrollbox
				ref={value => {
					scroll = value;
				}}
				scrollX
				scrollY={false}
				width="100%"
				height={Math.max(1, props.table.rows)}
				flexShrink={0}
				verticalScrollbarOptions={{ visible: false }}
				horizontalScrollbarOptions={{ visible: false, onChange: position => table()?.acceptScroll(position) }}
			>
				<text
					ref={value => {
						header = value;
					}}
					width={tableWidth}
					height={1}
					wrapMode="none"
					flexShrink={0}
				>
					<Show when={selected()} fallback={<Spans spans={props.table.header} color={color()} focus={headerFocus()} />}>
						<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>{headerText()}</span>
					</Show>
				</text>
				<Show when={props.table.rows > 1}>
					<text
						ref={value => {
							body = value;
						}}
						width={tableWidth}
						height={props.table.rows - 1}
						wrapMode="none"
						flexShrink={0}
					>
						<Spans spans={props.table.body} color={color()} focus={bodyFocus()} />
					</text>
				</Show>
			</scrollbox>
			<text
				ref={value => {
					bar = value;
				}}
				visible={overflows()}
				height={1}
				wrapMode="none"
				flexShrink={0}
				onMouseDown={event => {
					if (!overflows()) return;
					event.stopPropagation();
					const localX = event.x - bar.x;
					const { start, length } = thumb();
					if (localX >= start && localX < start + length) {
						dragOffset = localX - start;
					} else {
						dragOffset = Math.floor(length / 2);
						drag(event);
					}
				}}
				onMouseDrag={drag}
				onMouseUp={() => {
					dragOffset = undefined;
				}}
				onMouseDragEnd={() => {
					dragOffset = undefined;
				}}
			>
				<Spans spans={thumbSpans()} />
			</text>
		</box>
	);
}
