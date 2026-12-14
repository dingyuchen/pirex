// The composer's slash commands: one table drives /help, the parser in tui/index.ts and the suggestion list above the
// composer, so they cannot drift. Typing `/` opens the list, filtered by a fuzzy subsequence match that favours
// prefixes, word starts and contiguous runs (`/chg` → /changes, `/uf` → /unfold). Arguments complete where their set
// is known: fixed words, attachment numbers and file paths.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoxRenderable, type RenderContext, TextRenderable } from "@opentui/core";
import { displaySafe } from "../attachments.js";
import { COLORS, span, styled, type Span } from "./style.js";

/** Where a command's argument suggestions come from. */
export type ArgumentSource = "paths" | "transcript" | "tray";

export type CommandSpec = {
	readonly name: string;
	readonly aliases?: readonly string[];
	/** The argument hint shown after the name, e.g. `[--staged]`. */
	readonly args?: string;
	/** Whether it does nothing useful without an argument: Enter on its suggestion completes instead of running. */
	readonly required?: boolean;
	/** Words its argument can be. */
	readonly values?: readonly string[];
	/** Other argument suggestions. */
	readonly source?: ArgumentSource;
	/** Whether it takes several arguments (suggestions continue after the first). */
	readonly multiple?: boolean;
	readonly description: string;
};

export const COMMANDS = [
	{
		name: "model",
		args: "[PROVIDER[:MODEL]] [--fresh]",
		description: "search models across providers (use --fresh to skip handoff)",
	},
	{ name: "new", aliases: ["clear"], description: "start a fresh session and clear scrollback" },
	{
		name: "resume",
		args: "[SEARCH]",
		description: "pick a saved thread of this workspace and continue it in this pane",
	},
	{
		name: "lineage",
		description: "browse this run's parent and subagents, and focus or reopen one",
	},
	{
		name: "work",
		args: "collapse|expand|auto",
		required: true,
		values: ["collapse", "expand", "auto"],
		description: "fold or open work logs, or restore automatic folding",
	},
	{
		name: "tools",
		args: "[list|expand|collapse]",
		values: ["collapse", "list", "expand"],
		description: "toggle all tool details, or pick a level",
	},
	{
		name: "attach",
		args: "PATH…|#N",
		required: true,
		source: "paths",
		multiple: true,
		description: "attach files or images (quote paths with spaces), or #N to reuse one",
	},
	{ name: "paste", description: "attach the screenshot on the clipboard (also Ctrl-V)" },
	{
		name: "detach",
		args: "[N|#N|all]",
		values: ["all"],
		source: "tray",
		description: "remove by tray position or displayed number, or clear the tray",
	},
	{
		name: "fold",
		args: "[N|all]",
		values: ["all"],
		source: "transcript",
		description: "fold one picture or all pictures",
	},
	{
		name: "unfold",
		args: "[N|all]",
		values: ["all"],
		source: "transcript",
		description: "expand one picture or all pictures",
	},
	{ name: "changes", description: "show the Git branch and changed files" },
	{
		name: "diff",
		aliases: ["hunk"],
		args: "[--staged]",
		values: ["--staged"],
		description: "review unstaged or staged edits in Hunk",
	},
	{
		name: "find",
		args: "TEXT",
		required: true,
		description: "search the last 20 matching entries in this conversation",
	},
	{ name: "cancel", description: "clear queued steers and stop work or a usage wait" },
	{
		name: "continue",
		description: "carry on now during a usage wait or retry delay (on the provider queued with /model, if any)",
	},
	{ name: "usage", description: "check remaining quota and resets across providers" },
	{ name: "status", description: "show what this pane is attached to" },
	{ name: "help", description: "list the commands and shortcuts" },
	{ name: "exit", aliases: ["quit"], description: "leave and stop subagents (Ctrl-D on an empty line)" },
] as const satisfies readonly CommandSpec[];

export type CommandName = (typeof COMMANDS)[number]["name"];

