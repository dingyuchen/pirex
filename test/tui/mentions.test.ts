// Unit and headless OpenTUI tests for the composer's `@` mention picker (project files and delegate models).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { createMockKeys, createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase, type ModelChoice } from "../../src/agents/types.js";
import { Conversation } from "../../src/conversation.js";
import type { Attachment } from "../../src/domain.js";
import type { ModelSource } from "../../src/models.js";
import { complete, helpLines } from "../../src/tui/commands.js";
import { ChatUI, span } from "../../src/tui/index.js";
import {
	clearProjectFileCache,
	findMention,
	formatFileMention,
	listProjectFiles,
	MentionModelCache,
	suggestMentions,
	type DelegateMention,
} from "../../src/tui/mentions.js";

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
	async interrupt(): Promise<void> {}
	async close(): Promise<void> {}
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
	ui = await ChatUI.open(
		{
			header: { left: [span("pirex  fake")] },
			conversation,
			cwd: dir,
			...(options.models ? { models: options.models } : {}),
		},
		t.renderer,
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
		open: async (provider, signal) => {
			openCalls++;
			openSignals.push(signal);
			return {
				provider,
				context: provider === "codex" ? "active" : "new",
				handoff: undefined,
				models:
					provider === "codex"
						? [{ id: "gpt-5.4", label: "GPT-5.4" }]
						: [
								{ id: "default", label: "Default" },
								{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
							],
				select: async () => "applied" as const,
			};
		},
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
		open: async () => {
			throw new Error("should use listModels");
		},
		listModels: (_provider, signal) => {
			inFlightSignal = signal;
			return new Promise<ModelChoice[]>((_resolve, reject) => {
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
		open: async () => {
			throw new Error("unused");
		},
		listModels: async provider =>
			provider === "codex"
				? [{ id: "gpt-5.4", label: "GPT-5.4" }]
				: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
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
	await new Promise(resolve => setTimeout(resolve, 30));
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
	await new Promise(resolve => setTimeout(resolve, 30));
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
		open: async () => {
			throw new Error("unused");
		},
		listModels: async () => [],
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
		open: async () => {
			throw new Error("unused");
		},
		listModels: (provider, signal) => {
			if (provider === "codex") return Promise.resolve([{ id: "gpt-5.4", label: "GPT-5.4" }]);
			if (provider === "claude") {
				claudeCalls++;
				return new Promise<ModelChoice[]>(resolve => {
					resolveClaude = resolve;
				});
			}
			agySignal = signal;
			return new Promise<ModelChoice[]>((_resolve, reject) => {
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
	await new Promise(resolve => setTimeout(resolve, 30));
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
