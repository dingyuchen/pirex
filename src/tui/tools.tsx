import type { BoxRenderable, TextRenderable } from "@opentui/core";
import { createMutable } from "solid-js/store";
import type { WorkGroup } from "./work.tsx";
import type { JSX } from "@opentui/solid";
import { For, Show } from "solid-js";
import {
	TranscriptAttachment,
	type TranscriptAttachmentOptions,
	type TranscriptAttachmentView,
} from "./attachments.tsx";
import { COLORS, isVisible, type Selectable } from "./style.ts";

/** Interaction state shared by transcript disclosures. JSX owns their layout and text. */
export abstract class DisclosureState implements Selectable {
	abstract readonly name: string;
	node!: BoxRenderable;
	readonly state;

	constructor(
		open: boolean,
		readonly changed: () => void = () => {},
	) {
		this.state = createMutable({
			open,
			preview: false,
			selected: false,
			get expanded() {
				return this.open || this.preview;
			},
		});
	}

	canSelect(): boolean {
		return !!this.node && !this.node.isDestroyed && isVisible(this.node);
	}

	expand(open: boolean): void {
		if (this.state.open === open) return;
		this.state.open = open;
		this.changed();
	}

	toggle(): void {
		this.expand(!this.state.expanded);
	}

	setSelected(value: boolean): void {
		this.state.selected = value;
	}
}

export function DisclosureLabel(props: { item: DisclosureState; children: JSX.Element }) {
	const item = props.item;
	return (
		<span
			style={{ fg: item.state.selected ? COLORS.bg : COLORS.dim, bg: item.state.selected ? COLORS.blue : undefined }}
		>
			{item.state.expanded ? "▾ " : "▸ "}
			{props.children}
		</span>
	);
}

export class MediaEntry {
	view?: TranscriptAttachmentView;
	constructor(
		readonly options: TranscriptAttachmentOptions,
		readonly owner?: MediaDisclosure,
	) {}
}

export abstract class MediaDisclosure extends DisclosureState {
	readonly media = createMutable<MediaEntry[]>([]);

	revealMedia() {
		this.expand(true);
	}
}

export function DisclosureBody(props: { item: MediaDisclosure; width: number; children: JSX.Element }) {
	const item = props.item;
	return (
		<>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={item.state.expanded}>
				{props.children}
			</box>
			<For each={item.media}>
				{entry => (
					<TranscriptMedia
						entry={entry}
						width={props.width}
						visible={item.state.expanded || (item instanceof ToolCall && !item.group.multiple)}
					/>
				)}
			</For>
		</>
	);
}

export function TranscriptMedia(props: { entry: MediaEntry; width: number; visible?: boolean }) {
	return (
		<TranscriptAttachment
			{...props.entry.options}
			width={props.width}
			visible={props.visible ?? true}
			itemRef={view => (props.entry.view = view)}
		/>
	);
}

/** One compact status row. Streaming output and the result stay attached to their original call. */
export class ToolCall extends MediaDisclosure {
	scrollTarget!: TextRenderable;
	readonly lines = createMutable<{ text: string; color: keyof typeof COLORS }[]>([]);
	readonly result = createMutable<{ ok?: boolean }>({});

	constructor(
		readonly name: string,
		readonly detail: string,
		expanded: boolean,
		readonly group: ToolGroup,
	) {
		super(expanded, group.changed);
		if (detail) this.lines.push({ text: detail, color: "dim" });
	}

	override revealMedia() {
		this.group.work.expand(true);
		if (this.group.multiple) {
			this.group.expand(true);
			this.expand(true);
		}
	}

	output(line: string): void {
		this.lines.push({ text: `│ ${line}`, color: "faint" });
	}

	finish(ok: boolean, detail: string): void {
		this.result.ok = ok;
		if (detail) this.lines.push({ text: detail, color: ok ? "dim" : "red" });
		this.group.work.finish(this.name, ok);
		this.group.status.pending--;
		if (!ok) this.group.status.failed++;
	}
}

