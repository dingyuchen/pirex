// On-disk layout of a run. Everything machine-readable lives here, never in terminal scrollback.
//
// <state>/runs/<runId>/
//   run.json                 run manifest: workspace, Rex session, agent identity, parent task, models, codex config
//   parent.sqlite            the parent agent's Pi Durable store (plus -wal/-shm, .lock, .owner.json)
//   result.json              the parent's settled answer, once it has one
//   events.jsonl             append-only log of launches, deliveries, and recoveries
//   children/<childId>/
//     child.json             spawn record: identity, request ID, model, input, parent relationship, launches
//     child.sqlite           the child agent's own Pi Durable store
//     result.json            the child's recorded result, written atomically by its worker
//     cancel.json            present when cancellation was requested
//     codex.json             the process group of the Codex call in progress; left behind only by a worker that died
//     worker.log             the worker's human-readable log (its Rex pane shows the live conversation)
//     launch-<n>.exit.json   how launch n's worker process ended, written by its pane wrapper; the pane itself goes on
//                            as a shell, so the pane's process state says nothing about the worker
import path from "node:path";

export const runPaths = (runDir) => ({
	runDir,
	manifest: path.join(runDir, "run.json"),
	store: path.join(runDir, "parent.sqlite"),
	result: path.join(runDir, "result.json"),
	events: path.join(runDir, "events.jsonl"),
	children: path.join(runDir, "children"),
});

export const childPaths = (runDir, childId) => {
	const dir = path.join(runDir, "children", childId);
	return {
		dir,
		manifest: path.join(dir, "child.json"),
		store: path.join(dir, "child.sqlite"),
		result: path.join(dir, "result.json"),
		cancel: path.join(dir, "cancel.json"),
		codexGroup: path.join(dir, "codex.json"),
		log: path.join(dir, "worker.log"),
		launchExit: (n) => path.join(dir, `launch-${n}.exit.json`),
	};
};

export const defaultStateDir = (workspace) => path.join(workspace, ".pirex");

export function newRunId() {
	const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `r${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Stable agent identities, recorded in manifests and stores. */
export const parentAgentId = (runId) => `pirex:${runId}:parent`;
export const childAgentId = (runId, childId) => `pirex:${runId}:${childId}`;
export const parentRequestId = (runId) => `pirex:${runId}:task`;
/** Request ID of the run's `k`-th `resume --continue` (k = 1, 2, ...). */
export const parentContinueRequestId = (runId, k) => `pirex:${runId}:continue:${k}`;
export const childRequestId = (runId, childId) => `pirex:${runId}:${childId}:input`;
