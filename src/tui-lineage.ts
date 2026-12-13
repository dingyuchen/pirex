// The `/lineage` picker: a filetree view of the current run's parent and all current and previously opened subagents,
// starting with the current Pirex instance selected. ↑↓ move, ←→ fold/unfold, Enter (or a click) jumps focus to a live
// Rex pane or reopens a closed instance via `pirex attach`, Esc closes.
import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import { displaySafe } from "./attachments.js";
import { errorMessage } from "./fsutil.js";
import type { LineageActionResult, LineageNode, LineageSource } from "./lineage.js";
import type { Shortcut } from "./tui-keys.js";
import { COLORS, type ColorName, span, styled, type Span } from "./tui-style.js";

export type LineageRow = {
	readonly node: LineageNode;
	readonly depth: number;
	readonly hasChildren: boolean;
	readonly collapsed: boolean;
	/** Filetree prefix (`▾ `, `▸ `, `• `, `├─ `, `└─ `, with ancestor bars for nested nodes). */
	readonly prefix: string;
};

/** Flatten `nodes` into visible filetree rows in DFS order, skipping descendants of collapsed addresses. */
export function flattenLineage(nodes: readonly LineageNode[], collapsed: ReadonlySet<string>): LineageRow[] {
	const byParent = new Map<string | null, LineageNode[]>();
	for (const node of nodes) {
		const list = byParent.get(node.parentId) ?? [];
		list.push(node);
		byParent.set(node.parentId, list);
	}
	const rows: LineageRow[] = [];
	const visit = (node: LineageNode, depth: number, ancestorPrefix: string, isLast: boolean): void => {
		const children = byParent.get(node.address) ?? [];
		const hasChildren = children.length > 0;
		const isCollapsed = hasChildren && collapsed.has(node.address);
		const glyph = hasChildren ? (isCollapsed ? "▸ " : "▾ ") : depth === 0 ? "• " : "";
		const branch = depth === 0 ? "" : isLast ? "└─ " : "├─ ";
		rows.push({
			node,
			depth,
			hasChildren,
			collapsed: isCollapsed,
			prefix: `${ancestorPrefix}${branch}${glyph}`,
		});
		if (isCollapsed) return;
		const nextPrefix = depth === 0 ? ancestorPrefix : `${ancestorPrefix}${isLast ? "   " : "│  "}`;
		children.forEach((child, index) => visit(child, depth + 1, nextPrefix, index === children.length - 1));
	};
	const roots = byParent.get(null) ?? [];
	roots.forEach((root, index) => visit(root, 0, "", index === roots.length - 1));
	return rows;
}

function statusColor(status: string): ColorName {
	if (status === "done") return "green";
	if (status === "failed" || status === "missing" || status === "interrupted") return "red";
	if (status === "working" || status === "waiting" || status === "cancelling" || status === "needs approval")
		return "yellow";
	return "dim";
}

function paneTag(node: LineageNode): { text: string; color: ColorName } {
	switch (node.pane) {
		case "current":
			return { text: "this pane", color: "cyan" };
		case "open":
			return { text: "open", color: "green" };
		case "running":
			return { text: "no pane", color: "yellow" };
		case "closed":
			return { text: "closed", color: "dim" };
	}
}

export class LineagePicker {
	readonly panel: BoxRenderable;
	#source: LineageSource;
	#done: (result?: LineageActionResult) => void;
	#nodes: readonly LineageNode[] = [];
	#collapsed = new Set<string>();
	#index = 0;
	#generation = 0;
	#acting: { node: LineageNode; verb: string } | undefined;
	#message: { text: string; color: "yellow" | "red" | "dim" } | undefined;

