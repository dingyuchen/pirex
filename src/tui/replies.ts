// A child's result in the parent's transcript, collapsed to one row like a tool call: `▸ ✓ finished · task · 3 lines`.
// Click the row to open or close it. Each reply remembers whether the person opened it, and nothing but the person
// (a click, or reaching one of its attachments) changes that. Only the view folds: the conversation, the model and the
// saved transcript keep the whole delivery.
import { linksIn } from "./links.js";
import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import type { MathCache } from "./latex.js";
import type { MermaidCache } from "./mermaid.js";
import type { Thumbnails } from "../images.js";
import { type MarkdownImage, markdownImageResolver } from "./attachments.js";
import type { parseDelivery } from "./layout.js";
import { type MarkdownImageRef, type RenderedMarkdown, renderMarkdown } from "./markdown.js";
import type { ScrollableTable } from "./tables.js";
import { type ColorName, highlight, isVisible, type Selectable, span, type Span, styled } from "./style.js";

export type Delivery = NonNullable<ReturnType<typeof parseDelivery>>;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The row's status: a mark, a short word and its colour, from the delivery's status line. */
export function replyStatus(status: string): { mark: string; word: string; color: ColorName } {
	if (status === "finished") return { mark: "✓ ", word: "finished", color: "green" };
	if (status.startsWith("worker missing")) return { mark: "✗ ", word: "worker missing", color: "red" };
	const ended = /^ended (\w+)/.exec(status)?.[1];
	if (ended === "cancelled" || ended === "cancelled_before_start")
		return { mark: "✗ ", word: "cancelled", color: "yellow" };
	return { mark: "✗ ", word: ended ?? oneLine(status), color: "red" };
}

/** One child result: a clickable header row, and its body (task, full status, warning, answer, attachments). */
export class ChildReply extends BoxRenderable implements Selectable {
	/** Who sent it, for the status line while it is selected (`c-1 result`). */
	readonly name: string;
	readonly #summary: TextRenderable;
	readonly #body: BoxRenderable;
	readonly #label: readonly Span[];
	readonly #media: BoxRenderable[] = [];
	readonly items: RenderedMarkdown["items"] = [];
	readonly tables: ScrollableTable[] = [];
	readonly images: MarkdownImage[] = [];
	readonly #math: MathCache | undefined;
	readonly #mathRefs: RenderedMarkdown["math"] = [];
	readonly #mermaid: MermaidCache | undefined;
	readonly #mermaidRefs: RenderedMarkdown["mermaid"] = [];
	readonly #imageRefs: MarkdownImageRef[] = [];
	readonly #cwd: string | undefined;
	readonly #thumbnails: Thumbnails | undefined;
	readonly #openLink: ((href: string) => void) | undefined;
	readonly #onChange: (() => void) | undefined;
	#choice: boolean | undefined;
	#selected = false;

