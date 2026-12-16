// Run lineage (`/lineage`) and explicit-exit descendant teardown.
//
// Every run is a tree rooted at `parent` with all of its delegated children (current and previously opened) beneath it.
// Live Rex panes are resolved from OS writer locks (`parent.lock`, `worker.lock`) paired with each holder's owner record
// and verified against Rex before focusing, so `/lineage` never creates duplicate panes and never targets a stale shell
// left behind after a worker exited. Reopening a closed instance launches the existing `pirex attach` command in a
// focused tab of the run's Rex session.
//
// On explicit exit (`/exit`, `/quit`, Ctrl-D), `stopDescendants` stops active and idle child workers and closes only
// Pirex-owned worker panes, preserving unrelated user shells, siblings, and ancestors.
import fs from "node:fs";
import os from "node:os";
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import { pendingApprovals } from "./approvals.ts";
import {
	requestCancellation,
	cancelledTask,
	recordChildResult,
	callerWorkspace,
	childPaneLabel,
	type ChildState,
	listChildren,
} from "./children.ts";
import { endsBusy, readTranscript } from "./transcript.ts";
import {
	type ChildManifest,
	Records,
	type RunManifest,
	type StopRequest,
	type StoreOwner,
	type StoreOwnerInfo,
} from "./domain.ts";
import { errorCode, readRecord, readRecordLenient, requireRecord, sleep, writeJsonAtomic } from "./fsutil.ts";
import { type ChildPaths, childPaths, isChildId, runPaths } from "./layout.ts";
import { acquireStoreLock, probeStoreLock, StoreLockedError } from "./lock.ts";
import { PARENT } from "./messages.ts";
import { PIREX_COMMAND } from "./pane.ts";
import * as rex from "./rex.ts";
import { rebindDeadRexSession } from "./rex-session.ts";
import { HOOKS_ENV } from "./testhooks.ts";

/** Set on Rex panes Pirex creates for children (supervisor launches and `/lineage` reopens). */
export const OWNED_PANE_ENV = "PIREX_OWNED_PANE";
/** The explicit Rex session ID for a pane Pirex created. */
export const REX_SESSION_ENV = "PIREX_REX_SESSION";

/**
 * Pirex's own settings forwarded to worker and reopened panes (which otherwise start from the login shell's environment).
 * None of these are secrets; Rex saves them with the terminal.
 */
const FORWARDED_ENV = [
	"PIREX_IMAGE_PROTOCOL",
	"PIREX_AGENTS_FILE",
	"PIREX_CODEX_BIN",
	"PIREX_CODEX_SOCKET",
	"CODEX_HOME",
	"PIREX_OPENCODE_BIN",
	"PIREX_CLAUDE_BIN",
	"PIREX_REX_BIN",
	"PIREX_HUNK_BIN",
	HOOKS_ENV,
];

export const forwardedEnv = (): Record<string, string> =>
	Object.fromEntries(FORWARDED_ENV.flatMap(name => (process.env[name] ? [[name, process.env[name]]] : [])));

/** Lock-owner metadata for this process's terminal pane, when interactive. */
export function currentPaneOwnerInfo(
	interactive: boolean,
): Pick<StoreOwnerInfo, "interactive" | "blockId" | "rexSessionId" | "ownedPane"> {
	if (!interactive) return { interactive: false };
	const blockId = process.env["REX_BLOCK"]?.trim() || undefined;
	const rexSessionId = process.env[REX_SESSION_ENV]?.trim() || undefined;
	const ownedPane = process.env[OWNED_PANE_ENV] === "1";
	return {
		interactive: true,
		ownedPane,
		...(blockId ? { blockId } : {}),
		...(rexSessionId ? { rexSessionId } : {}),
	};
}

export type LineagePaneState = "current" | "open" | "running" | "closed";

