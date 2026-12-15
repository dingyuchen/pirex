/** Transcript grouping, stream reduction, selection and the JSX views of the retained entries. */
import { TranscriptLink } from "./links.js";
import {
	type BorderCharacters,
	type BoxRenderable,
	type OptimizedBuffer,
	type RenderContext,
	type Renderable,
	type ScrollBoxRenderable,
	TextAttributes,
	TextBufferRenderable,
} from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { type Accessor, createSignal, For, Show } from "solid-js";
import stringWidth from "string-width";
import type { Attachment, TranscriptEntry } from "../domain.js";
import type { MathCache } from "./latex.js";
import type { MermaidCache } from "./mermaid.js";
import type { Thumbnails } from "../images.js";
import { MarkdownEntry, type TextEntry, TranscriptMarkdown, TranscriptText, WorkGroup, WorkGroupRows } from "./work.js";
import { DisclosureState, type MediaEntry, ToolGroup, type ToolCall, TranscriptMedia } from "./tools.js";
import { markdownImageResolver, type TranscriptAttachmentView } from "./attachments.js";
import { ChildReply, ChildReplyRows } from "./replies.js";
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
import { COLORS, type ColorName, type Selectable, type Span } from "./style.js";
import { Spans } from "./rich-text.js";

export type { Selectable };
type Item = Selectable | TranscriptLink;

const itemNode = (item: Item) => (item instanceof TranscriptLink ? item.parent : item.node);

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

type GroupRow = TextEntry | MarkdownEntry | WorkGroup | ChildReply | MediaEntry;
type TranscriptRow = MessageGroup | TextEntry | Disclosure;
type TextContent = (() => JSX.Element) | readonly Span[];

function textEntry(content: TextContent, options: Pick<TextEntry, "fullWidth" | "cells" | "linked"> = {}): TextEntry {
	return typeof content === "function"
		? { kind: "text", render: content, ...options }
		: { kind: "text", spans: content, ...options };
}

export class MessageGroup {
	node!: BoxRenderable;
	readonly #rows = createSignal<readonly GroupRow[]>([]);
	constructor(
		readonly key: string,
		readonly rightAligned: boolean,
		readonly color: ColorName,
		readonly header: () => JSX.Element,
		readonly first: boolean,
	) {}

	get rows() {
		return this.#rows[0]();
	}

	add(row: GroupRow): void {
		this.#rows[1](rows => [...rows, row]);
	}

	remove(row: GroupRow): void {
		this.#rows[1](rows => rows.filter(candidate => candidate !== row));
	}

	text(content: TextContent, options: Pick<TextEntry, "fullWidth" | "cells" | "linked"> = {}): TextEntry {
		const line = textEntry(content, options);
		this.add(line);
		return line;
	}
}

/** Paint only the selected rows of the edge, using their final positions after layout and scroll. */
function paintSelection(buffer: OptimizedBuffer, group: MessageGroup, item: Item | undefined): void {
	if (!item?.canSelect()) return;
	const node = itemNode(item);
	let ancestor = node.parent;
	while (ancestor && ancestor !== group.node) ancestor = ancestor.parent;
	if (!ancestor) return;

	const [start, end] = item instanceof TranscriptLink ? item.rows() : [node.y, node.y + node.height];
	const { x, y, width, height, borderColor } = group.node;
	const edge = group.rightAligned ? x + width - 1 : x;
	const bottom = Math.min(buffer.height, y + height, end);
	for (let row = Math.max(0, y, start); row < bottom; row++) {
		buffer.drawText(group.rightAligned ? "▐" : "▌", edge, row, borderColor, undefined, TextAttributes.BOLD);
	}
}

function MessageGroupRows(props: { group: MessageGroup; view: TranscriptView }) {
	const group = props.group;
	const right = group.rightAligned;
	return (
		<box
			ref={node => (group.node = node)}
			flexDirection="column"
			flexShrink={0}
			border={[right ? "right" : "left"]}
			customBorderChars={right ? RIGHT_BAR : LEFT_BAR}
			borderColor={COLORS[group.color]}
			paddingRight={right ? 1 : 0}
			paddingLeft={right ? 0 : 1}
			marginLeft={right ? gutter(props.view.width) : 0}
			marginRight={right ? 0 : gutter(props.view.width)}
			alignItems={right ? "flex-end" : "stretch"}
			marginTop={group.first ? 0 : 1}
			renderAfter={buffer => paintSelection(buffer, group, props.view.selected)}
		>
			<text wrapMode="word" flexShrink={0} textAlign={right ? "right" : "left"}>
				{group.header()}
			</text>
			<For each={group.rows}>
				{row => {
					if (row instanceof WorkGroup) return <WorkGroupRows work={row} width={props.view.innerWidth} />;
					if (row instanceof ChildReply) return <ChildReplyRows reply={row} width={props.view.innerWidth} />;
					if (row instanceof MarkdownEntry) return <TranscriptMarkdown entry={row} width={props.view.innerWidth} />;
					if ("options" in row) return <TranscriptMedia entry={row} width={props.view.innerWidth} />;
					return <TranscriptText entry={row} right={right} width={props.view.innerWidth} />;
				}}
			</For>
		</box>
	);
}

