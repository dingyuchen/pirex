// Approval requests that escalate from a child's pane to the parent.
//
// Under `--access supervised` a child's agent asks before it acts, and waits for a `y` or `n` in its own pane. Child
// panes open without focus, so the worker publishes what it waits on in `children/<id>/approval.json` (and the
// events log). The parent's supervisor, its header and `/status`, and `pirex inspect` read it from there.
import fs from "node:fs";
import { attempt } from "./effect.ts";
import type { Conversation } from "./conversation.ts";
import { type ApprovalState, type PendingApproval, Records } from "./domain.ts";
import { appendEvent, randomHex, readRecordLenient, writeJsonAtomic } from "./fsutil.ts";
import { childPaths, runPaths } from "./layout.ts";
import { probeStoreLock } from "./lock.ts";
import type { ApprovalRequest } from "./agents/types.ts";

/** One line for what an approval asks, as a pane shows it after `allow `. */
export const approvalSummary = (request: Pick<ApprovalRequest, "title" | "detail">): string => {
	const text = `${request.title}${request.detail ? ` (${request.detail})` : ""}`.replace(/\s+/g, " ").trim();
	return text.length > 200 ? `${text.slice(0, 200)}…` : text;
};

/**
 * Keep `approval.json` and the events log in step with the approval questions `conversation` waits on, for the worker
 * of `childId` (launch `launch`). Removes a file an earlier worker left behind. Returns a function that stops
 * tracking and removes the file.
 */
export function trackApprovals(
	conversation: Conversation,
	{ runDir, childId, launch }: { runDir: string; childId: string; launch: number },
): () => void {
	const file = childPaths(runDir, childId).approval;
	const events = runPaths(runDir).events;
	const pending = new Map<ApprovalRequest, PendingApproval>();
	const publish = (): void => {
		attempt(() => {
			if (!pending.size) fs.rmSync(file, { force: true });
			else
				writeJsonAtomic(file, {
					childId,
					launch,
					pid: process.pid,
					requests: [...pending.values()],
				} satisfies ApprovalState);
		});
	};
	fs.rmSync(file, { force: true });
	const off = conversation.on(event => {
		if (event.type === "approval") {
			const entry: PendingApproval = {
				id: `a-${randomHex(4)}`,
				summary: approvalSummary(event.request),
				tool: event.request.tool ?? null,
				requestedAt: new Date().toISOString(),
			};
			pending.set(event.request, entry);
			publish();
			appendEvent(events, {
				at: entry.requestedAt,
				type: "approval_requested",
				childId,
				launch,
				requestId: entry.id,
				summary: entry.summary,
				tool: entry.tool,
			});
		} else if (event.type === "approval-settled") {
			const entry = pending.get(event.request);
			if (!entry) return;
			pending.delete(event.request);
			publish();
			appendEvent(events, {
				at: new Date().toISOString(),
				type: "approval_answered",
				childId,
				launch,
				requestId: entry.id,
				outcome: event.outcome,
			});
		}
	});
	return () => {
		off();
		pending.clear();
		publish();
	};
}

/** What `approval.json` says, if the file exists, and whether a worker still holds the child (else it is stale). */
export function readApprovalState(
	runDir: string,
	childId: string,
): { state: ApprovalState; live: boolean } | undefined {
	const paths = childPaths(runDir, childId);
	const state = readRecordLenient(Records.approval, paths.approval);
	if (!state?.requests.length) return undefined;
	const probe = probeStoreLock(paths.lock);
	return {
		state,
		live:
			probe.held &&
			probe.owner?.role === "worker" &&
			probe.owner.pid === state.pid &&
			state.childId === childId &&
			(probe.owner.launch === undefined || probe.owner.launch === state.launch),
	};
}

/** The questions a live worker of `childId` waits on (none when there are none, or the file is stale). */
export function pendingApprovals(runDir: string, childId: string): readonly PendingApproval[] {
	const found = readApprovalState(runDir, childId);
	return found?.live ? found.state.requests : [];
}

/** The parent header's warning about children waiting for approval, e.g. `⚠ c-1a2b needs approval`. */
export function approvalBadge(childIds: readonly string[]): string | undefined {
	const [first] = childIds;
	if (first === undefined) return undefined;
	return childIds.length === 1 ? `⚠ ${first} needs approval` : `⚠ ${first} +${childIds.length - 1} need approval`;
}
