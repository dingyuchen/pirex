/**
 * The transcript as message groups with edge bars: your groups on the right (magenta `▕` bar on the right edge),
 * everyone else on the left (coloured `▏` bar on the left edge), system lines full width.
 */
import { linksIn, TranscriptLink } from "./links.js";
import {
	BoxRenderable,
	type BorderCharacters,
	type OptimizedBuffer,
	TextAttributes,
	type RenderContext,
	type Renderable,
	type ScrollBoxRenderable,
	TextBufferRenderable,
	TextRenderable,
} from "@opentui/core";
import stringWidth from "string-width";
import type { Attachment, TranscriptEntry } from "../domain.js";
import type { MathCache } from "./latex.js";
import type { MermaidCache } from "./mermaid.js";
import type { Thumbnails } from "../images.js";
import { type MarkdownImageRef, type RenderedMarkdown, renderMarkdown } from "./markdown.js";
import { ScrollableTable } from "./tables.js";
import { WorkGroup } from "./work.js";
import { ToolGroup, ToolCall } from "./tools.js";
import { MarkdownImage, markdownImageResolver, TranscriptAttachment } from "./attachments.js";
import { ChildReply } from "./replies.js";
import {
	agentLabel,
	attachmentKey,
	clock,
	foldedByDefault,
	gutter,
	originOf,
	parseDelivery,
	speakerOf,
} from "./layout.js";
import { handoffSummary } from "../handoff.js";
import { messageBody } from "../messages.js";
import { COLORS, highlight, isVisible, type Selectable, span, type Span, styled } from "./style.js";

type Color = keyof typeof COLORS;

export type { Selectable };
type Item = Selectable | TranscriptLink;

const bar = (glyph: string): BorderCharacters => ({
	topLeft: glyph,
	topRight: glyph,
	bottomLeft: glyph,
	bottomRight: glyph,
	horizontal: glyph,
	vertical: glyph,
	topT: glyph,
	bottomT: glyph,
	leftT: glyph,
	rightT: glyph,
	cross: glyph,
});
const LEFT_BAR = bar("▏");
const RIGHT_BAR = bar("▕");

const maxOutputLines = 12;
const maxOutputLength = 400;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** One run of consecutive entries from the same speaker: a bar box with a header line. */
export class MessageGroup extends BoxRenderable {
	readonly rightAligned: boolean;
	readonly #selection: () => Item | undefined;
	readonly key: string;
	readonly #ctx: RenderContext;

	constructor(
		ctx: RenderContext,
		selection: () => Item | undefined,
		opts: { key: string; right: boolean; color: Color; header: readonly Span[]; gutter: number; first: boolean },
	) {
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			border: [opts.right ? "right" : "left"],
			customBorderChars: opts.right ? RIGHT_BAR : LEFT_BAR,
			borderColor: COLORS[opts.color],
			...(opts.right
				? { paddingRight: 1, marginLeft: opts.gutter, alignItems: "flex-end" as const }
				: { paddingLeft: 1, marginRight: opts.gutter }),
			marginTop: opts.first ? 0 : 1,
		});
		this.#ctx = ctx;
		this.#selection = selection;
		this.rightAligned = opts.right;
		this.key = opts.key;
		this.text(opts.header);
	}

	/** Replace just the border cells intersecting the current selection after layout and scrolling. */
	protected override renderSelf(buffer: OptimizedBuffer): void {
		super.renderSelf(buffer);
		const item = this.#selection();
		if (!item) return;
		const node = item instanceof TranscriptLink ? item.parent : item;
		let group = node.parent;
		while (group && group !== this) group = group.parent;
		if (!group || !item.canSelect()) return;

		const [start, end] = item instanceof TranscriptLink ? item.rows() : [node.y, node.y + node.height];
		const x = this.rightAligned ? this.x + this.width - 1 : this.x;
		const bottom = Math.min(buffer.height, this.y + this.height, end);
		for (let y = Math.max(0, this.y, start); y < bottom; y++) {
			buffer.drawText(this.rightAligned ? "▐" : "▌", x, y, this.borderColor, undefined, TextAttributes.BOLD);
		}
	}

	/** Add word-wrapped text. */
	text(spans: readonly Span[], { fullWidth = false, marginTop = 0 } = {}): TextRenderable {
		const line = new TextRenderable(this.#ctx, {
			content: styled(spans),
			wrapMode: "word",
			flexShrink: 0,
			...(marginTop ? { marginTop } : {}),
			...(fullWidth ? { alignSelf: "stretch", textAlign: "left" } : this.rightAligned ? { textAlign: "right" } : {}),
		});
		this.add(line);
		return line;
	}

	setGutter(n: number): void {
		if (this.rightAligned) this.marginLeft = n;
		else this.marginRight = n;
	}
}

