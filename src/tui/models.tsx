import { useTerminalDimensions } from "@opentui/solid";
import { type Accessor, batch, createMemo, createSignal, Index, onCleanup, Show } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import type { Shortcut } from "./keys.ts";
import type { ModelChoice } from "../agents/types.ts";
import { displaySafe } from "../attachments.ts";
import { errorMessage } from "../fsutil.ts";
import { directModel, modelEffort } from "../model-choice.ts";
import type { Catalog, ModelSource } from "../models.ts";
import { PickerFooter, PickerLine, PickerList, PickerRows, PickerTitle, type PickerViewProps } from "./picker-list.tsx";
import { COLORS } from "./style.ts";

/** Center each stop over its label, tightening the spacing before falling back to one value. */
function EffortBar(props: { levels: readonly string[]; value: string | undefined; width: number }) {
	const index = () => (props.value === undefined ? -1 : props.levels.indexOf(props.value));
	const labels = createMemo(() => props.levels.map(level => displaySafe(level)));
	const sizes = createMemo(() => labels().map(label => stringWidth(label)));
	const layout = createMemo(() => {
		const available = props.width - 16;
		let first = 0;
		let last = props.levels.length - 1;
		let total = sizes().reduce((a, b) => a + b, 0);
		// Keep the active stop in view even for long provider-specific lists.
		while (first < last && total + (last - first) * 2 > available) {
			total -= index() - first > last - index() ? sizes()[first++]! : sizes()[last--]!;
		}
		const gap = Math.min(6, Math.floor((available - total) / Math.max(1, last - first)));
		return { first, last, gap };
	});
	const shown = () => labels().slice(layout().first, layout().last + 1);
	const half = (i: number) => Math.floor(sizes()[i]! / 2);
	const tail = (i: number) => sizes()[i]! - half(i) - 1;
	return (
		<Show
			when={layout().gap >= 1 && (layout().first !== layout().last || props.levels.length === 1)}
			fallback={
				<PickerLine>
					{"Effort "}
					<span style={{ fg: COLORS.blue }}>{"◀ "}</span>
					<span style={{ fg: COLORS.red, bold: true }}>{displaySafe(props.value ?? "—")}</span>
					<span style={{ fg: COLORS.blue }}>{" ▶"}</span>
				</PickerLine>
			}
		>
			<PickerLine>
				{"  Effort  "}
				<span style={{ fg: COLORS.blue }}>{"◀  "}</span>
				<Index each={shown()}>
					{(_, offset) => {
						const i = () => layout().first + offset;
						const color = () => (i() <= index() ? COLORS.red : COLORS.dim);
						return (
							<>
								<Show when={offset > 0} fallback={" ".repeat(half(i()))}>
									<span style={{ fg: color() }}>{"─".repeat(tail(i() - 1) + layout().gap + half(i()))}</span>
								</Show>
								<span style={{ fg: color() }}>{i() <= index() ? "●" : "○"}</span>
							</>
						);
					}}
				</Index>
				{" ".repeat(tail(layout().last))}
				<span style={{ fg: COLORS.blue }}>{"  ▶"}</span>
			</PickerLine>
			<PickerLine>
				{" ".repeat(13)}
				<Index each={shown()}>
					{(label, offset) => {
						const selected = () => layout().first + offset === index();
						return (
							<>
								<Show when={offset > 0}>{" ".repeat(layout().gap)}</Show>
								<span style={{ fg: selected() ? COLORS.red : COLORS.dim, bold: selected() }}>{label()}</span>
							</>
						);
					}}
				</Index>
			</PickerLine>
		</Show>
	);
}

type Lookup = {
	provider: string;
	label: string;
	controller: AbortController;
	catalog: Accessor<Catalog | undefined>;
	setCatalog: (catalog: Catalog) => void;
	error: string | undefined;
};