export type LineageNode = {
	/** `"parent"`, or a child ID (`c-…`). */
	readonly address: string;
	/** `null` for the run's root (`parent`); otherwise the address of the direct delegator. */
	readonly parentId: string | null;
	readonly label: string;
	readonly name?: string;
	/** One-line task summary. */
	readonly title: string;
	readonly agent: string;
	/** Work status (`idle`, `working`, `waiting`, `needs approval`, `done`, `failed`, `cancelled`, `cancelling`, `missing`). */
	readonly status: string;
	readonly createdAt: string;
	/** Whether this node is the pane showing the picker. */
	readonly current: boolean;
	/** Whether a live focusable Rex pane exists (`open`), a process runs without one (`running`), or none (`closed`). */
	readonly pane: LineagePaneState;
	readonly blockId?: string | undefined;
	readonly rexSessionId?: string | undefined;
	readonly pid?: number | undefined;
};

export type LineageActionResult =
	| { readonly action: "current" }
	| { readonly action: "focused"; readonly address: string; readonly blockId: string; readonly sessionId: string }
	| { readonly action: "reopened"; readonly address: string; readonly blockId?: string; readonly sessionId: string }
	| { readonly action: "unavailable"; readonly reason: string };

export type LineageSource = {
	readonly runId: string;
	readonly current: string;
	/** Immediate synchronous snapshot from disk and writer locks (no Rex calls). */
	snapshot: () => readonly LineageNode[];
	/** Authoritative snapshot verified against live Rex blocks. */
	refresh: () => Effect.Effect<readonly LineageNode[], unknown>;
	/** Focus the live Rex pane for `node`, or reopen it via `pirex attach`. */
	activate: (node: LineageNode) => Effect.Effect<LineageActionResult, unknown>;
};

export type LineageRex = {
	listBlocks: typeof rex.listBlocks;
	blockProcess: typeof rex.blockProcess;
	resolveSession: typeof rex.resolveSession;
	createSession?: typeof rex.createSession;
	focus: typeof rex.focus;
	runInSession: typeof rex.runInSession;
	closeBlock: typeof rex.closeBlock;
};

const defaultRex: LineageRex = {
	listBlocks: rex.listBlocks,
	blockProcess: rex.blockProcess,
	resolveSession: rex.resolveSession,
	createSession: rex.createSession,
	focus: rex.focus,
	runInSession: rex.runInSession,
	closeBlock: rex.closeBlock,
};

const oneLine = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

type VerifiedBlocks = ReadonlyMap<string, string>; // blockId -> sessionId

type PaneInfo = Pick<LineageNode, "pane" | "blockId" | "rexSessionId">;

function currentPane(run: RunManifest): PaneInfo {
	const { blockId, rexSessionId } = currentPaneOwnerInfo(true);
	const session = rexSessionId ?? run.rex.sessionId;
	return { pane: "current", ...(blockId ? { blockId } : {}), ...(session ? { rexSessionId: session } : {}) };
}

/** An unverified launch may have closed. A lock holder is still running even without a focusable pane. */
function candidatePane(
	target: PaneTarget | undefined,
	verified: VerifiedBlocks | undefined,
	fallback: "running" | "closed",
): PaneInfo {
	if (!target) return { pane: fallback };
	const { blockId, sessionId } = target;
	const rexSessionId = verified ? verified.get(blockId) : sessionId;
	if (verified && !rexSessionId) return { pane: fallback };
	return { pane: "open", blockId, ...(rexSessionId ? { rexSessionId } : {}) };
}

function ownerTarget(run: RunManifest, owner: StoreOwner, child?: ChildManifest): PaneTarget | undefined {
	if (owner.interactive === false) return undefined;
	const launch = child?.launches.find(entry => entry.n === owner.launch && !entry.ended);
	const blockId = owner.blockId ?? launch?.blockId;
	if (blockId) return { blockId, sessionId: owner.rexSessionId ?? launch?.sessionId ?? run.rex.sessionId };
	return undefined;
}

