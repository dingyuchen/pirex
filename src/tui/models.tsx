import { useTerminalDimensions } from "@opentui/solid";
import { batch, createMemo, createSignal, For, onCleanup, Show, type Signal } from "solid-js";
import { createMutable } from "solid-js/store";
import stringWidth from "string-width";
import { pickerNavigation, type Shortcut } from "./keys.ts";
import type { ModelChoice } from "../agents/types.ts";
import { displaySafe } from "../attachments.ts";
import { Cause, type Fiber } from "effect";
import { attempt, Effect, fromSync, Result, runDetached } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { directModel, modelEffort } from "../model-choice.ts";
import type { Catalog, ModelSource } from "../models.ts";
import {
	movePicker,
	PickerFooter,
	PickerLine,
	PickerList,
	PickerRows,
	PickerSearch,
	PickerTitle,
	type PickerViewProps,
} from "./picker-list.tsx";
import { COLORS } from "./style.ts";

/** Center each stop over its label, tightening the spacing before falling back to one value. */
function EffortBar(props: { levels: readonly string[]; value: string | undefined; width: number }) {
	const stops = createMemo(() => {
		const labels = props.levels.map(level => displaySafe(level));
		const sizes = labels.map(label => stringWidth(label));
		const index = props.value === undefined ? -1 : props.levels.indexOf(props.value);
		const available = props.width - 16;
		let first = 0;
		let last = labels.length - 1;
		let total = sizes.reduce((a, b) => a + b, 0);
		// Keep the active stop in view even for long provider-specific lists.
		while (first < last && total + (last - first) * 2 > available) {
			total -= index - first > last - index ? sizes[first++]! : sizes[last--]!;
		}
		const gap = Math.min(6, Math.floor((available - total) / Math.max(1, last - first)));
		if (gap < 1 || (first === last && labels.length > 1)) return [];
		let tail = 0;
		return labels.slice(first, last + 1).map((label, offset) => {
			const i = first + offset;
			const half = Math.floor(sizes[i]! / 2);
			const lead = offset ? "─".repeat(tail + gap + half) : " ".repeat(half);
			tail = sizes[i]! - half - 1;
			const mark = lead + (i <= index ? "●" : "○") + (i === last ? " ".repeat(tail) : "");
			return { label: (offset ? " ".repeat(gap) : "") + label, mark, active: i <= index, selected: i === index };
		});
	});
	return (
		<Show
			when={stops().length}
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
				<For each={stops()}>
					{stop => <span style={{ fg: stop.active ? COLORS.red : COLORS.dim }}>{stop.mark}</span>}
				</For>
				<span style={{ fg: COLORS.blue }}>{"  ▶"}</span>
			</PickerLine>
			<PickerLine>
				{" ".repeat(13)}
				<For each={stops()}>
					{stop => (
						<span style={{ fg: stop.selected ? COLORS.red : COLORS.dim, bold: stop.selected }}>{stop.label}</span>
					)}
				</For>
			</PickerLine>
		</Show>
	);
}

type Lookup = {
	provider: string;
	label: string;
	/** Stops the lookup, or closes the catalog it opened. */
	cancel: () => void;
	catalog: Signal<Catalog | undefined>;
	error: string | undefined;
};

/** A searchable list of live catalogs. Each preview is cancelled independently. */
export class ModelPicker {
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

	constructor(
		private readonly source: ModelSource,
		private readonly done: (error?: string) => void,
		/** A selection failed after its list was dismissed: there is no picker left to close. */
		private readonly failedLate: (error: string) => void = () => {},
	) {}

	get active(): boolean {
		return this.#state.active;
	}