/** A searchable list of live catalogs. Each preview is cancelled independently. */
export class ModelPicker {
	#source: ModelSource;
	#done: (error?: string) => void;
	#moved = false;
	#applying = false;
	#state = createMutable({
		active: false,
		lookups: [] as Lookup[],
		loading: "",
		filter: "",
		index: 0,
		efforts: new Map<ModelChoice, string | undefined>(),
	});
	/** `/model PROVIDER --fresh`: switch without handing off the conversation. */
	#fresh = false;

	constructor(source: ModelSource, done: (error?: string) => void) {
		this.#source = source;
		this.#done = done;
	}

	get active(): boolean {
		return this.#state.active;
	}

	show(arg = ""): void {
		try {
			this.#state.active = true;
			this.#cancelLookups();
			this.#state.efforts = new Map();
			this.#state.loading = this.#state.filter = "";
			this.#state.index = 0;
			this.#moved = false;
			const words = arg.split(/\s+/).filter(Boolean);
			this.#fresh = words.includes("--fresh");
			const unknown = words.find(w => w.startsWith("-") && w !== "--fresh");
			if (unknown) throw new Error(`Unknown option ${unknown}. Usage: /model [PROVIDER[:MODEL]] [--fresh]`);
			const [name, ...model] = (words.find(w => !w.startsWith("-")) ?? "").split(":");
			const providers = this.#source.providers();
			if (!providers.length) throw new Error("No providers available. See pirex agents");
			const target = name === "claudecode" ? "claude" : name;
			this.#state.lookups = providers
				.filter(p => !target || p.id === target)
				.map(p => {
					const [catalog, setCatalog] = createSignal<Catalog>();
					return {
						provider: p.id,
						label: p.label,
						controller: new AbortController(),
						catalog,
						setCatalog,
						error: undefined,
					};
				});
			if (!this.#state.lookups.length) throw new Error(`Unknown or unavailable provider "${name}". See pirex agents`);
			for (const lookup of this.#state.lookups) void this.#load(lookup, name ? model.join(":") : "");
		} catch (error) {
			this.close(errorMessage(error));
		}
	}

	#cancelLookups(): void {
		for (const lookup of this.#state.lookups) lookup.controller.abort();
		this.#state.lookups = [];
	}

	async #load(lookup: Lookup, direct: string): Promise<void> {
		const { controller, provider } = lookup;
		const timeout = setTimeout(() => {
			controller.abort();
			this.#failed(lookup, provider + " model lookup timed out");
		}, 15000);
		controller.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
		try {
			const catalog = await this.#source.open(provider, controller.signal, { fresh: this.#fresh });
			if (controller.signal.aborted) return;
			clearTimeout(timeout);
			if (direct) {
				await this.#pick(catalog, directModel(catalog, direct));
				return;
			}
			// Preserve the highlighted model when a slower provider inserts rows above it.
			const selected = this.#matches()[this.#state.index];
			batch(() => {
				lookup.setCatalog(catalog);
				const rows = this.#matches();
				this.#state.index = Math.max(
					0,
					rows.findIndex(({ choice, catalog }) =>
						this.#moved && selected
							? choice === selected.choice && catalog === selected.catalog
							: choice.current && (catalog.context === "active" || this.#state.lookups.length === 1),
					),
				);
			});
		} catch (error) {
			if (controller.signal.aborted) return;
			controller.abort();
			this.#failed(lookup, errorMessage(error));
		}
	}

	#failed(lookup: Lookup, message: string): void {
		lookup.error = message;
		if (this.#state.lookups.every(l => l.error)) this.close(this.#state.lookups.map(l => l.error).join(" · "));
	}

	async #pick(catalog: Catalog, row: ModelChoice): Promise<void> {
		if (this.#applying) return;
		this.#applying = true;
		this.#state.loading = "Selecting " + row.label + "…";
		try {
			await catalog.select(row, this.#effort(row));
			this.close();
		} catch (error) {
			this.close(errorMessage(error));
		}
	}

	close(error?: string): void {
		this.#cancelLookups();
		this.#applying = false;
		if (!this.active) return;
		this.#state.active = false;
		this.#done(error);
	}

	#matches(): { catalog: Catalog; label: string; choice: ModelChoice }[] {
		const terms = this.#state.filter.toLowerCase().split(/\s+/);
		return this.#state.lookups.flatMap(lookup => {
			const catalog = lookup.catalog();
			if (!catalog) return [];
			const { label } = lookup;
			return catalog.models
				.filter(row => {
					const text = `${catalog.provider}:${row.id} ${row.label} ${row.resolved ?? ""} ${label}`.toLowerCase();
					return terms.every(term => text.includes(term));
				})
				.map(choice => ({ catalog, label, choice }));
		});
	}

	#effort(row: ModelChoice): string | undefined {
		return modelEffort(row, this.#state.efforts.get(row));
	}

	key(key: Shortcut & { super?: boolean }): "textarea" | void {
		let { name } = key;
		if (this.#applying) return;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if (name === "return" || name === "enter" || name === "kpenter") {
			const entry = this.#matches()[this.#state.index];
			if (entry) void this.#pick(entry.catalog, entry.choice);
			return;
		}
		// Ctrl-J can arrive as linefeed. Neither form edits a single-line input.
		if (key.meta || key.shift || key.super) return "textarea";
		if (name === "linefeed" || (key.ctrl && (name === "j" || name === "n"))) name = "down";
		else if (key.ctrl && name === "p") name = "up";
		else if (key.ctrl && name === "b") name = "left";
		else if (key.ctrl && name === "f") name = "right";
		else if (key.ctrl) return "textarea";
		if (name === "up" || name === "down") {
			this.#moved = true;
			const rows = this.#matches();
			if (rows.length) this.#state.index = (this.#state.index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
		} else if (name === "left" || name === "right") {
			this.#moved = true;
			const row = this.#matches()[this.#state.index]?.choice;
			if (!row?.efforts?.length) return;
			const levels = row.efforts;
			const effort = this.#effort(row);
			const index = effort === undefined ? (name === "left" ? 0 : -1) : levels.indexOf(effort);
			this.#state.efforts = new Map(this.#state.efforts).set(
				row,
				levels[(index + levels.length + (name === "left" ? -1 : 1)) % levels.length],
			);
		} else return "textarea";
	}

	readonly View = (props: PickerViewProps & { focused?: boolean }) => {
		const dimensions = useTerminalDimensions();
		const width = () => Math.max(0, dimensions().width - 1);
		const rows = createMemo(() => this.#matches());
		const entry = () => rows()[this.#state.index];
		const pending = createMemo(() =>
			this.#state.lookups
				.filter(lookup => !lookup.catalog() && !lookup.error)
				.map(lookup => lookup.provider)
				.join(", "),
		);
		const failed = createMemo(() =>
			this.#state.lookups
				.filter(lookup => lookup.error)
				.map(lookup => lookup.provider)
				.join(", "),
		);
		const combined = () => this.#state.lookups.length > 1;
		const roomy = () => dimensions().height >= 28;
		const effort = () => entry()?.choice.efforts?.length;
		const candidates = () =>
			rows().map(({ catalog, label, choice }) => ({
				label: displaySafe(choice.label),
				suffix: choice.current && catalog.context === "active" ? "    (current)" : "",
				...(combined() ? { group: catalog, heading: displaySafe(label) } : {}),
			}));
		onCleanup(() => {
			this.#state.active = false;
			this.#cancelLookups();
		});
		return (
			<PickerList visible={this.active} zIndex={props.zIndex ?? 0}>
				<Show
					when={this.#state.loading}
					fallback={
						<>
							<PickerTitle
								title={combined() ? "Switch Model" : "Switch Model · " + this.#state.lookups[0]?.provider}
								index={this.#state.index}
								length={rows().length}
							/>
							<box flexDirection="row" height={1}>
								<PickerLine>{"  Search: "}</PickerLine>
								<input
									flexGrow={1}
									focused={props.focused ?? true}
									textColor={COLORS.text}
									cursorColor={COLORS.blue}
									onInput={value => {
										if (value === this.#state.filter) return;
										this.#moved = true;
										batch(() => {
											this.#state.filter = value;
											this.#state.index = 0;
										});
									}}
								/>
							</box>
							<Show when={roomy()}>
								<PickerLine>
									<span style={{ fg: COLORS.dim }}>{"          ────────────────────"}</span>
								</PickerLine>
							</Show>
							<Show when={entry()?.catalog.context !== "active" && entry()?.catalog}>
								{(catalog: Accessor<Catalog>) => (
									<PickerLine>
										<span style={{ fg: COLORS.yellow }}>{catalogHint(catalog())}</span>
									</PickerLine>
								)}
							</Show>
							<Show when={pending()}>
								{(providers: Accessor<string>) => (
									<PickerLine>
										<span style={{ fg: COLORS.dim }}>{`Loading ${providers()}…`}</span>
									</PickerLine>
								)}
							</Show>
							<Show when={failed()}>
								{(providers: Accessor<string>) => (
									<PickerLine>
										<span style={{ fg: COLORS.yellow }}>{`Unavailable: ${providers()}`}</span>
									</PickerLine>
								)}
							</Show>
							<Show when={!rows().length && !pending()}>
								<PickerLine>
									<span style={{ fg: COLORS.dim }}>No matches · Backspace to edit</span>
								</PickerLine>
							</Show>
							<PickerRows
								rows={candidates()}
								width={width()}
								index={this.#state.index}
								budget={Math.max(
									3,
									dimensions().height - 14 - (roomy() ? 3 : 0) - Number(!!pending()) - Number(!!failed()),
								)}
								onPick={index => {
									const entry = rows()[index]!;
									void this.#pick(entry.catalog, entry.choice);
								}}
							/>
							<Show when={entry()?.choice}>
								{(choice: Accessor<ModelChoice>) => (
									<Show
										when={effort()}
										fallback={
											<PickerLine>
												<span style={{ fg: COLORS.dim }}>Effort Unavailable for this model</span>
											</PickerLine>
										}
									>
										<Show when={roomy()}>
											<PickerLine> </PickerLine>
										</Show>
										<EffortBar levels={choice().efforts!} value={this.#effort(choice())} width={width()} />
									</Show>
								)}
							</Show>
							<Show when={roomy()}>
								<PickerLine> </PickerLine>
							</Show>
							<PickerFooter width={width()} effort={!!effort()} />
						</>
					}
				>
					{(loading: Accessor<string>) => (
						<PickerLine>
							<span style={{ fg: COLORS.yellow }}>{displaySafe(loading())}</span>
						</PickerLine>
					)}
				</Show>
			</PickerList>
		);
	};
}

function catalogHint(catalog: Catalog): string {
	const how = catalog.context === "new" ? "New session" : "Resumes this provider’s own session";
	const handoff = !catalog.handoff
		? "no handoff (--fresh)"
		: catalog.handoff === "full_thread_summary"
			? "the conversation is handed off with your next message"
			: "what it missed is handed off with your next message";
	return `${how} · ${handoff}`;
}