function parentNode(runDir: string, run: RunManifest, currentAddress: string, verified?: VerifiedBlocks): LineageNode {
	const paths = runPaths(runDir);
	const current = currentAddress === PARENT;
	const session = readRecordLenient(Records.session, paths.session);
	const result = readRecordLenient(Records.parentResult, paths.result);
	const waiting = fs.existsSync(paths.usageWait);
	const probe = probeStoreLock(paths.lock);
	const liveParent = probe.held && probe.owner?.role === "parent" ? probe.owner : undefined;
	const working = (current || liveParent) && endsBusy(readTranscript(paths.transcript));
	const status = waiting
		? "waiting"
		: current || liveParent
			? working
				? "working"
				: "idle"
			: (result?.status ?? "idle");

	const pane: PaneInfo = current
		? currentPane(run)
		: liveParent
			? candidatePane(ownerTarget(run, liveParent), verified, "running")
			: { pane: "closed" };

	return {
		address: PARENT,
		parentId: null,
		label: PARENT,
		title: oneLine(run.task) || "(no task yet)",
		agent: session?.agent ?? run.agent,
		status,
		createdAt: run.createdAt,
		current,
		...pane,
		...(liveParent?.pid ? { pid: liveParent.pid } : {}),
	};
}

function startupLaunch(child: ChildManifest, cp: ChildPaths) {
	const last = child.launches.at(-1);
	if (!last || last.ended !== undefined) return undefined;
	if (fs.existsSync(cp.launchExit(last.n))) return undefined;
	return last;
}

function childNode(
	runDir: string,
	run: RunManifest,
	state: ChildState,
	currentAddress: string,
	verified?: VerifiedBlocks,
): LineageNode {
	const { child } = state;
	const id = child.childId;
	const cp = childPaths(runDir, id);
	const current = currentAddress === id;
	const session = readRecordLenient(Records.session, cp.session);
	const probe = probeStoreLock(cp.lock);
	const liveWorker = probe.held && probe.owner?.role === "worker" ? probe.owner : undefined;
	const approvals = pendingApprovals(runDir, id);

	const status = approvals.length
		? "needs approval"
		: state.result
			? state.result.status
			: state.cancelRequested
				? "cancelling"
				: state.usageWait
					? "waiting"
					: state.delivered
						? "missing"
						: "working";

	let pane: PaneInfo = { pane: "closed" };
	if (current) pane = currentPane(run);
	else if (liveWorker) pane = candidatePane(ownerTarget(run, liveWorker, child), verified, "running");
	else if (!state.result && !state.delivered) {
		// Distinguish an actively booting launch from a closed child.
		const starting = startupLaunch(child, cp);
		if (starting?.blockId)
			pane = candidatePane({ blockId: starting.blockId, sessionId: starting.sessionId }, verified, "closed");
		else if ((probe.held && probe.owner?.role === "supervisor") || starting?.placement === "pending")
			pane = { pane: "running" };
	}

	return {
		address: id,
		parentId: child.parentId ?? PARENT,
		label: child.name ? `${child.name} · ${id}` : id,
		...(child.name ? { name: child.name } : {}),
		title: oneLine(child.task) || "(no task)",
		agent: session?.agent ?? child.agent,
		status,
		createdAt: child.createdAt,
		current,
		...pane,
		...(!current && liveWorker?.pid ? { pid: liveWorker.pid } : {}),
	};
}

/** Build the run's lineage nodes synchronously from disk and writer locks (or with pre-verified Rex blocks). */
export function buildLineageNodes(runDir: string, currentAddress: string, verified?: VerifiedBlocks): LineageNode[] {
	const run = requireRecord(Records.run, runPaths(runDir).manifest);
	const root = parentNode(runDir, run, currentAddress, verified);
	const children = listChildren(runDir).map(state => childNode(runDir, run, state, currentAddress, verified));
	return [root, ...children];
}

