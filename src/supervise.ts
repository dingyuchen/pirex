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
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import { childPaneLabel, childWorkspace } from "./children.ts";
import { readApprovalState } from "./approvals.ts";
import {
	type ChildManifest,
	type Delivery,
	type EventFields,
	type Launch,
	Records,
	type RunEvent,
	type RunManifest,
	type WorkerMissing,
} from "./domain.ts";
import { appendEvent, errorMessage, readRecord, requireRecord, sleep, writeJsonAtomic } from "./fsutil.ts";
import { type ChildPaths, childPaths, runPaths } from "./layout.ts";
import { acquireStoreLock, probeStoreLock, StoreLockedError } from "./lock.ts";
import { forwardedEnv, OWNED_PANE_ENV, REX_SESSION_ENV } from "./lineage.ts";
import { workerPaneArgv } from "./pane.ts";
import * as rex from "./rex.ts";
import { rebindDeadRexSession, reclaimOrphanedPaneLock } from "./rex-session.ts";
import { testHooks } from "./testhooks.ts";

const LOCKED: unique symbol = Symbol("locked");
type Locked = typeof LOCKED;

/**
 * Run `fn` while holding the child store's writer lock, or return `LOCKED` when a worker holds it. A worker checks its
 * launch against `child.json` only under the same lock, so a launch the supervisor ends here can never start work.
 */
function underChildLock<T>(paths: ChildPaths, fn: () => T): Effect.Effect<T | Locked, unknown> {
	return fromSync((): T | Locked => {
		const lock = attempt(() => acquireStoreLock(paths.lock, { role: "supervisor" }));
		if (Result.isFailure(lock)) {
			const error = lock.failure;
			if (error instanceof StoreLockedError) return LOCKED;
			throw error;
		}
		using _lock = lock.success;
		return fn();
	});
}

/**
 * Launches that count toward `maxWorkerLaunches`: those Rex is known to have placed, and those it refused to place (so a
 * Rex that keeps failing ends in `worker_missing` instead of endless relaunches).
 */
const countedLaunches = (manifest: ChildManifest): Launch[] =>
	manifest.launches.filter(launch => launch.blockId !== undefined || launch.placement === "failed");

/** Tuning of the supervisor's polling (tests shorten it). */
export type SupervisorOptions = { pollMs?: number; startupTimeoutMs?: number };

/** The fields of an event about one child, without what the supervisor adds itself. */
type ChildEvent = EventFields<Extract<RunEvent, { childId: string }>>;

/**
 * Wait for the child's result, launching or relaunching its worker when no live worker exists. Returns the recorded
 * result, or `{ status: "worker_missing", ... }` once `maxLaunches` placed launches ended without a result.
 *
 * Every change to the launch history happens under the child store's lock, and a launch is recorded (`placement:
 * "pending"`) before Rex is asked to place it, so a parent that dies in between finds the record, and the block by its
 * label, when it resumes.
 */
