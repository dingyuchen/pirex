// The interactive prompt composer: a wrapping, auto-growing multiline editor built on OpenTUI's TextareaRenderable.
// Plain Enter sends; Shift+Enter (plus Alt+Enter, Ctrl+J, and LF-emitting terminals) inserts a newline without sending.
// Content height grows with soft-wrapped lines and explicit newlines up to the screen budget, then scrolls internally
// so the cursor and full draft stay accessible. Attached images live inline as atomic virtual-extmark pills.
import {
	type Extmark,
	type KeyBinding,
	type RenderContext,
	SyntaxStyle,
	type TextareaOptions,
	TextareaRenderable,
} from "@opentui/core";
import { extend } from "@opentui/solid";
import { COLORS } from "./style.ts";

export const COMPOSER_MAX_LENGTH = 100_000;

/** Horizontal cells taken by `#inputBox` rounded borders (2) and left/right padding (2). */
const BOX_HORIZONTAL_CHROME = 4;
/** Vertical cells always occupied by header (1), rule (1), status (1), and `#inputBox` borders (2). */
const VERTICAL_CHROME = 5;

export const composerInnerWidth = (terminalWidth: number): number => Math.max(1, terminalWidth - BOX_HORIZONTAL_CHROME);

/** Maximum visible content lines for the composer while leaving room for header, status, borders, and transcript. */
export function composerMaxLines(terminalHeight: number): number {
	const available = Math.max(1, terminalHeight - VERTICAL_CHROME);
	const transcriptReserve = Math.min(4, Math.floor(available / 3));
	return Math.max(1, available - transcriptReserve);
}

/** Clip `text` to at most `max` UTF-16 code units without splitting a surrogate pair. */
function fit(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	const cut = text.substring(0, max);
	return (text.codePointAt(cut.length - 1) ?? 0) > 0xffff ? cut.slice(0, -1) : cut;
}

const COMPOSER_KEY_BINDINGS: KeyBinding[] = [
	{ name: "n", ctrl: true, action: "move-down" },
	{ name: "p", ctrl: true, action: "move-up" },
	{ name: "return", action: "submit" },
	{ name: "kpenter", action: "submit" },
	{ name: "return", shift: true, action: "newline" },
	{ name: "kpenter", shift: true, action: "newline" },
	{ name: "return", meta: true, action: "newline" },
	{ name: "kpenter", meta: true, action: "newline" },
	{ name: "linefeed", action: "newline" },
];

export type ComposerPill = {
	/** Native extmark ID. */
	readonly markId: number;
	/** Caller-assigned pill identifier. */
	readonly id: string;
	/** Inclusive document display-cell offset. */
	readonly start: number;
	/** Exclusive document display-cell offset. */
	readonly end: number;
};

export type ComposerPillRange = {
	/** Caller-assigned pill identifier. */
	readonly id: string;
	/** Inclusive UTF-16 index in `value`. */
	readonly start: number;
	/** Exclusive UTF-16 index in `value`. */
	readonly end: number;
};

export type ComposerDraft = {
	readonly text: string;
	readonly pills: readonly { readonly id: string; readonly start: number; readonly end: number }[];
};

export type ComposerSlashCommand = {
	/** Inclusive UTF-16 index where `/command` starts in `value`. */
	readonly start: number;
	/** Exclusive UTF-16 index where `/command ...` ends in `value`. */
	readonly end: number;
	/** The `/command ...` text itself. */
	readonly text: string;
	/** Inclusive UTF-16 index to remove when running the command (includes a leading space after a pill). */
	readonly removeStart: number;
	/** Exclusive UTF-16 index to remove when running the command. */
	readonly removeEnd: number;
};

export type ComposerOptions = Omit<
	TextareaOptions,
	"width" | "height" | "wrapMode" | "keyBindings" | "onContentChange" | "syntaxStyle"
> & {
	maxLength?: number;
	focused?: boolean;
	onInput?: (value: string) => void;
};

/** Multiline, soft-wrapping composer with atomic inline image pills, synchronous change notification, and visual boundary queries. */
export class ComposerInput extends TextareaRenderable {
	#maxLength: number;
	#onInput: ((value: string) => void) | undefined;
	#syntaxStyle: SyntaxStyle;
	#pillStyleId: number;
	#pillTypeId: number;
	#lastNotified = "";
	#lastNotifiedPills = "";
	#suppressNotify = false;

