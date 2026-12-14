// The interactive prompt composer: a wrapping, auto-growing multiline editor built on OpenTUI's TextareaRenderable.
// Plain Enter sends; Shift+Enter (plus Alt+Enter, Ctrl+J, and LF-emitting terminals) inserts a newline without sending.
// Content height grows with soft-wrapped lines and explicit newlines up to the screen budget, then scrolls internally
// so the cursor and full draft stay accessible.
import { TextareaRenderable, type KeyBinding, type RenderContext, type TextareaOptions } from "@opentui/core";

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
	{ name: "return", action: "submit" },
	{ name: "kpenter", action: "submit" },
	{ name: "return", shift: true, action: "newline" },
	{ name: "kpenter", shift: true, action: "newline" },
	{ name: "return", meta: true, action: "newline" },
	{ name: "kpenter", meta: true, action: "newline" },
	{ name: "linefeed", action: "newline" },
	{ name: "j", ctrl: true, action: "newline" },
	{ name: "p", ctrl: true, action: "move-up" },
	{ name: "n", ctrl: true, action: "move-down" },
];

export type ComposerOptions = Omit<
	TextareaOptions,
	"width" | "height" | "wrapMode" | "keyBindings" | "onContentChange"
> & {
	maxLength?: number;
	onInput?: (value: string) => void;
};

/** Multiline, soft-wrapping composer with synchronous change notification and visual boundary queries. */
export class ComposerInput extends TextareaRenderable {
	#maxLength: number;
	#onInput: ((value: string) => void) | undefined;
	#lastNotified = "";

	constructor(ctx: RenderContext, options: ComposerOptions) {
		const { maxLength = COMPOSER_MAX_LENGTH, onInput, ...rest } = options;
		super(ctx, {
			...rest,
			width: "100%",
			height: "100%",
			wrapMode: "word",
			keyBindings: COMPOSER_KEY_BINDINGS,
			onContentChange: () => this.#notify(),
		});
		this.#maxLength = maxLength;
		this.#onInput = onInput;
		this.#lastNotified = this.plainText;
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
		if (next === this.plainText) return;
		if (next) {
			this.setText(next);
			this.gotoBufferEnd();
		} else {
			this.clear();
		}
		this.#notify();
	}

	/** UTF-16 index of the cursor within `value`. */
	get cursorIndex(): number {
		return this.editBuffer.cellOffsetToStringIndex(this.cursorOffset);
	}

	/** Replace `[start, end)` (UTF-16 indices in `value`) with `text`, placing the cursor right after the inserted text. */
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
		this.clearSelection();
		if (toOffset > fromOffset) this.deleteRange(fromPos.row, fromPos.col, toPos.row, toPos.col);
		this.editBuffer.setCursor(fromPos.row, fromPos.col);
		if (inserted) super.insertText(inserted);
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

	override insertText(text: string): void {
		const normalized = text.replace(/\r\n?/g, "\n");
		if (!normalized) return;
		const budget = this.#maxLength - this.plainText.length + this.getSelectedText().length;
		const toInsert = fit(normalized, budget);
		if (!toInsert) return;
		super.insertText(toInsert);
		this.#notify();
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
		const result = super.deleteWordBackward();
		this.#notify();
		return result;
	}

	override deleteWordForward(): boolean {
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

	#notify(): void {
		if (this.isDestroyed) return;
		const value = this.plainText;
		if (value === this.#lastNotified) return;
		this.#lastNotified = value;
		this.#onInput?.(value);
	}
}
