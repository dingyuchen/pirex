// A run's delegated children, as files: creating one, listing them, and asking one to stop. The `delegate` tool
// (mcp.ts) creates a child; the parent's supervisor (parent.ts) notices it, launches its worker, and delivers its
// result. Nothing here needs the parent process, so the tool can run in the MCP server the agent starts.
import fs from "node:fs";
import path from "node:path";
import { importFile, LIMITS, resolveAttachmentPath } from "./attachments.js";
import { resolveAgentRef } from "./agents/registry.js";
import { attachmentsDir } from "./conversation.js";
import { type Attachment, type CancelRequest, type ChildManifest, type ChildResult, Records, type RunManifest } from "./domain.js";
import { appendEvent, createJsonExclusive, readRecord, readRecordLenient, writeJsonAtomic } from "./fsutil.js";
import { childPaths, newChildId, runPaths } from "./layout.js";

/** Whether `file` (after symlinks) is `dir` or inside it. */
function within(file: string, dir: string): boolean {
	const real = (p: string): string => {
		try {
			return fs.realpathSync(p);
		} catch {
			return path.resolve(p);
		}
	};
	const relative = path.relative(real(dir), real(file));
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Record a new child of `run` for `task`, on `agent` (default: the run's child agent, else the parent's), with
 * `attachments` (paths, relative to the workspace) copied into the child's directory for its worker to send. `delegate`
 * never asks for approval, so under supervised access a parent may only pass files from the workspace or the run's
 * own directory (where the person's attachments are kept): nothing else leaves the machine without the person seeing.
 */
export function createChild(
	runDir: string,
	run: RunManifest,
	{ task, agent, attachments = [] }: { task: string; agent?: string | undefined; attachments?: readonly string[] },
): ChildManifest {
	const ref = resolveAgentRef(agent?.trim() || run.childAgent || run.agent);
	if (attachments.length > LIMITS.maxPerMessage) throw new Error(`at most ${LIMITS.maxPerMessage} attachments per task`);
	if (run.access === "supervised") {
		for (const spec of attachments) {
			const file = resolveAttachmentPath(spec, run.workspace);
			if (!within(file, run.workspace) && !within(file, runDir)) {
				throw new Error(`${path.basename(file)} is outside the workspace; under supervised access only workspace files and the user's attachments can be passed on`);
			}
		}
	}
	for (;;) {
		const childId = newChildId();
		const paths = childPaths(runDir, childId);
		let stored: Attachment[];
		try {
			stored = attachments.map((spec) => importFile(spec, attachmentsDir(paths.transcript), { cwd: run.workspace }));
		} catch (error) {
			fs.rmSync(paths.dir, { recursive: true, force: true });
			throw error;
		}
		const child: ChildManifest = {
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
};

/** Every child of the run, oldest first. */
export function listChildren(runDir: string): ChildState[] {
	const dir = runPaths(runDir).children;
	const ids = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
	const states: ChildState[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		const child = readRecordLenient(Records.child, paths.manifest);
		if (!child) continue;
		states.push({
			child,
			result: readRecordLenient(Records.childResult, paths.result),
			delivered: fs.existsSync(paths.delivered),
			cancelRequested: fs.existsSync(paths.cancel),
		});
	}
	return states.sort((a, b) => a.child.createdAt.localeCompare(b.child.createdAt));
}

/** Ask one child, or every child that has no result yet, to stop. Returns the children asked. */
export function cancelChildren(runDir: string, childId?: string, by: CancelRequest["by"] = process.pid): string[] {
	const ids = childId ? [childId] : listChildren(runDir).map((state) => state.child.childId);
	const requested: string[] = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		if (!fs.existsSync(paths.manifest) || readRecord(Records.childResult, paths.result)) continue;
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
export function describeChild({ child, result, delivered, cancelRequested }: ChildState): string {
	const task = child.task.replace(/\s+/g, " ").trim();
	const files = child.attachments?.length ? ` (+${child.attachments.length} attached)` : "";
	const head = `${child.childId} [${child.agent}] ${task.length > 120 ? `${task.slice(0, 120)}…` : task}${files}`;
	if (result) return `${head} — ${result.status}${delivered ? "" : " (result not yet delivered)"}`;
	return `${head} — ${cancelRequested ? "cancelling" : "working"}`;
}
