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
import fs from "node:fs";
import os from "node:os";
import { Records, type RunManifest, type StoreOwner } from "./domain.js";
import { errorCode, requireRecord, sleep, writeJsonAtomic } from "./fsutil.js";
import { runPaths } from "./layout.js";
import { probeStoreLock } from "./lock.js";
import * as rex from "./rex.js";

export type RexSessionDeps = {
	readonly resolveSession?: typeof rex.resolveSession;
	readonly createSession?: typeof rex.createSession;
	readonly blockProcess?: typeof rex.blockProcess;
};

/** Resolve the Rex session holding this process's pane (`$REX_BLOCK`), or undefined when unset or unreachable. */
export async function resolveCallerRexSession(
	deps: Pick<RexSessionDeps, "resolveSession"> = {},
): Promise<string | undefined> {
	const blockId = process.env["REX_BLOCK"]?.trim();
	if (!blockId) return undefined;
	const resolveSession = deps.resolveSession ?? rex.resolveSession;
	try {
		return await resolveSession(blockId);
	} catch {
		return undefined;
	}
}

// Concurrent child launches should create at most one replacement session in this process.
const replacements = new Map<string, Promise<RunManifest["rex"]>>();

async function replacement(run: RunManifest, deps: RexSessionDeps): Promise<RunManifest["rex"]> {
	const caller = await resolveCallerRexSession(deps);
	if (caller) return { sessionId: caller, created: false };
	const create = deps.createSession ?? rex.createSession;
	return { sessionId: await create(`pirex ${run.runId}`, { cwd: run.workspace }), created: true };
}

/**
 * Rebind a run whose recorded Rex session (`failedSessionId`) no longer exists: adopt a newer session already saved
 * in `run.json`, else resolve `$REX_BLOCK`, else create a fresh Rex session for the run. Updates `run.rex` in place
 * and persists `run.json`.
 */
export async function rebindDeadRexSession(
	runDir: string,
	run: RunManifest,
	failedSessionId: string,
	{ log, rex: deps = {} }: { log?: (line: string) => void; rex?: RexSessionDeps } = {},
): Promise<string> {
	const manifestPath = runPaths(runDir).manifest;
	const disk = requireRecord(Records.run, manifestPath);
	if (disk.rex.sessionId !== failedSessionId) {
		run.rex = disk.rex;
		return disk.rex.sessionId;
	}
	let pending = replacements.get(manifestPath);
	if (!pending) {
		pending = replacement(run, deps);
		replacements.set(manifestPath, pending);
	}
	let nextRex: RunManifest["rex"];
	try {
		nextRex = await pending;
	} finally {
		if (replacements.get(manifestPath) === pending) replacements.delete(manifestPath);
	}
	// Another pane may have rebound the run or changed its model while Rex answered.
	const base = requireRecord(Records.run, manifestPath);
	if (base.rex.sessionId !== failedSessionId) {
		run.rex = base.rex;
		return base.rex.sessionId;
	}
	writeJsonAtomic(manifestPath, { ...base, rex: nextRex });
	run.rex = nextRex;
	log?.(`Rex session ${failedSessionId} is gone; rebound run ${run.runId} to ${nextRex.sessionId}`);
	return nextRex.sessionId;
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
		(process.platform === "linux" || process.platform === "darwin") &&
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
async function isOwnerPaneGone(blockId: string, deps: RexSessionDeps): Promise<boolean> {
	const resolveSession = deps.resolveSession ?? rex.resolveSession;
	const blockProcess = deps.blockProcess ?? rex.blockProcess;
	let sessionId: string;
	try {
		sessionId = await resolveSession(blockId);
	} catch (error) {
		return rex.isTargetNotFound(error);
	}
	const proc = await blockProcess(sessionId, blockId);
	if (proc.state !== "gone") return proc.state === "exited";
	// A moved tab can disappear from that session between the two Rex calls.
	try {
		await resolveSession(blockId);
		return false;
	} catch (error) {
		return rex.isTargetNotFound(error);
	}
}

// owner.json can survive SIGKILL, and can briefly describe a previous holder during acquisition.
// Require independent evidence that this PID has the locked file open before either signal.
function holdsFile(pid: number, lockBase: string): boolean {
	try {
		const file = fs.realpathSync(lockBase + ".lock");
		if (process.platform === "linux") {
			const dir = `/proc/${pid}/fd`;
			return fs.readdirSync(dir).some(fd => {
				try {
					return (
						fs.readlinkSync(dir + "/" + fd) === file &&
						/^lock:\s+\d+: POSIX\s+ADVISORY\s+WRITE\s+/m.test(fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"))
					);
				} catch {
					return false;
				}
			});
		}
		if (process.platform === "darwin") {
			const result = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-Fp", file], { timeout: 1500 });
			return result.exitCode === 0 && result.stdout.toString().startsWith(`p${pid}\nf`);
		}
	} catch {}
	return false;
}

// No block ID is not evidence of a dead pane. On Linux a hung-up pseudo-terminal
// leaves a deleted slave on fd 0. On macOS lsof can report a revoked terminal.
function terminalGone(pid: number): boolean {
	try {
		if (process.platform === "linux") return /^\/dev\/pts\/\d+ \(deleted\)$/.test(fs.readlinkSync(`/proc/${pid}/fd/0`));
		if (process.platform === "darwin") {
			const result = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-d", "0", "-Ftn"], {
				timeout: 1500,
			});
			return result.exitCode === 0 && /^n\(revoked\)$/m.test(result.stdout.toString());
		}
	} catch {}
	return false;
}

