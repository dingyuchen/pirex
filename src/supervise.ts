// The supervisor of one delegated child: it launches the child's worker in a Rex pane, watches it, relaunches it when it
// goes missing, and returns the child's recorded result.
//
// Every change to a child's launch history is made while holding the child's worker lock, and a launch is recorded
// (`placement: "pending"`) before Rex is asked to place it, so a parent that dies in between finds the record, and the
// block by its label, when it resumes. A worker checks its launch against `child.json` under the same lock (fencing),
// so a launch the supervisor gave up on can never start work.
//
// While it waits, the supervisor watches the child's `approval.json`: a child that waits for a `y`/`n` in a pane nobody
// looks at is reported to the parent (its log: a note in the parent's pane, or stderr) once per request.
import { readApprovalState } from "./approvals.js";
import {
	type ChildManifest,
	type Delivery,
	type Launch,
	Records,
	type RunEvent,
	type RunManifest,
	type WorkerMissing,
} from "./domain.js";
import { appendEvent, errorMessage, readRecord, sleep, writeJsonAtomic } from "./fsutil.js";
import { type ChildPaths, childPaths, runPaths } from "./layout.js";
import { acquireStoreLock, probeStoreLock, StoreLockedError } from "./lock.js";
import { readVersioned, requireVersioned, VERSIONED } from "./migrate.js";
import { workerPaneArgv } from "./pane.js";
import * as rex from "./rex.js";
import { HOOKS_ENV, testHooks } from "./testhooks.js";

/**
 * Pirex's own settings, passed on to worker panes (which otherwise start from the login shell's environment): which
 * agents file and binaries to use, and test hooks. None of them are secrets; Rex saves them with the pane.
 */
const FORWARDED_ENV = ["PIREX_IMAGE_PROTOCOL", "PIREX_AGENTS_FILE", "PIREX_CODEX_BIN", "PIREX_CLAUDE_BIN", "PIREX_REX_BIN", HOOKS_ENV];
const forwardedEnv = (): Record<string, string> =>
	Object.fromEntries(FORWARDED_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));

function abortError(signal: AbortSignal): Error {
	const error = new Error("Supervision cancelled", { cause: signal.reason });
	error.name = "AbortError";
	return error;
}

const LOCKED: unique symbol = Symbol("locked");
type Locked = typeof LOCKED;

/**
 * Run `fn` while holding the child store's writer lock, or return `LOCKED` when a worker holds it. A worker checks its
 * launch against `child.json` only under the same lock, so a launch the supervisor ends here can never start work.
 */
async function underChildLock<T>(paths: ChildPaths, fn: () => T | Promise<T>): Promise<T | Locked> {
	let lock;
	try {
		lock = acquireStoreLock(paths.lock, { role: "supervisor" });
	} catch (error) {
		if (error instanceof StoreLockedError) return LOCKED;
		throw error;
	}
	try {
		return await fn();
	} finally {
		lock.release();
	}
}

const launchLabel = (childId: string, n: number): string => `pirex ${childId}${n > 1 ? ` #${n}` : ""}`;
/** Launches that Rex is known to have placed; only these count toward `maxWorkerLaunches`. */
const placedLaunches = (manifest: ChildManifest): Launch[] => manifest.launches.filter((launch) => launch.blockId !== undefined);

/** Tuning of the supervisor's polling (tests shorten it). */
export type SupervisorOptions = { pollMs?: number; startupTimeoutMs?: number };

/** Omit `K` from each member of union `T`. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** The fields of an event about one child, without what the supervisor adds itself. */
type ChildEvent = DistributiveOmit<Extract<RunEvent, { childId: string }>, "at" | "childId">;

/**
 * Wait for the child's result, launching or relaunching its worker when no live worker exists. Returns the recorded
 * result, or `{ status: "worker_missing", ... }` once `maxLaunches` placed launches ended without a result.
 *
 * Every change to the launch history happens under the child store's lock, and a launch is recorded (`placement:
 * "pending"`) before Rex is asked to place it, so a parent that dies in between finds the record, and the block by its
 * label, when it resumes.
 */
