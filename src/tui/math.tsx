import {
	type NativeImage,
	type OptimizedBuffer,
	type RenderContext,
	MAX_LINK_URL_BYTES,
	TextAttributes,
	type TextChunk,
	type TextOptions,
	TextRenderable,
} from "@opentui/core";
import { extend, useRenderer } from "@opentui/solid";
import { createEffect, createMemo, Index, onCleanup, Show, splitProps, untrack } from "solid-js";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.js";
import { cellPixels } from "../images.js";
import {
	createFoldableState,
	createRefitWidth,
	type FoldableView,
	geometryKey,
	InlineImage,
	observeRenderState,
} from "./attachments.js";
import type { CellPixels, MathCache, RenderedMath } from "./latex.js";
import { COLORS } from "./style.js";

/**
 * Single-cell invisible placeholder reserved in `StyledText` for each inline math column.
 * OpenTUI's native word wrapper treats U+00A0 (NBSP) as breakable whitespace and strips it across wrap boundaries;
 * U+2800 (Braille Pattern Blank) is visually empty, 1 column wide, and wraps as an unbroken word.
 */
export const MATH_PLACEHOLDER = "\u2800";

/** Approximate fraction of a monospace cell's height from top to typographic baseline. */
const CELL_BASELINE_RATIO = 0.78;

/** A `TextChunk` that optionally carries inline LaTeX source (without outer delimiters). */
export type MathTextChunk = TextChunk & {
	readonly math?: string;
};

/** Pad a rasterized inline math bitmap to `(boxWidth × boxHeight)` with baseline alignment and transparent margins. */
function prepareInlineBitmap(
	math: RenderedMath,
	cell: CellPixels,
	maxCols: number,
): { readonly image: NativeImage; readonly cols: number; readonly pixelWidth: number; readonly pixelHeight: number } {
	const cellHeightPx = Math.max(1, Math.round(cell.height));
	const cols = Math.max(1, Math.min(maxCols, Math.ceil(math.width / cell.width)));
	const boxWidth = Math.max(math.width, Math.round(cols * cell.width));
	const boxHeight = Math.max(math.height, cellHeightPx);

	const targetBaseline = Math.round(boxHeight * CELL_BASELINE_RATIO);
	const padTop = Math.max(0, Math.min(boxHeight - math.height, targetBaseline - math.baselinePx));
	const padBottom = Math.max(0, boxHeight - math.height - padTop);
	const extraWidth = Math.max(0, boxWidth - math.width);
	const padLeft = Math.floor(extraWidth / 2);
	const padRight = extraWidth - padLeft;

	let image: NativeImage;
	if (padLeft > 0 || padRight > 0 || padTop > 0 || padBottom > 0) {
		try {
			image = math.image.extend({
				left: padLeft,
				right: padRight,
				top: padTop,
				bottom: padBottom,
				background: [0, 0, 0, 0],
			});
		} catch {
			image = math.image.retain();
		}
	} else {
		image = math.image.retain();
	}

	return {
		image,
		cols,
		pixelWidth: image.width,
		pixelHeight: image.height,
	};
}

/** Advance display column offset across a chunk's text, matching OpenTUI's `lineInfo.lineStartCols`. */
function advanceColumn(column: number, text: string): number {
	const lines = text.split("\n");
	let next = column + stringWidth(lines[0]!);
	for (let i = 1; i < lines.length; i++) {
		next += 1 + stringWidth(lines[i]!);
	}
	return next;
}

export type MarkdownMathOptions = {
	/** Raw LaTeX source (without outer `$$`, `\[...\]`, or `math` fence delimiters). */
	readonly latex: string;
	/** Shared LRU math cache; when omitted, renders styled raw LaTeX fallback. */
	readonly cache?: MathCache;
	/** Container inner width in cells. */
	readonly width: number;
	/** Indentation in cells (e.g. inside lists or blockquotes). */
	readonly indent?: number;
	/** Blank rows before the block. */
	readonly marginTop?: number;
	/** Dim styling (e.g. inside thinking/work or blockquotes). */
	readonly dim?: boolean;
	/** Called when foldability/graphics state changes so transcript selection can reconcile. */
	readonly onChange?: () => void;
};

