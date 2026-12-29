// Rex session liveness and orphaned-pane lock recovery.
//
// A saved run records the Rex session (`run.rex.sessionId`) that existed when it was created, which may be gone by the
// time the run is reopened with `/resume`, `pirex attach`, or `pirex resume` — or may disappear mid-run. Interactive
// panes inside Rex rebind to their live caller session (`$REX_BLOCK`), and any launch that hits a missing Rex session
// target rebinds once (to `$REX_BLOCK` or a newly created Rex session) and retries.
//
// When a previous interactive pane did not exit properly and left an orphaned local Pirex process still holding
// `parent.lock` after its Rex block disappeared, `reclaimOrphanedPaneLock` verifies via Rex that the block is gone
// or exited before terminating the orphaned holder so `/resume` / `attach` / `resume` can take over safely.
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import fs from "node:fs";
import os from "node:os";
import { Records, type RunManifest, type StoreOwner } from "./domain.ts";
import { errorCode, requireRecord, sleep, writeJsonAtomic } from "./fsutil.ts";
import { runPaths } from "./layout.ts";
import { probeStoreLock } from "./lock.ts";
import * as rex from "./rex.ts";
import { processesUsing } from "./windows.ts";

export type RexSessionDeps = {
	readonly resolveSession?: typeof rex.resolveSession;
	readonly createSession?: typeof rex.createSession;
	readonly blockProcess?: typeof rex.blockProcess;
};

/** Resolve the Rex session holding this process's pane (`$REX_BLOCK`), or undefined when unset or unreachable. */
export function resolveCallerRexSession(
	deps: Pick<RexSessionDeps, "resolveSession"> = {},
): Effect.Effect<string | undefined> {
	return Effect.gen(function* () {
		const blockId = process.env["REX_BLOCK"]?.trim();
		if (!blockId) return undefined;
		const resolveSession = deps.resolveSession ?? rex.resolveSession;
		return Result.getOrUndefined(yield* Effect.result(resolveSession(blockId)));
	});
}

// Concurrent child launches should create at most one replacement session in this process.
const replacements = new Map<string, Effect.Effect<RunManifest["rex"], rex.RexError>>();

function replacement(run: RunManifest, deps: RexSessionDeps): Effect.Effect<RunManifest["rex"], rex.RexError> {
	return Effect.gen(function* () {
		const caller = yield* resolveCallerRexSession(deps);
		if (caller) return { sessionId: caller, created: false };
		const create = deps.createSession ?? rex.createSession;
		return { sessionId: yield* create(`pirex ${run.runId}`, { cwd: run.workspace }), created: true };
	});
}

/**
 * Rebind a run whose recorded Rex session (`failedSessionId`) no longer exists: adopt a newer session already saved
 * in `run.json`, else resolve `$REX_BLOCK`, else create a fresh Rex session for the run. Updates `run.rex` in place
 * and persists `run.json`.
 */
export function rebindDeadRexSession(
	runDir: string,
	run: RunManifest,
	failedSessionId: string,
	{ log, rex: deps = {} }: { log?: (line: string) => void; rex?: RexSessionDeps } = {},
): Effect.Effect<string, unknown> {
	return Effect.gen(function* () {
		const manifestPath = runPaths(runDir).manifest;
		const disk = yield* fromSync(() => requireRecord(Records.run, manifestPath));
		if (disk.rex.sessionId !== failedSessionId) {
			run.rex = disk.rex;
			return disk.rex.sessionId;
		}
		let pending = replacements.get(manifestPath);
		if (!pending) {
			pending = yield* Effect.cached(replacement(run, deps));
			replacements.set(manifestPath, pending);
		}
		const nextRex = yield* pending.pipe(
			Effect.ensuring(
				Effect.sync(() => {
					if (replacements.get(manifestPath) === pending) replacements.delete(manifestPath);
				}),
			),
		);
		// Another pane may have rebound the run or changed its model while Rex answered.
		const base = yield* fromSync(() => requireRecord(Records.run, manifestPath));
		if (base.rex.sessionId !== failedSessionId) {
			run.rex = base.rex;
			return base.rex.sessionId;
		}
		yield* fromSync(() => writeJsonAtomic(manifestPath, { ...base, rex: nextRex }));
		run.rex = nextRex;
		log?.(`Rex session ${failedSessionId} is gone; rebound run ${run.runId} to ${nextRex.sessionId}`);
		return nextRex.sessionId;
	});
}

/** Only local interactive holders can be checked when opening a saved thread. */
export function isLocalInteractiveOwner(
	owner: StoreOwner | undefined,
	role: "parent" | "worker" = "parent",
): owner is StoreOwner {
	return Boolean(
		owner &&
		owner.role === role &&
		owner.interactive === true &&
		(process.platform === "linux" || process.platform === "darwin" || process.platform === "win32") &&
		owner.host === os.hostname() &&
		Number.isInteger(owner.pid) &&
		owner.pid > 1 &&
		owner.pid <= 2147483647 &&
		owner.pid !== process.pid,
	);
}

/**
 * Check whether the Rex block of `owner` is confirmed gone or exited across all live Rex sessions.
 * Returns false whenever the pane is still running or Rex cannot be reached to confirm.
 */
function isOwnerPaneGone(blockId: string, deps: RexSessionDeps): Effect.Effect<boolean> {
	return Effect.gen(function* () {
		const resolveSession = deps.resolveSession ?? rex.resolveSession;
		const blockProcess = deps.blockProcess ?? rex.blockProcess;
		const session = yield* Effect.result(resolveSession(blockId));
		if (Result.isFailure(session)) return rex.isTargetNotFound(session.failure);
		const sessionId = session.success;
		const proc = yield* blockProcess(sessionId, blockId);
		if (proc.state !== "gone") return proc.state === "exited";
		// A moved tab can disappear from that session between the two Rex calls.
		const moved = yield* Effect.result(resolveSession(blockId));
		return Result.isFailure(moved) && rex.isTargetNotFound(moved.failure);
	});
}

