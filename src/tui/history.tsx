// The `/resume` picker: this workspace's saved threads, most recently active first, filtered as you type. ↑↓ move,
// Enter (or a click) opens the highlighted thread in this pane, Esc closes. It only lists and draws; ChatUI decides
// whether a switch may happen and carries it out.
import type { MouseEvent } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { type Accessor, batch, createMemo, createSignal, Index, onCleanup, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.ts";
import { ago, filterThreads, type HistoryThread, unavailable } from "../history.ts";
import type { Shortcut } from "./keys.ts";
import { PickerLine, PickerList, type PickerViewProps } from "./picker-list.tsx";
import { COLORS } from "./style.ts";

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
				<PickerLine>
					<span style={{ bold: true }}>Resume a thread</span>
					<span style={{ fg: COLORS.dim }}>
						{`  ${rows().length ? this.index + 1 : 0}/${rows().length} · this workspace, recent first`}
					</span>
				</PickerLine>
				<PickerLine>
					{"  Search: "}
					{displaySafe(this.#state.filter, 200)}
					<span style={{ fg: COLORS.blue }}>▏</span>
				</PickerLine>
				<Show
					when={this.opening}
					fallback={
						<>
							<Show
								when={this.#state.message}
								fallback={
									<Show when={reclaimable()}>
										<PickerLine>
											<span style={{ fg: COLORS.dim }}>
												{clip("Enter checks the local pane and opens this thread if the pane is gone", width())}
											</span>
										</PickerLine>
									</Show>
								}
							>
								{(message: Accessor<PickerMessage>) => (
									<PickerLine>
										<span style={{ fg: COLORS[message().color] }}>{displaySafe(message().text, 300)}</span>
									</PickerLine>
								)}
							</Show>
							<Show when={!rows().length}>
								<PickerLine>
									<span style={{ fg: COLORS.dim }}>
										{this.#threads[0]().length
											? "No matches · Backspace to edit"
											: "No saved threads in this workspace yet"}
									</span>
								</PickerLine>
							</Show>
							<Index each={rows().slice(first(), first() + budget())}>
								{(thread, offset) => (
									<ThreadLine
										thread={thread()}
										selected={first() + offset === this.index}
										width={width()}
										onPick={event => {
											if (event.button !== 0) return;
											const chosen = thread();
											this.#state.index = first() + offset;
											this.#pick(chosen);
										}}
									/>
								)}
							</Index>
							<PickerLine>
								<span style={{ fg: COLORS.blue }}>↑↓</span>
								<span style={{ fg: COLORS.dim }}>{" move  "}</span>
								<span style={{ fg: COLORS.blue }}>type</span>
								<span style={{ fg: COLORS.dim }}>{" search  "}</span>
								<span style={{ fg: COLORS.blue }}>enter</span>
								<span style={{ fg: COLORS.dim }}>{reclaimable() ? " check and open  " : " open here  "}</span>
								<span style={{ fg: COLORS.blue }}>esc</span>
								<span style={{ fg: COLORS.dim }}>{" close"}</span>
							</PickerLine>
						</>
					}
				>
					{(thread: Accessor<HistoryThread>) => <OpeningLine thread={thread()} width={width()} />}
				</Show>
			</PickerList>
		);
	};
}

function OpeningLine(props: { thread: HistoryThread; width: number }) {
	const action = () => (props.thread.locked && props.thread.reclaimable ? "Checking pane for" : "Opening");
	const label = () => clip(props.thread.title, Math.max(4, props.width - action().length - 16));
	return (
		<PickerLine>
			<span style={{ fg: COLORS.yellow }}>{`${action()} ${label()}${label().endsWith("…") ? "" : "…"}`}</span>
			<span style={{ fg: COLORS.dim }}>{"  Esc cancel"}</span>
		</PickerLine>
	);
}

function ThreadLine(props: {
	thread: HistoryThread;
	selected: boolean;
	width: number;
	onPick: (event: MouseEvent) => void;
}) {
	const age = () => ago(props.thread.activeAt) || "—";
	const agent = () => {
		const agent = props.thread.agent;
		return agent ? displaySafe(agent.split(":")[0] ?? agent, 40) : "";
	};
	const status = () => props.thread.status;
	const pane = () => {
		if (props.thread.current) return "this pane";
		if (props.thread.locked) return props.thread.reclaimable ? "check pane" : "open elsewhere";
		return undefined;
	};
	const title = () => {
		const separatorWidth = 3;
		const paneLabel = pane();
		const tail =
			2 * separatorWidth +
			stringWidth(age()) +
			stringWidth(status()) +
			(props.thread.agent ? separatorWidth + stringWidth(agent()) : 0) +
			(paneLabel ? separatorWidth + stringWidth(paneLabel) : 0);
		return clip(props.thread.title, Math.max(10, props.width - 2 - tail));
	};
	return (
		<PickerLine onPick={props.onPick}>
			<span style={{ fg: COLORS.blue }}>{props.selected ? "› " : "  "}</span>
			<span
				style={{
					fg: props.selected ? COLORS.blue : unavailable(props.thread) ? COLORS.dim : COLORS.text,
					bold: props.selected,
				}}
			>
				{title()}
			</span>
			<span style={{ fg: COLORS.faint }}>{" · "}</span>
			<span style={{ fg: COLORS.dim }}>{age()}</span>
			<Show when={props.thread.agent}>
				<span style={{ fg: COLORS.faint }}>{" · "}</span>
				<span style={{ fg: COLORS.dim }}>{agent()}</span>
			</Show>
			<span style={{ fg: COLORS.faint }}>{" · "}</span>
			<span
				style={{
					fg:
						status() === "done"
							? COLORS.green
							: status() === "failed"
								? COLORS.red
								: status() === "waiting"
									? COLORS.yellow
									: COLORS.dim,
				}}
			>
				{status()}
			</span>
			<Show when={pane()}>
				<span style={{ fg: COLORS.faint }}>{" · "}</span>
				<span style={{ fg: props.thread.current ? COLORS.cyan : COLORS.yellow }}>{pane()}</span>
			</Show>
		</PickerLine>
	);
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
