// The composer's `@` file search against the real fff library.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, spyOn, test } from "bun:test";
import { ProjectFileIndex } from "@/tui/file-index.ts";
import { clearProjectFileCache, type DelegateMention, suggestMentions } from "@/tui/mentions.ts";
import { linkFile } from "../fixtures/platform.ts";
import { realPath } from "@/fsutil.ts";

let tmp = "";
let index: ProjectFileIndex | undefined;

beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-file-index-"));
});
afterEach(() => {
	index?.close();
	index = undefined;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function project(files: readonly string[], git = true): string {
	const dir = fs.mkdtempSync(path.join(tmp, "project-"));
	if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), "");
	}
	return dir;
}

async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (done()) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Open an index and wait for its files, including the ones added after fff's own scan. */
async function open(dir: string): Promise<ProjectFileIndex> {
	const opened = new ProjectFileIndex(dir);
	index = opened;
	let updates = 0;
	opened.refresh(() => updates++);
	assert.deepEqual(opened.search("a"), [], "nothing is listed, and nothing blocks, before the scan");
	await until(() => updates === 2, "the first scan");
	return opened;
}

const paths = (from: ProjectFileIndex, query: string) => from.search(query).map(hit => hit.path);

test("finds files by fuzzy name, any case, one letter, and with typos", async () => {
	const files = await open(
		project(["README.md", "src/tui/mentions.ts", "src/tui/composer.tsx", "src/agents/codex.ts", "app/[id]/page.tsx"]),
	);
	assert.equal(paths(files, "").length, 5, "a bare @ lists every file");
	assert.deepEqual(files.search("tui/men")[0]?.positions, [4, 5, 6, 7, 8, 9, 10], "matched letters are highlighted");
	assert.equal(paths(files, "README")[0], "README.md");
	assert.equal(paths(files, "readme")[0], "README.md");
	assert.deepEqual(paths(files, "x").sort(), ["app/[id]/page.tsx", "src/agents/codex.ts", "src/tui/composer.tsx"]);
	assert.deepEqual(paths(files, "[id]"), ["app/[id]/page.tsx"], "brackets are part of the name, not a glob");

	assert.deepEqual(paths(files, "mentinos"), ["src/tui/mentions.ts"], "swapped letters");
	assert.deepEqual(files.search("mentinos")[0]?.positions, []);
	assert.deepEqual(paths(files, "compozer"), ["src/tui/composer.tsx"], "a wrong letter");
	assert.deepEqual(paths(files, "codq"), [], "a short query must match as typed");
	assert.deepEqual(paths(files, "everyone"), [], "a word that only resembles a path finds nothing");
	assert.deepEqual(paths(files, "src/tui/mentions.ts:12"), [], "a line number is not replaced by the bare path");
});

test("lists what Git lists: no ignored files, but symlinks and tracked files that are also ignored", async () => {
	const dir = project([
		"src/app.ts",
		"AGENTS.md",
		".env.example",
		"forced.log",
		"skip.log",
		"build/out.js",
		"secret.env",
	]);
	fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\nbuild/\n");
	fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "secret.env\n");
	const linked = linkFile("AGENTS.md", path.join(dir, "CLAUDE.md"));
	linkFile("missing", path.join(dir, "broken"));
	// Git sees a junction as a directory of its own, so Windows needs a real symlink here too.
	if (linked) fs.symlinkSync("src", path.join(dir, "linked"), "dir");
	execFileSync("git", ["add", "-f", "forced.log"], { cwd: dir });
	const files = await open(dir);
	const expected = [".env.example", ".gitignore", "AGENTS.md", "CLAUDE.md", "forced.log", "src/app.ts"].filter(
		name => linked || name !== "CLAUDE.md",
	);
	assert.deepEqual(paths(files, "").sort(), expected);
	if (linked) assert.equal(paths(files, "claude")[0], "CLAUDE.md");
	assert.deepEqual(paths(files, "forced"), ["forced.log"]);
});