/** Verify whether `blockId` is alive and running in Rex, returning its explicit session ID if so. */
function verifyRunningBlock(
	blockId: string,
	preferredSession: string,
	runSession: string,
	allowResolveFallback: boolean,
	rexDeps: LineageRex,
): Effect.Effect<string | undefined, unknown> {
	return Effect.gen(function* () {
		const proc = yield* rexDeps.blockProcess(preferredSession, blockId);
		if (proc.state === "running") return preferredSession;
		if (proc.state === "gone" && allowResolveFallback && preferredSession === runSession) {
			return yield* Effect.gen(function* () {
				const otherSession = yield* rexDeps.resolveSession(blockId);
				if (otherSession !== preferredSession) {
					const otherProc = yield* rexDeps.blockProcess(otherSession, blockId);
					if (otherProc.state === "running") return otherSession;
				}
				return undefined;
			}).pipe(Effect.orElseSucceed(() => undefined));
		}
		return undefined;
	});
}

/** Verify every candidate live block in `nodes` against Rex, returning a map of live `blockId -> sessionId`. */
function verifyCandidateBlocks(
	run: RunManifest,
	nodes: readonly LineageNode[],
	rexDeps: LineageRex,
): Effect.Effect<Map<string, string>, unknown> {
	return Effect.gen(function* () {
		const live = new Map<string, string>();
		const candidates = nodes.filter(node => !node.current && node.pane === "open" && node.blockId);
		if (!candidates.length) return live;

		const sessions = new Set<string>([run.rex.sessionId]);
		for (const node of candidates) if (node.rexSessionId) sessions.add(node.rexSessionId);

		const blocksBySession = new Map<string, Set<string>>();
		yield* Effect.forEach(
			sessions,
			sessionId =>
				Effect.ignore(
					Effect.gen(function* () {
						const blocks = yield* rexDeps.listBlocks(sessionId);
						blocksBySession.set(sessionId, new Set(blocks.map(block => block.block_id)));
					}),
				),
			{ concurrency: "unbounded", discard: true },
		);
		yield* Effect.forEach(
			candidates,
			node =>
				Effect.gen(function* () {
					const blockId = node.blockId!;
					const preferred = node.rexSessionId ?? run.rex.sessionId;
					// Only resolve another session when the block was absent from the listing.
					const unlisted = !blocksBySession.get(preferred)?.has(blockId);
					const found = yield* verifyRunningBlock(blockId, preferred, run.rex.sessionId, unlisted, rexDeps);
					if (found) live.set(blockId, found);
				}),
			{ concurrency: "unbounded", discard: true },
		);
		return live;
	});
}

type ResolvedPane =
	| { readonly kind: "live"; readonly sessionId: string; readonly blockId: string }
	| { readonly kind: "locked"; readonly reason: string }
	| { readonly kind: "closed" };

