import type { MouseEvent } from "@opentui/core";
import { type JSX, useTerminalDimensions } from "@opentui/solid";
import { batch, createMemo, createSignal, For, Index, onCleanup, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import type { Fiber } from "effect";
import type { Shortcut } from "./keys.ts";
import { displaySafe } from "../attachments.ts";
import { Effect } from "../effect.ts";
import { COLORS, type ColorName } from "./style.ts";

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

export type PickerViewProps = { zIndex?: number | undefined; dimensions?: ReturnType<typeof useTerminalDimensions> };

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

export function PickerLine(props: { children: JSX.Element; color?: ColorName; onPick?: (event: MouseEvent) => void }) {
	return (
		<text height={1} wrapMode="none" fg={COLORS[props.color ?? "text"]} onMouseDown={event => props.onPick?.(event)}>
			{props.children}
		</text>
	);
}

export function PickerTitle(props: {
	title: string;
	index: number;
	length: number;
	alignCountInWidth?: number;
	detail?: string;
}) {
	const aligned = () => props.alignCountInWidth !== undefined;
	const count = () => `${props.length ? props.index + 1 : 0}/${props.length}`;
	const room = () => (props.alignCountInWidth ?? 0) - count().length;
	const label = () => (aligned() ? clip(props.title, room() - 1) : props.title);
	const gap = () => (aligned() ? Math.max(0, room() - stringWidth(label())) : 2);
	return (
		<PickerLine>
			<span style={{ bold: !aligned(), fg: aligned() ? COLORS.cyan : COLORS.text }}>{label()}</span>
			<span style={{ fg: COLORS.dim }}>{" ".repeat(gap()) + count() + (props.detail ?? "")}</span>
		</PickerLine>
	);
}

export function PickerSearch(props: { focused?: boolean | undefined; onInput: (value: string) => void }) {
	return (
		<box flexDirection="row" height={1}>
			<PickerLine>{"  Search: "}</PickerLine>
			<input
				flexGrow={1}
				focused={props.focused ?? true}
				textColor={COLORS.text}
				cursorColor={COLORS.blue}
				onInput={props.onInput}
			/>
		</box>
	);
}

export function firstVisible(length: number, index: number, budget: number) {
	return Math.max(0, Math.min(length - budget, index - Math.floor(budget / 2)));
}

export function movePicker(name: string, index: number, length: number) {
	if (name === "up" || name === "down") return length ? (index + length + (name === "up" ? -1 : 1)) % length : index;
	if (name === "pageup" || name === "pagedown")
		return Math.max(0, Math.min(length - 1, index + (name === "pageup" ? -8 : 8)));
	return undefined;
}

// History and lineage sanitize long titles before clipping them to the remaining cells.
export function clipTitle(text: string, width: number): string {
	const safe = displaySafe(text, 400);
	if (stringWidth(safe) <= width) return safe;
	let out = "";
	for (const ch of safe) {
		if (stringWidth(out + ch) > width - 1) break;
		out += ch;
	}
	return out + "…";
}

export type PickerMessage = { text: string; color: "yellow" | "red" | "dim" };
export type PickerField = [text: string, color?: ColorName];

export function fieldWidth(fields: PickerField[]) {
	return fields.reduce((width, [text]) => width + 3 + stringWidth(text), 0);
}

export function PickerFields(props: { fields: PickerField[] }) {
	return (
		<For each={props.fields}>
			{([text, color]) => (
				<>
					<span style={{ fg: COLORS.faint }}>{" · "}</span>
					<span style={{ fg: COLORS[color ?? "dim"] }}>{text}</span>
				</>
			)}
		</For>
	);
}

/** Shared lifecycle and navigation for browsers with a cancellable action. */
export abstract class BrowserPicker<Row, Result, Busy> {
	#running: Fiber.Fiber<void> | undefined;
	protected state = createMutable({ active: false, index: 0, message: undefined as PickerMessage | undefined });
	protected busy = createSignal<Busy>();
	abstract get rows(): readonly Row[];
	protected abstract pick(row: Row): void;
	protected abstract navigate(key: Shortcut, rows: readonly Row[]): void;

	protected constructor(
		private done: (result?: Result) => void,
		private cancelled?: Result,
	) {}

	get active() {
		return this.state.active;
	}

	get index() {
		return this.state.index;
	}

	protected begin(initialize: () => number): void {
		batch(() => {
			this.state.index = Math.max(0, initialize());
			this.state.message = undefined;
			this.busy[1](undefined);
			this.state.active = true;
		});
	}

	/** Run `effect` until it ends, another one replaces it, or the picker closes. */
	protected run(effect: Effect.Effect<void>): void {
		this.#running?.interruptUnsafe();
		this.#running = Effect.runFork(effect);
	}

	close(result?: Result): void {
		this.#running?.interruptUnsafe();
		this.busy[1](undefined);
		if (!this.active) return;
		this.state.active = false;
		this.done(result);
	}

	key(key: Shortcut) {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close(this.cancelled);
		if (this.busy[0]()) return;
		const rows = this.rows;
		const next = movePicker(name, this.index, rows.length);
		if (next !== undefined) {
			this.state.index = next;
			this.state.message = undefined;
		} else if (name === "return" || name === "enter") {
			const row = rows[this.index];
			if (row) this.pick(row);
		} else this.navigate(key, rows);
	}

	protected panel(props: PickerViewProps) {
		const dimensions = props.dimensions ?? useTerminalDimensions();
		const rows = createMemo(() => this.rows);
		onCleanup(() => {
			this.#running?.interruptUnsafe();
			this.state.active = false;
		});
		return { dimensions, rows, width: () => Math.max(20, dimensions().width - 2) };
	}
}

/** A centered list with an optional message and a cancellable action in progress. */
export function BrowserRows<T>(props: {
	rows: readonly T[];
	state: { index: number; message: PickerMessage | undefined };
	budget: number;
	busy: string;
	empty: string;
	hint?: string;
	action: string;
	shortcut?: Hint | undefined;
	primaryOnly?: boolean;
	pick: (row: T) => void;
	render: (row: T, selected: boolean) => JSX.Element;
}) {
	const first = () => firstVisible(props.rows.length, props.state.index, props.budget);
	const message = () => (props.state.message ? displaySafe(props.state.message.text, 300) : props.hint);
	return (
		<>
			<Show when={props.busy}>
				<PickerLine color="yellow">
					{props.busy}
					<span style={{ fg: COLORS.dim }}>{"  Esc cancel"}</span>
				</PickerLine>
			</Show>
			<Show when={!props.busy}>
				<Show when={message() || props.state.message}>
					<PickerLine color={props.state.message?.color ?? "dim"}>{message()}</PickerLine>
				</Show>
				<Index each={props.rows.slice(first(), first() + props.budget)}>
					{(row, offset) => {
						const index = () => first() + offset;
						const selected = () => index() === props.state.index;
						const pick = (event: MouseEvent) => {
							if (props.primaryOnly && event.button !== 0) return;
							const chosen = row();
							props.state.index = index();
							props.pick(chosen);
						};
						return (
							<PickerLine onPick={pick}>
								<span style={{ fg: COLORS.blue }}>{selected() ? "› " : "  "}</span>
								{props.render(row(), selected())}
							</PickerLine>
						);
					}}
				</Index>
				<Show when={props.empty}>
					<PickerLine color="dim">{props.empty}</PickerLine>
				</Show>
				<PickerHints keys={[["↑↓", "move"], props.shortcut, ["enter", props.action], ["esc", "close"]]} />
			</Show>
		</>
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

type Hint = [key: string, action: string];

function PickerHints(props: { keys: (Hint | undefined)[]; keyboard?: boolean }) {
	return (
		<PickerLine>
			<Show when={props.keyboard}>
				<b>{"Keyboard: "}</b>
			</Show>
			<For each={props.keys.filter(hint => hint !== undefined)}>
				{([key, action]) => (
					<>
						<span style={{ fg: COLORS.blue }}>{key}</span>
						<span style={{ fg: COLORS.dim }}>{` ${action}  `}</span>
					</>
				)}
			</For>
		</PickerLine>
	);
}

export function PickerFooter(props: { width: number; effort?: boolean; compact?: boolean }) {
	const wide = () => props.width >= 65;
	return (
		<Show
			when={!props.compact || props.width >= 33}
			fallback={<PickerLine color="blue">{props.width >= 13 ? "↑/↓ enter esc" : "↑↓ ↵ esc"}</PickerLine>}
		>
			<PickerHints
				keyboard={props.width >= 78}
				keys={[
					["↑/↓", wide() ? "Navigate" : "Move"],
					props.effort ? [wide() ? "←/→ Ctrl-B/F" : "←/→", "Effort"] : undefined,
					["enter", "Select"],
					["esc", "Close"],
				]}
			/>
		</Show>
	);
}

type WhichKeyRow = { key: string; label: string; annotation?: string };

/** Non-focusing prefix help. Keyboard and mouse selections go back through the same resolver. */
export class WhichKey {
	#state = createSignal({ title: "", rows: [] as readonly WhichKeyRow[], index: 0 });

	constructor(private readonly pick: (key: string) => void) {}

	get visible(): boolean {
		return this.#state[0]().rows.length > 0;
	}

	show(title: string, rows: readonly WhichKeyRow[], index: number): void {
		this.#state[1]({ title, rows, index: Math.max(0, Math.min(index, rows.length - 1)) });
	}

	close(): void {
		this.show("", [], 0);
	}

	readonly View = (props: PickerViewProps) => {
		const [state] = this.#state;
		const dimensions = props.dimensions ?? useTerminalDimensions();
		const width = () => Math.max(0, dimensions().width - 1);
		return (
			<PickerList visible={this.visible} zIndex={props.zIndex}>
				<PickerTitle
					title={state().title}
					index={state().index}
					length={state().rows.length}
					alignCountInWidth={width()}
				/>
				<PickerRows
					rows={state().rows}
					index={state().index}
					budget={Math.max(1, dimensions().height - 10)}
					width={width()}
					onPick={index => this.pick(state().rows[index]!.key)}
				/>
				<PickerFooter width={width()} compact />
			</PickerList>
		);
	};
}

/** Clicks fill the composer. Only submitting the composer answers the request. */
export class ApprovalPicker {
	#state = createSignal<{ title: string; detail: string }>();

	constructor(private readonly pick: (answer: "y" | "n") => void) {}

	show(title: string, detail = ""): void {
		const clean = (line: string) => line.replace(/[\r\n\t]+/g, " ");
		this.#state[1]({ title: clean(title), detail: clean(detail) });
	}

	/** Swallow navigation intended for the underlying menu without choosing an answer. */
	key({ name, ctrl, meta, shift }: Shortcut): boolean {
		return !!this.#state[0]() && !ctrl && !meta && !shift && (name === "up" || name === "down");
	}

	close(): void {
		this.#state[1](undefined);
	}

	readonly View = (props: PickerViewProps) => {
		const [state] = this.#state;
		const dimensions = props.dimensions ?? useTerminalDimensions();
		const width = () => dimensions().width - 1;
		return (
			<PickerList visible={!!state()} zIndex={props.zIndex} color="yellow">
				<PickerLine>
					<span style={{ fg: COLORS.yellow, bold: true }}>
						{clip((width() >= 24 ? "Approve?  " : "") + (state()?.title ?? ""), width())}
					</span>
				</PickerLine>
				<Show when={state()?.detail}>
					<PickerLine color="dim">{clip(state()?.detail ?? "", width())}</PickerLine>
				</Show>
				<PickerLine onPick={() => this.pick("y")}>
					<span style={{ fg: COLORS.blue }}>y</span>
					{clip("  Allow", width() - 1)}
				</PickerLine>
				<PickerLine onPick={() => this.pick("n")}>
					<span style={{ fg: COLORS.blue }}>n</span>
					{clip("  Deny", width() - 1)}
				</PickerLine>
				<PickerLine color="dim">{clip(width() >= 16 ? "Enter to confirm" : "Enter", width())}</PickerLine>
			</PickerList>
		);
	};
}