/** Keys and gestures listed by /help after the commands. */
const KEYS = [
	["Enter", "send when idle, queue above the composer while working"],
	["Ctrl+Enter", "interrupt and send queued messages plus the draft now"],
	["Shift+Enter", "insert a new line"],
	["/", "suggest commands (↑↓ move, Tab complete, Enter run, Esc close)"],
	["@", "mention project files or delegate models (↑↓ move, Tab/Enter insert, Esc close; optional /effort)"],
	["↑↓", "recall sent messages, including after reopening"],
	[
		"Backspace/Del",
		"delete an image pill or detach a file · Backspace with empty input and tray edits the last queued steer",
	],
	[
		"Alt-n/p",
		"select transcript items: work, tools, results, links, tables, handoffs, attachments (Enter opens links and images, j/k or ↑↓ move, ←/→ or ^B/^F pan tables, z open/fold, a attach, Esc back)",
	],
	["Ctrl-c", "clear the line · Alt-X shows command shortcuts"],
	["scroll", "mouse wheel, or PageUp/PageDown"],
] as const;

const specs: readonly CommandSpec[] = COMMANDS;

/** The command `name` (or one of its aliases) names, if any. */
export function findCommand(name: string): (typeof COMMANDS)[number] | undefined {
	return COMMANDS.find(c => c.name === name || (c as CommandSpec).aliases?.includes(name));
}

/** `usage: /name ARGS`, from the table. */
export function usage(name: CommandName): string {
	const command = specs.find(c => c.name === name);
	return `usage: /${name}${command?.args ? " " + command.args : ""}`;
}

/** The lines /help prints. */
export function helpLines(): string[] {
	const commands = specs.map(
		c =>
			[
				`/${c.name}${c.args ? " " + c.args : ""}`,
				c.description + (c.aliases?.length ? ` (or /${c.aliases.join(", /")})` : ""),
			] as const,
	);
	const rows = [...commands, ...KEYS];
	const width = Math.min(24, Math.max(...rows.map(([key]) => key.length)));
	return rows.map(([key, text]) => `${key.padEnd(width)}  ${text}`);
}

// ── Scorer ────────────────────────────────────────────────────────────────

export type Match = { score: number; positions: number[] };

