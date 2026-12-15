import type { BoxRenderable, TextRenderable } from "@opentui/core";
import { createSignal, For, Show } from "solid-js";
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

type ToolLine =
	| { readonly kind: "input" | "output"; readonly text: string }
	| { readonly kind: "result"; readonly text: string; readonly ok: boolean };

/** One compact status row. Streaming output and the result stay attached to their original call. */
export class ToolCall extends DisclosureState {
	readonly #lines;
	readonly #status = createSignal<boolean>();
	readonly #media = createSignal<readonly MediaEntry[]>([]);

	constructor(
		readonly name: string,
		detail: string,
		expanded: boolean,
		readonly group: ToolGroup,
	) {
		super(expanded, group.changed);
		this.#lines = createSignal<readonly ToolLine[]>(detail ? [{ kind: "input", text: detail }] : []);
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
		this.#lines[1](lines => [...lines, { kind: "output", text: line }]);
	}

	finish(ok: boolean, detail: string): void {
		this.#status[1](ok);
		if (detail) this.#lines[1](lines => [...lines, { kind: "result", text: detail, ok }]);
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
	return (
		<box ref={node => (call.node = node)} flexDirection="column" flexShrink={0}>
			<text height={1} wrapMode="none" onMouseDown={() => call.toggle()}>
				<span style={{ fg: call.selected ? COLORS.bg : COLORS.dim, bg: call.selected ? COLORS.blue : undefined }}>
					{call.expanded ? "▾ " : "▸ "}
					<span
						style={{
							fg: call.selected
								? undefined
								: COLORS[call.status === undefined ? "yellow" : call.status ? "green" : "red"],
						}}
					>
						{call.status === undefined ? "⚙ " : call.status ? "✓ " : "✗ "}
					</span>
					<span style={{ fg: call.selected ? undefined : COLORS.text, bold: !call.selected }}>{call.name}</span>
					<Show when={call.group.multiple && call.media.length}>
						<span style={{ fg: call.selected ? undefined : COLORS.cyan }}>{" ▣"}</span>
					</Show>
				</span>
			</text>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={call.expanded}>
				<For each={call.lines}>
					{line => (
						<text wrapMode="word" flexShrink={0}>
							<span
								style={{
									fg: COLORS[line.kind === "output" ? "faint" : line.kind === "result" && !line.ok ? "red" : "dim"],
								}}
							>
								{line.kind === "output" ? `│ ${line.text}` : line.text}
							</span>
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
				<span style={{ fg: group.selected ? COLORS.bg : COLORS.dim, bg: group.selected ? COLORS.blue : undefined }}>
					<Show when={!group.expanded} fallback={`▾ ${group.calls.length}`}>
						{"▸ "}
						<span
							style={{
								fg: group.selected ? undefined : COLORS[group.failed ? "red" : group.pending ? "yellow" : "green"],
							}}
						>
							{group.failed ? "✗ " : group.pending ? "⚙ " : "✓ "}
						</span>
						<span style={{ fg: group.selected ? undefined : COLORS.text, bold: !group.selected }}>{group.name}</span>
						<Show when={group.failed}>
							<span style={{ fg: group.selected ? undefined : COLORS.red }}>{` · ${group.failed} failed`}</span>
						</Show>
						<Show when={group.pending}>
							<span style={{ fg: group.selected ? undefined : COLORS.yellow }}>{` · ${group.pending} running`}</span>
						</Show>
					</Show>
				</span>
			</text>
			<box flexDirection="column" flexGrow={1} minWidth={0} visible={!group.multiple || group.expanded}>
				<For each={group.calls}>
					{call => <ToolCallRow call={call} width={Math.max(1, props.width - group.gutter)} />}
				</For>
			</box>
		</box>
	);
}
