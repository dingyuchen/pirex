import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import type { Shortcut } from "./keys.js";
import { COLORS, span, styled, type Span } from "./style.js";

type Candidate = {
	key?: string;
	label: string;
	annotation?: string;
	suffix?: string;
	group?: object;
	heading?: string;
};

function clip(text: string, width: number): string {
	if (width <= 0) return "";
	if (stringWidth(text) <= width) return text;
	let result = "";
	for (const { segment } of new Intl.Segmenter().segment(text)) {
		const size = stringWidth(segment);
		if (size >= width) break;
		result += segment;
		width -= size;
	}
	return result + "…";
}

/** One line per candidate. The caller owns selection and can interleave custom lines. */
export class PickerList {
	readonly panel: BoxRenderable;

	constructor(ctx: RenderContext) {
		this.panel = new BoxRenderable(ctx, {
			visible: false,
			flexDirection: "column",
			flexShrink: 0,
			border: ["top"],
			borderColor: COLORS.blue,
			paddingLeft: 1,
			onMouseDown: event => event.preventDefault(),
		});
	}

	get width(): number {
		return Math.max(0, (this.panel.ctx.terminalWidth ?? 80) - 1);
	}

	clear(): void {
		for (const child of this.panel.getChildren()) child.destroyRecursively();
	}

	line(parts: Span[], click?: () => void): void {
		this.panel.add(
			new TextRenderable(this.panel.ctx, {
				content: styled(parts),
				height: 1,
				wrapMode: "none",
				...(click ? { onMouseDown: click } : {}),
			}),
		);
	}

	title(title: string, index: number, length: number, rightAlignCount = false): void {
		const count = `${length ? index + 1 : 0}/${length}`;
		if (!rightAlignCount) {
			this.line([span(title, "text", { bold: true }), span("  " + count, "dim")]);
			return;
		}
		const room = this.width - count.length;
		const label = clip(title, room - 1);
		this.line([span(label, "cyan"), span(" ".repeat(Math.max(0, room - stringWidth(label))) + count, "dim")]);
	}

	rows(rows: readonly Candidate[], index: number, budget: number, pick: (index: number) => void): void {
		if (!rows.length) return;
		// Headers take screen space but never a selection index. Repeat the first visible group's header.
		let first = index;
		let end = first + 1;
		let used = rows[first]?.group ? 2 : 1;
		while (used < budget && end - first < 10 && (first > 0 || end < rows.length)) {
			const above = first > 0 && (end === rows.length || index - first < end - index);
			const boundary = above ? first : end;
			const cost = rows[boundary - 1]?.group !== rows[boundary]?.group ? 2 : 1;
			if (used + cost > budget) break;
			used += cost;
			if (above) first--;
			else end++;
		}

		// Measure the full list so scrolling never moves a column.
		let keyWidth = 0;
		let labelWidth = 0;
		let annotationWidth = 0;
		for (const row of rows) {
			if (row.key) keyWidth = Math.max(keyWidth, stringWidth(row.key));
			if (row.key || row.annotation) labelWidth = Math.max(labelWidth, stringWidth(row.label));
			if (row.annotation) annotationWidth = Math.max(annotationWidth, stringWidth(row.annotation));
		}
		const gap = this.width >= 2 + keyWidth + 2 + labelWidth ? 2 : 1;
		const available = this.width - 2 - (keyWidth ? keyWidth + gap : 0);
		const annotate = available >= labelWidth + 2 + annotationWidth;
		for (let i = first; i < end; i++) {
			const row = rows[i]!;
			if (row.heading && (i === first || rows[i - 1]?.group !== row.group)) {
				this.line([span(row.heading, "cyan", { bold: true })]);
			}
			const selected = i === index;
			const parts = [span(selected ? "> " : "  ", "blue")];
			if (keyWidth) {
				const key = row.key ?? "";
				parts.push(span(key + " ".repeat(keyWidth - stringWidth(key) + gap), "blue", { bold: selected }));
			}
			const label = keyWidth ? clip(row.label, available) : row.label;
			parts.push(span(label, selected ? "blue" : "text", { bold: selected }));
			if (annotate && row.annotation) {
				parts.push(span(" ".repeat(labelWidth - stringWidth(row.label) + 2) + row.annotation, "dim"));
			}
			if (row.suffix) parts.push(span(row.suffix, "dim"));
			this.line(parts, () => pick(i));
		}
	}

