import { Effect } from "../src/effect.ts";
// Messages between the agents of a run (messages.ts): addresses, the mailbox records, the inbox pump that delivers
// them (steering a busy recipient, starting a turn in an idle one), automatic replies, the per-run limit, messages
// that wait for a closed recipient, and children's results delivered through the parent's inbox.
import { executePirex } from "./fixtures/execute.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerAgent, unregisterAgent } from "../src/agents/registry.ts";
import { SessionBase } from "../src/agents/types.ts";
import { cancelChildren, createChild, listChildren } from "../src/children.ts";
import { Conversation } from "../src/conversation.ts";
import { readTranscript } from "../src/transcript.ts";
import { type ChildManifest, type ChildResult, MESSAGE_LIMIT, Records, type RunManifest } from "../src/domain.ts";
import { readEvents, readRecord, writeJsonAtomic } from "../src/fsutil.ts";
import { childPaths, inboxFiles, runPaths } from "../src/layout.ts";
import { acquireStoreLock } from "../src/lock.ts";
import { paneMcpServer } from "../src/mcp.ts";
import {
	deliveryNote,
	InboxPump,
	inboxOf,
	isAddress,
	MessageError,
	messageText,
	PARENT,
	postMessage,
	readInbox,
	sendMessage,
} from "../src/messages.ts";
import { ChildSupervisor, openParent, parentOutstanding } from "../src/parent.ts";
import { speakerOf } from "../src/tui/layout.ts";
import { runWorker } from "../src/worker.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-messages-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
afterAll(() => {
	delete process.env["PIREX_AGENTS_FILE"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

const CHILD = "c-0123456789";
const SIBLING = "c-abcdef0123";

/** A run on the fake agent with children `ids` (each launched once, still working unless `finished`). */
function makeRun(
	ids: readonly string[] = [CHILD],
	{ finished = false }: { finished?: boolean } = {},
): { runDir: string; run: RunManifest; workspace: string } {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "parent task",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: "none", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	for (const childId of ids) {
		const child: ChildManifest = {
			childId,
			runId: "r1",
			workspace,
			agent: "fake",
			task: `task of ${childId}`,
			createdAt: new Date().toISOString(),
			launches: [{ n: 1, at: new Date().toISOString(), sessionId: "none", label: "child", placement: "placed" }],
		};
		writeJsonAtomic(childPaths(runDir, childId).manifest, child);
		if (finished) {
			writeJsonAtomic(childPaths(runDir, childId).result, result(childId, "built"));
			writeJsonAtomic(childPaths(runDir, childId).delivered, { at: new Date().toISOString(), status: "done" });
		}
	}
	return { runDir, run, workspace };
}

const result = (childId: string, answer: string): ChildResult => ({
	childId,
	agent: "fake",
	model: null,
	finishedAt: new Date().toISOString(),
	launch: 1,
	status: "done",
	answer,
	reason: null,
	interrupted: false,
});

/** A session the test drives: what it was sent, and turns ended with `answer`. */
class ScriptedSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "s-scripted";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: { text: string; busy: boolean }[] = [];
	fail = false;
	send(text: string): void {
		if (this.fail) throw new Error("the agent went away");
		this.sent.push({ text, busy: this.busy });
		this.begin();
	}
	answer(text: string): void {
		this.message(text);
		this.finish("completed");
	}
	interrupt(): Effect.Effect<void> {
		return Effect.sync(() => {
			if (this.busy) this.finish("interrupted");
		});
	}
	close(): Effect.Effect<void> {
		return Effect.void;
	}
}

/** A conversation of `address` in `runDir` on a scripted session, with its inbox pump started. */
function open(runDir: string, address: string) {
	const session = new ScriptedSession();
	const transcript = address === PARENT ? runPaths(runDir).transcript : childPaths(runDir, address).transcript;
	const conversation = new Conversation(session, transcript);
	const pump = new InboxPump({ runDir, address, conversation, pollMs: 10, retryMs: 50 });
	pump.start();
	onTestFinished(async () => {
		pump.stop();
		await Effect.runPromise(conversation.close());
	});
	return { session, conversation, pump };
}

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await new Promise(resolve => setTimeout(resolve, 10));
	}
};
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("addresses: only `parent` and child IDs, which are safe as paths; unknown agents and oneself are refused", () => {
	for (const good of ["parent", CHILD]) assert.equal(isAddress(good), true, good);
	for (const bad of [
		"",
		"Parent",
		"../parent",
		"c-123",
		"c-0123456789/..",
		"C-0123456789",
		"c-012345678g",
		"/tmp/x",
		"children",
	]) {
		assert.equal(isAddress(bad), false, bad);
	}
	const { runDir, run } = makeRun();
	assert.throws(() => inboxOf(runDir, "../../etc"), MessageError);
	const refused = (to: string, from = PARENT) =>
		assert.throws(() => sendMessage(runDir, run, { from, to, text: "hi" }), MessageError, `${from} → ${to}`);
	refused("../../etc");
	refused("c-ffffffffff");
	refused(PARENT, PARENT);
	refused(CHILD, CHILD);
	refused(CHILD, "../x");
	assert.throws(() => sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "  " }), /empty/);
	assert.throws(() => postMessage(runDir, { from: "nobody", to: CHILD, kind: "reply", text: "x" }), MessageError);
	assert.equal(fs.existsSync(childPaths(runDir, CHILD).inbox), false, "nothing was written");

	// A good one: a record in the recipient's inbox, and a message_sent event.
	const message = sendMessage(runDir, run, { from: CHILD, to: PARENT, text: "which database?" });
	assert.match(message.id, /^m-/);
	const items = readInbox(runPaths(runDir).inbox);
	assert.deepEqual(
		items.map(item => [item.message.id, item.message.from, item.message.kind, item.message.agent, item.delivered]),
		[[message.id, CHILD, "message", "fake", false]],
	);
	assert.deepEqual(readRecord(Records.message, inboxFiles(runPaths(runDir).inbox, message.id).message), message);
	assert.ok(
		readEvents(runPaths(runDir).events).some(
			event => event.type === "message_sent" && event["id"] === message.id && event["to"] === PARENT,
		),
	);
	assert.match(
		messageText(message),
		/^\[Pirex\] Message from c-0123456789 \(fake\)\. Your final message this turn goes back to c-0123456789 as the reply:\nwhich database\?$/,
	);
	assert.match(
		deliveryNote(runDir, PARENT),
		/pane is closed: the message waits in its inbox until the pane is reopened/,
	);
	assert.match(deliveryNote(runDir, CHILD), /still working, but its worker is not up/);
});

