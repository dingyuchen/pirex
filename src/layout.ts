// On-disk layout of a run. Everything machine-readable lives here, never in terminal scrollback.
//
// <state>/runs/<runId>/
//   run.json                 run manifest: workspace, Rex session, parent and child agents, access, task
//   title.json               optional terminal title chosen once by the interactive parent
//   session.json             the parent agent's own conversation (runtime session ID), for resume and attach
//   transcript.jsonl         the parent conversation as Pirex saw it
//   attachments/             Pirex's copies of what the parent conversation's messages carried (attachments.ts)
//   messages.lock            serializes sends that count against the run limit
//   parent.lock              held by the process driving the parent (plus parent.owner.json)
//   result.json              the parent's answer once its work, every delegation included, has ended
//   events.jsonl             append-only log of delegations, launches, deliveries, and recoveries
//   usage-wait.json          present while the parent waits for a usage limit to reset (conversation.ts)
//   inbox/                   messages to the parent from other agents of the run, children's results among them
//                            (messages.ts): <id>.json, plus <id>.delivered once the agent was sent it and, for a
//                            `message`, <id>.answered once the turn it landed in ended (its reply sent)
//   children/<childId>/
//     child.json             spawn record: agent, task, launches
//     session.json           the child agent's own conversation, reopened by a relaunched worker or `attach`
//     transcript.jsonl       the child conversation as Pirex saw it
//     attachments/           Pirex's copies of the task's attachments and of the images the agent sent back
//     started.json           present once a worker sent the delegated task to the agent
//     worker.lock            held by the child's worker (plus worker.owner.json)
//     result.json            the child's recorded result, written atomically by its worker
//     delivered.json         present once the parent was told the result
//     inbox/                 messages to this child from the parent and its siblings (same layout as the run's)
//     cancel.json            present when cancellation was requested
//     approval.json          present while the child's agent waits for the person to answer an approval request
//     usage-wait.json        present while the child waits for a usage limit to reset
//     worker.log             the worker's diagnostic log (its Rex pane shows the live conversation)
//     launch-<n>.exit.json   how launch n's worker process ended, written by its pane wrapper; the pane itself goes on
//                            as a shell, so the pane's process state says nothing about the worker
// The records' types are in domain.ts.
import path from "node:path";
import { randomHex } from "./fsutil.ts";

export type RunPaths = ReturnType<typeof runPaths>;
export type ChildPaths = ReturnType<typeof childPaths>;

const panePaths = (dir: string) => ({
	session: path.join(dir, "session.json"),
	transcript: path.join(dir, "transcript.jsonl"),
	result: path.join(dir, "result.json"),
	usageWait: path.join(dir, "usage-wait.json"),
	/** Messages to this pane (messages.ts). */
	inbox: path.join(dir, "inbox"),
});

export const runPaths = (runDir: string) =>
	({
		...panePaths(runDir),
		runDir,
		manifest: path.join(runDir, "run.json"),
		title: path.join(runDir, "title.json"),
		/** Lock base: the lock is `<lock>.lock`. */
		lock: path.join(runDir, "parent"),
		events: path.join(runDir, "events.jsonl"),
		messageLock: path.join(runDir, "messages"),
		children: path.join(runDir, "children"),
	}) as const;

export const childPaths = (runDir: string, childId: string) => {
	const dir = path.join(runDir, "children", childId);
	return {
		...panePaths(dir),
		dir,
		worktree: path.join(dir, "worktree"),
		manifest: path.join(dir, "child.json"),
		started: path.join(dir, "started.json"),
		/** Lock base: the lock is `<lock>.lock`. */
		lock: path.join(dir, "worker"),
		delivered: path.join(dir, "delivered.json"),
		cancel: path.join(dir, "cancel.json"),
		stop: path.join(dir, "stop.json"),
		approval: path.join(dir, "approval.json"),
		log: path.join(dir, "worker.log"),
		launchExit: (n: number) => path.join(dir, `launch-${n}.exit.json`),
	} as const;
};

export const defaultStateDir = (workspace: string): string => path.join(workspace, ".pirex");

export function newRunId(): string {
	const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `r${stamp}-${randomHex(2)}`;
}

export const newChildId = (): string => `c-${randomHex(5)}`;

/** Whether `id` has the shape `newChildId` gives (so it names a directory inside the run's `children`). */
export const isChildId = (id: string): boolean => /^c-[0-9a-f]{10}$/.test(id);

/** The files of one message in an inbox directory: the record, and its delivered and answered markers. */
export const inboxFiles = (inbox: string, id: string) => ({
	message: path.join(inbox, `${id}.json`),
	delivered: path.join(inbox, `${id}.delivered`),
	answered: path.join(inbox, `${id}.answered`),
});

/** Whether `id` has the shape of a message ID (`m-...` for a message or reply, `r-<childId>` for a result), safe as a file name. */
export const isMessageId = (id: string): boolean => /^[mr]-[0-9a-z-]{1,64}$/.test(id);