	constructor(
		ctx: RenderContext,
		from: string,
		delivery: Delivery | undefined,
		text: string,
		width = 80,
		onChange?: () => void,
		options?: {
			readonly cwd?: string;
			readonly math?: MathCache;
			readonly mermaid?: MermaidCache;
			readonly thumbnails?: Thumbnails;
			readonly openLink?: (href: string) => void;
		},
	) {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.name = `${from} result`;
		this.#math = options?.math;
		this.#mermaid = options?.mermaid;
		this.#cwd = options?.cwd;
		this.#thumbnails = options?.thumbnails;
		this.#openLink = options?.openLink;
		this.#onChange = onChange;
		this.#summary = new TextRenderable(ctx, {
			height: 1,
			wrapMode: "none",
			flexShrink: 0,
			onMouseDown: () => this.expand(!this.expanded),
		});
		this.#body = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, paddingLeft: 2 });
		this.add(this.#summary);
		this.add(this.#body);
		const bodyWidth = Math.max(1, width - 2);
		if (delivery) {
			const status = replyStatus(delivery.status);
			const lines = delivery.answer.trim() ? delivery.answer.trim().split("\n").length : 0;
			this.#label = [
				span(status.mark, status.color),
				span(status.word, status.color, { bold: true }),
				span(` · ${delivery.summary}`, "text"),
				...(delivery.warning ? [span(" · ⚠", "yellow")] : []),
				span(lines ? ` · ${lines} line${lines === 1 ? "" : "s"}` : " · no final message", "dim"),
			];
			this.#text([span(`task: ${delivery.summary}`, "dim")]);
			if (oneLine(delivery.status) !== status.word) this.#text([span(delivery.status, status.color)]);
			if (delivery.warning) this.#text([span(delivery.warning, "yellow")]);
			if (delivery.answer) this.#markdown(delivery.answer, bodyWidth);
			else this.#text([span("(no final message)", "faint")]);
		} else {
			// A delivery Pirex cannot read (an older format): its first line as the label, all of it in the body.
			const rendered = text ? this.#markdown(text, bodyWidth) : undefined;
			const first = oneLine((rendered?.plainText ?? "").trimStart().split("\n")[0] ?? "");
			this.#label = [
				span("● ", "green"),
				span("report", "green", { bold: true }),
				span(first ? ` · ${first}` : "", "text"),
			];
		}
		this.#draw(false);
	}

	#text(spans: readonly Span[], marginTop = 0): void {
		const line = new TextRenderable(this.ctx, {
			content: styled(spans),
			wrapMode: "word",
			flexShrink: 0,
			...(marginTop ? { marginTop } : {}),
		});
		this.#body.add(line);
		this.items.push(...linksIn(line, spans));
	}

	#markdown(source: string, bodyWidth: number): RenderedMarkdown {
		const resolveImage = this.#cwd && this.#thumbnails ? markdownImageResolver(this.#cwd, this.#thumbnails) : undefined;
		const rendered = renderMarkdown(this.ctx, source, {
			width: bodyWidth,
			...(this.#math ? { math: this.#math } : {}),
			...(this.#mermaid ? { mermaid: this.#mermaid } : {}),
			...(resolveImage ? { resolveImage } : {}),
			...(this.#openLink ? { openLink: this.#openLink } : {}),
			...(this.#onChange ? { onChange: this.#onChange } : {}),
		});
		this.#body.add(rendered.root);
		this.tables.push(...rendered.tables);
		this.#mathRefs.push(...rendered.math);
		this.#mermaidRefs.push(...rendered.mermaid);
		this.#imageRefs.push(...rendered.images);
		for (const img of rendered.images) this.images.push(img.view);
		this.items.push(...rendered.items);
		return rendered;
	}

	refit(width: number): void {
		const bodyWidth = Math.max(1, width - 2);
		for (const table of this.tables) table.refit(bodyWidth);
		for (const { view, indent } of this.#mathRefs) view.refit(Math.max(1, bodyWidth - indent));
		for (const { view, indent } of this.#mermaidRefs) view.refit(Math.max(1, bodyWidth - indent));
		for (const img of this.#imageRefs) img.view.refit(Math.max(1, bodyWidth - img.indent));
	}

	get expanded(): boolean {
		return this.#body.visible;
	}

	canSelect(): boolean {
		return isVisible(this);
	}

	/** What the person chose: true opened, false closed, undefined untouched (collapsed by default). */
	get opened(): boolean | undefined {
		return this.#choice;
	}

	/** Open or close the reply, as the person's choice. */
	expand(value: boolean): void {
		const changed = this.#body.visible !== value;
		this.#choice = value;
		this.#draw(value);
		if (changed) this.#onChange?.();
	}

	/** Open a closed reply or close an open one, as the person's choice (z or Space while selected). */
	toggle(): void {
		this.expand(!this.expanded);
	}

	/** Highlight the row while Alt-n/p has it selected. */
	setSelected(value: boolean): void {
		this.#selected = value;
		this.#draw(this.expanded);
	}

	/** An attachment the child sent back (indented by its view): hidden with the body, counted on the row. */
	addMedia(view: BoxRenderable): void {
		this.#media.push(view);
		this.add(view);
		this.#draw(this.expanded);
	}

	#draw(open: boolean): void {
		this.#body.visible = open;
		for (const view of this.#media) view.visible = open;
		const row = [
			span(open ? "▾ " : "▸ ", "dim"),
			...this.#label,
			...(this.#media.length ? [span(` · ▣ ${this.#media.length}`, "cyan")] : []),
		];
		this.#summary.content = this.#selected ? highlight(row) : styled(row);
	}
}
