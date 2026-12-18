// Project files for the composer's `@` picker, indexed and ranked by fff (https://github.com/dmtrKovalenko/fff), a native
// typo-tolerant file finder. The index is built off the JS thread when `@` is first typed and rescanned when the picker is
// used again, so an idle pane holds no file watchers. Where fff cannot run (no native library for this machine, or a home
// or root directory, which it refuses to index), files are listed and ranked by `mentions.ts` instead.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Fiber } from "effect";
import { attempt, Effect, fromPromise, fromSync, Result, runDetached } from "../effect.ts";
import { fuzzyMatch } from "./commands.tsx";
import { type FileHit, listProjectFiles, MAX_PROJECT_FILES, rankFiles, walkProjectFiles } from "./mentions.ts";

const RESCAN_AFTER_MS = 10_000;
/** Files shown for a query, as in T3 Code's `@` menu. */
const MAX_HITS = 80;
/** Hits read per search. Weak typo matches among them are dropped, so this is more than the picker shows. */
const SEARCH_PAGE = 1000;
/** fff's base score for one matched character, before bonuses and penalties. */
const CHARACTER_SCORE = 12;
/** fff allows two typos in any query, which in a shorter one matches most of a project. */
const MIN_TYPO_QUERY = 5;
/** Ranks below every file that contains the query's letters in order. */
const TYPO_SCORE = -1000;

// The parts of fff used here. Its declarations import each other without file extensions, which `nodenext` does not
// resolve, so the package's own types arrive as `any`.
type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };
type Finder = {
	fileSearch(
		query: string,
		options: { pageSize: number },
	): Outcome<{ items: { relativePath: string }[]; scores: { baseScore: number }[] }>;
	scanFiles(): Outcome<void>;
	isScanning(): boolean;
	destroy(): void;
};

const run = promisify(execFile);

/** What Git lists under `root` (including symlinks and tracked files that are also ignored), or a bounded walk outside Git. */
const listFiles = Effect.fnUntraced(function* (root: string) {
	const listed = yield* Effect.result(
		fromPromise(signal =>
			run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
				cwd: root,
				encoding: "utf8",
				timeout: 10_000,
				maxBuffer: 64 * 1024 * 1024,
				signal,
			}),
		),
	);
	if (Result.isSuccess(listed)) return listed.success.stdout.split("\0").filter(Boolean);
	return walkProjectFiles(root, MAX_PROJECT_FILES);
});

/** The best matches. Ties keep their order. */
const best = (hits: FileHit[]): FileHit[] => hits.sort((a, b) => b.score - a.score).slice(0, MAX_HITS);

const isFile = (file: string): boolean =>
	Result.getOrElse(
		attempt(() => fs.statSync(file).isFile()),
		() => false,
	);

export class ProjectFileIndex {
	#root: string;
	#finder: Finder | undefined;
	/** fff could not index this directory. */
	#unavailable = false;
	/** Files fff leaves out: symlinks, tracked files that are also ignored, and dotfiles outside Git. */
	#extras: string[] = [];
	/** The listing `#extras` was computed from. */
	#listed = "";
	#refreshedAt = -Infinity;
	#refreshing = false;
	#closed = false;
	#scan: Fiber.Fiber<void> | undefined;

	constructor(cwd: string) {
		this.#root = path.resolve(cwd);
	}

	/** Index the files, or rescan an index older than a few seconds, in the background. `onUpdate` runs when results may have changed. */
	refresh(onUpdate: () => void): void {
		if (this.#closed || this.#refreshing || this.#unavailable) return;
		if (performance.now() - this.#refreshedAt < RESCAN_AFTER_MS) return;
		this.#refreshing = true;
		this.#scan = runDetached(
			this.#scanFiles(onUpdate).pipe(
				Effect.catch(() =>
					Effect.sync(() => {
						this.#unavailable = true;
					}),
				),
				Effect.ensuring(
					Effect.sync(() => {
						this.#refreshing = false;
						this.#refreshedAt = performance.now();
						if (!this.#closed) onUpdate();
					}),
				),
			),
		);
	}

	#scanFiles(onUpdate: () => void): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (this.#finder) this.#finder.scanFiles();
			else {
				const { FileFinder } = yield* fromPromise(() => import("@ff-labs/fff-bun"));
				const created: Outcome<Finder> = yield* fromSync(() =>
					FileFinder.create({
						basePath: this.#root,
						disableContentIndexing: true,
						disableMmapCache: true,
						disableWatch: true,
					}),
				);
				if (!created.ok) return yield* Effect.fail(new Error(created.error));
				this.#finder = created.value;
			}
			while (this.#finder.isScanning()) yield* Effect.sleep("5 millis");
			onUpdate();

			const files = yield* listFiles(this.#root);
			const listed = files.join("\0");
			if (listed === this.#listed) return;
			const indexed = new Set(this.#all(Number.MAX_SAFE_INTEGER));
			this.#extras = files.filter(file => !indexed.has(file) && isFile(path.join(this.#root, file)));
			this.#listed = listed;
		});
	}

	#all(limit: number): string[] {
		const found = this.#finder?.fileSearch("", { pageSize: Math.min(limit, 0xffff_ffff) });
		return found?.ok ? found.value.items.map(item => item.relativePath) : [];
	}

	#list(): string[] {
		return [...new Set([...this.#all(MAX_PROJECT_FILES), ...this.#extras])].slice(0, MAX_PROJECT_FILES);
	}

	/** The files that best match `query`, best first. Without a query, every file up to a limit, recently changed ones first. */
	search(query: string): FileHit[] {
		if (!query) {
			const files = this.#unavailable ? listProjectFiles(this.#root) : this.#list();
			return rankFiles(query, files);
		}
		if (this.#unavailable) return best(rankFiles(query, listProjectFiles(this.#root)));
		if (!this.#finder) return [];
		// fff reads `[` and `{` as glob syntax, and an uppercase letter as a case-sensitive search.
		const name = query.replace(/[[{]/g, "").toLowerCase();
		// It does not match fewer than two characters.
		if (name.length < 2) return best(rankFiles(query, this.#list()));
		const found = this.#finder.fileSearch(name, { pageSize: SEARCH_PAGE });
		if (!found.ok) return best(rankFiles(query, this.#extras));

		// A `:` ends a provider or starts a line number. A file that only resembles it must not replace what was typed.
		const typos = query.length >= MIN_TYPO_QUERY && !query.includes(":");
		const hits: FileHit[] = [];
		for (const [i, item] of found.value.items.entries()) {
			const match = fuzzyMatch(query, item.relativePath);
			if (match) hits.push({ path: item.relativePath, positions: match.positions, score: match.score });
			else if (typos && found.value.scores[i]!.baseScore > name.length * CHARACTER_SCORE * 0.75)
				hits.push({ path: item.relativePath, positions: [], score: TYPO_SCORE });
			if (hits.length >= MAX_HITS) break;
		}
		// Scores place files among delegates. Raise each to the best one below it, so sorting by score keeps fff's order.
		for (let i = hits.length - 2; i >= 0; i--) hits[i]!.score = Math.max(hits[i]!.score, hits[i + 1]!.score);
		const seen = new Set(hits.map(hit => hit.path));
		return best([...hits, ...rankFiles(query, this.#extras).filter(hit => !seen.has(hit.path))]);
	}

	/** Stop any scan and free the native index. Idempotent. */
	close(): void {
		this.#closed = true;
		this.#scan?.interruptUnsafe();
		this.#finder?.destroy();
		this.#finder = undefined;
	}
}