	constructor(ctx: RenderContext, options: ComposerOptions = {}) {
		const { maxLength = COMPOSER_MAX_LENGTH, focused, onInput, ...rest } = options;
		const syntaxStyle = SyntaxStyle.fromStyles(
			{
				pill: { fg: COLORS.bg, bg: COLORS.cyan, bold: true },
			},
			ctx.nativeScene,
		);
		try {
			super(ctx, {
				...rest,
				syntaxStyle,
				width: "100%",
				height: "100%",
				wrapMode: "word",
				keyBindings: COMPOSER_KEY_BINDINGS,
				onContentChange: () => this.#notify(),
			});
		} catch (error) {
			syntaxStyle.destroy();
			throw error;
		}
		this.#syntaxStyle = syntaxStyle;
		this.#pillStyleId = syntaxStyle.getStyleId("pill") ?? 0;
		this.#pillTypeId = this.extmarks.registerType("image-pill");
		this.#maxLength = maxLength;
		this.#onInput = onInput;
		this.#lastNotified = this.plainText;
		this.#lastNotifiedPills = this.#pillSignature();
		if (focused) this.focus();
	}

	protected override destroyOwnedResources(): void {
		try {
			super.destroyOwnedResources();
		} finally {
			this.#syntaxStyle.destroy();
		}
	}

	set maxLength(value: number) {
		this.#maxLength = value;
	}

	get onInput(): ((value: string) => void) | undefined {
		return this.#onInput;
	}

	set onInput(handler: ((value: string) => void) | undefined) {
		this.#onInput = handler;
	}

	get value(): string {
		return this.plainText;
	}

