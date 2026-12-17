// A run's delegated children, as files: creating one, listing them, and asking one to stop. The `delegate` tool
// (mcp.ts) creates a child; the parent's supervisor (parent.ts) notices it, launches its worker, and delivers its
// result. Nothing here needs the parent process, so the tool can run in the MCP server the agent starts.
import fs from "node:fs";
import { attempt, Effect, Result } from "./effect.ts";
import { checkToolPath, displaySafe, importFile, LIMITS } from "./attachments.ts";
import { canonicalProvider, formatAgentRef, parseAgentRef, resolveAgentRef } from "./agents/registry.ts";
import { attachmentsDir } from "./conversation.ts";
import {
	type CancelRequest,
	type ChildManifest,
	type ChildResult,
	Records,
	type RunManifest,
	type UsageWait,
} from "./domain.ts";
import { createWorktree, removeWorktree } from "./worktree.ts";
import {
	appendEvent,
	createJsonExclusive,
	errorCode,
	readRecord,
	readRecordLenient,
	writeJsonAtomic,
} from "./fsutil.ts";
import { type ChildPaths, childPaths, isChildId, newChildId, runPaths } from "./layout.ts";
import { PARENT } from "./messages.ts";

/** Reopened panes may have lost their checkout since the original delegation. */
export function childWorkspace(run: RunManifest, child?: ChildManifest): string {
	return child && fs.statSync(child.workspace, { throwIfNoEntry: false })?.isDirectory()
		? child.workspace
		: run.workspace;
}

export function callerWorkspace(runDir: string, run: RunManifest, address: string): string {
	return isChildId(address)
		? childWorkspace(run, readRecordLenient(Records.child, childPaths(runDir, address).manifest))
		: run.workspace;
}

/** Keep the unique ID and attempt in the label so recovery can find the right Rex block. */
export function childPaneLabel(childId: string, name?: string, launch = 1): string {
	return `${name || "pirex"} ${childId}${launch > 1 ? ` #${launch}` : ""}`;
}

export type ChildUsage = {
	/** Children started so far (every child counts, finished or not). */
	readonly started: number;
	/** Children still working: no result recorded, and the parent not told the child has no worker. */
	readonly working: number;
};

export function childUsage(states: readonly ChildState[]): ChildUsage {
	return {
		started: states.length,
		working: states.filter(isWorking).length,
	};
}

export function describeChildUsage(usage: ChildUsage): string {
	return `${usage.started} started, ${usage.working} working`;
}

/**
 * Record a new child of `run` for `task`, on `agent` (or `{ provider, model, effort }`; default: the run's child
 * agent, else the parent's), with `attachments` (paths, relative to the workspace) copied into the child's directory
 * for its worker to send. `delegate` never asks for approval, so under supervised access a parent may only pass files
 * from the workspace or the run's own directory (where the person's attachments are kept): nothing else leaves the
 * machine without the person seeing.
 */
export const createChild = Effect.fnUntraced(function* (
	runDir: string,
	run: RunManifest,
	{
		task,
		name,
		parentId = PARENT,
		agent,
		provider,
		model,
		effort,
		attachments = [],
		worktree = false,
		workspace: parentWorkspace = callerWorkspace(runDir, run, parentId),
	}: {
		task: string;
		name?: string | undefined;
		parentId?: string;
		agent?: string | undefined;
		provider?: string | undefined;
		model?: string | undefined;
		effort?: string | undefined;
		attachments?: readonly string[];
		worktree?: boolean;
		workspace?: string;
	},
): Effect.fn.Return<ChildManifest, unknown> {
	const paneName = name && displaySafe(name.replace(/\s+/g, " ").trim(), 32);
	const rawProvider = provider?.trim();
	const rawModel = model?.trim();
	const rawEffort = effort?.trim();
	let targetRef: string;
	if (rawProvider || rawModel) {
		const fallback = parseAgentRef(run.childAgent || run.agent);
		const name = rawProvider ? canonicalProvider(rawProvider) : fallback.name;
		targetRef = formatAgentRef({ name, model: rawModel || undefined });
	} else {
		targetRef = agent?.trim() || run.childAgent || run.agent;
	}
	const ref = resolveAgentRef(targetRef);
	if (attachments.length > LIMITS.maxPerMessage)
		throw new Error(`at most ${LIMITS.maxPerMessage} attachments per task`);
	for (const spec of attachments) checkToolPath(spec, runDir, run, parentWorkspace);
	fs.mkdirSync(runPaths(runDir).children, { recursive: true });
	for (;;) {
		const childId = newChildId();
		const paths = childPaths(runDir, childId);
		const created = attempt(() => fs.mkdirSync(paths.dir));
		if (Result.isFailure(created)) {
			const error = created.failure;
			if (errorCode(error) === "EEXIST") continue;
			throw error;
		}
		let checkout: Effect.Success<ReturnType<typeof createWorktree>> | undefined;
		const published = yield* Effect.gen(function* () {
			if (worktree) checkout = yield* createWorktree(parentWorkspace, paths.worktree, `pirex/${childId}`);
			const stored = attachments.map(spec =>
				importFile(spec, attachmentsDir(paths.transcript), { cwd: parentWorkspace }),
			);
			const child: ChildManifest = {
				childId,
				parentId,
				...(paneName ? { name: paneName } : {}),
				runId: run.runId,
				...(checkout ?? { workspace: parentWorkspace }),
				agent: ref,
				...(rawEffort ? { effort: rawEffort } : {}),
				task,
				...(stored.length ? { attachments: stored } : {}),
				createdAt: new Date().toISOString(),
				launches: [],
			};
			if (createJsonExclusive(paths.manifest, child)) {
				appendEvent(runPaths(runDir).events, {
					at: child.createdAt,
					type: "child_created",
					parentId,
					childId,
					agent: ref,
					...(rawEffort ? { effort: rawEffort } : {}),
				});
				return child;
			}
			if (checkout) yield* removeWorktree(checkout.worktree, { deleteBranchIfMerged: true });
			return undefined;
		}).pipe(
			Effect.onError(() =>
				Effect.gen(function* () {
					if (checkout) yield* removeWorktree(checkout.worktree, { deleteBranchIfMerged: true });
					fs.rmSync(paths.dir, { recursive: true, force: true });
				}),
			),
		);
		if (published) return published;
	}
}, Effect.catchDefect(Effect.fail));