/** Authoritative check right before focusing or reopening: never duplicates a live instance or targets a stale shell. */
function resolveLivePane(
	runDir: string,
	run: RunManifest,
	address: string,
	rexDeps: LineageRex,
): Effect.Effect<ResolvedPane, unknown> {
	return Effect.gen(function* () {
		const running = (owner: StoreOwner | undefined, child?: ChildManifest): Effect.Effect<ResolvedPane, unknown> =>
			Effect.gen(function* () {
				const target = owner?.role === (child ? "worker" : "parent") ? ownerTarget(run, owner, child) : undefined;
				if (target) {
					const sessionId = yield* verifyRunningBlock(
						target.blockId,
						target.sessionId,
						run.rex.sessionId,
						!owner?.rexSessionId,
						rexDeps,
					);
					if (sessionId) return { kind: "live", sessionId, blockId: target.blockId };
				}
				const who = owner ? `${owner.role} pid ${owner.pid}` : "another Pirex process";
				return { kind: "locked", reason: `${address} is already running without a Rex pane (${who})` };
			});
		if (address === PARENT) {
			const probe = probeStoreLock(runPaths(runDir).lock);
			if (!probe.held) return { kind: "closed" };
			return yield* running(probe.owner);
		}

		if (!isChildId(address)) return { kind: "locked", reason: `unknown instance ${address}` };
		const cp = childPaths(runDir, address);
		const child = readRecordLenient(Records.child, cp.manifest);
		if (!child) return { kind: "locked", reason: `child ${address} is missing` };
		const result = readRecordLenient(Records.childResult, cp.result);
		const delivered = fs.existsSync(cp.delivered);
		const probe = probeStoreLock(cp.lock);

		if (probe.held) {
			if (probe.owner?.role === "worker") return yield* running(probe.owner, child);
			if (probe.owner?.role === "supervisor") {
				return { kind: "locked", reason: `${address} is launching right now; try again in a moment` };
			}
			const who = probe.owner ? `${probe.owner.role} pid ${probe.owner.pid}` : "another Pirex process";
			return { kind: "locked", reason: `${address} is locked by ${who}` };
		}

		if (!result && !delivered) {
			const starting = startupLaunch(child, cp);
			if (starting?.blockId) {
				const proc = yield* rexDeps.blockProcess(starting.sessionId, starting.blockId);
				if (proc.state === "running") {
					return { kind: "live", sessionId: starting.sessionId, blockId: starting.blockId };
				}
			} else if (starting?.placement === "pending") {
				return { kind: "locked", reason: `${address} is launching right now; try again in a moment` };
			}
		}

		return { kind: "closed" };
	});
}

/** Focus the live Rex pane for `node`, or reopen it with `pirex attach` in a focused tab of the run's Rex session. */
export function activateLineageNode(
	runDir: string,
	currentAddress: string,
	node: LineageNode,
	rexDeps: Partial<LineageRex> = {},
): Effect.Effect<LineageActionResult, unknown> {
	return Effect.gen(function* () {
		if (node.address === currentAddress) return { action: "current" };
		const deps: LineageRex = { ...defaultRex, ...rexDeps };
		const run = yield* fromSync(() => requireRecord(Records.run, runPaths(runDir).manifest));
		const resolved = yield* resolveLivePane(runDir, run, node.address, deps);

		if (resolved.kind === "live") {
			yield* deps.focus(resolved.sessionId, resolved.blockId);
			return { action: "focused", address: node.address, blockId: resolved.blockId, sessionId: resolved.sessionId };
		}
		if (resolved.kind === "locked") {
			return { action: "unavailable", reason: resolved.reason };
		}

		const isParent = node.address === PARENT;
		const argv = isParent
			? [...PIREX_COMMAND, "attach", runDir]
			: [...PIREX_COMMAND, "attach", runDir, "--child", node.address];
		const label = isParent ? `pirex ${run.runId}` : childPaneLabel(node.address, node.name);
		let sessionId = run.rex.sessionId;
		const place = (targetSessionId: string) =>
			deps.runInSession(targetSessionId, argv, {
				cwd: callerWorkspace(runDir, run, node.address),
				label,
				focus: true,
				env: {
					...forwardedEnv(),
					[REX_SESSION_ENV]: targetSessionId,
					...(isParent ? {} : { [OWNED_PANE_ENV]: "1" }),
				},
			});
		const placed = yield* place(sessionId).pipe(
			Effect.catch(error =>
				Effect.gen(function* () {
					if (!rex.isTargetNotFound(error)) return yield* Effect.fail(error);
					sessionId = yield* rebindDeadRexSession(runDir, run, sessionId, { rex: deps });
					return yield* place(sessionId);
				}),
			),
		);
		return {
			action: "reopened",
			address: node.address,
			...(placed.blockId ? { blockId: placed.blockId } : {}),
			sessionId,
		};
	});
}