test("send_message copies attachments into the recipient's store under supervised path rules", () => {
	const { runDir, run, workspace } = makeRun();
	const outside = path.join(tmp, "outside.txt");
	fs.writeFileSync(outside, "outside the workspace");
	fs.writeFileSync(path.join(workspace, "notes.txt"), "use the shared database");
	const supervised = { ...run, access: "supervised" } as const;
	assert.throws(
		() => sendMessage(runDir, supervised, { from: PARENT, to: CHILD, text: "", attachments: [outside] }),
		/outside the workspace/,
	);
	const message = sendMessage(runDir, supervised, { from: PARENT, to: CHILD, text: "", attachments: ["notes.txt"] });
	const [attachment] = message.attachments ?? [];
	assert.ok(attachment);
	assert.equal(path.dirname(attachment.path), path.join(childPaths(runDir, CHILD).dir, "attachments"));
	assert.equal(fs.readFileSync(attachment.path, "utf8"), "use the shared database");
});

test(`the run's limit: ${MESSAGE_LIMIT} messages in all, then send_message refuses with a clear reason; replies and results don't count`, async () => {
	const { runDir, run } = makeRun([CHILD, SIBLING]);
	for (let i = 0; i < MESSAGE_LIMIT; i++) {
		const [from, to] = i % 2 ? [CHILD, SIBLING] : [PARENT, CHILD];
		sendMessage(runDir, run, { from: from!, to: to!, text: `message ${i}` });
		if (i === 0) postMessage(runDir, { from: CHILD, to: PARENT, kind: "reply", text: "a reply", inReplyTo: "m-x" });
	}
	postMessage(runDir, {
		id: `r-${CHILD}`,
		from: CHILD,
		to: PARENT,
		kind: "result",
		text: "[Pirex] Child ...",
		status: "done",
	});
	assert.throws(
		() => sendMessage(runDir, run, { from: SIBLING, to: PARENT, text: "one more" }),
		error =>
			error instanceof MessageError &&
			error.limit === "max_messages" &&
			error.message.includes(`already sent ${MESSAGE_LIMIT} of its ${MESSAGE_LIMIT} allowed`),
	);

	// Through the tool, from a child's pane, which can still delegate and list its peers.
	const spec = paneMcpServer(runDir, SIBLING);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "ignore" }));
	onTestFinished(() => client.close());
	const textOf = (value: Awaited<ReturnType<Client["callTool"]>>): string => {
		const payload = JSON.parse((value.content as { text: string }[])[0]!.text);
		return payload.ok ? payload.value.text : payload.error.message;
	};
	assert.deepEqual(
		(await client.listTools()).tools.map(tool => tool.name),
		["pirex_execute"],
	);
	const refused = await executePirex(client, { name: "send_message", arguments: { to: PARENT, text: "one more" } });
	assert.equal(refused.isError, true);
	assert.match(
		textOf(refused),
		/Message refused: this run has already sent 50 of its 50 allowed agent-to-agent messages\..*Nothing was sent\./,
	);
	const bad = await executePirex(client, { name: "send_message", arguments: { to: "../parent", text: "hi" } });
	assert.match(textOf(bad), /Message refused: "\.\.\/parent" is not an agent of this run/);
	assert.equal(
		(
			await executePirex(client, {
				name: "delegate",
				arguments: { task: "x", provider: "codex", model: "sample", effort: "low" },
			})
		).isError,
		false,
	);
	const nested = listChildren(runDir, SIBLING)[0]!.child;
	assert.equal(nested.parentId, SIBLING);
	assert.equal(nested.agent, "codex:sample");
	assert.equal(nested.effort, "low");
	assert.equal(readEvents(runPaths(runDir).events).find(e => e.type === "child_created")?.["parentId"], SIBLING);
	const mine = textOf(await executePirex(client, { name: "children", arguments: {} }));
	assert.ok(mine.includes(nested.childId) && !mine.includes(CHILD));
	const cancel = (id: string) => executePirex(client, { name: "cancel_child", arguments: { child_id: id } });
	assert.equal((await cancel(CHILD)).isError, true);
	assert.equal((await cancel(nested.childId)).isError, false);
	assert.equal(listChildren(runDir, PARENT).length, 2);
	assert.ok(!fs.existsSync(childPaths(runDir, CHILD).cancel));
	const agents = textOf(await executePirex(client, { name: "agents", arguments: {} }));
	assert.match(agents, /^parent \[fake\] — the coordinator that delegated your task \(pane closed\)$/m);
	assert.match(agents, new RegExp(`^${CHILD} \\[fake\\] task of ${CHILD} — working \\(pane closed\\) — sibling$`, "m"));
	assert.ok(!agents.includes(SIBLING));
	assert.match(agents, /your child/);
	const events = readEvents(runPaths(runDir).events).filter(event => event.type === "message_refused");
	assert.deepEqual(
		events.map(event => event["limit"] ?? null),
		["max_messages", null],
	);
});

