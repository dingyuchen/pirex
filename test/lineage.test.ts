import { RexError } from "../src/rex.ts";
import { Effect, fromPromise } from "../src/effect.ts";
// `/lineage` filetree picker, focus/reopen resolution, and explicit-exit descendant teardown.
// All Rex interactions are mocked via injectable dependencies; real Rex sessions are never touched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, test } from "bun:test";
import type { CapturedFrame } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase } from "../src/agents/types.ts";
import { createChild } from "../src/children.ts";
import { Conversation } from "../src/conversation.ts";
import { type Attachment, type ChildResult, Records, type RunManifest } from "../src/domain.ts";
import { requireRecord, writeJsonAtomic } from "../src/fsutil.ts";
import type { HistoryThread, OpenedThread, ThreadHistory } from "../src/history.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import {
	activateLineageNode,
	buildLineageNodes,
	isStopRequested,
	type LineageNode,
	type LineageRex,
	type LineageSource,
	OWNED_PANE_ENV,
	REX_SESSION_ENV,
	runLineage,
	stopDescendants,
} from "../src/lineage.ts";
import { acquireStoreLock, probeStoreLock, type StoreLock } from "../src/lock.ts";
import { PARENT } from "../src/messages.ts";
import { ChildSupervisor } from "../src/parent.ts";
import { ChatUI, chatTitle } from "../src/tui/index.tsx";
import { flattenLineage } from "../src/tui/lineage.tsx";
import { EXIT_SUPERSEDED, runWorker } from "../src/worker.ts";

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	send(text: string, _attachments: readonly Attachment[] = []): void {
		this.sent.push(text);
		this.begin();
	}
	end(): void {
		this.finish("completed");
	}
	ask(title: string): Effect.Effect<boolean> {
		return this.requestApproval({ title });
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-lineage-"));
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
const locks: StoreLock[] = [];

async function resetUi(): Promise<void> {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
}

afterEach(async () => {
	while (locks.length) locks.pop()?.release();
	await resetUi();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeRun(name: string, rexSessionId = "session:test-run"): { runDir: string; run: RunManifest } {
	const runDir = path.join(tmp, name);
	fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
	const run: RunManifest = {
		runId: name,
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: "Ship the lineage picker",
		agent: "codex:gpt-5.5",
		childAgent: "claude",
		access: "full",
		rex: { sessionId: rexSessionId, created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	return { runDir, run: requireRecord(Records.run, runPaths(runDir).manifest) };
}

function recordResult(runDir: string, childId: string, status: ChildResult["status"] = "done"): void {
	const result: ChildResult = {
		childId,
		agent: "claude",
		model: null,
		finishedAt: new Date().toISOString(),
		launch: 1,
		status,
		answer: `${status} answer`,
		reason: status === "done" ? null : "stopped",
		interrupted: false,
	};
	writeJsonAtomic(childPaths(runDir, childId).result, result);
}

type FakeRexState = {
	blocks: Map<string, { sessionId: string; state: "running" | "exited"; label?: string }>;
	focused: { sessionId: string; target: string }[];
	spawned: {
		sessionId: string;
		argv: readonly string[];
		label?: string;
		focus?: boolean;
		env?: Record<string, string>;
	}[];
	closed: { sessionId: string; blockId: string }[];
};

function makeFakeRex(
	initial: Record<string, { sessionId: string; state?: "running" | "exited"; label?: string }> = {},
) {
	const state: FakeRexState = {
		blocks: new Map(
			Object.entries(initial).map(([id, info]) => [
				id,
				{ sessionId: info.sessionId, state: info.state ?? "running", ...(info.label ? { label: info.label } : {}) },
			]),
		),
		focused: [],
		spawned: [],
		closed: [],
	};
	let spawnedSeq = 0;
	const deps: LineageRex = {
		listBlocks: sessionId =>
			Effect.sync(() =>
				[...state.blocks.entries()]
					.filter(([, info]) => info.sessionId === sessionId)
					.map(([block_id, info]) => ({ block_id, ...(info.label ? { label: info.label } : {}) })),
			),
		blockProcess: (sessionId, blockId) =>
			Effect.sync(() => {
				const info = state.blocks.get(blockId);
				if (!info || info.sessionId !== sessionId) return { state: "gone" };
				if (info.state === "exited") return { state: "exited", exitCode: 0, detail: {} };
				return { state: "running", detail: {} };
			}),
		resolveSession: target =>
			Effect.suspend(() => {
				const info = state.blocks.get(target);
				return info ? Effect.succeed(info.sessionId) : Effect.fail(new RexError(`block not found: ${target}`));
			}),
		focus: (sessionId, target) =>
			Effect.sync(() => {
				state.focused.push({ sessionId, target });
				return "";
			}),
		runInSession: (sessionId, argv, options) =>
			Effect.sync(() => {
				const blockId = `block:reopened-${++spawnedSeq}`;
				state.blocks.set(blockId, {
					sessionId,
					state: "running",
					...(options?.label ? { label: options.label } : {}),
				});
				state.spawned.push({
					sessionId,
					argv,
					...(options?.label ? { label: options.label } : {}),
					...(options?.focus !== undefined ? { focus: options.focus } : {}),
					...(options?.env ? { env: { ...options.env } } : {}),
				});
				return { windowId: `window:reopened-${spawnedSeq}`, blockId };
			}),
		closeBlock: (sessionId, blockId) =>
			Effect.sync(() => {
				const info = state.blocks.get(blockId);
				if (!info || info.sessionId !== sessionId) return false;
				state.blocks.delete(blockId);
				state.closed.push({ sessionId, blockId });
				return true;
			}),
	};
	return { state, deps };
}

async function openUi({ lineage, history }: { lineage?: LineageSource; history?: ThreadHistory } = {}) {
	setup = await createTestRenderer({ width: 110, height: 32 });
	const dir = fs.mkdtempSync(path.join(tmp, "ui-"));
	const session = new FakeSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"), { jitterMs: 0 });
	ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: { left: chatTitle(session.agent, session.model, dir) },
				conversation,
				cwd: dir,
				...(lineage ? { lineage } : {}),
				...(history ? { history } : {}),
			},
			setup.renderer,
		),
	);
	const t = setup;
	const text = () => t.captureCharFrame();
	const frame = async (until: (f: CapturedFrame) => boolean, what: string): Promise<void> => {
		for (let i = 0; i < 60; i++) {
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

// ── Tree flattening ───────────────────────────────────────────────────────────────────────────────────────────────

test("flattenLineage renders filetree prefixes and collapses/expands subtrees", () => {
	const nodes: LineageNode[] = [
		{
			address: PARENT,
			parentId: null,
			label: PARENT,
			title: "Root task",
			agent: "codex",
			status: "idle",
			createdAt: "2026-12-13T00:00:00.000Z",
			current: true,
			pane: "current",
		},
		{
			address: "c-1111111111",
			parentId: PARENT,
			label: "c-1111111111",
			title: "First child",
			agent: "claude",
			status: "working",
			createdAt: "2026-12-13T00:01:00.000Z",
			current: false,
			pane: "open",
		},
		{
			address: "c-2222222222",
			parentId: PARENT,
			label: "c-2222222222",
			title: "Second child",
			agent: "codex",
			status: "done",
			createdAt: "2026-12-13T00:02:00.000Z",
			current: false,
			pane: "closed",
		},
	];

	const expanded = flattenLineage(nodes, new Set());
	assert.deepEqual(
		expanded.map(r => `${r.prefix}${r.node.label}`),
		["▾ parent", "├─ c-1111111111", "└─ c-2222222222"],
	);

	const collapsed = flattenLineage(nodes, new Set([PARENT]));
	assert.deepEqual(
		collapsed.map(r => `${r.prefix}${r.node.label}`),
		["▸ parent"],
	);

	const solo = flattenLineage([nodes[0]!], new Set());
	assert.deepEqual(
		solo.map(r => `${r.prefix}${r.node.label}`),
		["• parent"],
	);
});

// ── Focus vs reopen, no duplicates, no stale shells ───────────────────────────────────────────────────────────────

test("lineage focuses live Rex panes, reopens closed instances via attach, ignores stale shells, and prevents duplicates", async () => {
	const { runDir, run } = makeRun("focus-reopen", "session:run-1");
	const openChild = await Effect.runPromise(createChild(runDir, run, { task: "live child task" }));
	const staleShellChild = await Effect.runPromise(
		createChild(runDir, run, {
			name: "Login tests",
			task: "finished child whose pane became a shell",
		}),
	);
	const headlessChild = await Effect.runPromise(createChild(runDir, run, { task: "running without a Rex pane" }));
	const bootingChild = await Effect.runPromise(createChild(runDir, run, { task: "booting worker launch" }));

	// 1. openChild: live worker holding lock with verified Rex block.
	locks.push(
		acquireStoreLock(childPaths(runDir, openChild.childId).lock, {
			role: "worker",
			info: {
				runId: run.runId,
				childId: openChild.childId,
				launch: 1,
				interactive: true,
				blockId: "block:open-child",
				rexSessionId: "session:run-1",
				ownedPane: true,
			},
		}),
	);

	// 2. staleShellChild: finished + worker exited into a shell (launch-1.exit.json exists; block still running as shell!).
	recordResult(runDir, staleShellChild.childId, "done");
	const stalePaths = childPaths(runDir, staleShellChild.childId);
	staleShellChild.launches.push({
		n: 1,
		at: new Date().toISOString(),
		sessionId: "session:run-1",
		label: `pirex ${staleShellChild.childId}`,
		placement: "placed",
		blockId: "block:stale-shell",
	});
	writeJsonAtomic(stalePaths.manifest, staleShellChild);
	writeJsonAtomic(stalePaths.launchExit(1), { code: 0, at: new Date().toISOString(), pid: 99999 });

	// 3. headlessChild: live worker holding lock WITHOUT a Rex block (non-interactive or outside Rex).
	locks.push(
		acquireStoreLock(childPaths(runDir, headlessChild.childId).lock, {
			role: "worker",
			info: { runId: run.runId, childId: headlessChild.childId, launch: 1, interactive: false },
		}),
	);

	// 4. bootingChild: supervisor placed block:booting, worker hasn't acquired lock yet, no launch-1.exit.json.
	bootingChild.launches.push({
		n: 1,
		at: new Date().toISOString(),
		sessionId: "session:run-1",
		label: `pirex ${bootingChild.childId}`,
		placement: "placed",
		blockId: "block:booting",
	});
	writeJsonAtomic(childPaths(runDir, bootingChild.childId).manifest, bootingChild);

	const { state, deps } = makeFakeRex({
		"block:open-child": { sessionId: "session:run-1", state: "running" },
		"block:stale-shell": { sessionId: "session:run-1", state: "running" },
		"block:booting": { sessionId: "session:run-1", state: "running" },
	});

	const source = runLineage(runDir, PARENT, deps);
	const nodes = await Effect.runPromise(source.refresh());
	const byAddr = new Map(nodes.map(n => [n.address, n]));

	assert.equal(byAddr.get(PARENT)?.pane, "current");
	assert.equal(byAddr.get(openChild.childId)?.pane, "open");
	assert.equal(byAddr.get(staleShellChild.childId)?.pane, "closed", "stale shell must not look open");
	assert.equal(byAddr.get(headlessChild.childId)?.pane, "running");
	assert.equal(byAddr.get(bootingChild.childId)?.pane, "open", "booting launch is focusable, not reopened");

	// Selecting current instance is a no-op.
	assert.deepEqual(await Effect.runPromise(source.activate(byAddr.get(PARENT)!)), { action: "current" });

	// Selecting open child focuses its exact Rex block without spawning anything.
	const focused = await Effect.runPromise(source.activate(byAddr.get(openChild.childId)!));
	assert.deepEqual(focused, {
		action: "focused",
		address: openChild.childId,
		blockId: "block:open-child",
		sessionId: "session:run-1",
	});
	assert.deepEqual(state.focused, [{ sessionId: "session:run-1", target: "block:open-child" }]);
	assert.equal(state.spawned.length, 0);

	// Selecting booting child focuses its placed launch block instead of duplicating it.
	const focusedBooting = await Effect.runPromise(source.activate(byAddr.get(bootingChild.childId)!));
	assert.deepEqual(focusedBooting, {
		action: "focused",
		address: bootingChild.childId,
		blockId: "block:booting",
		sessionId: "session:run-1",
	});
	assert.equal(state.spawned.length, 0);

	// Selecting stale-shell child MUST NOT focus block:stale-shell; it must reopen via `pirex attach`.
	const reopened = await Effect.runPromise(source.activate(byAddr.get(staleShellChild.childId)!));
	assert.equal(reopened.action, "reopened");
	assert.equal(state.spawned.length, 1);
	assert.equal(state.spawned[0]?.sessionId, "session:run-1");
	assert.equal(state.spawned[0]?.label, `Login tests ${staleShellChild.childId}`);
	assert.equal(state.spawned[0]?.focus, true);
	assert.equal(state.spawned[0]?.env?.[OWNED_PANE_ENV], "1");
	assert.equal(state.spawned[0]?.env?.[REX_SESSION_ENV], "session:run-1");
	assert.deepEqual(state.spawned[0]?.argv.slice(-4), ["attach", runDir, "--child", staleShellChild.childId]);
	assert.ok(!state.focused.some(f => f.target === "block:stale-shell"), "never focuses stale shell");

	// Selecting headless child (lock held without a Rex pane) refuses cleanly without spawning a duplicate.
	const unavailable = await Effect.runPromise(source.activate(byAddr.get(headlessChild.childId)!));
	assert.equal(unavailable.action, "unavailable");
	assert.equal(state.spawned.length, 1, "no duplicate spawned");
});

test("from a child pane, /lineage can focus a live parent in another Rex session or reopen a closed parent", async () => {
	const { runDir, run } = makeRun("child-to-parent", "session:children");
	const child = await Effect.runPromise(createChild(runDir, run, { task: "child work" }));

	// Parent lives in another Rex session (e.g. --rex-session pointed children elsewhere).
	const parentLock = acquireStoreLock(runPaths(runDir).lock, {
		role: "parent",
		info: { runId: run.runId, interactive: true, blockId: "block:parent-other" },
	});
	locks.push(parentLock);

	const { state, deps } = makeFakeRex({
		"block:parent-other": { sessionId: "session:parent-origin", state: "running" },
	});

	const source = runLineage(runDir, child.childId, deps);
	const nodes = await Effect.runPromise(source.refresh());
	const parent = nodes.find(n => n.address === PARENT)!;
	const self = nodes.find(n => n.address === child.childId)!;
	assert.equal(self.current, true);
	assert.equal(self.pane, "current");
	assert.equal(parent.pane, "open");
	assert.equal(parent.rexSessionId, "session:parent-origin");

	const focused = await Effect.runPromise(source.activate(parent));
	assert.deepEqual(focused, {
		action: "focused",
		address: PARENT,
		blockId: "block:parent-other",
		sessionId: "session:parent-origin",
	});
	assert.deepEqual(state.focused, [{ sessionId: "session:parent-origin", target: "block:parent-other" }]);

	// Now release parent lock: activating parent reopens it via `pirex attach <runDir>`.
	parentLock.release();
	const reopened = await Effect.runPromise(activateLineageNode(runDir, child.childId, parent, deps));
	assert.equal(reopened.action, "reopened");
	assert.equal(state.spawned.length, 1);
	assert.deepEqual(state.spawned[0]?.argv.slice(-2), ["attach", runDir]);
	assert.equal(
		state.spawned[0]?.env?.[OWNED_PANE_ENV],
		undefined,
		"reopened parent is not marked as owned worker pane",
	);
});

// ── TUI /lineage picker & exitReason ──────────────────────────────────────────────────────────────────────────────

test("/lineage opens filetree with current instance selected (in both parent and child), navigates, folds, focuses and reopens", async () => {
	const nodes: LineageNode[] = [
		{
			address: PARENT,
			parentId: null,
			label: PARENT,
			title: "Coordinate work",
			agent: "codex:gpt-5.5",
			status: "working",
			createdAt: "2026-12-13T00:00:00.000Z",
			current: false,
			pane: "open",
			blockId: "block:p",
			rexSessionId: "session:s",
		},
		{
			address: "c-aaaaaaaaaa",
			parentId: PARENT,
			label: "c-aaaaaaaaaa",
			title: "Current child task",
			agent: "claude",
			status: "working",
			createdAt: "2026-12-13T00:01:00.000Z",
			current: true,
			pane: "current",
		},
		{
			address: "c-bbbbbbbbbb",
			parentId: PARENT,
			label: "c-bbbbbbbbbb",
			title: "Previously closed child",
			agent: "agy",
			status: "done",
			createdAt: "2026-12-13T00:02:00.000Z",
			current: false,
			pane: "closed",
		},
	];
	const activated: string[] = [];
	const lineage: LineageSource = {
		runId: "r-test-1",
		current: "c-aaaaaaaaaa",
		snapshot: () => nodes,
		refresh: () => Effect.sync(() => nodes),
		activate: node =>
			Effect.sync(() => {
				activated.push(node.address);
				if (node.pane === "open") {
					return { action: "focused", address: node.address, blockId: node.blockId!, sessionId: node.rexSessionId! };
				}
				return { action: "reopened", address: node.address, blockId: "block:new", sessionId: "session:s" };
			}),
	};

	const { t, session, type, shows, text, frame } = await openUi({ lineage });
	// Works even while conversation is busy!
	await type("keep working");
	assert.equal(session.busy, true);

	await type("/lineage extra");
	await shows("usage: /lineage");

	await type("/lineage");
	await shows("Lineage");
	assert.match(text(), /› ├─ c-aaaaaaaaaa.*this pane/, "starts with the current child instance selected");
	assert.match(text(), /▾ parent.*open/);
	assert.match(text(), /└─ c-bbbbbbbbbb.*closed/);

	// Pressing Enter on current instance closes cleanly without calling activate.
	t.mockInput.pressEnter();
	await frame(() => !text().includes("run r-test-1"), "closed on current");
	assert.deepEqual(activated, []);

	// Reopen, move down to closed child, press Enter -> reopens.
	await type("/lineage");
	await shows("› ├─ c-aaaaaaaaaa");
	t.mockInput.pressArrow("down");
	await shows("› └─ c-bbbbbbbbbb");
	t.mockInput.pressEnter();
	await shows("reopened c-bbbbbbbbbb in a new Rex pane");
	assert.deepEqual(activated, ["c-bbbbbbbbbb"]);

	// Reopen, left arrow from child jumps to parent, left arrow folds parent, right arrow unfolds, Enter focuses parent.
	await type("/lineage");
	await shows("› ├─ c-aaaaaaaaaa");
	t.mockInput.pressArrow("left");
	await shows("› ▾ parent");
	t.mockInput.pressArrow("left");
	await shows("› ▸ parent");
	assert.doesNotMatch(text(), /└─ c-bbbbbbbbbb/, "children hidden while folded");
	t.mockInput.pressArrow("right");
	await shows("› ▾ parent");
	t.mockInput.pressEnter();
	await shows("focused parent");
	assert.deepEqual(activated, ["c-bbbbbbbbbb", PARENT]);

	// Approval arriving while /lineage is open closes the picker so y/n answers it.
	await type("/lineage");
	await shows("run r-test-1");
	const decision = Effect.runPromise(session.ask("run tests"));
	await shows("approve? y / n");
	await frame(() => !text().includes("run r-test-1"), "picker closed on approval");
	await type("y");
	assert.equal(await decision, true);
});

test("/lineage stops checking and opening panes when it closes", async () => {
	const node = (address: string, pane: LineageNode["pane"]): LineageNode => ({
		address,
		parentId: address === PARENT ? null : PARENT,
		label: address,
		title: "",
		agent: "claude",
		status: "done",
		createdAt: "2026-12-13T00:00:00.000Z",
		current: address === PARENT,
		pane,
	});
	const nodes = [node(PARENT, "current"), node("c-aaaaaaaaaa", "closed")];
	let checks = 0;
	let stopped = 0;
	const opened: string[] = [];
	let place = Promise.withResolvers<void>();
	let refresh: Effect.Effect<readonly LineageNode[]> = Effect.never;
	let result: "reopened" | "unavailable" = "reopened";
	const { t, type, shows, frame, text } = await openUi({
		lineage: {
			runId: "r-test-2",
			current: PARENT,
			snapshot: () => nodes,
			refresh: () =>
				Effect.suspend(() => {
					checks++;
					return refresh.pipe(Effect.onInterrupt(() => Effect.sync(() => void stopped++)));
				}),
			activate: ({ address }) =>
				fromPromise(() => place.promise).pipe(
					Effect.map(() => {
						opened.push(address);
						return result === "reopened"
							? { action: "reopened", address, sessionId: "session:s" }
							: { action: "unavailable", reason: "held elsewhere" };
					}),
				),
		},
	});
	const choose = async () => {
		await type("/lineage");
		await shows("› ▾ parent");
		t.mockInput.pressArrow("down");
		await shows("› └─ c-aaaaaaaaaa");
		t.mockInput.pressEnter();
		await shows("Reopening c-aaaaaaaaaa");
	};

	// Esc while the pane is being opened.
	await choose();
	assert.deepEqual([checks, stopped], [1, 1], "choosing a row replaces the refresh");
	t.mockInput.pressEscape();
	await frame(() => !text().includes("run r-test-2"), "picker closed");
	place.resolve();
	await Bun.sleep(5);
	assert.deepEqual(opened, []);

	// A row that cannot be opened leaves the list up, with its panes checked after all.
	result = "unavailable";
	place = Promise.withResolvers();
	await choose();
	refresh = Effect.succeed([nodes[0]!, node("c-aaaaaaaaaa", "running")]);
	place.resolve();
	await shows("held elsewhere");
	await shows(/c-aaaaaaaaaa.*no pane/);
	t.mockInput.pressEscape();
	await frame(() => !text().includes("run r-test-2"), "picker closed again");

	// Esc, then the pane itself going away, while the list is refreshed.
	refresh = Effect.never;
	stopped = 0;
	await type("/lineage");
	await shows("run r-test-2");
	t.mockInput.pressEscape();
	await frame(() => stopped === 1, "refresh stopped by Esc");
	await type("/lineage");
	await shows("run r-test-2");
	t.renderer.destroy();
	await t.renderer.closed;
	assert.equal(stopped, 2, "refresh stopped with the renderer");
});

test("ChatUI.exitReason distinguishes explicit /exit, /resume switch, and external close", async () => {
	// 1. Explicit /exit
	{
		const { ui: pane, type } = await openUi();
		const running = Effect.runPromise(pane.run());
		await type("/exit");
		assert.equal(await running, undefined);
		assert.equal(pane.exitReason, "exit");
	}
	await resetUi();

	// 2. External close (e.g. SIGTERM / terminal gone)
	{
		const { ui: pane } = await openUi();
		const running = Effect.runPromise(pane.run());
		pane.close();
		assert.equal(await running, undefined);
		assert.equal(pane.exitReason, "closed");
	}
	await resetUi();

	// 3. Thread switch via /resume
	{
		const target: HistoryThread = {
			runId: "r-other",
			runDir: path.join(tmp, "r-other"),
			title: "Other thread",
			agent: "codex",
			status: "done",
			createdAt: "2026-12-01T00:00:00.000Z",
			activeAt: new Date().toISOString(),
			current: false,
			locked: false,
		};
		const opened: OpenedThread = { runDir: target.runDir, commit: () => {}, cancel: () => Effect.sync(() => {}) };
		const history: ThreadHistory = { threads: () => [target], open: () => Effect.sync(() => opened) };
		const { t, ui: pane, type, shows } = await openUi({ history });
		const running = Effect.runPromise(pane.run());
		await type("/resume");
		await shows("› Other thread");
		t.mockInput.pressEnter();
		assert.equal((await running)?.runDir, target.runDir);
		assert.equal(pane.exitReason, "switch");
	}
});

// ── Explicit-exit descendant teardown & supervisor races ──────────────────────────────────────────────────────────

test("stopDescendants stops active and idle children, closes owned worker panes, preserves leftover shells, manual attaches, siblings and ancestors", async () => {
	const { runDir, run } = makeRun("teardown-run", "session:teardown");
	const activeChild = await Effect.runPromise(createChild(runDir, run, { task: "still working" }));
	const idleChild = await Effect.runPromise(createChild(runDir, run, { task: "done but idle at prompt" }));
	recordResult(runDir, idleChild.childId, "done");
	const manualAttachChild = await Effect.runPromise(
		createChild(runDir, run, { task: "manually attached in user shell" }),
	);
	recordResult(runDir, manualAttachChild.childId, "done");
	const exitedShellChild = await Effect.runPromise(createChild(runDir, run, { task: "already exited into shell" }));
	recordResult(runDir, exitedShellChild.childId, "done");
	const unstartedChild = await Effect.runPromise(createChild(runDir, run, { task: "booting launch not yet locked" }));

	// Active child: holding worker lock, ownedPane: true, no result yet.
	const activeLock = acquireStoreLock(childPaths(runDir, activeChild.childId).lock, {
		role: "worker",
		info: {
			runId: run.runId,
			childId: activeChild.childId,
			launch: 1,
			interactive: true,
			blockId: "block:active",
			rexSessionId: "session:teardown",
			ownedPane: true,
		},
	});
	locks.push(activeLock);

	// Idle child: already has result.json ("done"), still holding worker lock, ownedPane: true.
	const idleLock = acquireStoreLock(childPaths(runDir, idleChild.childId).lock, {
		role: "worker",
		info: {
			runId: run.runId,
			childId: idleChild.childId,
			launch: 1,
			interactive: true,
			blockId: "block:idle",
			rexSessionId: "session:teardown",
			ownedPane: true,
		},
	});
	locks.push(idleLock);

	// Manually attached child in a user's own shell: holding worker lock, ownedPane: false!
	const manualLock = acquireStoreLock(childPaths(runDir, manualAttachChild.childId).lock, {
		role: "worker",
		info: {
			runId: run.runId,
			childId: manualAttachChild.childId,
			launch: 0,
			interactive: true,
			blockId: "block:user-shell-attach",
			rexSessionId: "session:teardown",
			ownedPane: false,
		},
	});
	locks.push(manualLock);

	// Already-exited child whose pane became a shell: lock FREE, result.json exists, launch-1.exit.json exists.
	exitedShellChild.launches.push({
		n: 1,
		at: new Date().toISOString(),
		sessionId: "session:teardown",
		label: `pirex ${exitedShellChild.childId}`,
		placement: "placed",
		blockId: "block:leftover-shell",
	});
	writeJsonAtomic(childPaths(runDir, exitedShellChild.childId).manifest, exitedShellChild);
	writeJsonAtomic(childPaths(runDir, exitedShellChild.childId).launchExit(1), {
		code: 0,
		at: new Date().toISOString(),
		pid: 55555,
	});

	// Booting child: launch 1 placed in Rex, lock FREE, no exit record yet.
	unstartedChild.launches.push({
		n: 1,
		at: new Date().toISOString(),
		sessionId: "session:teardown",
		label: `pirex ${unstartedChild.childId}`,
		placement: "placed",
		blockId: "block:booting-worker",
	});
	writeJsonAtomic(childPaths(runDir, unstartedChild.childId).manifest, unstartedChild);

	const { state, deps } = makeFakeRex({
		"block:parent": { sessionId: "session:teardown" },
		"block:active": { sessionId: "session:teardown" },
		"block:idle": { sessionId: "session:teardown" },
		"block:user-shell-attach": { sessionId: "session:teardown" },
		"block:leftover-shell": { sessionId: "session:teardown" },
		"block:booting-worker": { sessionId: "session:teardown" },
		"block:unrelated-shell": { sessionId: "session:teardown" },
	});

	// Exiting a child preserves siblings and the parent!
	const childExit = await Effect.runPromise(
		stopDescendants(runDir, {
			parentId: activeChild.childId,
			selfBlockId: "block:active",
			rex: deps,
		}),
	);
	assert.deepEqual(childExit, { stopped: [], closedPanes: [] });
	assert.equal(state.closed.length, 0);

	// Simulate workers reacting to stop.json and releasing their locks cleanly.
	const watcher = setInterval(() => {
		if (isStopRequested(childPaths(runDir, activeChild.childId).stop, Date.now() - 5000)) activeLock.release();
		if (isStopRequested(childPaths(runDir, idleChild.childId).stop, Date.now() - 5000)) idleLock.release();
		if (isStopRequested(childPaths(runDir, manualAttachChild.childId).stop, Date.now() - 5000)) manualLock.release();
	}, 15);

	let result;
	try {
		result = await Effect.runPromise(
			stopDescendants(runDir, {
				parentId: PARENT,
				selfBlockId: "block:parent",
				graceMs: 1000,
				killMs: 200,
				pollMs: 15,
				rex: deps,
			}),
		);
	} finally {
		clearInterval(watcher);
	}

	// Active, idle, manual-attach, and booting children were all stopped; already-exited shell child was untouched.
	assert.deepEqual(
		[...result.stopped].sort(),
		[activeChild.childId, idleChild.childId, manualAttachChild.childId, unstartedChild.childId].sort(),
	);

	// Only Pirex-owned worker panes closed; parent, leftover shell, manual-attach user shell, and unrelated shell preserved!
	assert.deepEqual([...result.closedPanes].sort(), ["block:active", "block:booting-worker", "block:idle"].sort());
	assert.ok(state.blocks.has("block:parent"), "parent block preserved");
	assert.ok(state.blocks.has("block:user-shell-attach"), "user shell where pirex attach ran manually is preserved");
	assert.ok(state.blocks.has("block:leftover-shell"), "shell left from an earlier exited worker is preserved");
	assert.ok(state.blocks.has("block:unrelated-shell"), "unrelated shell is preserved");

	// Active and booting children recorded cancelled; idle child kept its done result; stop.json files cleaned up!
	assert.equal(requireRecord(Records.childResult, childPaths(runDir, activeChild.childId).result).status, "cancelled");
	assert.equal(
		requireRecord(Records.childResult, childPaths(runDir, unstartedChild.childId).result).status,
		"cancelled",
	);
	assert.equal(requireRecord(Records.childResult, childPaths(runDir, idleChild.childId).result).status, "done");
	assert.equal(fs.existsSync(childPaths(runDir, activeChild.childId).stop), false, "stop.json cleaned up");
	assert.equal(fs.existsSync(childPaths(runDir, unstartedChild.childId).stop), false, "stop.json cleaned up");

	// Booting launch was fenced: a late worker started with `--launch 1` exits EXIT_SUPERSEDED (5) even though result.json exists!
	const lateWorkerExit = await Effect.runPromise(
		runWorker({
			runDir,
			childId: unstartedChild.childId,
			launch: 1,
			interactive: true,
		}),
	);
	assert.equal(lateWorkerExit, EXIT_SUPERSEDED);
});

test("stopDescendants escalates to SIGTERM and SIGKILL when a worker does not release its lock", async () => {
	const { runDir, run } = makeRun("stuck-worker", "session:stuck");
	const stuck = await Effect.runPromise(createChild(runDir, run, { task: "hung worker" }));
	const stuckLock = acquireStoreLock(childPaths(runDir, stuck.childId).lock, {
		role: "worker",
		info: {
			runId: run.runId,
			childId: stuck.childId,
			launch: 1,
			interactive: true,
			blockId: "block:stuck",
			rexSessionId: "session:stuck",
			ownedPane: true,
		},
	});
	locks.push(stuckLock);

	const signals: { pid: number; signal: NodeJS.Signals }[] = [];
	const { deps } = makeFakeRex({ "block:stuck": { sessionId: "session:stuck" } });

	const res = await Effect.runPromise(
		stopDescendants(runDir, {
			parentId: PARENT,
			graceMs: 40,
			killMs: 40,
			pollMs: 10,
			rex: deps,
			signalPid: (pid, signal) => {
				signals.push({ pid, signal });
				if (signal === "SIGKILL") stuckLock.release();
			},
		}),
	);

	assert.deepEqual(
		signals.map(s => s.signal),
		["SIGTERM", "SIGKILL"],
	);
	assert.equal(probeStoreLock(childPaths(runDir, stuck.childId).lock).held, false);
	assert.deepEqual(res.closedPanes, ["block:stuck"]);
	assert.equal(requireRecord(Records.childResult, childPaths(runDir, stuck.childId).result).status, "cancelled");
});

test("ChildSupervisor.stop() + drain() settles promptly without relaunching during teardown", async () => {
	const { runDir, run } = makeRun("supervisor-drain", "session:drain");
	const child = await Effect.runPromise(createChild(runDir, run, { task: "supervised task" }));
	const childLock = acquireStoreLock(childPaths(runDir, child.childId).lock, {
		role: "worker",
		info: { runId: run.runId, childId: child.childId, launch: 1, interactive: true },
	});
	locks.push(childLock);

	const conversation = { deliver: () => Effect.sync(() => {}) } as unknown as Conversation;
	const supervisor = new ChildSupervisor(runDir, run, conversation, () => {}, { pollMs: 5000 });
	supervisor.start();
	await new Promise(resolve => setTimeout(resolve, 25));

	const started = Date.now();
	supervisor.stop();
	await Effect.runPromise(supervisor.drain());
	const elapsed = Date.now() - started;

	assert.ok(elapsed < 1000, `drain waited ${elapsed}ms instead of waking immediately on abort`);
	assert.equal(buildLineageNodes(runDir, PARENT).length, 2);
});

test("nested lineage folds a branch and explicit exit stops only that subtree", async () => {
	const { runDir, run } = makeRun("nested");
	const owner = await Effect.runPromise(createChild(runDir, run, { task: "owner" }));
	const sibling = await Effect.runPromise(createChild(runDir, run, { task: "sibling" }));
	const middle = await Effect.runPromise(createChild(runDir, run, { task: "middle", parentId: owner.childId }));
	const leaf = await Effect.runPromise(createChild(runDir, run, { task: "leaf", parentId: middle.childId }));
	const nodes = buildLineageNodes(runDir, leaf.childId);
	const rows = flattenLineage(nodes, new Set());
	assert.deepEqual(
		rows.filter(row => row.node.address !== sibling.childId).map(row => [row.node.address, row.depth]),
		[
			[PARENT, 0],
			[owner.childId, 1],
			[middle.childId, 2],
			[leaf.childId, 3],
		],
	);
	assert.equal(rows.find(r => r.node.current)?.node.address, leaf.childId);
	assert.deepEqual(
		flattenLineage(nodes, new Set([middle.childId])).map(r => r.node.address),
		rows.map(r => r.node.address).filter(id => id !== leaf.childId),
	);
	const sessionId = run.rex.sessionId;
	const { deps } = makeFakeRex({ "block:leaf": { sessionId } });
	leaf.launches.push({
		n: 1,
		at: new Date().toISOString(),
		sessionId,
		label: "leaf",
		placement: "placed",
		blockId: "block:leaf",
	});
	writeJsonAtomic(childPaths(runDir, leaf.childId).manifest, leaf);
	const branch = await Effect.runPromise(stopDescendants(runDir, { parentId: owner.childId, rex: deps }));
	assert.deepEqual(branch, { stopped: [middle.childId, leaf.childId], closedPanes: ["block:leaf"] });
	for (const child of [owner, sibling]) assert.ok(!fs.existsSync(childPaths(runDir, child.childId).cancel));
	const other = await Effect.runPromise(createChild(runDir, run, { task: "other", parentId: sibling.childId }));
	const all = await Effect.runPromise(stopDescendants(runDir, { parentId: PARENT, rex: deps }));
	assert.deepEqual(all.stopped.sort(), [owner.childId, sibling.childId, other.childId].sort());
});