// owner.json can survive SIGKILL, and can briefly describe a previous holder during acquisition.
// Require independent evidence that this PID has the locked file open before either signal.
function holdsFile(pid: number, lockBase: string): boolean {
	return Result.getOrElse(
		attempt(() => {
			const file = fs.realpathSync(lockBase + ".lock");
			if (process.platform === "linux") {
				const dir = `/proc/${pid}/fd`;
				return fs.readdirSync(dir).some(fd => {
					return Result.getOrElse(
						attempt(() => {
							return (
								fs.readlinkSync(dir + "/" + fd) === file &&
								/^lock:\s+\d+: POSIX\s+ADVISORY\s+WRITE\s+/m.test(fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"))
							);
						}),
						() => false,
					);
				});
			}
			if (process.platform === "darwin") {
				// macOS only, bounded to 1.5 s, and only while reclaiming the lock of a pane that is already gone.
				// oxlint-disable-next-line pirex/no-spawn-sync
				const result = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-Fp", file], {
					timeout: 1500,
				});
				return result.exitCode === 0 && result.stdout.toString().startsWith(`p${pid}\nf`);
			}
			if (process.platform === "win32") return processesUsing(file).includes(pid);
			return false;
		}),
		() => false,
	);
}

// No block ID is not evidence of a dead pane. On Linux a hung-up pseudo-terminal
// leaves a deleted slave on fd 0. On macOS lsof can report a revoked terminal. Windows has no such evidence.
function terminalGone(pid: number): boolean {
	return Result.getOrElse(
		attempt(() => {
			if (process.platform === "linux")
				return /^\/dev\/pts\/\d+ \(deleted\)$/.test(fs.readlinkSync(`/proc/${pid}/fd/0`));
			if (process.platform === "darwin") {
				// macOS only, bounded to 1.5 s, and only while reclaiming the lock of a pane that is already gone.
				// oxlint-disable-next-line pirex/no-spawn-sync
				const result = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-d", "0", "-Ftn"], {
					timeout: 1500,
				});
				return result.exitCode === 0 && /^n\(revoked\)$/m.test(result.stdout.toString());
			}
			return false;
		}),
		() => false,
	);
}

type Holder = "released" | "releasing" | "same" | "changed";

function sameOwner(lockBase: string, owner: StoreOwner): Holder {
	const probe = probeStoreLock(lockBase);
	if (!probe.held) return "released";
	// A holder removes its owner record just before it lets go of the lock (and a new one writes its own just after).
	if (!probe.owner) return "releasing";
	if (
		probe.owner?.pid === owner.pid &&
		probe.owner?.acquiredAt === owner.acquiredAt &&
		probe.owner.host === owner.host &&
		probe.owner.role === owner.role &&
		probe.owner.blockId === owner.blockId &&
		probe.owner.interactive === true
	)
		return "same";
	return "changed";
}

function waitForRelease(lockBase: string, owner: StoreOwner, timeoutMs: number): Effect.Effect<Holder> {
	return Effect.gen(function* () {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const state = sameOwner(lockBase, owner);
			if (state === "released" || state === "changed" || Date.now() >= deadline) return state;
			yield* sleep(50);
		}
	});
}

/**
 * If `owner` is an orphaned local interactive process whose terminal is confirmed gone/exited, terminate it so the
 * kernel releases `lockBase`. Never touches live panes, non-interactive runs, remote hosts, or unconfirmed holders.
 */
export function reclaimOrphanedPaneLock(
	lockBase: string,
	owner: StoreOwner | undefined,
	{
		log,
		rex: deps = {},
		signal,
		role = "parent",
		termWaitMs = 2000,
		killWaitMs = 1000,
	}: {
		log?: (line: string) => void;
		rex?: RexSessionDeps;
		// Passed down from supervision, which stops cooperatively: see `sleep` in fsutil.ts.
		// oxlint-disable-next-line pirex/no-abort-signal
		signal?: AbortSignal | undefined;
		role?: "parent" | "worker";
		termWaitMs?: number;
		killWaitMs?: number;
	} = {},
): Effect.Effect<boolean, unknown> {
	return Effect.gen(function* () {
		if (!isLocalInteractiveOwner(owner, role)) return false;
		const gone = owner.blockId ? yield* isOwnerPaneGone(owner.blockId, deps) : terminalGone(owner.pid);
		if (!gone) return sameOwner(lockBase, owner) === "released";
		if (signal?.aborted) return yield* Effect.fail(signal.reason);
		let state = sameOwner(lockBase, owner);
		for (const action of ["SIGTERM", "SIGKILL"] as const) {
			if (state === "released") return true;
			if (state === "changed" || !holdsFile(owner.pid, lockBase) || sameOwner(lockBase, owner) !== "same") return false;
			const graceful = action === "SIGTERM";
			log?.(
				graceful
					? `${role} lock held by orphaned pid ${owner.pid} (${owner.blockId ?? "terminal"} is gone); stopping it`
					: `orphaned pid ${owner.pid} did not exit after SIGTERM; sending SIGKILL`,
			);
			const sent = attempt(() => process.kill(owner.pid, action));
			if (Result.isFailure(sent))
				return errorCode(sent.failure) === "ESRCH" && sameOwner(lockBase, owner) === "released";
			state = yield* waitForRelease(lockBase, owner, graceful ? termWaitMs : killWaitMs);
		}
		return state === "released";
	});
}