test("a message from the parent steers a busy child, and the child's final message of that turn comes back as the reply", async () => {
	const { runDir, run } = makeRun();
	const child = open(runDir, CHILD);
	child.conversation.send("the delegated task", "task");
	const message = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "use postgres" });
	await until(() => child.session.sent.length === 2);
	assert.deepEqual(
		child.session.sent[1],
		{ text: messageText(message), busy: true },
		"sent while the child works: it steers the work",
	);
	await until(() => fs.existsSync(inboxFiles(childPaths(runDir, CHILD).inbox, message.id).delivered));
	const entry = readTranscript(childPaths(runDir, CHILD).transcript).find(item => item.kind === "pirex");
	assert.equal(entry?.from, PARENT);
	assert.equal(entry?.name, "message");
	assert.equal(speakerOf(entry!, { child: true }), "peer", "shown under its sender, as a message");
	assert.equal(readInbox(runPaths(runDir).inbox).length, 0, "no reply before the turn ends");
	assert.equal(parentOutstanding(runDir), true, "the parent still awaits the child (it is working)");

	child.session.answer("done, with postgres");
	await until(() => readInbox(runPaths(runDir).inbox).length === 1);
	const [reply] = readInbox(runPaths(runDir).inbox);
	assert.deepEqual(
		[reply!.message.kind, reply!.message.from, reply!.message.inReplyTo, reply!.message.text],
		["reply", CHILD, message.id, "done, with postgres"],
	);
	assert.ok(fs.existsSync(inboxFiles(childPaths(runDir, CHILD).inbox, message.id).answered));
});