function ToolLabel(props: { item: ToolGroup | ToolCall; ok: boolean | undefined }) {
	const item = props.item;
	const color = () => COLORS[props.ok === undefined ? "yellow" : props.ok ? "green" : "red"];
	return (
		<>
			<span style={{ fg: item.state.selected ? undefined : color() }}>
				{props.ok === undefined ? "⚙ " : props.ok ? "✓ " : "✗ "}
			</span>
			<span style={{ fg: item.state.selected ? undefined : COLORS.text, bold: !item.state.selected }}>{item.name}</span>
		</>
	);
}

function ToolCallRow(props: { call: ToolCall; width: number }) {
	const call = props.call;
	return (
		<box ref={node => (call.node = node)} flexDirection="column" flexShrink={0}>
			<text ref={node => (call.scrollTarget = node)} height={1} wrapMode="none" onMouseDown={() => call.toggle()}>
				<DisclosureLabel item={call}>
					<ToolLabel item={call} ok={call.result.ok} />
					<Show when={call.group.multiple && call.media.length}>
						<span style={{ fg: call.state.selected ? undefined : COLORS.cyan }}>{" ▣"}</span>
					</Show>
				</DisclosureLabel>
			</text>
			<DisclosureBody item={call} width={props.width}>
				<For each={call.lines}>
					{line => (
						<text wrapMode="word" flexShrink={0} fg={COLORS[line.color]}>
							{line.text}
						</text>
					)}
				</For>
			</DisclosureBody>
		</box>
	);
}

/** Consecutive calls share one summary. In the open list it occupies the left gutter. */
export class ToolGroup extends DisclosureState {
	scrollTarget!: TextRenderable;
	readonly calls = createMutable<ToolCall[]>([]);
	readonly status = createMutable({ pending: 0, failed: 0 });

	constructor(
		open: boolean,
		readonly work: WorkGroup,
	) {
		super(open, work.changed);
	}

	get name(): string {
		return `${this.calls.length} tool calls`;
	}
	get multiple(): boolean {
		return this.calls.length > 1;
	}
	get gutter(): number {
		return this.multiple ? String(this.calls.length).length + 3 : 0;
	}

	override canSelect(): boolean {
		return this.multiple && !!this.scrollTarget && !this.scrollTarget.isDestroyed && isVisible(this.scrollTarget);
	}

	start(name: string, detail: string, expanded: boolean): ToolCall {
		const call = new ToolCall(name, detail, expanded, this);
		this.status.pending++;
		// Keep a call the user already opened visible as the second one arrives.
		if (this.calls.length === 1 && this.calls[0]?.state.open) this.state.open = true;
		this.calls.push(call);
		this.changed();
		return call;
	}

	expandAll(mode: "collapse" | "list" | "expand"): void {
		this.expand(mode !== "collapse");
		for (const call of this.calls) call.expand(mode === "expand");
	}
}

export function ToolGroupRows(props: { group: ToolGroup; width: number }) {
	const group = props.group;
	const { status } = group;
	return (
		<box ref={node => (group.node = node)} flexDirection="row" flexShrink={0}>
			<text
				ref={node => (group.scrollTarget = node)}
				height={1}
				wrapMode="none"
				visible={group.multiple}
				selectable={!group.state.expanded}
				flexGrow={group.state.expanded ? 0 : 1}
				flexShrink={group.state.expanded ? 0 : 1}
				marginRight={group.state.expanded ? 1 : 0}
				onMouseDown={() => group.toggle()}
			>
				<DisclosureLabel item={group}>
					<Show when={!group.state.expanded} fallback={group.calls.length}>
						<ToolLabel item={group} ok={status.failed ? false : status.pending ? undefined : true} />
						<Show when={status.failed}>
							<span style={{ fg: group.state.selected ? undefined : COLORS.red }}>{` · ${status.failed} failed`}</span>
						</Show>
						<Show when={status.pending}>
							<span
								style={{ fg: group.state.selected ? undefined : COLORS.yellow }}
							>{` · ${status.pending} running`}</span>
						</Show>
					</Show>
				</DisclosureLabel>
			</text>
			<box flexDirection="column" flexGrow={1} minWidth={0} visible={!group.multiple || group.state.expanded}>
				<For each={group.calls}>
					{call => <ToolCallRow call={call} width={Math.max(1, props.width - group.gutter)} />}
				</For>
			</box>
		</box>
	);
}
