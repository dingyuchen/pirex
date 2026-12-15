// The `/lineage` picker: a filetree view of the current run's parent and all current and previously opened subagents,
// starting with the current Pirex instance selected. ↑↓ move, ←→ fold/unfold, Enter (or a click) jumps focus to a live
// Rex pane or reopens a closed instance via `pirex attach`, Esc closes.
import { useTerminalDimensions } from "@opentui/solid";
import { batch, createMemo, createSignal, onCleanup } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.ts";
import { errorMessage } from "../fsutil.ts";
import type { LineageActionResult, LineageNode, LineageSource } from "../lineage.ts";
import type { Shortcut } from "./keys.ts";
import {
	BrowserRows,
	clipTitle,
	fieldWidth,
	movePicker,
	type PickerField,
	PickerFields,
	PickerList,
	type PickerMessage,
	PickerTitle,
	type PickerViewProps,
} from "./picker-list.tsx";
import { COLORS, type ColorName } from "./style.ts";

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
		const siblings = byParent.get(node.parentId);
		if (siblings) siblings.push(node);
		else byParent.set(node.parentId, [node]);
	}
	const rows: LineageRow[] = [];
	const visit = (node: LineageNode, depth: number, ancestorPrefix: string, isLast: boolean): void => {
		const children = byParent.get(node.address) ?? [];
		const hasChildren = children.length > 0;
		const isCollapsed = hasChildren && collapsed.has(node.address);
		const glyph = hasChildren ? (isCollapsed ? "▸ " : "▾ ") : depth === 0 ? "• " : "";
		const branch = depth === 0 ? "" : isLast ? "└─ " : "├─ ";
		const prefix = ancestorPrefix + branch + glyph;
		rows.push({ node, depth, hasChildren, collapsed: isCollapsed, prefix });
		if (isCollapsed) return;
		const nextPrefix = depth === 0 ? ancestorPrefix : `${ancestorPrefix}${isLast ? "   " : "│  "}`;
		children.forEach((child, index) => visit(child, depth + 1, nextPrefix, index === children.length - 1));
	};
	byParent.get(null)?.forEach(root => visit(root, 0, "", true));
	return rows;
}

function statusColor(status: string): ColorName {
	if (status === "done") return "green";
	if (status === "failed" || status === "missing" || status === "interrupted") return "red";
	if (status === "working" || status === "waiting" || status === "cancelling" || status === "needs approval")
		return "yellow";
	return "dim";
}

const panes = {
	current: ["this pane", "cyan"],
	open: ["open", "green"],
	running: ["no pane", "yellow"],
	closed: ["closed", "dim"],
} satisfies Record<string, PickerField>;