	footer({ effort = false, compact = false } = {}): void {
		const width = this.width;
		const hints = width >= 78 ? [span("Keyboard: ", "text", { bold: true })] : [];
		const key = (name: string, action: string) => hints.push(span(name, "blue"), span(" " + action + "  ", "dim"));
		key("↑/↓", width >= 65 ? "Navigate" : "Move");
		if (effort) key("←/→", "Effort");
		key("enter", "Select");
		key("esc", "Close");
		if (compact && width < 33) this.line([span(width >= 13 ? "↑/↓ enter esc" : "↑↓ ↵ esc", "blue")]);
		else this.line(hints);
	}
}

type WhichKeyRow = { key: string; label: string; annotation?: string };

/** Non-focusing prefix help. Keyboard and mouse selections go back through the same resolver. */
export class WhichKey {
	readonly panel: BoxRenderable;
	#list: PickerList;
	#pick: (key: string) => void;
	#title = "";
	#rows: readonly WhichKeyRow[] = [];
	#index = 0;

	constructor(ctx: RenderContext, onPick: (key: string) => void) {
		this.#list = new PickerList(ctx);
		this.panel = this.#list.panel;
		this.#pick = onPick;
	}

	show(title: string, rows: readonly WhichKeyRow[], index: number): void {
		if (!rows.length) return this.close();
		this.#title = title;
		this.#rows = rows;
		this.#index = Math.max(0, Math.min(index, rows.length - 1));
		this.panel.visible = true;
		this.draw();
	}

	close(): void {
		this.panel.visible = false;
		this.#rows = [];
		this.#list.clear();
	}

	draw(): void {
		if (!this.panel.visible) return;
		const list = this.#list;
		const rows = this.#rows;
		list.clear();
		list.title(this.#title, this.#index, rows.length, true);
		const budget = Math.max(1, (this.panel.ctx.terminalHeight ?? 24) - 10);
		list.rows(rows, this.#index, budget, i => this.#pick(rows[i]!.key));
		list.footer({ compact: true });
	}
}

/** Clicks fill the composer. Only submitting the composer answers the request. */
export class ApprovalPicker {
	readonly panel: BoxRenderable;
	#list: PickerList;
	#pick: (answer: "y" | "n") => void;
	#title = "";
	#detail = "";

	constructor(ctx: RenderContext, onPick: (answer: "y" | "n") => void) {
		this.#list = new PickerList(ctx);
		this.panel = this.#list.panel;
		this.panel.borderColor = COLORS.yellow;
		this.#pick = onPick;
	}

	show(title: string, detail = ""): void {
		this.#title = title.replace(/[\r\n\t]+/g, " ");
		this.#detail = detail.replace(/[\r\n\t]+/g, " ");
		this.panel.visible = true;
		this.draw();
	}

	/** Swallow navigation intended for the underlying menu without choosing an answer. */
	key(input: Shortcut): boolean {
		return (
			this.panel.visible && !input.ctrl && !input.meta && !input.shift && (input.name === "up" || input.name === "down")
		);
	}

	close(): void {
		this.panel.visible = false;
		this.#list.clear();
	}

	draw(): void {
		if (!this.panel.visible) return;
		const list = this.#list;
		const width = list.width;
		list.clear();
		const prefix = width >= 24 ? "Approve?  " : "";
		list.line([span(clip(prefix + this.#title, width), "yellow", { bold: true })]);
		if (this.#detail) list.line([span(clip(this.#detail, width), "dim")]);
		for (const [key, label] of [
			["y", "Allow"],
			["n", "Deny"],
		] as const) {
			list.line([span(key, "blue"), span(clip("  " + label, width - 1))], () => this.#pick(key));
		}
		list.line([span(clip(width >= 16 ? "Enter to confirm" : "Enter", width), "dim")]);
	}
}