test("messages that share a turn each get a reply linked to the original", async () => {
	const { runDir, run } = makeRun();
	const child = open(runDir, CHILD);
	const first = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "first question" });
	const second = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "second question" });
	await until(() => child.session.sent.length === 2);
	child.session.answer("both answered");
	await until(() => readInbox(runPaths(runDir).inbox).length === 2);
	const replies = readInbox(runPaths(runDir).inbox).map(({ message }) => [message.inReplyTo, message.text] as const);
	assert.deepEqual(
		new Map(replies),
		new Map([
			[first.id, "both answered"],
			[second.id, "both answered"],
		]),
	);
});

test("a child's message reaches the parent mid-task (through the child's MCP server), and waits while the parent is closed", async () => {
	const { runDir } = makeRun();
	const paths = childPaths(runDir, CHILD);
	const manifest = readRecord(Records.child, paths.manifest)!;
	writeJsonAtomic(paths.manifest, { ...manifest, task: "send[to=parent]: which database should I use?" });
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: CHILD, launch: 1, interactive: false })), 0);
	const recorded = readRecord(Records.childResult, paths.result)!;
	assert.equal(recorded.status, "done");
	assert.match(
		recorded.answer,
		/^sent 1 message\(s\)\nSent to parent \(m-[0-9a-z-]+\)\. parent's pane is closed: the message waits in its inbox/,
	);
	const [item] = readInbox(runPaths(runDir).inbox);
	assert.deepEqual(
		[item?.message.from, item?.message.kind, item?.message.text, item?.delivered],
		[CHILD, "message", "which database should I use?", false],
	);
	assert.equal(parentOutstanding(runDir), true, "an undelivered message to the parent is outstanding");
});

test("reply round trip: the parent asks a finished child, the child answers, the reply reaches the parent and gets no reply", async () => {
	const { runDir, run } = makeRun([CHILD], { finished: true });
	const parent = open(runDir, PARENT);
	const child = open(runDir, CHILD);
	const question = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "why postgres?" });
	await until(() => child.session.sent.length === 1);
	assert.equal(child.session.sent[0]!.busy, false, "the idle child starts a turn for it");
	child.session.answer("it was already in the stack");
	await until(() => parent.session.sent.length === 1);
	assert.match(
		parent.session.sent[0]!.text,
		/^\[Pirex\] Reply from c-0123456789 \(fake\) to your message:\nit was already in the stack$/,
	);
	const entry = readTranscript(runPaths(runDir).transcript).find(item => item.kind === "pirex");
	assert.deepEqual([entry?.from, entry?.name, entry?.agent], [CHILD, "reply", "fake"]);
	parent.session.answer("thanks");
	await pause(150);
	assert.deepEqual(
		readInbox(childPaths(runDir, CHILD).inbox).map(item => item.message.id),
		[question.id],
		"a reply gets no reply",
	);
	const delivered = readEvents(runPaths(runDir).events)
		.filter(event => event.type === "message_delivered")
		.map(event => event["kind"]);
	assert.deepEqual(delivered, ["message", "reply"]);
});

