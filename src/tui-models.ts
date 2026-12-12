import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import type { Shortcut } from "./tui-keys.js";
import type { ModelChoice } from "./agents/types.js";
import { displaySafe } from "./attachments.js";
import { errorMessage } from "./fsutil.js";
import type { Catalog, ModelSource } from "./models.js";
import { COLORS, span, styled, type Span } from "./tui-style.js";

function effortLevels(row: ModelChoice): readonly (string | undefined)[] {
	const levels = row.efforts ?? [];
	return row.explicitEffort ? levels : [undefined, ...levels];
}

function effortHint(row: ModelChoice, level: string | undefined): string {
	switch (level) {
		case undefined: return row.defaultEffort ? `Model default (${displaySafe(row.defaultEffort)})` : "Use the model’s default effort";
		case "none": return "No extra reasoning";
		case "minimal": return "Quick responses for simple requests";
		case "low": return "Light reasoning for straightforward tasks";
		case "medium": return "Balance speed and reasoning depth";
		case "high": return "Deeper reasoning for complex tasks";
		case "xhigh": return "Extra reasoning for difficult problems";
		case "max": return "Extended reasoning for demanding tasks";
		case "ultra": return "More time for complex reasoning";
		default: return displaySafe(level);
	}
}

/** Center each stop over its label, tightening the spacing before falling back to one value. */
function effortBar(row: ModelChoice, value: string | undefined, width: number): Span[][] {
	const levels = effortLevels(row);
	const index = levels.indexOf(value);
	const labels = levels.map(level => displaySafe(level ?? "default"));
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
	if (gap < 1 || index < 0 || (first === last && levels.length > 1)) {
		return [[span("Effort "), span("◀ ", "blue"), span(displaySafe(value ?? "default"), "red", { bold: true }), span(" ▶", "blue")]];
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
	const hint = effortHint(row, value);
	return [track, names, [span((width >= 13 + stringWidth(hint) ? " ".repeat(13) : "  ") + hint, "dim")]];
}

/** A keyboard and mouse menu above the composer. Only the selected provider is started. */
export class ModelPicker {
	readonly panel: BoxRenderable;
	#source: ModelSource;
	#done: (error?: string) => void;
	#rows: ModelChoice[] = [];
	#catalog: Catalog | undefined;
	#abort: AbortController | undefined;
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
		this.panel = new BoxRenderable(ctx, {
			visible: false, flexDirection: "column", flexShrink: 0, border: ["top"], borderColor: COLORS.blue,
			paddingLeft: 1, onMouseDown: event => event.preventDefault(),
		});
	}

	get active(): boolean { return this.panel.visible; }

	show(arg = "", { keepFresh = false }: { keepFresh?: boolean } = {}): void {
		try {
			this.panel.visible = true;
			this.#abort?.abort();
			this.#catalog = undefined;
			this.#loading = "";
			const words = arg.split(/\s+/).filter(Boolean);
			this.#fresh = words.includes("--fresh") || (keepFresh && this.#fresh);
			const unknown = words.find(w => w.startsWith("-") && w !== "--fresh");
			if (unknown) throw new Error(`Unknown option ${unknown}. Usage: /model [PROVIDER[:MODEL]] [--fresh]`);
			const [name, ...model] = (words.find(w => !w.startsWith("-")) ?? "").split(":");
			const providers = this.#source.providers();
			if (!providers.length) throw new Error("No providers available. See pirex agents");
			if (!name) this.#list(providers);
			else {
				const provider = providers.find(p => p.id === name) ??
					(name === "claudecode" ? providers.find(p => p.id === "claude") : undefined);
				if (!provider) throw new Error(`Unknown or unavailable provider "${name}". See pirex agents`);
				void this.#load(provider.id, model.join(":"));
			}
		} catch (error) {
			this.close(errorMessage(error));
		}
	}

	#list(rows: ModelChoice[]): void {
		this.#rows = rows;
		this.#efforts.clear();
		this.#filter = "";
		this.#index = Math.max(0, rows.findIndex(r => r.current));
		this.draw();
	}

	async #load(provider: string, direct?: string): Promise<void> {
		const controller = this.#abort = new AbortController();
		this.#loading = "Loading " + provider + " models…";
		this.draw();
		const timeout = setTimeout(() => this.close(provider + " model lookup timed out"), 15000);
		controller.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
		try {
			const catalog = await this.#source.open(provider, controller.signal, { fresh: this.#fresh });
			if (controller.signal.aborted) return;
			clearTimeout(timeout);
			this.#loading = "";
			this.#catalog = catalog;
			if (direct) {
				const choice = catalog.models.find(m => m.id === direct) ?? catalog.models.find(m => m.resolved === direct && m.id !== "default");
				if (!choice) throw new Error(`${provider} does not offer "${direct}". Try /model ${provider}`);
				await this.#pick(choice);
			} else this.#list(catalog.models);
		} catch (error) {
			if (!controller.signal.aborted) this.close(errorMessage(error));
		}
	}

	async #pick(row: ModelChoice): Promise<void> {
		if (this.#loading) return;
		if (!this.#catalog) return this.#load(row.id);
		this.#applying = true;
		this.#loading = "Selecting " + row.label + "…";
		this.draw();
		try {
			await this.#catalog.select(row, this.#effort(row));
			this.close();
		} catch (error) {
			this.close(errorMessage(error));
		}
	}

	close(error?: string): void {
		this.#abort?.abort();
		this.#abort = undefined;
		this.#applying = false;
		this.#catalog = undefined;
		if (this.panel.isDestroyed || !this.active) return;
		this.panel.visible = false;
		this.#done(error);
	}

	#matches(): ModelChoice[] {
		const q = this.#filter.toLowerCase();
		return this.#rows.filter(row => [row.id, row.label, row.resolved].some(s => s?.toLowerCase().includes(q)));
	}

	#effort(row: ModelChoice): string | undefined {
		return this.#efforts.has(row) ? this.#efforts.get(row) : row.effort;
	}

	key(key: Shortcut): void {
		const { name } = key;
		if (this.#applying) return;
		if (name === "escape" || (key.ctrl && name === "c")) return this.close();
		if ((name === "tab" && this.#catalog) || (name === "left" && this.#loading)) return this.show("", { keepFresh: true });
		if (this.#loading) return;
		const rows = this.#matches();
		if (name === "up" || name === "down") {
			if (rows.length) this.#index = (this.#index + rows.length + (name === "up" ? -1 : 1)) % rows.length;
		} else if (this.#catalog && (name === "left" || name === "right")) {
			const row = rows[this.#index];
			if (!row?.efforts?.length) {
				if (name === "left") this.show("", { keepFresh: true });
				return;
			}
			const levels = effortLevels(row);
			const index = levels.indexOf(this.#effort(row));
			this.#efforts.set(row, levels[(index + levels.length + (name === "left" ? -1 : 1)) % levels.length]);
		} else if (name === "return" || name === "enter" || name === "right") {
			const row = rows[this.#index];
			if (row) void this.#pick(row);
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
		const panel = this.panel;
		for (const child of panel.getChildren()) child.destroyRecursively();
		const line = (parts: Span[], click?: () => void) => panel.add(new TextRenderable(panel.ctx, {
			content: styled(parts), height: 1, wrapMode: "none", ...(click ? { onMouseDown: click } : {}),
		}));
		if (this.#loading) {
			line([span(displaySafe(this.#loading), "yellow"), span(this.#applying ? "" : "  Esc cancel", "dim")]);
			return;
		}
		const catalog = this.#catalog;
		const rows = this.#matches();
		const width = (panel.ctx.terminalWidth ?? 80) - 1;
		const height = panel.ctx.terminalHeight ?? 24;
		const roomy = height >= 28;
		const count = Math.min(8, Math.max(2, height - (catalog ? 17 : 14) - (roomy ? 3 : 0)));
		const first = Math.max(0, Math.min(rows.length - count, this.#index - Math.floor(count / 2)));
		const title = catalog ? "Switch Model · " + catalog.provider : "Switch Provider";
		line([span(title, "text", { bold: true }), span(`  ${rows.length ? this.#index + 1 : 0}/${rows.length}`, "dim")]);
		line([span("  Search: "), span(this.#filter), span("▏", "blue")]);
		if (roomy) line([span("          ────────────────────", "dim")]);
		if (catalog && catalog.context !== "active") {
			const how = catalog.context === "new" ? "New session" : "Resumes this provider’s own session";
			const handoff = !catalog.handoff ? "no handoff (--fresh)"
				: catalog.handoff === "full_thread_summary" ? "the conversation is handed off with your next message"
				: "what it missed is handed off with your next message";
			line([span(`${how} · ${handoff}`, "yellow")]);
		}
		if (!rows.length) line([span("No matches · Backspace to edit", "dim")]);
		for (const [offset, row] of rows.slice(first, first + count).entries()) {
			const selected = first + offset === this.#index;
			line([
				span(selected ? "> " : "  ", "blue"),
				span(displaySafe(row.label), selected ? "blue" : "text", { bold: selected }),
				span(row.current ? "    (current)" : "", "dim"),
			], () => { void this.#pick(row); });
		}
		const row = rows[this.#index];
		if (catalog && row) {
			if (row.efforts?.length) {
				if (roomy) line([span(" ")]);
				for (const parts of effortBar(row, this.#effort(row), width)) line(parts);
			} else {
				line([span("Effort  ", "dim"), span("Unavailable for this model", "dim")]);
			}
		}
		if (roomy) line([span(" ")]);
		const hints = width >= 78 ? [span("Keyboard: ", "text", { bold: true })] : [];
		const key = (name: string, action: string) => hints.push(span(name, "blue"), span(" " + action + "  ", "dim"));
		key("↑/↓", width >= 65 ? "Navigate" : "Move");
		if (catalog && row?.efforts?.length) key("←/→", "Effort");
		key("enter", "Select");
		if (catalog && width >= 65) key("tab", "Back");
		key("esc", "Close");
		line(hints);
	}
}
