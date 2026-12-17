// Unit and headless OpenTUI tests for the composer's `@` mention picker (project files and delegate models).
import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, spyOn, test } from "bun:test";
import { createMockKeys, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase, type ModelChoice } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import type { Attachment } from "../../src/domain.ts";
import type { ModelSource } from "../../src/models.ts";
import { complete, helpLines } from "../../src/tui/commands.tsx";
import { ProjectFileIndex } from "../../src/tui/file-index.ts";
import { ChatUI, chatTitle } from "../../src/tui/index.tsx";
import {
	clearProjectFileCache,
	findMention,
	formatFileMention,
	listProjectFiles,
	MentionModelCache,
	suggestMentions,
	type DelegateMention,
} from "../../src/tui/mentions.ts";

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
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

let tmp = "";
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;

beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-mentions-"));
});

afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
	clearProjectFileCache();
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function composerRows(screen: string): string[] {
	const lines = screen.split("\n");
	const bottom = lines.findLastIndex(line => line.startsWith("╰") && line.endsWith("╯"));
	if (bottom < 0) return [];
	const top = lines.slice(0, bottom).findLastIndex(line => line.startsWith("╭") && line.endsWith("╮"));
	if (top < 0) return [];
	return lines.slice(top + 1, bottom).map(line => line.slice(2, -2).trimEnd());
}

