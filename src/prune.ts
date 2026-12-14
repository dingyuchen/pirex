// `pirex prune`: delete finished runs whose last activity is older than a cutoff, with their attachments, transcripts
// and logs.
//
// A run is finished when its parent recorded a result, all mail was delivered, and the
// parent was not cut off mid-turn; a run that was opened but never given a task or a message (plain `pirex`, then
// leaving) counts as finished too. A run whose parent or worker lock is held is never touched: deletion happens while
// this process holds every one of the run's locks, so no Pirex process can open the run meanwhile. The run directory
// is first moved out of `runs/`, so `list` and `attach` never see a half-deleted run; a move left behind by an
// interrupted prune is swept by the next one.
import fs from "node:fs";
import path from "node:path";
import { removeWorktree } from "./worktree.js";
import { listChildren } from "./children.js";
import { endsBusy, readTranscript } from "./transcript.js";
import { Records, type StoreOwner } from "./domain.js";
import { errorMessage, readRecordLenient } from "./fsutil.js";
import { childPaths, runPaths } from "./layout.js";
import { acquireStoreLock, probeStoreLock, type StoreLock, StoreLockedError } from "./lock.js";
import { readInbox } from "./messages.js";

export const DEFAULT_PRUNE_AGE = "30d";

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/** `30d`, `12h`, `90m`, `2w`, `45s` in milliseconds; undefined when `text` is not such an age. */
export function parseAge(text: string): number | undefined {
	const match = /^(\d+)([smhdw])$/.exec(text.trim());
	if (!match?.[1] || !match[2]) return undefined;
	return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

export type PrunedRun = { runId: string; runDir: string; lastActivity: string; bytes: number };
export type KeptRun = {
	runId: string;
	runDir: string;
	lastActivity: string | null;
	reason: "recent" | "locked" | "unfinished" | "unreadable" | "failed";
	detail: string;
};
export type PruneReport = {
	stateDir: string;
	olderThan: string;
	cutoff: string;
	dryRun: boolean;
	/** The runs deleted, or with `dryRun`, the runs that would be. */
	deleted: PrunedRun[];
	kept: KeptRun[];
};

/** Directory where runs being deleted are moved first, outside `runs/`. */
const pruningDir = (stateDir: string): string => path.join(stateDir, ".pruning");

/** Every regular file directly in `dir` (none when it does not exist). */
function filesIn(dir: string): string[] {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter(entry => entry.isFile())
			.map(entry => path.join(dir, entry.name));
	} catch {
		return [];
	}
}

/** The child directories of a run, with or without a readable `child.json`. */
function childDirs(runDir: string): string[] {
	try {
		return fs
			.readdirSync(runPaths(runDir).children, { withFileTypes: true })
			.filter(entry => entry.isDirectory())
			.map(entry => entry.name);
	} catch {
		return [];
	}
}

/** Lock files and their owner records change when a run is merely probed or locked, so they are not activity. */
const isLockFile = (file: string): boolean => /\.lock(-journal)?$|\.owner\.json$/.test(file);

