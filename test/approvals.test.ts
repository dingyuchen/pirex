import { Effect } from "effect";
// Approval requests escalating from a child's pane to the parent: the conversation settles each question exactly once,
// the worker's tracker keeps `approval.json` and the event log in step, the supervisor reports each request once, and
// `pirex inspect` shows what is pending (or left behind by a worker that is gone).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { approvalBadge, pendingApprovals, readApprovalState, trackApprovals } from "../src/approvals.ts";
import { type ApprovalRequest, SessionBase } from "../src/agents/types.ts";
import { Conversation } from "../src/conversation.ts";
import { type ChildManifest, Records, type RunManifest } from "../src/domain.ts";
import { readEvents, readRecord, sleep, writeJsonAtomic } from "../src/fsutil.ts";
import { formatInspection, inspectRun } from "../src/inspect.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import { acquireStoreLock } from "../src/lock.ts";
import { superviseChild } from "../src/supervise.ts";

/** An agent that asks for approval when told, and records the answers it gets. */
class AskingSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	answers: { title: string; allow: boolean }[] = [];
	interrupted = false;

	send(): void {
		this.begin();
	}
	ask(title: string, tool?: string): void {
		const request: ApprovalRequest = { title, tool, respond: allow => this.answers.push({ title, allow }) };
		this.emit({ type: "approval", request });
	}
	done(): void {
		this.finish("completed");
	}
	interrupt() {
		return Effect.sync(() => {
			this.interrupted = true;
		});
	}
	close() {
		return Effect.void;
	}
}

