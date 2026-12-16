import type { KeyEvent } from "@opentui/core";
import { type JSX, useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, Index, Show, untrack } from "solid-js";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.ts";
import { fuzzyMatch } from "./commands.tsx";
import type { TranscriptView } from "./groups.tsx";
import { shortcut } from "./keys.ts";
import type { PickEntry } from "./pick-types.ts";
import { clipTitle, firstVisible, movePicker, PickerLine, PickerList } from "./picker-list.tsx";
import { COLORS } from "./style.ts";

interface Row {
	entry?: PickEntry;
	text: string;
	positions: number[];
}

function results(entries: PickEntry[], query: string, expanded: boolean | undefined) {
	// Stable sort keeps newer entries first on ties. Show searchable aliases only when needed.
	const matches = entries
		.slice()
		.reverse()
		.flatMap(entry => {
			let text = entry.label + (entry.detail ? "  " + entry.detail : "");
			let match = fuzzyMatch(query, text);
			if (!match && entry.keywords) {
				text = entry.label + "  " + entry.keywords;
				match = fuzzyMatch(query, text);
			}
			return match ? [{ entry, text, ...match }] : [];
		})
		.sort((a, b) => b.score - a.score);
	const tools = matches.filter(row => row.entry.tool);
	const rows: Row[] = matches.filter(row => !row.entry.tool);
	const group = matches.findIndex(row => row.entry.tool);
	const onlyTools = !!query && !rows.length && tools.length > 0;
	const open = expanded ?? onlyTools;
	if (group >= 0) {
		rows.splice(
			group,
			0,
			{ text: (open ? "▾" : "▸") + " Tools (" + tools.length + ")", positions: [] },
			...(open ? tools : []),
		);
	}
	return { query, rows, group, open, index: onlyTools && open ? 1 : 0 };
}

// fuzzyMatch reports UTF-16 offsets. Keep whole characters together and draw one span per run.
function runs(row: Row, width: number) {
	if (!row.positions.length) return [{ text: row.text, matched: false }];
	const marked = new Set(row.positions);
	const parts: { text: string; matched: boolean }[] = [];
	let offset = 0;
	for (const ch of row.text) {
		const matched = marked.has(offset);
		const last = parts.at(-1);
		if (last?.matched === matched) last.text += ch;
		else parts.push({ text: ch, matched });
		offset += ch.length;
	}
	// Shorten intervening text before a late match falls outside the terminal.
	const before = parts.at(-1)?.matched ? parts : parts.slice(0, -1);
	let excess = stringWidth(before.map(part => part.text).join("")) - width;
	for (const part of before) {
		if (excess <= 0) break;
		if (part.matched) continue;
		const size = stringWidth(part.text);
		part.text = clipTitle(part.text, Math.max(1, size - excess));
		excess -= size - stringWidth(part.text);
	}
	return parts;
}

export class Picker {
	readonly #session;
	#closed = false;
	#expanded: boolean | undefined;
	readonly #state;

	constructor(
		transcript: TranscriptView,
		private readonly onClose: () => void,
	) {
		this.#session = transcript.beginPick();
		const initial = results(this.#session.entries(), "", undefined);
		this.#state = createSignal(initial);
		this.#preview(initial.rows[initial.index]);
	}

	#preview(row: Row | undefined) {
		// The synthetic group has no location. Keep the last preview while on it.
		if (!row || row.entry) this.#session.preview(row?.entry);
	}

	#close(confirm: boolean) {
		if (this.#closed) return;
		this.#closed = true;
		try {
			this.#session.finish(confirm);
		} finally {
			this.onClose();
		}
	}

	cancel(): void {
		this.#close(false);
	}

