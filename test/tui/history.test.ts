// /continue and /resume in the pane, in OpenTUI's headless test renderer: /continue carries on a usage wait (or hands
// off to a provider queued with /model); /resume lists saved threads, filters, refuses what cannot be opened, opens the
// chosen one beside the current thread and leaves for it, and backs out safely on failure, Esc or new work.
import { Effect, fromPromise } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, test } from "bun:test";
import type { CapturedFrame } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import type { Attachment } from "../../src/domain.ts";
import type { HistoryThread, OpenedThread, ThreadHistory } from "../../src/history.ts";
import type { ModelSource } from "../../src/models.ts";
import { ChatUI, HANDOFF_CONTINUE_PROMPT, chatTitle } from "../../src/tui/index.tsx";

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	send(text: string, _attachments: readonly Attachment[] = []): void {
		this.sent.push(text);
		this.begin();
		this.emit({ type: "prompt-accepted" });
	}
	end(): void {
		this.finish("completed");
	}
	/** The work stops on a usage limit that resets in an hour. */
	limit(): void {
		this.finish("failed", "usage limit", {
			kind: "usage_limit",
			message: "usage limit",
			resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
	}
	/** The agent asks for approval: resolves with the answer. */
	ask(title: string) {
		return this.requestApproval({ title });
	}
	interrupt() {
		return Effect.sync(() => {
			if (this.busy) this.finish("interrupted");
		});
	}
	close() {
		return Effect.void;
	}
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-tui-history-"));
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const thread = (runId: string, title: string, extra: Partial<HistoryThread> = {}): HistoryThread => ({
	runId,
	runDir: path.join(tmp, runId),
	title,
	agent: "codex",
	status: "open",
	createdAt: "2026-12-01T00:00:00.000Z",
	activeAt: new Date(Date.now() - 3_600_000).toISOString(),
	current: false,
	locked: false,
	...extra,
});

async function open({ history, models }: { history?: ThreadHistory; models?: ModelSource } = {}) {
	setup = await createTestRenderer({ width: 100, height: 40 });
	const dir = fs.mkdtempSync(path.join(tmp, "pane-"));
	const session = new FakeSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { jitterMs: 0 });
	ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: { left: chatTitle(session.agent, session.model, dir) },
				conversation,
				cwd: dir,
				...(history ? { history } : {}),
				...(models ? { models } : {}),
			},
			setup.renderer,
		),
	);
	const t = setup;
	const text = () => t.captureCharFrame();
	const frame = async (until: (frame: CapturedFrame) => boolean, what: string): Promise<void> => {
		for (let i = 0; i < 50; i++) {
			await t.renderOnce();
			if (until(t.captureSpans())) return;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${t.captureCharFrame()}`);
	};
	const type = async (line: string): Promise<void> => {
		await t.mockInput.typeText(line);
		t.mockInput.pressEnter();
	};
	const shows = (what: string | RegExp) =>
		frame(() => (typeof what === "string" ? text().includes(what) : what.test(text())), String(what));
	return { t, ui, session, conversation, text, frame, type, shows };
}

/** A history whose `open` resolves when the test says so, recording commits and cancels. */
function fakeHistory(threads: HistoryThread[], { released }: { released?: Promise<void> } = {}) {
	const calls = { opened: [] as string[], committed: 0, cancelled: 0 };
	let settle: { resolve: (value: OpenedThread) => void; reject: (error: Error) => void } | undefined;
	const history: ThreadHistory = {
		threads: () => threads,
		open: chosen =>
			Effect.suspend(() => {
				calls.opened.push(chosen.runId);
				const arrival = Promise.withResolvers<OpenedThread>();
				settle = arrival;
				const arrived = fromPromise(() => arrival.promise);
				// Like a real thread, one given up while it opens is released before the interruption completes.
				return arrived.pipe(
					Effect.onInterrupt(() => Effect.ignore(Effect.flatMap(arrived, thread => thread.cancel()))),
				);
			}),
	};
	const opened = (runId: string): OpenedThread => ({
		runDir: path.join(tmp, runId),
		commit: () => void calls.committed++,
		cancel: () =>
			Effect.gen(function* () {
				calls.cancelled++;
				if (released) yield* fromPromise(() => released);
			}),
	});
	return {
		history,
		calls,
		resolve: (runId: string) => settle?.resolve(opened(runId)),
		reject: (message: string) => settle?.reject(new Error(message)),
	};
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test("/continue carries on a usage wait on the same session; nothing waiting says so", async () => {
	const { session, conversation, type, shows } = await open();
	await type("/continue");
	await shows("nothing is waiting");
	await type("work");
	session.limit();
	assert.ok(conversation.usageWait, "waiting for the reset");
	await shows("/continue now");
	await shows("paused: a message goes now · /continue · /cancel");
	await type("/continue");
	await settle();
	assert.equal(conversation.usageWait, undefined);
	assert.match(session.sent.at(-1) ?? "", /usage limit[\s\S]*try again now/);
	assert.equal(session.busy, true, "carried on in the same session");
});

test("/continue during a usage wait hands off to the provider queued with /model", async () => {
	let queued = false;
	const models: ModelSource = {
		providers: () => [],
		listModels: () => Effect.succeed([]),
		open: () => Effect.fail(new Error("unexpected picker")),
		hasQueuedProvider: () => queued,
	};
	const { session, conversation, type } = await open({ models });
	let prompts = 0;
	conversation.beforePrompt = () => void prompts++;
	await type("work");
	assert.equal(prompts, 1);
	session.limit();
	queued = true;
	await type("/continue");
	await settle();
	assert.equal(conversation.usageWait, undefined);
	assert.equal(prompts, 2, "the prompt goes through the queued switch, unlike a recovery");
	assert.equal(session.sent.at(-1), HANDOFF_CONTINUE_PROMPT);
});

test("/resume lists threads recent first, filters, refuses what it cannot open, and Esc closes", async () => {
	const { history, calls } = fakeHistory([
		thread("r-here", "The thread shown here", { current: true }),
		thread("r-login", "Fix the login form"),
		thread("r-held", "Refactor login service", { locked: true }),
		thread("r-docs", "Write the docs", { status: "done" }),
	]);
	const { t, type, shows, text, frame } = await open({ history });
	await type("/resume");
	await shows("Resume a thread");
	assert.match(text(), /The thread shown here.*this pane/);
	assert.match(text(), /Refactor login service.*open elsewhere/);
	assert.match(text(), /› Fix the login form/, "starts on the newest thread not shown here");
	await t.mockInput.typeText("login");
	await shows("1/2");
	assert.doesNotMatch(text(), /Write the docs/);
	t.mockInput.pressArrow("down");
	t.mockInput.pressEnter();
	await shows("open in another Pirex process");
	assert.deepEqual(calls.opened, []);
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Resume a thread"), "closed");
	await type("/resume docs");
	await shows("1/1");
	assert.match(text(), /› Write the docs/);
});

test("/resume opens the chosen thread, blocks the composer meanwhile, then leaves for it", async () => {
	const { history, calls, resolve } = fakeHistory([thread("r-one", "First thread"), thread("r-two", "Second thread")]);
	const { t, ui, session, type, shows } = await open({ history });
	const left = Effect.runPromise(ui.run());
	await type("/resume second");
	await shows("› Second thread");
	t.mockInput.pressEnter();
	await shows("Opening Second thread…");
	await shows("opening a saved thread");
	assert.deepEqual(calls.opened, ["r-two"]);
	resolve("r-two");
	const next = await left;
	assert.equal(next?.runDir, path.join(tmp, "r-two"));
	assert.equal(calls.committed, 1);
	assert.equal(calls.cancelled, 0);
	assert.deepEqual(session.sent, []);
});

test("/resume refuses while the conversation works, and cancels a switch that new work overtakes", async () => {
	const { history, calls, resolve } = fakeHistory([thread("r-one", "First thread")]);
	const { t, session, conversation, type, shows, text } = await open({ history });
	await type("working");
	await type("/resume");
	await shows("This conversation is working");
	assert.doesNotMatch(text(), /Resume a thread/);
	session.end();
	await type("/resume");
	await shows("› First thread");
	t.mockInput.pressEnter();
	await shows("Opening First thread");
	// A child's result arrives while the thread opens: the pane stays.
	conversation.send("[Pirex] Child c-1 finished", "pirex");
	resolve("r-one");
	await shows("This conversation is working");
	assert.equal(calls.committed, 0);
	assert.equal(calls.cancelled, 1);
});

test("/resume reports a thread that fails to open and stays; Esc while opening releases it when it arrives", async () => {
	const { history, calls, resolve, reject } = fakeHistory([thread("r-one", "First thread")]);
	const { t, session, type, shows, frame, text } = await open({ history });
	await type("/resume");
	await shows("› First thread");
	t.mockInput.pressEnter();
	await shows("Opening First thread");
	reject("run.json is locked by another Pirex process");
	await shows("Could not open that thread: run.json is locked");
	t.mockInput.pressEnter();
	await shows("Opening First thread");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Opening First thread"), "given up");
	await type("still here");
	assert.deepEqual(session.sent, ["still here"], "the composer works again after Esc");
	resolve("r-one");
	await settle();
	assert.equal(calls.committed, 0);
	assert.equal(calls.cancelled, 1);
});

test("leaving while a thread given up with Esc still opens waits for it, and releases it", async () => {
	const { history, calls, resolve } = fakeHistory([thread("r-one", "First thread")]);
	const { t, ui, type, shows, frame, text } = await open({ history });
	const left = Effect.runPromise(ui.run());
	let done = false;
	void left.then(() => (done = true));
	await type("/resume");
	await shows("› First thread");
	t.mockInput.pressEnter();
	await shows("Opening First thread");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Opening First thread"), "given up");
	await type("/exit");
	await settle();
	assert.equal(done, false, "the pane waits for the opening thread before it lets the caller exit");
	resolve("r-one");
	assert.equal(await left, undefined, "left, not switched");
	assert.equal(calls.committed, 0);
	assert.equal(calls.cancelled, 1, "the thread opened late was released");
});

test("a thread given up with Esc is still switching until it is released: no new /resume, and leaving waits", async () => {
	let release!: () => void;
	const { history, calls, resolve } = fakeHistory([thread("r-one", "First thread")], {
		released: new Promise<void>(r => (release = r)),
	});
	const { t, ui, type, shows, frame, text } = await open({ history });
	const left = Effect.runPromise(ui.run());
	let done = false;
	void left.then(() => (done = true));
	await type("/resume");
	await shows("› First thread");
	t.mockInput.pressEnter();
	await shows("Opening First thread");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("Opening First thread"), "given up");
	resolve("r-one");
	await settle();
	assert.equal(calls.cancelled, 1, "its release began");
	await type("/resume");
	await shows("A thread is already opening");
	assert.deepEqual(calls.opened, ["r-one"], "nothing else opened while the first is released");
	await type("/exit");
	await settle();
	assert.equal(done, false, "leaving waits for the release");
	release();
	assert.equal(await left, undefined);
	assert.equal(calls.committed, 0);
});

test("an approval asked while /resume is open closes the list, and y answers it", async () => {
	const { history } = fakeHistory([thread("r-one", "First thread")]);
	const { t, session, type, shows, frame, text } = await open({ history });
	await type("/resume");
	await shows("Resume a thread");
	const answer = Effect.runPromise(session.ask("write a.txt"));
	await shows("approve? y / n");
	await frame(() => !text().includes("Resume a thread"), "the list closed");
	await t.mockInput.typeText("y");
	t.mockInput.pressEnter();
	assert.equal(await answer, true);
});

test("/resume is unavailable in a pane without saved threads (a child's)", async () => {
	const { type, shows } = await open();
	await type("/resume");
	await shows("Switching threads is unavailable in this pane");
});

test("/resume checks a locked local pane on Enter and click, and Esc aborts startup", async () => {
	const row = thread("locked", "Check this thread", { locked: true, reclaimable: true });
	let opened = 0;
	let interrupted = 0;
	const history: ThreadHistory = {
		threads: () => [row],
		open: () =>
			Effect.callback<OpenedThread, unknown>(() => {
				opened++;
				return Effect.sync(() => {
					interrupted++;
				});
			}),
	};
	const { t, type, shows, text } = await open({ history });
	for (const method of ["enter", "click"]) {
		await type("/resume");
		await shows("check and open");
		assert.doesNotMatch(text(), /open elsewhere/);
		if (method === "enter") t.mockInput.pressEnter();
		else
			await t.mockMouse.click(
				5,
				text()
					.split("\n")
					.findIndex(line => line.includes("Check this thread")),
			);
		await shows("Checking pane for");
		t.mockInput.pressEscape();
		await settle();
		assert.equal(interrupted, opened);
		assert.doesNotMatch(text(), /Could not open/);
	}
	assert.equal(opened, 2);
});
