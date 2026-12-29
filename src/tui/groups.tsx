/** Transcript grouping, stream reduction, selection and the JSX views of the retained entries. */
import { type PickEntry } from "./pick-types.ts";
import { ScrollableTable } from "./tables.tsx";
import { clean, type MarkdownItem } from "./markdown.tsx";
import { TranscriptLink } from "./links.tsx";
import {
	BorderChars,
	type BoxRenderable,
	type OptimizedBuffer,
	type RenderContext,
	type Renderable,
	type ScrollBoxRenderable,
	TextAttributes,
	TextBufferRenderable,
} from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { createMutable } from "solid-js/store";
import { createSignal, For, Show } from "solid-js";
import stringWidth from "string-width";
import type { Attachment, TranscriptEntry } from "@/domain.ts";
import type { MathCache } from "./latex.ts";
import type { MermaidCache } from "./mermaid.tsx";
import type { Thumbnails } from "@/images.ts";
import type { FoldTarget } from "./commands.tsx";
import {
	MarkdownEntry,
	oneLine,
	type TextEntry,
	TranscriptMarkdown,
	TranscriptText,
	WorkGroup,
	WorkGroupRows,
} from "./work.tsx";
import { DisclosureLabel, DisclosureState, MediaEntry, ToolGroup, ToolCall, TranscriptMedia } from "./tools.tsx";
import { type MarkdownImageView, markdownImageResolver, type TranscriptAttachmentView } from "./attachments.tsx";
import { ChildReply, ChildReplyRows } from "./replies.tsx";
import {
	agentLabel,
	attachmentKey,
	clock,
	foldedByDefault,
	gutter,
	originOf,
	parseDelivery,
	speakerOf,
} from "./layout.ts";
import { handoffSummary } from "@/handoff.ts";
import { messageBody } from "@/messages.ts";
import { COLORS, type ColorName, type Selectable } from "./style.ts";

export type { Selectable };
type Item = Selectable | TranscriptLink;

const isMarkdownImage = (item: Item): item is MarkdownImageView => item.kind === "image";
const itemNode = (item: Item) => (item instanceof TranscriptLink ? item.parent : item.node);

// Only the vertical edge is painted.
const LEFT_BAR = { ...BorderChars.single, vertical: "▏" };
const RIGHT_BAR = { ...BorderChars.single, vertical: "▕" };

const maxOutputLines = 12;
const maxOutputLength = 400;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

type PickItem = Disclosure | WorkGroup | ToolGroup | ToolCall | ChildReply | TranscriptAttachmentView | MarkdownItem;

/** Distinguish items hidden by disclosures from rows that have no interaction at the current size. */
function pickable(item: PickItem): boolean {
	const node = itemNode(item);
	if (!node || node.isDestroyed) return false;
	if (item instanceof ToolGroup) return item.multiple;
	if (item instanceof ScrollableTable) return item.overflows;
	if ("kind" in item && (item.kind === "math" || item.kind === "mermaid")) return item.foldable;
	return true;
}

function describe(item: PickItem): PickEntry {
	function entry(label: string, detail = "", keywords = ""): PickEntry {
		const line = (s: string, limit: number) => clip(oneLine(clean(s)), limit);
		return { item, label: line(label, 120), detail: line(detail, 400), keywords: line(keywords, 1024) };
	}
	if (item instanceof ToolCall) {
		const status = item.result.ok === undefined ? "running" : item.result.ok ? "succeeded" : "failed";
		return { ...entry(item.name, [status, item.detail].filter(Boolean).join(" · "), "tool call"), tool: true };
	}
	if (item instanceof ToolGroup) {
		const { pending, failed } = item.status;
		const status = [failed && `${failed} failed`, pending && `${pending} running`].filter(Boolean).join(" · ");
		return entry(item.name, status || "succeeded");
	}
	if (item instanceof WorkGroup) {
		const { live, calls, failed, running, failure } = item.status;
		const status = [calls && `${calls} calls`, failed && `${failed} failed`, running && `${running} running`, failure];
		return entry(live ? "Working" : "Work", [...status, item.preview].filter(Boolean).join(" · "));
	}
	if (item instanceof ChildReply)
		return entry(item.name, `${item.status.word} · ${item.summary}`, "child " + (item.delivery?.agent ?? ""));
	if (item instanceof Disclosure) return entry("Handoff", item.label);
	switch (item.kind) {
		case "attachment": {
			const { name, kind, path, mime, source } = item.attachment;
			return entry(`${item.name} ${name}`, `${kind} · ${mime}`, `attachment ${source ?? ""} ${path}`);
		}
		case "image":
			return entry("Image", item.label, item.path);
		case "link":
			return entry(item.label, item.href, "link " + item.raw);
		case "table":
			return entry("Table", item.header);
		case "code":
			return entry("Code", item.content);
		case "text":
			return entry("Text", item.content);
		case "quote":
			return entry("Quote", item.content);
		case "math":
			return entry("Math", item.latex, "latex");
		case "mermaid":
			return entry("Mermaid", item.source, item.diagramType);
	}
}