/** Create a `/lineage` source bound to `runDir` and the pane's address (`"parent"` or a child ID). */
export function runLineage(runDir: string, currentAddress: string, rexDeps: Partial<LineageRex> = {}): LineageSource {
	const deps: LineageRex = { ...defaultRex, ...rexDeps };
	const run = requireRecord(Records.run, runPaths(runDir).manifest);
	return {
		runId: run.runId,
		current: currentAddress,
		snapshot: () => buildLineageNodes(runDir, currentAddress),
		refresh: () =>
			Effect.gen(function* () {
				const freshRun = yield* fromSync(() => requireRecord(Records.run, runPaths(runDir).manifest));
				const initial = yield* fromSync(() => buildLineageNodes(runDir, currentAddress));
				const verified = yield* verifyCandidateBlocks(freshRun, initial, deps);
				return yield* fromSync(() => buildLineageNodes(runDir, currentAddress, verified));
			}),
		activate: node => activateLineageNode(runDir, currentAddress, node, deps),
	};
}

// ── Explicit-exit descendant teardown ─────────────────────────────────────────────────────────────────────────────

export type StopDescendantsOptions = {
	/** Which instance is explicitly exiting (`"parent"` or a child ID). */
	readonly parentId: string;
	/** The exiting pane's own Rex block ID, never closed. */
	readonly selfBlockId?: string | undefined;
	/** How long to wait for workers to exit gracefully before sending SIGTERM. */
	readonly graceMs?: number;
	/** How long to wait after SIGTERM before sending SIGKILL. */
	readonly killMs?: number;
	/** Polling interval while waiting for workers to release their locks. */
	readonly pollMs?: number;
	readonly rex?: Partial<LineageRex>;
	/** Process signaling override for isolated tests. */
	readonly signalPid?: (pid: number, signal: NodeJS.Signals) => void;
	readonly log?: (line: string) => void;
};

export type StopDescendantsResult = {
	/** Child IDs that were actively or idly stopped (or cancelled before startup). */
	readonly stopped: string[];
	/** Owned Rex worker block IDs closed. */
	readonly closedPanes: string[];
};

const defaultSignalPid = (pid: number, signal: NodeJS.Signals): void => {
	if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
	const signaled = attempt(() => process.kill(pid, signal));
	if (Result.isFailure(signaled)) {
		const error = signaled.failure;
		const code = errorCode(error);
		if (code !== "ESRCH" && code !== "EPERM") throw error;
	}
};

function writeCancelIfMissing(runDir: string, cp: ChildPaths, childId: string): void {
	if (!fs.existsSync(cp.cancel)) requestCancellation(runDir, cp, childId, "parent");
}

function writeCancelledResultIfMissing(runDir: string, cp: ChildPaths, child: ChildManifest, launch: number): void {
	if (readRecordLenient(Records.childResult, cp.result)) return;
	const started = Boolean(readRecord(Records.started, cp.started));
	const session = readRecordLenient(Records.session, cp.session);
	recordChildResult(
		runDir,
		cp,
		{
			childId: child.childId,
			agent: session?.agent ?? child.agent,
			model: session?.model ?? null,
			launch,
			...cancelledTask(started),
		},
		true,
	);
}

type PaneTarget = { readonly sessionId: string; readonly blockId: string };

/** Whether a live worker's pane is owned by Pirex (safe to close on parent exit, never an unrelated user shell). */
function ownedWorkerPane(
	run: RunManifest,
	child: ChildManifest,
	cp: ChildPaths,
	owner: StoreOwner,
	selfBlockId: string | undefined,
): PaneTarget | undefined {
	if (owner.ownedPane === false) return undefined;
	if (owner.ownedPane === true) {
		if (!owner.blockId || owner.blockId === selfBlockId) return undefined;
		return { sessionId: owner.rexSessionId ?? run.rex.sessionId, blockId: owner.blockId };
	}
	// Backwards-compatible fallback for supervisor-launched workers that did not record `ownedPane`.
	if (owner.launch === undefined) return undefined;
	const launch = child.launches.find(entry => entry.n === owner.launch && !entry.ended);
	if (!launch?.blockId || launch.blockId === selfBlockId) return undefined;
	if (owner.blockId && owner.blockId !== launch.blockId) return undefined;
	if (fs.existsSync(cp.launchExit(launch.n))) return undefined;
	return { sessionId: owner.rexSessionId ?? launch.sessionId, blockId: launch.blockId };
}

