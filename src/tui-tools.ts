import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import { span, styled, type Span } from "./tui-style.js";

/** One compact status row. Streaming output and the result stay attached to their original call. */
export class ToolCall extends BoxRenderable {
	#summary: TextRenderable;
	#details: BoxRenderable;
	#name: string;
	#status: Span = span("⚙ ", "yellow");

	readonly #group: ToolGroup;
	readonly #media: BoxRenderable[] = [];

	constructor(ctx: RenderContext, name: string, detail: string, expanded: boolean, group: ToolGroup) {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.#name = name;
		this.#group = group;
		this.#summary = new TextRenderable(ctx, {
			height: 1, wrapMode: "none", onMouseDown: () => this.expand(!this.#details.visible),
		});
		this.add(this.#summary);
		this.#details = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, paddingLeft: 2 });
		this.add(this.#details);
		if (detail) this.#line(span(detail, "dim"));
		this.expand(expanded);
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
		this.expand(this.#details.visible);
		this.#group.finished(ok);
	}

	addMedia(view: BoxRenderable): void {
		this.#media.push(view);
		this.add(view);
		this.expand(this.expanded);
	}

	revealMedia(): void {
		if (this.#group.multiple) {
			this.#group.showCalls(true);
			this.expand(true);
		}
	}

	get expanded(): boolean { return this.#details.visible; }

	expand(value: boolean): void {
		this.#details.visible = value;
		for (const view of this.#media) view.visible = value || !this.#group.multiple;
		this.#summary.content = styled([
			span(value ? "▾ " : "▸ ", "dim"), this.#status, span(this.#name, "text", { bold: true }),
			...(this.#group.multiple && this.#media.length ? [span(" ▣", "cyan")] : []),
		]);
	}
}

/** Consecutive calls share one row. When open, the left gutter folds the whole list,
 * leaving the individual disclosure arrows (and exactly one row per call) on the right. */
export class ToolGroup extends BoxRenderable {
	readonly #summary: TextRenderable;
	readonly #list: BoxRenderable;
	readonly #calls: ToolCall[] = [];
	#open = false;
	#pending = 0;
	#failed = 0;

	constructor(ctx: RenderContext, expanded: boolean) {
		super(ctx, { flexDirection: "row", flexShrink: 0 });
		this.#open = expanded;
		this.#summary = new TextRenderable(ctx, {
			height: 1, wrapMode: "none", flexShrink: 0, onMouseDown: () => this.showCalls(!this.#open),
		});
		this.#list = new BoxRenderable(ctx, { flexDirection: "column", flexGrow: 1, minWidth: 0 });
		this.add(this.#summary);
		this.add(this.#list);
	}

	get multiple(): boolean { return this.#calls.length > 1; }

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
		return call;
	}

	showCalls(open: boolean): void {
		this.#open = open;
		this.#refresh();
	}

	expandAll(mode: "collapse" | "list" | "expand"): void {
		this.showCalls(mode !== "collapse");
		for (const call of this.#calls) call.expand(mode === "expand");
	}

	#refresh(): void {
		const count = this.#calls.length;
		this.#summary.visible = count > 1;
		this.#list.visible = count === 1 || this.#open;
		if (count === 1) return;
		this.#summary.flexGrow = this.#open ? 0 : 1;
		this.#summary.flexShrink = this.#open ? 0 : 1;
		this.#summary.content = styled(this.#open ? [span("▾ " + count + " ", "dim")] : [
			span("▸ ", "dim"),
			this.#failed ? span("✗ ", "red") : this.#pending ? span("⚙ ", "yellow") : span("✓ ", "green"),
			span(count + " tool calls", "text", { bold: true }),
			...(this.#failed ? [span(" · " + this.#failed + " failed", "red")] : []),
			...(this.#pending ? [span(" · " + this.#pending + " running", "yellow")] : []),
		]);
	}
}
