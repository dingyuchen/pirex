// Composer `@` mention picker: project files under `cwd` and available delegate providers/models (including `/effort`
// thinking-level variants matched directly by fuzzy search). Triggers when `@` starts the draft or follows whitespace,
// up to the current cursor offset on single-line or multiline drafts (never mid-word like `foo@bar.com`). The chat searches
// files with fff (`file-index.ts`). The fallback here lists them with `git ls-files` in Git repositories and a bounded
// filesystem walk outside Git. Delegate models load lazily through `ModelSource` and cache per provider.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listAgents, providerLabel } from "../agents/registry.ts";
import type { ModelChoice } from "../agents/types.ts";
import { attempt, Effect, Result } from "../effect.ts";
import { modelEffort } from "../model-choice.ts";
import type { ModelSource } from "../models.ts";
import { fuzzyMatch, quotePath, type Suggestion, type Suggestions } from "./commands.tsx";

export const MAX_PROJECT_FILES = 5000;
const FILE_CACHE_TTL_MS = 5000;
const MAX_FILE_CACHE_ENTRIES = 16;
const MODEL_LOOKUP_TIMEOUT_MS = 15_000;
const BARE_DELEGATE_LEAD = 4;
const BARE_FILE_LEAD = 4;
const SKIP_DIRS = new Set([".git", "node_modules", ".pirex", "dist"]);

export type MentionRange = {
	/** UTF-16 index of the `@` character. */
	start: number;
	/** UTF-16 index of the cursor (end of the mention token). */
	end: number;
	/** Query text between `@` and the cursor. */
	query: string;
};

export type DelegateMention = {
	kind: "provider" | "model";
	/** Reference inserted after `@`, e.g. `codex` or `codex:gpt-5.4`. */
	ref: string;
	provider: string;
	providerLabel: string;
	modelLabel?: string;
	/** Resolved model ID when `ref` uses an alias (e.g. Claude aliases). */
	resolved?: string;
	current?: boolean;
	/** Supported thinking/effort levels for a model mention. */
	efforts?: readonly string[];
	/** Active effort level for this model, if known. */
	effort?: string;
	/** Provider-reported default effort level for this model, if known. */
	defaultEffort?: string;
	explicitEffort?: boolean;
};

export type FileHit = {
	/** Relative to the project directory. */
	path: string;
	/** Matched positions in `path`. */
	positions: number[];
	/** On `fuzzyMatch`'s scale, to rank among delegates. */
	score: number;
};

export type MentionSources = {
	cwd: string;
	/** Finds project files for a query, best first (defaults to `rankFiles` over `files`). */
	searchFiles?: (query: string) => readonly FileHit[];
	/** Pre-listed relative project files (defaults to `listProjectFiles(cwd)`). */
	files?: readonly string[];
	/** Available delegate providers and already-discovered models. */
	delegates?: readonly DelegateMention[];
	/** Providers whose model catalogs are still loading. */
	loading?: readonly string[];
};

export type ExcludedRange = {
	/** Inclusive UTF-16 index. */
	readonly start: number;
	/** Exclusive UTF-16 index. */
	readonly end: number;
};

/** Locate an active `@query` token ending at `cursor` (UTF-16 index), ignoring characters inside `excluded` ranges (e.g. image pills). */
export function findMention(
	text: string,
	cursor: number,
	excluded: readonly ExcludedRange[] = [],
): MentionRange | undefined {
	const end = Math.max(0, Math.min(cursor, text.length));
	if (excluded.some(range => range.start < end && end < range.end)) return undefined;
	for (let i = end - 1; i >= 0; i--) {
		if (excluded.some(range => range.start <= i && i < range.end)) return undefined;
		const ch = text[i]!;
		if (/\s/.test(ch)) return undefined;
		if (ch === "@") {
			if (i === 0 || /\s/.test(text[i - 1]!) || excluded.some(range => range.end === i)) {
				return { start: i, end, query: text.slice(i + 1, end) };
			}
			return undefined;
		}
	}
	return undefined;
}

/** Format a project file path for `@` insertion, quoting paths with spaces or special characters. */
export function formatFileMention(filePath: string): string {
	return "@" + quotePath(filePath);
}

export { providerLabel };