/** The newest modification time among the run's own files and its children's (attachments and locks aside). */
function lastActivity(runDir: string): number {
	const files = [...filesIn(runDir), ...childDirs(runDir).flatMap(id => filesIn(childPaths(runDir, id).dir))].filter(
		file => !isLockFile(file),
	);
	let latest = 0;
	for (const file of files) latest = Math.max(latest, fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
	return latest || fs.statSync(runDir).mtimeMs;
}

function diskBytes(target: string): number {
	const stat = fs.lstatSync(target, { throwIfNoEntry: false });
	if (!stat) return 0;
	if (!stat.isDirectory()) return stat.size;
	let total = 0;
	for (const name of fs.readdirSync(target)) total += diskBytes(path.join(target, name));
	return total;
}

/** Why the run is not finished, or undefined when it is. */
function unfinished(runDir: string): string | undefined {
	const paths = runPaths(runDir);
	const run = readRecordLenient(Records.run, paths.manifest);
	if (!run) return "run.json is missing or unreadable";
	const children = listChildren(runDir);
	const transcript = readTranscript(paths.transcript);
	const result = readRecordLenient(Records.parentResult, paths.result);
	if (!result && (run.task || children.length || transcript.length)) return "the parent has no recorded result";
	const undelivered = children.filter(state => !state.delivered).map(state => state.child.childId);
	if (undelivered.length) return `not delivered to the parent yet: ${undelivered.join(", ")}`;
	const stray = childDirs(runDir).length - children.length;
	if (stray > 0) return `${stray} child director${stray === 1 ? "y has" : "ies have"} no readable child.json`;
	if (
		[paths.inbox, ...children.map(({ child }) => childPaths(runDir, child.childId).inbox)].some(inbox =>
			readInbox(inbox).some(item => !item.delivered),
		)
	) {
		return "an agent inbox has undelivered messages";
	}
	if (endsBusy(transcript)) return "the parent was cut off mid-turn (pirex resume carries on)";
	return undefined;
}

const describeOwner = (what: string, owner: StoreOwner | undefined): string =>
	`${what} lock is held${owner ? ` by ${owner.role} pid ${owner.pid} on ${owner.host} since ${owner.acquiredAt}` : ""}`;

/** The run's lock bases with a name for each: the parent's, then each child's worker lock. */
const lockBases = (runDir: string): { base: string; name: string }[] => [
	{ base: runPaths(runDir).lock, name: "the parent" },
	...childDirs(runDir).map(id => ({ base: childPaths(runDir, id).lock, name: `child ${id}'s worker` })),
];

/** Whether any of the run's locks is held, without taking them (for `--dry-run`). */
function probeHeld(runDir: string): string | undefined {
	for (const { base, name } of lockBases(runDir)) {
		const probe = probeStoreLock(base);
		if (probe.held) return describeOwner(name, probe.owner);
	}
	return undefined;
}

/** Take every lock of the run without waiting; on a held one, release those taken and say which. */
function lockAll(runDir: string, runId: string): StoreLock[] | string {
	const held: StoreLock[] = [];
	for (const { base, name } of lockBases(runDir)) {
		try {
			held.push(acquireStoreLock(base, { role: "prune", info: { runId } }));
		} catch (error) {
			releaseAll(held);
			if (error instanceof StoreLockedError) return describeOwner(name, error.owner);
			throw error;
		}
	}
	return held;
}

function releaseAll(locks: readonly StoreLock[]): void {
	for (const lock of locks) {
		try {
			lock.release();
		} catch {
			// The lock file went with its directory; closing the handle is all that is left, and the release did that.
		}
	}
}

/** Decide one run at a time. A dry run stops before acquiring locks or moving any files. */
function pruneRun(
	runDir: string,
	cutoff: number,
	{ stateDir, olderThan, dryRun }: PruneReport,
	beforeLocks?: (runDir: string) => void,
): KeptRun | PrunedRun {
	const manifest = readRecordLenient(Records.run, runPaths(runDir).manifest);
	const name = path.basename(runDir);
	const runId = manifest?.runId ?? name;
	const workspace = manifest?.workspace;
	let latest: number;
	try {
		latest = lastActivity(runDir);
	} catch (error) {
		return { runId, runDir, lastActivity: null, reason: "unreadable", detail: errorMessage(error) };
	}
	const run = { runId, runDir, lastActivity: new Date(latest).toISOString() };
	const keep = (reason: KeptRun["reason"], detail: string): KeptRun => ({ ...run, reason, detail });
	if (latest > cutoff) return keep("recent", `active within ${olderThan}`);

	// A held lock takes precedence over unfinished records while someone is using the run.
	const held = probeHeld(runDir);
	if (held) return keep("locked", held);
	const why = unfinished(runDir);
	if (why) return keep("unfinished", why);
	if (dryRun) return { ...run, bytes: diskBytes(runDir) };

	beforeLocks?.(runDir);
	let locks: StoreLock[] | string;
	try {
		locks = lockAll(runDir, runId);
	} catch (error) {
		return keep("failed", `could not take its locks: ${errorMessage(error)}`);
	}
	if (typeof locks === "string") return keep("locked", locks);
	try {
		// Recheck under the locks in case the run changed since the probe: used again, or left unfinished.
		const now = lastActivity(runDir);
		if (now > cutoff)
			return { ...keep("recent", `active within ${olderThan}`), lastActivity: new Date(now).toISOString() };
		const still = unfinished(runDir);
		if (still) return keep("unfinished", still);
		const bytes = diskBytes(runDir);
		const moved = path.join(pruningDir(stateDir), name);
		fs.mkdirSync(pruningDir(stateDir), { recursive: true });
		// A nested checkout uses its parent's checkout as its Git root.
		for (const { child } of listChildren(runDir).reverse()) {
			const { worktree } = child;
			if (!worktree || worktree.path !== childPaths(runDir, child.childId).worktree) continue;
			// The parent checkout may already have been removed manually.
			const repoRoot = workspace && !fs.existsSync(worktree.repoRoot) ? workspace : worktree.repoRoot;
			removeWorktree({ ...worktree, repoRoot }, { deleteBranchIfMerged: true });
		}
		fs.renameSync(runDir, moved);
		fs.rmSync(moved, { recursive: true, force: true });
		return { ...run, bytes };
	} catch (error) {
		return keep("failed", errorMessage(error));
	} finally {
		releaseAll(locks);
	}
}

/**
 * Delete the finished runs under `stateDir` whose last activity is older than `olderThan` (an age such as `30d`).
 * With `dryRun`, report what would be deleted and change nothing.
 */
export function pruneRuns(
	stateDir: string,
	{
		olderThan = DEFAULT_PRUNE_AGE,
		dryRun = false,
		now = Date.now(),
		beforeLocks,
	}: {
		olderThan?: string;
		dryRun?: boolean;
		now?: number;
		/** Called just before a run's locks are taken (tests change the run here, as another process could). */
		beforeLocks?: (runDir: string) => void;
	} = {},
): PruneReport {
	const age = parseAge(olderThan);
	if (age === undefined) throw new Error(`--older-than takes an age such as 30d, 12h or 90m, not "${olderThan}"`);
	const root = path.resolve(stateDir);
	const cutoff = now - age;
	const report: PruneReport = {
		stateDir: root,
		olderThan,
		cutoff: new Date(cutoff).toISOString(),
		dryRun,
		deleted: [],
		kept: [],
	};
	// What an interrupted prune left behind.
	if (!dryRun) fs.rmSync(pruningDir(root), { recursive: true, force: true });
	const runsDir = path.join(root, "runs");
	const entries = fs.existsSync(runsDir)
		? fs.readdirSync(runsDir, { withFileTypes: true }).filter(entry => entry.isDirectory())
		: [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const run = pruneRun(path.join(runsDir, entry.name), cutoff, report, beforeLocks);
		if ("reason" in run) report.kept.push(run);
		else report.deleted.push(run);
	}
	if (!dryRun) fs.rmSync(pruningDir(root), { recursive: true, force: true });
	return report;
}

const size = (bytes: number): string =>
	bytes >= 1024 * 1024
		? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
		: bytes >= 1024
			? `${(bytes / 1024).toFixed(1)} KB`
			: `${bytes} B`;

export function formatPrune(report: PruneReport): string {
	const lines: string[] = [];
	const total = report.deleted.reduce((sum, run) => sum + run.bytes, 0);
	const verb = report.dryRun ? "Would delete" : "Deleted";
	const plural = (n: number): string => `${n} run${n === 1 ? "" : "s"}`;
	if (report.deleted.length) {
		lines.push(`${verb} ${plural(report.deleted.length)} (${size(total)}) last active before ${report.cutoff}:`);
		for (const run of report.deleted) lines.push(`  ${run.runId}  ${run.lastActivity}  ${size(run.bytes)}`);
	} else lines.push(`No finished runs last active before ${report.cutoff} in ${report.stateDir}`);
	const old = report.kept.filter(run => run.reason !== "recent");
	if (old.length) {
		lines.push(`Kept ${plural(old.length)} that ${old.length === 1 ? "is" : "are"} old enough:`);
		for (const run of old) lines.push(`  ${run.runId}  ${run.reason}: ${run.detail}`);
	}
	const recent = report.kept.length - old.length;
	if (recent) lines.push(`Kept ${plural(recent)} active within ${report.olderThan}.`);
	return lines.join("\n");
}
