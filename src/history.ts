// The threads `/resume` offers: this workspace's saved Pirex runs, most recently active first, read from their files
// alone (no agent is started, no transcript is scanned). Opening one is the pane's business (parent.ts); this module
// only lists, describes and filters.
import fs from "node:fs";
import path from "node:path";
import { attempt, type Effect } from "./effect.ts";
import { Records } from "./domain.ts";
import { realish, readRecordLenient } from "./fsutil.ts";
import { listRuns } from "./inspect.ts";
import { runPaths } from "./layout.ts";
import { probeStoreLock } from "./lock.ts";
import { isLocalInteractiveOwner } from "./rex-session.ts";

export type HistoryThread = {
	readonly runId: string;
	readonly runDir: string;
	/** The run's task on one line, or `(no task yet)`. */
	readonly title: string;
	readonly agent: string;
	/** The recorded outcome (`done`, `failed`, …), `open` while none is recorded, `waiting` during a usage wait. */
	readonly status: string;
	readonly createdAt: string;
	/** When the conversation last changed (its transcript or session), or when the run was created. */
	readonly activeAt: string;
	/** The thread this pane shows now. */
	readonly current: boolean;
	/** Another Pirex process drives it (another pane, or `pirex run`/`resume`). */
	readonly locked: boolean;
	/**
	 * When `locked` is true, whether the holder is a local interactive pane whose liveness can be checked
	 * when opening (reclaiming automatically if its pane disappeared without exiting properly).
	 */
	readonly reclaimable?: boolean;
};

/** A thread opened for this pane but not yet shown: its lock is held and its agent started. */
export type OpenedThread = {
	readonly runDir: string;
	/** The pane commits to the switch: the thread it leaves takes no more work. Synchronous; called once. */
	commit(): void;
	/** The switch was abandoned (or refused): release the thread again. */
	cancel(): Effect.Effect<void, unknown>;
};

/** How a pane lists saved threads and opens one in place of its own (`/resume`). */
export type ThreadHistory = {
	threads: () => readonly HistoryThread[];
	/** Interrupting it releases the thread again. */
	open: (thread: HistoryThread) => Effect.Effect<OpenedThread, unknown>;
};

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function mtime(file: string): number {
	return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

/**
 * The saved threads of `workspace` under `stateDir`, most recently active first (at most `limit`). Runs that never got
 * a task are left out, except the current one. `locked` is probed for each listed thread.
 */
export function workspaceThreads(
	stateDir: string,
	workspace: string,
	{
		current,
		limit = 200,
		probe,
	}: { current?: string | undefined; limit?: number; probe?: (runDir: string) => boolean } = {},
): HistoryThread[] {
	const root = path.resolve(stateDir, "runs");
	// Paths compare as the files they name: a run made through a symlinked workspace (/tmp, /private/tmp) is still this one's.
	const realRoot = realish(root);
	const here = realish(workspace);
	const self = current ? realish(current) : undefined;
	const workspaces = new Map<string, string>();
	const real = (dir: string): string => workspaces.get(dir) ?? workspaces.set(dir, realish(dir)).get(dir)!;
	return listRuns(stateDir, "")
		.flatMap(listing => {
			const runDir = path.join(root, listing.runId);
			const isCurrent = path.join(realRoot, listing.runId) === self;
			if (listing.workspace && real(listing.workspace) !== here) return [];
			if (!listing.task && !isCurrent) return [];
			const paths = runPaths(runDir);
			const changed = Math.max(mtime(paths.transcript), mtime(paths.session));
			const created = Date.parse(listing.createdAt) || 0;
			// An interactive run keeps the result of its last finished turn while a later turn waits for a usage reset.
			const waiting = readRecordLenient(Records.usageWait, paths.usageWait)?.failure.kind === "usage_limit";
			return [
				{
					runId: listing.runId,
					runDir,
					title: oneLine(listing.task ?? "") || "(no task yet)",
					agent: listing.agent,
					status: waiting ? "waiting" : listing.status,
					createdAt: listing.createdAt,
					activeAt: new Date(Math.max(changed, created)).toISOString(),
					current: isCurrent,
					locked: false,
				},
			];
		})
		.sort((a, b) => b.activeAt.localeCompare(a.activeAt) || b.createdAt.localeCompare(a.createdAt))
		.slice(0, limit)
		.map(thread => {
			if (thread.current) return thread;
			let locked = false;
			let reclaimable = false;
			attempt(() => {
				if (probe) locked = probe(thread.runDir);
				else {
					const result = probeStoreLock(runPaths(thread.runDir).lock);
					locked = result.held;
					reclaimable = result.held && isLocalInteractiveOwner(result.owner);
				}
			});
			return { ...thread, locked, ...(reclaimable ? { reclaimable: true } : {}) };
		});
}

/** The threads matching every word of `query` (task, run ID, agent or status), keeping their order. */
export function filterThreads(threads: readonly HistoryThread[], query: string): HistoryThread[] {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	return threads.filter(thread => {
		const text = `${thread.title} ${thread.runId} ${thread.agent} ${thread.status}`.toLowerCase();
		return terms.every(term => text.includes(term));
	});
}

/** Why `thread` cannot be opened in this pane, if it cannot. */
export function unavailable(thread: HistoryThread): string | undefined {
	if (thread.current) return "This pane already shows that thread";
	if (thread.locked && !thread.reclaimable) return "That thread is open in another Pirex process; leave it there first";
	return undefined;
}

/** `just now`, `5m ago`, `3h ago`, `2d ago`, or the date. */
export function ago(iso: string, now = Date.now()): string {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return "";
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 14) return `${days}d ago`;
	return new Date(at).toISOString().slice(0, 10);
}