export class LineagePicker {
	#generation = 0;
	#nodes = createSignal<readonly LineageNode[]>([]);
	#state = createMutable({
		active: false,
		collapsed: new Set<string>(),
		index: 0,
		acting: "",
		message: undefined as PickerMessage | undefined,
	});

	constructor(
		private readonly source: LineageSource,
		private readonly done: (result?: LineageActionResult) => void,
	) {}

	get active(): boolean {
		return this.#state.active;
	}

	get rows(): readonly LineageRow[] {
		return flattenLineage(this.#nodes[0](), this.#state.collapsed);
	}

	get index(): number {
		return this.#state.index;
	}

	/** Open the tree with the current Pirex instance selected, then refresh live Rex pane states. */
	show(): void {
		const generation = ++this.#generation;
		batch(() => {
			this.#nodes[1](this.source.snapshot());
			this.#state.collapsed = new Set();
			this.#state.acting = "";
			this.#state.message = undefined;
			const current = this.rows.findIndex(row => row.node.current);
			this.#state.index = Math.max(0, current);
			this.#state.active = true;
		});
		void this.#refresh(generation);
	}

	async #refresh(generation: number): Promise<void> {
		let refreshed: readonly LineageNode[];
		try {
			refreshed = await this.source.refresh();
		} catch {
			return;
		}
		if (generation !== this.#generation || !this.active) return;
		const selectedAddress = this.rows[this.#state.index]?.node.address;
		batch(() => {
			this.#nodes[1](refreshed);
			const rows = this.rows;
			const next = rows.findIndex(row => row.node.address === selectedAddress);
			this.#state.index = next >= 0 ? next : Math.min(this.index, Math.max(0, rows.length - 1));
		});
	}

	close(result?: LineageActionResult): void {
		this.#generation++;
		this.#state.acting = "";
		if (!this.active) return;
		this.#state.active = false;
		this.done(result);
	}

	async #activate(node: LineageNode): Promise<void> {
		if (this.#state.acting) return;
		if (node.current) return this.close({ action: "current" });
		const generation = this.#generation;
		this.#state.message = undefined;
		const verb = node.pane === "open" ? "Focusing" : "Reopening";
		this.#state.acting = `${verb} ${displaySafe(node.label, 40)}…`;
		try {
			const result = await this.source.activate(node);
			if (generation !== this.#generation || !this.active) return;
			this.#state.acting = "";
			if (result.action === "unavailable") {
				this.#state.message = { text: result.reason, color: "yellow" };
				return;
			}
			this.close(result);
		} catch (error) {
			if (generation !== this.#generation || !this.active) return;
			this.#state.acting = "";
			this.#state.message = { text: errorMessage(error), color: "red" };
		}
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if (this.#state.acting) return;
		const rows = this.rows;
		const selected = rows[this.index];
		if (!selected) return;
		const next = movePicker(name, this.index, rows.length);
		if (next !== undefined) this.#state.index = next;
		else if (name === "return" || name === "enter") return void this.#activate(selected.node);
		else if (name === "left" || name === "right") {
			const { node, collapsed, hasChildren } = selected;
			const fold = name === "left";
			if (hasChildren && collapsed !== fold) {
				const addresses = new Set(this.#state.collapsed);
				if (fold) addresses.add(node.address);
				else addresses.delete(node.address);
				this.#state.collapsed = addresses;
			} else if (fold && node.parentId) {
				const parent = rows.findIndex(row => row.node.address === node.parentId);
				if (parent >= 0) this.#state.index = parent;
			} else if (!fold && hasChildren) this.#state.index++;
		} else return;
		this.#state.message = undefined;
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		const rows = createMemo(() => this.rows);
		const count = () => this.#nodes[0]().length;
		const enterVerb = () => {
			const node = rows()[this.index]?.node;
			if (node?.current) return "stay";
			if (node?.pane === "open") return "focus";
			return node?.pane === "closed" ? "reopen" : "select";
		};
		onCleanup(() => {
			this.#generation++;
			this.#state.active = false;
		});
		return (
			<PickerList visible={this.active} zIndex={props.zIndex}>
				<PickerTitle
					title="Lineage"
					index={this.index}
					length={rows().length}
					detail={" · run " + displaySafe(this.source.runId, 60)}
				/>
				<BrowserRows
					rows={rows()}
					state={this.#state}
					budget={Math.max(3, Math.min(12, dimensions().height - 10))}
					busy={this.#state.acting}
					empty={count() === 1 ? "    (no subagents yet)" : ""}
					shortcut={count() > 1 ? ["←→", "fold"] : undefined}
					action={enterVerb()}
					pick={row => void this.#activate(row.node)}
					render={(row, selected) => lineageLine(row, selected, Math.max(20, dimensions().width - 2))}
				/>
			</PickerList>
		);
	};
}

function lineageLine({ node, prefix, depth }: LineageRow, selected: boolean, width: number) {
	const label = displaySafe(node.label, 40);
	const provider = displaySafe(node.agent.split(":")[0]!, 30);
	const fields: PickerField[] = [];
	if (provider) fields.push([provider]);
	fields.push([displaySafe(node.status, 30), statusColor(node.status)], panes[node.pane]);
	const room = width - 2 - stringWidth(prefix) - stringWidth(label) - fieldWidth(fields) - 3;
	if (room >= 8 && node.title) fields.push([clipTitle(node.title, room)]);
	const color = selected ? COLORS.blue : node.current ? COLORS.cyan : COLORS.text;
	return (
		<>
			<span style={{ fg: selected ? COLORS.blue : COLORS.faint }}>{prefix}</span>
			<span style={{ fg: color, bold: selected || depth === 0 }}>{label}</span>
			<PickerFields fields={fields} />
		</>
	);
}