export interface MarkdownMathView extends FoldableView {
	readonly kind: "math";
	readonly latex: string;
}

/** Display LaTeX as a foldable Kitty graphic when available, with a raw text fallback. */
export function MarkdownMath(props: MarkdownMathOptions & { itemRef?: (item: MarkdownMathView) => void }) {
	const renderer = useRenderer();
	const renderState = observeRenderState(() => `${geometryKey(renderer)}:${props.cache?.color}:${props.cache?.ready}`);
	const state = createFoldableState(props, () => !!graphic(), renderState.sync);
	const maxCols = () => Math.max(1, state.width() - (props.indent ?? 0));
	const result = createMemo(() => {
		renderState.revision();
		const cell = cellPixels(renderer);
		const next =
			cell &&
			props.cache?.get(props.latex, {
				mode: "display",
				cell,
				maxCols: maxCols(),
				...(props.dim ? { color: COLORS.dim } : {}),
			});
		if (next?.status !== "ok") return next;
		// A sibling may evict this cache entry before Solid applies the image source.
		const image = next.math.image.retain();
		onCleanup(() => image.dispose());
		return { status: "ok" as const, math: { ...next.math, image } };
	});
	const graphic = createMemo(() => {
		const next = result();
		return next?.status === "ok" ? next.math : undefined;
	});
	createEffect(() => {
		if (result()?.status === "pending" && props.cache) onCleanup(props.cache.onReady(renderState.refresh));
	});
	let wasGraphic = false;
	createEffect(() => {
		const active = !!graphic();
		if (active === wasGraphic) return;
		wasGraphic = active;
		untrack(() => props.onChange?.());
	});
	const label = () => `[∑ ${displaySafe(props.latex.replace(/\s+/g, " ").trim(), 96) || "math"} ▸]`;
	const color = () => (props.dim ? COLORS.dim : COLORS.cyan);
	return (
		<box
			ref={box => {
				const view = state.bind(box, "math", "math", () => !!graphic());
				props.itemRef?.(Object.assign(view, { latex: props.latex }));
			}}
			flexDirection="column"
			flexShrink={0}
			maxWidth={state.width()}
			alignSelf="flex-start"
			paddingLeft={props.indent ?? 0}
			marginTop={props.marginTop ?? 0}
		>
			<Show when={graphic()}>
				{(math: () => RenderedMath) => (
					<InlineImage
						image={math().image}
						source={math()}
						maxCols={maxCols()}
						protocol="kitty"
						visible={!state.folded()}
						onMouseDown={() => state.setFolded(true)}
					/>
				)}
			</Show>
			<text
				maxWidth="100%"
				wrapMode="none"
				flexShrink={0}
				visible={!!graphic() && state.folded()}
				onMouseDown={() => state.setFolded(false)}
			>
				<span style={{ fg: state.selected() ? COLORS.bg : color(), bg: state.selected() ? COLORS.blue : undefined }}>
					{label()}
				</span>
			</text>
			<text fg={color()} maxWidth="100%" wrapMode="word" flexShrink={0} visible={!graphic()}>
				{props.latex}
			</text>
		</box>
	);
}

type InlineMathSlot = {
	readonly startCol: number;
	readonly cols: number;
	readonly image: NativeImage;
	readonly pixelWidth: number;
	readonly pixelHeight: number;
};

