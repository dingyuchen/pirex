import type { MouseEvent } from "@opentui/core";
import { type JSX, useTerminalDimensions } from "@opentui/solid";
import { batch, createMemo, Index, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import type { Shortcut } from "./keys.ts";
import { COLORS } from "./style.ts";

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

export function PickerLine(props: { children: JSX.Element; onPick?: (event: MouseEvent) => void }) {
	return (
		<text height={1} wrapMode="none" fg={COLORS.text} onMouseDown={event => props.onPick?.(event)}>
			{props.children}
		</text>
	);
}

export function PickerTitle(props: { title: string; index: number; length: number; alignCountInWidth?: number }) {
	const count = () => `${props.length ? props.index + 1 : 0}/${props.length}`;
	const room = () => (props.alignCountInWidth ?? 0) - count().length;
	const label = () => clip(props.title, room() - 1);
	return (
		<PickerLine>
			<Show
				when={props.alignCountInWidth !== undefined}
				fallback={
					<>
						<span style={{ bold: true }}>{props.title}</span>
						<span style={{ fg: COLORS.dim }}>{"  " + count()}</span>
					</>
				}
			>
				<span style={{ fg: COLORS.cyan }}>{label()}</span>
				<span style={{ fg: COLORS.dim }}>{" ".repeat(Math.max(0, room() - stringWidth(label()))) + count()}</span>
			</Show>
		</PickerLine>
	);
}

function visibleRange(rows: readonly Candidate[], index: number, budget: number) {
	if (!rows.length) return { first: 0, end: 0 };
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
	return { first, end };
}

export function PickerRows(props: {
	rows: readonly Candidate[];
	index: number;
	budget: number;
	width: number;
	onPick: (index: number) => void;
}) {
	const range = createMemo(() => visibleRange(props.rows, props.index, props.budget));
	const columns = createMemo(() => {
		// Measure the full list so scrolling never moves a column.
		let keyWidth = 0;
		let labelWidth = 0;
		let annotationWidth = 0;
		for (const row of props.rows) {
			if (row.key) keyWidth = Math.max(keyWidth, stringWidth(row.key));
			if (row.key || row.annotation) labelWidth = Math.max(labelWidth, stringWidth(row.label));
			if (row.annotation) annotationWidth = Math.max(annotationWidth, stringWidth(row.annotation));
		}
		const gap = props.width >= 2 + keyWidth + 2 + labelWidth ? 2 : 1;
		const available = props.width - 2 - (keyWidth ? keyWidth + gap : 0);
		return { keyWidth, labelWidth, gap, available, annotate: available >= labelWidth + 2 + annotationWidth };
	});
	return (
		<Index each={props.rows.slice(range().first, range().end)}>
			{(row, offset) => {
				const index = () => range().first + offset;
				const selected = () => index() === props.index;
				const key = () => row().key ?? "";
				return (
					<>
						<Show when={row().heading && (offset === 0 || props.rows[index() - 1]?.group !== row().group)}>
							<PickerLine>
								<span style={{ fg: COLORS.cyan, bold: true }}>{row().heading}</span>
							</PickerLine>
						</Show>
						<PickerLine onPick={() => props.onPick(index())}>
							<span style={{ fg: COLORS.blue }}>{selected() ? "> " : "  "}</span>
							<Show when={columns().keyWidth > 0}>
								<span style={{ fg: COLORS.blue, bold: selected() }}>
									{key() + " ".repeat(columns().keyWidth - stringWidth(key()) + columns().gap)}
								</span>
							</Show>
							<span style={{ fg: selected() ? COLORS.blue : COLORS.text, bold: selected() }}>
								{columns().keyWidth ? clip(row().label, columns().available) : row().label}
							</span>
							<Show when={columns().annotate && row().annotation}>
								<span style={{ fg: COLORS.dim }}>
									{" ".repeat(columns().labelWidth - stringWidth(row().label) + 2) + row().annotation}
								</span>
							</Show>
							<Show when={row().suffix}>
								<span style={{ fg: COLORS.dim }}>{row().suffix}</span>
							</Show>
						</PickerLine>
					</>
				);
			}}
		</Index>
	);
}

export function PickerFooter(props: { width: number; effort?: boolean; compact?: boolean }) {
	return (
		<PickerLine>
			<Show
				when={props.compact && props.width < 33}
				fallback={
					<>
						<Show when={props.width >= 78}>
							<span style={{ bold: true }}>{"Keyboard: "}</span>
						</Show>
						<span style={{ fg: COLORS.blue }}>↑/↓</span>
						<span style={{ fg: COLORS.dim }}>{props.width >= 65 ? " Navigate  " : " Move  "}</span>
						<Show when={props.effort}>
							<span style={{ fg: COLORS.blue }}>{props.width >= 65 ? "←/→ Ctrl-B/F" : "←/→"}</span>
							<span style={{ fg: COLORS.dim }}>{" Effort  "}</span>
						</Show>
						<span style={{ fg: COLORS.blue }}>enter</span>
						<span style={{ fg: COLORS.dim }}>{" Select  "}</span>
						<span style={{ fg: COLORS.blue }}>esc</span>
						<span style={{ fg: COLORS.dim }}>{" Close  "}</span>
					</>
				}
			>
				<span style={{ fg: COLORS.blue }}>{props.width >= 13 ? "↑/↓ enter esc" : "↑↓ ↵ esc"}</span>
			</Show>
		</PickerLine>
	);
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
				<PickerLine>
					<span style={{ fg: COLORS.yellow, bold: true }}>
						{clip((width() >= 24 ? "Approve?  " : "") + this.#state.title, width())}
					</span>
				</PickerLine>
				<Show when={this.#state.detail}>
					<PickerLine>
						<span style={{ fg: COLORS.dim }}>{clip(this.#state.detail, width())}</span>
					</PickerLine>
				</Show>
				<PickerLine onPick={() => this.#pick("y")}>
					<span style={{ fg: COLORS.blue }}>y</span>
					{clip("  Allow", width() - 1)}
				</PickerLine>
				<PickerLine onPick={() => this.#pick("n")}>
					<span style={{ fg: COLORS.blue }}>n</span>
					{clip("  Deny", width() - 1)}
				</PickerLine>
				<PickerLine>
					<span style={{ fg: COLORS.dim }}>{clip(width() >= 16 ? "Enter to confirm" : "Enter", width())}</span>
				</PickerLine>
			</PickerList>
		);
	};
}
