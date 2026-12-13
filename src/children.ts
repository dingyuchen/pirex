// A run's delegated children, as files: creating one, listing them, and asking one to stop. The `delegate` tool
// (mcp.ts) creates a child; the parent's supervisor (parent.ts) notices it, launches its worker, and delivers its
// result. Nothing here needs the parent process, so the tool can run in the MCP server the agent starts.
import fs from "node:fs";
import { checkToolPath, importFile, LIMITS } from "./attachments.js";
import { resolveAgentRef } from "./agents/registry.js";
import { attachmentsDir } from "./conversation.js";
import {
	type Attachment,
	type CancelRequest,
	type ChildLimitKind,
	type ChildManifest,
	type ChildResult,
	DEFAULT_CHILD_LIMITS,
	Records,
	type RunManifest,
	type UsageWait,
} from "./domain.js";
import { appendEvent, createJsonExclusive, readRecordLenient, writeJsonAtomic } from "./fsutil.js";
import { childPaths, isChildId, newChildId, runPaths } from "./layout.js";
import { currentVersion, readVersioned, readVersionedLenient, VERSIONED } from "./migrate.js";

/** How many children a run may start in all, and how many may work at once. */
export type ChildLimits = { readonly maxChildren: number; readonly maxConcurrentChildren: number };

/** The run's limits on children, with the defaults for what its manifest leaves unset (older runs have neither). */
export function childLimits(run: RunManifest): ChildLimits {
	return {
		maxChildren: run.maxChildren ?? DEFAULT_CHILD_LIMITS.maxChildren,
		maxConcurrentChildren: run.maxConcurrentChildren ?? DEFAULT_CHILD_LIMITS.maxConcurrentChildren,
	};
}

/** A run's limits on children, and how much of each is in use. */
export type ChildUsage = ChildLimits & {
	/** Children started so far (every child counts, finished or not). */
	readonly started: number;
	/** Children still working: no result recorded, and the parent not told the child has no worker. */
	readonly working: number;
};

/** How much of its limits on children the run (whose children are `states`, from `listChildren`) has used. */
export function childUsage(run: RunManifest, states: readonly ChildState[]): ChildUsage {
	return { ...childLimits(run), started: states.length, working: states.filter(isWorking).length };
}

/** `2/8 started, 1/4 working`: a run's use of its limits on children, for people. */
export function describeChildUsage(usage: ChildUsage): string {
	return `${usage.started}/${usage.maxChildren} started, ${usage.working}/${usage.maxConcurrentChildren} working`;
}

/** A delegation refused because the run is at one of its limits on children. */
export class ChildLimitError extends Error {
	constructor(
		readonly limit: ChildLimitKind,
		message: string,
	) {
		super(message);
		this.name = "ChildLimitError";
	}
}

/** Refuse a new child when the run has started all the children it may, or has as many working as it may. */
function checkChildLimits(runDir: string, run: RunManifest): void {
	const usage = childUsage(run, listChildren(runDir));
	if (usage.started >= usage.maxChildren) {
		throw new ChildLimitError(
			"max_children",
			`this run has already started ${usage.started} of its ${usage.maxChildren} allowed children (--max-children). ` +
				"No more can be delegated in this run: do the remaining work yourself, or tell the user the limit was reached",
		);
	}
	if (usage.working >= usage.maxConcurrentChildren) {
		throw new ChildLimitError(
			"max_concurrent_children",
			`${usage.working === 1 ? "1 child is" : `${usage.working} children are`} already working, the most this run allows at once (--max-concurrent-children ` +
				`${usage.maxConcurrentChildren}). Wait for a child's result to arrive before delegating again, or do this task yourself`,
		);
	}
}

/**
 * Record a new child of `run` for `task`, on `agent` (default: the run's child agent, else the parent's), with
 * `attachments` (paths, relative to the workspace) copied into the child's directory for its worker to send. Throws
 * `ChildLimitError` when the run is at its limit on children (`childLimits`). `delegate`
 * never asks for approval, so under supervised access a parent may only pass files from the workspace or the run's
 * own directory (where the person's attachments are kept): nothing else leaves the machine without the person seeing.
 */