	#update(next: ReturnType<typeof results>) {
		this.#state[1](next);
		this.#preview(next.rows[next.index]);
	}

	refresh(): void {
		if (this.#closed) return;
		const { query, rows, index } = untrack(this.#state[0]);
		const selected = rows[index];
		// A new non-tool match must not hide the selected tool in an auto-expanded group.
		const next = results(this.#session.entries(), query, selected?.entry?.tool || this.#expanded);
		const kept = selected ? next.rows.findIndex(row => row.entry?.item === selected.entry?.item) : -1;
		if (kept >= 0) next.index = kept;
		this.#update(next);
	}

	#edit(query: string) {
		if (this.#closed || query === this.#state[0]().query) return;
		this.#expanded = undefined;
		this.#update(results(this.#session.entries(), query, undefined));
	}

	paste(text: string): void {
		this.#edit(this.#state[0]().query + displaySafe(text.replace(/\s+/g, " "), text.length));
	}

	#move(index: number) {
		const state = this.#state[0]();
		if (this.#closed || !state.rows[index]) return;
		this.#update({ ...state, index });
	}

	#expand(open: boolean) {
		const { query, index, group, rows } = this.#state[0]();
		if (this.#closed || group < 0 || (index !== group && !rows[index]?.entry?.tool)) return;
		if (open && index !== group) return;
		this.#expanded = open;
		const next = results(this.#session.entries(), query, open);
		next.index = next.group + (open ? 1 : 0);
		this.#update(next);
	}

	#pick(index: number, click = false) {
		const state = this.#state[0]();
		const row = state.rows[index];
		if (this.#closed || !row) return;
		if (state.index !== index) this.#move(index);
		if (row.entry) this.#close(true);
		else this.#expand(!click || !state.open);
	}

	handle(key: KeyEvent): void {
		if (this.#closed) return;
		const { name, ctrl, meta, sequence } = shortcut(key);
		const { index, rows, query } = this.#state[0]();
		if (name === "escape" || (ctrl && (name === "g" || name === "c"))) return this.cancel();
		const next = movePicker(name, index, rows.length);
		if (next !== undefined) return this.#move(next);
		if (name === "return" || name === "enter" || name === "kpenter") return this.#pick(index);
		if (name === "left" || name === "right") return this.#expand(name === "right");
		if (ctrl && name === "u") return this.#edit("");
		if (ctrl && name === "w") return this.#edit(query.replace(/\S+\s*$/, ""));
		if (name === "backspace" || (ctrl && name === "h")) return this.#edit(query.replace(/.$/u, ""));
		if (!ctrl && !meta && sequence && !/\p{Cc}/u.test(sequence)) this.#edit(query + sequence);
	}

	render(): JSX.Element {
		const [state] = this.#state;
		const dimensions = useTerminalDimensions();
		const budget = () => Math.max(1, Math.min(8, dimensions().height - 10));
		const first = () => firstVisible(state().rows.length, state().index, budget());
		return (
			<PickerList visible={true} zIndex={2}>
				<PickerLine>
					<span style={{ fg: COLORS.blue, bold: true }}>{"Pick  "}</span>
					{state().query}
					<span style={{ fg: COLORS.cyan }}>{"▏"}</span>
					<span style={{ fg: COLORS.dim }}>
						{"  " + (state().rows.length ? state().index + 1 : 0) + "/" + state().rows.length}
					</span>
				</PickerLine>
				<Show when={!state().rows.length}>
					<PickerLine color="dim">No matches</PickerLine>
				</Show>
				<box
					onMouseScroll={event => {
						const direction = event.scroll?.direction;
						if (direction === "up") this.#move(state().index - 1);
						if (direction === "down") this.#move(state().index + 1);
					}}
				>
					<Index each={state().rows.slice(first(), first() + budget())}>
						{(row, offset) => {
							const index = () => first() + offset;
							const selected = () => index() === state().index;
							return (
								<PickerLine
									onPick={event => {
										if (event.button === 0) this.#pick(index(), true);
									}}
								>
									<span style={{ fg: COLORS.blue }}>
										{(selected() ? "› " : "  ") + (row().entry?.tool ? "  " : "")}
									</span>
									<For each={runs(row(), dimensions().width - (row().entry?.tool ? 5 : 3))}>
										{part => (
											<span
												style={{
													fg: part.matched ? COLORS.cyan : selected() ? COLORS.blue : COLORS.text,
													bold: part.matched || selected(),
												}}
											>
												{part.text}
											</span>
										)}
									</For>
								</PickerLine>
							);
						}}
					</Index>
				</box>
				<PickerLine color="dim">{"↑↓ move  ←→ tools  enter select  esc cancel"}</PickerLine>
			</PickerList>
		);
	}
}
