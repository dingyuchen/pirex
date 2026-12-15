// The `/lineage` picker: a filetree view of the current run's parent and all current and previously opened subagents,
// starting with the current Pirex instance selected. ↑↓ move, ←→ fold/unfold, Enter (or a click) jumps focus to a live
// Rex pane or reopens a closed instance via `pirex attach`, Esc closes.
import { useTerminalDimensions } from "@opentui/solid";
import { type Accessor, batch, createMemo, createSignal, Index, onCleanup, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { displaySafe } from "../attachments.ts";
import { errorMessage } from "../fsutil.ts";
import type { LineageActionResult, LineageNode, LineageSource } from "../lineage.ts";
import type { Shortcut } from "./keys.ts";
import { PickerLine, PickerList, type PickerViewProps } from "./picker-list.tsx";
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

const paneLabels = {
	current: "this pane",
	open: "open",
	running: "no pane",
	closed: "closed",
};

type PickerMessage = { text: string; color: "yellow" | "red" | "dim" };

export class LineagePicker {
	#source: LineageSource;
	#done: (result?: LineageActionResult) => void;
	#generation = 0;
	#nodes = createSignal<readonly LineageNode[]>([]);
	#state = createMutable({
		active: false,
		collapsed: new Set<string>(),
		index: 0,
		acting: "",
		message: undefined as PickerMessage | undefined,
	});

	constructor(source: LineageSource, done: (result?: LineageActionResult) => void) {
		this.#source = source;
		this.#done = done;
	}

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
			this.#nodes[1](this.#source.snapshot());
			this.#state.collapsed = new Set();
			this.#state.acting = "";
			this.#state.message = undefined;
			const rows = this.rows;
			this.#state.index = Math.max(
				0,
				rows.findIndex(row => row.node.current),
			);
			this.#state.active = true;
		});
		void this.#refresh(generation);
	}

	async #refresh(generation: number): Promise<void> {
		let refreshed: readonly LineageNode[];
		try {
			refreshed = await this.#source.refresh();
		} catch {
			return;
		}
		if (generation !== this.#generation || !this.active) return;
		const selectedAddress = this.rows[this.#state.index]?.node.address;
		batch(() => {
			this.#nodes[1](refreshed);
			const rows = this.rows;
			if (selectedAddress) {
				const next = rows.findIndex(row => row.node.address === selectedAddress);
				if (next >= 0) this.#state.index = next;
			}
			this.#state.index = Math.min(this.#state.index, Math.max(0, rows.length - 1));
		});
	}

	close(result?: LineageActionResult): void {
		this.#generation++;
		this.#state.acting = "";
		if (!this.active) return;
		this.#state.active = false;
		this.#done(result);
	}

	async #activate(node: LineageNode | undefined): Promise<void> {
		if (!node || this.#state.acting) return;
		if (node.current) {
			this.close({ action: "current" });
			return;
		}
		const generation = this.#generation;
		this.#state.message = undefined;
		const verb = node.pane === "open" ? "Focusing" : "Reopening";
		this.#state.acting = `${verb} ${displaySafe(node.label, 40)}…`;
		try {
			const result = await this.#source.activate(node);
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
			this.#state.message = { text: displaySafe(errorMessage(error), 300), color: "red" };
		}
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if (this.#state.acting) return;
		const rows = this.rows;
		if (!rows.length) return;
		const selected = rows[this.#state.index];
		if (name === "up" || name === "down") {
			this.#state.index = (this.#state.index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
			this.#state.message = undefined;
		} else if (name === "pageup" || name === "pagedown") {
			this.#state.index = Math.max(0, Math.min(rows.length - 1, this.#state.index + (name === "pageup" ? -8 : 8)));
			this.#state.message = undefined;
		} else if (name === "left" && selected) {
			if (selected.hasChildren && !selected.collapsed) {
				this.#state.collapsed = new Set(this.#state.collapsed).add(selected.node.address);
			} else if (selected.node.parentId) {
				const parentIndex = rows.findIndex(row => row.node.address === selected.node.parentId);
				if (parentIndex >= 0) this.#state.index = parentIndex;
			}
			this.#state.message = undefined;
		} else if (name === "right" && selected) {
			if (selected.hasChildren && selected.collapsed) {
				this.#state.collapsed = new Set(
					[...this.#state.collapsed].filter(address => address !== selected.node.address),
				);
			} else if (selected.hasChildren && !selected.collapsed && this.#state.index + 1 < rows.length) {
				this.#state.index++;
			}
			this.#state.message = undefined;
		} else if (name === "return" || name === "enter") {
			void this.#activate(selected?.node);
			return;
		} else {
			return;
		}
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		const width = () => Math.max(20, dimensions().width - 2);
		const rows = createMemo(() => this.rows);
		const budget = () => Math.max(3, Math.min(12, dimensions().height - 10));
		const first = () => Math.max(0, Math.min(rows().length - budget(), this.index - Math.floor(budget() / 2)));
		const enterVerb = () => {
			const node = rows()[this.index]?.node;
			if (node?.current) return "stay";
			if (node?.pane === "open") return "focus";
			if (node?.pane === "closed") return "reopen";
			return "select";
		};
		onCleanup(() => {
			this.#generation++;
			this.#state.active = false;
		});
		return (
			<PickerList visible={this.active} zIndex={props.zIndex ?? 0}>
				<PickerLine>
					<span style={{ bold: true }}>Lineage</span>
					<span style={{ fg: COLORS.dim }}>
						{`  ${rows().length ? this.index + 1 : 0}/${rows().length} · run ${displaySafe(this.#source.runId, 60)}`}
					</span>
				</PickerLine>
				<Show
					when={this.#state.acting}
					fallback={
						<>
							<Show when={this.#state.message}>
								{(message: Accessor<PickerMessage>) => (
									<PickerLine>
										<span style={{ fg: COLORS[message().color] }}>{displaySafe(message().text, 300)}</span>
									</PickerLine>
								)}
							</Show>
							<Index each={rows().slice(first(), first() + budget())}>
								{(row, offset) => (
									<LineageLine
										row={row()}
										selected={first() + offset === this.index}
										width={width()}
										onPick={() => {
											const node = row().node;
											this.#state.index = first() + offset;
											void this.#activate(node);
										}}
									/>
								)}
							</Index>
							<Show when={this.#nodes[0]().length === 1}>
								<PickerLine>
									<span style={{ fg: COLORS.dim }}>{"    (no subagents yet)"}</span>
								</PickerLine>
							</Show>
							<PickerLine>
								<span style={{ fg: COLORS.blue }}>↑↓</span>
								<span style={{ fg: COLORS.dim }}>{" move  "}</span>
								<Show when={this.#nodes[0]().length > 1}>
									<span style={{ fg: COLORS.blue }}>←→</span>
									<span style={{ fg: COLORS.dim }}>{" fold  "}</span>
								</Show>
								<span style={{ fg: COLORS.blue }}>enter</span>
								<span style={{ fg: COLORS.dim }}>{` ${enterVerb()}  `}</span>
								<span style={{ fg: COLORS.blue }}>esc</span>
								<span style={{ fg: COLORS.dim }}>{" close"}</span>
							</PickerLine>
						</>
					}
				>
					{(acting: Accessor<string>) => (
						<PickerLine>
							<span style={{ fg: COLORS.yellow }}>{acting()}</span>
							<span style={{ fg: COLORS.dim }}>{"  Esc cancel"}</span>
						</PickerLine>
					)}
				</Show>
			</PickerList>
		);
	};
}

function LineageLine(props: { row: LineageRow; selected: boolean; width: number; onPick: () => void }) {
	const node = () => props.row.node;
	const label = () => displaySafe(node().label, 40);
	const provider = () => displaySafe(node().agent.split(":")[0] ?? node().agent, 30);
	const status = () => displaySafe(node().status, 30);
	const pane = () => node().pane;
	const paneLabel = () => paneLabels[pane()];
	const room = () => {
		const separatorWidth = 3;
		const used =
			2 +
			stringWidth(props.row.prefix) +
			stringWidth(label()) +
			(provider() ? separatorWidth + stringWidth(provider()) : 0) +
			2 * separatorWidth +
			stringWidth(status()) +
			stringWidth(paneLabel());
		return props.width - used - separatorWidth;
	};
	return (
		<PickerLine onPick={props.onPick}>
			<span style={{ fg: COLORS.blue }}>{props.selected ? "› " : "  "}</span>
			<span style={{ fg: props.selected ? COLORS.blue : COLORS.faint }}>{props.row.prefix}</span>
			<span
				style={{
					fg: props.selected ? COLORS.blue : node().current ? COLORS.cyan : COLORS.text,
					bold: props.selected || props.row.depth === 0,
				}}
			>
				{label()}
			</span>
			<Show when={provider()}>
				<span style={{ fg: COLORS.faint }}>{" · "}</span>
				<span style={{ fg: COLORS.dim }}>{provider()}</span>
			</Show>
			<span style={{ fg: COLORS.faint }}>{" · "}</span>
			<span style={{ fg: COLORS[statusColor(node().status)] }}>{status()}</span>
			<span style={{ fg: COLORS.faint }}>{" · "}</span>
			<span
				style={{
					fg:
						pane() === "current"
							? COLORS.cyan
							: pane() === "open"
								? COLORS.green
								: pane() === "running"
									? COLORS.yellow
									: COLORS.dim,
				}}
			>
				{paneLabel()}
			</span>
			<Show when={room() >= 8 && node().title}>
				<span style={{ fg: COLORS.faint }}>{" · "}</span>
				<span style={{ fg: COLORS.dim }}>{clip(node().title, room())}</span>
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
