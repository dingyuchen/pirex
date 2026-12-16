import { Effect } from "../src/effect.ts";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findEntries, gitReview } from "../src/review.ts";
import { clock } from "../src/tui/layout.ts";
import type { TranscriptEntry } from "../src/domain.ts";

test("gitReview separates staged and unstaged diffs and reports /changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pirex-review-"));
	try {
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
		};
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "T");
		git("config", "commit.gpgsign", "false");
		writeFileSync(join(dir, "a.txt"), "one\n");
		writeFileSync(join(dir, "b.txt"), "bee\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");

		assert.deepEqual(await Effect.runPromise(gitReview(dir, "diff")), ["No unstaged changes to tracked files"]);
		assert.deepEqual(await Effect.runPromise(gitReview(dir, "diff", true)), ["No staged changes"]);

		writeFileSync(join(dir, "a.txt"), "one\nstaged\tline\n");
		git("add", "a.txt");
		writeFileSync(join(dir, "b.txt"), "bee\nunstaged\n");
		writeFileSync(join(dir, "new.txt"), "untracked\n");

		const staged = (await Effect.runPromise(gitReview(dir, "diff", true))).join("\n");
		assert.match(staged, /a\.txt/);
		assert.match(staged, /\+staged {4}line/, "tabs expand to spaces");
		assert.doesNotMatch(staged, /b\.txt|unstaged/);

		const unstaged = (await Effect.runPromise(gitReview(dir, "diff"))).join("\n");
		assert.match(unstaged, /b\.txt/);
		assert.match(unstaged, /\+unstaged/);
		assert.doesNotMatch(unstaged, /staged {4}line|new\.txt/);

		const changes = await Effect.runPromise(gitReview(dir, "changes"));
		assert.match(changes[0]!, /^## main/);
		assert.ok(changes.includes("M  a.txt"));
		assert.ok(changes.includes(" M b.txt"));
		assert.ok(changes.includes("?? new.txt"));

		writeFileSync(join(dir, "b.txt"), Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n"));
		const long = await Effect.runPromise(gitReview(dir, "diff"));
		assert.equal(long.length, 201);
		assert.match(long.at(-1)!, /^… \d+ more lines/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("findEntries searches text, names and attachments, oldest first", () => {
	const at = "2026-11-02T04:05:00Z";
	const entries: TranscriptEntry[] = [
		{ at, kind: "user", text: "Please fix the Parser bug" },
		{ at, kind: "message", text: "unrelated" },
		{
			at,
			kind: "user",
			text: "see",
			attachments: [
				{
					name: "parser.png",
					path: "/p.png",
					sha256: "x",
					kind: "image",
					mime: "image/png",
					bytes: 1,
					source: "clipboard",
				},
			],
		},
		{ at, kind: "message", text: `${"x".repeat(60)} parser   at the\nend` },
	];
	const found = findEntries(entries, "PARSER");
	assert.equal(found.length, 3);
	assert.equal(found[0], `${clock(at)} user  Please fix the Parser bug`);
	assert.match(found[1]!, /parser\.png/);
	assert.match(found[2]!, /message {2}…x+ parser at the end$/);
	assert.deepEqual(findEntries(entries, "nothing"), []);

	const many: TranscriptEntry[] = Array.from({ length: 30 }, (_, i) => ({ at, kind: "user", text: `hit ${i}` }));
	const capped = findEntries(many, "hit");
	assert.equal(capped.length, 20);
	assert.match(capped[0]!, /hit 10$/);
	assert.match(capped[19]!, /hit 29$/);
});
