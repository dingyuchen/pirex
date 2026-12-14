import type { BoxRenderable, RenderContext } from "@opentui/core";
import stringWidth from "string-width";
import type { Shortcut } from "./keys.js";
import type { ModelChoice } from "../agents/types.js";
import { displaySafe } from "../attachments.js";
import { errorMessage } from "../fsutil.js";
import { directModel, modelEffort } from "../model-choice.js";
import type { Catalog, ModelSource } from "../models.js";
import { PickerList } from "./picker-list.js";
import { span, type Span } from "./style.js";

/** Center each stop over its label, tightening the spacing before falling back to one value. */
function effortBar(levels: readonly string[], value: string | undefined, width: number): Span[][] {
	const index = value === undefined ? -1 : levels.indexOf(value);
	const labels = levels.map(level => displaySafe(level));
	const sizes = labels.map(label => stringWidth(label));
	const available = width - 16;
	let first = 0;
	let last = levels.length - 1;
	let total = sizes.reduce((a, b) => a + b, 0);
	// Keep the active stop in view even for long provider-specific lists.
	while (first < last && total + (last - first) * 2 > available) {
		total -= index - first > last - index ? sizes[first++]! : sizes[last--]!;
	}
	const gap = Math.min(6, Math.floor((available - total) / Math.max(1, last - first)));
	const header = [span("  Effort  "), span("◀  ", "blue")];
	const end = span("  ▶", "blue");
	if (gap < 1 || (first === last && levels.length > 1)) {
		return [
			[span("Effort "), span("◀ ", "blue"), span(displaySafe(value ?? "—"), "red", { bold: true }), span(" ▶", "blue")],
		];
	}
	const track = [...header];
	const names = [span(" ".repeat(13))];
	let tail = 0;
	for (let i = first; i <= last; i++) {
		const half = Math.floor(sizes[i]! / 2);
		const filled = i <= index;
		if (i > first) {
			track.push(span("─".repeat(tail + gap + half), filled ? "red" : "dim"));
			names.push(span(" ".repeat(gap)));
		} else track.push(span(" ".repeat(half)));
		track.push(span(filled ? "●" : "○", filled ? "red" : "dim"));
		names.push(span(labels[i]!, i === index ? "red" : "dim", { bold: i === index }));
		tail = sizes[i]! - half - 1;
	}
	track.push(span(" ".repeat(tail)), end);
	return [track, names];
}

type Lookup = { provider: string; label: string; controller: AbortController; catalog?: Catalog; error?: string };

/** A searchable list of live catalogs. Each preview is cancelled independently. */
export class ModelPicker {
	readonly panel: BoxRenderable;
	#list: PickerList;
	#source: ModelSource;
	#done: (error?: string) => void;
	#lookups: Lookup[] = [];
	#moved = false;
	#loading = "";
	#applying = false;
	#filter = "";
	#index = 0;
	#efforts = new Map<ModelChoice, string | undefined>();
	/** `/model PROVIDER --fresh`: switch without handing off the conversation. */
	#fresh = false;

	constructor(ctx: RenderContext, source: ModelSource, done: (error?: string) => void) {
		this.#source = source;
		this.#done = done;
		this.#list = new PickerList(ctx);
		this.panel = this.#list.panel;
	}

	get active(): boolean {
		return this.panel.visible;
	}

