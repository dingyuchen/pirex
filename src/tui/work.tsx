import type { TextRenderable } from "@opentui/core";
import { createMemo, createSignal, For } from "solid-js";
import stringWidth from "string-width";
import { linksIn, type TranscriptLink } from "./links.js";
import { clean, Markdown, type RenderedMarkdown, type RenderMarkdownOptions } from "./markdown.js";
import { Spans } from "./rich-text.js";
import { span, type Span } from "./style.js";
import { DisclosureLabel, DisclosureState, ToolGroup, ToolGroupRows } from "./tools.js";

export type TextEntry = {
	readonly kind: "text";
	readonly spans: readonly Span[];
	readonly fullWidth?: boolean;
	readonly cells?: number;
	readonly linked?: boolean;
	items?: TranscriptLink[];
};

export function TranscriptText(props: { entry: TextEntry; right?: boolean; width?: number }) {
	const entry = props.entry;
	const [focus, setFocus] = createSignal<Span["destination"]>();
	return (
		<text
			ref={node => {
				if (entry.linked) entry.items = linksIn(node, entry.spans, setFocus);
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
			<Spans spans={entry.spans} focus={focus()} />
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
		this.#rows[1](rows => [...rows, { kind: "text", spans: [span("∴ " + safe, "faint", { italic: true })] }]);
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

function workLabel(work: WorkGroup, width: number): Span[] {
	const { calls, running, failed, failure, thoughts, updates } = work.status;
	const row = [
		span(work.expanded ? "▾ " : "▸ ", "dim"),
		failed ? span("✗ ", "red") : span(work.live ? "⚙ " : "✓ ", "dim"),
		span(work.live ? "Working" : "Work", "dim"),
	];
	const count = (n: number, noun: string) => span(` · ${n} ${noun}${n === 1 ? "" : "s"}`, "dim");
	if (calls) row.push(count(calls, "call"));
	if (failed) row.push(span(` · ${failed} failed`, "red"));
	if (work.live && running) row.push(span(` · ${running} running`, "dim"));
	let remaining = width - stringWidth(row.map(s => s.text).join(""));
	if (failure && stringWidth(failure) + 3 <= remaining) {
		row.push(span(` (${failure})`, "red"));
		remaining -= stringWidth(failure) + 3;
	}
	for (const [n, noun] of [
		[updates, "update"],
		[thoughts, "thought"],
	] as const) {
		if (!n) continue;
		const part = count(n, noun);
		remaining -= stringWidth(part.text);
		if (remaining < 0) break;
		row.push(part);
	}
	return row;
}

export function WorkGroupRows(props: { work: WorkGroup; width: number }) {
	const work = props.work;
	const width = () => Math.max(1, props.width - 2);
	const label = createMemo(() => workLabel(work, props.width));
	return (
		<box ref={node => (work.node = node)} flexDirection="column" flexShrink={0}>
			<text
				ref={node => (work.scrollTarget = node)}
				height={1}
				wrapMode="none"
				flexShrink={0}
				onMouseDown={() => work.toggle()}
			>
				<DisclosureLabel spans={label()} selected={work.selected} />
			</text>
			<text height={1} wrapMode="none" flexShrink={0} visible={work.live && !work.expanded}>
				<Spans spans={[span("  " + preview(work.preview, props.width - 2), "dim")]} />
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