export function hasOutstandingChildren(runDir: string, parentId: string): boolean {
	return listChildren(runDir, parentId).some(state => !state.delivered);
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
export const isWorking = (state: ChildState): boolean => !state.result && !state.delivered;

/** Every child of the run, optionally restricted to one direct parent, oldest first. */
export function listChildren(runDir: string, parentId?: string): ChildState[] {
	const dir = runPaths(runDir).children;
	const ids = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
	const states: ChildState[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		const child = readRecordLenient(Records.child, paths.manifest);
		if (!child || (parentId !== undefined && (child.parentId ?? PARENT) !== parentId)) continue;
		const result = readRecordLenient(Records.childResult, paths.result);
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

/** Publish the request and its matching event after the caller checks eligibility. */
export function requestCancellation(
	runDir: string,
	paths: ChildPaths,
	id: string,
	by: NonNullable<CancelRequest["by"]>,
) {
	const request: CancelRequest = { requestedAt: new Date().toISOString(), by, pid: process.pid };
	writeJsonAtomic(paths.cancel, request);
	appendEvent(runPaths(runDir).events, {
		at: request.requestedAt,
		type: "cancel_requested",
		childId: id,
		...(by === "operator" || by === "parent" ? { by } : {}),
	});
}

/** Both a worker and a supervisor fencing a stopped worker can finalize a child, under its lock. */
export function recordChildResult(
	runDir: string,
	paths: ChildPaths,
	fields: Omit<ChildResult, "finishedAt">,
	fenced = false,
) {
	const finishedAt = new Date().toISOString();
	writeJsonAtomic(paths.result, { ...fields, finishedAt });
	fs.rmSync(paths.usageWait, { force: true });
	if (fenced) fs.rmSync(paths.approval, { force: true });
	appendEvent(runPaths(runDir).events, {
		at: finishedAt,
		type: "child_result",
		childId: fields.childId,
		status: fields.status,
		...(fields.failure ? { failure: fields.failure.kind } : {}),
	});
}

export const cancelledTask = (interrupted: boolean) => ({
	status: "cancelled" as const,
	answer: "",
	reason: interrupted ? "parent_exited" : "cancelled_before_start",
	interrupted,
});

/**
 * Ask one child (`childId`), or with no ID every child, to stop: those still working (`isWorking`). Returns the
 * children asked; an ID that does not name a working child of the run asks none.
 */
export function cancelChildren(
	runDir: string,
	childId?: string,
	by: CancelRequest["by"] = process.pid,
	parentId?: string,
): string[] {
	if (childId !== undefined && !isChildId(childId)) return [];
	const ids = childId !== undefined ? [childId] : listChildren(runDir, parentId).map(state => state.child.childId);
	const requested: string[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		if (childId !== undefined && parentId !== undefined) {
			const child = readRecordLenient(Records.child, paths.manifest);
			if (child?.childId !== id || (child.parentId ?? PARENT) !== parentId) continue;
		}
		if (
			!fs.existsSync(paths.manifest) ||
			fs.existsSync(paths.delivered) ||
			readRecord(Records.childResult, paths.result)
		)
			continue;
		requestCancellation(runDir, paths, id, by);
		requested.push(id);
	}
	return requested;
}

/** What a child runs on now: its session's agent and effort once its worker started (a switch changes them). */
export function currentChoice(runDir: string, child: ChildManifest): { agent: string; effort?: string | undefined } {
	const session = readRecordLenient(Records.session, childPaths(runDir, child.childId).session);
	const { agent, effort } = session ?? child;
	return { agent, effort };
}

export function taskPreview(value: string): string {
	const task = value.replace(/\s+/g, " ").trim();
	return task.length > 120 ? task.slice(0, 120) + "…" : task;
}

/** One line about a child, for the agent and for people; `now` is what it runs on now (`currentChoice`). */
export function describeChild(
	{ child, result, delivered, cancelRequested, usageWait }: ChildState,
	now: { agent: string; effort?: string | undefined } = child,
): string {
	const task = taskPreview(child.task);
	const files = child.attachments?.length ? ` (+${child.attachments.length} attached)` : "";
	const branch = child.worktree ? ` [worktree ${child.worktree.branch}]` : "";
	const head = `${child.name ? child.name + " " : ""}${child.childId} [${now.agent}${now.effort ? ` · ${now.effort}` : ""}] ${task}${files}${branch}`;
	if (result) {
		const kind = result.status === "failed" && result.failure ? ` [${result.failure.kind}]` : "";
		return `${head} — ${result.status}${kind}${delivered ? "" : " (result not yet delivered)"}`;
	}
	if (cancelRequested) return `${head} — cancelling`;
	if (usageWait?.manual) return `${head} — paused by a usage limit: auto-resume off`;
	if (usageWait) return `${head} — working, paused by a usage limit: resumes by itself at ${usageWait.resumeAt}`;
	return `${head} — working`;
}