export function createChild(
	runDir: string,
	run: RunManifest,
	{ task, agent, attachments = [] }: { task: string; agent?: string | undefined; attachments?: readonly string[] },
): ChildManifest {
	const ref = resolveAgentRef(agent?.trim() || run.childAgent || run.agent);
	if (attachments.length > LIMITS.maxPerMessage)
		throw new Error(`at most ${LIMITS.maxPerMessage} attachments per task`);
	for (const spec of attachments) checkToolPath(spec, runDir, run);
	checkChildLimits(runDir, run);
	for (;;) {
		const childId = newChildId();
		const paths = childPaths(runDir, childId);
		let stored: Attachment[];
		try {
			stored = attachments.map(spec => importFile(spec, attachmentsDir(paths.transcript), { cwd: run.workspace }));
		} catch (error) {
			fs.rmSync(paths.dir, { recursive: true, force: true });
			throw error;
		}
		const child: ChildManifest = {
			version: currentVersion(VERSIONED.child),
			childId,
			runId: run.runId,
			workspace: run.workspace,
			agent: ref,
			task,
			...(stored.length ? { attachments: stored } : {}),
			createdAt: new Date().toISOString(),
			launches: [],
		};
		if (createJsonExclusive(paths.manifest, child)) {
			appendEvent(runPaths(runDir).events, { at: child.createdAt, type: "child_created", childId, agent: ref });
			return child;
		}
	}
}

export type ChildState = {
	readonly child: ChildManifest;
	readonly result: ChildResult | undefined;
	readonly delivered: boolean;
	readonly cancelRequested: boolean;
	/** Set while the child, with no result yet, waits for a usage limit to reset. */
	readonly usageWait?: UsageWait | undefined;
};

/** A child is working until its result is recorded, or the parent was told it has no worker. */
const isWorking = (state: ChildState): boolean => !state.result && !state.delivered;

/** Every child of the run, oldest first. */
export function listChildren(runDir: string): ChildState[] {
	const dir = runPaths(runDir).children;
	const ids = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
	const states: ChildState[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		const child = readVersionedLenient(VERSIONED.child, paths.manifest);
		if (!child) continue;
		const result = readVersionedLenient(VERSIONED.childResult, paths.result);
		const usageWait = result ? undefined : readRecordLenient(Records.usageWait, paths.usageWait);
		states.push({
			child,
			result,
			delivered: fs.existsSync(paths.delivered),
			cancelRequested: fs.existsSync(paths.cancel),
			...(usageWait ? { usageWait } : {}),
		});
	}
	return states.sort((a, b) => a.child.createdAt.localeCompare(b.child.createdAt));
}

/**
 * Ask one child (`childId`), or with no ID every child, to stop: those still working (`isWorking`). Returns the
 * children asked; an ID that does not name a working child of the run asks none.
 */
export function cancelChildren(runDir: string, childId?: string, by: CancelRequest["by"] = process.pid): string[] {
	if (childId !== undefined && !isChildId(childId)) return [];
	const ids = childId !== undefined ? [childId] : listChildren(runDir).map(state => state.child.childId);
	const requested: string[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		if (
			!fs.existsSync(paths.manifest) ||
			fs.existsSync(paths.delivered) ||
			readVersioned(VERSIONED.childResult, paths.result)
		)
			continue;
		const request: CancelRequest = { requestedAt: new Date().toISOString(), by, pid: process.pid };
		writeJsonAtomic(paths.cancel, request);
		appendEvent(runPaths(runDir).events, {
			at: request.requestedAt,
			type: "cancel_requested",
			childId: id,
			...(by === "operator" || by === "parent" ? { by } : {}),
		});
		requested.push(id);
	}
	return requested;
}

/** One line about a child, for the agent and for people. */
export function describeChild({ child, result, delivered, cancelRequested, usageWait }: ChildState): string {
	const task = child.task.replace(/\s+/g, " ").trim();
	const files = child.attachments?.length ? ` (+${child.attachments.length} attached)` : "";
	const head = `${child.childId} [${child.agent}] ${task.length > 120 ? `${task.slice(0, 120)}…` : task}${files}`;
	if (result) {
		const kind = result.status === "failed" && result.failure ? ` [${result.failure.kind}]` : "";
		return `${head} — ${result.status}${kind}${delivered ? "" : " (result not yet delivered)"}`;
	}
	if (cancelRequested) return `${head} — cancelling`;
	if (usageWait) return `${head} — working, paused by a usage limit: resumes by itself at ${usageWait.resumeAt}`;
	return `${head} — working`;
}