	show(arg = ""): void {
		const shown = attempt(() => {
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
			const providers = this.source.providers();
			if (!providers.length) throw new Error("No providers available. See pirex agents");
			const target = name === "claudecode" ? "claude" : name;
			this.#state.lookups = providers
				.filter(p => !target || p.id === target)
				.map(({ id, label }) => ({
					provider: id,
					label,
					cancel: () => {},
					catalog: createSignal<Catalog>(),
					error: undefined,
				}));
			if (!this.#state.lookups.length) throw new Error(`Unknown or unavailable provider "${name}". See pirex agents`);
			for (const lookup of this.#state.lookups) this.#load(lookup, name ? model.join(":") : "");
		});
		if (Result.isFailure(shown)) {
			this.close(errorMessage(shown.failure));
		}
	}

	#cancelLookups(): void {
		for (const lookup of this.#state.lookups) lookup.cancel();
		this.#state.lookups = [];
	}

	#load(lookup: Lookup, direct: string): void {
		const load = Effect.gen({ self: this }, function* () {
			const catalog = yield* this.source.open(lookup.provider, { fresh: this.#fresh }).pipe(
				Effect.timeout("15 seconds"),
				Effect.mapError(error =>
					Cause.isTimeoutError(error) ? new Error(lookup.provider + " model lookup timed out") : error,
				),
			);
			lookup.cancel = () => runDetached(catalog.close);
			if (direct) {
				const row = yield* fromSync(() => directModel(catalog, direct));
				runDetached(this.#pick(catalog, row));
				return;
			}
			// Preserve the highlighted model when a slower provider inserts rows above it.
			const selected = this.#matches()[this.#state.index];
			batch(() => {
				lookup.catalog[1](catalog);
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
		}).pipe(
			Effect.catch(error =>
				Effect.sync(() => {
					lookup.cancel();
					this.#failed(lookup, errorMessage(error));
				}),
			),
		);
		let loading: Fiber.Fiber<void> | undefined;
		lookup.cancel = () => loading?.interruptUnsafe();
		loading = Effect.runFork(load);
	}

	#failed(lookup: Lookup, message: string): void {
		lookup.error = message;
		if (this.#state.lookups.every(l => l.error)) this.close(this.#state.lookups.map(l => l.error).join(" · "));
	}

	#pick(catalog: Catalog, row: ModelChoice): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.#applying) return;
			this.#applying = true;
			this.#state.loading = "Selecting " + row.label + "…";
			const { lookups } = this.#state;
			const picked = yield* Effect.result(catalog.select(row, this.#effort(row)));
			this.#selected(lookups, Result.isFailure(picked) ? errorMessage(picked.failure) : undefined);
		});
	}

	#selected(lookups: Lookup[], error: string | undefined): void {
		if (this.#state.lookups === lookups) this.close(error);
		// Dismissed meanwhile. The picker may even be open again, with other lookups.
		else if (error) this.failedLate(error);
	}

	close(error?: string): void {
		this.#cancelLookups();
		this.#applying = false;
		if (!this.active) return;
		this.#state.active = false;
		this.done(error);
	}

	#matches(): { catalog: Catalog; label: string; choice: ModelChoice }[] {
		const terms = this.#state.filter.toLowerCase().split(/\s+/);
		return this.#state.lookups.flatMap(lookup => {
			const catalog = lookup.catalog[0]();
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
		const { name } = key;
		if (this.#applying) return;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if (name === "return" || name === "enter" || name === "kpenter") {
			const entry = this.#matches()[this.#state.index];
			if (entry) runDetached(this.#pick(entry.catalog, entry.choice));
			return;
		}
		const direction = pickerNavigation(key);
		if (direction === "up" || direction === "down") {
			this.#moved = true;
			this.#state.index = movePicker(direction, this.#state.index, this.#matches().length)!;
		} else if (direction === "left" || direction === "right") {
			this.#moved = true;
			const row = this.#matches()[this.#state.index]?.choice;
			if (!row?.efforts?.length) return;
			const levels = row.efforts;
			const effort = this.#effort(row);
			const index = effort === undefined ? (direction === "left" ? 0 : -1) : levels.indexOf(effort);
			this.#state.efforts = new Map(this.#state.efforts).set(
				row,
				levels[(index + levels.length + (direction === "left" ? -1 : 1)) % levels.length],
			);
		} else return "textarea";
	}

	readonly View = (props: PickerViewProps & { focused?: boolean }) => {
		const dimensions = useTerminalDimensions();
		const width = () => Math.max(0, dimensions().width - 1);
		const rows = createMemo(() => this.#matches());
		const entry = () => rows()[this.#state.index];
		const providers = (include: (lookup: Lookup) => boolean) =>
			this.#state.lookups
				.filter(include)
				.map(lookup => lookup.provider)
				.join(", ");
		const pending = createMemo(() => providers(lookup => !lookup.catalog[0]() && !lookup.error));
		const failed = createMemo(() => providers(lookup => !!lookup.error));
		const catalog = () => entry()?.catalog;
		const choice = () => entry()?.choice;
		const combined = () => this.#state.lookups.length > 1;
		const roomy = () => dimensions().height >= 28;
		const effort = () => choice()?.efforts?.length;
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
			<PickerList visible={this.active} zIndex={props.zIndex}>
				<Show when={this.#state.loading}>
					<PickerLine color="yellow">{displaySafe(this.#state.loading)}</PickerLine>
				</Show>
				<Show when={!this.#state.loading}>
					<PickerTitle
						title={combined() ? "Switch Model" : "Switch Model · " + this.#state.lookups[0]?.provider}
						index={this.#state.index}
						length={rows().length}
					/>
					<PickerSearch
						focused={props.focused}
						onInput={value => {
							if (value === this.#state.filter) return;
							this.#moved = true;
							batch(() => {
								this.#state.filter = value;
								this.#state.index = 0;
							});
						}}
					/>
					<Show when={roomy()}>
						<PickerLine color="dim">{"          ────────────────────"}</PickerLine>
					</Show>
					<Show when={catalog() && catalog()?.context !== "active"}>
						<PickerLine color="yellow">{catalogHint(catalog()!)}</PickerLine>
					</Show>
					<Show when={pending()}>
						<PickerLine color="dim">{`Loading ${pending()}…`}</PickerLine>
					</Show>
					<Show when={failed()}>
						<PickerLine color="yellow">{`Unavailable: ${failed()}`}</PickerLine>
					</Show>
					<Show when={!rows().length && !pending()}>
						<PickerLine color="dim">No matches · Backspace to edit</PickerLine>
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
							runDetached(this.#pick(entry.catalog, entry.choice));
						}}
					/>
					<Show when={choice() && !effort()}>
						<PickerLine color="dim">Effort Unavailable for this model</PickerLine>
					</Show>
					<Show when={effort()}>
						<Show when={roomy()}>
							<PickerLine> </PickerLine>
						</Show>
						<EffortBar levels={choice()!.efforts!} value={this.#effort(choice()!)} width={width()} />
					</Show>
					<Show when={roomy()}>
						<PickerLine> </PickerLine>
					</Show>
					<PickerFooter width={width()} effort={!!effort()} />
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