test("a message to a closed parent waits, is delivered when the parent reopens, and the parent's answer goes back as the reply", async () => {
	const { runDir, run } = makeRun([CHILD], { finished: true });
	const question = sendMessage(runDir, run, { from: CHILD, to: PARENT, text: "may I refactor the db layer?" });
	await pause(100);
	assert.equal(readInbox(runPaths(runDir).inbox)[0]?.delivered, false);
	const parent = await Effect.runPromise(openParent(runDir, { log: () => {}, supervisorOptions: { pollMs: 20 } }));
	try {
		assert.equal(readInbox(runPaths(runDir).inbox)[0]?.delivered, false, "opened but not started: nothing is taken up");
		parent.start();
		await until(() => readInbox(childPaths(runDir, CHILD).inbox).length === 1, 20_000);
		const [reply] = readInbox(childPaths(runDir, CHILD).inbox);
		assert.deepEqual(
			[reply?.message.kind, reply?.message.from, reply?.message.inReplyTo],
			["reply", PARENT, question.id],
		);
		assert.equal(reply?.message.text, "answered: may I refactor the db layer?");
		assert.equal(readInbox(runPaths(runDir).inbox)[0]?.delivered, true);
		assert.equal(parent.supervisor.scan(), 0, "nothing outstanding: the child is closed, so its reply is not awaited");
	} finally {
		await Effect.runPromise(parent.close());
	}
});

test("a parent's message to a working child waits until its worker starts, and steers the task", async () => {
	const { runDir, run } = makeRun();
	const paths = childPaths(runDir, CHILD);
	const manifest = readRecord(Records.child, paths.manifest)!;
	writeJsonAtomic(paths.manifest, { ...manifest, task: "build it [slow:800]" });
	const message = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "use postgres" });
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: CHILD, launch: 1, interactive: false })), 0);
	const files = inboxFiles(paths.inbox, message.id);
	assert.ok(fs.existsSync(files.delivered) && fs.existsSync(files.answered));
	// ACP queues input sent while the agent works: the message is the last prompt of the task's work.
	assert.equal(readRecord(Records.childResult, paths.result)?.answer, "answered: use postgres");
	const [reply] = readInbox(runPaths(runDir).inbox);
	assert.deepEqual(
		[reply?.message.kind, reply?.message.inReplyTo, reply?.message.text],
		["reply", message.id, "answered: use postgres"],
	);
});

