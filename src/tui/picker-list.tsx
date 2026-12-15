import type { MouseEvent } from "@opentui/core";
import { type JSX, useTerminalDimensions } from "@opentui/solid";
import { batch, Index, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import type { Shortcut } from "./keys.js";
import { Spans } from "./rich-text.js";
import { COLORS, span, type Span } from "./style.js";

type Candidate = {
	key?: string;
	label: string;
	annotation?: string;
	suffix?: string;
	group?: object;
	heading?: string;
};

function clip(text: string, width: number): string {
	if (width <= 0) return "";
	if (stringWidth(text) <= width) return text;
	let result = "";
	for (const { segment } of new Intl.Segmenter().segment(text)) {
		const size = stringWidth(segment);
		if (size >= width) break;
		result += segment;
		width -= size;
	}
	return result + "…";
}

export type PickerViewProps = { zIndex?: number };

export function PickerList(
	props: PickerViewProps & {
		visible: boolean;
		color?: "blue" | "yellow" | "faint";
		children: JSX.Element;
	},
) {
	return (
		<box
			visible={props.visible}
			zIndex={props.zIndex ?? 0}
			flexDirection="column"
			flexShrink={0}
			border={["top"]}
			borderColor={COLORS[props.color ?? "blue"]}
			paddingLeft={1}
			onMouseDown={event => event.preventDefault()}
		>
			<Show when={props.visible}>{props.children}</Show>
		</box>
	);
}

export function PickerLine(props: { spans: readonly Span[]; onPick?: (event: MouseEvent) => void }) {
	return (
		<text height={1} wrapMode="none" onMouseDown={event => props.onPick?.(event)}>
			<Spans spans={props.spans} />
		</text>
	);
}

export function PickerTitle(props: { title: string; index: number; length: number; alignCountInWidth?: number }) {
	const parts = () => {
		const count = `${props.length ? props.index + 1 : 0}/${props.length}`;
		if (props.alignCountInWidth === undefined)
			return [span(props.title, "text", { bold: true }), span("  " + count, "dim")];
		const room = props.alignCountInWidth - count.length;
		const label = clip(props.title, room - 1);
		return [span(label, "cyan"), span(" ".repeat(Math.max(0, room - stringWidth(label))) + count, "dim")];
	};
	return <PickerLine spans={parts()} />;
}

function visibleRows(rows: readonly Candidate[], index: number, budget: number, width: number) {
	if (!rows.length) return [];
	// Headers take screen space but never a selection index. Repeat the first visible group's header.
	let first = index;
	let end = first + 1;
	let used = rows[first]?.group ? 2 : 1;
	while (used < budget && end - first < 10 && (first > 0 || end < rows.length)) {
		const above = first > 0 && (end === rows.length || index - first < end - index);
		const boundary = above ? first : end;
		const cost = rows[boundary - 1]?.group !== rows[boundary]?.group ? 2 : 1;
		if (used + cost > budget) break;
		used += cost;
		if (above) first--;
		else end++;
	}

	// Measure the full list so scrolling never moves a column.
	let keyWidth = 0;
	let labelWidth = 0;
	let annotationWidth = 0;
	for (const row of rows) {
		if (row.key) keyWidth = Math.max(keyWidth, stringWidth(row.key));
		if (row.key || row.annotation) labelWidth = Math.max(labelWidth, stringWidth(row.label));
		if (row.annotation) annotationWidth = Math.max(annotationWidth, stringWidth(row.annotation));
	}
	const gap = width >= 2 + keyWidth + 2 + labelWidth ? 2 : 1;
	const available = width - 2 - (keyWidth ? keyWidth + gap : 0);
	const annotate = available >= labelWidth + 2 + annotationWidth;
	const lines: { parts: Span[]; index?: number }[] = [];
	for (let i = first; i < end; i++) {
		const row = rows[i]!;
		if (row.heading && (i === first || rows[i - 1]?.group !== row.group)) {
			lines.push({ parts: [span(row.heading, "cyan", { bold: true })] });
		}
		const selected = i === index;
		const parts = [span(selected ? "> " : "  ", "blue")];
		if (keyWidth) {
			const key = row.key ?? "";
			parts.push(span(key + " ".repeat(keyWidth - stringWidth(key) + gap), "blue", { bold: selected }));
		}
		const label = keyWidth ? clip(row.label, available) : row.label;
		parts.push(span(label, selected ? "blue" : "text", { bold: selected }));
		if (annotate && row.annotation) {
			parts.push(span(" ".repeat(labelWidth - stringWidth(row.label) + 2) + row.annotation, "dim"));
		}
		if (row.suffix) parts.push(span(row.suffix, "dim"));
		lines.push({ parts, index: i });
	}
	return lines;
}

export function PickerRows(props: {
	rows: readonly Candidate[];
	index: number;
	budget: number;
	width: number;
	onPick: (index: number) => void;
}) {
	return (
		<Index each={visibleRows(props.rows, props.index, props.budget, props.width)}>
			{row => (
				<PickerLine
					spans={row().parts}
					onPick={() => {
						const index = row().index;
						if (index !== undefined) props.onPick(index);
					}}
				/>
			)}
		</Index>
	);
}

export function PickerFooter(props: { width: number; effort?: boolean; compact?: boolean }) {
	const parts = () => {
		const width = props.width;
		if (props.compact && width < 33) return [span(width >= 13 ? "↑/↓ enter esc" : "↑↓ ↵ esc", "blue")];
		const hints = width >= 78 ? [span("Keyboard: ", "text", { bold: true })] : [];
		const key = (name: string, action: string) => hints.push(span(name, "blue"), span(" " + action + "  ", "dim"));
		key("↑/↓", width >= 65 ? "Navigate" : "Move");
		if (props.effort) key("←/→", "Effort");
		key("enter", "Select");
		key("esc", "Close");
		return hints;
	};
	return <PickerLine spans={parts()} />;
}

type WhichKeyRow = { key: string; label: string; annotation?: string };

/** Non-focusing prefix help. Keyboard and mouse selections go back through the same resolver. */
export class WhichKey {
	#state = createMutable({ title: "", rows: [] as readonly WhichKeyRow[], index: 0 });

	#pick: (key: string) => void;

	constructor(pick: (key: string) => void) {
		this.#pick = pick;
	}

	get visible(): boolean {
		return this.#state.rows.length > 0;
	}

	show(title: string, rows: readonly WhichKeyRow[], index: number): void {
		batch(() => {
			this.#state.title = title;
			this.#state.rows = rows;
			this.#state.index = Math.max(0, Math.min(index, rows.length - 1));
		});
	}

	close(): void {
		this.#state.rows = [];
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		const width = () => Math.max(0, dimensions().width - 1);
		return (
			<PickerList visible={this.visible} zIndex={props.zIndex ?? 0}>
				<PickerTitle
					title={this.#state.title}
					index={this.#state.index}
					length={this.#state.rows.length}
					alignCountInWidth={width()}
				/>
				<PickerRows
					rows={this.#state.rows}
					index={this.#state.index}
					budget={Math.max(1, dimensions().height - 10)}
					width={width()}
					onPick={index => this.#pick(this.#state.rows[index]!.key)}
				/>
				<PickerFooter width={width()} compact />
			</PickerList>
		);
	};
}

/** Clicks fill the composer. Only submitting the composer answers the request. */
export class ApprovalPicker {
	#state = createMutable({ visible: false, title: "", detail: "" });

	#pick: (answer: "y" | "n") => void;

	constructor(pick: (answer: "y" | "n") => void) {
		this.#pick = pick;
	}

	show(title: string, detail = ""): void {
		batch(() => {
			this.#state.title = title.replace(/[\r\n\t]+/g, " ");
			this.#state.detail = detail.replace(/[\r\n\t]+/g, " ");
			this.#state.visible = true;
		});
	}

	/** Swallow navigation intended for the underlying menu without choosing an answer. */
	key(input: Shortcut): boolean {
		return (
			this.#state.visible &&
			!input.ctrl &&
			!input.meta &&
			!input.shift &&
			(input.name === "up" || input.name === "down")
		);
	}

	close(): void {
		this.#state.visible = false;
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		const width = () => dimensions().width - 1;
		return (
			<PickerList visible={this.#state.visible} zIndex={props.zIndex ?? 0} color="yellow">
				<PickerLine
					spans={[
						span(clip((width() >= 24 ? "Approve?  " : "") + this.#state.title, width()), "yellow", { bold: true }),
					]}
				/>
				<Show when={this.#state.detail}>
					<PickerLine spans={[span(clip(this.#state.detail, width()), "dim")]} />
				</Show>
				<PickerLine spans={[span("y", "blue"), span(clip("  Allow", width() - 1))]} onPick={() => this.#pick("y")} />
				<PickerLine spans={[span("n", "blue"), span(clip("  Deny", width() - 1))]} onPick={() => this.#pick("n")} />
				<PickerLine spans={[span(clip(width() >= 16 ? "Enter to confirm" : "Enter", width()), "dim")]} />
			</PickerList>
		);
	};
}