const BOUNDARY = /[\s\-_/.:#@]/;
const isWordStart = (target: string, j: number): boolean => {
	if (j === 0) return true;
	const prev = target[j - 1] ?? "";
	const ch = target[j] ?? "";
	return BOUNDARY.test(prev) || (prev === prev.toLowerCase() && ch !== ch.toLowerCase());
};

/**
 * Whether `query` is a case-insensitive subsequence of `target`, scored: every matched character counts, the first
 * character of `target` and word starts earn more, as does each character that continues a contiguous run; gaps cost a
 * little, and so do unmatched characters (shorter targets win ties). An exact match always ranks first.
 */
export function fuzzyMatch(query: string, target: string): Match | undefined {
	if (!query) return { score: 0, positions: [] };
	const q = query.toLowerCase();
	const t = target.toLowerCase();
	const n = q.length;
	const m = t.length;
	if (n > m) return undefined;
	let qi = 0;
	for (let j = 0; j < m && qi < n; j++) {
		if (t[j] === q[qi]) qi++;
	}
	if (qi < n) return undefined;
	const NONE = -Infinity;
	// best[i][j]: the best score with q[i] matched at t[j]; from[i][j]: where q[i-1] was matched.
	const best: number[][] = [];
	const from: number[][] = [];
	for (let i = 0; i < n; i++) {
		const row = Array.from({ length: m }, () => NONE);
		const back = Array.from({ length: m }, () => -1);
		for (let j = i; j < m; j++) {
			if (t[j] !== q[i]) continue;
			const bonus = 1 + (j === 0 ? 10 : isWordStart(target, j) ? 7 : 0);
			if (i === 0) {
				row[j] = bonus - j * 0.2;
				continue;
			}
			const prev = best[i - 1]!;
			for (let k = i - 1; k < j; k++) {
				const before = prev[k]!;
				if (before === NONE) continue;
				const score = before + bonus + (k === j - 1 ? 6 : -Math.min(5, j - k - 1));
				if (score > row[j]!) {
					row[j] = score;
					back[j] = k;
				}
			}
		}
		best.push(row);
		from.push(back);
	}
	let end = -1;
	let top = NONE;
	best[n - 1]!.forEach((score, j) => {
		if (score > top) {
			top = score;
			end = j;
		}
	});
	if (end < 0) return undefined;
	const positions: number[] = [];
	for (let i = n - 1, j = end; i >= 0; j = from[i]![j]!, i--) positions.unshift(j);
	const exact = q === t ? 100 : 0;
	return { score: top + exact - (m - n) * 0.1, positions };
}

/** The items whose `key` matches `query`, best first (ties keep their order). */
export function rank<T>(query: string, items: readonly T[], key: (item: T) => string): { item: T; match: Match }[] {
	const scored: { item: T; match: Match; index: number }[] = [];
	items.forEach((item, index) => {
		const match = fuzzyMatch(query, key(item));
		if (match) scored.push({ item, match, index });
	});
	return scored
		.sort((a, b) => b.match.score - a.match.score || a.index - b.index)
		.map(({ item, match }) => ({ item, match }));
}

// ── Suggestions ───────────────────────────────────────────────────────────

export type Suggestion = {
	/** What the row shows (and what matched). */
	label: string;
	/** Matched positions in `label`. */
	positions: number[];
	/** Text replacing the completed part of the line. */
	insert: string;
	hint?: string;
	description?: string;
	/** The command, when suggesting commands. */
	command?: CommandSpec;
	/** A directory: completing it continues the path rather than finishing the argument. */
	partial?: boolean;
};

export type Suggestions = {
	kind: "command" | "argument" | "mention";
	/** Where the completed part of the line starts. */
	start: number;
	/** Where the completed part of the line ends (defaults to the end of the line). */
	end?: number;
	/** The word being completed (unquoted). */
	word: string;
	items: Suggestion[];
	/** Optional status shown in the footer (e.g. while discovering models). */
	loading?: string;
};

export type SuggestionSources = {
	cwd: string;
	/** Numbered pictures and files in the transcript. */
	transcript?: () => readonly { number: number; name: string }[];
	/** The tray, in order, with displayed numbers. */
	tray?: () => readonly { number: number; name: string }[];
};

/** Where the last word of `text` starts (outside quotes), and that word unquoted. */
export function lastWord(text: string): { start: number; raw: string; word: string; before: number } {
	let start = 0;
	let quote: string | undefined;
	let words = 0;
	let inWord = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quote) {
			if (ch === quote) quote = undefined;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			if (!inWord) {
				start = i;
				inWord = true;
			}
		} else if (ch === "\\") {
			if (!inWord) {
				start = i;
				inWord = true;
			}
			i++;
		} else if (/\s/.test(ch)) {
			if (inWord) words++;
			inWord = false;
			start = i + 1;
		} else if (!inWord) {
			start = i;
			inWord = true;
		}
	}
	const raw = text.slice(start);
	const word = raw.replace(/\\(.)|["']/g, "$1");
	return { start, raw, word, before: words };
}

/**
 * Quote a path for /attach when its shell-like parser would split or unescape it: double quotes, or backslashes when
 * the path has a double quote itself. `open` leaves the quote open, so a directory can be completed further.
 */
export function quotePath(text: string, open = false): string {
	if (!/[\s"'\\]/.test(text)) return text;
	if (text.includes('"') || text.includes("\\")) return text.replace(/([\s"'\\])/g, "\\$1");
	return '"' + text + (open ? "" : '"');
}

const MAX_ENTRIES = 2000;

/** File and directory names under the directory part of `word`, as completions of `word`. */
function pathSuggestions(word: string, cwd: string): Suggestion[] {
	const slash = word.lastIndexOf("/");
	const dirPart = slash >= 0 ? word.slice(0, slash + 1) : "";
	const base = word.slice(slash + 1);
	const expanded = dirPart === "~/" || dirPart.startsWith("~/") ? path.join(os.homedir(), dirPart.slice(2)) : dirPart;
	const dirPath = path.resolve(cwd, expanded || ".");
	let entries: fs.Dirent[];
	try {
		const dir = fs.opendirSync(dirPath);
		entries = [];
		try {
			for (let entry = dir.readSync(); entry && entries.length < MAX_ENTRIES; entry = dir.readSync())
				entries.push(entry);
		} finally {
			dir.closeSync();
		}
	} catch {
		return [];
	}
	const visible = entries.filter(e => base.startsWith(".") || !e.name.startsWith("."));
	const isDir = (e: fs.Dirent): boolean => {
		if (e.isDirectory()) return true;
		if (!e.isSymbolicLink()) return false;
		try {
			return fs.statSync(path.join(dirPath, e.name)).isDirectory();
		} catch {
			return false;
		}
	};
	const ranked = rank(
		base,
		visible.sort((a, b) => a.name.localeCompare(b.name)),
		e => e.name,
	);
	return ranked.map(({ item, match }) => {
		const dir = isDir(item);
		const full = dirPart + item.name + (dir ? "/" : "");
		return {
			label: item.name + (dir ? "/" : ""),
			positions: match.positions,
			insert: quotePath(full, dir),
			description: dir ? "directory" : "",
			...(dir ? { partial: true } : {}),
		};
	});
}

/** What the list above the composer should offer for `line`, or undefined when it has nothing to offer. */
export function suggest(line: string, sources: SuggestionSources): Suggestions | undefined {
	if (!line.startsWith("/") || line.includes("\n")) return undefined;
	const space = line.search(/\s/);
	if (space < 0) {
		const query = line.slice(1);
		// Offer aliases when filtering, but list each command only once for a bare slash.
		const names = specs.flatMap(command => {
			const aliases = query && command.aliases ? command.aliases : [];
			return [command.name, ...aliases].map(name => ({ name, command }));
		});
		const items = rank(query, names, c => c.name).map(({ item: { name, command }, match }): Suggestion => ({
			label: "/" + name,
			positions: match.positions.map(p => p + 1),
			insert: "/" + name,
			...(command.args ? { hint: command.args } : {}),
			description: command.description,
			command,
		}));
		return items.length ? { kind: "command", start: 0, word: query, items } : undefined;
	}
	const command = findCommand(line.slice(1, space)) as CommandSpec | undefined;
	if (!command) return undefined;
	const argsText = line.slice(space);
	const { start, word, before } = lastWord(argsText);
	if (before > 0 && !command.multiple) return undefined;
	const at = space + start;
	if (command.source === "paths" && !word.startsWith("#")) {
		const items = pathSuggestions(word, sources.cwd);
		return items.length ? { kind: "argument", start: at, word, items } : undefined;
	}
	const choices: { value: string; description?: string }[] = (command.values ?? []).map(value => ({ value }));
	if (command.source === "transcript") {
		for (const a of sources.transcript?.() ?? []) choices.push({ value: String(a.number), description: a.name });
	}
	if (command.source === "tray") {
		(sources.tray?.() ?? []).forEach((a, index) => {
			choices.push({ value: String(index + 1), description: `${a.name} (tray position)` });
			choices.push({ value: "#" + a.number, description: a.name });
		});
	}
	if (command.source === "paths") {
		for (const a of sources.transcript?.() ?? []) choices.push({ value: "#" + a.number, description: a.name });
	}
	const items = rank(word, choices, c => c.value).map(({ item, match }): Suggestion => ({
		label: item.value,
		positions: match.positions,
		insert: item.value,
		...(item.description ? { description: item.description } : {}),
	}));
	return items.length ? { kind: "argument", start: at, word, items } : undefined;
}

/** `line` with `suggestion` completed in place (a command gains a space when it takes arguments). */
export function complete(line: string, found: Suggestions, suggestion: Suggestion): string {
	if (found.kind === "command") return suggestion.insert + (suggestion.command?.args ? " " : "");
	if (found.kind === "mention") {
		const end = found.end ?? line.length;
		return line.slice(0, found.start) + suggestion.insert + " " + line.slice(end);
	}
	return line.slice(0, found.start) + suggestion.insert + (suggestion.partial ? "" : " ");
}

// ── List ──────────────────────────────────────────────────────────────────

/** The suggestion list above the composer. It only draws; ChatUI decides when it shows and handles keys. */
export class SuggestionList {
	readonly panel: BoxRenderable;
	#found: Suggestions | undefined;
	#index = 0;
	/** Whether the person moved the highlight since the list last changed. */
	moved = false;
	#pick: (index: number) => void;

	constructor(ctx: RenderContext, pick: (index: number) => void) {
		this.#pick = pick;
		this.panel = new BoxRenderable(ctx, {
			visible: false,
			flexDirection: "column",
			flexShrink: 0,
			border: ["top"],
			borderColor: COLORS.faint,
			paddingLeft: 1,
			onMouseDown: event => event.preventDefault(),
		});
	}

	get open(): boolean {
		return this.panel.visible && this.#found !== undefined;
	}
	get found(): Suggestions | undefined {
		return this.#found;
	}
	get index(): number {
		return this.#index;
	}
	get selected(): Suggestion | undefined {
		return this.#found?.items[this.#index];
	}

	/** Show `found` (or hide when undefined). The highlight stays put while the typed word is unchanged. */
	show(found: Suggestions | undefined): void {
		const prev = this.#found;
		const prevSelected = prev?.items[this.#index];
		const same = found && prev && found.kind === prev.kind && found.word === prev.word && found.start === prev.start;
		this.#found = found;
		if (!same) {
			// What was typed changed: the best match leads again.
			this.moved = false;
			this.#index = 0;
		} else if (this.moved && prevSelected) {
			const kept = found.items.findIndex(
				item => item.insert === prevSelected.insert && item.label === prevSelected.label,
			);
			if (kept >= 0) this.#index = kept;
		}
		this.#index = Math.min(this.#index, Math.max(0, (found?.items.length ?? 1) - 1));
		this.panel.visible = found !== undefined && (found.items.length > 0 || found.loading !== undefined);
		this.draw();
	}

	move(step: number): void {
		const count = this.#found?.items.length ?? 0;
		if (!count) return;
		this.#index = (this.#index + count + step) % count;
		this.moved = true;
		this.draw();
	}

	draw(): void {
		const panel = this.panel;
		for (const child of panel.getChildren()) child.destroyRecursively();
		const found = this.#found;
		if (!found || !panel.visible) return;
		const rows = found.items;
		if (!rows.length) {
			if (!found.loading) return;
			panel.add(
				new TextRenderable(panel.ctx, {
					content: styled([span(`  ${displaySafe(found.loading, 200)}`, "dim")]),
					height: 1,
					wrapMode: "none",
				}),
			);
			panel.add(
				new TextRenderable(panel.ctx, {
					content: styled([span("Esc close", "faint")]),
					height: 1,
					wrapMode: "none",
				}),
			);
			return;
		}
		const count = Math.min(8, rows.length, Math.max(2, (panel.ctx.terminalHeight ?? 24) - 14));
		const first = Math.max(0, Math.min(rows.length - count, this.#index - Math.floor(count / 2)));
		const shown = rows.slice(first, first + count);
		const room = Math.max(10, (panel.ctx.terminalWidth ?? 80) - 4);
		const maxLabelWidth = found.kind === "mention" ? Math.max(30, Math.floor(room * 0.6)) : 30;
		const width = Math.min(
			maxLabelWidth,
			Math.max(...shown.map(r => r.label.length + (r.hint ? r.hint.length + 1 : 0))),
		);
		shown.forEach((row, offset) => {
			const selected = first + offset === this.#index;
			const label = displaySafe(row.label, 200);
			const parts: Span[] = [span(selected ? "› " : "  ", "blue")];
			const marked = new Set(row.positions);
			let run = "";
			let runMarked = false;
			const flush = () => {
				if (run)
					parts.push(span(run, runMarked ? "cyan" : selected ? "blue" : "text", { bold: runMarked || selected }));
				run = "";
			};
			[...label].forEach((ch, i) => {
				if (marked.has(i) !== runMarked) flush();
				runMarked = marked.has(i);
				run += ch;
			});
			flush();
			const hint = row.hint ? " " + row.hint : "";
			parts.push(span(hint, "dim"));
			const used = 2 + label.length + hint.length;
			const pad = " ".repeat(Math.max(2, width - label.length - hint.length + 2));
			if (row.description) {
				const text = displaySafe(row.description, 300);
				const left = room - used - pad.length;
				if (left > 1) parts.push(span(pad + (text.length > left ? text.slice(0, left - 1) + "…" : text), "dim"));
			}
			panel.add(
				new TextRenderable(panel.ctx, {
					content: styled(parts),
					height: 1,
					wrapMode: "none",
					onMouseDown: () => this.#pick(first + offset),
				}),
			);
		});
		const more = rows.length > count ? `${this.#index + 1}/${rows.length} · ` : "";
		if (found.kind === "mention") {
			const loading = found.loading ? `${found.loading} · ` : "";
			panel.add(
				new TextRenderable(panel.ctx, {
					content: styled([span(`${more}${loading}↑↓ move · Tab/Enter insert · Esc close`, "faint")]),
					height: 1,
					wrapMode: "none",
				}),
			);
			return;
		}
		const enter =
			found.kind === "command" && this.selected?.command?.required
				? "Enter complete"
				: found.kind === "command"
					? "Enter run"
					: "Enter accept";
		panel.add(
			new TextRenderable(panel.ctx, {
				content: styled([span(`${more}↑↓ move · Tab complete · ${enter} · Esc close`, "faint")]),
				height: 1,
				wrapMode: "none",
			}),
		);
	}
}