export function superviseChild({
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
	// Cooperative stop between supervision steps: see `sleep` in fsutil.ts.
	// oxlint-disable-next-line pirex/no-abort-signal
	signal?: AbortSignal | undefined;
	log?: (line: string) => void;
	options?: SupervisorOptions | undefined;
}): Effect.Effect<Delivery, unknown> {
	return Effect.gen(function* () {
		const checkAbort = () => {
			if (!signal?.aborted) return;
			const error = new Error("Supervision cancelled", { cause: signal.reason });
			error.name = "AbortError";
			throw error;
		};
		const paths = childPaths(runDir, childId);
		const events = runPaths(runDir).events;
		const hooks = testHooks();
		const pollMs = options.pollMs ?? 300;
		const startupTimeoutMs = options.startupTimeoutMs ?? hooks.startupTimeoutMs ?? 60_000;
		const maxLaunches = run.maxWorkerLaunches ?? 2;
		let nextOwnerCheck = 0;
		let lockSeenForLaunch: number | undefined;
		let waitedForExit: number | undefined;
		const approvalsSeen = new Set<string>();
		/** Report approval requests of a live worker that were not reported yet. */
		const watchApprovals = (manifest: ChildManifest): void => {
			const found = Result.getOrUndefined(attempt(() => readApprovalState(runDir, childId)));
			if (!found?.live) return;
			for (const request of found.state.requests) {
				if (approvalsSeen.has(request.id)) continue;
				approvalsSeen.add(request.id);
				log(
					`child ${childId} needs approval: ${request.summary}. Answer y or n in its pane ("${childPaneLabel(childId, manifest.name, found.state.launch)}").`,
				);
			}
		};
		const event = (value: ChildEvent): void => appendEvent(events, { at: new Date().toISOString(), childId, ...value });
		const readManifest = (): ChildManifest => requireRecord(Records.child, paths.manifest);

		/** Under the lock: end launch `n` with `reason` unless it already ended. */
		const endLaunch = (n: number, reason: string, extra: Pick<Partial<Launch>, "placement"> = {}) =>
			underChildLock(paths, () => {
				if (readRecord(Records.childResult, paths.result)) return;
				const manifest = readManifest();
				const launch = manifest.launches.find(entry => entry.n === n);
				if (!launch || launch.ended) return;
				Object.assign(launch, extra);
				launch.ended = { at: new Date().toISOString(), reason };
				writeJsonAtomic(paths.manifest, manifest);
				event({ type: "worker_missing", launch: n, reason });
				log(`child ${childId}: ${reason}`);
			});

		/** With the worker lock free, explain why a placed launch ended, or wait another poll. */
		const missingReason = (launch: Launch) =>
			Effect.gen(function* () {
				// The worker's exit record survives the removal of its pane.
				const exited = readRecord(Records.launchExit, paths.launchExit(launch.n));
				if (exited) return `worker exited (code ${exited.code}) without a result`;

				const released = lockSeenForLaunch === launch.n;
				if (released && waitedForExit !== launch.n) {
					// Allow one poll for the worker to publish its exit record after releasing the lock.
					waitedForExit = launch.n;
					return undefined;
				}

				const proc = yield* rex.launchProcess(launch.sessionId, launch.blockId);
				if (proc.state === "exited") return `worker exited (code ${proc.exitCode}) without a result`;
				if (proc.state === "gone") return "worker pane is gone";
				if (released) return "worker released its store without a result";
				if (Date.now() - Date.parse(launch.at) < startupTimeoutMs) return undefined;
				return `worker did not start within ${startupTimeoutMs} ms`;
			});

		for (;;) {
			checkAbort();
			const result = readRecord(Records.childResult, paths.result);
			if (result) return result;

			const probe = probeStoreLock(paths.lock);
			const manifest = readManifest();
			const last = manifest.launches.at(-1);
			if (probe.held) {
				if (probe.owner?.role === "worker") {
					lockSeenForLaunch = probe.owner.launch ?? last?.n;
					// A surviving orphan would otherwise keep the supervisor waiting forever.
					if (probe.owner.childId === childId && probe.owner.interactive && Date.now() >= nextOwnerCheck) {
						nextOwnerCheck = Date.now() + 30_000;
						if (yield* reclaimOrphanedPaneLock(paths.lock, probe.owner, { role: "worker", signal, log })) continue;
					}
				}
				watchApprovals(manifest);
				yield* sleep(pollMs, signal);
				continue;
			}

			if (last && last.ended === undefined && last.blockId === undefined) {
				// Recorded but not confirmed: the parent died after asking Rex for the block and before saving its ID.
				const listed = yield* Effect.result(rex.listBlocks(last.sessionId));
				const blocks = Result.getOrElse(listed, error => (rex.isTargetNotFound(error) ? [] : undefined));
				checkAbort();
				const block = blocks?.find(entry => entry.label === last.label);
				const age = Date.now() - Date.parse(last.at);
				if (block) {
					const adopted = yield* underChildLock(paths, () => {
						const current = readManifest();
						const launch = current.launches.find(entry => entry.n === last.n);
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
					if (adopted === LOCKED) yield* sleep(pollMs, signal);
				} else if (blocks !== undefined || age >= startupTimeoutMs) {
					yield* endLaunch(last.n, `placement not confirmed: no Rex block labelled "${last.label}"`, {
						placement: "unconfirmed",
					});
				} else {
					yield* sleep(pollMs, signal);
				}
				continue;
			}

			if (last && last.ended === undefined) {
				const reason = yield* missingReason(last);
				checkAbort();
				// A worker that takes the lock after endLaunch sees its launch ended and refuses to run.
				if (reason === undefined || (yield* endLaunch(last.n, reason)) === LOCKED) yield* sleep(pollMs, signal);
				continue;
			}

			checkAbort();
			// No live launch: give up, or record the next launch before asking Rex to place it.
			const next = yield* underChildLock(paths, (): WorkerMissing | Launch | undefined => {
				checkAbort();
				if (readRecord(Records.childResult, paths.result)) return undefined;
				const current = readManifest();
				if (current.launches.some(launch => launch.ended === undefined)) return undefined; // look again
				const placed = countedLaunches(current);
				if (placed.length >= maxLaunches) {
					return {
						status: "worker_missing",
						childId,
						reason: `no result after ${placed.length} worker launch(es): ${placed
							.map(launch => launch.ended?.reason ?? "unknown")
							.join("; ")}`,
					};
				}
				const n = current.launches.length + 1;
				const launch: Launch = {
					n,
					at: new Date().toISOString(),
					sessionId: run.rex.sessionId,
					label: childPaneLabel(childId, current.name, n),
					placement: "pending",
				};
				current.launches.push(launch);
				writeJsonAtomic(paths.manifest, current);
				return launch;
			});
			if (next === LOCKED || next === undefined) {
				if (next === LOCKED) yield* sleep(pollMs, signal);
				continue;
			}
			if ("status" in next) return next;
			checkAbort();

			const { n, label } = next;
			const workspace = childWorkspace(run, manifest);
			const argv = workerPaneArgv({ runDir, childId, n });
			let sessionId = next.sessionId;
			const place = (targetSessionId: string) =>
				rex.runInSession(targetSessionId, argv, {
					cwd: workspace,
					label,
					env: {
						...forwardedEnv(),
						[OWNED_PANE_ENV]: "1",
						[REX_SESSION_ENV]: targetSessionId,
					},
				});
			const placement = yield* Effect.result(
				place(sessionId).pipe(
					Effect.catch(error =>
						Effect.gen(function* () {
							if (signal?.aborted || !rex.isTargetNotFound(error)) return yield* Effect.fail(error);
							sessionId = yield* rebindDeadRexSession(runDir, run, sessionId, { log });
							checkAbort();
							// Save the retry target before placement so a restarted supervisor can adopt the pane.
							const current = readManifest();
							const retry = current.launches.find(entry => entry.n === n);
							if (!retry || retry.ended) return undefined;
							retry.sessionId = sessionId;
							writeJsonAtomic(paths.manifest, current);
							return yield* place(sessionId);
						}).pipe(Effect.catchDefect(Effect.fail)),
					),
				),
			);
			if (Result.isFailure(placement)) {
				const error = placement.failure;
				checkAbort();
				yield* endLaunch(n, `placement failed: ${errorMessage(error)}`, { placement: "failed" });
				return yield* Effect.fail(error);
			}
			const placed = placement.success;
			if (!placed) continue;
			checkAbort();
			if (hooks.crashAfterPlacement) process.kill(process.pid, "SIGKILL");
			// Only this supervisor writes child.json, and a worker never depends on the block ID: no lock needed here.
			const current = readManifest();
			const launch = current.launches.find(entry => entry.n === n);
			if (launch && launch.blockId === undefined) {
				Object.assign(launch, placed, { sessionId, placement: "placed" } satisfies Partial<Launch>);
				writeJsonAtomic(paths.manifest, current);
			}
			event({ type: n === 1 ? "worker_launched" : "worker_relaunched", launch: n, ...placed });
			log(`child ${childId}: worker ${n > 1 ? "re" : ""}launched in Rex block ${placed.blockId}`);
			checkAbort();
			yield* sleep(pollMs, signal);
		}
	});
}
