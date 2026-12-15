// The `/resume` picker: this workspace's saved threads, most recently active first, filtered as you type. ↑↓ move,
// Enter (or a click) opens the highlighted thread in this pane, Esc closes. It only lists and draws; ChatUI decides
// whether a switch may happen and carries it out.
import { useTerminalDimensions } from "@opentui/solid";
import { batch, createMemo, createSignal, onCleanup } from "solid-js";
import { createMutable } from "solid-js/store";
import { displaySafe } from "../attachments.ts";
import { ago, filterThreads, type HistoryThread, unavailable } from "../history.ts";
import type { Shortcut } from "./keys.ts";
import {
	BrowserRows,
	clipTitle,
	fieldWidth,
	movePicker,
	type PickerField,
	PickerFields,
	PickerLine,
	PickerList,
	type PickerMessage,
	PickerTitle,
	type PickerViewProps,
} from "./picker-list.tsx";
import { COLORS } from "./style.ts";

export class HistoryPicker {
	#threads = createSignal<readonly HistoryThread[]>([]);
	#opening = createSignal<HistoryThread>();
	#state = createMutable({
		active: false,
		filter: "",
		index: 0,
		message: undefined as PickerMessage | undefined,
	});

	constructor(
		private readonly list: () => readonly HistoryThread[],
		private readonly choose: (thread: HistoryThread) => void,
		private readonly closed: (cancelled: boolean) => void,
	) {}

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
			this.#threads[1](this.list());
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
		this.closed(cancelled);
	}

	#pick(thread: HistoryThread | undefined): void {
		if (!thread || this.opening) return;
		const reason = unavailable(thread);
		if (reason) return this.fail(reason);
		this.#state.message = undefined;
		this.choose(thread);
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close(true);
		if (this.opening) return;
		const rows = this.rows;
		const next = movePicker(name, this.index, rows.length);
		if (next !== undefined) {
			this.#state.index = next;
			this.#state.message = undefined;
		} else if (name === "return" || name === "enter" || name === "kpenter") {
			this.#pick(rows[this.index]);
		} else if (name === "backspace" || (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " ")) {
			batch(() => {
				const filter = this.#state.filter;
				this.#state.filter = name === "backspace" ? filter.slice(0, -1) : filter + key.sequence;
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
		const reclaimable = () => highlighted()?.locked && highlighted()?.reclaimable;
		const opening = () => {
			const thread = this.opening;
			if (!thread) return "";
			const action = thread.locked && thread.reclaimable ? "Checking pane for" : "Opening";
			const label = clipTitle(thread.title, Math.max(4, width() - action.length - 16));
			return `${action} ${label}${label.endsWith("…") ? "" : "…"}`;
		};
		const empty = () =>
			this.#threads[0]().length ? "No matches · Backspace to edit" : "No saved threads in this workspace yet";
		onCleanup(() => {
			this.#state.active = false;
		});
		return (
			<PickerList visible={this.active} zIndex={props.zIndex}>
				<PickerTitle
					title="Resume a thread"
					index={this.index}
					length={rows().length}
					detail=" · this workspace, recent first"
				/>
				<PickerLine>
					{"  Search: "}
					{displaySafe(this.#state.filter, 200)}
					<span style={{ fg: COLORS.blue }}>▏</span>
				</PickerLine>
				<BrowserRows
					rows={rows()}
					state={this.#state}
					budget={Math.max(3, Math.min(10, dimensions().height - 12))}
					busy={opening()}
					empty={rows().length ? "" : empty()}
					hint={
						reclaimable()
							? clipTitle("Enter checks the local pane and opens this thread if the pane is gone", width())
							: ""
					}
					shortcut={["type", "search"]}
					action={reclaimable() ? "check and open" : "open here"}
					primaryOnly
					pick={thread => this.#pick(thread)}
					render={(thread, selected) => threadLine(thread, selected, width())}
				/>
			</PickerList>
		);
	};
}

function threadLine(thread: HistoryThread, selected: boolean, width: number) {
	const fields: PickerField[] = [[ago(thread.activeAt) || "—"]];
	if (thread.agent) fields.push([displaySafe(thread.agent.split(":")[0]!, 40)]);
	const status = thread.status;
	fields.push([
		status,
		status === "done" ? "green" : status === "failed" ? "red" : status === "waiting" ? "yellow" : "dim",
	]);
	if (thread.current) fields.push(["this pane", "cyan"]);
	else if (thread.locked) fields.push([thread.reclaimable ? "check pane" : "open elsewhere", "yellow"]);
	const color = selected ? COLORS.blue : unavailable(thread) ? COLORS.dim : COLORS.text;
	return (
		<>
			<span style={{ fg: color, bold: selected }}>
				{clipTitle(thread.title, Math.max(10, width - 2 - fieldWidth(fields)))}
			</span>
			<PickerFields fields={fields} />
		</>
	);
}