export async function superviseChild({
	run,
	runDir,
	childId,
	signal,
	log = () => {},
	options = {},
}: {
	run: RunManifest;
	runDir: string;
	childId: string;
	signal?: AbortSignal | undefined;
	log?: (line: string) => void;
	options?: SupervisorOptions | undefined;
}): Promise<Delivery> {
	const paths = childPaths(runDir, childId);
	const events = runPaths(runDir).events;
	const hooks = testHooks();
	const pollMs = options.pollMs ?? 300;
	const startupTimeoutMs = options.startupTimeoutMs ?? hooks.startupTimeoutMs ?? 60_000;
	const maxLaunches = run.maxWorkerLaunches ?? 2;
	let lockSeenForLaunch: number | undefined;
	let waitedForExit: number | undefined;
	const approvalsSeen = new Set<string>();
	/** Report approval requests of a live worker that were not reported yet. */
	const watchApprovals = (): void => {
		let found;
		try {
			found = readApprovalState(runDir, childId);
		} catch {
			return;
		}
		if (!found?.live) return;
		for (const request of found.state.requests) {
			if (approvalsSeen.has(request.id)) continue;
			approvalsSeen.add(request.id);
			log(`child ${childId} needs approval: ${request.summary}. Answer y or n in its pane ("${launchLabel(childId, found.state.launch)}").`);
		}
	};
	const event = (value: ChildEvent): void => appendEvent(events, { at: new Date().toISOString(), childId, ...value });
	const readManifest = (): ChildManifest => requireVersioned(VERSIONED.child, paths.manifest);

	/** Under the lock: end launch `n` with `reason` unless it already ended. */
	const endLaunch = (n: number, reason: string, extra: Pick<Partial<Launch>, "placement"> = {}) =>
		underChildLock(paths, async () => {
			if (readVersioned(VERSIONED.childResult, paths.result)) return;
			const manifest = readManifest();
			const launch = manifest.launches.find((entry) => entry.n === n);
			if (!launch || launch.ended) return;
			Object.assign(launch, extra);
			launch.ended = { at: new Date().toISOString(), reason };
			writeJsonAtomic(paths.manifest, manifest);
			event({ type: "worker_missing", launch: n, reason });
			log(`child ${childId}: ${reason}`);
		});

	for (;;) {
		if (signal?.aborted) throw abortError(signal);
		const result = readVersioned(VERSIONED.childResult, paths.result);
		if (result) return result;

		const probe = probeStoreLock(paths.lock);
		const manifest = readManifest();
		const last = manifest.launches.at(-1);
		if (probe.held) {
			if (probe.owner?.role === "worker") lockSeenForLaunch = probe.owner.launch ?? last?.n;
			watchApprovals();
			await sleep(pollMs);
			continue;
		}

		if (last && last.ended === undefined && last.blockId === undefined) {
			// Recorded but not confirmed: the parent died after asking Rex for the block and before saving its ID.
			let blocks: rex.Block[] | undefined;
			try {
				blocks = await rex.listBlocks(run.rex.sessionId);
			} catch {}
			const block = blocks?.find((entry) => entry.label === last.label);
			const age = Date.now() - Date.parse(last.at);
			if (block) {
				const adopted = await underChildLock(paths, () => {
					const current = readManifest();
					const launch = current.launches.find((entry) => entry.n === last.n);
					if (!launch || launch.ended || launch.blockId) return;
					Object.assign(launch, {
						...(block.window_id === undefined ? {} : { windowId: block.window_id }),
						blockId: block.block_id,
						placement: "adopted",
					} satisfies Partial<Launch>);
					writeJsonAtomic(paths.manifest, current);
					event({ type: "worker_adopted", launch: last.n, blockId: block.block_id });
					log(`child ${childId}: found unrecorded launch ${last.n} in Rex block ${block.block_id}`);
				});
				if (adopted === LOCKED) await sleep(pollMs);
			} else if (blocks !== undefined || age >= startupTimeoutMs) {
				await endLaunch(last.n, `placement not confirmed: no Rex block labelled "${last.label}"`, { placement: "unconfirmed" });
			} else {
				await sleep(pollMs);
			}
			continue;
		}

		if (last && last.ended === undefined) {
			// The pane goes on as a shell after its worker exits, so "running" says nothing about the worker. How the
			// worker process ended comes from the exit record its pane wrapper writes; the pane's own state only tells
			// a closed pane (or one whose wrapper died) apart from one still starting.
			const exited = readRecord(Records.launchExit, paths.launchExit(last.n));
			// The OS releases the worker lock before the shell can publish its exit record.
			// Allow one poll for that atomic rename, then fall back to the pane/lock evidence.
			if (!exited && lockSeenForLaunch === last.n && waitedForExit !== last.n) {
				waitedForExit = last.n;
				await sleep(pollMs);
				continue;
			}
			const proc = exited ? undefined : await rex.launchProcess(run.rex.sessionId, last.blockId);
			const age = Date.now() - Date.parse(last.at);
			const starting =
				!exited &&
				lockSeenForLaunch !== last.n &&
				(proc?.state === "running" || proc?.state === "unknown") &&
				age < startupTimeoutMs;
			if (starting) {
				await sleep(pollMs);
				continue;
			}
			const reason = exited
				? `worker exited (code ${exited.code}) without a result`
				: proc?.state === "exited"
					? `worker pane exited (code ${proc.exitCode}) without a result`
					: proc?.state === "gone"
						? "worker pane is gone"
						: lockSeenForLaunch === last.n
							? "worker released its store without a result"
							: `worker did not start within ${startupTimeoutMs} ms`;
			// A worker that takes the lock after this sees its launch ended and refuses to run.
			if ((await endLaunch(last.n, reason)) === LOCKED) await sleep(pollMs);
			continue;
		}

		// No live launch: give up, or record the next launch before asking Rex to place it.
		const next = await underChildLock(
			paths,
			async (): Promise<{ missing: WorkerMissing } | { launch: Launch } | undefined> => {
				if (readVersioned(VERSIONED.childResult, paths.result)) return undefined;
				const current = readManifest();
				if (current.launches.some((launch) => launch.ended === undefined)) return undefined; // look again
				const placed = placedLaunches(current);
				if (placed.length >= maxLaunches) {
					return {
						missing: {
							status: "worker_missing",
							childId,
							reason: `no result after ${placed.length} worker launch(es): ${placed
								.map((launch) => launch.ended?.reason ?? "unknown")
								.join("; ")}`,
						},
					};
				}
				const n = current.launches.length + 1;
				const launch: Launch = {
					n,
					at: new Date().toISOString(),
					sessionId: run.rex.sessionId,
					label: launchLabel(childId, n),
					placement: "pending",
				};
				current.launches.push(launch);
				writeJsonAtomic(paths.manifest, current);
				return { launch };
			},
		);
		if (next === LOCKED || next === undefined) {
			if (next === LOCKED) await sleep(pollMs);
			continue;
		}
		if ("missing" in next) return next.missing;

		const { n, label } = next.launch;
		const argv = workerPaneArgv({
			runDir,
			childId,
			n,
			exitRecord: paths.launchExit(n),
			workspace: run.workspace,
			closeOnExit: run.keepWorkerPanes === false,
		});
		let placed: rex.Placement;
		try {
			placed = await rex.runInSession(run.rex.sessionId, argv, {
				cwd: run.workspace,
				label,
				env: forwardedEnv(),
			});
		} catch (error) {
			await endLaunch(n, `placement failed: ${errorMessage(error)}`, { placement: "failed" });
			throw error;
		}
		if (hooks.crashAfterPlacement) process.kill(process.pid, "SIGKILL");
		// Only this supervisor writes child.json, and a worker never depends on the block ID: no lock needed here.
		const current = readManifest();
		const launch = current.launches.find((entry) => entry.n === n);
		if (launch && launch.blockId === undefined) {
			Object.assign(launch, placed, { placement: "placed" } satisfies Partial<Launch>);
			writeJsonAtomic(paths.manifest, current);
		}
		event({ type: n === 1 ? "worker_launched" : "worker_relaunched", launch: n, ...placed });
		log(`child ${childId}: worker ${n > 1 ? "re" : ""}launched in Rex block ${placed.blockId}`);
		await sleep(pollMs);
	}
}