/** Available providers discovered without spawning any external CLI. */
export function defaultProviders(): ModelChoice[] {
	return listAgents()
		.filter(a => a.available)
		.map(a => ({ id: a.name, label: providerLabel(a.name) }));
}

// ── Project files ─────────────────────────────────────────────────────────

type CachedFiles = { at: number; maxFiles: number; files: string[] };
const fileCache = new Map<string, CachedFiles>();

export function clearProjectFileCache(cwd?: string): void {
	if (cwd === undefined) fileCache.clear();
	else fileCache.delete(path.resolve(cwd));
}

function gitLsFiles(root: string, maxFiles: number): string[] | undefined {
	return Result.getOrUndefined(
		attempt(() => {
			const raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
				cwd: root,
				encoding: "utf8",
				timeout: 2000,
				maxBuffer: 16 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const seen = new Set<string>();
			const files: string[] = [];
			for (const part of raw.split("\0")) {
				if (!part) continue;
				const normalized = part.replace(/\\/g, "/");
				if (seen.has(normalized)) continue;
				seen.add(normalized);
				files.push(normalized);
				if (files.length >= maxFiles) break;
			}
			return files.sort((a, b) => a.localeCompare(b));
		}),
	);
}

export function walkProjectFiles(root: string, maxFiles: number): string[] {
	const files: string[] = [];
	const queue: string[] = [""];
	while (queue.length > 0 && files.length < maxFiles) {
		const relDir = queue.shift()!;
		const absDir = relDir ? path.join(root, relDir) : root;
		const entries = Result.getOrUndefined(attempt(() => fs.readdirSync(absDir, { withFileTypes: true })));
		if (!entries) continue;
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) queue.push(rel);
			} else if (entry.isFile()) {
				files.push(rel);
			} else if (entry.isSymbolicLink()) {
				// Ignore broken or unreadable symlinks.
				attempt(() => {
					if (fs.statSync(path.join(absDir, entry.name)).isFile()) files.push(rel);
				});
			}
		}
	}
	return files.sort((a, b) => a.localeCompare(b));
}

/**
 * Relative file paths under `cwd`, bounded to `maxFiles` and cached briefly per directory.
 * Uses `git ls-files` inside Git repos and falls back to a recursive filesystem walk otherwise.
 */
export function listProjectFiles(cwd: string, options?: { maxFiles?: number; ttlMs?: number }): string[] {
	const maxFiles = Math.max(1, options?.maxFiles ?? MAX_PROJECT_FILES);
	const ttlMs = options?.ttlMs ?? FILE_CACHE_TTL_MS;
	const root = path.resolve(cwd);
	const cached = fileCache.get(root);
	const now = Date.now();
	if (cached && cached.maxFiles === maxFiles && now - cached.at < ttlMs) return cached.files;
	const files = gitLsFiles(root, maxFiles) ?? walkProjectFiles(root, maxFiles);
	if (fileCache.size >= MAX_FILE_CACHE_ENTRIES && !fileCache.has(root)) {
		const oldest = fileCache.keys().next().value;
		if (oldest !== undefined) fileCache.delete(oldest);
	}
	fileCache.set(root, { at: now, maxFiles, files });
	return files;
}

/** Score the `files` that contain the letters of `query` in order. */
export function rankFiles(query: string, files: readonly string[]): FileHit[] {
	const hits: FileHit[] = [];
	for (const file of files) {
		const match = fuzzyMatch(query, file);
		if (match) hits.push({ path: file, positions: match.positions, score: match.score });
	}
	return hits;
}

// ── Delegate model cache ──────────────────────────────────────────────────

function fetchProviderModels(
	source: ModelSource,
	provider: string,
	signal: AbortSignal,
): Effect.Effect<ModelChoice[], unknown> {
	if (source.listModels) return source.listModels(provider, signal);
	return Effect.acquireUseRelease(
		Effect.sync(() => new AbortController()),
		local =>
			Effect.map(
				source.open(provider, AbortSignal.any([signal, local.signal]), { fresh: true }),
				catalog => catalog.models,
			),
		local => Effect.sync(() => local.abort()),
	);
}

