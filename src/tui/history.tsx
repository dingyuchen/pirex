// The `/resume` picker: this workspace's saved threads, most recently active first, filtered as you type. ↑↓ move,
// Enter (or a click) opens the highlighted thread in this pane, Esc closes. It only lists and draws; ChatUI decides
// whether a switch may happen and carries it out.
import { useTerminalDimensions } from "@opentui/solid";
import { type Accessor, batch, createMemo, createSignal, Index, onCleanup, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.js";
import { ago, filterThreads, type HistoryThread, unavailable } from "../history.js";
import type { Shortcut } from "./keys.js";
import { PickerLine, PickerList, type PickerViewProps } from "./picker-list.js";
import { span, type Span } from "./style.js";

type PickerMessage = { text: string; color: "yellow" | "red" | "dim" };

export class HistoryPicker {
	#list: () => readonly HistoryThread[];
	#choose: (thread: HistoryThread) => void;
	#closed: (cancelled: boolean) => void;
	#threads = createSignal<readonly HistoryThread[]>([]);
	#opening = createSignal<HistoryThread>();
	#state = createMutable({
		active: false,
		filter: "",
		index: 0,
		message: undefined as PickerMessage | undefined,
	});

	constructor(
		list: () => readonly HistoryThread[],
		choose: (thread: HistoryThread) => void,
		closed: (cancelled: boolean) => void,
	) {
		this.#list = list;
		this.#choose = choose;
		this.#closed = closed;
	}

	get active(): boolean {
		return this.#state.active;
	}
	/** The thread being opened, while it opens. */
	get opening(): HistoryThread | undefined {
		return this.#opening[0]();
	}
	get rows(): readonly HistoryThread[] {
		return filterThreads(this.#threads[0](), this.#state.filter);
	}
	get index(): number {
		return this.#state.index;
	}

	/** Open the list, read afresh, filtered by `query`. Throws when the threads cannot be read. */
	show(query = ""): void {
		batch(() => {
			this.#threads[1](this.#list());
			this.#state.filter = query.trim();
			this.#state.message = undefined;
			this.#opening[1](undefined);
			const rows = this.rows;
			// Prefer the newest thread that can be opened or checked.
			const preferred = [
				rows.findIndex(thread => !unavailable(thread)),
				rows.findIndex(thread => !thread.current),
			].find(index => index >= 0);
			this.#state.index = preferred ?? 0;
			this.#state.active = true;
		});
	}

	/** Show that `thread` is opening; keys other than Esc wait. */
	opened(thread: HistoryThread | undefined): void {
		this.#opening[1](thread);
	}

	/** Keep the list open with a message (a refused or failed switch). */
	fail(text: string, color: "yellow" | "red" = "yellow"): void {
		batch(() => {
			this.#opening[1](undefined);
			this.#state.message = { text, color };
		});
	}

	close(cancelled = false): void {
		this.#opening[1](undefined);
		if (!this.active) return;
		this.#state.active = false;
		this.#closed(cancelled);
	}

	#pick(thread: HistoryThread | undefined): void {
		if (!thread || this.opening) return;
		const reason = unavailable(thread);
		if (reason) {
			this.#state.message = { text: reason, color: "yellow" };
			return;
		}
		this.#state.message = undefined;
		this.#choose(thread);
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close(true);
		if (this.opening) return;
		const rows = this.rows;
		if (name === "up" || name === "down") {
			if (rows.length) this.#state.index = (this.#state.index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
			this.#state.message = undefined;
		} else if (name === "pageup" || name === "pagedown") {
			this.#state.message = undefined;
			if (rows.length)
				this.#state.index = Math.max(0, Math.min(rows.length - 1, this.#state.index + (name === "pageup" ? -8 : 8)));
		} else if (name === "return" || name === "enter" || name === "kpenter") {
			return this.#pick(rows[this.#state.index]);
		} else if (name === "backspace") {
			batch(() => {
				this.#state.filter = this.#state.filter.slice(0, -1);
				this.#state.index = 0;
				this.#state.message = undefined;
			});
		} else if (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " ") {
			batch(() => {
				this.#state.filter += key.sequence;
				this.#state.index = 0;
				this.#state.message = undefined;
			});
		}
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		const width = () => Math.max(20, dimensions().width - 2);
		const rows = createMemo(() => this.rows);
		const highlighted = () => rows()[this.index];
		const reclaimable = () => !!(highlighted()?.locked && highlighted()?.reclaimable);
		const budget = () => Math.max(3, Math.min(10, dimensions().height - 12));
		const first = () => Math.max(0, Math.min(rows().length - budget(), this.index - Math.floor(budget() / 2)));
		onCleanup(() => {
			this.#state.active = false;
		});
		return (
			<PickerList visible={this.active} zIndex={props.zIndex ?? 0}>
				<PickerLine
					spans={[
						span("Resume a thread", "text", { bold: true }),
						span(`  ${rows().length ? this.index + 1 : 0}/${rows().length} · this workspace, recent first`, "dim"),
					]}
				/>
				<PickerLine spans={[span("  Search: "), span(displaySafe(this.#state.filter, 200)), span("▏", "blue")]} />
				<Show
					when={this.opening}
					fallback={
						<>
							<Show
								when={this.#state.message}
								fallback={
									<Show when={reclaimable()}>
										<PickerLine
											spans={[
												span(
													clip("Enter checks the local pane and opens this thread if the pane is gone", width()),
													"dim",
												),
											]}
										/>
									</Show>
								}
							>
								{(message: Accessor<PickerMessage>) => (
									<PickerLine spans={[span(displaySafe(message().text, 300), message().color)]} />
								)}
							</Show>
							<Show when={!rows().length}>
								<PickerLine
									spans={[
										span(
											this.#threads[0]().length
												? "No matches · Backspace to edit"
												: "No saved threads in this workspace yet",
											"dim",
										),
									]}
								/>
							</Show>
							<Index each={rows().slice(first(), first() + budget())}>
								{(thread, offset) => (
									<PickerLine
										spans={threadSpans(thread(), first() + offset === this.index, width())}
										onPick={event => {
											if (event.button !== 0) return;
											const chosen = thread();
											this.#state.index = first() + offset;
											this.#pick(chosen);
										}}
									/>
								)}
							</Index>
							<PickerLine
								spans={[
									span("↑↓", "blue"),
									span(" move  ", "dim"),
									span("type", "blue"),
									span(" search  ", "dim"),
									span("enter", "blue"),
									span(reclaimable() ? " check and open  " : " open here  ", "dim"),
									span("esc", "blue"),
									span(" close", "dim"),
								]}
							/>
						</>
					}
				>
					{(thread: Accessor<HistoryThread>) => <PickerLine spans={openingSpans(thread(), width())} />}
				</Show>
			</PickerList>
		);
	};
}

function openingSpans(thread: HistoryThread, width: number): Span[] {
	const action = thread.locked && thread.reclaimable ? "Checking pane for" : "Opening";
	const label = clip(thread.title, Math.max(4, width - action.length - 16));
	return [span(`${action} ${label.endsWith("…") ? label : `${label}…`}`, "yellow"), span("  Esc cancel", "dim")];
}

function threadSpans(thread: HistoryThread, selected: boolean, width: number): Span[] {
	const tags: Span[] = [];
	const tag = (text: string, color: "dim" | "yellow" | "green" | "red" | "cyan") =>
		tags.push(span(" · ", "faint"), span(text, color));
	tag(ago(thread.activeAt) || "—", "dim");
	if (thread.agent) tag(displaySafe(thread.agent.split(":")[0] ?? thread.agent, 40), "dim");
	const status = thread.status;
	tag(status, status === "done" ? "green" : status === "failed" ? "red" : status === "waiting" ? "yellow" : "dim");
	if (thread.current) tag("this pane", "cyan");
	else if (thread.locked) tag(thread.reclaimable ? "check pane" : "open elsewhere", "yellow");
	const tail = tags.reduce((n, part) => n + stringWidth(part.text), 0);
	const title = clip(thread.title, Math.max(10, width - 2 - tail));
	const muted = Boolean(unavailable(thread));
	return [
		span(selected ? "› " : "  ", "blue"),
		span(title, selected ? "blue" : muted ? "dim" : "text", { bold: selected }),
		...tags,
	];
}

/** `text`, made safe and cut to `width` columns with an ellipsis. */
function clip(text: string, width: number): string {
	const safe = displaySafe(text, 400);
	if (stringWidth(safe) <= width) return safe;
	let out = "";
	for (const ch of safe) {
		if (stringWidth(out + ch) > width - 1) break;
		out += ch;
	}
	return out + "…";
}