/**
 * Stop all active and idle descendants of `parentId` in `runDir` and close their Pirex-owned worker panes.
 * Call after the parent's supervisor has been stopped and drained, and the parent's own agent has closed.
 */
export function stopDescendants(
	runDir: string,
	options: StopDescendantsOptions,
): Effect.Effect<StopDescendantsResult, unknown> {
	return Effect.gen(function* () {
		// Traverse through finished intermediates too. Creation timestamps can tie, so do not rely on disk order.
		const byParent = new Map<string, ChildState[]>();
		for (const state of yield* fromSync(() => listChildren(runDir))) {
			const parent = state.child.parentId ?? PARENT;
			const children = byParent.get(parent) ?? [];
			children.push(state);
			byParent.set(parent, children);
		}
		const descendants: ChildState[] = [];
		const seen = new Set([options.parentId]);
		for (const address of seen) {
			for (const state of byParent.get(address) ?? []) {
				if (seen.has(state.child.childId)) continue;
				seen.add(state.child.childId);
				descendants.push(state);
			}
		}

		const deps: LineageRex = { ...defaultRex, ...options.rex };
		const signalPid = options.signalPid ?? defaultSignalPid;
		const graceMs = options.graceMs ?? 2500;
		const killMs = options.killMs ?? 1500;
		const pollMs = options.pollMs ?? 50;
		const run = yield* fromSync(() => requireRecord(Records.run, runPaths(runDir).manifest));
		const localHost = os.hostname();
		const now = new Date().toISOString();

		type PendingWorker = {
			readonly child: ChildManifest;
			readonly cp: ChildPaths;
			readonly pid: number | undefined;
			readonly launch: number;
			readonly hadResult: boolean;
		};

		const pendingWorkers: PendingWorker[] = [];
		const stopped: string[] = [];
		const blocksToClose = new Map<string, PaneTarget>(); // keyed by blockId
		const stopFilesToClean: string[] = [];

		const scheduleLiveWorker = (state: ChildState, cp: ChildPaths, owner: StoreOwner): void => {
			const childId = state.child.childId;
			const pid = owner.host === localHost ? owner.pid : undefined;
			const pane = ownedWorkerPane(run, state.child, cp, owner, options.selfBlockId);
			if (!state.result && !state.delivered) writeCancelIfMissing(runDir, cp, childId);
			const stopReq: StopRequest = {
				requestedAt: now,
				...(pid !== undefined ? { pid } : {}),
				closePane: Boolean(pane),
			};
			writeJsonAtomic(cp.stop, stopReq);
			stopFilesToClean.push(cp.stop);
			if (pane) blocksToClose.set(pane.blockId, pane);
			pendingWorkers.push({
				child: state.child,
				cp,
				pid,
				launch: owner.launch ?? state.child.launches.at(-1)?.n ?? 0,
				hadResult: Boolean(state.result),
			});
			stopped.push(childId);
		};

		return yield* Effect.gen(function* () {
			yield* fromSync(() => {
				for (const state of descendants) {
					const childId = state.child.childId;
					const cp = childPaths(runDir, childId);
					const probe = probeStoreLock(cp.lock);

					if (probe.held && probe.owner?.role === "worker") {
						scheduleLiveWorker(state, cp, probe.owner);
						continue;
					}

					// Already finished or delivered and no worker holds its lock: leave any leftover shell untouched.
					if (!probe.held && (state.result || state.delivered)) continue;

					// Unfinished child without a live worker yet (unstarted, or worker still booting). Fence under the lock.
					const lock = attempt(() => acquireStoreLock(cp.lock, { role: "supervisor", waitMs: 250 }));
					if (Result.isFailure(lock)) {
						const error = lock.failure;
						if (error instanceof StoreLockedError) {
							// A booting worker took the lock in the meantime: stop it gracefully now.
							const fresh = probeStoreLock(cp.lock);
							if (fresh.held && fresh.owner?.role === "worker") scheduleLiveWorker(state, cp, fresh.owner);
							continue;
						}
						throw error;
					}
					using _lock = lock.success;
					if (readRecordLenient(Records.childResult, cp.result) || fs.existsSync(cp.delivered)) continue;
					const manifest = requireRecord(Records.child, cp.manifest);
					const last = manifest.launches.at(-1);
					if (last && last.ended === undefined) {
						last.ended = { at: now, reason: "parent exited" };
						writeJsonAtomic(cp.manifest, manifest);
						if (last.blockId && last.blockId !== options.selfBlockId && !fs.existsSync(cp.launchExit(last.n))) {
							blocksToClose.set(last.blockId, { sessionId: last.sessionId, blockId: last.blockId });
						}
					}
					writeCancelIfMissing(runDir, cp, childId);
					writeJsonAtomic(cp.stop, { requestedAt: now, closePane: true } satisfies StopRequest);
					stopFilesToClean.push(cp.stop);
					writeCancelledResultIfMissing(runDir, cp, manifest, last?.n ?? 0);
					stopped.push(childId);
				}
			});
			const stillHeld = (): PendingWorker[] => pendingWorkers.filter(worker => probeStoreLock(worker.cp.lock).held);
			if (pendingWorkers.length) {
				const waitForRelease = (ms: number) =>
					Effect.gen(function* () {
						const deadline = Date.now() + ms;
						while (Date.now() < deadline && stillHeld().length) yield* sleep(pollMs);
					});
				yield* waitForRelease(graceMs);
				for (const [signal, delay] of [
					["SIGTERM", killMs],
					["SIGKILL", 300],
				] as const) {
					const remaining = stillHeld();
					if (!remaining.length) continue;
					for (const { pid } of remaining) if (pid !== undefined) yield* fromSync(() => signalPid(pid, signal));
					yield* waitForRelease(delay);
				}

				// Ensure every unfinished worker that was forced down has a clean cancelled result and no stale approvals.
				for (const worker of pendingWorkers) {
					if (worker.hadResult) continue;
					if (readRecordLenient(Records.childResult, worker.cp.result)) continue;
					attempt(() => {
						using _lock = acquireStoreLock(worker.cp.lock, { role: "supervisor", waitMs: 100 });
						writeCancelledResultIfMissing(runDir, worker.cp, worker.child, worker.launch);
					});
				}
			}

			// Close owned worker panes explicitly (idempotent if pane.ts already exited cleanly on stop.json).
			const closedPanes: string[] = [];
			yield* Effect.forEach(
				blocksToClose.values(),
				({ sessionId, blockId }) =>
					Effect.gen(function* () {
						const closing = yield* Effect.result(deps.closeBlock(sessionId, blockId));
						if (Result.isSuccess(closing) && closing.success) closedPanes.push(blockId);
						if (Result.isFailure(closing)) {
							const error = closing.failure;
							options.log?.(
								`could not close pane ${blockId}: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}),
				{ concurrency: "unbounded", discard: true },
			);
			return { stopped, closedPanes };
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					for (const file of stopFilesToClean) fs.rmSync(file, { force: true });
				}),
			),
		);
	});
}

/** Check whether `stop.json` is targeting this running worker process. */
export function isStopRequested(stopFile: string, workerStartedAt: number, pid = process.pid): boolean {
	const req = readRecordLenient(Records.stopRequest, stopFile);
	if (!req) return false;
	if (req.pid !== undefined) return req.pid === pid;
	const at = Date.parse(req.requestedAt);
	return Number.isFinite(at) && at >= workerStartedAt - 1000;
}
