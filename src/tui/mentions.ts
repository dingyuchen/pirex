// Composer `@` mention picker: project files under `cwd` and available delegate providers/models.
// Triggers when `@` starts the draft or follows whitespace, up to the current cursor offset on single-line or
// multiline drafts (never mid-word like `foo@bar.com`). Files come from `git ls-files` in Git repositories with a
// bounded filesystem fallback outside Git; delegate models load lazily through `ModelSource` and cache per provider.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listAgents } from "../agents/registry.js";
import type { ModelChoice } from "../agents/types.js";
import type { ModelSource } from "../models.js";
import { fuzzyMatch, quotePath, type Suggestion, type Suggestions } from "./commands.js";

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
	current?: boolean;
};

export type MentionSources = {
	cwd: string;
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

/** Human-readable provider label matching `paneModels`. */
export function providerLabel(name: string): string {
	return name === "claude"
		? "Claude Code"
		: name === "codex"
			? "Codex"
			: name === "agy"
				? "Antigravity (agy)"
				: `${name} (ACP)`;
}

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
	try {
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
	} catch {
		return undefined;
	}
}

function walkProjectFiles(root: string, maxFiles: number): string[] {
	const files: string[] = [];
	const queue: string[] = [""];
	while (queue.length > 0 && files.length < maxFiles) {
		const relDir = queue.shift()!;
		const absDir = relDir ? path.join(root, relDir) : root;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) queue.push(rel);
			} else if (entry.isFile()) {
				files.push(rel);
			} else if (entry.isSymbolicLink()) {
				try {
					if (fs.statSync(path.join(absDir, entry.name)).isFile()) files.push(rel);
				} catch {
					// Ignore broken or unreadable symlinks.
				}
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

// ── Delegate model cache ──────────────────────────────────────────────────

async function fetchProviderModels(source: ModelSource, provider: string, signal: AbortSignal): Promise<ModelChoice[]> {
	if (source.listModels) return source.listModels(provider, signal);
	const local = new AbortController();
	const onAbort = () => local.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const catalog = await source.open(provider, local.signal, { fresh: true });
		return catalog.models;
	} finally {
		signal.removeEventListener("abort", onAbort);
		local.abort();
	}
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
				modelEntries.push({
					kind: "model",
					ref,
					provider: p.id,
					providerLabel: pLabel,
					...(model.label ? { modelLabel: model.label } : {}),
					...(p.current && model.current ? { current: true } : {}),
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
			void (async () => {
				try {
					const models = await fetchProviderModels(source, id, controller.signal);
					if (controller.signal.aborted || this.#closed) return;
					this.#cache.set(id, models);
				} catch {
					if (!controller.signal.aborted && !this.#closed) this.#failed.add(id);
				} finally {
					clearTimeout(timer);
					if (this.#inFlight.get(id) === controller) this.#inFlight.delete(id);
					if (!this.#closed) onUpdate();
				}
			})();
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
	const files = sources.files ?? listProjectFiles(sources.cwd);
	const delegates = sources.delegates ?? [];
	const loading = sources.loading?.length ? "loading models…" : undefined;

	if (!found.query) {
		const delegateItems = delegates.map(d => delegateSuggestion(d, []));
		const fileItems = files.map(f => fileSuggestion(f, []));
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

	const scored: { suggestion: Suggestion; score: number; order: number }[] = [];
	let order = 0;
	for (const d of delegates) {
		const refMatch = fuzzyMatch(found.query, d.ref);
		if (refMatch) {
			scored.push({
				suggestion: delegateSuggestion(
					d,
					refMatch.positions.map(p => p + 1),
				),
				score: refMatch.score,
				order: order++,
			});
			continue;
		}
		if (d.modelLabel) {
			const labelMatch = fuzzyMatch(found.query, d.modelLabel);
			if (labelMatch) {
				scored.push({
					suggestion: delegateSuggestion(d, []),
					score: labelMatch.score - 1,
					order: order++,
				});
				continue;
			}
		}
		const providerMatch = fuzzyMatch(found.query, d.providerLabel);
		if (providerMatch) {
			scored.push({
				suggestion: delegateSuggestion(d, []),
				score: providerMatch.score - 2,
				order: order++,
			});
		}
	}
	for (const f of files) {
		const match = fuzzyMatch(found.query, f);
		if (!match) continue;
		scored.push({
			suggestion: fileSuggestion(
				f,
				match.positions.map(p => p + 1),
			),
			score: match.score,
			order: order++,
		});
	}
	if (!scored.length) return undefined;
	scored.sort((a, b) => b.score - a.score || a.order - b.order);
	return {
		kind: "mention",
		start: found.start,
		end: found.end,
		word: found.query,
		items: scored.map(s => s.suggestion),
		...(loading ? { loading } : {}),
	};
}
