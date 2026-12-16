// Focused ChatUI tests for `/diff` Hunk integration, Git fallback, review routing, queueing while busy,
// composer preservation, UI exit cleanup, and `/resume` isolation.
import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import type { Attachment } from "../../src/domain.ts";
import type { ThreadHistory } from "../../src/history.ts";
import type { DiffLauncher } from "../../src/hunk/launch.ts";
import { ChatUI, chatTitle } from "../../src/tui/index.tsx";

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: { text: string; attachments: readonly Attachment[] }[] = [];

	send(text: string, attachments: readonly Attachment[] = []): void {
		this.sent.push({ text, attachments });
		this.begin();
	}
	reply(text: string): void {
		this.message(text);
		this.finish("completed");
	}
	interrupt() {
		return Effect.sync(() => {
			this.finish("interrupted");
		});
	}
	close() {
		return Effect.void;
	}
}

let tmp = "";
const setups: TestRendererSetup[] = [];
const uis: ChatUI[] = [];

beforeAll(() => {
	process.env["PIREX_IMAGE_PROTOCOL"] = "blocks";
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-tui-diff-"));
});

afterEach(async () => {
	for (const ui of uis.splice(0)) ui.close();
	for (const setup of setups.splice(0)) await setup.dispose().catch(() => {});
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function openPane(
	dir: string,
	{
		diff,
		intercept,
		history,
	}: {
		diff?: DiffLauncher;
		intercept?: (text: string, attachments: readonly Attachment[]) => boolean | Effect.Effect<boolean, unknown>;
		history?: ThreadHistory;
	} = {},
) {
	const setup = await createTestRenderer({ width: 90, height: 32 });
	setups.push(setup);
	const session = new FakeSession();
	const transcript = path.join(dir, "transcript.jsonl");
	const conversation = new Conversation(session, transcript);
	const ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: { left: chatTitle(session.agent, session.model, dir) },
				conversation,
				cwd: dir,
				...(diff ? { diff } : {}),
				...(intercept ? { intercept } : {}),
				...(history ? { history } : {}),
			},
			setup.renderer,
		),
	);
	uis.push(ui);
	const frame = async (until: () => boolean, what: string): Promise<string> => {
		for (let i = 0; i < 60; i++) {
			await setup.renderOnce();
			const screen = setup.captureCharFrame();
			if (until()) return screen;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${setup.captureCharFrame()}`);
	};
	const type = async (text: string): Promise<void> => {
		await setup.mockInput.typeText(text);
		setup.mockInput.pressEnter();
	};
	return { setup, session, conversation, ui, frame, type, text: () => setup.captureCharFrame() };
}

function initRepo(dir: string): void {
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	};
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "T");
	git("config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(dir, "file.txt"), "base\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	fs.writeFileSync(path.join(dir, "file.txt"), "base\nunstaged-change\n");
}

test("/diff and /diff --staged launch Hunk when available, preserve /changes, and fall back to Git when unavailable", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "fallback-"));
	initRepo(dir);

	const launches: { staged: boolean; closed: number }[] = [];
	let available = true;
	const { frame, type, text } = await openPane(dir, {
		diff: ({ staged }) =>
			Effect.sync(() => {
				if (!available) return { ok: false as const, reason: "hunk not found" };
				const record = { staged, closed: 0 };
				launches.push(record);
				return {
					ok: true as const,
					close: () => {
						record.closed++;
					},
				};
			}),
	});

	await type("/diff");
	await frame(() => text().includes("opened Hunk (working tree diff)"), "Hunk opened for working tree");
	assert.equal(launches.length, 1);
	assert.equal(launches[0]!.staged, false);
	assert.ok(!text().includes("+unstaged-change"), "does not dump git diff when Hunk launches");

	await type("/diff --staged");
	await frame(() => text().includes("opened Hunk (staged diff)"), "Hunk opened for staged diff");
	assert.equal(launches.length, 2);
	assert.equal(launches[1]!.staged, true);

	// /changes always runs local git status.
	await type("/changes");
	await frame(() => text().includes("M file.txt"), "/changes git status output");

	// When Hunk becomes unavailable, /diff falls back to local Git diff.
	available = false;
	await type("/diff");
	await frame(
		() => text().includes("Hunk unavailable (hunk not found)") && text().includes("+unstaged-change"),
		"git fallback",
	);
});

test("Hunk reviews route through the normal user prompt path (including parent intercept) without disrupting the composer", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "idle-route-"));
	fs.writeFileSync(path.join(dir, "note.txt"), "hello\n");

	let triggerReview!: (prompt: string) => void;
	const intercepted: { text: string; attachments: readonly Attachment[] }[] = [];
	let firstPrompt = true;

	const { setup, session, ui, frame, type, text } = await openPane(dir, {
		diff: ({ onReview }) =>
			Effect.sync(() => {
				triggerReview = onReview;
				return { ok: true as const, close: () => {} };
			}),
		intercept: (prompt, attachments) => {
			if (!firstPrompt) return false;
			firstPrompt = false;
			intercepted.push({ text: prompt, attachments });
			session.send(prompt, attachments);
			return true;
		},
	});

	await type("/diff");
	await frame(() => text().includes("opened Hunk"), "Hunk launched");

	// Put a pending attachment in the tray and a half-typed draft in the composer.
	assert.equal(ui.attachFile("note.txt"), true);
	await setup.mockInput.typeText("half typed draft");
	await frame(() => text().includes("half typed draft") && ui.pending.length === 1, "composer draft and tray");

	// First review arrives while idle: goes through intercept with empty attachments, leaves draft & tray intact.
	triggerReview("Review prompt #1 for session s-1");
	await frame(() => intercepted.length === 1, "first review intercepted");
	assert.equal(intercepted[0]!.text, "Review prompt #1 for session s-1");
	assert.deepEqual(intercepted[0]!.attachments, []);
	assert.equal(ui.pending.length, 1, "pending attachments stay in the tray");
	assert.ok(text().includes("half typed draft"), "typed draft stays in the composer");

	// Complete first turn, then send a second review (goes directly to conversation.send as user).
	session.reply("Handled #1");
	await frame(() => text().includes("Handled #1"), "first turn done");

	triggerReview("Review prompt #2 for session s-2");
	await frame(() => session.sent.length === 2, "second review sent as user prompt");
	assert.equal(session.sent[1]!.text, "Review prompt #2 for session s-2");
	assert.deepEqual(session.sent[1]!.attachments, []);
	assert.equal(ui.pending.length, 1, "pending attachments still untouched");
	assert.ok(text().includes("half typed draft"), "composer draft still untouched");
});

test("Hunk reviews arriving while busy queue FIFO and deliver one per turn when idle without steering", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "busy-queue-"));
	let triggerReview!: (prompt: string) => void;

	const { session, frame, type, text } = await openPane(dir, {
		diff: ({ onReview }) =>
			Effect.sync(() => {
				triggerReview = onReview;
				return { ok: true as const, close: () => {} };
			}),
	});

	await type("/diff");
	await frame(() => text().includes("opened Hunk"), "Hunk launched");

	// Start a turn so the conversation is busy.
	await type("Initial work");
	await frame(() => session.sent.length === 1 && session.busy, "initial turn busy");

	// Submit two reviews while busy: neither should steer the active turn.
	triggerReview("Queued review A");
	triggerReview("Queued review B");
	await frame(() => text().includes("Hunk review queued"), "queued note shown");
	assert.equal(session.sent.length, 1, "must not steer active turn");

	// Finish initial turn -> only Queued review A is sent next.
	session.reply("Done initial");
	await frame(() => session.sent.length === 2, "first queued review delivered on idle");
	assert.equal(session.sent[1]!.text, "Queued review A");
	assert.equal(session.busy, true);

	// Finish review A -> Queued review B is delivered next.
	session.reply("Done A");
	await frame(() => session.sent.length === 3, "second queued review delivered on idle");
	assert.equal(session.sent[2]!.text, "Queued review B");
});

test("UI exit closes all active diff launches and drops queued reviews", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "exit-cleanup-"));
	let closedCount = 0;
	let triggerReview!: (prompt: string) => void;
	let signalAborted = false;

	const { session, ui, frame, type, text } = await openPane(dir, {
		diff: ({ signal, onReview }) =>
			Effect.sync(() => {
				triggerReview = onReview;
				signal.addEventListener("abort", () => {
					signalAborted = true;
				});
				return {
					ok: true as const,
					close: () => {
						closedCount++;
					},
				};
			}),
	});

	await type("/diff");
	await type("/diff --staged");
	await frame(() => text().includes("staged diff"), "both launches active");

	// Make busy and queue a review, then exit UI.
	await type("busy task");
	await frame(() => session.busy, "session busy");
	triggerReview("Should not be delivered after close");

	ui.close();
	assert.equal(signalAborted, true, "review abort signal fired on close");
	assert.equal(closedCount, 2, "every active diff launch closed on UI exit");

	// Late review callback after close does nothing.
	triggerReview("Late review after close");
	session.reply("done");
	await new Promise(resolve => setTimeout(resolve, 30));
	assert.equal(session.sent.length, 1, "no queued or late review delivered after close");
});

test("/resume cleans up originating diff launches and never routes reviews to the resumed thread", async () => {
	const dirA = fs.mkdtempSync(path.join(tmp, "resume-a-"));
	const dirB = fs.mkdtempSync(path.join(tmp, "resume-b-"));
	let closedA = 0;
	let triggerReviewA!: (prompt: string) => void;
	let committed = false;

	const now = new Date().toISOString();
	const threadB = {
		runId: "r-thread-b",
		runDir: dirB,
		title: "Other thread",
		agent: "fake",
		status: "done",
		createdAt: now,
		activeAt: now,
		current: false,
		locked: false,
	};

	const history: ThreadHistory = {
		threads: () => [threadB],
		open: () =>
			Effect.succeed({
				runDir: dirB,
				commit: () => {
					committed = true;
				},
				cancel: () => Effect.void,
			}),
	};

	const paneA = await openPane(dirA, {
		diff: ({ onReview }) =>
			Effect.sync(() => {
				triggerReviewA = onReview;
				return {
					ok: true as const,
					close: () => {
						closedA++;
					},
				};
			}),
		history,
	});

	await paneA.type("/diff");
	await paneA.frame(() => paneA.text().includes("opened Hunk"), "Hunk opened in thread A");

	// Start run() and trigger /resume to switch from thread A to thread B.
	const runningA = Effect.runPromise(paneA.ui.run());
	await paneA.type("/resume");
	await paneA.frame(() => paneA.text().includes("Other thread"), "resume picker shown");
	paneA.setup.mockInput.pressEnter();
	const next = await runningA;

	assert.equal(committed, true, "resume switch committed");
	assert.equal(next?.runDir, dirB);
	assert.equal(closedA, 1, "thread A's Hunk review inbox closed on /resume");

	// Open thread B as the replacement pane; a late callback from thread A must not reach thread B or thread A.
	const paneB = await openPane(dirB);
	triggerReviewA("Stale review from thread A");
	await new Promise(resolve => setTimeout(resolve, 30));
	assert.equal(paneA.session.sent.length, 0, "closed thread A ignores stale review");
	assert.equal(paneB.session.sent.length, 0, "resumed thread B never receives thread A's review");
});

test("review arriving while /resume is opening cancels the switch and stays in the originating conversation", async () => {
	const dirA = fs.mkdtempSync(path.join(tmp, "resume-race-a-"));
	const dirB = fs.mkdtempSync(path.join(tmp, "resume-race-b-"));
	let triggerReviewA!: (prompt: string) => void;
	let triggerErrorA!: (error: Error) => void;
	let resolveOpen!: () => void;
	let cancelled = false;
	let committed = false;

	const now = new Date().toISOString();
	const threadB = {
		runId: "r-thread-b",
		runDir: dirB,
		title: "Other thread",
		agent: "fake",
		status: "done",
		createdAt: now,
		activeAt: now,
		current: false,
		locked: false,
	};

	const history: ThreadHistory = {
		threads: () => [threadB],
		open: () =>
			Effect.gen(function* () {
				yield* Effect.callback<void>(resume => {
					resolveOpen = () => resume(Effect.void);
				});
				return {
					runDir: dirB,
					commit: () => {
						committed = true;
					},
					cancel: () =>
						Effect.sync(() => {
							cancelled = true;
						}),
				};
			}),
	};

	const paneA = await openPane(dirA, {
		diff: ({ onReview, onError }) =>
			Effect.sync(() => {
				triggerReviewA = onReview;
				triggerErrorA = onError;
				return { ok: true as const, close: () => {} };
			}),
		history,
	});

	await paneA.type("/diff");
	await paneA.frame(() => paneA.text().includes("opened Hunk"), "Hunk opened");

	// Error notifications render non-disruptively.
	triggerErrorA(new Error("invalid review file"));
	await paneA.frame(() => paneA.text().includes("Hunk review error: invalid review file"), "review error shown");

	await paneA.type("/resume");
	await paneA.frame(() => paneA.text().includes("Other thread"), "resume picker shown");
	paneA.setup.mockInput.pressEnter();
	await paneA.frame(() => paneA.text().includes("opening a saved thread"), "switch in flight");

	// Review arrives while thread B is opening -> queues, refuses the switch, cancels B, and delivers to A.
	triggerReviewA("Review arrived during switch");
	resolveOpen();

	await paneA.frame(
		() => cancelled && paneA.session.sent.length === 1,
		"switch cancelled and review delivered to originating thread",
	);
	assert.equal(committed, false, "thread B must not commit");
	assert.equal(paneA.session.sent[0]!.text, "Review arrived during switch");
});