async function openChat(dir: string, options: { models?: ModelSource; width?: number; height?: number } = {}) {
	setup = await createTestRenderer({
		width: options.width ?? 100,
		height: options.height ?? 30,
		exitOnCtrlC: false,
	});
	const t = setup;
	const session = new FakeSession();
	const conversation = new Conversation(session, path.join(dir, "transcript.jsonl"));
	ui = await Effect.runPromise(
		ChatUI.open(
			{
				header: { left: chatTitle(session.agent, session.model, dir) },
				conversation,
				cwd: dir,
				...(options.models ? { models: options.models } : {}),
			},
			t.renderer,
		),
	);
	const text = () => t.captureCharFrame();
	const frame = async (until: () => boolean, what: string): Promise<string> => {
		for (let i = 0; i < 60; i++) {
			await t.renderOnce();
			const screen = text();
			if (until()) return screen;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${text()}`);
	};
	const kitty = createMockKeys(t.renderer, { kittyKeyboard: true });
	const shiftEnter = () => kitty.pressEnter({ shift: true });
	return { t, session, conversation, ui, text, frame, shiftEnter };
}

// ── Unit tests ────────────────────────────────────────────────────────────

test("findMention triggers at start or after whitespace, works mid-line/multiline, and ignores emails", () => {
	assert.deepEqual(findMention("@", 1), { start: 0, end: 1, query: "" });
	assert.deepEqual(findMention("@src/in", 7), { start: 0, end: 7, query: "src/in" });
	assert.deepEqual(findMention("check @codex:gpt-5.4", 20), { start: 6, end: 20, query: "codex:gpt-5.4" });
	assert.deepEqual(findMention("line 1\n@readme", 14), { start: 7, end: 14, query: "readme" });
	assert.deepEqual(findMention("col\t@file", 9), { start: 4, end: 9, query: "file" });

	// Mid-line cursor position preserves trailing text.
	assert.deepEqual(findMention("check @src please", 10), { start: 6, end: 10, query: "src" });
	assert.deepEqual(findMention("hello @world", 7), { start: 6, end: 7, query: "" });
	assert.equal(findMention("check @src please", 6), undefined, "cursor before @ does not trigger");

	// Non-triggers: mid-word emails, double @@, trailing whitespace.
	assert.equal(findMention("foo@bar.com", 11), undefined);
	assert.equal(findMention("mail foo@bar", 12), undefined);
	assert.equal(findMention("foo@", 4), undefined);
	assert.equal(findMention("@@foo", 5), undefined);
	assert.equal(findMention("@foo ", 5), undefined);
	assert.equal(findMention("@foo bar", 8), undefined);
	assert.equal(findMention("", 0), undefined);
});

test("formatFileMention quotes paths with spaces and complete replaces only [start, end)", () => {
	assert.equal(formatFileMention("src/tui/index.ts"), "@src/tui/index.ts");
	assert.equal(formatFileMention("design drafts/v1.png"), '@"design drafts/v1.png"');

	const found = suggestMentions("check @des please", 10, {
		cwd: tmp,
		files: ["design drafts/v1.png"],
		delegates: [],
	})!;
	assert.equal(found.kind, "mention");
	assert.equal(found.start, 6);
	assert.equal(found.end, 10);
	assert.equal(complete("check @des please", found, found.items[0]!), 'check @"design drafts/v1.png"  please');
});

test("listProjectFiles uses git ls-files in Git repos and respects .gitignore and info/exclude", () => {
	const repo = fs.mkdtempSync(path.join(tmp, "git-repo-"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.log\nbuild/\n");
	fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "secret.env\n");
	fs.mkdirSync(path.join(repo, "src"), { recursive: true });
	fs.mkdirSync(path.join(repo, "build"), { recursive: true });
	fs.mkdirSync(path.join(repo, "my docs"), { recursive: true });
	fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
	fs.writeFileSync(path.join(repo, "src", "app.ts"), "export {};\n");
	fs.writeFileSync(path.join(repo, "my docs", "notes file.md"), "space\n");
	fs.writeFileSync(path.join(repo, "ignored.log"), "skip\n");
	fs.writeFileSync(path.join(repo, "build", "out.js"), "skip\n");
	fs.writeFileSync(path.join(repo, "secret.env"), "skip\n");
	execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: repo });

	const files = listProjectFiles(repo);
	assert.ok(files.includes("README.md"), "tracked file included");
	assert.ok(files.includes("src/app.ts"), "untracked non-ignored file included");
	assert.ok(files.includes("my docs/notes file.md"), "space-containing path stays unquoted via -z");
	assert.ok(!files.includes("ignored.log"), ".gitignore respected");
	assert.ok(!files.includes("build/out.js"), "gitignored directory respected");
	assert.ok(!files.includes("secret.env"), ".git/info/exclude respected");
});

test("listProjectFiles falls back to a bounded recursive walk outside Git and caches briefly", () => {
	const dir = fs.mkdtempSync(path.join(tmp, "nongit-"));
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
	fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
	fs.mkdirSync(path.join(dir, ".pirex"), { recursive: true });
	fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
	fs.writeFileSync(path.join(dir, "index.ts"), "");
	fs.writeFileSync(path.join(dir, "src", "util.ts"), "");
	fs.writeFileSync(path.join(dir, ".git", "HEAD"), "");
	fs.writeFileSync(path.join(dir, "node_modules", "pkg", "a.js"), "");
	fs.writeFileSync(path.join(dir, ".pirex", "run.json"), "");
	fs.writeFileSync(path.join(dir, "dist", "bundle.js"), "");

	const files = listProjectFiles(dir);
	assert.deepEqual(files, ["index.ts", "src/util.ts"]);

	// Cache returns prior snapshot within TTL; clearing refreshes.
	fs.writeFileSync(path.join(dir, "fresh.ts"), "");
	assert.deepEqual(listProjectFiles(dir, { ttlMs: 60_000 }), ["index.ts", "src/util.ts"]);
	clearProjectFileCache(dir);
	assert.deepEqual(listProjectFiles(dir), ["fresh.ts", "index.ts", "src/util.ts"]);

	// Bounded scan respects maxFiles.
	assert.equal(listProjectFiles(dir, { maxFiles: 2, ttlMs: 0 }).length, 2);
});

test("bare @ shows both delegate models/providers and project files; typed queries fuzzy-rank both together", () => {
	const delegates: DelegateMention[] = [
		{ kind: "provider", ref: "codex", provider: "codex", providerLabel: "Codex", current: true },
		{ kind: "provider", ref: "claude", provider: "claude", providerLabel: "Claude Code" },
		{ kind: "provider", ref: "agy", provider: "agy", providerLabel: "Antigravity (agy)" },
		{ kind: "model", ref: "codex:gpt-5.4", provider: "codex", providerLabel: "Codex", modelLabel: "GPT-5.4" },
		{
			kind: "model",
			ref: "claude:claude-opus-5-5",
			provider: "claude",
			providerLabel: "Claude Code",
			modelLabel: "Claude Opus 5.5",
		},
		{ kind: "model", ref: "agy:gemini-4-neon", provider: "agy", providerLabel: "Antigravity (agy)" },
	];
	const files = Array.from({ length: 40 }, (_, i) => `src/file-${String(i).padStart(2, "0")}.ts`);
	files.push("src/tui/mentions.ts", "src/agents/codex.ts");
	files.sort();

	const bare = suggestMentions("@", 1, { cwd: tmp, files, delegates })!;
	const top8 = bare.items.slice(0, 8);
	assert.ok(
		top8.some(item => item.description?.startsWith("provider ·")),
		"providers visible in top 8 on bare @",
	);
	assert.ok(
		top8.some(item => item.description?.startsWith("model ·")),
		"models visible in top 8 on bare @",
	);
	assert.ok(
		top8.some(item => item.description === "file"),
		"project files visible in top 8 on bare @",
	);
	assert.equal(bare.items.length, delegates.length + files.length, "no items dropped");

	const byModel = suggestMentions("@opus", 5, { cwd: tmp, files, delegates })!;
	assert.equal(byModel.items[0]?.label, "@claude:claude-opus-5-5");
	assert.equal(byModel.items[0]?.description, "model · Claude Code");
	assert.ok(byModel.items[0]!.positions.length === 4, "matched positions highlighted");

	const byMixed = suggestMentions("@codex", 6, { cwd: tmp, files, delegates })!;
	assert.equal(byMixed.items[0]?.label, "@codex", "exact provider match ranks first");
	assert.ok(
		byMixed.items.some(i => i.label === "@codex:gpt-5.4"),
		"provider models included",
	);
	assert.ok(
		byMixed.items.some(i => i.label === "@src/agents/codex.ts"),
		"matching project files ranked alongside models",
	);

	const byFile = suggestMentions("@tui/men", 8, { cwd: tmp, files, delegates })!;
	assert.equal(byFile.items[0]?.label, "@src/tui/mentions.ts");
	assert.equal(byFile.items[0]?.description, "file");
});

test("MentionModelCache loads via listModels or open (aborting temporary preview), caches, and aborts on close", async () => {
	// 1. Fallback to `open()` immediately aborts the temporary preview signal after reading models.
	const openSignals: AbortSignal[] = [];
	let openCalls = 0;
	const openOnlySource: ModelSource = {
		providers: () => [
			{ id: "codex", label: "Codex", current: true },
			{ id: "claude", label: "Claude Code" },
		],
		open: (provider, signal) =>
			Effect.sync(() => {
				openCalls++;
				openSignals.push(signal);
				return {
					provider,
					context: provider === "codex" ? ("active" as const) : ("new" as const),
					handoff: undefined,
					models:
						provider === "codex"
							? [{ id: "gpt-5.4", label: "GPT-5.4" }]
							: [
									{ id: "default", label: "Default" },
									{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
								],
					select: () => Effect.succeed("applied" as const),
				};
			}),
	};
	const cache = new MentionModelCache(openOnlySource);
	assert.deepEqual(
		cache.delegates().map(d => d.ref),
		["codex", "claude"],
		"providers available synchronously before async discovery",
	);
	let updates = 0;
	await new Promise<void>(resolve => {
		cache.ensureLoaded(() => {
			updates++;
			if (cache.loading().length === 0) resolve();
		});
	});
	assert.equal(updates, 2);
	assert.equal(openCalls, 2);
	assert.ok(
		openSignals.every(s => s.aborted),
		"every temporary preview signal is immediately aborted after listing models",
	);
	assert.deepEqual(
		cache.delegates().map(d => d.ref),
		["codex", "claude", "codex:gpt-5.4", "claude:claude-opus-5-5"],
		"skips bare default id and includes provider:model refs",
	);

	// Repeated ensureLoaded uses session cache without re-fetching.
	cache.ensureLoaded(() => {
		updates++;
	});
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(openCalls, 2, "cached providers are not fetched again");
	cache.close();

	// 2. Closing aborts in-flight listModels calls cleanly.
	let inFlightSignal: AbortSignal | undefined;
	const slowSource: ModelSource = {
		providers: () => [{ id: "agy", label: "Antigravity (agy)" }],
		open: () => Effect.fail(new Error("should use listModels")),
		listModels: (_provider, signal) => {
			inFlightSignal = signal;
			return Effect.callback<ModelChoice[], unknown>(resume => {
				const reject = (error: Error) => resume(Effect.fail(error));

				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};
	const slowCache = new MentionModelCache(slowSource);
	let notifiedAfterClose = false;
	slowCache.ensureLoaded(() => {
		notifiedAfterClose = true;
	});
	assert.ok(inFlightSignal && !inFlightSignal.aborted);
	assert.deepEqual(slowCache.loading(), ["agy"]);
	slowCache.close();
	assert.equal(inFlightSignal.aborted, true, "close() aborts in-flight model discovery");
	assert.deepEqual(slowCache.loading(), []);
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(notifiedAfterClose, false, "no updates emitted after close()");
});

// ── Headless OpenTUI tests ────────────────────────────────────────────────

test("ChatUI @ picker: Tab and Enter insert without sending, Esc dismisses, and /help documents @", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-basic-"));
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	fs.mkdirSync(path.join(dir, "design docs"), { recursive: true });
	fs.writeFileSync(path.join(dir, "README.md"), "# readme\n");
	fs.writeFileSync(path.join(dir, "src", "main.ts"), "export {};\n");
	fs.writeFileSync(path.join(dir, "design docs", "spec v1.md"), "spec\n");

	const models: ModelSource = {
		providers: () => [
			{ id: "codex", label: "Codex", current: true },
			{ id: "claude", label: "Claude Code" },
		],
		open: () => Effect.fail(new Error("unused")),
		listModels: provider =>
			Effect.succeed(
				provider === "codex"
					? [{ id: "gpt-5.4", label: "GPT-5.4" }]
					: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
			),
	};

	const { t, session, frame, text } = await openChat(dir, { models });
	const pickerOpen = () => text().includes("Tab/Enter insert");

	// 1. Bare @ opens picker showing both models/providers and project files with the mention footer hint.
	await t.mockInput.typeText("ask @");
	await frame(
		() =>
			pickerOpen() &&
			text().includes("@codex") &&
			text().includes("provider · Codex") &&
			text().includes("@codex:gpt-5.4") &&
			text().includes("model · Codex") &&
			text().includes("@README.md") &&
			text().includes("file"),
		"bare @ shows providers, models, and files",
	);

	// 2. Pressing Enter while picker is open inserts the highlighted mention and NEVER sends!
	await t.mockInput.typeText("opus");
	await frame(() => /› @claude:claude-opus-5-5/.test(text()), "@opus highlights claude-opus-5-5");
	t.mockInput.pressEnter();
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === "ask @claude:claude-opus-5-5",
		"Enter inserts model mention and closes picker",
	);
	assert.deepEqual(session.sent, [], "Enter with @ picker open never sends the draft");

	// 3. Continue typing in the composer, use Tab to insert a quoted file path with spaces.
	await t.mockInput.typeText("to read @spec");
	await frame(() => /› @design docs\/spec v1\.md/.test(text()), "@spec matches file with spaces");
	t.mockInput.pressTab();
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === 'ask @claude:claude-opus-5-5 to read @"design docs/spec v1.md"',
		"Tab inserts quoted file path with trailing space",
	);
	assert.deepEqual(session.sent, [], "Tab never sends");

	// 4. Plain Enter now sends the complete message.
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1, "Enter sends once picker is closed");
	assert.equal(session.sent[0], 'ask @claude:claude-opus-5-5 to read @"design docs/spec v1.md"');
	session.end();

	// 5. Email address does NOT trigger the @ picker.
	await t.mockInput.typeText("email foo@bar.com");
	await new Promise(resolve => setTimeout(resolve, 130));
	await t.renderOnce();
	assert.equal(pickerOpen(), false, "mid-word @ (email) does not open picker");
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => text().includes("type a message"), "cleared composer");

	// 6. Esc dismisses the picker without altering text; typing reopens it; whitespace closes it.
	await t.mockInput.typeText("@ma");
	await frame(() => /› @src\/main\.ts/.test(text()), "@ma opens picker");
	t.mockInput.pressEscape();
	await frame(() => !pickerOpen() && composerRows(text())[0] === "@ma", "Esc dismisses picker");
	await t.mockInput.typeText("i");
	await frame(() => pickerOpen() && /› @src\/main\.ts/.test(text()), "typing reopens dismissed picker");
	await t.mockInput.typeText(" ");
	await frame(() => !pickerOpen(), "space closes picker");
	t.mockInput.pressKey("c", { ctrl: true });

	// 7. Clicking a mention row inserts it without sending; single-line slash commands don't trigger @ while multiline drafts do.
	await t.mockInput.typeText("click @");
	const screen = await frame(() => pickerOpen() && text().includes("@src/main.ts"), "@ list open for mouse click");
	const lines = screen.split("\n");
	const rowY = lines.findIndex(line => line.includes("@src/main.ts"));
	assert.ok(rowY >= 0, "found @src/main.ts row on screen");
	const rowX = lines[rowY]!.indexOf("@src/main.ts") + 1;
	await t.mockMouse.click(rowX, rowY);
	await frame(() => !pickerOpen() && composerRows(text())[0] === "click @src/main.ts", "mouse click inserts mention");
	assert.deepEqual(
		session.sent,
		['ask @claude:claude-opus-5-5 to read @"design docs/spec v1.md"'],
		"click never sends",
	);
	t.mockInput.pressKey("c", { ctrl: true });

	await t.mockInput.typeText("/find @ma");
	await new Promise(resolve => setTimeout(resolve, 130));
	await t.renderOnce();
	assert.equal(pickerOpen(), false, "single-line /find @ma does not trigger @ picker");
	t.mockInput.pressKey("c", { ctrl: true });

	// 8. /help documents @ mentions.
	assert.ok(helpLines().some(line => line.startsWith("@")));
	await t.mockInput.typeText("/help");
	t.mockInput.pressEnter();
	await frame(() => text().includes("mention project files or delegate models"), "/help shows @ entry");
});

test("ChatUI @ picker: mid-line, multiline, CJK prefix, and cursor-left close preserve surrounding text", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-cursor-"));
	fs.writeFileSync(path.join(dir, "alpha.ts"), "");
	fs.writeFileSync(path.join(dir, "beta.ts"), "");

	const models: ModelSource = {
		providers: () => [{ id: "codex", label: "Codex", current: true }],
		open: () => Effect.fail(new Error("unused")),
		listModels: () => Effect.succeed([]),
	};

	const { t, session, frame, text, shiftEnter } = await openChat(dir, { models });
	const pickerOpen = () => text().includes("Tab/Enter insert");

	// Build a 3-line draft with CJK prefix on line 2 and edit mid-line.
	await t.mockInput.typeText("line 1");
	shiftEnter();
	await t.mockInput.typeText("检查 tail");
	shiftEnter();
	await t.mockInput.typeText("line 3");
	await frame(() => composerRows(text()).length === 3, "3-line draft");

	// Move cursor up to line 2 and left before "tail".
	t.mockInput.pressArrow("up");
	t.mockInput.pressKey("a", { ctrl: true }); // start of line 2
	t.mockInput.pressArrow("right"); // past 检
	t.mockInput.pressArrow("right"); // past 查
	t.mockInput.pressArrow("right"); // past space
	await t.mockInput.typeText("@al");
	await frame(() => pickerOpen() && /› @alpha\.ts/.test(text()), "mid-line multiline @al opens picker");

	// Moving cursor left past @ closes the picker, then moving right and typing reopens.
	for (let i = 0; i < 3; i++) t.mockInput.pressArrow("left");
	await frame(() => !pickerOpen(), "moving cursor before @ closes picker");
	for (let i = 0; i < 3; i++) t.mockInput.pressArrow("right");
	await t.mockInput.typeText("p");
	await frame(() => pickerOpen() && /› @alpha\.ts/.test(text()), "typing inside @alp reopens picker");

	// Enter inserts @alpha.ts  right before "tail", keeping cursor right after the space!
	t.mockInput.pressEnter();
	await frame(() => !pickerOpen(), "Enter inserted mid-line mention");
	assert.deepEqual(session.sent, [], "never sent multiline draft on mention Enter");

	// Type immediately to prove cursor landed right after "@alpha.ts " and before "tail".
	await t.mockInput.typeText("and ");
	await frame(() => composerRows(text())[1] === "检查 @alpha.ts and tail", "cursor sits right after inserted mention");

	// Send the multiline draft and verify exact contents.
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1, "sent edited multiline draft");
	assert.equal(session.sent[0], "line 1\n检查 @alpha.ts and tail\nline 3");
});

test("ChatUI @ picker: live async model arrival preserves highlight, caches across opens, and aborts on close", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-async-"));
	fs.writeFileSync(path.join(dir, "readme.md"), "");
	fs.writeFileSync(path.join(dir, "zebra.ts"), "");

	let resolveClaude!: (models: ModelChoice[]) => void;
	let claudeCalls = 0;
	let agySignal: AbortSignal | undefined;

	const models: ModelSource = {
		providers: () => [
			{ id: "codex", label: "Codex", current: true },
			{ id: "claude", label: "Claude Code" },
			{ id: "agy", label: "Antigravity (agy)" },
		],
		open: () => Effect.fail(new Error("unused")),
		listModels: (provider, signal) => {
			if (provider === "codex") return Effect.succeed([{ id: "gpt-5.4", label: "GPT-5.4" }]);
			if (provider === "claude") {
				claudeCalls++;
				return Effect.callback<ModelChoice[]>(resume => {
					const resolve = (value: ModelChoice[]) => resume(Effect.succeed(value));

					resolveClaude = resolve;
				});
			}
			agySignal = signal;
			return Effect.callback<ModelChoice[], unknown>(resume => {
				const reject = (error: Error) => resume(Effect.fail(error));

				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};

	const { t, ui: chat, frame, text } = await openChat(dir, { models });

	await t.mockInput.typeText("@");
	await frame(
		() => text().includes("@codex:gpt-5.4") && text().includes("loading models…") && text().includes("@readme.md"),
		"initial picker shows fast provider models, loading hint, and files",
	);

	// User moves highlight down to @readme.md before claude finishes loading.
	for (let i = 0; i < 4; i++) t.mockInput.pressArrow("down");
	await frame(() => /› @readme\.md/.test(text()), "moved highlight to @readme.md");

	// Claude finishes loading and adds a model: highlight stays on @readme.md!
	resolveClaude([{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }]);
	await new Promise(resolve => setTimeout(resolve, 130));
	await t.renderOnce();
	assert.match(text(), /› @readme\.md/, "highlight stayed on @readme.md after async models arrived");

	// Filtering now finds the newly arrived claude model.
	await t.mockInput.typeText("opus");
	await frame(() => /› @claude:claude-opus-5-5/.test(text()), "newly arrived claude model is searchable");
	t.mockInput.pressTab();
	await frame(() => composerRows(text())[0] === "@claude:claude-opus-5-5", "inserted newly arrived model");

	// Reopening @ reuses the cached claude models without calling listModels("claude") again.
	await t.mockInput.typeText("@opus");
	await frame(() => /› @claude:claude-opus-5-5/.test(text()), "cached model appears immediately on reopen");
	assert.equal(claudeCalls, 1, "claude models cached for the session");

	// Closing ChatUI aborts still-in-flight agy model discovery.
	assert.ok(agySignal && !agySignal.aborted, "agy discovery still in flight before close");
	chat.close();
	assert.equal(agySignal.aborted, true, "ChatUI.close() aborts in-flight model discovery");
});

test("ChatUI @ picker without ModelSource lists project files and never spawns external CLIs", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-nomodels-"));
	fs.writeFileSync(path.join(dir, "hello.ts"), "");

	const { t, session, frame, text } = await openChat(dir);
	await t.mockInput.typeText("@hel");
	await frame(
		() => /› @hello\.ts/.test(text()) && text().includes("Tab/Enter insert"),
		"files work without ModelSource",
	);
	assert.ok(!text().includes("loading models…"), "no async model loading when ModelSource is omitted");
	t.mockInput.pressEnter();
	await frame(() => composerRows(text())[0] === "@hello.ts", "Enter inserts file mention");
	assert.deepEqual(session.sent, [], "never sends on Enter");
});

// ── Fuzzy thinking-level (`/effort`) picker tests ─────────────────────────

test("suggestMentions fuzzy-matches model effort levels directly in the @ picker without hijacking file paths", () => {
	const delegates: DelegateMention[] = [
		{ kind: "provider", ref: "codex", provider: "codex", providerLabel: "Codex", current: true },
		{ kind: "provider", ref: "claude", provider: "claude", providerLabel: "Claude Code" },
		{
			kind: "model",
			ref: "codex:gpt-6.3-astra",
			provider: "codex",
			providerLabel: "Codex",
			modelLabel: "GPT-6.3-Astra",
			current: true,
			efforts: ["low", "medium", "high", "xhigh"],
			defaultEffort: "medium",
			effort: "high",
		},
		{
			kind: "model",
			ref: "claude:opus",
			resolved: "claude-opus-5-5",
			provider: "claude",
			providerLabel: "Claude Code",
			modelLabel: "Opus 5.5",
			efforts: ["low", "medium", "high"],
		},
		{
			kind: "model",
			ref: "claude:basic",
			provider: "claude",
			providerLabel: "Claude Code",
			modelLabel: "Basic",
		},
	];
	const files = ["src/tui/mentions.ts", "src/tui/index.ts", "src/a:b/c.ts", "README.md"];

	// 1. Bare `@` stays uncluttered: providers, base models, and files only.
	const bare = suggestMentions("@", 1, { cwd: tmp, files, delegates })!;
	assert.ok(
		bare.items.every(i => !i.description?.startsWith("effort")),
		"bare @ does not flood with effort variants",
	);

	// 2. Typing a model query (`@astra`) ranks the base model first, followed by its efforts in provider order.
	const byModel = suggestMentions("@astra", 6, { cwd: tmp, files, delegates })!;
	assert.deepEqual(
		byModel.items.map(i => i.label),
		[
			"@codex:gpt-6.3-astra",
			"@codex:gpt-6.3-astra/low",
			"@codex:gpt-6.3-astra/medium",
			"@codex:gpt-6.3-astra/high",
			"@codex:gpt-6.3-astra/xhigh",
		],
	);
	assert.deepEqual(
		byModel.items.slice(1).map(i => i.description),
		["effort · Codex", "effort · default · Codex", "effort · current · Codex", "effort · Codex"],
	);

	// 3. Fuzzy queries combining model + effort (`@astrahi`, `@astra/m`, `@opush`) jump straight to the matching effort!
	const compact = suggestMentions("ask @astrahi please", 12, { cwd: tmp, files, delegates })!;
	assert.deepEqual(
		compact.items.map(i => i.label),
		["@codex:gpt-6.3-astra/high", "@codex:gpt-6.3-astra/xhigh"],
	);
	assert.deepEqual(compact.items[0]?.positions, [15, 16, 17, 18, 19, 21, 22], "highlights model + effort chars");
	assert.equal(complete("ask @astrahi please", compact, compact.items[0]!), "ask @codex:gpt-6.3-astra/high  please");

	const slashed = suggestMentions("@astra/m", 8, { cwd: tmp, files, delegates })!;
	assert.equal(slashed.items[0]?.label, "@codex:gpt-6.3-astra/medium");

	const opusHigh = suggestMentions("@opush", 6, { cwd: tmp, files, delegates })!;
	assert.equal(opusHigh.items[0]?.label, "@claude:opus/high");

	// 4. Trailing slash (`@codex:gpt-6.3-astra/`) lists efforts in provider order.
	const trailingSlash = suggestMentions("@codex:gpt-6.3-astra/", 21, { cwd: tmp, files, delegates })!;
	assert.deepEqual(
		trailingSlash.items.map(i => i.label),
		[
			"@codex:gpt-6.3-astra/low",
			"@codex:gpt-6.3-astra/medium",
			"@codex:gpt-6.3-astra/high",
			"@codex:gpt-6.3-astra/xhigh",
		],
	);

	// 5. Resolved alias (`claude-opus-5-5`) fuzzy-matches canonical `@claude:opus/high`.
	const resolved = suggestMentions("@claude:claude-opus-5-5/hi", 26, { cwd: tmp, files, delegates })!;
	assert.equal(resolved.items[0]?.label, "@claude:opus/high");

	// 6. Models without efforts and unmatched effort queries return no bogus suggestions.
	assert.equal(suggestMentions("@claude:basic/", 14, { cwd: tmp, files, delegates }), undefined);
	assert.equal(suggestMentions("@codex:gpt-6.3-astra/zzz", 24, { cwd: tmp, files, delegates }), undefined);

	// 7. Project file mentions containing `/` (even with `:` in a subdir name) stay file mentions.
	const tuiFiles = suggestMentions("@src/tui/", 9, { cwd: tmp, files, delegates })!;
	assert.deepEqual(
		tuiFiles.items.map(i => i.label),
		["@src/tui/index.ts", "@src/tui/mentions.ts"],
	);
	assert.ok(tuiFiles.items.every(i => i.description === "file"));

	const colonPath = suggestMentions("@src/a:b/", 9, { cwd: tmp, files, delegates })!;
	assert.deepEqual(
		colonPath.items.map(i => i.label),
		["@src/a:b/c.ts"],
	);
	assert.equal(colonPath.items[0]?.description, "file");

	// 8. Loading provider returns a loading placeholder when querying that provider directly; non-loading unknown returns undefined.
	const loading = suggestMentions("@agy:gemini-4-neon/hi", 21, { cwd: tmp, files, delegates, loading: ["agy"] })!;
	assert.equal(loading.kind, "mention");
	assert.deepEqual(loading.items, []);
	assert.equal(loading.loading, "loading models…");
	assert.equal(suggestMentions("@codex:nonexistent/", 19, { cwd: tmp, files, delegates, loading: ["agy"] }), undefined);
});

test("MentionModelCache preserves effort metadata including active current, defaultEffort, and ACP explicitEffort", async () => {
	const source: ModelSource = {
		providers: () => [
			{ id: "codex", label: "Codex", current: true },
			{ id: "agy", label: "Antigravity (agy)" },
		],
		open: () => Effect.fail(new Error("unused")),
		listModels: provider =>
			Effect.succeed(
				provider === "codex"
					? [
							{
								id: "gpt-6.3-astra",
								label: "GPT-6.3-Astra",
								current: true,
								efforts: ["low", "medium", "high", "high"],
								defaultEffort: "medium",
								effort: "high",
							},
							{
								id: "gpt-5.4-mini",
								label: "GPT-5.4 Mini",
								efforts: ["low", "high"],
								defaultEffort: "low",
							},
						]
					: [
							{
								id: "gemini-4-neon",
								label: "Gemini 4 Neon",
								efforts: ["low", "medium", "high"],
								effort: "medium",
								explicitEffort: true,
							},
						],
			),
	};

	const cache = new MentionModelCache(source);
	await new Promise<void>(resolve => {
		cache.ensureLoaded(() => {
			if (cache.loading().length === 0) resolve();
		});
	});
	const delegates = cache.delegates();
	const astra = delegates.find(d => d.ref === "codex:gpt-6.3-astra")!;
	assert.deepEqual(astra.efforts, ["low", "medium", "high"], "dedupes effort levels");
	assert.equal(astra.effort, "high");
	assert.equal(astra.defaultEffort, "medium");
	assert.equal(astra.current, true);

	const mini = delegates.find(d => d.ref === "codex:gpt-5.4-mini")!;
	assert.deepEqual(mini.efforts, ["low", "high"]);
	assert.equal(mini.effort, undefined);
	assert.equal(mini.defaultEffort, "low");

	const neon = delegates.find(d => d.ref === "agy:gemini-4-neon")!;
	assert.deepEqual(neon.efforts, ["low", "medium", "high"]);
	assert.equal(neon.effort, undefined, "non-active ACP preview effort maps to defaultEffort");
	assert.equal(neon.defaultEffort, "medium");
	cache.close();
});

test("ChatUI @ picker fuzzy-matches model + effort directly alongside project files, multiline drafts, and image pills", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-effort-"));
	fs.mkdirSync(path.join(dir, "src", "tui"), { recursive: true });
	fs.writeFileSync(path.join(dir, "src", "tui", "mentions.ts"), "export {};\n");
	fs.writeFileSync(path.join(dir, "src", "tui", "index.ts"), "export {};\n");

	const models: ModelSource = {
		providers: () => [
			{ id: "codex", label: "Codex", current: true },
			{ id: "claude", label: "Claude Code" },
		],
		open: () => Effect.fail(new Error("unused")),
		listModels: provider =>
			Effect.succeed(
				provider === "codex"
					? [
							{
								id: "gpt-6.3-astra",
								label: "GPT-6.3-Astra",
								current: true,
								efforts: ["low", "medium", "high", "xhigh"],
								defaultEffort: "medium",
								effort: "high",
							},
						]
					: [{ id: "no-effort", label: "No Effort Model" }],
			),
	};

	const { t, session, frame, text, shiftEnter } = await openChat(dir, { models });
	const pickerOpen = () => text().includes("Tab/Enter insert");

	// 1. Typing `@astra` shows the base model first and its effort levels beneath with default/current tags;
	//    continuing to type `hi` fuzzy-matches `@codex:gpt-6.3-astra/high` in one step.
	await t.mockInput.typeText("ask @astra");
	await frame(
		() =>
			pickerOpen() &&
			/› @codex:gpt-6\.3-astra\s+model · Codex/.test(text()) &&
			text().includes("@codex:gpt-6.3-astra/medium") &&
			text().includes("effort · default · Codex") &&
			text().includes("effort · current · Codex"),
		"@astra shows base model and effort variants",
	);
	await t.mockInput.typeText("hi");
	await frame(() => /› @codex:gpt-6\.3-astra\/high/.test(text()), "@astrahi fuzzy-matches high effort");
	t.mockInput.pressTab();
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === "ask @codex:gpt-6.3-astra/high",
		"Tab inserts @provider:model/effort",
	);
	assert.deepEqual(session.sent, [], "Tab never sends");

	// 2. Continue typing and use `@src/tui/` — must stay a project file picker!
	await t.mockInput.typeText("to check @src/tui/");
	await frame(
		() => pickerOpen() && text().includes("@src/tui/mentions.ts") && text().includes("file"),
		"@src/tui/ opens file picker",
	);
	await t.mockInput.typeText("men");
	await frame(() => /› @src\/tui\/mentions\.ts/.test(text()), "@src/tui/men highlights mentions.ts");
	t.mockInput.pressEnter();
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === "ask @codex:gpt-6.3-astra/high to check @src/tui/mentions.ts",
		"file mention inserted after effort mention",
	);
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 1, "Enter sends final prompt");
	assert.equal(session.sent[0], "ask @codex:gpt-6.3-astra/high to check @src/tui/mentions.ts");
	session.end();

	// 3. Model without efforts shows no effort variants and `@no-effort/` closes cleanly.
	await t.mockInput.typeText("ask @no-effort");
	await frame(() => /› @claude:no-effort/.test(text()), "highlights no-effort model");
	assert.ok(!text().includes("effort · Claude Code"), "no effort rows for model without efforts");
	await t.mockInput.typeText("/");
	await frame(() => !pickerOpen(), "no bogus effort suggestions for model without efforts");
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => text().includes("type a message"), "cleared composer");

	// 4. Arrow navigation and mouse click pick an effort directly from `@astra/`.
	await t.mockInput.typeText("direct @astra/");
	await frame(() => pickerOpen() && /› @codex:gpt-6\.3-astra\/low/.test(text()), "@astra/ lists efforts in order");
	t.mockInput.pressArrow("down");
	t.mockInput.pressArrow("down");
	t.mockInput.pressArrow("down");
	await frame(() => /› @codex:gpt-6\.3-astra\/xhigh/.test(text()), "arrow navigation selects xhigh");
	t.mockInput.pressEnter();
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === "direct @codex:gpt-6.3-astra/xhigh",
		"Enter inserts xhigh without sending",
	);
	assert.equal(session.sent.length, 1, "Enter on effort picker never sends");
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => text().includes("type a message"), "cleared composer");

	await t.mockInput.typeText("click @astra/");
	const effortScreen = await frame(
		() => pickerOpen() && /› @codex:gpt-6\.3-astra\/low/.test(text()),
		"effort picker open for mouse click",
	);
	const effortLines = effortScreen.split("\n");
	const highY = effortLines.findLastIndex(line => line.includes("@codex:gpt-6.3-astra/high"));
	assert.ok(highY >= 0, "found high effort row");
	const highX = effortLines[highY]!.indexOf("@codex:gpt-6.3-astra/high") + 1;
	await t.mockMouse.click(highX, highY);
	await frame(
		() => !pickerOpen() && composerRows(text())[0] === "click @codex:gpt-6.3-astra/high",
		"mouse click inserts effort mention",
	);
	assert.equal(session.sent.length, 1, "mouse click on effort picker never sends");
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => text().includes("type a message"), "cleared composer");

	// 5. Multiline draft fuzzy-matches model + effort cleanly on line 2.
	await t.mockInput.typeText("line 1");
	shiftEnter();
	await t.mockInput.typeText("use @astra/med");
	await frame(
		() => pickerOpen() && /› @codex:gpt-6\.3-astra\/medium/.test(text()),
		"multiline @astra/med highlights medium effort",
	);
	t.mockInput.pressEnter();
	await frame(
		() => !pickerOpen() && composerRows(text())[1] === "use @codex:gpt-6.3-astra/medium",
		"inserted effort on line 2",
	);
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 2, "sent multiline draft");
	assert.equal(session.sent[1], "line 1\nuse @codex:gpt-6.3-astra/medium");
	session.end();

	// 6. Works alongside an inline image pill without corrupting the pill.
	const tinyPng = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	);
	fs.writeFileSync(path.join(dir, "shot.png"), tinyPng);
	ui!.attachFile("shot.png");
	await frame(() => ui!.pending.length === 1 && text().includes("[▣ shot.png]"), "attached image pill");
	await t.mockInput.typeText(" @astrahi");
	await frame(
		() => pickerOpen() && /› @codex:gpt-6\.3-astra\/high/.test(text()) && text().includes("[▣ shot.png]"),
		"@astrahi fuzzy-matches effort after image pill",
	);
	t.mockInput.pressEnter();
	await frame(
		() => !pickerOpen() && text().includes("[▣ shot.png] @codex:gpt-6.3-astra/high"),
		"effort inserted with pill intact",
	);
	t.mockInput.pressEnter();
	await frame(() => session.sent.length === 3 && ui!.pending.length === 0, "sent pill + effort mention");
	assert.equal(session.sent[2], "@codex:gpt-6.3-astra/high");
});

test("ChatUI @ picker shows loading state while provider catalog loads and populates efforts once settled", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-effort-async-"));
	fs.writeFileSync(path.join(dir, "readme.md"), "");

	let resolveClaude!: (models: ModelChoice[]) => void;
	let resolveAgy!: (models: ModelChoice[]) => void;

	const models: ModelSource = {
		providers: () => [
			{ id: "claude", label: "Claude Code", current: true },
			{ id: "agy", label: "Antigravity (agy)" },
		],
		open: () => Effect.fail(new Error("unused")),
		listModels: provider =>
			Effect.callback<ModelChoice[]>(resume => {
				const resolve = (value: ModelChoice[]) => resume(Effect.succeed(value));

				if (provider === "claude") resolveClaude = resolve;
				else resolveAgy = resolve;
			}),
	};

	const { t, frame, text } = await openChat(dir, { models });

	// 1. Typing `@claude:claude-opus-5-5/hi` while claude is still loading shows loading state, then populates efforts.
	await t.mockInput.typeText("run @claude:claude-opus-5-5/hi");
	await frame(
		() => text().includes("loading models…") && text().includes("Esc close"),
		"loading state shown while provider catalog is in flight",
	);

	resolveClaude([
		{
			id: "claude-opus-5-5",
			label: "Claude Opus 5.5",
			current: true,
			efforts: ["low", "medium", "high"],
		},
	]);
	await frame(
		() => text().includes("Tab/Enter insert") && /› @claude:claude-opus-5-5\/high/.test(text()),
		"matching effort populates once provider catalog resolves",
	);
	t.mockInput.pressEnter();
	await frame(
		() => !text().includes("Tab/Enter insert") && composerRows(text())[0] === "run @claude:claude-opus-5-5/high",
		"inserted effort after async load",
	);
	t.mockInput.pressKey("c", { ctrl: true });
	await frame(() => text().includes("type a message"), "cleared composer");

	// 2. Typing `@agy:plain/` while agy is loading shows loading state, then closes cleanly if model has no efforts.
	await t.mockInput.typeText("@agy:plain/");
	await frame(() => text().includes("loading models…"), "loading shown for agy");
	resolveAgy([{ id: "plain", label: "Plain" }]);
	await frame(
		() => !text().includes("loading models…") && !text().includes("Esc close"),
		"loading closes for model without efforts",
	);
});

test("ChatUI @ picker waits for a pause in typing, and a key that uses the list never gets an outdated one", async () => {
	const dir = fs.mkdtempSync(path.join(tmp, "tui-debounce-"));
	for (const name of ["alpha.ts", "beta.ts", "gamma.ts"]) fs.writeFileSync(path.join(dir, name), "");
	const models: ModelSource = { providers: () => [], open: () => Effect.fail(new Error("unused")) };
	const { t, session, frame, text } = await openChat(dir, { models });
	const listed = (name: string) => text().includes(`@${name}.ts  `);
	const clear = async () => {
		t.mockInput.pressKey("c", { ctrl: true });
		await frame(() => text().includes("type a message"), "cleared composer");
	};

	await t.mockInput.typeText("@");
	await frame(() => listed("alpha") && listed("beta"), "a bare @ opens the list");
	const search = spyOn(ProjectFileIndex.prototype, "search");
	try {
		// Letters typed together are searched once, after the pause, and the old list stays up until then.
		await t.mockInput.typeText("bet");
		await t.renderOnce();
		assert.equal(search.mock.calls.length, 0, "nothing is searched while typing");
		assert.ok(listed("alpha"), "the list does not flicker");
		await frame(() => !listed("alpha") && /› @beta\.ts/.test(text()), "the list catches up");
		assert.deepEqual(search.mock.calls, [["bet"]]);
	} finally {
		search.mockRestore();
	}
	await clear();

	// Enter and Tab straight after typing use the list for what was typed, and replace all of it.
	for (const press of [() => t.mockInput.pressEnter(), () => t.mockInput.pressTab()]) {
		await t.mockInput.typeText("see @");
		await frame(() => listed("alpha"), "the list is open");
		await t.mockInput.typeText("gam");
		press();
		await t.renderOnce();
		assert.equal(composerRows(text())[0], "see @gamma.ts");
		await clear();
	}
	assert.deepEqual(session.sent, []);

	// A click takes the row under the pointer, even if the list is about to change.
	await t.mockInput.typeText("see @");
	const lines = (await frame(() => listed("alpha"), "the list is open")).split("\n");
	const y = lines.findIndex(line => line.includes("@alpha.ts"));
	await t.mockInput.typeText("bet");
	await t.mockMouse.click(lines[y]!.indexOf("@alpha.ts") + 1, y);
	await t.renderOnce();
	assert.equal(composerRows(text())[0], "see @alpha.ts");

	// Leaving the mention closes the list at once, and no late search reopens it.
	await t.mockInput.typeText("@bet");
	await t.mockInput.typeText(" ");
	await new Promise(resolve => setTimeout(resolve, 130));
	await t.renderOnce();
	assert.ok(!text().includes("Tab/Enter insert"), "the list stays closed");
});
