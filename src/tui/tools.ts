import { BoxRenderable, type Renderable, type RenderContext, TextRenderable } from "@opentui/core";
import { highlight, isVisible, type Selectable, span, styled, type Span } from "./style.js";

/** One compact status row. Streaming output and the result stay attached to their original call. */
export class ToolCall extends BoxRenderable implements Selectable {
	readonly name: string;
	#summary: TextRenderable;
	#details: BoxRenderable;
	#status: Span = span("⚙ ", "yellow");
	#selected = false;

	readonly #group: ToolGroup;
	readonly #media: BoxRenderable[] = [];

	constructor(ctx: RenderContext, name: string, detail: string, expanded: boolean, group: ToolGroup) {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.name = name;
		this.#group = group;
		this.#summary = new TextRenderable(ctx, {
			height: 1,
			wrapMode: "none",
			onMouseDown: () => this.expand(!this.#details.visible),
		});
		this.add(this.#summary);
		this.#details = new BoxRenderable(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			paddingLeft: 2,
			visible: expanded,
		});
		this.add(this.#details);
		if (detail) this.#line(span(detail, "dim"));
		this.#draw();
	}

	#line(part: Span): void {
		this.#details.add(new TextRenderable(this.ctx, { content: styled([part]), wrapMode: "word", flexShrink: 0 }));
	}

	output(line: string): void {
		this.#line(span("│ " + line, "faint"));
	}

	finish(ok: boolean, detail: string): void {
		this.#status = ok ? span("✓ ", "green") : span("✗ ", "red");
		if (detail) this.#line(span(detail, ok ? "dim" : "red"));
		this.#draw();
		this.#group.finished(ok);
	}

	addMedia(view: BoxRenderable): void {
		this.#media.push(view);
		this.add(view);
		view.visible = this.expanded || !this.#group.multiple;
		this.#draw();
	}

	revealMedia(): void {
		if (this.#group.multiple) {
			this.#group.showCalls(true);
			this.expand(true);
		}
	}

	get expanded(): boolean {
		return this.#details.visible;
	}
	/** Extra horizontal indent from the surrounding WorkGroup body and open ToolGroup gutter. */
	get ancestorIndent(): number {
		return 2 + this.#group.gutter;
	}
	canSelect(): boolean {
		return isVisible(this);
	}

	toggle(): void {
		this.expand(!this.expanded);
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#draw();
	}

	expand(value: boolean): void {
		const changed = this.#details.visible !== value;
		this.#details.visible = value;
		for (const view of this.#media) view.visible = value || !this.#group.multiple;
		this.#draw();
		if (changed) this.#group.changed();
	}

	#draw(): void {
		const row = [
			span(this.expanded ? "▾ " : "▸ ", "dim"),
			this.#status,
			span(this.name, "text", { bold: true }),
			...(this.#group.multiple && this.#media.length ? [span(" ▣", "cyan")] : []),
		];
		this.#summary.content = this.#selected ? highlight(row) : styled(row);
	}
}

/** Consecutive calls share one row. When open, the left gutter folds the whole list,
 * leaving the individual disclosure arrows (and exactly one row per call) on the right. */
export class ToolGroup extends BoxRenderable implements Selectable {
	readonly #summary: TextRenderable;
	readonly #list: BoxRenderable;
	readonly #calls: ToolCall[] = [];
	readonly #onChange: (() => void) | undefined;
	#open = false;
	#selected = false;
	#pending = 0;
	#failed = 0;

	constructor(ctx: RenderContext, expanded: boolean, onChange?: () => void) {
		super(ctx, { flexDirection: "row", flexShrink: 0 });
		this.#open = expanded;
		this.#onChange = onChange;
		this.#summary = new TextRenderable(ctx, {
			height: 1,
			wrapMode: "none",
			flexShrink: 0,
			onMouseDown: () => this.showCalls(!this.#open),
		});
		this.#list = new BoxRenderable(ctx, { flexDirection: "column", flexGrow: 1, minWidth: 0 });
		this.add(this.#summary);
		this.add(this.#list);
	}

	get name(): string {
		return `${this.#calls.length} tool calls`;
	}
	get multiple(): boolean {
		return this.#calls.length > 1;
	}
	get gutter(): number {
		return this.multiple ? ("▾ " + this.#calls.length).length + 1 : 0;
	}
	get open(): boolean {
		return this.#open;
	}
	canSelect(): boolean {
		return this.multiple && isVisible(this.#summary);
	}
	get scrollTarget(): Renderable {
		return this.#summary;
	}

	toggle(): void {
		this.showCalls(!this.#open);
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#refresh();
	}

	changed(): void {
		this.#onChange?.();
	}

	finished(ok: boolean): void {
		this.#pending--;
		if (!ok) this.#failed++;
		this.#refresh();
	}

	start(name: string, detail: string, expanded: boolean): ToolCall {
		const call = new ToolCall(this.ctx, name, detail, expanded, this);
		this.#calls.push(call);
		this.#list.add(call);
		this.#pending++;
		// Keep a call the user already opened visible as the second one arrives.
		if (this.#calls.length === 2) {
			const first = this.#calls[0]!;
			if (first.expanded) this.#open = true;
			first.expand(first.expanded);
		}
		this.#refresh();
		this.#onChange?.();
		return call;
	}

	showCalls(open: boolean): void {
		const changed = this.#open !== open;
		this.#open = open;
		this.#refresh();
		if (changed) this.#onChange?.();
	}

	expandAll(mode: "collapse" | "list" | "expand"): void {
		this.showCalls(mode !== "collapse");
		for (const call of this.#calls) call.expand(mode === "expand");
	}

	#refresh(): void {
		const count = this.#calls.length;
		this.#summary.visible = count > 1;
		this.#list.visible = count === 1 || this.#open;
		if (count <= 1) return;
		// When expanded, the summary becomes a clickable fold control in the side gutter.
		this.#summary.selectable = !this.#open;
		this.#summary.flexGrow = this.#open ? 0 : 1;
		this.#summary.flexShrink = this.#open ? 0 : 1;
		this.#summary.marginRight = this.#open ? 1 : 0;
		const row = this.#open
			? [span("▾ " + count, "dim")]
			: [
					span("▸ ", "dim"),
					this.#failed ? span("✗ ", "red") : this.#pending ? span("⚙ ", "yellow") : span("✓ ", "green"),
					span(count + " tool calls", "text", { bold: true }),
					...(this.#failed ? [span(" · " + this.#failed + " failed", "red")] : []),
					...(this.#pending ? [span(" · " + this.#pending + " running", "yellow")] : []),
				];
		this.#summary.content = this.#selected ? highlight(row) : styled(row);
	}
}
