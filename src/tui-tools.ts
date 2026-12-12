import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import { span, styled, type Span } from "./tui-style.js";

/** One compact status row. Streaming output and the result stay attached to their original call. */
export class ToolCall extends BoxRenderable {
	#summary: TextRenderable;
	#details: BoxRenderable;
	#name: string;
	#status: Span = span("⚙ ", "yellow");

	constructor(ctx: RenderContext, name: string, detail: string, expanded: boolean) {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.#name = name;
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
	}

	expand(value: boolean): void {
		this.#details.visible = value;
		this.#summary.content = styled([
			span(value ? "▾ " : "▸ ", "dim"), this.#status, span(this.#name, "text", { bold: true }),
		]);
	}
}
