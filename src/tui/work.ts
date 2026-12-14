import type { TranscriptLink } from "./links.js";
import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import { clean, renderMarkdown } from "./markdown.js";
import type { ScrollableTable } from "./tables.js";
import { highlight, isVisible, type Selectable, span, styled } from "./style.js";

const graphemes = new Intl.Segmenter();
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function preview(text: string, cells: number): string {
	if (cells <= 0) return "";
	if (stringWidth(text) <= cells) return text;
	let result = "";
	for (const { segment } of graphemes.segment(text)) {
		cells -= stringWidth(segment);
		if (cells < 1) break;
		result += segment;
	}
	return result + "…";
}

/** One uninterrupted stretch of agent work. Its nested tool disclosures keep their own state. */
export class WorkGroup extends BoxRenderable implements Selectable {
	readonly name = "work";
	readonly scrollTarget: TextRenderable;
	readonly body: BoxRenderable;
	readonly #preview: TextRenderable;
	readonly #changed: () => void;
	readonly #tables: ScrollableTable[] = [];
	#cells: number;
	#selected = false;
	#live = true;
	#calls = 0;
	#running = 0;
	#failed = 0;
	#failure = "";
	#thoughts = 0;
	#updates = 0;
	#thought = "∴ Thinking…";
	#update = "";
	#latestIndex = -1;
	#manual = false;

	constructor(ctx: RenderContext, cells: number, expanded: boolean, changed: () => void) {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.#cells = cells;
		this.#changed = changed;
		const row = { height: 1, wrapMode: "none" as const, flexShrink: 0 };
		this.scrollTarget = new TextRenderable(ctx, { ...row, onMouseDown: () => this.toggle() });
		this.#preview = new TextRenderable(ctx, row);
		this.body = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, paddingLeft: 2, visible: expanded });
		this.add(this.scrollTarget);
		this.add(this.#preview);
		this.add(this.body);
	}

	get hasTools(): boolean {
		return this.#calls > 0;
	}
	canSelect(): boolean {
		return isVisible(this);
	}

	toggle(): void {
		this.expand(!this.body.visible);
	}

	expand(open: boolean, manual = true): void {
		this.#manual = manual;
		if (this.body.visible === open) return;
		this.body.visible = open;
		this.#draw();
		this.#changed();
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#draw();
	}

	refit(cells: number): void {
		this.#cells = cells;
		const bodyWidth = Math.max(1, cells - 2);
		for (const table of this.#tables) table.refit(bodyWidth);
		this.#draw();
	}

	setLive(live: boolean): void {
		if (this.#live === live) return;
		this.#live = live;
		this.#draw();
	}

	thought(text: string): void {
		const safe = clean(text);
		this.#thoughts++;
		this.#thought = "∴ " + (oneLine(safe) || "Thinking…");
		this.body.add(
			new TextRenderable(this.ctx, {
				content: styled([span("∴ " + safe, "faint", { italic: true })]),
				wrapMode: "word",
				flexShrink: 0,
			}),
		);
		this.#draw();
	}

	/** Inferred updates can arrive retroactively, before more recent thoughts or explicit commentary. */
	update(text: string, index = this.body.getChildrenCount()): (TranscriptLink | ScrollableTable)[] {
		this.#updates++;
		const rendered = renderMarkdown(this.ctx, text, {
			width: Math.max(1, this.#cells - 2),
			dim: true,
			onChange: this.#changed,
		});
		if (index > this.#latestIndex) {
			this.#latestIndex = index;
			this.#update = oneLine(rendered.plainText);
		} else this.#latestIndex++;
		this.body.add(rendered.root, index);
		this.#tables.push(...rendered.tables);
		this.#draw();
		return rendered.items as (TranscriptLink | ScrollableTable)[];
	}

	start(showTools: boolean): void {
		this.#calls++;
		this.#running++;
		if (showTools && !this.#manual) this.expand(true, false);
		this.#draw();
	}

	finish(name: string, ok: boolean): void {
		this.#running--;
		if (!ok) {
			this.#failed++;
			this.#failure = oneLine(clean(name));
		}
		this.#draw();
	}

	#draw(): void {
		const row = [
			span(this.body.visible ? "▾ " : "▸ ", "dim"),
			this.#failed ? span("✗ ", "red") : span(this.#live ? "⚙ " : "✓ ", "dim"),
			span(this.#live ? "Working" : "Work", "dim"),
		];
		const count = (n: number, noun: string) => span(` · ${n} ${noun}${n === 1 ? "" : "s"}`, "dim");
		if (this.#calls) row.push(count(this.#calls, "call"));
		if (this.#failed) row.push(span(` · ${this.#failed} failed`, "red"));
		if (this.#live && this.#running) row.push(span(` · ${this.#running} running`, "dim"));
		let remaining = this.#cells - stringWidth(row.map(s => s.text).join(""));
		if (this.#failure && stringWidth(this.#failure) + 3 <= remaining) {
			row.push(span(` (${this.#failure})`, "red"));
			remaining -= stringWidth(this.#failure) + 3;
		}
		for (const [n, noun] of [
			[this.#updates, "update"],
			[this.#thoughts, "thought"],
		] as const) {
			if (!n) continue;
			const part = count(n, noun);
			remaining -= stringWidth(part.text);
			if (remaining < 0) break;
			row.push(part);
		}
		this.scrollTarget.content = this.#selected ? highlight(row) : styled(row);
		this.#preview.visible = this.#live && !this.body.visible;
		if (this.#preview.visible)
			this.#preview.content = styled([span("  " + preview(this.#update || this.#thought, this.#cells - 2), "dim")]);
	}
}