export type MathTextRenderableOptions = Omit<TextOptions, "content"> & {
	/** Text chunks making up the paragraph/heading, where inline math chunks carry `math: string`. */
	readonly chunks: readonly MathTextChunk[];
	/** Shared LRU math cache; when omitted, inline math chunks stay as styled raw fallback text. */
	readonly cache?: MathCache;
	/** Container inner width in cells (caps individual inline formula width and sets wrapping bound). */
	readonly width?: number;
	/** Dim styling (e.g. inside thinking/work or blockquotes). */
	readonly dim?: boolean;
	/** Called when graphical status changes (e.g. upgrading from raw fallback to Kitty graphics). */
	readonly onChange?: () => void;
};

/** Native line layout supplies wrap positions for the baseline-aligned Kitty overlays. */
export class MathTextRenderable extends TextRenderable {
	mathSlots: readonly InlineMathSlot[] = [];
	refit: (width: number) => void = () => {};

	get graphicCount(): number {
		return this.mathSlots.length;
	}

	protected override renderSelf(buffer: OptimizedBuffer): void {
		super.renderSelf(buffer);
		if (this.mathSlots.length === 0) return;

		const cell = cellPixels(this._ctx);
		if (!cell) return;
		const paintWidth = this._paintWidth;
		const paintHeight = this._paintHeight;
		if (paintWidth <= 0 || paintHeight <= 0) return;

		const { lineStartCols, lineWidthCols } = this.lineInfo;
		if (lineStartCols.length === 0) return;

		const [originX, originY] = this._paintOrigin(buffer);
		const scrollX = this.scrollX;
		const scrollY = this.scrollY;

		for (const slot of this.mathSlots) {
			const row = lineStartCols.findLastIndex(start => start <= slot.startCol);
			if (row < 0) continue;
			const visualRow = row - scrollY;
			if (visualRow < 0 || visualRow >= paintHeight) continue;

			const lineStart = lineStartCols[row]!;
			const lineWidth = lineWidthCols[row] ?? 0;
			const alignOffset =
				this.textAlign === "right"
					? Math.max(0, paintWidth - lineWidth)
					: this.textAlign === "center"
						? Math.max(0, Math.floor((paintWidth - lineWidth) / 2))
						: 0;

			const localX = slot.startCol - lineStart + alignOffset - scrollX;
			if (localX + slot.cols <= 0 || localX >= paintWidth) continue;

			const drawX = Math.max(0, localX);
			const drawEndX = Math.min(paintWidth, localX + slot.cols);
			const drawCols = drawEndX - drawX;
			if (drawCols <= 0) continue;

			if (drawCols === slot.cols) {
				buffer.drawImage(
					slot.image,
					originX + drawX,
					originY + visualRow,
					slot.cols,
					1,
					slot.pixelWidth,
					slot.pixelHeight,
					0,
					0,
					slot.image.width,
					slot.image.height,
					"kitty",
				);
			} else {
				const leftCrop = Math.round(((drawX - localX) / slot.cols) * slot.image.width);
				const cropW = Math.max(
					1,
					Math.min(slot.image.width - leftCrop, Math.round((drawCols / slot.cols) * slot.image.width)),
				);
				const drawPxW = Math.max(1, Math.round((drawCols / slot.cols) * slot.pixelWidth));
				buffer.drawImage(
					slot.image,
					originX + drawX,
					originY + visualRow,
					drawCols,
					1,
					drawPxW,
					slot.pixelHeight,
					leftCrop,
					0,
					cropW,
					slot.image.height,
					"kitty",
				);
			}
		}
	}
}

type MathTextOptions = TextOptions & { mathSlots?: readonly InlineMathSlot[]; refit?: (width: number) => void };

declare module "@opentui/solid" {
	interface OpenTUIComponents {
		math_text: new (ctx: RenderContext, options: MathTextOptions) => MathTextRenderable;
	}
}
extend({ math_text: MathTextRenderable });