	constructor(ctx: RenderContext, source: LineageSource, done: (result?: LineageActionResult) => void) {
		this.#source = source;
		this.#done = done;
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

	get rows(): readonly LineageRow[] {
		return flattenLineage(this.#nodes, this.#collapsed);
	}

	get index(): number {
		return this.#index;
	}

	/** Open the tree with the current Pirex instance selected, then refresh live Rex pane states. */
	show(): void {
		const generation = ++this.#generation;
		this.#nodes = this.#source.snapshot();
		this.#collapsed.clear();
		this.#acting = undefined;
		this.#message = undefined;
		const rows = this.rows;
		this.#index = Math.max(
			0,
			rows.findIndex(row => row.node.current),
		);
		this.panel.visible = true;
		this.draw();
		void this.#refresh(generation);
	}

	async #refresh(generation: number): Promise<void> {
		let refreshed: readonly LineageNode[];
		try {
			refreshed = await this.#source.refresh();
		} catch {
			return;
		}
		if (generation !== this.#generation || !this.active || this.panel.isDestroyed) return;
		const selectedAddress = this.rows[this.#index]?.node.address;
		this.#nodes = refreshed;
		const rows = this.rows;
		if (selectedAddress) {
			const next = rows.findIndex(row => row.node.address === selectedAddress);
			if (next >= 0) this.#index = next;
		}
		this.#index = Math.min(this.#index, Math.max(0, rows.length - 1));
		this.draw();
	}

	close(result?: LineageActionResult): void {
		this.#generation++;
		this.#acting = undefined;
		if (this.panel.isDestroyed || !this.active) return;
		this.panel.visible = false;
		for (const child of this.panel.getChildren()) child.destroyRecursively();
		this.#done(result);
	}

	async #activate(node: LineageNode | undefined): Promise<void> {
		if (!node || this.#acting) return;
		if (node.current) {
			this.close({ action: "current" });
			return;
		}
		const generation = this.#generation;
		this.#message = undefined;
		this.#acting = { node, verb: node.pane === "open" ? "Focusing" : "Reopening" };
		this.draw();
		try {
			const result = await this.#source.activate(node);
			if (generation !== this.#generation || !this.active || this.panel.isDestroyed) return;
			this.#acting = undefined;
			if (result.action === "unavailable") {
				this.#message = { text: result.reason, color: "yellow" };
				this.draw();
				return;
			}
			this.close(result);
		} catch (error) {
			if (generation !== this.#generation || !this.active || this.panel.isDestroyed) return;
			this.#acting = undefined;
			this.#message = { text: displaySafe(errorMessage(error), 300), color: "red" };
			this.draw();
		}
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if (this.#acting) return;
		const rows = this.rows;
		if (!rows.length) return;
		const selected = rows[this.#index];
		if (name === "up" || name === "down") {
			this.#index = (this.#index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
			this.#message = undefined;
		} else if (name === "pageup" || name === "pagedown") {
			this.#index = Math.max(0, Math.min(rows.length - 1, this.#index + (name === "pageup" ? -8 : 8)));
			this.#message = undefined;
		} else if (name === "left" && selected) {
			if (selected.hasChildren && !selected.collapsed) {
				this.#collapsed.add(selected.node.address);
			} else if (selected.node.parentId) {
				const parentIndex = rows.findIndex(row => row.node.address === selected.node.parentId);
				if (parentIndex >= 0) this.#index = parentIndex;
			}
			this.#message = undefined;
		} else if (name === "right" && selected) {
			if (selected.hasChildren && selected.collapsed) {
				this.#collapsed.delete(selected.node.address);
			} else if (selected.hasChildren && !selected.collapsed && this.#index + 1 < rows.length) {
				this.#index++;
			}
			this.#message = undefined;
		} else if (name === "return" || name === "enter") {
			void this.#activate(selected?.node);
			return;
		} else {
			return;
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
					...(click ? { onMouseDown: click } : {}),
				}),
			);
		const width = Math.max(20, (panel.ctx.terminalWidth ?? 80) - 2);
		const rows = this.rows;
		line([
			span("Lineage", "text", { bold: true }),
			span(`  ${rows.length ? this.#index + 1 : 0}/${rows.length} · run ${displaySafe(this.#source.runId, 60)}`, "dim"),
		]);
		if (this.#acting) {
			line([
				span(`${this.#acting.verb} ${displaySafe(this.#acting.node.label, 40)}…`, "yellow"),
				span("  Esc cancel", "dim"),
			]);
			return;
		}
		if (this.#message) line([span(displaySafe(this.#message.text, 300), this.#message.color)]);
		const budget = Math.max(3, Math.min(12, (panel.ctx.terminalHeight ?? 24) - 10));
		const first = Math.max(0, Math.min(rows.length - budget, this.#index - Math.floor(budget / 2)));
		rows.slice(first, first + budget).forEach((row, offset) => {
			const selected = first + offset === this.#index;
			const { node } = row;
			const parts: Span[] = [
				span(selected ? "› " : "  ", "blue"),
				span(row.prefix, selected ? "blue" : "faint"),
				span(displaySafe(node.label, 40), selected ? "blue" : node.current ? "cyan" : "text", {
					bold: selected || row.depth === 0,
				}),
			];
			const tags: Span[] = [];
			const tag = (text: string, color: ColorName) => tags.push(span(" · ", "faint"), span(text, color));
			const provider = displaySafe(node.agent.split(":")[0] ?? node.agent, 30);
			if (provider) tag(provider, "dim");
			tag(displaySafe(node.status, 30), statusColor(node.status));
			const pane = paneTag(node);
			tag(pane.text, pane.color);
			const used =
				parts.reduce((n, p) => n + stringWidth(p.text), 0) + tags.reduce((n, p) => n + stringWidth(p.text), 0);
			const room = width - used - 3;
			if (room >= 8 && node.title) {
				tags.push(span(" · ", "faint"), span(clip(node.title, room), "dim"));
			}
			line([...parts, ...tags], () => {
				this.#index = first + offset;
				void this.#activate(node);
			});
		});
		if (this.#nodes.length === 1) line([span("    (no subagents yet)", "dim")]);
		const currentRow = rows[this.#index]?.node;
		const enterVerb = !currentRow
			? "select"
			: currentRow.current
				? "stay"
				: currentRow.pane === "open"
					? "focus"
					: currentRow.pane === "closed"
						? "reopen"
						: "select";
		const hasFoldable = this.#nodes.length > 1;
		line([
			span("↑↓", "blue"),
			span(" move  ", "dim"),
			...(hasFoldable ? [span("←→", "blue"), span(" fold  ", "dim")] : []),
			span("enter", "blue"),
			span(` ${enterVerb}  `, "dim"),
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
