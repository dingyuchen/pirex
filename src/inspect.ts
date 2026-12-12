// `pirex inspect`: a read-only view of a run, its parent, and each child, from the files alone (and Rex, for panes).
import path from "node:path";
import fs from "node:fs";
import { type ChildUsage, childUsage, describeChildUsage, listChildren } from "./children.js";
import { endsBusy, readTranscript } from "./conversation.js";
import { type ChildResult, type LaunchExit, type LoggedEvent, type ParentResult, Records, type RunManifest, type SessionRecord, type StoreOwner, type TranscriptEntry } from "./domain.js";
import { readEvents, readRecordLenient, requireRecord } from "./fsutil.js";
import { childPaths, runPaths } from "./layout.js";
import { probeStoreLock } from "./lock.js";
import * as rex from "./rex.js";

type LockView = { held: boolean; owner: StoreOwner | null };

export type ChildView = {
	childId: string;
	agent: string;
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
	/** The run's limits on children (defaults filled in) and how much of each is used. */
	childLimits: ChildUsage;
	events: LoggedEvent[];
};

const lockView = (base: string): LockView => {
	const probe = probeStoreLock(base);
	return probe.held ? { held: true, owner: probe.owner ?? null } : { held: false, owner: null };
};

function summary(entries: readonly TranscriptEntry[]): { entries: number; working: boolean; lastMessage: string | null } {
	const last = [...entries].reverse().find((entry) => entry.kind === "message");
	return { entries: entries.length, working: endsBusy(entries), lastMessage: last?.text ?? null };
}

export async function inspectRun(runDir: string, { rexStatus = true }: { rexStatus?: boolean } = {}): Promise<RunView> {
	const paths = runPaths(runDir);
	const run = requireRecord(Records.run, paths.manifest);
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
			agent: state.child.agent,
			task: state.child.task,
			createdAt: state.child.createdAt,
			session: readRecordLenient(Records.session, cp.session) ?? null,
			lock: lockView(cp.lock),
			launches,
			result: state.result ?? null,
			delivered: state.delivered,
			cancelRequested: state.cancelRequested,
			transcript: summary(readTranscript(cp.transcript)),
		});
	}
	return {
		runDir,
		run,
		parent: {
			session: readRecordLenient(Records.session, paths.session) ?? null,
			lock: lockView(paths.lock),
			working: parentTranscript.working,
			lastMessage: parentTranscript.lastMessage,
			result: readRecordLenient(Records.parentResult, paths.result) ?? null,
		},
		children,
		childLimits: childUsage(run, states),
		events: fs.existsSync(paths.events) ? readEvents(paths.events) : [],
	};
}

const one = (text: string | null | undefined, max = 160): string => {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const holder = (lock: LockView): string =>
	lock.held ? `held${lock.owner ? ` by ${lock.owner.role} pid ${lock.owner.pid} since ${lock.owner.acquiredAt}` : ""}` : "free";

export function formatInspection(view: RunView): string {
	const { run, parent } = view;
	const lines = [
		`Run ${run.runId}  ${view.runDir}`,
		`  workspace  ${run.workspace}`,
		`  agents     parent ${run.agent}, children ${run.childAgent ?? run.agent}; access ${run.access}`,
		`  rex        ${run.rex.sessionId}${run.rex.created ? " (created for this run)" : ""}`,
		`  children   ${describeChildUsage(view.childLimits)} (limits: --max-children, --max-concurrent-children)`,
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
			`Child ${child.childId}  [${child.agent}]`,
			`  task       ${one(child.task)}`,
			`  session    ${child.session ? `${child.session.sessionId}${child.session.model ? ` (${child.session.model})` : ""}` : "(not started)"}`,
			`  lock       ${holder(child.lock)}`,
		);
		for (const launch of child.launches) {
			const exit = launch.exit ? `, worker exited ${launch.exit.code}` : "";
			const ended = launch.ended ? `, ended: ${launch.ended.reason}` : "";
			lines.push(`  launch ${launch.n}   ${launch.placement} ${launch.blockId ?? ""}${launch.pane ? ` (pane ${launch.pane})` : ""}${exit}${ended}`);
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

/** Browse saved runs without opening an agent, scanning large transcripts or querying Rex. */
export function listRuns(stateDir: string, query: string) {
	const root = path.resolve(stateDir, "runs");
	if (!fs.existsSync(root)) return [];
	const needle = query.toLowerCase();
	return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
		if (!entry.isDirectory()) return [];
		const paths = runPaths(path.join(root, entry.name));
		const run = readRecordLenient(Records.run, paths.manifest);
		if (!run || ![run.runId, run.agent, run.task ?? ""].some(value => value.toLowerCase().includes(needle))) return [];
		const { runId, createdAt, agent, task, workspace } = run;
		const status = readRecordLenient(Records.parentResult, paths.result)?.status ?? "open";
		return [{ runId, createdAt, agent, task, workspace, status }];
	}).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
