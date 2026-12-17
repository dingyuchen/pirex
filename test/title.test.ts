import { Effect, fromSync, fromPromise } from "../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, onTestFinished, spyOn, test } from "bun:test";
import { createCliRenderer } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { registerAgent } from "../src/agents/registry.ts";
import { SessionBase } from "../src/agents/types.ts";
import { createChild } from "../src/children.ts";
import { Conversation } from "../src/conversation.ts";
import type { RunManifest } from "../src/domain.ts";
import { writeJsonAtomic } from "../src/fsutil.ts";
import { runPaths } from "../src/layout.ts";
import { interactiveParent, parentInstructions } from "../src/parent.ts";
import {
	childTerminalTitle,
	parentTerminalTitle,
	shortWorkspace,
	terminalTitle,
	terminalTitleSequence,
	withTerminalTitle,
	writeTerminalTitle,
} from "../src/title.ts";
import { ChatUI, chatTitle } from "../src/tui/index.tsx";
import { runWorker } from "../src/worker.ts";

const FAKE_ACP = path.join(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
let savedAgentsFile: string | undefined;

beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-title-"));
	savedAgentsFile = process.env["PIREX_AGENTS_FILE"];
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});

afterAll(() => {
	if (savedAgentsFile === undefined) delete process.env["PIREX_AGENTS_FILE"];
	else process.env["PIREX_AGENTS_FILE"] = savedAgentsFile;
	fs.rmSync(tmp, { recursive: true, force: true });
});

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "s-title";
	readonly model = undefined;
	readonly steering = "native" as const;
	send(_text: string): void {
		this.begin();
	}
	override interrupt(): Effect.Effect<void> {
		return Effect.void;
	}
	override close(): Effect.Effect<void> {
		return Effect.void;
	}
}

test("title helpers format parent and child titles and strip unsafe control characters", () => {
	const home = os.homedir();
	assert.equal(shortWorkspace(home), "~");
	assert.equal(shortWorkspace(path.join(home, "pirex")), "~/pirex");
	assert.equal(shortWorkspace("/tmp/demo"), "/tmp/demo");

	assert.equal(parentTerminalTitle(path.join(home, "pirex")), "pirex ~/pirex");
	assert.equal(parentTerminalTitle("/tmp/demo"), "pirex /tmp/demo");

	assert.equal(childTerminalTitle("c-1234567890", "Login tests"), "Login tests");
	assert.equal(childTerminalTitle("c-1234567890"), "pirex c-1234567890");
	assert.equal(childTerminalTitle("c-1234567890", ""), "pirex c-1234567890");

	assert.equal(terminalTitle(" Login\n\t tests "), "Login tests");
	assert.equal(terminalTitle("ok\x07\x1b]0;spoof\x9c"), "ok??]0;spoof?");
	assert.equal(terminalTitle("a".repeat(100)).length, 80);

	assert.equal(terminalTitleSequence("Login tests"), "\x1b]0;Login tests\x07");
	assert.equal(terminalTitleSequence(""), "\x1b]0;\x07");
});

test("writeTerminalTitle and withTerminalTitle respect isTTY, clear on throw, and swallow write errors", async () => {
	const written: string[] = [];
	writeTerminalTitle("ignored", { write: seq => void written.push(seq), isTTY: false });
	assert.equal(written.length, 0);

	const result = await Effect.runPromise(
		withTerminalTitle(
			"Login tests",
			() =>
				fromSync(() => {
					assert.deepEqual(written, ["\x1b]0;Login tests\x07"]);
					return 42;
				}),
			{ write: seq => void written.push(seq), isTTY: true },
		),
	);
	assert.equal(result, 42);
	assert.deepEqual(written, ["\x1b]0;Login tests\x07", "\x1b]0;\x07"]);

	const onError: string[] = [];
	await assert.rejects(
		() =>
			Effect.runPromise(
				withTerminalTitle(
					"Build check",
					() =>
						fromSync(() => {
							throw new Error("boom");
						}),
					{ write: seq => void onError.push(seq), isTTY: true },
				),
			),
		/boom/,
	);
	assert.deepEqual(onError, ["\x1b]0;Build check\x07", "\x1b]0;\x07"]);

	// Write errors never break the wrapped operation.
	const ok = await Effect.runPromise(
		withTerminalTitle("Broken tty", () => fromSync(() => "still ok"), {
			write: () => {
				throw new Error("EIO");
			},
			isTTY: true,
		}),
	);
	assert.equal(ok, "still ok");
});