/** A one-line summary that expands, on click, to the full text below it (a provider handoff, exactly as sent). */
export class Disclosure extends BoxRenderable implements Selectable {
	readonly name: string;
	readonly #summary: TextRenderable;
	readonly #details: TextRenderable;
	readonly #label: readonly Span[];
	#selected = false;

	constructor(ctx: RenderContext, label: readonly Span[], text: string, expanded = false, name = "handoff") {
		super(ctx, { flexDirection: "column", flexShrink: 0 });
		this.name = name;
		this.#label = label;
		this.#summary = new TextRenderable(ctx, {
			wrapMode: "word",
			flexShrink: 0,
			onMouseDown: () => this.expand(!this.expanded),
		});
		this.#details = new TextRenderable(ctx, {
			content: styled([span(text, "faint")]),
			wrapMode: "word",
			flexShrink: 0,
			paddingLeft: 2,
			visible: expanded,
		});
		this.add(this.#summary);
		this.add(this.#details);
		this.#draw();
	}

	get expanded(): boolean {
		return this.#details.visible;
	}

	canSelect(): boolean {
		return isVisible(this);
	}

	expand(value: boolean): void {
		this.#details.visible = value;
		this.#draw();
	}

	toggle(): void {
		this.expand(!this.expanded);
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#draw();
	}

	#draw(): void {
		const row = [span(this.expanded ? "▾ " : "▸ ", "dim"), ...this.#label];
		this.#summary.content = this.#selected ? highlight(row) : styled(row);
	}
}

export type TranscriptOptions = {
	agent: string;
	child: boolean;
	width: number;
	cwd: string;
	thumbnails: Thumbnails;
	math?: MathCache;
	mermaid?: MermaidCache;
	attach: (attachment: Attachment) => void;
	openLink?: (href: string) => void;
	onSelectionChange?: () => void;
};

/** Owns the log's groups, the current group, attachment numbers, the views and which group holds each tool. */
export class TranscriptView {
	readonly views: TranscriptAttachment[] = [];
	readonly handoffs: Disclosure[] = [];
	/** Child results, in order; each collapsed until the person opens it. */
	readonly replies: ChildReply[] = [];
	/** Alt-n/p walk these items in transcript order, including links within each block. */
	readonly items: Item[] = [];
	readonly numbers = new Map<string, number>();
	readonly #ctx: RenderContext;
	readonly #log: ScrollBoxRenderable;
	readonly #opts: TranscriptOptions;
	readonly #groups: MessageGroup[] = [];
	readonly #singleLines = new Map<TextRenderable, number>();
	readonly #tools: ToolGroup[] = [];
	readonly #tables: ScrollableTable[] = [];
	readonly #math = new Set<RenderedMarkdown["math"][number]>();
	readonly #mermaid = new Set<RenderedMarkdown["mermaid"][number]>();
	readonly #images: MarkdownImageRef[] = [];
	#batch: ToolGroup | undefined;
	// Only infer progress from later tools when the message has no recognized phase.
	readonly #pendingMessages: { nodes: Renderable[]; items: Item[]; text: string; index: number }[] = [];
	#divider: TextRenderable | undefined;
	readonly #workGroups: WorkGroup[] = [];
	#active: WorkGroup | undefined;
	#workMode: "collapse" | "expand" | "auto" = "auto";
	readonly #running = new Map<string, { call: ToolCall; work: WorkGroup }>();
	readonly #output = new Map<string, { shown: number; partial: string }>();
	#toolMode: "collapse" | "list" | "expand" = "collapse";
	#current: MessageGroup | undefined;
	#width: number;
	#selected: Item | undefined;
	#empty = true;

