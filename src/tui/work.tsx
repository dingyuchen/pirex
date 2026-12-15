import type { TextRenderable } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { createMemo, createSignal, For, Show } from "solid-js";
import stringWidth from "string-width";
import { linksIn, type TranscriptLink } from "./links.js";
import { clean, Markdown, type RenderedMarkdown, type RenderMarkdownOptions } from "./markdown.js";
import { Spans } from "./rich-text.js";
import { COLORS, type Span } from "./style.js";
import { DisclosureState, ToolGroup, ToolGroupRows } from "./tools.js";

export type TextEntry = {
	readonly kind: "text";
	readonly fullWidth?: boolean;
	readonly cells?: number;
	readonly linked?: boolean;
	items?: TranscriptLink[];
} & (
	| { readonly spans: readonly Span[]; readonly render?: never }
	| { readonly render: () => JSX.Element; readonly spans?: never }
);

export function TranscriptText(props: { entry: TextEntry; right?: boolean; width?: number }) {
	const entry = props.entry;
	const [focus, setFocus] = createSignal<Span["destination"]>();
	return (
		<text
			ref={node => {
				if (entry.linked && entry.spans) entry.items = linksIn(node, entry.spans, setFocus);
			}}
			wrapMode="word"
			flexShrink={0}
			alignSelf={entry.fullWidth ? "stretch" : "auto"}
			textAlign={
				props.right && (!entry.fullWidth || (entry.cells !== undefined && entry.cells <= (props.width ?? 0)))
					? "right"
					: "left"
			}
		>
			{entry.render ? entry.render() : <Spans spans={entry.spans} focus={focus()} />}
		</text>
	);
}

export class MarkdownEntry {
	readonly kind = "markdown";
	readonly #rendered = createSignal<RenderedMarkdown>();
	constructor(
		readonly text: string,
		readonly options: Omit<RenderMarkdownOptions, "width">,
	) {}
	get rendered() {
		return this.#rendered[0]();
	}
	mount(rendered: RenderedMarkdown): void {
		this.#rendered[1](rendered);
	}
}

export function TranscriptMarkdown(props: { entry: MarkdownEntry; width: number }) {
	const entry = props.entry;
	return <Markdown text={entry.text} width={props.width} {...entry.options} ref={rendered => entry.mount(rendered)} />;
}

const graphemes = new Intl.Segmenter();
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function preview(text: string, cells: number): string {
	if (cells <= 0) return "";
	if (stringWidth(text) <= cells) return text;
	let result = "";
	for (const { segment } of graphemes.segment(text)) {
		cells -= stringWidth(segment);
		if (cells < 1) break;
		result += segment;
	}
	return result + "…";
}

/** One uninterrupted stretch of agent work. Its nested tool disclosures keep their own state. */
export class WorkGroup extends DisclosureState {
	readonly name = "work";
	scrollTarget!: TextRenderable;
	readonly #rows = createSignal<readonly (TextEntry | MarkdownEntry | ToolGroup)[]>([]);
	readonly #live = createSignal(true);
	readonly #status = createSignal({ calls: 0, running: 0, failed: 0, failure: "", thoughts: 0, updates: 0 });
	readonly #thought = createSignal("∴ Thinking…");
	#manual = false;

	get rows() {
		return this.#rows[0]();
	}
	get live() {
		return this.#live[0]();
	}
	get status() {
		return this.#status[0]();
	}
	get hasTools(): boolean {
		return this.status.calls > 0;
	}
	get preview(): string {
		const update = this.rows.findLast(row => row instanceof MarkdownEntry);
		return oneLine(update?.rendered?.plainText ?? "") || this.#thought[0]();
	}

	override expand(open: boolean, manual = true): void {
		this.#manual = manual;
		super.expand(open);
	}

	setLive(live: boolean): void {
		this.#live[1](live);
	}