let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-approvals-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let runs = 0;
/** A run with one child on disk, as `createRun` and `delegate` would leave them. */
function makeRun(): { runDir: string; childId: string } {
	const runDir = path.join(tmp, `run-${++runs}`);
	const run: RunManifest = {
		runId: `r${runs}`,
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: "work",
		agent: "fake",
		childAgent: null,
		access: "supervised",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	const childId = "c-0123456789";
	const child: ChildManifest = {
		childId,
		runId: run.runId,
		workspace: tmp,
		agent: "fake",
		task: "write the config",
		createdAt: new Date().toISOString(),
		launches: [
			{
				n: 1,
				at: new Date().toISOString(),
				sessionId: "unused",
				label: `pirex ${childId}`,
				placement: "placed",
				blockId: "block:x",
			},
		],
	};
	writeJsonAtomic(childPaths(runDir, childId).manifest, child);
	return { runDir, childId };
}

const types = (runDir: string) =>
	readEvents(runPaths(runDir).events).map(event => [event.type, event["outcome"] ?? event["summary"]]);

test("the conversation settles each approval once: answered here, or withdrawn when the work ends", async () => {
	const session = new AskingSession();
	const conversation = new Conversation(session, path.join(tmp, "settle.jsonl"));
	const settled: string[] = [];
	const asked: ApprovalRequest[] = [];
	conversation.on(event => {
		if (event.type === "approval") asked.push(event.request);
		if (event.type === "approval-settled") settled.push(`${event.request.title}: ${event.outcome}`);
	});
	conversation.send("go");
	session.ask("run npm test", "command");
	session.ask("write a.txt");
	assert.deepEqual(
		conversation.approvals.map(request => request.title),
		["run npm test", "write a.txt"],
	);
	assert.equal(asked[0]?.tool, "command", "the tool goes along with the question");
	asked[0]?.respond(true);
	asked[0]?.respond(false);
	assert.deepEqual(session.answers, [{ title: "run npm test", allow: true }], "a second answer is ignored");
	session.done();
	assert.deepEqual(settled, ["run npm test: allowed", "write a.txt: cancelled"]);
	assert.deepEqual(
		session.answers.at(-1),
		{ title: "write a.txt", allow: false },
		"a withdrawn question is declined to the runtime",
	);
	assert.equal(conversation.approvals.length, 0);

	conversation.send("again");
	session.ask("run rm -rf build");
	await Effect.runPromise(conversation.interrupt());
	assert.equal(session.interrupted, true);
	assert.deepEqual(settled.at(-1), "run rm -rf build: cancelled", "interrupting withdraws the question first");
	session.ask("one more");
	await Effect.runPromise(conversation.close());
	assert.deepEqual(settled.at(-1), "one more: cancelled", "closing withdraws it too");
});

test("a worker's approval.json and events follow its pending questions; a stale file is removed", () => {
	const { runDir, childId } = makeRun();
	const file = childPaths(runDir, childId).approval;
	writeJsonAtomic(file, {
		childId,
		launch: 0,
		pid: 1,
		requests: [{ id: "old", summary: "left behind", tool: null, requestedAt: new Date().toISOString() }],
	});
	const session = new AskingSession();
	const conversation = new Conversation(session, childPaths(runDir, childId).transcript);
	const stop = trackApprovals(conversation, { runDir, childId, launch: 2 });
	assert.equal(fs.existsSync(file), false, "an earlier worker's file is removed");

	const asked: ApprovalRequest[] = [];
	conversation.on(event => event.type === "approval" && asked.push(event.request));
	conversation.send("go");
	session.ask("run npm test", "command");
	session.ask("write b.txt", "edit");
	const pending = readRecord(Records.approval, file);
	assert.equal(pending?.launch, 2);
	assert.equal(pending?.pid, process.pid);
	assert.deepEqual(
		pending?.requests.map(r => [r.summary, r.tool]),
		[
			["run npm test", "command"],
			["write b.txt", "edit"],
		],
	);
	assert.ok(pending?.requests.every(r => r.id && !Number.isNaN(Date.parse(r.requestedAt))));

	asked[1]?.respond(false);
	assert.deepEqual(
		readRecord(Records.approval, file)?.requests.map(r => r.summary),
		["run npm test"],
	);
	asked[0]?.respond(true);
	assert.equal(fs.existsSync(file), false, "removed once nothing is pending");
	session.ask("one more");
	assert.ok(fs.existsSync(file));
	stop();
	assert.equal(fs.existsSync(file), false, "removed when the worker stops");

	assert.deepEqual(types(runDir), [
		["approval_requested", "run npm test"],
		["approval_requested", "write b.txt"],
		["approval_answered", "declined"],
		["approval_answered", "allowed"],
		["approval_requested", "one more"],
	]);
	const events = readEvents(runPaths(runDir).events);
	assert.equal(events[2]?.["requestId"], events[1]?.["requestId"], "answers name the request they answer");
	assert.equal(events[0]?.["childId"], childId);
});

test("only a live worker's requests count; inspect shows them, and marks a stale file", async () => {
	const { runDir, childId } = makeRun();
	const file = childPaths(runDir, childId).approval;
	const requestedAt = new Date().toISOString();
	writeJsonAtomic(file, {
		childId,
		launch: 1,
		pid: 1,
		requests: [{ id: "a-1", summary: "run make deploy", tool: "command", requestedAt }],
	});

	assert.equal(readApprovalState(runDir, childId)?.live, false);
	assert.deepEqual(pendingApprovals(runDir, childId), [], "no worker holds the child: the file is stale");
	let text = formatInspection(await Effect.runPromise(inspectRun(runDir, { rexStatus: false })));
	assert.match(text, /approval {3}was asking since .*: run make deploy \[command\] \(stale: no worker is running\)/);

	const lock = acquireStoreLock(childPaths(runDir, childId).lock, { role: "worker", info: { childId, launch: 1 } });
	try {
		assert.deepEqual(pendingApprovals(runDir, childId), [], "a new worker does not inherit an old worker's approvals");
		writeJsonAtomic(file, { ...readRecord(Records.approval, file)!, pid: process.pid });
		assert.deepEqual(
			pendingApprovals(runDir, childId).map(r => r.summary),
			["run make deploy"],
		);
		const view = await Effect.runPromise(inspectRun(runDir, { rexStatus: false }));
		assert.equal(view.children[0]?.approval?.live, true);
		text = formatInspection(view);
		assert.match(
			text,
			new RegExp(
				`approval {3}needs approval since ${requestedAt.replace(/\./g, "\\.")}: run make deploy \\[command\\]$`,
				"m",
			),
		);
	} finally {
		lock.release();
	}
	fs.rmSync(file);
	assert.equal((await Effect.runPromise(inspectRun(runDir, { rexStatus: false }))).children[0]?.approval, null);
});

test("the supervisor reports each request of a live worker once", async () => {
	const { runDir, childId } = makeRun();
	const run = readRecord(Records.run, runPaths(runDir).manifest)!;
	const lock = acquireStoreLock(childPaths(runDir, childId).lock, { role: "worker", info: { childId, launch: 1 } });
	const lines: string[] = [];
	const abort = new AbortController();
	const supervised = Effect.runPromise(
		superviseChild({
			run,
			runDir,
			childId,
			signal: abort.signal,
			log: line => lines.push(line),
			options: { pollMs: 10 },
		}),
	).catch((error: Error) => error);
	try {
		const request = (id: string, summary: string) => ({
			id,
			summary,
			tool: null,
			requestedAt: new Date().toISOString(),
		});
		writeJsonAtomic(childPaths(runDir, childId).approval, {
			childId,
			launch: 1,
			pid: process.pid,
			requests: [request("a-1", "run npm test")],
		});
		await Effect.runPromise(sleep(80));
		writeJsonAtomic(childPaths(runDir, childId).approval, {
			childId,
			launch: 1,
			pid: process.pid,
			requests: [request("a-1", "run npm test"), request("a-2", "write c.txt")],
		});
		await Effect.runPromise(sleep(80));
	} finally {
		abort.abort();
		lock.release();
	}
	assert.equal(((await supervised) as Error).name, "AbortError");
	const asks = lines.filter(line => line.includes("needs approval"));
	assert.deepEqual(asks, [
		`child ${childId} needs approval: run npm test. Answer y or n in its pane ("pirex ${childId}").`,
		`child ${childId} needs approval: write c.txt. Answer y or n in its pane ("pirex ${childId}").`,
	]);
});

test("the parent header's badge", () => {
	assert.equal(approvalBadge([]), undefined);
	assert.equal(approvalBadge(["c-1"]), "⚠ c-1 needs approval");
	assert.equal(approvalBadge(["c-1", "c-2", "c-3"]), "⚠ c-1 +2 need approval");
});