function sameOwner(lockBase: string, owner: StoreOwner): "released" | "same" | "changed" {
	const probe = probeStoreLock(lockBase);
	if (!probe.held) return "released";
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

async function waitForRelease(
	lockBase: string,
	owner: StoreOwner,
	timeoutMs: number,
): Promise<"released" | "same" | "changed"> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const state = sameOwner(lockBase, owner);
		if (state !== "same" || Date.now() >= deadline) return state;
		await sleep(50);
	}
}

/**
 * If `owner` is an orphaned local interactive process whose terminal is confirmed gone/exited, terminate it so the
 * kernel releases `lockBase`. Never touches live panes, non-interactive runs, remote hosts, or unconfirmed holders.
 */
export async function reclaimOrphanedPaneLock(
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
		signal?: AbortSignal | undefined;
		role?: "parent" | "worker";
		termWaitMs?: number;
		killWaitMs?: number;
	} = {},
): Promise<boolean> {
	if (!isLocalInteractiveOwner(owner, role)) return false;
	const gone = owner.blockId ? await isOwnerPaneGone(owner.blockId, deps) : terminalGone(owner.pid);
	if (!gone) return sameOwner(lockBase, owner) === "released";
	signal?.throwIfAborted();
	const before = sameOwner(lockBase, owner);
	if (before === "released") return true;
	if (before === "changed" || !holdsFile(owner.pid, lockBase) || sameOwner(lockBase, owner) !== "same") return false;

	log?.(`${role} lock held by orphaned pid ${owner.pid} (${owner.blockId ?? "terminal"} is gone); stopping it`);
	try {
		process.kill(owner.pid, "SIGTERM");
	} catch (error) {
		if (errorCode(error) === "ESRCH") return sameOwner(lockBase, owner) === "released";
		return false;
	}
	const afterTerm = await waitForRelease(lockBase, owner, termWaitMs);
	if (afterTerm === "released") return true;
	if (afterTerm === "changed" || !holdsFile(owner.pid, lockBase) || sameOwner(lockBase, owner) !== "same") return false;

	log?.(`orphaned pid ${owner.pid} did not exit after SIGTERM; sending SIGKILL`);
	try {
		process.kill(owner.pid, "SIGKILL");
	} catch (error) {
		if (errorCode(error) === "ESRCH") return sameOwner(lockBase, owner) === "released";
		return false;
	}
	return (await waitForRelease(lockBase, owner, killWaitMs)) === "released";
}