test("a child's result goes through the parent's inbox, delivered exactly once per process and recorded in delivered.json", async () => {
	const { runDir, run } = makeRun([CHILD, SIBLING]);
	writeJsonAtomic(childPaths(runDir, CHILD).result, result(CHILD, "built it"));
	writeJsonAtomic(childPaths(runDir, SIBLING).result, result(SIBLING, "tested it"));
	const sent: { text: string; from?: string | undefined; name?: string | undefined }[] = [];
	const conversation = {
		session: { agent: "fake" },
		deliver: (text: string, _attachments: unknown, meta?: { from?: string; name?: string }) =>
			Effect.sync(() => void sent.push({ text, from: meta?.from, name: meta?.name })),
		nextIdle: () => Effect.never,
	} as unknown as Conversation;
	const supervisor = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 10 });
	supervisor.start();
	onTestFinished(() => supervisor.stop());
	await until(
		() => fs.existsSync(childPaths(runDir, CHILD).delivered) && fs.existsSync(childPaths(runDir, SIBLING).delivered),
	);
	for (let i = 0; i < 5; i++) {
		supervisor.scan();
		await pause(30);
	}
	assert.equal(sent.length, 2, "each result once");
	for (const [childId, answer] of [
		[CHILD, "built it"],
		[SIBLING, "tested it"],
	] as const) {
		const delivery = sent.find(item => item.from === childId);
		assert.equal(delivery?.name, "result");
		assert.match(
			delivery?.text ?? "",
			new RegExp(
				`^\\[Pirex\\] Child ${childId} \\(fake\\), task: task of ${childId}\\nFinished\\.\\nIts final message:\\n${answer}$`,
			),
		);
		assert.equal(
			readRecord(Records.message, inboxFiles(runPaths(runDir).inbox, `r-${childId}`).message)?.status,
			"done",
		);
	}
	const events = readEvents(runPaths(runDir).events);
	assert.equal(events.filter(event => event.type === "result_delivered").length, 2);
	assert.equal(supervisor.scan(), 0);
	assert.equal(parentOutstanding(runDir), false);

	// A restarted parent: the results are already delivered, so nothing is sent again.
	supervisor.stop();
	const again = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 10 });
	again.start();
	await pause(100);
	again.stop();
	assert.equal(sent.length, 2);
});

test("a result posted and delivered by a parent that died before recording the child delivered is recorded, not sent again", async () => {
	const { runDir, run } = makeRun();
	writeJsonAtomic(childPaths(runDir, CHILD).result, result(CHILD, "built it"));
	// What the earlier process left: the result message, delivered, but no delivered.json.
	const { message } = postMessage(runDir, {
		id: `r-${CHILD}`,
		from: CHILD,
		to: PARENT,
		kind: "result",
		text: "[Pirex] Child ...",
		status: "done",
	});
	writeJsonAtomic(inboxFiles(runPaths(runDir).inbox, message.id).delivered, { at: new Date().toISOString() });
	const sent: string[] = [];
	const conversation = {
		session: { agent: "fake" },
		deliver: (text: string) => Effect.sync(() => void sent.push(text)),
		nextIdle: () => Effect.never,
	} as unknown as Conversation;
	const supervisor = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 10 });
	supervisor.start();
	onTestFinished(() => supervisor.stop());
	await until(() => fs.existsSync(childPaths(runDir, CHILD).delivered));
	await pause(50);
	assert.deepEqual(sent, []);
});

test("a delivery that fails is tried again, in order, and recorded only once the agent was sent it", async () => {
	const { runDir, run } = makeRun([CHILD], { finished: true });
	const child = open(runDir, CHILD);
	child.session.fail = true;
	const first = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "first" });
	await pause(5);
	const second = sendMessage(runDir, run, { from: PARENT, to: CHILD, text: "second" });
	await pause(120);
	const inbox = childPaths(runDir, CHILD).inbox;
	assert.equal(fs.existsSync(inboxFiles(inbox, first.id).delivered), false);
	child.session.fail = false;
	await until(() => fs.existsSync(inboxFiles(inbox, second.id).delivered));
	assert.deepEqual(
		child.session.sent.map(item => item.text.split("\n")[1]),
		["first", "second"],
		"in the order they were sent",
	);
	// The pump tried the first one many times meanwhile; a failed send leaves no entry behind.
	assert.equal(readTranscript(childPaths(runDir, CHILD).transcript).filter(entry => entry.kind === "pirex").length, 2);
});