	thought(text: string): void {
		const safe = clean(text);
		this.#status[1](status => ({ ...status, thoughts: status.thoughts + 1 }));
		this.#thought[1]("∴ " + (oneLine(safe) || "Thinking…"));
		this.#rows[1](rows => [
			...rows,
			{ kind: "text", render: () => <span style={{ fg: COLORS.faint, italic: true }}>{`∴ ${safe}`}</span> },
		]);
	}

	/** Inferred updates can arrive retroactively, before more recent thoughts or explicit commentary. */
	update(text: string, index = this.rows.length): void {
		this.#status[1](status => ({ ...status, updates: status.updates + 1 }));
		const row = new MarkdownEntry(text, { dim: true, onChange: this.changed });
		this.#rows[1](rows => [...rows.slice(0, index), row, ...rows.slice(index)]);
	}

	addTools(group: ToolGroup): void {
		this.#rows[1](rows => [...rows, group]);
	}

	start(showTools: boolean): void {
		this.#status[1](status => ({ ...status, calls: status.calls + 1, running: status.running + 1 }));
		if (showTools && !this.#manual) this.expand(true, false);
	}

	finish(name: string, ok: boolean): void {
		this.#status[1](status => ({
			...status,
			running: status.running - 1,
			failed: status.failed + Number(!ok),
			failure: ok ? status.failure : oneLine(clean(name)),
		}));
	}
}

const count = (n: number, noun: string) => (n ? ` · ${n} ${noun}${n === 1 ? "" : "s"}` : "");

export function WorkGroupRows(props: { work: WorkGroup; width: number }) {
	const work = props.work;
	const width = () => Math.max(1, props.width - 2);
	const arrow = () => (work.expanded ? "▾ " : "▸ ");
	const mark = () => (work.status.failed ? "✗ " : work.live ? "⚙ " : "✓ ");
	const title = () => (work.live ? "Working" : "Work") + count(work.status.calls, "call");
	const failed = () => (work.status.failed ? ` · ${work.status.failed} failed` : "");
	const running = () => (work.live && work.status.running ? ` · ${work.status.running} running` : "");
	const extra = createMemo(() => {
		const { failure, updates, thoughts } = work.status;
		let remaining = props.width - stringWidth(arrow() + mark() + title() + failed() + running());
		const failureWidth = stringWidth(failure) + 3;
		const showFailure = failure && failureWidth <= remaining;
		if (showFailure) remaining -= failureWidth;
		const updateCount = count(updates, "update");
		const thoughtCount = count(thoughts, "thought");
		const afterUpdates = remaining - stringWidth(updateCount);
		return {
			failure: showFailure ? ` (${failure})` : "",
			updates: afterUpdates >= 0 ? updateCount : "",
			thoughts: stringWidth(thoughtCount) <= afterUpdates ? thoughtCount : "",
		};
	});
	return (
		<box ref={node => (work.node = node)} flexDirection="column" flexShrink={0}>
			<text
				ref={node => (work.scrollTarget = node)}
				height={1}
				wrapMode="none"
				flexShrink={0}
				onMouseDown={() => work.toggle()}
			>
				<span style={{ fg: work.selected ? COLORS.bg : COLORS.dim, bg: work.selected ? COLORS.blue : undefined }}>
					{arrow()}
					<span style={{ fg: !work.selected && work.status.failed ? COLORS.red : undefined }}>{mark()}</span>
					{title()}
					<Show when={work.status.failed}>
						<span style={{ fg: work.selected ? undefined : COLORS.red }}>{failed()}</span>
					</Show>
					{running()}
					<Show when={extra().failure}>
						<span style={{ fg: work.selected ? undefined : COLORS.red }}>{extra().failure}</span>
					</Show>
					{extra().updates}
					{extra().thoughts}
				</span>
			</text>
			<text height={1} wrapMode="none" flexShrink={0} visible={work.live && !work.expanded}>
				<span style={{ fg: COLORS.dim }}>{`  ${preview(work.preview, props.width - 2)}`}</span>
			</text>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={work.expanded}>
				<For each={work.rows}>
					{row =>
						row instanceof ToolGroup ? (
							<ToolGroupRows group={row} width={width()} />
						) : row instanceof MarkdownEntry ? (
							<TranscriptMarkdown entry={row} width={width()} />
						) : (
							<TranscriptText entry={row} />
						)
					}
				</For>
			</box>
		</box>
	);
}
