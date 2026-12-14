// The `/resume` picker: this workspace's saved threads, most recently active first, filtered as you type. ↑↓ move,
// Enter (or a click) opens the highlighted thread in this pane, Esc closes. It only lists and draws; ChatUI decides
// whether a switch may happen and carries it out.
import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.js";
import { ago, filterThreads, type HistoryThread, unavailable } from "../history.js";
import type { Shortcut } from "./keys.js";
import { COLORS, span, styled, type Span } from "./style.js";

export class HistoryPicker {
	readonly panel: BoxRenderable;
	#list: () => readonly HistoryThread[];
	#choose: (thread: HistoryThread) => void;
	#closed: (cancelled: boolean) => void;
	#threads: readonly HistoryThread[] = [];
	#filter = "";
	#index = 0;
	/** A line above the list: why the highlighted thread cannot be opened, or that one is opening. */
	#message: { text: string; color: "yellow" | "red" | "dim" } | undefined;
	#opening: HistoryThread | undefined;

	constructor(
		ctx: RenderContext,
		list: () => readonly HistoryThread[],
		choose: (thread: HistoryThread) => void,
		closed: (cancelled: boolean) => void,
	) {
		this.#list = list;
		this.#choose = choose;
		this.#closed = closed;
		this.panel = new BoxRenderable(ctx, {
			visible: false,
			flexDirection: "column",
			flexShrink: 0,
			border: ["top"],
			borderColor: COLORS.blue,
			paddingLeft: 1,
			onMouseDown: event => event.preventDefault(),
		});
	}

	get active(): boolean {
		return this.panel.visible;
	}
	/** The thread being opened, while it opens. */
	get opening(): HistoryThread | undefined {
		return this.#opening;
	}
	get rows(): readonly HistoryThread[] {
		return filterThreads(this.#threads, this.#filter);
	}
	get index(): number {
		return this.#index;
	}

	/** Open the list, read afresh, filtered by `query`. Throws when the threads cannot be read. */
	show(query = ""): void {
		this.#threads = this.#list();
		this.#filter = query.trim();
		this.#message = undefined;
		this.#opening = undefined;
		const rows = this.rows;
		// Prefer the newest thread that can be opened or checked.
		const preferred = [rows.findIndex(thread => !unavailable(thread)), rows.findIndex(thread => !thread.current)].find(
			index => index >= 0,
		);
		this.#index = preferred ?? 0;
		this.panel.visible = true;
		this.draw();
	}

	/** Show that `thread` is opening; keys other than Esc wait. */
	opened(thread: HistoryThread | undefined): void {
		this.#opening = thread;
		this.draw();
	}

	/** Keep the list open with a message (a refused or failed switch). */
	fail(text: string, color: "yellow" | "red" = "yellow"): void {
		this.#opening = undefined;
		this.#message = { text, color };
		this.draw();
	}

	close(cancelled = false): void {
		this.#opening = undefined;
		if (this.panel.isDestroyed || !this.active) return;
		this.panel.visible = false;
		for (const child of this.panel.getChildren()) child.destroyRecursively();
		this.#closed(cancelled);
	}

	#pick(thread: HistoryThread | undefined): void {
		if (!thread || this.#opening) return;
		const reason = unavailable(thread);
		if (reason) {
			this.#message = { text: reason, color: "yellow" };
			this.draw();
			return;
		}
		this.#message = undefined;
		this.#choose(thread);
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close(true);
		if (this.#opening) return;
		const rows = this.rows;
		if (name === "up" || name === "down") {
			if (rows.length) this.#index = (this.#index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
			this.#message = undefined;
		} else if (name === "pageup" || name === "pagedown") {
			this.#message = undefined;
			if (rows.length) this.#index = Math.max(0, Math.min(rows.length - 1, this.#index + (name === "pageup" ? -8 : 8)));
		} else if (name === "return" || name === "enter" || name === "kpenter") {
			return this.#pick(rows[this.#index]);
		} else if (name === "backspace") {
			this.#filter = this.#filter.slice(0, -1);
			this.#index = 0;
			this.#message = undefined;
		} else if (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " ") {
			this.#filter += key.sequence;
			this.#index = 0;
			this.#message = undefined;
		}
		this.draw();
	}

	draw(): void {
		if (!this.active || this.panel.isDestroyed) return;
		const panel = this.panel;
		for (const child of panel.getChildren()) child.destroyRecursively();
		const line = (parts: Span[], click?: () => void) =>
			panel.add(
				new TextRenderable(panel.ctx, {
					content: styled(parts),
					height: 1,
					wrapMode: "none",
					...(click
						? {
								onMouseDown: event => {
									if (event.button === 0) click();
								},
							}
						: {}),
				}),
			);
		const width = Math.max(20, (panel.ctx.terminalWidth ?? 80) - 2);
		const rows = this.rows;
		const index = rows.length ? Math.min(this.#index, rows.length - 1) : 0;
		this.#index = index;
		line([
			span("Resume a thread", "text", { bold: true }),
			span(`  ${rows.length ? index + 1 : 0}/${rows.length} · this workspace, recent first`, "dim"),
		]);
		line([span("  Search: "), span(displaySafe(this.#filter, 200)), span("▏", "blue")]);
		if (this.#opening) {
			const reclaimable = Boolean(this.#opening.locked && this.#opening.reclaimable);
			const action = reclaimable ? "Checking pane for" : "Opening";
			const label = clip(this.#opening.title, Math.max(4, width - action.length - 16));
			line([span(`${action} ${label.endsWith("…") ? label : `${label}…`}`, "yellow"), span("  Esc cancel", "dim")]);
			return;
		}
		const highlighted = rows[index];
		const highlightedReclaimable = Boolean(highlighted?.locked && highlighted.reclaimable);
		if (this.#message) line([span(displaySafe(this.#message.text, 300), this.#message.color)]);
		else if (highlightedReclaimable) {
			line([span(clip("Enter checks the local pane and opens this thread if the pane is gone", width), "dim")]);
		}
		if (!this.#threads.length) line([span("No saved threads in this workspace yet", "dim")]);
		else if (!rows.length) line([span("No matches · Backspace to edit", "dim")]);
		const budget = Math.max(3, Math.min(10, (panel.ctx.terminalHeight ?? 24) - 12));
		const first = Math.max(0, Math.min(rows.length - budget, index - Math.floor(budget / 2)));
		rows.slice(first, first + budget).forEach((thread, offset) => {
			const selected = first + offset === index;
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
			line(
				[
					span(selected ? "› " : "  ", "blue"),
					span(title, selected ? "blue" : muted ? "dim" : "text", { bold: selected }),
					...tags,
				],
				() => {
					this.#index = first + offset;
					this.#pick(thread);
				},
			);
		});
		line([
			span("↑↓", "blue"),
			span(" move  ", "dim"),
			span("type", "blue"),
			span(" search  ", "dim"),
			span("enter", "blue"),
			span(highlightedReclaimable ? " check and open  " : " open here  ", "dim"),
			span("esc", "blue"),
			span(" close", "dim"),
		]);
	}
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
