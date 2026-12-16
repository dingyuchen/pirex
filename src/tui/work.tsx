import type { TextRenderable } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { createMemo, createSignal, For, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { clean, Markdown, type RenderedMarkdown, type RenderMarkdownOptions } from "./markdown.tsx";
import { COLORS } from "./style.ts";
import { DisclosureLabel, DisclosureState, ToolGroup, ToolGroupRows } from "./tools.tsx";

export type TextEntry = {
	readonly kind: "text";
	readonly cells?: number | undefined;
	readonly render: () => JSX.Element;
};

export function TranscriptText(props: { entry: TextEntry; width?: number }) {
	const entry = props.entry;
	return (
		<text
			wrapMode="word"
			flexShrink={0}
			alignSelf={entry.cells === undefined ? "auto" : "stretch"}
			textAlign={entry.cells !== undefined && entry.cells <= (props.width ?? 0) ? "right" : "left"}
		>
			{entry.render()}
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
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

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

/** One uninterrupted stretch of agent work, including its nested tool disclosures. */
export class WorkGroup extends DisclosureState {
	readonly name = "work";
	scrollTarget!: TextRenderable;
	readonly rows = createMutable<(TextEntry | MarkdownEntry | ToolGroup)[]>([]);
	readonly status = createMutable({
		calls: 0,
		running: 0,
		failed: 0,
		failure: "",
		thoughts: 0,
		updates: 0,
		live: true,
		thought: "∴ Thinking…",
	});
	get preview(): string {
		const update = this.rows.findLast(row => row instanceof MarkdownEntry);
		return oneLine(update?.rendered?.plainText ?? "") || this.status.thought;
	}

	override expand(open: boolean): void {
		super.expand(open);
		if (!open) this.expandTools(false);
	}

	expandTools(open: boolean): void {
		if (open) this.expand(true);
		for (const row of this.rows) if (row instanceof ToolGroup) row.expandAll(open);
	}

	thought(text: string): void {
		const safe = clean(text);
		this.status.thoughts++;
		this.status.thought = "∴ " + (oneLine(safe) || "Thinking…");
		this.rows.push({
			kind: "text",
			render: () => <span style={{ fg: COLORS.faint, italic: true }}>{`∴ ${safe}`}</span>,
		});
	}

	/** Inferred updates can arrive retroactively, before more recent thoughts or explicit commentary. */
	update(text: string, index = this.rows.length): void {
		this.status.updates++;
		this.rows.splice(index, 0, new MarkdownEntry(text, { dim: true, onChange: this.changed }));
	}

	start(): void {
		this.status.calls++;
		this.status.running++;
	}

	finish(name: string, ok: boolean): void {
		this.status.running--;
		if (!ok) {
			this.status.failed++;
			this.status.failure = oneLine(clean(name));
		}
	}
}

export function TranscriptRows(props: { rows: (TextEntry | MarkdownEntry | ToolGroup)[]; width: number }) {
	const width = () => Math.max(1, props.width - 2);
	return (
		<For each={props.rows}>
			{row => {
				if (row instanceof ToolGroup) return <ToolGroupRows group={row} width={width()} />;
				if (row instanceof MarkdownEntry) return <TranscriptMarkdown entry={row} width={width()} />;
				return <TranscriptText entry={row} />;
			}}
		</For>
	);
}

const count = (n: number, noun: string) => (n ? ` · ${n} ${noun}${n === 1 ? "" : "s"}` : "");

export function WorkGroupRows(props: { work: WorkGroup; width: number }) {
	const work = props.work;
	const { status } = work;

	const mark = () => (status.failed ? "✗ " : status.live ? "⚙ " : "✓ ");
	const title = () => (status.live ? "Working" : "Work") + count(status.calls, "call");
	const failed = () => (status.failed ? ` · ${status.failed} failed` : "");
	const running = () => (status.live && status.running ? ` · ${status.running} running` : "");
	const extra = createMemo(() => {
		const { failure, updates, thoughts } = work.status;
		let remaining = props.width - 2 - stringWidth(mark() + title() + failed() + running());
		const detail = failure ? ` (${failure})` : "";
		const showFailure = stringWidth(detail) <= remaining;
		if (showFailure) remaining -= stringWidth(detail);
		let counts = "";
		for (const label of [count(updates, "update"), count(thoughts, "thought")]) {
			remaining -= stringWidth(label);
			if (remaining < 0) break;
			counts += label;
		}
		return { failure: showFailure ? detail : "", counts };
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
				<DisclosureLabel item={work}>
					<span style={{ fg: !work.state.selected && status.failed ? COLORS.red : undefined }}>{mark()}</span>
					{title()}
					<Show when={status.failed}>
						<span style={{ fg: work.state.selected ? undefined : COLORS.red }}>{failed()}</span>
					</Show>
					{running()}
					<Show when={extra().failure}>
						<span style={{ fg: work.state.selected ? undefined : COLORS.red }}>{extra().failure}</span>
					</Show>
					{extra().counts}
				</DisclosureLabel>
			</text>
			<text height={1} wrapMode="none" flexShrink={0} visible={status.live && !work.state.expanded}>
				<span style={{ fg: COLORS.dim }}>{`  ${preview(work.preview, props.width - 2)}`}</span>
			</text>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={work.state.expanded}>
				<TranscriptRows rows={work.rows} width={props.width} />
			</box>
		</box>
	);
}