/** A one-line summary that expands to the full text of a provider handoff. */
export class Disclosure extends DisclosureState {
	constructor(
		readonly label: string | readonly Span[],
		readonly text: string,
		expanded = false,
		readonly name = "handoff",
	) {
		super(expanded);
	}
}

function Handoff(props: { disclosure: Disclosure }) {
	const line = props.disclosure;
	const label = line.label;
	return (
		<box ref={node => (line.node = node)} flexDirection="column" flexShrink={0}>
			<text wrapMode="word" flexShrink={0} onMouseDown={() => line.toggle()}>
				<span style={{ fg: line.selected ? COLORS.bg : COLORS.dim, bg: line.selected ? COLORS.blue : undefined }}>
					{line.expanded ? "▾ " : "▸ "}
					{typeof label === "string" ? (
						<>
							<span style={{ fg: line.selected ? undefined : COLORS.blue }}>{"⇄ "}</span>
							{label}
						</>
					) : (
						<Show when={!line.selected} fallback={label.map(part => part.text).join("")}>
							<Spans spans={label} />
						</Show>
					)}
				</span>
			</text>
			<text wrapMode="word" flexShrink={0} paddingLeft={2} visible={line.expanded}>
				<span style={{ fg: COLORS.faint }}>{line.text}</span>
			</text>
		</box>
	);
}