test("ChatUI sets and clears the terminal title via OpenTUI renderer", async () => {
	// 1. Spy on headless test renderer: receives sanitized title on open and empty string on close.
	{
		const t = await createTestRenderer({ width: 80, height: 24 });
		onTestFinished(() => t.dispose());
		const titles: string[] = [];
		spyOn(t.renderer, "setTerminalTitle").mockImplementation(title => {
			titles.push(title);
		});
		const conversation = new Conversation(new FakeSession(), path.join(tmp, "t1.jsonl"));
		const ui = await Effect.runPromise(
			ChatUI.open(
				{
					title: "  Login\n tests  ",
					header: { left: chatTitle(conversation.session.agent, conversation.session.model, tmp) },
					conversation,
					cwd: tmp,
				},
				t.renderer,
			),
		);
		assert.deepEqual(titles, ["Login tests"]);
		ui.close();
		assert.deepEqual(titles, ["Login tests", ""]);
	}

	// 2. Real CliRenderer on a fake TTY emits OSC 0 on open and clears it on close.
	{
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		Object.assign(stdin, { isTTY: true, setRawMode: () => {} });
		Object.assign(stdout, { isTTY: true, columns: 80, rows: 24 });
		let out = "";
		stdout.on("data", chunk => {
			out += chunk.toString("utf8");
		});
		const renderer = await createCliRenderer({
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			exitOnCtrlC: false,
			useMouse: false,
		});
		const conversation = new Conversation(new FakeSession(), path.join(tmp, "t2.jsonl"));
		const ui = await Effect.runPromise(
			ChatUI.open(
				{
					title: "Login tests",
					header: { left: chatTitle(conversation.session.agent, conversation.session.model, tmp) },
					conversation,
					cwd: tmp,
				},
				renderer,
			),
		);
		for (const limit = Date.now() + 5000; !out.includes("\x1b]0;Login tests\x07") && Date.now() < limit;)
			await new Promise(resolve => setTimeout(resolve, 10));
		assert.ok(out.includes("\x1b]0;Login tests\x07"), `expected OSC 0 set in ${JSON.stringify(out)}`);
		out = "";
		ui.close();
		await renderer.closed;
		assert.ok(out.includes("\x1b]0;\x07"), `expected OSC 0 clear in ${JSON.stringify(out)}`);
	}
});

test("runWorker passes child terminal title to ChatUI for named and unnamed children", async () => {
	const runDir = path.join(tmp, "worker-run");
	const run: RunManifest = {
		runId: "r-title",
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: "coordinate",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: "session:title", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);

	const named = await Effect.runPromise(createChild(runDir, run, { name: "Login tests", task: "run login tests" }));
	const unnamed = await Effect.runPromise(createChild(runDir, run, { task: "unnamed work" }));

	const seenTitles: (string | undefined)[] = [];
	const realOpen = ChatUI.open.bind(ChatUI);
	const spy = spyOn(ChatUI, "open").mockImplementation((options, provided) =>
		Effect.gen(function* () {
			seenTitles.push(options.title);
			const testRenderer = yield* fromPromise(() => createTestRenderer({ width: 80, height: 24 }));
			const ui = yield* realOpen(options, provided ?? testRenderer.renderer);
			setTimeout(() => ui.close(), 30);
			return ui;
		}),
	);
	onTestFinished(() => spy.mockRestore());

	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: named.childId, interactive: true })), 0);
	assert.equal(await Effect.runPromise(runWorker({ runDir, childId: unnamed.childId, interactive: true })), 0);
	assert.deepEqual(seenTitles, ["Login tests", `pirex ${unnamed.childId}`]);
});

test("interactiveParent passes parent terminal title to ChatUI", async () => {
	const runDir = path.join(tmp, "parent-run");
	const run: RunManifest = {
		runId: "r-parent-title",
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: null,
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: "session:title", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);

	const seenTitles: (string | undefined)[] = [];
	const realOpen = ChatUI.open.bind(ChatUI);
	const spy = spyOn(ChatUI, "open").mockImplementation((options, provided) =>
		Effect.gen(function* () {
			seenTitles.push(options.title);
			const testRenderer = yield* fromPromise(() => createTestRenderer({ width: 80, height: 24 }));
			const ui = yield* realOpen(options, provided ?? testRenderer.renderer);
			setTimeout(() => ui.close(), 30);
			return ui;
		}),
	);
	onTestFinished(() => spy.mockRestore());

	assert.equal(await Effect.runPromise(interactiveParent(runDir)), 0);
	assert.match(parentInstructions(run, true), /tools.pirex.set_title/);
	assert.doesNotMatch(parentInstructions(run), /tools.pirex.set_title/);
	writeJsonAtomic(runPaths(runDir).title, "  Saved\n title\x07  ");
	assert.equal(await Effect.runPromise(interactiveParent(runDir)), 0);
	assert.deepEqual(seenTitles, [parentTerminalTitle(tmp), "Saved title?"]);
});