test("a query shows the 80 best files, counting the ones fff leaves out", async () => {
	const dir = project(Array.from({ length: 120 }, (_, i) => `pkg/widget-${i}.ts`));
	// Without the right to make symlinks, a tracked file that is also ignored is what fff leaves out.
	if (!linkFile("pkg/widget-0.ts", path.join(dir, "widget"))) {
		fs.writeFileSync(path.join(dir, "widget"), "");
		execFileSync("git", ["add", "widget"], { cwd: dir });
		fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "widget\n");
	}
	const files = await open(dir);
	assert.equal(paths(files, "").length, 121, "a bare @ still lists everything");
	for (const query of ["w", "widget"]) {
		const found = paths(files, query);
		assert.equal(found.length, 80, query);
		assert.equal(found[0], "widget", "the best match leads wherever it came from");
	}
});

test("works outside Git and in a subdirectory of a repository", async () => {
	const plain = await open(project(["index.ts", ".env", "docs/a b.md", "node_modules/pkg/a.js"], false));
	assert.deepEqual(paths(plain, "").sort(), [".env", "docs/a b.md", "index.ts"]);
	plain.close();
	const nested = await open(path.join(project(["top.ts", "pkg/inner.ts"]), "pkg"));
	assert.deepEqual(paths(nested, ""), ["inner.ts"]);
});

test("rescans when used again later, without an empty list meanwhile", async () => {
	const dir = project(["old.ts"]);
	const files = await open(dir);
	fs.writeFileSync(path.join(dir, "fresh.ts"), "");
	fs.rmSync(path.join(dir, "old.ts"));
	let updates = 0;
	files.refresh(() => updates++);
	const now = performance.now();
	const clock = spyOn(performance, "now").mockReturnValue(now + 11_000);
	try {
		files.refresh(() => updates++);
		assert.equal(paths(files, "").length, 1, "the list is never empty during a rescan, which may already be done");
		await until(() => updates === 2, "the rescan");
	} finally {
		clock.mockRestore();
	}
	assert.deepEqual(paths(files, ""), ["fresh.ts"]);
});

test("falls back to the built-in search in a directory fff refuses to index, and closes mid-scan", async () => {
	const home = project(["notes.md"], false);
	const real = realPath(home);
	const opened = new ProjectFileIndex(path.join(real, "gone"));
	index = opened;
	let updated = false;
	opened.refresh(() => (updated = true));
	await until(() => updated, "the failed scan");
	assert.deepEqual(paths(opened, "notes"), []);
	fs.mkdirSync(path.join(real, "gone"));
	fs.writeFileSync(path.join(real, "gone", "notes.md"), "");
	clearProjectFileCache();
	assert.deepEqual(paths(opened, "notes"), ["notes.md"]);

	const closing = new ProjectFileIndex(real);
	let late = false;
	closing.refresh(() => (late = true));
	closing.close();
	closing.close();
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(late, false, "no update after close");
	assert.deepEqual(closing.search("notes"), []);
});

test("files keep fff's order when ranked among delegates", async () => {
	const files = await open(project(["src/agents/codex.ts", "src/agents/codex-server.ts", "docs/c/o/d/e/x.md"]));
	const delegates: DelegateMention[] = [
		{ kind: "provider", ref: "codex", provider: "codex", providerLabel: "Codex" },
		{ kind: "model", ref: "codex:gpt-5.4", provider: "codex", providerLabel: "Codex" },
	];
	const search = (query: string) => files.search(query);
	const found = suggestMentions("@codex", 6, { cwd: tmp, searchFiles: search, delegates })!;
	assert.equal(found.items[0]?.label, "@codex", "an exact provider leads");
	assert.deepEqual(
		found.items.filter(item => item.description === "file").map(item => item.label.slice(1)),
		paths(files, "codex"),
	);
	// Typos are for files: they never displace a provider whose models are still loading.
	const loading = suggestMentions("@codex:gtp", 10, { cwd: tmp, searchFiles: search, delegates, loading: ["codex"] })!;
	assert.deepEqual(loading.items, []);
});