export function Transcript(props: { view: TranscriptView }) {
	return (
		<For each={props.view.rows}>
			{row => {
				if (row instanceof MessageGroup) return <MessageGroupRows group={row} view={props.view} />;
				if (row instanceof Disclosure) return <Handoff disclosure={row} />;
				return <TranscriptText entry={row} />;
			}}
		</For>
	);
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

/** The log's retained entries and interaction state. JSX owns the corresponding renderables. */
export class TranscriptView {
	readonly #media: MediaEntry[] = [];
	readonly handoffs: Disclosure[] = [];
	readonly replies: ChildReply[] = [];
	readonly numbers = new Map<string, number>();
	readonly #ctx: RenderContext;
	readonly #log: ScrollBoxRenderable;
	readonly #opts: TranscriptOptions;
	readonly #rows = createSignal<readonly TranscriptRow[]>([]);
	readonly #tools: ToolGroup[] = [];
	#batch: ToolGroup | undefined;
	// Only infer progress from later tools when the message has no recognized phase.
	readonly #pendingMessages: { row: MarkdownEntry; index: number }[] = [];
	#divider: TextEntry | undefined;
	readonly #workGroups: WorkGroup[] = [];
	#active: WorkGroup | undefined;
	#workMode: "collapse" | "expand" | "auto" = "auto";
	readonly #running = new Map<string, { call: ToolCall; work: WorkGroup }>();
	readonly #output = new Map<string, { shown: number; partial: string }>();
	#toolMode: "collapse" | "list" | "expand" = "collapse";
	#current: MessageGroup | undefined;
	readonly #width;
	#selected: Item | undefined;

	constructor(ctx: RenderContext, log: ScrollBoxRenderable, opts: TranscriptOptions) {
		this.#ctx = ctx;
		this.#log = log;
		this.#opts = opts;
		this.#width = createSignal(opts.width);
	}

	get width() {
		return this.#width[0]();
	}
	get innerWidth() {
		return Math.max(1, this.width - gutter(this.width) - 2);
	}
	get rows() {
		return this.#rows[0]();
	}
	get views(): TranscriptAttachmentView[] {
		return this.#media.flatMap(entry => (entry.view ? [entry.view] : []));
	}

	/** Replace all per-entry state while keeping the pane's display preferences. */
	clear(): TranscriptView {
		this.#rows[1]([]);
		const next = new TranscriptView(this.#ctx, this.#log, { ...this.#opts, width: this.width });
		next.#workMode = this.#workMode;
		next.#toolMode = this.#toolMode;
		return next;
	}

	#add(row: TranscriptRow): void {
		this.#rows[1](rows => [...rows, row]);
	}

	#group(key: string, right: boolean, color: ColorName, header: () => JSX.Element): MessageGroup {
		if (this.#current?.key === key) return this.#current;
		this.#endWork();
		const group = new MessageGroup(key, right, color, header, this.rows.length === 0);
		this.#add(group);
		this.#current = group;
		return group;
	}

	#agentGroup(at: string, agent = this.#opts.agent): MessageGroup {
		const label = agentLabel(agent);
		return this.#group("agent:" + agent, false, "cyan", () => (
			<>
				<span style={{ fg: COLORS.cyan, bold: true }}>{label}</span>
				<span style={{ fg: COLORS.dim }}>{` ${clock(at)}`}</span>
			</>
		));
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
		const work = new WorkGroup(this.#workMode === "expand", () => this.#reconcileSelection());
		group.add(work);
		this.#workGroups.push(work);
		this.#active = work;
		return work;
	}

	#markdown(group: MessageGroup, text: string, inlineImages = false): MarkdownEntry {
		const row = new MarkdownEntry(text, {
			...(this.#opts.math ? { math: this.#opts.math } : {}),
			...(this.#opts.mermaid ? { mermaid: this.#opts.mermaid } : {}),
			...(inlineImages ? { resolveImage: markdownImageResolver(this.#opts.cwd, this.#opts.thumbnails) } : {}),
			...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
			onChange: () => this.#reconcileSelection(),
		});
		group.add(row);
		return row;
	}

	#message(group: MessageGroup, entry: TranscriptEntry, text: string): void {
		if (entry.questions?.length) {
			this.#endWork();
			this.#markdown(group, text || entry.questions.map(q => q.title).join("\n"), true);
		} else if (entry.phase === "commentary") {
			this.#work(group).update(text);
		} else {
			if (this.#active) {
				this.#active.setLive(false);
				this.#divider ??= group.text(() => <span style={{ fg: COLORS.faint }}>────────────</span>);
			}
			const row = this.#markdown(group, text, true);
			if (entry.phase === "final_answer") this.#endWork();
			else this.#pendingMessages.push({ row, index: this.#active?.rows.length ?? 0 });
		}
	}

	/** A later tool confirms that the provisional answer was progress. Preserve its original log position. */
	#inferUpdates(group: MessageGroup, work: WorkGroup): void {
		if (this.#divider) group.remove(this.#divider);
		this.#divider = undefined;
		let removedSelected = false;
		for (const [offset, { row, index }] of this.#pendingMessages.entries()) {
			if (row.rendered?.items.some(item => item === this.#selected)) removedSelected = true;
			group.remove(row);
			work.update(row.text, index + offset);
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
			if (entry.kind === "handoff") this.handoff(handoffSummary(entry), text);
			else if (entry.kind === "notice")
				this.system(() => (
					<span style={{ fg: COLORS[entry.level === "error" ? "red" : entry.level === "warn" ? "yellow" : "dim"] }}>
						{`! ${text}`}
					</span>
				));
			else if (entry.kind === "idle")
				this.system(() => (
					<span style={{ fg: COLORS.red }}>
						{`✗ work ${entry.status ?? "failed"}${text ? `: ${clip(text, 300)}` : ""}`}
					</span>
				));
			else if (text) this.system(() => <span style={{ fg: COLORS.dim }}>{text}</span>);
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
				group = this.#group("you", true, "magenta", () => (
					<>
						<span style={{ fg: COLORS.dim }}>{`${time} `}</span>
						<span style={{ fg: COLORS.magenta, bold: true }}>you</span>
						<Show when={steer}>
							<span style={{ fg: COLORS.yellow }}>{" · steer"}</span>
						</Show>
					</>
				));
				if (text) {
					group.text(() => <span style={{ fg: COLORS.text }}>{text}</span>, {
						fullWidth: true,
						...(text.includes("\n") ? {} : { cells: stringWidth(text) }),
					});
				}
				break;
			}
			case "parent":
			case "pirex":
				group = this.#group(speaker, false, "blue", () => (
					<>
						<span style={{ fg: COLORS.blue, bold: true }}>{speaker}</span>
						<span style={{ fg: COLORS.dim }}>{` ${time}`}</span>
					</>
				));
				if (text) this.#markdown(group, text);
				break;
			case "peer": {
				// A message or reply from another agent of the run, under its sender: the parent, or a child.
				const from = entry.from ?? "agent";
				const color = from === "parent" ? "blue" : "green";
				group = this.#group(`peer:${from}:${entry.name}`, false, color, () => (
					<>
						<span style={{ fg: COLORS[color], bold: true }}>{from}</span>
						<Show when={entry.agent}>
							{(agent: Accessor<string>) => <span style={{ fg: COLORS[color] }}>{` ${agentLabel(agent())}`}</span>}
						</Show>
						<span style={{ fg: COLORS.dim }}>{` · ${entry.name === "reply" ? "reply" : "message"} · ${time}`}</span>
					</>
				));
				const body = messageBody(text);
				if (body) this.#markdown(group, body);
				break;
			}
			case "child": {
				const parsed = parseDelivery(entry.text ?? "");
				const from = entry.from ?? parsed?.childId ?? "child";
				const agent = entry.agent ?? parsed?.agent ?? "";
				group = this.#group(`child:${from}`, false, "green", () => (
					<>
						<span style={{ fg: COLORS.green, bold: true }}>{from}</span>
						<Show when={agent}>
							<span style={{ fg: COLORS.green }}>{` ${agent}`}</span>
						</Show>
						<span style={{ fg: COLORS.dim }}>{` · ${time}`}</span>
					</>
				));
				// Collapsed to one row; the person's open/closed choice stays with the reply.
				const reply = new ChildReply(from, parsed, text, () => this.#reconcileSelection(), {
					cwd: this.#opts.cwd,
					...(this.#opts.math ? { math: this.#opts.math } : {}),
					...(this.#opts.mermaid ? { mermaid: this.#opts.mermaid } : {}),
					thumbnails: this.#opts.thumbnails,
					...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
				});
				group.add(reply);
				this.replies.push(reply);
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
						this.#inferUpdates(group, work);
						work.start(this.#toolMode !== "collapse" && this.#workMode === "auto");
						if (!this.#batch) {
							this.#batch = new ToolGroup(this.#toolMode !== "collapse", () => this.#reconcileSelection());
							this.#tools.push(this.#batch);
							work.addTools(this.#batch);
						}
						const call = this.#batch.start(entry.name ?? "tool", clip(text, 400), this.#toolMode === "expand");
						if (entry.id) this.#running.set(entry.id, { call, work });
						break;
					}
					case "tool-done":
						this.#endWork();
						// A result can be the first entry after a restart.
						group.text(() => (
							<>
								<span style={{ fg: entry.ok === false ? COLORS.red : COLORS.green }}>
									{entry.ok === false ? "✗ " : "✓ "}
								</span>
								<span style={{ fg: COLORS.dim }}>{clip(text, 300)}</span>
							</>
						));
						break;
					case "media":
						this.#endWork();
						if (text) this.#markdown(group, text);
						if (entry.id !== undefined) indent = 2;
						break;
					default:
						if (text) group.text(() => <span style={{ fg: COLORS.text }}>{text}</span>);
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
		const media: MediaEntry = {
			options: {
				attachment,
				number,
				origin: originOf(attachment, entry),
				right: group instanceof MessageGroup && group.rightAligned,
				indent,
				folded: foldedByDefault(entry),
				inline: entry.kind === "media" && entry.id === undefined && (entry.display === true || !!entry.text),
				width: this.innerWidth,
				thumbnails: this.#opts.thumbnails,
				attach: () => this.#opts.attach(attachment),
				...(this.#opts.openLink ? { openLink: this.#opts.openLink } : {}),
			},
		};
		if (group instanceof MessageGroup) group.add(media);
		else group.addMedia(media);
		this.#media.push(media);
	}

	setAgent(agent: string): void {
		this.#opts.agent = agent;
	}

	/** A full-width line with no bar; it ends the current group. */
	system(content: TextContent): void {
		this.#endWork();
		this.#add(textEntry(content, { linked: true }));
		this.#current = undefined;
	}

	systemContent(content: () => JSX.Element): void {
		this.system(content);
	}

	handoff(label: string | readonly Span[], text: string, expanded = false): Disclosure {
		this.#endWork();
		const line = new Disclosure(label, text, expanded);
		this.#add(line);
		this.#current = undefined;
		this.handoffs.push(line);
		return line;
	}

	approval(content: TextContent): void {
		this.#endWork();
		this.#agentGroup(new Date().toISOString()).text(content, { linked: true });
	}

	approvalContent(content: () => JSX.Element): void {
		this.approval(content);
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
		else this.#agentGroup(new Date().toISOString()).text(() => <span style={{ fg: COLORS.faint }}>{`│ ${line}`}</span>);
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
		const group = this.rows.findLast(
			row => row instanceof MessageGroup && !!row.node && y >= row.node.y && y < row.node.y + row.node.height,
		);
		if (!(group instanceof MessageGroup)) return;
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
		visit(group.node);
		if (nearest && distance > 0) this.#ctx.startSelection(nearest, x, y);
	}

	/** Apply the new width to each mounted card without changing its identity. */
	relayout(width: number): void {
		this.#width[1](width);
	}

	*#subitems(rows: readonly (GroupRow | ToolGroup)[]): Generator<Item> {
		for (const row of rows) {
			if (row instanceof WorkGroup) {
				yield row;
				yield* this.#subitems(row.rows);
			} else if (row instanceof ChildReply) {
				yield row;
				yield* this.#subitems(row.rows);
				yield* this.#subitems(row.media);
			} else if (row instanceof ToolGroup) {
				yield row;
				for (const call of row.calls) {
					yield call;
					yield* this.#subitems(call.media);
				}
			} else if (row instanceof MarkdownEntry) {
				yield* row.rendered?.items ?? [];
			} else if ("options" in row) {
				if (row.view) yield row.view;
			} else {
				yield* row.items ?? [];
			}
		}
	}

	*#items(): Generator<Item> {
		for (const row of this.rows) {
			if (row instanceof MessageGroup) yield* this.#subitems(row.rows);
			else if (row instanceof Disclosure) yield row;
			else yield* row.items ?? [];
		}
	}

	get items(): Item[] {
		return [...this.#items()];
	}

	/** Show a view hidden in a closed tool list or child reply (the person went to it). */
	#reveal(view: TranscriptAttachmentView): void {
		for (const work of this.#workGroups) {
			for (const group of work.rows) {
				if (!(group instanceof ToolGroup)) continue;
				const call = group.calls.find(call => call.media.some(media => media.view === view));
				if (!call) continue;
				work.expand(true);
				call.revealMedia();
				return;
			}
		}
		const reply = this.replies.find(reply => reply.media.some(media => media.view === view));
		if (reply && !reply.expanded) reply.expand(true);
	}

	/** Fold or expand attachment number n (undefined: all, including inline Markdown previews). */
	fold(n: number | undefined, folded: boolean): boolean {
		let found = false;
		for (const view of this.views) {
			if (n !== undefined && view.number !== n) continue;
			if (!folded) this.#reveal(view);
			view.setFolded(folded);
			found = true;
		}
		if (n === undefined) {
			for (const row of this.rows) {
				if (!(row instanceof MessageGroup)) continue;
				for (const block of row.rows) {
					const markdown = block instanceof ChildReply ? block.rows : [block];
					for (const entry of markdown) {
						if (!(entry instanceof MarkdownEntry)) continue;
						for (const image of entry.rendered?.images ?? []) {
							image.view.setFolded(folded);
							found = true;
						}
					}
				}
			}
		}
		return found;
	}

	get selected(): Item | undefined {
		return this.#selected;
	}

	get hasSelectable(): boolean {
		for (const item of this.#items()) if (item.canSelect()) return true;
		return false;
	}

	/** If the selected item became hidden, move selection to its nearest visible container. */
	#reconcileSelection(): void {
		if (!this.#selected) return;
		if (!this.#selected.canSelect()) {
			let fallback: Item | undefined;
			const items = this.items;
			for (let node = itemNode(this.#selected).parent; node; node = node.parent) {
				const item = items.find(candidate => itemNode(candidate) === node && candidate.canSelect());
				if (item) {
					fallback = item;
					break;
				}
			}
			this.select(fallback);
		}
		this.#opts.onSelectionChange?.();
	}

	/** The item one step from `from`; hidden items are skipped. */
	step(from: Item | undefined, direction: 1 | -1): Item | undefined {
		const items = this.items;
		let i = from ? items.indexOf(from) : direction > 0 ? -1 : items.length;
		for (i += direction; i >= 0 && i < items.length; i += direction) {
			const item = items[i]!;
			if (item.canSelect()) return item;
		}
		return from?.canSelect() ? from : undefined;
	}

	/** Highlight and scroll to the selected item, revealing its attachment container if necessary. */
	select(item: Item | undefined): void {
		this.#selected?.setSelected(false);
		this.#selected = item;
		this.#log.requestRender();
		if (!item) return;
		if (item instanceof TranscriptLink) {
			item.setSelected(true);
			this.#log.afterLayout(() => {
				if (this.#selected === item) item.reveal(this.#log);
			});
			return;
		}
		const view = this.views.find(view => view === item);
		if (view) this.#reveal(view);
		item.setSelected(true);
		this.#log.scrollChildIntoView(item.scrollTarget ?? item.node);
	}
}
