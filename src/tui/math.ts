// TUI renderables for LaTeX math in Markdown transcripts:
// - `MarkdownMath`: selectable display-math block ($$...$$, \[...\], ```math) painted with Kitty graphics via
//   `InlineImage`, folding to a one-line raw chip on click / z / Space, and upgrading from styled raw fallback once
//   terminal pixel resolution and the WASM engine are ready.
// - `MathTextRenderable`: `TextRenderable` subclass for prose containing inline math ($...$, \(...\)). Reserves
//   atomic blank cells per formula so native word wrapping stays unbroken, preserves `linksInChunks` link highlights,
//   and paints baseline-aligned Kitty graphics padded to exact cell pixels in `renderSelf`.
import {
	BoxRenderable,
	type NativeImage,
	type OptimizedBuffer,
	type RenderContext,
	StyledText,
	type TextChunk,
	type TextOptions,
	TextRenderable,
} from "@opentui/core";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.js";
import { cellPixels } from "../images.js";
import { InlineImage } from "./attachments.js";
import type { CellPixels, MathCache, RenderedMath } from "./latex.js";
import { COLORS, highlight, isVisible, type Selectable, span, styled } from "./style.js";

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

/** Terminal cell pixel dimensions when Kitty math graphics are active, or `undefined` for raw fallback. */
function activeCellPixels(ctx: RenderContext): CellPixels | undefined {
	return cellPixels(ctx);
}

/** Fingerprint of environment inputs that require re-rasterizing or refitting math renderables. */
function renderStateKey(
	cell: CellPixels | undefined,
	cache: MathCache | undefined,
	width: number,
	dim: boolean,
): string {
	const cw = cell ? Math.round(cell.width * 100) : 0;
	const ch = cell ? Math.round(cell.height * 100) : 0;
	const ready = cache?.ready ? 1 : 0;
	const color = dim ? "dim" : (cache?.color ?? "");
	return `${cw}:${ch}:${ready}:${color}:${width}`;
}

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

/** Selectable display-math block: Kitty graphics when available, folding to a one-line raw chip, else styled raw text. */
export class MarkdownMath extends BoxRenderable implements Selectable {
	readonly name = "math";
	readonly latex: string;
	readonly #cache: MathCache | undefined;
	readonly #indent: number;
	readonly #dim: boolean;
	readonly #onChange: (() => void) | undefined;
	readonly #foldedLine: TextRenderable;
	readonly #foldedContent: StyledText;
	readonly #foldedText: string;
	readonly #fallbackLine: TextRenderable;
	#image: InlineImage | undefined;
	#sourceImage: NativeImage | undefined;
	#sourceDims: { readonly width: number; readonly height: number } | undefined;
	#width: number;
	#hasGraphic = false;
	#folded = false;
	#selected = false;
	#stateKey = "";
	#unsubReady: (() => void) | undefined;

