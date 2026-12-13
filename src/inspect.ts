// `pirex inspect`: a read-only view of a run, its parent, and each child, from the files alone (and Rex, for panes).
import path from "node:path";
import fs from "node:fs";
import { readApprovalState } from "./approvals.js";
import { type ChildUsage, childUsage, describeChildUsage, listChildren } from "./children.js";
import { endsBusy, readTranscript } from "./transcript.js";
import {
	type ApprovalState,
	type ChildResult,
	type LaunchExit,
	type LoggedEvent,
	type ParentResult,
	Records,
	type RunManifest,
	type SessionRecord,
	type StoreOwner,
	type TranscriptEntry,
} from "./domain.js";
import { readEvents, readJson, readRecordLenient } from "./fsutil.js";
import { childPaths, runPaths } from "./layout.js";
import { PARENT } from "./messages.js";
import { probeStoreLock } from "./lock.js";
import { NewerRecordError, readVersionedLenient, requireVersioned, VERSIONED } from "./migrate.js";
import * as rex from "./rex.js";

type LockView = { held: boolean; owner: StoreOwner | null };

export type ChildView = {
	childId: string;
	parentId: string;
	agent: string;
	/** The effort requested at delegation; the session's own (`session.effort`) is what it runs on now. */
	effort?: string;
	task: string;
	createdAt: string;
	session: SessionRecord | null;
	lock: LockView;
	launches: {
		n: number;
		at: string;
		label: string;
		placement: string;
		blockId: string | null;
		ended: { at: string; reason: string } | null;
		exit: LaunchExit | null;
		pane: string | null;
	}[];
	result: ChildResult | null;
	delivered: boolean;
	cancelRequested: boolean;
	/** Approval requests the child's agent waits on (`live` false: left behind by a worker that is gone). */
	approval: (ApprovalState & { live: boolean }) | null;
	transcript: { entries: number; working: boolean; lastMessage: string | null };
};

export type RunView = {
	runDir: string;
	run: RunManifest;
	parent: {
		session: SessionRecord | null;
		lock: LockView;
		working: boolean;
		lastMessage: string | null;
		result: ParentResult | null;
	};
	children: ChildView[];
	/** Started and working counts. Keep the original JSON key for existing clients. */
	childLimits: ChildUsage;
	events: LoggedEvent[];
};

const lockView = (base: string): LockView => {
	const probe = probeStoreLock(base);
	return probe.held ? { held: true, owner: probe.owner ?? null } : { held: false, owner: null };
};

function summary(entries: readonly TranscriptEntry[]): {
	entries: number;
	working: boolean;
	lastMessage: string | null;
} {
	const last = [...entries].reverse().find(entry => entry.kind === "message");
	return { entries: entries.length, working: endsBusy(entries), lastMessage: last?.text ?? null };
}

function approvalView(runDir: string, childId: string): ChildView["approval"] {
	const found = readApprovalState(runDir, childId);
	return found ? { ...found.state, live: found.live } : null;
}

export async function inspectRun(runDir: string, { rexStatus = true }: { rexStatus?: boolean } = {}): Promise<RunView> {
	const paths = runPaths(runDir);
	const run = requireVersioned(VERSIONED.run, paths.manifest);
	const parentTranscript = summary(readTranscript(paths.transcript));
	const children: ChildView[] = [];
	const states = listChildren(runDir);
	for (const state of states) {
		const cp = childPaths(runDir, state.child.childId);
		const launches = [];
		for (const launch of state.child.launches) {
			let pane: string | null = null;
			if (rexStatus && launch.blockId) {
				const proc = await rex.blockProcess(run.rex.sessionId, launch.blockId);
				pane = proc.state === "exited" ? `exited (${proc.exitCode})` : proc.state;
			}
			launches.push({
				n: launch.n,
				at: launch.at,
				label: launch.label,
				placement: launch.placement,
				blockId: launch.blockId ?? null,
				ended: launch.ended ?? null,
				exit: readRecordLenient(Records.launchExit, cp.launchExit(launch.n)) ?? null,
				pane,
			});
		}
		children.push({
			childId: state.child.childId,
			parentId: state.child.parentId ?? PARENT,
			agent: state.child.agent,
			...(state.child.effort ? { effort: state.child.effort } : {}),
			task: state.child.task,
			createdAt: state.child.createdAt,
			session: readVersionedLenient(VERSIONED.session, cp.session) ?? null,
			lock: lockView(cp.lock),
			launches,
			result: state.result ?? null,
			delivered: state.delivered,
			cancelRequested: state.cancelRequested,
			approval: approvalView(runDir, state.child.childId),
			transcript: summary(readTranscript(cp.transcript)),
		});
	}
	return {
		runDir,
		run,
		parent: {
			session: readVersionedLenient(VERSIONED.session, paths.session) ?? null,
			lock: lockView(paths.lock),
			working: parentTranscript.working,
			lastMessage: parentTranscript.lastMessage,
			result: readVersionedLenient(VERSIONED.parentResult, paths.result) ?? null,
		},
		children,
		childLimits: childUsage(states),
		events: fs.existsSync(paths.events) ? readEvents(paths.events) : [],
	};
}