test("a worker delivers a nested result once to its own conversation without replying or supervising peers", async () => {
	const { runDir, run } = makeRun([CHILD, SIBLING]);
	const nested = await Effect.runPromise(createChild(runDir, run, { task: "nested", parentId: CHILD }));
	const cp = childPaths(runDir, nested.childId);
	const lock = acquireStoreLock(cp.lock, { role: "worker" });
	const owner = childPaths(runDir, CHILD);
	writeJsonAtomic(childPaths(runDir, SIBLING).result, result(SIBLING, "unrelated"));
	const worker = Effect.runPromise(runWorker({ runDir, childId: CHILD, launch: 1, interactive: false }));
	try {
		await until(() => readTranscript(owner.transcript).some(entry => entry.kind === "idle"));
		assert.equal(fs.existsSync(owner.result), false);
	} finally {
		writeJsonAtomic(cp.result, result(nested.childId, "nested answer"));
		lock.release();
	}
	assert.equal(await worker, 0);
	assert.equal(readRecord(Records.childResult, owner.result)?.answer, "parent saw: nested answer");
	assert.equal(fs.existsSync(cp.delivered), true);
	assert.equal(fs.existsSync(childPaths(runDir, SIBLING).delivered), false);
	assert.deepEqual(
		readInbox(owner.inbox).map(i => [i.message.kind, i.message.to, i.delivered]),
		[["result", CHILD, true]],
	);
	assert.equal(
		readTranscript(owner.transcript).filter(e => e.from === nested.childId && e.name === "result").length,
		1,
	);
	assert.deepEqual(readInbox(cp.inbox), []);
	assert.deepEqual(readInbox(runPaths(runDir).inbox), []);
});

test("cancelling a worker cancels the work it delegated, and its result waits for those children", async () => {
	const { runDir, run } = makeRun([CHILD]);
	const owner = childPaths(runDir, CHILD);
	const manifest = readRecord(Records.child, owner.manifest)!;
	writeJsonAtomic(owner.manifest, { ...manifest, task: "work [slow:20000]" });
	const nested = await Effect.runPromise(createChild(runDir, run, { task: "nested", parentId: CHILD }));
	const cp = childPaths(runDir, nested.childId);
	const lock = acquireStoreLock(cp.lock, { role: "worker" });
	const worker = Effect.runPromise(runWorker({ runDir, childId: CHILD, launch: 1, interactive: false }));
	try {
		await until(() => fs.existsSync(owner.started));
		// Only the direct owner may cancel: the run's parent cannot reach its grandchild.
		assert.deepEqual(cancelChildren(runDir, nested.childId, "parent", PARENT), []);
		assert.deepEqual(cancelChildren(runDir, CHILD, "parent", PARENT), [CHILD]);
		await until(() => fs.existsSync(cp.cancel));
		await until(() => fs.existsSync(owner.result));
		assert.equal(readRecord(Records.childResult, owner.result)?.status, "cancelled");
	} finally {
		writeJsonAtomic(cp.result, { ...result(nested.childId, ""), status: "cancelled", reason: "cancelled" });
		lock.release();
	}
	assert.equal(await worker, 0);
	assert.equal(fs.existsSync(cp.delivered), true);
});

test("a worker keeps the effort a normalized legacy model ID carried, for a reopened session", async () => {
	registerAgent("fake-agy", { command: process.execPath, args: [FAKE_ACP], env: { FAKE_ACP_ANTIGRAVITY: "1" } });
	const { runDir } = makeRun([CHILD]);
	const paths = childPaths(runDir, CHILD);
	const manifest = readRecord(Records.child, paths.manifest)!;
	writeJsonAtomic(paths.manifest, { ...manifest, agent: "fake-agy:fake-smart-high", task: "hello" });
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: CHILD, launch: 1, interactive: false })), 0);
	const session = readRecord(Records.session, paths.session)!;
	assert.equal(session.agent, "fake-agy:fake-smart");
	assert.equal(session.effort, "high");
});

test("`claudecode` means Claude unless an ACP agent is registered under that name", async () => {
	const { runDir, run } = makeRun([]);
	assert.equal(
		(await Effect.runPromise(createChild(runDir, run, { task: "a", provider: "claudecode" }))).agent,
		"claude",
	);
	registerAgent("claudecode", { command: process.execPath, args: [FAKE_ACP], env: {} });
	try {
		assert.equal(
			(await Effect.runPromise(createChild(runDir, run, { task: "b", provider: "claudecode" }))).agent,
			"claudecode",
		);
	} finally {
		unregisterAgent("claudecode");
	}
});