	constructor(ctx: RenderContext, log: ScrollBoxRenderable, opts: TranscriptOptions) {
		this.#ctx = ctx;
		this.#log = log;
		this.#opts = opts;
		this.#width = opts.width;
	}

	/** Replace all per-entry state while keeping the pane's display preferences. */
	clear(): TranscriptView {
		for (const child of this.#log.content.getChildren()) child.destroyRecursively();
		const next = new TranscriptView(this.#ctx, this.#log, { ...this.#opts, width: this.#width });
		next.#workMode = this.#workMode;
		next.#toolMode = this.#toolMode;
		return next;
	}

	get #inner(): number {
		return Math.max(1, this.#width - gutter(this.#width) - 2);
	}

	#widthFor(container: Renderable | null | undefined): number {
		return container instanceof ToolCall ? Math.max(1, this.#inner - container.ancestorIndent) : this.#inner;
	}

	#add(renderable: Renderable): void {
		this.#log.content.add(renderable);
		this.#empty = false;
	}

	#group(key: string, right: boolean, color: Color, header: readonly Span[]): MessageGroup {
		if (this.#current?.key === key) return this.#current;
		this.#endWork();
		const group = new MessageGroup(this.#ctx, () => this.#selected, {
			key,
			right,
			color,
			header,
			gutter: gutter(this.#width),
			first: this.#empty,
		});
		this.#add(group);
		this.#groups.push(group);
		this.#current = group;
		return group;
	}

	#agentGroup(at: string, agent = this.#opts.agent): MessageGroup {
		const label = agentLabel(agent);
		return this.#group("agent:" + agent, false, "cyan", [
			span(label, "cyan", { bold: true }),
			span(` ${clock(at)}`, "dim"),
		]);
	}

	#endWork(): void {
		this.#active?.setLive(false);
		this.#active = undefined;
		this.#batch = undefined;
		this.#divider = undefined;
		this.#pendingMessages.length = 0;
	}

	#work(group: MessageGroup): WorkGroup {
		if (this.#active) {
			this.#active.setLive(true);
			return this.#active;
		}
		const work = new WorkGroup(this.#ctx, this.#inner, this.#workMode === "expand", () => this.#reconcileSelection());
		group.add(work);
		this.#workGroups.push(work);
		this.items.push(work);
		this.#active = work;
		return work;
	}

	#markdown(group: MessageGroup, text: string, inlineImages = false): { nodes: Renderable[]; items: Item[] } {
		const rendered = renderMarkdown(this.#ctx, text, {
			width: this.#inner,
			...(this.#opts.math ? { math: this.#opts.math } : {}),
			...(this.#opts.mermaid ? { mermaid: this.#opts.mermaid } : {}),
			...(inlineImages ? { resolveImage: markdownImageResolver(this.#opts.cwd, this.#opts.thumbnails) } : {}),
			...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
			onChange: () => this.#reconcileSelection(),
		});
		group.add(rendered.root);
		this.#tables.push(...rendered.tables);
		this.#images.push(...rendered.images);
		for (const ref of rendered.math) {
			this.#math.add(ref);
			ref.view.once("destroyed", () => this.#math.delete(ref));
		}
		for (const ref of rendered.mermaid) {
			this.#mermaid.add(ref);
			ref.view.once("destroyed", () => this.#mermaid.delete(ref));
		}
		this.items.push(...rendered.items);
		return { nodes: [rendered.root], items: rendered.items };
	}

	#message(group: MessageGroup, entry: TranscriptEntry, text: string): void {
		if (entry.questions?.length) {
			this.#endWork();
			this.#markdown(group, text || entry.questions.map(q => q.title).join("\n"), true);
		} else if (entry.phase === "commentary") {
			this.items.push(...this.#work(group).update(text));
		} else {
			if (this.#active) {
				this.#active.setLive(false);
				this.#divider ??= group.text([span("────────────", "faint")]);
			}
			const { nodes, items } = this.#markdown(group, text, true);
			if (entry.phase === "final_answer") this.#endWork();
			else
				this.#pendingMessages.push({
					nodes,
					items,
					text,
					index: this.#active?.body.getChildrenCount() ?? 0,
				});
		}
	}

	/** A later tool confirms that the provisional answer was progress. Preserve its original log position. */
	#inferUpdates(work: WorkGroup): void {
		this.#divider?.destroy();
		this.#divider = undefined;
		let inserted = 0;
		let removedSelected = false;
		for (const { nodes, items, text, index } of this.#pendingMessages) {
			for (const item of items) {
				if (this.#selected === item) removedSelected = true;
				if (item instanceof ScrollableTable) {
					const idx = this.#tables.indexOf(item);
					if (idx >= 0) this.#tables.splice(idx, 1);
				}
				if (item instanceof MarkdownImage) {
					const idx = this.#images.findIndex(ref => ref.view === item);
					if (idx >= 0) this.#images.splice(idx, 1);
				}
				const itemIdx = this.items.indexOf(item);
				if (itemIdx >= 0) this.items.splice(itemIdx, 1);
			}
			for (const node of nodes) node.destroyRecursively();
			const position = index + inserted++;
			const promoted = work.update(text, position);
			if (promoted.length) {
				// Explicit commentary may already follow this inferred update inside the work body.
				const later = new Set(work.body.getChildren().slice(position + 1));
				const before = this.items.findIndex(item => {
					for (
						let cur: Renderable | null = item instanceof TranscriptLink ? item.parent : item;
						cur;
						cur = cur.parent
					) {
						if (later.has(cur)) return true;
					}
					return false;
				});
				this.items.splice(before < 0 ? this.items.length : before, 0, ...promoted);
			}
		}
		this.#pendingMessages.length = 0;
		if (removedSelected) {
			this.#selected = undefined;
			this.select(work.canSelect() ? work : undefined);
			this.#opts.onSelectionChange?.();
		}
	}

	#finish(id: string, ok: boolean, detail: string): ToolCall | undefined {
		const running = this.#running.get(id);
		if (!running) return;
		this.#running.delete(id);
		running.call.finish(ok, detail);
		running.work.finish(running.call.name, ok);
		return running.call;
	}

	/** Show one transcript entry: its text in the right group, then its attachments. */
	entry(entry: TranscriptEntry): void {
		if (entry.kind === "busy" || entry.kind === "idle") {
			this.#endWork();
			this.#current = undefined;
		}
		if (entry.kind === "idle") {
			for (const id of this.#running.keys()) this.#finish(id, false, "No result before the turn ended");
			this.#output.clear();
		}
		const speaker = speakerOf(entry, { child: this.#opts.child });
		if (speaker === "hidden") return;
		const text = entry.text ?? "";
		if (speaker === "system") {
			if (entry.kind === "handoff") this.handoff([span("⇄ ", "blue"), span(handoffSummary(entry), "dim")], text);
			else if (entry.kind === "notice")
				this.system([span(`! ${text}`, entry.level === "error" ? "red" : entry.level === "warn" ? "yellow" : "dim")]);
			else if (entry.kind === "idle")
				this.system([span(`✗ work ${entry.status ?? "failed"}${text ? `: ${clip(text, 300)}` : ""}`, "red")]);
			else if (text) this.system([span(text, "dim")]);
			return;
		}
		if (entry.kind === "media" && entry.id) {
			const call = this.#running.get(entry.id)?.call;
			if (call) {
				for (const attachment of entry.attachments ?? []) this.#attachment(call, attachment, entry, 2);
				return;
			}
		}
		if (entry.kind === "tool-done" && entry.id) {
			if (this.#output.get(entry.id)?.partial) this.toolChunk(entry.id, "\n");
			this.#output.delete(entry.id);
			const call = this.#finish(entry.id, entry.ok !== false, clip(text, 300));
			if (call) {
				for (const attachment of entry.attachments ?? []) this.#attachment(call, attachment, entry, 2);
				return;
			}
		}
		if (entry.kind !== "tool") this.#batch = undefined;
		const time = clock(entry.at);
		let group: MessageGroup;
		let indent = 0;
		switch (speaker) {
			case "you": {
				const steer = entry.kind === "steer";
				group = this.#group("you", true, "magenta", [
					span(`${time} `, "dim"),
					span("you", "magenta", { bold: true }),
					...(steer ? [span(" · steer", "yellow")] : []),
				]);
				if (text) {
					const line = group.text([span(text)], { fullWidth: true });
					if (!text.includes("\n")) {
						const cells = stringWidth(text);
						this.#singleLines.set(line, cells);
						line.textAlign = cells <= this.#inner ? "right" : "left";
					}
				}
				break;
			}
			case "parent":
				group = this.#group("parent", false, "blue", [span("parent", "blue", { bold: true }), span(` ${time}`, "dim")]);
				if (text) this.#markdown(group, text);
				break;
			case "pirex":
				group = this.#group("pirex", false, "blue", [span("pirex", "blue", { bold: true }), span(` ${time}`, "dim")]);
				if (text) this.#markdown(group, text);
				break;
			case "peer": {
				// A message or reply from another agent of the run, under its sender: the parent, or a child.
				const from = entry.from ?? "agent";
				const color = from === "parent" ? "blue" : "green";
				group = this.#group(`peer:${from}:${entry.name}`, false, color, [
					span(from, color, { bold: true }),
					span(entry.agent ? ` ${agentLabel(entry.agent)}` : "", color),
					span(` · ${entry.name === "reply" ? "reply" : "message"} · ${time}`, "dim"),
				]);
				const body = messageBody(text);
				if (body) this.#markdown(group, body);
				break;
			}
			case "child": {
				const parsed = parseDelivery(entry.text ?? "");
				const from = entry.from ?? parsed?.childId ?? "child";
				const agent = entry.agent ?? parsed?.agent ?? "";
				group = this.#group(`child:${from}`, false, "green", [
					span(from, "green", { bold: true }),
					span(agent ? ` ${agent}` : "", "green"),
					span(` · ${time}`, "dim"),
				]);
				// Collapsed to one row; the person's open/closed choice stays with the reply.
				const reply = new ChildReply(this.#ctx, from, parsed, text, this.#inner, () => this.#reconcileSelection(), {
					cwd: this.#opts.cwd,
					...(this.#opts.math ? { math: this.#opts.math } : {}),
					...(this.#opts.mermaid ? { mermaid: this.#opts.mermaid } : {}),
					thumbnails: this.#opts.thumbnails,
					...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
				});
				group.add(reply);
				this.replies.push(reply);
				this.items.push(reply);
				this.items.push(...reply.items);
				for (const attachment of entry.attachments ?? []) this.#attachment(reply, attachment, entry, 2);
				return;
			}
			default: {
				group = this.#agentGroup(entry.at, entry.agent);
				switch (entry.kind) {
					case "message":
						if (text || entry.questions?.length) this.#message(group, entry, text);
						break;
					case "reasoning":
						this.#work(group).thought(text);
						break;
					case "tool": {
						const work = this.#work(group);
						this.#inferUpdates(work);
						work.start(this.#toolMode !== "collapse" && this.#workMode === "auto");
						if (!this.#batch) {
							this.#batch = new ToolGroup(this.#ctx, this.#toolMode !== "collapse", () => this.#reconcileSelection());
							this.#tools.push(this.#batch);
							work.body.add(this.#batch);
							this.items.push(this.#batch);
						}
						const call = this.#batch.start(entry.name ?? "tool", clip(text, 400), this.#toolMode === "expand");
						this.items.push(call);
						if (entry.id) this.#running.set(entry.id, { call, work });
						break;
					}
					case "tool-done":
						this.#endWork();
						// A result can be the first entry after a restart.
						group.text([
							span(entry.ok === false ? "✗ " : "✓ ", entry.ok === false ? "red" : "green"),
							span(clip(text, 300), "dim"),
						]);
						break;
					case "media":
						this.#endWork();
						if (text) this.#markdown(group, text);
						if (entry.id !== undefined) indent = 2;
						break;
					default:
						if (text) group.text([span(text)]);
				}
			}
		}
		for (const attachment of entry.attachments ?? []) this.#attachment(group, attachment, entry, indent);
	}

	#attachment(
		group: MessageGroup | ToolCall | ChildReply,
		attachment: Attachment,
		entry: TranscriptEntry,
		indent: number,
	): void {
		const key = attachmentKey(attachment);
		let number = this.numbers.get(key);
		if (number === undefined) {
			number = this.numbers.size + 1;
			this.numbers.set(key, number);
		}
		const view = new TranscriptAttachment(this.#ctx, {
			attachment,
			number,
			origin: originOf(attachment, entry),
			right: group instanceof MessageGroup && group.rightAligned,
			indent,
			folded: foldedByDefault(entry),
			inline: entry.kind === "media" && entry.id === undefined && (entry.display === true || !!entry.text),
			width: this.#widthFor(group),
			thumbnails: this.#opts.thumbnails,
			attach: () => this.#opts.attach(attachment),
			...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
		});
		if (group instanceof ToolCall || group instanceof ChildReply) group.addMedia(view);
		else group.add(view);
		this.views.push(view);
		if (group instanceof ToolCall) {
			const after = this.items.indexOf(group);
			if (after >= 0) {
				let insert = after + 1;
				while (insert < this.items.length && this.items[insert]!.parent === group) insert++;
				this.items.splice(insert, 0, view);
			} else {
				this.items.push(view);
			}
		} else {
			this.items.push(view);
		}
	}

	setAgent(agent: string): void {
		this.#opts.agent = agent;
	}

	/** A full-width line with no bar; it ends the current group. */
	system(spans: readonly Span[]): void {
		this.#endWork();
		const line = new TextRenderable(this.#ctx, { content: styled(spans), wrapMode: "word", flexShrink: 0 });
		this.#add(line);
		this.items.push(...linksIn(line, spans));
		this.#current = undefined;
	}

	/** A collapsed handoff line (full width) that expands to its text. */
	handoff(label: readonly Span[], text: string, expanded = false): Disclosure {
		this.#endWork();
		const line = new Disclosure(this.#ctx, label, text, expanded);
		this.#add(line);
		this.#current = undefined;
		this.handoffs.push(line);
		this.items.push(line);
		return line;
	}

	/** An approval question, in the agent's group. */
	approval(spans: readonly Span[]): void {
		this.#endWork();
		const line = this.#agentGroup(new Date().toISOString()).text(spans);
		this.items.push(...linksIn(line, spans));
	}

	/** Join chunks per call. Stop processing output after the first omitted line. */
	toolChunk(id: string, text: string): void {
		const stream = this.#output.get(id) ?? { shown: 0, partial: "" };
		if (stream.shown > maxOutputLines) return;
		this.#output.set(id, stream);
		// Only split enough to detect overflow, including the trailing partial line.
		const lines = (stream.partial + text).split("\n", maxOutputLines - stream.shown + 2);
		// Keep one extra character so clip can distinguish an exact fit from a truncated line.
		stream.partial = lines.pop()!.slice(0, maxOutputLength + 1);
		for (const line of lines) {
			if (stream.shown++ === maxOutputLines) {
				this.toolOutput(id, "…");
				stream.partial = "";
				break;
			}
			this.toolOutput(id, clip(line, maxOutputLength));
		}
	}

	/** One line of a tool's live output (already clipped and counted), in the group holding the tool's line. */
	toolOutput(id: string, line: string): void {
		const call = this.#running.get(id)?.call;
		if (call) call.output(line);
		else this.#agentGroup(new Date().toISOString()).text([span(`│ ${line}`, "faint")]);
	}

	tools(mode: "collapse" | "list" | "expand" = this.#toolMode === "expand" ? "collapse" : "expand"): void {
		this.#toolMode = mode;
		if (mode !== "collapse") {
			for (const work of this.#workGroups) if (work.hasTools) work.expand(true);
		}
		for (const group of this.#tools) group.expandAll(mode);
	}

	work(mode: "collapse" | "expand" | "auto"): void {
		this.#workMode = mode;
		for (const work of this.#workGroups) work.expand(mode === "expand", false);
	}

	/** Anchor a gutter drag to the adjacent text, keeping the pointer outside the text until
	 * it crosses a character. Borders are decorations and never enter the copied string. */
	startSelection(x: number, y: number): void {
		const group = this.#groups.findLast(g => y >= g.y && y < g.y + g.height);
		if (!group) return;
		let nearest: TextBufferRenderable | undefined;
		let distance = Infinity;
		function visit(parent: Renderable): void {
			for (const child of parent.getChildren()) {
				if (!child.visible || y < child.y || y >= child.y + child.height) continue;
				if (child instanceof TextBufferRenderable) {
					if (!child.selectable) continue;
					const gap = Math.max(child.x - x, x - (child.x + child.width - 1));
					if (gap < distance) {
						distance = gap;
						nearest = child;
					}
				} else if (child.getChildrenCount()) visit(child);
			}
		}
		visit(group);
		if (nearest && distance > 0) this.#ctx.startSelection(nearest, x, y);
	}

	/** Apply a new transcript inner width: gutters on every group, pictures and tables refit. */
	relayout(width: number): void {
		this.#width = width;
		const g = gutter(width);
		for (const group of this.#groups) group.setGutter(g);
		for (const [line, cells] of this.#singleLines) line.textAlign = cells <= this.#inner ? "right" : "left";
		for (const work of this.#workGroups) work.refit(this.#inner);
		for (const table of this.#tables) table.refit(this.#inner);
		for (const img of this.#images) img.view.refit(Math.max(1, this.#inner - img.indent));
		for (const { view, indent } of this.#math) view.refit(Math.max(1, this.#inner - indent));
		for (const { view, indent } of this.#mermaid) view.refit(Math.max(1, this.#inner - indent));
		for (const reply of this.replies) reply.refit(this.#inner);
		for (const view of this.views) view.refit(this.#widthFor(view.parent));
	}

	/** Show a view hidden in a closed tool list or child reply (the person went to it). */
	#reveal(view: TranscriptAttachment): void {
		for (let node = view.parent; node; node = node.parent) {
			if (node instanceof WorkGroup) node.expand(true);
		}
		if (view.parent instanceof ToolCall) view.parent.revealMedia();
		if (view.parent instanceof ChildReply && !view.parent.expanded) view.parent.expand(true);
	}

	/** Fold or expand attachment number n (undefined: all, including inline Markdown previews). False when no view has that number. */
	fold(n: number | undefined, folded: boolean): boolean {
		let found = false;
		for (const view of this.views) {
			if (n !== undefined && view.number !== n) continue;
			if (!folded) this.#reveal(view);
			view.setFolded(folded);
			found = true;
		}
		if (n === undefined) {
			for (const img of this.#images) {
				img.view.setFolded(folded);
				found = true;
			}
			for (const reply of this.replies) {
				for (const image of reply.images) {
					image.setFolded(folded);
					found = true;
				}
			}
		}
		return found;
	}

	/** The currently selected item, if any. */
	get selected(): Item | undefined {
		return this.#selected;
	}

	/** Whether at least one transcript item is currently visible and selectable. */
	get hasSelectable(): boolean {
		return this.items.some(item => item.canSelect());
	}

	/** If the selected item just became hidden, move selection to its nearest visible container (or clear it). */
	#reconcileSelection(): void {
		for (const view of this.views) if (view.parent instanceof ToolCall) view.refit(this.#widthFor(view.parent));
		if (!this.#selected) return;
		if (!this.#selected.canSelect()) {
			let fallback: Item | undefined;
			for (let node = this.#selected.parent; node; node = node.parent) {
				const item = this.items.find(candidate => candidate === node);
				if (item?.canSelect()) {
					fallback = item;
					break;
				}
			}
			this.select(fallback);
		}
		this.#opts.onSelectionChange?.();
	}

	/**
	 * The item one step from `from` (+1 down, -1 up); from the composer (undefined), +1 starts at the first item and -1
	 * at the last. Stays on `from` at either end. Hidden items (inside a closed group, call or child result) are skipped.
	 */
	step(from: Item | undefined, direction: 1 | -1): Item | undefined {
		let i = from ? this.items.indexOf(from) : direction > 0 ? -1 : this.items.length;
		for (i += direction; i >= 0 && i < this.items.length; i += direction) {
			const item = this.items[i]!;
			if (item.canSelect()) return item;
		}
		return from?.canSelect() ? from : undefined;
	}

	/** Highlight `item` (undefined clears) and scroll it into view; a picture hidden in a closed list or reply shows. */
	select(item: Item | undefined): void {
		this.#selected?.setSelected(false);
		this.#selected = item;
		if (!item) return;
		if (item instanceof TranscriptLink) {
			item.setSelected(true);
			this.#log.afterLayout(() => {
				if (this.#selected === item) item.reveal(this.#log);
			});
			return;
		}
		const target = item.scrollTarget ?? item;
		if (item instanceof TranscriptAttachment) this.#reveal(item);
		item.setSelected(true);
		this.#log.scrollChildIntoView(target);
	}
}
