import type { BoxRenderable, TextRenderable } from "@opentui/core";
import { createSignal, For, Show } from "solid-js";
import {
	TranscriptAttachment,
	type TranscriptAttachmentOptions,
	type TranscriptAttachmentView,
} from "./attachments.js";
import { Spans } from "./rich-text.js";
import { COLORS, isVisible, type Selectable, span, type Span } from "./style.js";

/** Interaction state shared by transcript disclosures. JSX owns their layout and text. */
export abstract class DisclosureState implements Selectable {
	abstract readonly name: string;
	node!: BoxRenderable;
	private readonly selection = createSignal(false);
	protected readonly opening;

	constructor(
		open: boolean,
		readonly changed: () => void = () => {},
	) {
		this.opening = createSignal(open);
	}

	get expanded(): boolean {
		return this.opening[0]();
	}

	get selected(): boolean {
		return this.selection[0]();
	}

	canSelect(): boolean {
		return !!this.node && !this.node.isDestroyed && isVisible(this.node);
	}

	expand(open: boolean): void {
		if (this.expanded === open) return;
		this.opening[1](open);
		this.changed();
	}

	toggle(): void {
		this.expand(!this.expanded);
	}

	setSelected(value: boolean): void {
		this.selection[1](value);
	}
}

export function DisclosureLabel(props: { spans: readonly Span[]; selected: boolean }) {
	return (
		<Show when={props.selected} fallback={<Spans spans={props.spans} />}>
			<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>{props.spans.map(part => part.text).join("")}</span>
		</Show>
	);
}

export type MediaEntry = {
	readonly options: TranscriptAttachmentOptions;
	view?: TranscriptAttachmentView;
};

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
export class ToolCall extends DisclosureState {
	readonly #lines;
	readonly #status = createSignal(span("⚙ ", "yellow"));
	readonly #media = createSignal<readonly MediaEntry[]>([]);

	constructor(
		readonly name: string,
		detail: string,
		expanded: boolean,
		readonly group: ToolGroup,
	) {
		super(expanded, group.changed);
		this.#lines = createSignal<readonly Span[]>(detail ? [span(detail, "dim")] : []);
	}

	get lines() {
		return this.#lines[0]();
	}
	get status() {
		return this.#status[0]();
	}
	get media() {
		return this.#media[0]();
	}
	get mediaVisible() {
		return this.expanded || !this.group.multiple;
	}

	output(line: string): void {
		this.#lines[1](lines => [...lines, span("│ " + line, "faint")]);
	}

	finish(ok: boolean, detail: string): void {
		this.#status[1](ok ? span("✓ ", "green") : span("✗ ", "red"));
		if (detail) this.#lines[1](lines => [...lines, span(detail, ok ? "dim" : "red")]);
		this.group.finished(ok);
	}

	addMedia(entry: MediaEntry): void {
		this.#media[1](media => [...media, entry]);
	}

	revealMedia(): void {
		if (this.group.multiple) {
			this.group.expand(true);
			this.expand(true);
		}
	}
}

function ToolCallRow(props: { call: ToolCall; width: number }) {
	const call = props.call;
	const label = () => [
		span(call.expanded ? "▾ " : "▸ ", "dim"),
		call.status,
		span(call.name, "text", { bold: true }),
		...(call.group.multiple && call.media.length ? [span(" ▣", "cyan")] : []),
	];
	return (
		<box ref={node => (call.node = node)} flexDirection="column" flexShrink={0}>
			<text height={1} wrapMode="none" onMouseDown={() => call.toggle()}>
				<DisclosureLabel spans={label()} selected={call.selected} />
			</text>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={call.expanded}>
				<For each={call.lines}>
					{line => (
						<text wrapMode="word" flexShrink={0}>
							<Spans spans={[line]} />
						</text>
					)}
				</For>
			</box>
			<For each={call.media}>
				{entry => <TranscriptMedia entry={entry} width={props.width} visible={call.mediaVisible} />}
			</For>
		</box>
	);
}

/** Consecutive calls share one summary. In the open list it occupies the left gutter. */
export class ToolGroup extends DisclosureState {
	scrollTarget!: TextRenderable;
	readonly #calls = createSignal<readonly ToolCall[]>([]);
	readonly #pending = createSignal(0);
	readonly #failed = createSignal(0);

	get calls() {
		return this.#calls[0]();
	}
	get pending() {
		return this.#pending[0]();
	}
	get failed() {
		return this.#failed[0]();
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

	finished(ok: boolean): void {
		this.#pending[1](pending => pending - 1);
		if (!ok) this.#failed[1](failed => failed + 1);
	}

	start(name: string, detail: string, expanded: boolean): ToolCall {
		const call = new ToolCall(name, detail, expanded, this);
		this.#pending[1](pending => pending + 1);
		// Keep a call the user already opened visible as the second one arrives.
		if (this.calls.length === 1 && this.calls[0]?.expanded) this.opening[1](true);
		this.#calls[1](calls => [...calls, call]);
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
	const label = () =>
		group.expanded
			? [span("▾ " + group.calls.length, "dim")]
			: [
					span("▸ ", "dim"),
					group.failed ? span("✗ ", "red") : group.pending ? span("⚙ ", "yellow") : span("✓ ", "green"),
					span(group.name, "text", { bold: true }),
					...(group.failed ? [span(` · ${group.failed} failed`, "red")] : []),
					...(group.pending ? [span(` · ${group.pending} running`, "yellow")] : []),
				];
	return (
		<box ref={node => (group.node = node)} flexDirection="row" flexShrink={0}>
			<text
				ref={node => (group.scrollTarget = node)}
				height={1}
				wrapMode="none"
				visible={group.multiple}
				selectable={!group.expanded}
				flexGrow={group.expanded ? 0 : 1}
				flexShrink={group.expanded ? 0 : 1}
				marginRight={group.expanded ? 1 : 0}
				onMouseDown={() => group.toggle()}
			>
				<DisclosureLabel spans={label()} selected={group.selected} />
			</text>
			<box flexDirection="column" flexGrow={1} minWidth={0} visible={!group.multiple || group.expanded}>
				<For each={group.calls}>
					{call => <ToolCallRow call={call} width={Math.max(1, props.width - group.gutter)} />}
				</For>
			</box>
		</box>
	);
}