/** Session-scoped cache for delegate providers and asynchronously discovered models. */
export class MentionModelCache {
	#source: ModelSource | undefined;
	#timeoutMs: number;
	#cache = new Map<string, readonly ModelChoice[]>();
	#inFlight = new Map<string, AbortController>();
	#failed = new Set<string>();
	#closed = false;

	constructor(source?: ModelSource, options?: { timeoutMs?: number }) {
		this.#source = source;
		this.#timeoutMs = options?.timeoutMs ?? MODEL_LOOKUP_TIMEOUT_MS;
	}

	/** Providers currently loading their model catalogs. */
	loading(): string[] {
		return [...this.#inFlight.keys()];
	}

	/** Synchronously build delegate mention entries from available providers plus any already-cached models. */
	delegates(): DelegateMention[] {
		const providers = this.#source ? this.#source.providers() : defaultProviders();
		const providerEntries: DelegateMention[] = [];
		const modelEntries: DelegateMention[] = [];
		const seenProviders = new Set<string>();
		const seenModels = new Set<string>();
		for (const p of providers) {
			if (!p.id || seenProviders.has(p.id)) continue;
			seenProviders.add(p.id);
			const pLabel = p.label || providerLabel(p.id);
			providerEntries.push({
				kind: "provider",
				ref: p.id,
				provider: p.id,
				providerLabel: pLabel,
				...(p.current ? { current: true } : {}),
			});
			for (const model of this.#cache.get(p.id) ?? []) {
				if (!model.id || model.id === "default") continue;
				const ref = `${p.id}:${model.id}`;
				if (seenModels.has(ref)) continue;
				seenModels.add(ref);
				const efforts = model.efforts?.filter((e, i, arr) => Boolean(e) && arr.indexOf(e) === i);
				const active = Boolean(p.current && model.current);
				const effort = active ? modelEffort(model) : undefined;
				const defaultEffort = model.defaultEffort ?? (!active && model.explicitEffort ? model.effort : undefined);
				modelEntries.push({
					kind: "model",
					ref,
					provider: p.id,
					providerLabel: pLabel,
					...(model.label ? { modelLabel: model.label } : {}),
					...(model.resolved ? { resolved: model.resolved } : {}),
					...(active ? { current: true } : {}),
					...(efforts?.length ? { efforts } : {}),
					...(effort && efforts?.includes(effort) ? { effort } : {}),
					...(defaultEffort && efforts?.includes(defaultEffort) ? { defaultEffort } : {}),
					...(model.explicitEffort ? { explicitEffort: true } : {}),
				});
			}
		}
		return [...providerEntries, ...modelEntries];
	}

	/** Trigger background model discovery for any uncached providers and notify `onUpdate` as each settles. */
	ensureLoaded(onUpdate: () => void): void {
		const source = this.#source;
		if (!source || this.#closed) return;
		for (const provider of source.providers()) {
			const id = provider.id;
			if (!id || this.#cache.has(id) || this.#inFlight.has(id) || this.#failed.has(id)) continue;
			const controller = new AbortController();
			this.#inFlight.set(id, controller);
			const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
			timer.unref?.();
			Effect.runFork(
				Effect.gen({ self: this }, function* () {
					const loaded = yield* Effect.result(fetchProviderModels(source, id, controller.signal));
					if (controller.signal.aborted || this.#closed) return;
					if (Result.isFailure(loaded)) this.#failed.add(id);
					else this.#cache.set(id, loaded.success);
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							clearTimeout(timer);
							if (this.#inFlight.get(id) === controller) this.#inFlight.delete(id);
							if (!this.#closed) onUpdate();
						}),
					),
				),
			);
		}
	}

	/** Abort all in-flight model discovery requests. Idempotent. */
	close(): void {
		this.#closed = true;
		for (const controller of this.#inFlight.values()) controller.abort();
		this.#inFlight.clear();
	}
}

// ── Ranking & suggestions ─────────────────────────────────────────────────

function delegateSuggestion(item: DelegateMention, positions: number[]): Suggestion {
	return {
		label: "@" + item.ref,
		positions,
		insert: "@" + item.ref,
		description: `${item.kind === "model" ? "model" : "provider"} · ${item.providerLabel}`,
	};
}

function effortSuggestion(model: DelegateMention, level: string, positions: number[]): Suggestion {
	const full = `@${model.ref}/${level}`;
	const tags: string[] = ["effort"];
	if (level === model.effort) tags.push("current");
	if (level === model.defaultEffort) tags.push("default");
	tags.push(model.providerLabel);
	return {
		label: full,
		positions,
		insert: full,
		description: tags.join(" · "),
	};
}

type Scored = { suggestion: Suggestion; score: number };

/** Prefer the first matching spelling. Only the displayed reference can supply highlight positions. */
function scoreDelegate(query: string, model: DelegateMention, scored: Scored[]) {
	const spellings: [string, number][] = [[model.ref, 0]];
	if (model.resolved) spellings.push([`${model.provider}:${model.resolved}`, 0.5]);
	if (model.modelLabel) spellings.push([model.modelLabel, 1]);

	spellings.push([model.providerLabel, 2]);

	function match(level?: string, baseScore?: number): number | undefined {
		for (const [name, penalty] of spellings) {
			if (level && penalty === 2) continue;
			const found = fuzzyMatch(query, level ? name + "/" + level : name);
			if (!found) continue;
			const positions = penalty ? [] : found.positions.map(p => p + 1);
			let score = found.score - penalty;
			if (level) {
				// Until the query reaches past the slash keep efforts in provider order, below their base.
				const last = found.positions.at(-1) ?? -1;
				if (last < name.length) score = (baseScore ?? score) - 1.5;
				else if (last === name.length) score = Math.round((score + level.length * 0.1) * 10) / 10;
				scored.push({ suggestion: effortSuggestion(model, level, positions), score });
			} else scored.push({ suggestion: delegateSuggestion(model, positions), score });
			return score;
		}
		return undefined;
	}

	const base = match();
	if (model.kind === "model") {
		for (const level of model.efforts ?? []) if (level) match(level, base);
	}
}

function fileSuggestion(filePath: string, positions: number[]): Suggestion {
	return {
		label: "@" + filePath,
		positions,
		insert: formatFileMention(filePath),
		description: "file",
	};
}

/** Suggest project files and delegate models for an active `@` mention at `cursor`, or undefined when none applies. */
export function suggestMentions(
	text: string,
	cursor: number,
	sources: MentionSources,
	excluded: readonly ExcludedRange[] = [],
): Suggestions | undefined {
	const found = findMention(text, cursor, excluded);
	if (!found) return undefined;
	const files = sources.searchFiles
		? sources.searchFiles(found.query)
		: rankFiles(found.query, sources.files ?? listProjectFiles(sources.cwd));
	const delegates = sources.delegates ?? [];
	const loading = sources.loading?.length ? "loading models…" : undefined;

	if (!found.query) {
		const delegateItems = delegates.map(d => delegateSuggestion(d, []));
		const fileItems = files.map(f => fileSuggestion(f.path, []));
		const items = [
			...delegateItems.slice(0, BARE_DELEGATE_LEAD),
			...fileItems.slice(0, BARE_FILE_LEAD),
			...delegateItems.slice(BARE_DELEGATE_LEAD),
			...fileItems.slice(BARE_FILE_LEAD),
		];
		return items.length
			? { kind: "mention", start: found.start, end: found.end, word: "", items, ...(loading ? { loading } : {}) }
			: undefined;
	}

	const scored: Scored[] = [];
	for (const delegate of delegates) scoreDelegate(found.query, delegate, scored);
	for (const file of files) {
		const positions = file.positions.map(p => p + 1);
		scored.push({ suggestion: fileSuggestion(file.path, positions), score: file.score });
	}
	if (!scored.length) {
		const colon = found.query.indexOf(":");
		const loadingProvider = colon > 0 ? found.query.slice(0, colon) : undefined;
		if (loadingProvider && sources.loading?.includes(loadingProvider)) {
			return {
				kind: "mention",
				start: found.start,
				end: found.end,
				word: found.query,
				items: [],
				loading: "loading models…",
			};
		}
		return undefined;
	}
	scored.sort((a, b) => b.score - a.score);
	return {
		kind: "mention",
		start: found.start,
		end: found.end,
		word: found.query,
		items: scored.map(s => s.suggestion),
		...(loading ? { loading } : {}),
	};
}