type GroupRow = TextEntry | MarkdownEntry | WorkGroup | ChildReply | MediaEntry;
type TranscriptRow = MessageGroup | TextEntry | Disclosure;

export class MessageGroup {
	node!: BoxRenderable;
	readonly rows = createMutable<GroupRow[]>([]);
	constructor(
		readonly key: string,
		readonly rightAligned: boolean,
		readonly color: ColorName,
		readonly header: () => JSX.Element,
		readonly first: boolean,
	) {}

	remove(row: GroupRow): void {
		const index = this.rows.indexOf(row);
		if (index >= 0) this.rows.splice(index, 1);
	}

	text(render: () => JSX.Element, cells?: number): TextEntry {
		const line = createMutable<TextEntry>({ kind: "text", render, cells });
		this.rows.push(line);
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
					if (row instanceof MediaEntry) return <TranscriptMedia entry={row} width={props.view.innerWidth} />;
					return <TranscriptText entry={row} width={props.view.innerWidth} />;
				}}
			</For>
		</box>
	);
}

/** A one-line summary that expands to the full text of a provider handoff. */
class Disclosure extends DisclosureState {
	readonly name = "handoff";
	constructor(
		readonly label: string,
		readonly text: string,
	) {
		super(false);
	}
}

function Handoff(props: { disclosure: Disclosure }) {
	const line = props.disclosure;
	return (
		<box ref={node => (line.node = node)} flexDirection="column" flexShrink={0}>
			<text wrapMode="word" flexShrink={0} onMouseDown={() => line.toggle()}>
				<DisclosureLabel item={line}>
					<span style={{ fg: line.state.selected ? undefined : COLORS.blue }}>{"⇄ "}</span>
					{line.label}
				</DisclosureLabel>
			</text>
			<text wrapMode="word" flexShrink={0} paddingLeft={2} visible={line.state.expanded}>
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
	readonly numbers = new Map<string, number>();
	readonly rows = createMutable<TranscriptRow[]>([]);
	#batch: ToolGroup | undefined;
	// Only infer progress from later tools when the message has no recognized phase.
	readonly #pendingMessages: { row: MarkdownEntry; index: number }[] = [];
	#divider: TextEntry | undefined;
	readonly #workGroups: WorkGroup[] = [];
	#active: WorkGroup | undefined;
	#expandWork = false;
	readonly #running = new Map<string, ToolCall>();
	readonly #output = new Map<string, { shown: number; partial: string }>();
	#expandTools = false;
	#current: MessageGroup | undefined;
	readonly #width;
	#selected: Item | undefined;
	#selectionRevision = 0;

	constructor(
		private readonly ctx: RenderContext,
		private readonly log: ScrollBoxRenderable,
		private readonly opts: TranscriptOptions,
	) {
		this.#width = createSignal(opts.width);
	}

	get width() {
		return this.#width[0]();
	}
	get innerWidth() {
		return Math.max(1, this.width - gutter(this.width) - 2);
	}
	get views(): TranscriptAttachmentView[] {
		return this.#media.flatMap(entry => (entry.view ? [entry.view] : []));
	}

	/** Replace all per-entry state while keeping the pane's display preferences. */
	clear(): TranscriptView {
		this.rows.length = 0;
		const next = new TranscriptView(this.ctx, this.log, { ...this.opts, width: this.width });
		next.#expandWork = this.#expandWork;
		next.#expandTools = this.#expandTools;
		return next;
	}

	#group(key: string, right: boolean, color: ColorName, header: () => JSX.Element): MessageGroup {
		if (this.#current?.key === key) return this.#current;
		this.#endWork();
		const group = new MessageGroup(key, right, color, header, this.rows.length === 0);
		this.rows.push(group);
		this.#current = group;
		return group;
	}

	#sender(key: string, color: ColorName, label: string, time: string, agent?: string) {
		return this.#group(key, false, color, () => (
			<>
				<span style={{ fg: COLORS[color], bold: true }}>{label}</span>
				<Show when={agent}>
					<span style={{ fg: COLORS[color] }}>{` ${agent}`}</span>
				</Show>
				<span style={{ fg: COLORS.dim }}>{` ${time}`}</span>
			</>
		));
	}

	#agentGroup(at: string, agent = this.opts.agent): MessageGroup {
		return this.#sender("agent:" + agent, "cyan", agentLabel(agent), clock(at));
	}

	#endWork(): void {
		if (this.#active) this.#active.status.live = false;
		this.#active = undefined;
		this.#batch = undefined;
		this.#divider = undefined;
		this.#pendingMessages.length = 0;
	}

	#work(group: MessageGroup): WorkGroup {
		if (this.#active) {
			this.#active.status.live = true;
			return this.#active;
		}
		const work = new WorkGroup(this.#expandWork, () => this.#reconcileSelection());
		group.rows.push(work);
		this.#workGroups.push(work);
		this.#active = work;
		return work;
	}

	#markdown(text: string, inlineImages = false): MarkdownEntry {
		const { math, mermaid, cwd, thumbnails, openLink } = this.opts;
		return new MarkdownEntry(text, {
			math,
			mermaid,
			openLink,
			resolveImage: inlineImages ? markdownImageResolver(cwd, thumbnails) : undefined,
			onChange: () => this.#reconcileSelection(),
		});
	}

	#message(group: MessageGroup, entry: TranscriptEntry, text: string): void {
		if (entry.questions?.length) {
			this.#endWork();
			group.rows.push(this.#markdown(text || entry.questions.map(q => q.title).join("\n"), true));
		} else if (entry.phase === "commentary") {
			this.#work(group).update(text);
		} else {
			if (this.#active) {
				this.#active.status.live = false;
				this.#divider ??= group.text(() => <span style={{ fg: COLORS.faint }}>────────────</span>);
			}
			const row = this.#markdown(text, true);
			group.rows.push(row);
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
			this.opts.onSelectionChange?.();
		}
	}

	/** Show one transcript entry: its text in the right group, then its attachments. */
	entry(entry: TranscriptEntry): void {
		if (entry.kind === "busy" || entry.kind === "idle") {
			this.#endWork();
			this.#current = undefined;
		}
		if (entry.kind === "idle") {
			for (const call of this.#running.values()) call.finish(false, "No result before the turn ended");
			this.#running.clear();
			this.#output.clear();
		}
		const speaker = speakerOf(entry, this.opts);
		if (speaker === "hidden") return;
		const text = entry.text ?? "";
		if (speaker === "system") {
			if (entry.kind === "handoff") this.#standalone(new Disclosure(handoffSummary(entry), text));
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
		if ((entry.kind === "media" || entry.kind === "tool-done") && entry.id) {
			const call = this.#running.get(entry.id);
			if (entry.kind === "tool-done") {
				if (this.#output.get(entry.id)?.partial) this.toolChunk(entry.id, "\n");
				this.#output.delete(entry.id);
				this.#running.delete(entry.id);
				call?.finish(entry.ok !== false, clip(text, 300));
			}
			if (call) return this.#attachments(call, entry);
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
					// Right-align only prompts that fit on one line.
					const cells = text.includes("\n") ? Infinity : stringWidth(text);
					group.text(() => <span style={{ fg: COLORS.text }}>{text}</span>, cells);
				}
				break;
			}
			case "parent":
			case "pirex":
				group = this.#sender(speaker, "blue", speaker, time);
				if (text) group.rows.push(this.#markdown(text));
				break;
			case "peer": {
				// A message or reply from another agent of the run, under its sender: the parent, or a child.
				const from = entry.from ?? "agent";
				const color = from === "parent" ? "blue" : "green";
				const kind = entry.name === "reply" ? "reply" : "message";
				group = this.#sender(
					`peer:${from}:${entry.name}`,
					color,
					from,
					`· ${kind} · ${time}`,
					entry.agent && agentLabel(entry.agent),
				);
				const body = messageBody(text);
				if (body) group.rows.push(this.#markdown(body));
				break;
			}
			case "child": {
				const parsed = parseDelivery(text);
				const from = entry.from ?? parsed?.childId ?? "child";
				const agent = entry.agent ?? parsed?.agent ?? "";
				group = this.#sender(`child:${from}`, "green", from, `· ${time}`, agent);
				const reply = new ChildReply(
					from,
					parsed,
					text,
					source => this.#markdown(source, true),
					() => this.#reconcileSelection(),
				);
				group.rows.push(reply);
				return this.#attachments(reply, entry);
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
						work.start();
						if (!this.#batch) {
							this.#batch = new ToolGroup(this.#expandTools, work);
							work.rows.push(this.#batch);
						}
						const call = this.#batch.start(entry.name ?? "tool", clip(text, 400), this.#expandTools);
						if (entry.id) this.#running.set(entry.id, call);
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
						if (text) group.rows.push(this.#markdown(text));
						if (entry.id !== undefined) indent = 2;
						break;
					default:
						if (text) group.text(() => <span style={{ fg: COLORS.text }}>{text}</span>);
				}
			}
		}
		this.#attachments(group, entry, indent);
	}

	#attachments(group: MessageGroup | ToolCall | ChildReply, entry: TranscriptEntry, indent = 2): void {
		for (const attachment of entry.attachments ?? []) {
			const key = attachmentKey(attachment);
			const number = this.numbers.get(key) ?? this.numbers.size + 1;
			this.numbers.set(key, number);
			const media = new MediaEntry(
				{
					attachment,
					number,
					origin: originOf(attachment, entry),
					right: group instanceof MessageGroup && group.rightAligned,
					indent,
					folded: foldedByDefault(entry),
					inline: entry.kind === "media" && entry.id === undefined && (entry.display === true || !!entry.text),
					width: this.innerWidth,
					thumbnails: this.opts.thumbnails,
					attach: () => this.opts.attach(attachment),
					...(this.opts.openLink ? { openLink: this.opts.openLink } : {}),
				},
				group instanceof MessageGroup ? undefined : group,
			);
			if (group instanceof MessageGroup) group.rows.push(media);
			else group.media.push(media);
			this.#media.push(media);
		}
	}

	setAgent(agent: string): void {
		this.opts.agent = agent;
	}

	/** A full-width line with no bar ends the current group. */
	#standalone(row: TextEntry | Disclosure): void {
		this.#endWork();
		this.rows.push(row);
		this.#current = undefined;
	}

	system(render: () => JSX.Element): void {
		this.#standalone({ kind: "text", render });
	}

	approval(render: () => JSX.Element): void {
		this.#endWork();
		this.#agentGroup(new Date().toISOString()).text(render);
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
		const call = this.#running.get(id);
		if (call) call.output(line);
		else this.#agentGroup(new Date().toISOString()).text(() => <span style={{ fg: COLORS.faint }}>{`│ ${line}`}</span>);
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
		if (nearest && distance > 0) this.ctx.startSelection(nearest, x, y);
	}

	/** Apply the new width to each mounted card without changing its identity. */
	relayout(width: number): void {
		this.#width[1](width);
	}

	*#items(rows: readonly (TranscriptRow | GroupRow | ToolGroup | ToolCall)[] = this.rows): Generator<PickItem> {
		for (const row of rows) {
			if (row instanceof DisclosureState) yield row;
			if ("rows" in row) yield* this.#items(row.rows);
			if ("media" in row) yield* this.#items(row.media);
			if (row instanceof ToolGroup) yield* this.#items(row.calls);
			if (row instanceof MarkdownEntry) yield* row.rendered?.items ?? [];
			if (row instanceof MediaEntry && row.view) yield row.view;
		}
	}

	get items(): Item[] {
		return [...this.#items()];
	}

	/** Preview is a temporary layer over ordinary folds, so streaming can still change their underlying state. */
	beginPick() {
		const { log } = this;
		const initial = this.#selected;
		const top = log.scrollTop;
		const follow = log.stickyScroll && log.stickyStart === "bottom" && top + log.viewport.height >= log.scrollHeight;
		let active = true;
		let target: PickItem | undefined;
		let opened: DisclosureState[] = [];
		let pan: { table: ScrollableTable; left: number } | undefined;

		const preview = (entry: PickEntry | undefined) => {
			if (!active) return;
			const items = [...this.#items()];
			const next = items.find(item => item === entry?.item && pickable(item));
			const before = this.#selected;
			if (target !== next) {
				if (pan && !pan.table.node.isDestroyed) pan.table.scrollTo(pan.left);
				pan = undefined;
				for (const group of opened) group.state.preview = false;
				opened = [];
			}
			target = next;
			if (next) {
				// Recheck the path even on refresh: a second call adds a fold to a formerly single call.
				const ancestors = new Set<Renderable>();
				for (let node = itemNode(next).parent; node; node = node.parent) ancestors.add(node);
				for (const item of items) {
					if (!ancestors.has(itemNode(item))) continue;
					if (item instanceof ScrollableTable) pan ??= { table: item, left: item.scrollLeft };
					if (!(item instanceof DisclosureState) || item.state.expanded) continue;
					if (item instanceof ToolGroup && !item.multiple) continue;
					if (item instanceof ToolCall && !item.group.multiple) continue;
					item.state.preview = true;
					opened.push(item);
				}
				this.#highlight(next, true);
			} else {
				this.#highlight(
					initial && items.some(item => item === initial) && initial.canSelect() ? initial : undefined,
					false,
				);
				log.scrollTo(follow ? Infinity : top);
			}
			if (this.#selected !== before) this.opts.onSelectionChange?.();
		};

		return {
			entries: (): PickEntry[] => [...this.#items()].filter(pickable).map(describe),
			preview,
			finish: (confirm: boolean) => {
				if (!active) return;
				if (!confirm || !target) preview(undefined);
				else {
					for (const group of opened) {
						group.state.open = true;
						group.state.preview = false;
					}
				}
				active = false;
			},
		};
	}

	fold(target: FoldTarget, folded: boolean): void {
		const open = !folded;
		if (target !== "attachments") {
			// The deepest requested expansion (or outermost collapse) includes both levels.
			const tools = target === "tools" || (target === "all" && open);
			if (!tools || open) this.#expandWork = open;
			if (tools || !open) this.#expandTools = open;
			for (const work of this.#workGroups) {
				if (tools) work.expandTools(open);
				else work.expand(open);
			}
		}
		if (target === "all" || target === "attachments") {
			for (const { view, owner } of this.#media) {
				if (open && target === "all" && view) owner?.revealMedia();
				view?.setFolded(folded);
			}
			for (const item of this.#items()) {
				if (isMarkdownImage(item)) item.setFolded(folded);
			}
		}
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
		this.opts.onSelectionChange?.();
	}

	/** The item one step from `from`; hidden items are skipped. */
	step(from: Item | undefined, direction: 1 | -1, wrap: boolean): Item | undefined {
		const items = this.items;
		let i = from ? items.indexOf(from) : direction > 0 ? -1 : items.length;
		for (i += direction; i >= 0 && i < items.length; i += direction) {
			const item = items[i]!;
			if (item.canSelect()) return item;
		}
		if (wrap && from) return this.step(undefined, direction, false);
		return from?.canSelect() ? from : undefined;
	}

	/** Highlight and scroll to the selected item, revealing its attachment container if necessary. */
	select(item: Item | undefined): void {
		if (item) this.#media.find(media => media.view === item)?.owner?.revealMedia();
		this.#highlight(item, true);
	}

	/** Select the first or last visible item and scroll to that end of the conversation, past any text beyond the item. */
	selectEdge(edge: "start" | "end"): void {
		const item = this.step(undefined, edge === "start" ? 1 : -1, false);
		if (item) this.#media.find(media => media.view === item)?.owner?.revealMedia();
		this.#highlight(item, false);
		this.log.scrollTo(edge === "start" ? 0 : Infinity);
	}

	#highlight(item: Item | undefined, scroll: boolean): void {
		const revision = ++this.#selectionRevision;
		if (this.#selected !== item) this.#selected?.setSelected(false);
		this.#selected = item;
		this.log.requestRender();
		if (!item) return;
		if (item instanceof TranscriptLink) item.setSelected(true, scroll);
		else item.setSelected(true);
		if (!scroll) return;
		// Streaming and opening ancestors can both invalidate pre-layout positions.
		this.log.afterLayout(() => {
			if (this.#selectionRevision !== revision || !item.canSelect()) return;
			if (item instanceof TranscriptLink) item.reveal(this.log);
			else this.log.scrollChildIntoView(item.scrollTarget ?? item.node);
		});
	}
}