function chunkStyle(chunk: MathTextChunk, dim: boolean, focused: boolean) {
	const attributes = chunk.attributes ?? 0;
	return {
		fg: focused ? COLORS.bg : (chunk.fg ?? (chunk.math ? (dim ? COLORS.dim : COLORS.cyan) : undefined)),
		bg: focused ? COLORS.blue : chunk.bg,
		bold: !!(attributes & TextAttributes.BOLD),
		dim: !!(attributes & TextAttributes.DIM),
		italic: !!(attributes & TextAttributes.ITALIC),
		underline: !!(attributes & TextAttributes.UNDERLINE),
		blink: !!(attributes & TextAttributes.BLINK),
		inverse: !!(attributes & TextAttributes.INVERSE),
		hidden: !!(attributes & TextAttributes.HIDDEN),
		strikethrough: !!(attributes & TextAttributes.STRIKETHROUGH),
	};
}

export function MathText(
	props: MathTextRenderableOptions & {
		readonly focusedChunks?: ReadonlySet<number> | undefined;
		ref?: (node: MathTextRenderable) => void;
	},
) {
	const renderer = useRenderer();
	const renderState = observeRenderState(() => `${geometryKey(renderer)}:${props.cache?.color}:${props.cache?.ready}`);
	const { width, refit } = createRefitWidth(() => {
		renderState.revision();
		return props.width ?? Math.max(1, renderer.terminalWidth || 80);
	}, renderState.sync);
	// Style changes need no new text layout or bitmaps.
	const source = createMemo(() => props.chunks, undefined, {
		equals: (previous, next) =>
			previous.length === next.length &&
			previous.every((chunk, i) => chunk.text === next[i]?.text && chunk.math === next[i]?.math),
	});
	const layout = createMemo(() => {
		renderState.revision();
		const cache = props.cache;
		const cell = cellPixels(renderer);
		const cols = width();
		const slots: InlineMathSlot[] = [];
		let pending = false;
		let column = 0;
		onCleanup(() => {
			for (const slot of slots) slot.image.dispose();
		});
		const texts = source().map(chunk => {
			let text = chunk.text;
			if (chunk.math && cell && cache) {
				const result = cache.get(chunk.math, {
					mode: "inline",
					cell,
					maxWidthPx: Math.max(1, Math.floor(cols * cell.width)),
					maxHeightPx: Math.max(1, Math.round(cell.height)),
					...(props.dim ? { color: COLORS.dim } : {}),
				});
				if (result.status === "ok") {
					const prepared = prepareInlineBitmap(result.math, cell, cols);
					slots.push({ ...prepared, startCol: column });
					text = MATH_PLACEHOLDER.repeat(prepared.cols);
				} else if (result.status === "pending") {
					pending = true;
				}
			}
			column = advanceColumn(column, text);
			return text;
		});
		return { slots, texts, pending };
	});
	createEffect(() => {
		if (layout().pending && props.cache) onCleanup(props.cache.onReady(renderState.refresh));
	});
	let wasGraphic = false;
	createEffect(() => {
		const active = layout().slots.length > 0;
		if (active === wasGraphic) return;
		wasGraphic = active;
		untrack(() => props.onChange?.());
	});
	const [, textOptions] = splitProps(props, ["chunks", "cache", "width", "dim", "onChange", "focusedChunks", "ref"]);

	return (
		<math_text
			wrapMode="word"
			flexShrink={0}
			width="100%"
			maxWidth={width()}
			{...textOptions}
			mathSlots={layout().slots}
			refit={refit}
			ref={node => props.ref?.(node)}
		>
			<Index each={props.chunks}>
				{(chunk: () => MathTextChunk, index: number) => {
					const style = () => chunkStyle(chunk(), props.dim ?? false, props.focusedChunks?.has(index) ?? false);
					const href = () => {
						const url = chunk().link?.url;
						return url && Buffer.byteLength(url) <= MAX_LINK_URL_BYTES ? url : undefined;
					};
					const text = () => layout().texts[index];
					return (
						<Show when={href()} keyed fallback={<span style={style()}>{text()}</span>}>
							{(url: string) => (
								<a href={url} style={style()}>
									{text()}
								</a>
							)}
						</Show>
					);
				}}
			</Index>
		</math_text>
	);
}