	show(arg = ""): void {
		try {
			this.panel.visible = true;
			this.#cancelLookups();
			this.#efforts.clear();
			this.#loading = this.#filter = "";
			this.#index = 0;
			this.#moved = false;
			const words = arg.split(/\s+/).filter(Boolean);
			this.#fresh = words.includes("--fresh");
			const unknown = words.find(w => w.startsWith("-") && w !== "--fresh");
			if (unknown) throw new Error(`Unknown option ${unknown}. Usage: /model [PROVIDER[:MODEL]] [--fresh]`);
			const [name, ...model] = (words.find(w => !w.startsWith("-")) ?? "").split(":");
			const providers = this.#source.providers();
			if (!providers.length) throw new Error("No providers available. See pirex agents");
			const target = name === "claudecode" ? "claude" : name;
			this.#lookups = providers
				.filter(p => !target || p.id === target)
				.map(p => ({ provider: p.id, label: p.label, controller: new AbortController() }));
			if (!this.#lookups.length) throw new Error(`Unknown or unavailable provider "${name}". See pirex agents`);
			for (const lookup of this.#lookups) void this.#load(lookup, name ? model.join(":") : "");
			this.draw();
		} catch (error) {
			this.close(errorMessage(error));
		}
	}

	#cancelLookups(): void {
		for (const lookup of this.#lookups) lookup.controller.abort();
		this.#lookups = [];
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
			const selected = this.#matches()[this.#index];
			lookup.catalog = catalog;
			const rows = this.#matches();
			this.#index = Math.max(
				0,
				rows.findIndex(({ choice, catalog }) =>
					this.#moved && selected
						? choice === selected.choice && catalog === selected.catalog
						: choice.current && (catalog.context === "active" || this.#lookups.length === 1),
				),
			);
			this.draw();
		} catch (error) {
			if (controller.signal.aborted) return;
			controller.abort();
			this.#failed(lookup, errorMessage(error));
		}
	}

	#failed(lookup: Lookup, message: string): void {
		lookup.error = message;
		if (this.#lookups.every(l => l.error)) this.close(this.#lookups.map(l => l.error).join(" · "));
		else this.draw();
	}

	async #pick(catalog: Catalog, row: ModelChoice): Promise<void> {
		if (this.#applying) return;
		this.#applying = true;
		this.#loading = "Selecting " + row.label + "…";
		this.draw();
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
		if (this.panel.isDestroyed || !this.active) return;
		this.panel.visible = false;
		this.#done(error);
	}

	#matches(): { catalog: Catalog; label: string; choice: ModelChoice }[] {
		const terms = this.#filter.toLowerCase().split(/\s+/);
		return this.#lookups.flatMap(({ catalog, label }) => {
			if (!catalog) return [];
			return catalog.models
				.filter(row => {
					const text = `${catalog.provider}:${row.id} ${row.label} ${row.resolved ?? ""} ${label}`.toLowerCase();
					return terms.every(term => text.includes(term));
				})
				.map(choice => ({ catalog, label, choice }));
		});
	}

	#effort(row: ModelChoice): string | undefined {
		return modelEffort(row, this.#efforts.get(row));
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (this.#applying) return;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		const rows = this.#matches();
		this.#moved = true;
		if (name === "up" || name === "down") {
			if (rows.length) this.#index = (this.#index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
		} else if (name === "left" || name === "right") {
			const row = rows[this.#index]?.choice;
			if (!row?.efforts?.length) return;
			const levels = row.efforts;
			const effort = this.#effort(row);
			const index = effort === undefined ? (name === "left" ? 0 : -1) : levels.indexOf(effort);
			this.#efforts.set(row, levels[(index + levels.length + (name === "left" ? -1 : 1)) % levels.length]);
		} else if (name === "return" || name === "enter") {
			const entry = rows[this.#index];
			if (entry) void this.#pick(entry.catalog, entry.choice);
			return;
		} else if (name === "backspace") {
			this.#filter = this.#filter.slice(0, -1);
			this.#index = 0;
		} else if (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " ") {
			this.#filter += key.sequence;
			this.#index = 0;
		}
		this.draw();
	}

	draw(): void {
		if (!this.active) return;
		const list = this.#list;
		list.clear();
		if (this.#loading) {
			list.line([span(displaySafe(this.#loading), "yellow"), span(this.#applying ? "" : "  Esc cancel", "dim")]);
			return;
		}
		const rows = this.#matches();
		const catalog = rows[this.#index]?.catalog;
		const pending = this.#lookups.filter(l => !l.catalog && !l.error);
		const failed = this.#lookups.filter(l => l.error);
		const combined = this.#lookups.length > 1;
		const width = list.width;
		const height = this.panel.ctx.terminalHeight ?? 24;
		const roomy = height >= 28;
		const budget = Math.max(3, height - 14 - (roomy ? 3 : 0) - Number(!!pending.length) - Number(!!failed.length));
		const title = combined ? "Switch Model" : "Switch Model · " + this.#lookups[0]?.provider;
		list.title(title, this.#index, rows.length);
		list.line([span("  Search: "), span(this.#filter), span("▏", "blue")]);
		if (roomy) list.line([span("          ────────────────────", "dim")]);
		if (catalog && catalog.context !== "active") {
			const how = catalog.context === "new" ? "New session" : "Resumes this provider’s own session";
			const handoff = !catalog.handoff
				? "no handoff (--fresh)"
				: catalog.handoff === "full_thread_summary"
					? "the conversation is handed off with your next message"
					: "what it missed is handed off with your next message";
			list.line([span(`${how} · ${handoff}`, "yellow")]);
		}
		if (pending.length) list.line([span("Loading " + pending.map(l => l.provider).join(", ") + "…", "dim")]);
		if (failed.length) list.line([span("Unavailable: " + failed.map(l => l.provider).join(", "), "yellow")]);
		if (!rows.length && !pending.length) list.line([span("No matches · Backspace to edit", "dim")]);
		list.rows(
			rows.map(({ catalog, label, choice }) => ({
				label: displaySafe(choice.label),
				suffix: choice.current && catalog.context === "active" ? "    (current)" : "",
				...(combined ? { group: catalog, heading: displaySafe(label) } : {}),
			})),
			this.#index,
			budget,
			i => {
				const entry = rows[i]!;
				void this.#pick(entry.catalog, entry.choice);
			},
		);
		const row = rows[this.#index]?.choice;
		if (catalog && row) {
			if (row.efforts?.length) {
				if (roomy) list.line([span(" ")]);
				for (const parts of effortBar(row.efforts, this.#effort(row), width)) list.line(parts);
			} else {
				list.line([span("Effort  ", "dim"), span("Unavailable for this model", "dim")]);
			}
		}
		if (roomy) list.line([span(" ")]);
		list.footer({ effort: !!row?.efforts?.length });
	}
}
