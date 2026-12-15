// The `/resume` picker: this workspace's saved threads, most recently active first, filtered as you type. ↑↓ move,
// Enter (or a click) opens the highlighted thread in this pane, Esc closes. It only lists and draws; ChatUI decides
// whether a switch may happen and carries it out.
import { batch, createSignal } from "solid-js";
import { displaySafe } from "../attachments.ts";
import { ago, filterThreads, type HistoryThread, unavailable } from "../history.ts";
import type { Shortcut } from "./keys.ts";
import {
	BrowserPicker,
	BrowserRows,
	clipTitle,
	fieldWidth,
	type PickerField,
	PickerFields,
	PickerLine,
	PickerList,
	PickerTitle,
	type PickerViewProps,
} from "./picker-list.tsx";
import { COLORS } from "./style.ts";

export class HistoryPicker extends BrowserPicker<HistoryThread, boolean, HistoryThread> {
	#threads = createSignal<readonly HistoryThread[]>([]);
	#filter = createSignal("");

	constructor(
		private readonly list: () => readonly HistoryThread[],
		private readonly choose: (thread: HistoryThread) => void,
		closed: (cancelled: boolean) => void,
	) {
		super((cancelled = false) => closed(cancelled), true);
	}

	/** The thread being opened, while it opens. */
	get opening(): HistoryThread | undefined {
		return this.busy[0]();
	}
	get rows(): readonly HistoryThread[] {
		return filterThreads(this.#threads[0](), this.#filter[0]());
	}

	/** Open the list, read afresh, filtered by `query`. Throws when the threads cannot be read. */
	show(query = ""): void {
		this.begin(() => {
			this.#threads[1](this.list());
			this.#filter[1](query.trim());
			const rows = this.rows;
			// Prefer the newest thread that can be opened or checked.
			const preferred = [
				rows.findIndex(thread => !unavailable(thread)),
				rows.findIndex(thread => !thread.current),
			].find(index => index >= 0);
			return preferred ?? 0;
		});
	}

	/** Show that `thread` is opening; keys other than Esc wait. */
	opened(thread: HistoryThread | undefined): void {
		this.busy[1](thread);
	}

	/** Keep the list open with a message (a refused or failed switch). */
	fail(text: string, color: "yellow" | "red" = "yellow"): void {
		batch(() => {
			this.busy[1](undefined);
			this.state.message = { text, color };
		});
	}

	protected pick(thread: HistoryThread): void {
		if (this.opening) return;
		const reason = unavailable(thread);
		if (reason) return this.fail(reason);
		this.state.message = undefined;
		this.choose(thread);
	}

	protected navigate(key: Shortcut, rows: readonly HistoryThread[]): void {
		const { name } = key;
		if (name === "kpenter") {
			const row = rows[this.index];
			if (row) this.pick(row);
		} else if (name === "backspace" || (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " ")) {
			batch(() => {
				const filter = this.#filter[0]();
				this.#filter[1](name === "backspace" ? filter.slice(0, -1) : filter + key.sequence);
				this.state.index = 0;
				this.state.message = undefined;
			});
		}
	}

	readonly View = (props: PickerViewProps) => {
		const { dimensions, rows, width } = this.panel(props);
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
					{displaySafe(this.#filter[0](), 200)}
					<span style={{ fg: COLORS.blue }}>▏</span>
				</PickerLine>
				<BrowserRows
					rows={rows()}
					state={this.state}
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
					pick={thread => this.pick(thread)}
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