	set value(text: string) {
		const next = fit(text.replace(/\r\n?/g, "\n"), this.#maxLength);
		if (next === this.plainText && !this.pills().length) return;
		this.#suppressNotify = true;
		try {
			if (next) {
				this.setText(next);
				this.gotoBufferEnd();
			} else {
				this.clear();
			}
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** UTF-16 index of the cursor within `value`. */
	get cursorIndex(): number {
		return this.editBuffer.cellOffsetToStringIndex(this.cursorOffset);
	}

	/** Active atomic pills, sorted by document offset. */
	pills(): ComposerPill[] {
		if (this.isDestroyed) return [];
		return this.extmarks
			.getAllForTypeId(this.#pillTypeId)
			.filter((mark): mark is Extmark & { data: string } => mark.virtual && typeof mark.data === "string")
			.sort((a, b) => a.start - b.start)
			.map(mark => ({ markId: mark.id, id: mark.data, start: mark.start, end: mark.end }));
	}

	/** Active pill spans in UTF-16 indices of `value`. */
	pillRanges(): ComposerPillRange[] {
		return this.pills().map(pill => ({
			id: pill.id,
			start: this.editBuffer.cellOffsetToStringIndex(pill.start),
			end: this.editBuffer.cellOffsetToStringIndex(pill.end),
		}));
	}

	/** Insert an atomic pill at the cursor with no extra surrounding space. Returns whether it fit. */
	insertPill(id: string, label: string): boolean {
		const clean = label.replace(/[\r\n]+/g, " ");
		if (!clean) return false;
		const budget = this.#maxLength - this.plainText.length + this.getSelectedText().length;
		if (clean.length > budget) return false;
		this.#suppressNotify = true;
		let created = false;
		try {
			if (this.hasSelection()) super.deleteSelection();
			const start = this.cursorOffset;
			super.insertText(clean);
			const end = this.cursorOffset;
			if (end > start) {
				const markId = this.extmarks.create({
					start,
					end,
					virtual: true,
					typeId: this.#pillTypeId,
					styleId: this.#pillStyleId,
					data: id,
				});
				created = markId > 0;
			}
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
		return created;
	}

	/** Delete the pill identified by `id` while preserving surrounding text, other pills, and cursor placement. */
	removePill(id: string): boolean {
		const pill = this.pills().find(p => p.id === id);
		if (!pill) return false;
		return this.#deleteCellRange(pill.start, pill.end);
	}

	/** Delete every pill while leaving typed non-pill text intact. */
	removeAllPills(): void {
		const current = this.pills();
		if (!current.length) return;
		this.#suppressNotify = true;
		try {
			for (let i = current.length - 1; i >= 0; i--) {
				const pill = current[i]!;
				this.#deleteCellRangeRaw(pill.start, pill.end);
			}
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** Remove all non-pill text while keeping existing pills intact. */
	clearNonPillText(): void {
		const current = this.pills();
		if (!current.length) {
			this.value = "";
			return;
		}
		const totalCells = this.editBuffer.stringIndexToCellOffset(this.plainText.length);
		const gaps: { start: number; end: number }[] = [];
		let cursor = 0;
		for (const pill of current) {
			if (pill.start > cursor) gaps.push({ start: cursor, end: pill.start });
			cursor = pill.end;
		}
		if (totalCells > cursor) gaps.push({ start: cursor, end: totalCells });
		if (!gaps.length) return;
		this.#suppressNotify = true;
		try {
			for (let i = gaps.length - 1; i >= 0; i--) {
				const gap = gaps[i]!;
				this.#deleteCellRangeRaw(gap.start, gap.end);
			}
			this.gotoBufferEnd();
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** Replace non-pill text while preserving any existing pills (used for history recall). */
	setNonPillText(text: string): void {
		const current = this.pills();
		if (!current.length) {
			this.value = text;
			return;
		}
		const normalized = text.replace(/\r\n?/g, "\n");
		this.#suppressNotify = true;
		try {
			const totalCells = this.editBuffer.stringIndexToCellOffset(this.plainText.length);
			const gaps: { start: number; end: number }[] = [];
			let cursor = 0;
			for (const pill of current) {
				if (pill.start > cursor) gaps.push({ start: cursor, end: pill.start });
				cursor = pill.end;
			}
			if (totalCells > cursor) gaps.push({ start: cursor, end: totalCells });
			for (let i = gaps.length - 1; i >= 0; i--) {
				const gap = gaps[i]!;
				this.#deleteCellRangeRaw(gap.start, gap.end);
			}
			this.gotoBufferEnd();
			const budget = this.#maxLength - this.plainText.length;
			const inserted = fit(normalized, budget);
			if (inserted) super.insertText(inserted);
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** Buffer text with all pill ranges removed, collapsing any redundant space left across a removed pill. */
	strippedText(): string {
		const text = this.plainText;
		const ranges = this.pillRanges();
		if (!ranges.length) return text;
		let out = "";
		let cursor = 0;
		const append = (part: string, afterPill: boolean): void => {
			if (!part) return;
			if (afterPill && out.endsWith(" ") && part.startsWith(" ")) out += part.slice(1);
			else out += part;
		};
		for (let i = 0; i < ranges.length; i++) {
			const range = ranges[i]!;
			const part = text.slice(cursor, range.start);
			cursor = range.end;
			if (i > 0 && (!out || out.endsWith(" ")) && /^[ \t]+$/.test(part)) continue;
			append(part, i > 0);
		}
		append(text.slice(cursor), true);
		return out;
	}

	/**
	 * Locate a single-line `/command ...` draft even when image pills sit beside it.
	 * Returns undefined if there is any non-pill text split across pills, any newline, or no leading `/`.
	 */
	slashCommand(): ComposerSlashCommand | undefined {
		const text = this.plainText;
		if (!text || text.includes("\n")) return undefined;
		const ranges = this.pillRanges();
		if (!ranges.length) {
			if (!text.startsWith("/")) return undefined;
			return { start: 0, end: text.length, text, removeStart: 0, removeEnd: text.length };
		}
		const segments: { segStart: number; segEnd: number; trimmedStart: number }[] = [];
		let cursor = 0;
		const pushSegment = (segStart: number, segEnd: number): void => {
			if (segEnd <= segStart) return;
			const slice = text.slice(segStart, segEnd);
			const lead = slice.search(/\S/);
			if (lead < 0) return;
			segments.push({ segStart, segEnd, trimmedStart: segStart + lead });
		};
		for (const range of ranges) {
			pushSegment(cursor, range.start);
			cursor = range.end;
		}
		pushSegment(cursor, text.length);
		if (segments.length !== 1) return undefined;
		const seg = segments[0]!;
		const cmdText = text.slice(seg.trimmedStart, seg.segEnd);
		if (!cmdText.startsWith("/")) return undefined;
		return {
			start: seg.trimmedStart,
			end: seg.segEnd,
			text: cmdText,
			removeStart: seg.segStart > 0 ? seg.segStart : seg.trimmedStart,
			removeEnd: seg.segEnd,
		};
	}

	/** Snapshot text and live pills so a draft can be restored intact (e.g. after an approval or failed send). */
	captureDraft(): ComposerDraft {
		return {
			text: this.plainText,
			pills: this.pills().map(({ id, start, end }) => ({ id, start, end })),
		};
	}

	/** Restore a snapshot captured with `captureDraft()`. */
	restoreDraft(draft: ComposerDraft): void {
		const next = fit(draft.text.replace(/\r\n?/g, "\n"), this.#maxLength);
		this.#suppressNotify = true;
		try {
			if (next) {
				this.setText(next);
				const totalCells = this.editBuffer.stringIndexToCellOffset(next.length);
				for (const pill of draft.pills) {
					if (pill.start >= 0 && pill.end > pill.start && pill.end <= totalCells) {
						this.extmarks.create({
							start: pill.start,
							end: pill.end,
							virtual: true,
							typeId: this.#pillTypeId,
							styleId: this.#pillStyleId,
							data: pill.id,
						});
					}
				}
				this.gotoBufferEnd();
			} else {
				this.clear();
			}
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** Replace `[start, end)` (UTF-16 indices in `value`) with `text` while preserving pills outside that range. */
	replaceRange(start: number, end: number, text: string): void {
		const full = this.plainText;
		const from = Math.max(0, Math.min(start, full.length));
		const to = Math.max(from, Math.min(end, full.length));
		const normalized = text.replace(/\r\n?/g, "\n");
		const budget = Math.max(0, this.#maxLength - (full.length - (to - from)));
		const inserted = fit(normalized, budget);
		const fromOffset = this.editBuffer.stringIndexToCellOffset(from);
		const toOffset = this.editBuffer.stringIndexToCellOffset(to);
		const fromPos = this.editBuffer.offsetToPosition(fromOffset);
		const toPos = this.editBuffer.offsetToPosition(toOffset);
		if (!fromPos || !toPos) return;
		this.#suppressNotify = true;
		try {
			this.clearSelection();
			if (toOffset > fromOffset) this.deleteRange(fromPos.row, fromPos.col, toPos.row, toPos.col);
			this.editBuffer.setCursor(fromPos.row, fromPos.col);
			if (inserted) super.insertText(inserted);
		} finally {
			this.#suppressNotify = false;
		}
		this.#notify();
	}

	/** Wrapped visual rows needed to display the current draft at `width` columns (empty composer stays 1 row). */
	visualLines(width: number): number {
		if (!this.plainText) return 1;
		return Math.max(1, this.editorView.measureForDimensions(Math.max(1, width), 0)?.lineCount ?? 1);
	}

	/** Whether the cursor sits on the very first visual row (used to decide when Up recalls history). */
	get onFirstVisualLine(): boolean {
		if (this.logicalCursor.row > 0) return false;
		return this.editorView.getVisualSOL().logicalCol === 0;
	}

	/** Whether the cursor sits on the very last visual row (used to decide when Down recalls history). */
	get onLastVisualLine(): boolean {
		if (this.logicalCursor.row < this.lineCount - 1) return false;
		return this.editorView.getVisualEOL().offset >= this.editBuffer.getEOL().offset;
	}

	override insertChar(char: string): void {
		const budget = this.#maxLength - this.plainText.length + this.getSelectedText().length;
		if (budget <= 0) return;
		super.insertChar(char);
		this.#notify();
	}

	override insertText(text: string): void {
		const normalized = text.replace(/\r\n?/g, "\n");
		if (!normalized) return;
		const budget = this.#maxLength - this.plainText.length + this.getSelectedText().length;
		const toInsert = fit(normalized, budget);
		if (!toInsert) return;
		super.insertText(toInsert);
		this.#notify();
	}

	override deleteSelection(): boolean {
		const result = super.deleteSelection();
		this.#notify();
		return result;
	}

	override newLine(): boolean {
		const budget = this.#maxLength - this.plainText.length + this.getSelectedText().length;
		if (budget <= 0) return false;
		if (this.hasSelection()) {
			super.insertText("\n");
			this.#notify();
			return true;
		}
		const result = super.newLine();
		this.#notify();
		return result;
	}

	override moveCursorLeft(options?: { select?: boolean }): boolean {
		if (!options?.select && !this.hasSelection()) {
			const offset = this.cursorOffset;
			const pill = this.pills().find(p => p.end === offset);
			if (pill) {
				this.cursorOffset = pill.start;
				this.requestRender();
				return true;
			}
		}
		return super.moveCursorLeft(options);
	}

	override moveCursorRight(options?: { select?: boolean }): boolean {
		if (!options?.select && !this.hasSelection()) {
			const offset = this.cursorOffset;
			const pill = this.pills().find(p => p.start === offset);
			if (pill) {
				this.cursorOffset = pill.end;
				this.requestRender();
				return true;
			}
			const result = super.moveCursorRight(options);
			const next = this.cursorOffset;
			const jumped = this.pills().find(p => offset < p.start && next >= p.end);
			if (jumped) {
				this.cursorOffset = jumped.start;
				this.requestRender();
			}
			return result;
		}
		return super.moveCursorRight(options);
	}

	override deleteCharBackward(): boolean {
		const result = super.deleteCharBackward();
		this.#notify();
		return result;
	}

	override deleteChar(): boolean {
		const result = super.deleteChar();
		this.#notify();
		return result;
	}

	override deleteLine(): boolean {
		const result = super.deleteLine();
		this.#notify();
		return result;
	}

	override deleteWordBackward(): boolean {
		if (!this.hasSelection()) {
			const current = this.editBuffer.getCursorPosition();
			const prev = this.editBuffer.getPrevWordBoundary();
			if (prev.offset < current.offset) {
				let startOffset = prev.offset;
				for (const pill of this.pills()) {
					if (pill.start < startOffset && pill.end > startOffset) startOffset = pill.start;
				}
				const startPos = this.editBuffer.offsetToPosition(startOffset);
				if (startPos) {
					this.deleteRange(startPos.row, startPos.col, current.row, current.col);
					this._ctx.clearSelection();
					this.requestRender();
					this.#notify();
					return true;
				}
			}
		}
		const result = super.deleteWordBackward();
		this.#notify();
		return result;
	}

	override deleteWordForward(): boolean {
		if (!this.hasSelection()) {
			const current = this.editBuffer.getCursorPosition();
			const next = this.editBuffer.getNextWordBoundary();
			if (next.offset > current.offset) {
				let endOffset = next.offset;
				for (const pill of this.pills()) {
					if (pill.start < endOffset && pill.end > endOffset) endOffset = pill.end;
				}
				const endPos = this.editBuffer.offsetToPosition(endOffset);
				if (endPos) {
					this.deleteRange(current.row, current.col, endPos.row, endPos.col);
					this._ctx.clearSelection();
					this.requestRender();
					this.#notify();
					return true;
				}
			}
		}
		const result = super.deleteWordForward();
		this.#notify();
		return result;
	}

	override deleteToLineStart(): boolean {
		const result = super.deleteToLineStart();
		this.#notify();
		return result;
	}

	override deleteToLineEnd(): boolean {
		const result = super.deleteToLineEnd();
		this.#notify();
		return result;
	}

	override undo(): boolean {
		const result = super.undo();
		this.#notify();
		return result;
	}

	override redo(): boolean {
		const result = super.redo();
		this.#notify();
		return result;
	}

	#deleteCellRange(startOffset: number, endOffset: number): boolean {
		this.#suppressNotify = true;
		let deleted = false;
		try {
			deleted = this.#deleteCellRangeRaw(startOffset, endOffset);
		} finally {
			this.#suppressNotify = false;
		}
		if (deleted) this.#notify();
		return deleted;
	}

	#deleteCellRangeRaw(startOffset: number, endOffset: number): boolean {
		if (endOffset <= startOffset) return false;
		const startPos = this.editBuffer.offsetToPosition(startOffset);
		const endPos = this.editBuffer.offsetToPosition(endOffset);
		if (!startPos || !endPos) return false;
		const prevCursor = this.cursorOffset;
		const removed = endOffset - startOffset;
		const nextCursor =
			prevCursor >= endOffset ? prevCursor - removed : prevCursor > startOffset ? startOffset : prevCursor;
		this.clearSelection();
		this.deleteRange(startPos.row, startPos.col, endPos.row, endPos.col);
		this.cursorOffset = nextCursor;
		return true;
	}

	#pillSignature(): string {
		return this.pills()
			.map(pill => `${pill.markId}:${pill.id}:${pill.start}:${pill.end}`)
			.join(",");
	}

	#notify(): void {
		if (this.isDestroyed || this.#suppressNotify) return;
		const value = this.plainText;
		const pills = this.#pillSignature();
		if (value === this.#lastNotified && pills === this.#lastNotifiedPills) return;
		this.#lastNotified = value;
		this.#lastNotifiedPills = pills;
		this.#onInput?.(value);
	}
}

// OpenTUI's Solid renderer owns this native editor. The edit buffer needs a
// single stable renderable for its cursor, undo history, and extmarks.
extend({ composer: ComposerInput });

declare module "@opentui/solid" {
	interface OpenTUIComponents {
		composer: typeof ComposerInput;
	}
}