	constructor(ctx: RenderContext, options: MarkdownMathOptions) {
		const indent = options.indent ?? 0;
		const width = Math.max(1, options.width);
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			maxWidth: width,
			alignSelf: "flex-start",
			...(indent ? { paddingLeft: indent } : {}),
			...(options.marginTop ? { marginTop: options.marginTop } : {}),
		});
		this.latex = options.latex;
		this.#cache = options.cache;
		this.#indent = indent;
		this.#dim = options.dim === true;
		this.#onChange = options.onChange;
		this.#width = width;

		const oneLine = this.latex.replace(/\s+/g, " ").trim();
		const label = displaySafe(oneLine, 96) || "math";
		this.#foldedText = `[∑ ${label} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, this.#dim ? "dim" : "cyan")]);
		this.#foldedLine = new TextRenderable(ctx, {
			content: this.#foldedContent,
			maxWidth: "100%",
			wrapMode: "none",
			flexShrink: 0,
			visible: false,
			onMouseDown: () => this.setFolded(false),
		});

		this.#fallbackLine = new TextRenderable(ctx, {
			content: styled([span(this.latex, this.#dim ? "dim" : "cyan")]),
			maxWidth: "100%",
			wrapMode: "word",
			flexShrink: 0,
			visible: true,
		});

		this.add(this.#foldedLine);
		this.add(this.#fallbackLine);

		// Re-check cell resolution / WASM readiness / theme color before painting so async upgrades take effect
		// even when terminal resolution updates without an intervening resize event.
		this.renderBefore = () => {
			this.#syncIfNeeded();
		};

		this.#refresh();
	}

	get folded(): boolean {
		return this.#folded;
	}

	/** Whether Kitty graphics are currently active (enabling folding to the raw chip). */
	get foldable(): boolean {
		return this.#hasGraphic;
	}

	canSelect(): boolean {
		return this.#hasGraphic && isVisible(this);
	}

	/** Refit to a new container inner width (cells) and upgrade from raw fallback if graphics are now ready. */
	refit(width: number): void {
		const next = Math.max(1, width);
		this.#width = next;
		this.maxWidth = next;
		this.#refresh();
	}

	setFolded(value: boolean): void {
		if (!this.#hasGraphic || value === this.#folded) return;
		this.#folded = value;
		this.#show();
	}

	toggle(): void {
		this.setFolded(!this.#folded);
	}

	setSelected(value: boolean): void {
		if (this.#selected === value) return;
		this.#selected = value;
		this.#paintSelection();
	}

	#syncIfNeeded(): void {
		if (this.isDestroyed) return;
		const cell = activeCellPixels(this._ctx);
		const key = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		if (key !== this.#stateKey) this.#refresh();
	}

	#subscribeReady(): void {
		if (!this.#cache || this.#cache.ready || this.#unsubReady) return;
		this.#unsubReady = this.#cache.onReady(() => {
			this.#unsubReady = undefined;
			if (!this.isDestroyed) this.refit(this.#width);
		});
	}

	#refresh(): void {
		const cell = activeCellPixels(this._ctx);
		this.#stateKey = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		const maxCols = Math.max(1, this.#width - this.#indent);
		const wasGraphic = this.#hasGraphic;

		let rendered: RenderedMath | undefined;
		if (cell && this.#cache) {
			const res = this.#cache.get(this.latex, {
				mode: "display",
				cell,
				maxCols,
				...(this.#dim ? { color: COLORS.dim } : {}),
			});
			if (res.status === "ok") {
				rendered = res.math;
			} else if (res.status === "pending") {
				this.#subscribeReady();
			}
		}

		if (rendered) {
			this.#hasGraphic = true;
			this.#sourceDims = { width: rendered.width, height: rendered.height };
			if (!this.#image) {
				this.#sourceImage = rendered.image;
				const img = new InlineImage(
					this._ctx,
					{
						source: rendered.image,
						width: 1,
						height: 1,
						protocol: "kitty",
						fit: "fill",
						flexShrink: 0,
						onMouseDown: () => this.setFolded(true),
						onLoad: () => {
							if (!this.isDestroyed && this.#image === img && this.#sourceDims) {
								img.refit(this.#sourceDims, Math.max(1, this.#width - this.#indent));
							}
						},
					},
					false,
				);
				this.#image = img;
				this.insertBefore(img, this.#foldedLine);
			} else if (this.#sourceImage !== rendered.image) {
				this.#sourceImage = rendered.image;
				this.#image.source = rendered.image;
			}
			this.#image.refit(this.#sourceDims, maxCols);
		} else {
			this.#hasGraphic = false;
		}

		this.#show();
		if (wasGraphic !== this.#hasGraphic) this.#onChange?.();
	}

	#show(): void {
		if (this.#image) this.#image.visible = this.#hasGraphic && !this.#folded;
		this.#foldedLine.visible = this.#hasGraphic && this.#folded;
		this.#fallbackLine.visible = !this.#hasGraphic;
		this.#paintSelection();
		this.requestRender();
	}

	#paintSelection(): void {
		this.#foldedLine.content =
			this.#selected && this.#hasGraphic && this.#folded ? highlight(this.#foldedText) : this.#foldedContent;
	}

	protected override destroySelf(): void {
		this.#unsubReady?.();
		this.#unsubReady = undefined;
		this.#sourceImage = undefined;
		super.destroySelf();
	}
}

type InlineMathSlot = {
	readonly chunkIndex: number;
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

/**
 * `TextRenderable` subclass for prose containing inline LaTeX math (`$...$`, `\(...\)`).
 *
 * Reserves unbroken blank placeholder cells (`MATH_PLACEHOLDER`) in `StyledText` for every rasterized inline formula,
 * keeps 1-to-1 chunk indexing so `linksInChunks` selection highlights work without clobbering math placeholders, and
 * paints baseline-aligned Kitty graphics in `renderSelf` using `this.lineInfo.lineStartCols`.
 */
export class MathTextRenderable extends TextRenderable {
	#initialized = false;
	#internalContentUpdate = false;
	#sourceChunks: readonly MathTextChunk[];
	#overlayChunks: readonly TextChunk[] | undefined;
	readonly #cache: MathCache | undefined;
	readonly #dim: boolean;
	readonly #onChange: (() => void) | undefined;
	#width: number;
	#slots: InlineMathSlot[] = [];
	#slotByChunk = new Map<number, InlineMathSlot>();
	#stateKey = "";
	#unsubReady: (() => void) | undefined;

	constructor(ctx: RenderContext, options: MathTextRenderableOptions) {
		const { chunks, cache, width, dim, onChange, ...textOptions } = options;
		const resolvedWidth = width !== undefined ? Math.max(1, width) : undefined;
		super(ctx, {
			wrapMode: "word",
			flexShrink: 0,
			width: "100%",
			...(resolvedWidth !== undefined ? { maxWidth: resolvedWidth } : {}),
			...textOptions,
			content: "",
		});
		this.#sourceChunks = chunks;
		this.#cache = cache;
		this.#dim = dim === true;
		this.#onChange = onChange;
		this.#width = resolvedWidth ?? Math.max(1, ctx.terminalWidth || 80);
		this.#initialized = true;
		this.#rebuild();
	}

	/** Number of inline formulas currently rendered as Kitty graphics. */
	get graphicCount(): number {
		return this.#slots.length;
	}

	override get content(): StyledText {
		return super.content;
	}

	/**
	 * Preserve inline math placeholder chunks when external callers (such as `linksInChunks`) replace `content`
	 * with a same-length `StyledText` to toggle link focus highlighting.
	 */
	override set content(value: StyledText | string) {
		if (!(#initialized in this) || !this.#initialized || this.#internalContentUpdate) {
			super.content = value;
			return;
		}
		if (value instanceof StyledText && value.chunks.length === this.#sourceChunks.length) {
			this.#overlayChunks = value.chunks;
			this.#applyStyledContent();
			return;
		}
		this.#overlayChunks = undefined;
		this.#clearSlots();
		if (value instanceof StyledText) {
			this.#sourceChunks = value.chunks as readonly MathTextChunk[];
			this.#rebuild();
			return;
		}
		this.#sourceChunks = [{ __isChunk: true, text: value }];
		super.content = value;
	}

	/** Refit to a new container inner width (cells) and upgrade from raw fallback if graphics are now ready. */
	refit(width: number): void {
		const next = Math.max(1, width);
		this.#width = next;
		this.maxWidth = next;
		this.#rebuild();
	}

	#syncIfNeeded(): void {
		if (this.isDestroyed) return;
		const cell = activeCellPixels(this._ctx);
		const key = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		if (key !== this.#stateKey) this.#rebuild();
	}

	#subscribeReady(): void {
		if (!this.#cache || this.#cache.ready || this.#unsubReady) return;
		this.#unsubReady = this.#cache.onReady(() => {
			this.#unsubReady = undefined;
			if (!this.isDestroyed) this.refit(this.#width);
		});
	}

	#clearSlots(): void {
		for (const slot of this.#slots) {
			slot.image.dispose();
		}
		this.#slots = [];
		this.#slotByChunk.clear();
	}

	#rebuild(): void {
		const cell = activeCellPixels(this._ctx);
		this.#stateKey = renderStateKey(cell, this.#cache, this.#width, this.#dim);
		const hadGraphics = this.#slots.length > 0;
		const maxCols = Math.max(1, this.#width);
		const maxWidthPx = cell ? Math.max(1, Math.floor(maxCols * cell.width)) : 0;
		const maxHeightPx = cell ? Math.max(1, Math.round(cell.height)) : 0;

		const nextSlots: InlineMathSlot[] = [];
		const nextByChunk = new Map<number, InlineMathSlot>();
		let column = 0;

		try {
			for (let i = 0; i < this.#sourceChunks.length; i++) {
				const chunk = this.#sourceChunks[i]!;
				let renderedText = chunk.text;

				if (chunk.math && cell && this.#cache) {
					const res = this.#cache.get(chunk.math, {
						mode: "inline",
						cell,
						maxWidthPx,
						maxHeightPx,
						...(this.#dim ? { color: COLORS.dim } : {}),
					});
					if (res.status === "ok") {
						const prepared = prepareInlineBitmap(res.math, cell, maxCols);
						const slot: InlineMathSlot = {
							chunkIndex: i,
							startCol: column,
							cols: prepared.cols,
							image: prepared.image,
							pixelWidth: prepared.pixelWidth,
							pixelHeight: prepared.pixelHeight,
						};
						nextSlots.push(slot);
						nextByChunk.set(i, slot);
						renderedText = MATH_PLACEHOLDER.repeat(prepared.cols);
					} else if (res.status === "pending") {
						this.#subscribeReady();
					}
				}

				column = advanceColumn(column, renderedText);
			}
		} catch (error) {
			for (const slot of nextSlots) slot.image.dispose();
			throw error;
		}

		this.#clearSlots();
		this.#slots = nextSlots;
		this.#slotByChunk = nextByChunk;
		this.#applyStyledContent();
		this.requestRender();

		const hasGraphics = this.#slots.length > 0;
		if (hadGraphics !== hasGraphics) this.#onChange?.();
	}

	#applyStyledContent(): void {
		const overlay = this.#overlayChunks;
		const built: TextChunk[] = this.#sourceChunks.map((chunk, i) => {
			const base = overlay?.[i] ?? chunk;
			const slot = this.#slotByChunk.get(i);
			if (slot) {
				return {
					...base,
					text: MATH_PLACEHOLDER.repeat(slot.cols),
				};
			}
			if (chunk.math && !base.fg) {
				return {
					...base,
					fg: this.#dim ? COLORS.dim : COLORS.cyan,
				};
			}
			return base;
		});
		this.#internalContentUpdate = true;
		try {
			super.content = new StyledText(built);
		} finally {
			this.#internalContentUpdate = false;
		}
	}

	protected override renderSelf(buffer: OptimizedBuffer): void {
		this.#syncIfNeeded();
		super.renderSelf(buffer);
		if (this.#slots.length === 0) return;

		const cell = activeCellPixels(this._ctx);
		if (!cell) return;
		const paintWidth = this._paintWidth;
		const paintHeight = this._paintHeight;
		if (paintWidth <= 0 || paintHeight <= 0) return;

		const { lineStartCols, lineWidthCols } = this.lineInfo;
		if (lineStartCols.length === 0) return;

		const [originX, originY] = this._paintOrigin(buffer);
		const scrollX = this.scrollX;
		const scrollY = this.scrollY;

		for (const slot of this.#slots) {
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

	protected override destroyOwnedResources(): void {
		this.#unsubReady?.();
		this.#unsubReady = undefined;
		this.#clearSlots();
		super.destroyOwnedResources();
	}
}