const one = (text: string | null | undefined, max = 160): string => {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const holder = (lock: LockView): string =>
	lock.held
		? `held${lock.owner ? ` by ${lock.owner.role} pid ${lock.owner.pid} since ${lock.owner.acquiredAt}` : ""}`
		: "free";

export function formatInspection(view: RunView): string {
	const { run, parent } = view;
	const lines = [
		`Run ${run.runId}  ${view.runDir}`,
		`  workspace  ${run.workspace}`,
		`  agents     parent ${run.agent}, children ${run.childAgent ?? run.agent}; access ${run.access}`,
		`  rex        ${run.rex.sessionId}${run.rex.created ? " (created for this run)" : ""}`,
		`  children   ${describeChildUsage(view.childLimits)}`,
		`  task       ${one(run.task) || "(none yet)"}`,
		"",
		"Parent",
		`  session    ${parent.session ? `${parent.session.sessionId}${parent.session.model ? ` (${parent.session.model})` : ""}` : "(not started)"}`,
		`  lock       ${holder(parent.lock)}`,
		`  state      ${parent.working ? "working (or cut off while working)" : "idle"}`,
		`  result     ${parent.result ? `${parent.result.status}: ${one(parent.result.answer || parent.result.reason)}` : "(none yet)"}`,
	];
	for (const child of view.children) {
		lines.push(
			"",
			`Child ${child.childId}  [${child.agent}${child.effort ? ` · ${child.effort}` : ""}]  delegated by ${child.parentId}`,
			`  task       ${one(child.task)}`,
			`  session    ${child.session ? `${child.session.sessionId}${child.session.model ? ` (${child.session.model}${child.session.effort ? ` · ${child.session.effort}` : ""})` : ""}` : "(not started)"}`,
			`  lock       ${holder(child.lock)}`,
		);
		for (const launch of child.launches) {
			const exit = launch.exit ? `, worker exited ${launch.exit.code}` : "";
			const ended = launch.ended ? `, ended: ${launch.ended.reason}` : "";
			lines.push(
				`  launch ${launch.n}   ${launch.placement} ${launch.blockId ?? ""}${launch.pane ? ` (pane ${launch.pane})` : ""}${exit}${ended}`,
			);
		}
		for (const request of child.approval?.requests ?? []) {
			const tool = request.tool ? ` [${request.tool}]` : "";
			const stale = child.approval?.live ? "" : " (stale: no worker is running)";
			lines.push(
				`  approval   ${child.approval?.live ? "needs approval" : "was asking"} since ${request.requestedAt}: ${one(request.summary)}${tool}${stale}`,
			);
		}
		const result = child.result;
		lines.push(
			`  result     ${result ? `${result.status}${result.interrupted ? " (after an interrupted worker)" : ""}: ${one(result.answer || result.reason)}` : child.cancelRequested ? "(cancelling)" : "(working)"}`,
			`  delivered  ${child.delivered ? "yes" : "no"}`,
		);
	}
	lines.push("", `${view.events.length} event(s) in events.jsonl`);
	return lines.join("\n");
}

export type RunListing = {
	runId: string;
	createdAt: string;
	agent: string;
	task: string | null;
	workspace: string;
	status: string;
};

/** What a run written by a newer Pirex still says about itself, as far as it can be read. Status `newer`. */
function newerListing(manifest: string, fallbackId: string): RunListing {
	let raw: unknown;
	try {
		raw = readJson(manifest);
	} catch {}
	const field = (name: string): string | undefined => {
		const value =
			typeof raw === "object" && raw !== null && name in raw ? (raw as Record<string, unknown>)[name] : undefined;
		return typeof value === "string" ? value : undefined;
	};
	return {
		runId: field("runId") ?? fallbackId,
		createdAt: field("createdAt") ?? "",
		agent: field("agent") ?? "",
		task: field("task") ?? null,
		workspace: field("workspace") ?? "",
		status: "newer",
	};
}

/**
 * Browse saved runs without opening an agent, scanning large transcripts or querying Rex. A run written by a newer
 * Pirex is listed with status `newer`; this Pirex cannot open it.
 */
export function listRuns(stateDir: string, query: string): RunListing[] {
	const root = path.resolve(stateDir, "runs");
	if (!fs.existsSync(root)) return [];
	const needle = query.toLowerCase();
	return fs
		.readdirSync(root, { withFileTypes: true })
		.flatMap((entry): RunListing[] => {
			if (!entry.isDirectory()) return [];
			const paths = runPaths(path.join(root, entry.name));
			let listing: RunListing;
			try {
				const run = readVersionedLenient(VERSIONED.run, paths.manifest);
				if (!run) return [];
				const { runId, createdAt, agent, task, workspace } = run;
				const status = readVersionedLenient(VERSIONED.parentResult, paths.result)?.status ?? "open";
				listing = { runId, createdAt, agent, task, workspace, status };
			} catch (error) {
				if (!(error instanceof NewerRecordError)) throw error;
				listing = newerListing(paths.manifest, entry.name);
			}
			const { runId, agent, task } = listing;
			return [runId, agent, task ?? ""].some(value => value.toLowerCase().includes(needle)) ? [listing] : [];
		})
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
