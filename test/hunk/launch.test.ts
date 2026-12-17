import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { hunkExtensionSource } from "../../src/hunk/extension.ts";
import { hunkDiffArgv, hunkDiffLauncher, hunkPosition } from "../../src/hunk/launch.ts";
import * as rex from "../../src/rex.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-launch-"));
	return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

test("Hunk floats when neither split leaves two readable panes", () => {
	assert.equal(hunkPosition(161, 16), "right");
	assert.equal(hunkPosition(160, 33), "below");
	assert.equal(hunkPosition(80, 33), "below");
	assert.equal(hunkPosition(160, 32), "float");
	assert.equal(hunkPosition(79, 50), "float");
	assert.equal(hunkPosition(200, 15), "float");
});

test("rex.runInSession requests focus through the launch flag alone", async () => {
	await withTempDir(async dir => {
		const argsFile = path.join(dir, "args.jsonl");
		const fakeRex = path.join(dir, "fake-rex");
		fs.writeFileSync(
			fakeRex,
			`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(argsFile)}
case "$*" in
  *--split=*) echo '{"anchor_id":"b-source","block_ids":["b-2"],"split_ids":["s-1"]}' ;;
  *) echo '{"window_id":"w-1","block_ids":["b-1"]}' ;;
esac
`,
			{ mode: 0o755 },
		);
		const saved = process.env["PIREX_REX_BIN"];
		process.env["PIREX_REX_BIN"] = fakeRex;
		try {
			const unfocused = await Effect.runPromise(rex.runInSession("sess-1", ["echo", "hi"], { cwd: dir }));
			assert.deepEqual(unfocused, { windowId: "w-1", blockId: "b-1" });
			const focused = await Effect.runPromise(
				rex.runInSession("sess-1", ["hunk", "diff", "--watch"], {
					cwd: dir,
					label: "pirex diff",
					focus: true,
					pane: { position: "below", anchor: "b-source" },
					env: { PIREX_REVIEW_DIR: "/tmp/review-dir" },
				}),
			);
			assert.deepEqual(focused, { blockId: "b-2" });
		} finally {
			if (saved === undefined) delete process.env["PIREX_REX_BIN"];
			else process.env["PIREX_REX_BIN"] = saved;
		}
		const lines = fs.readFileSync(argsFile, "utf8").trim().split("\n");
		assert.equal(lines.length, 2);
		assert.match(lines[0]!, /^run -s sess-1 --focus=false --json -c /);
		assert.match(lines[1]!, /^run -s sess-1 --focus=true --json -c /);
		assert.match(lines[1]!, / --split=below -b b-source /);
		assert.match(lines[1]!, /--env PIREX_REVIEW_DIR=\/tmp\/review-dir -- hunk diff --watch$/);
	});
});

test("hunkDiffArgv builds working-tree and staged hunk diff watch commands", () => {
	assert.deepEqual(hunkDiffArgv("/usr/local/bin/hunk", "/tmp/dir/extension.mjs", false), [
		"/usr/local/bin/hunk",
		"diff",
		"--watch",
		"--extension",
		"/tmp/dir/extension.mjs",
	]);
	assert.deepEqual(hunkDiffArgv("/usr/local/bin/hunk", "/tmp/dir/extension.mjs", true), [
		"/usr/local/bin/hunk",
		"diff",
		"--watch",
		"--staged",
		"--extension",
		"/tmp/dir/extension.mjs",
	]);
});

test("hunkDiffLauncher writes extension.mjs, launches focused Rex split, routes reviews, and cleans up on close", async () => {
	await withTempDir(async dir => {
		const inbox = path.join(dir, "inbox");
		const calls: {
			sessionId: string;
			argv: readonly string[];
			opts: Parameters<typeof rex.runInSession>[2];
		}[] = [];
		const launcher = hunkDiffLauncher(
			{ rexSessionId: "rex-sess-42", cwd: dir, inbox },
			{
				hunkBin: () => "hunk",
				findExecutable: () => "/opt/homebrew/bin/hunk",
				runInSession: (sessionId, argv, opts) =>
					Effect.sync(() => {
						calls.push({ sessionId, argv, opts });
						return { windowId: "w-9", blockId: "b-9" };
					}),
			},
		);

		const reviews: string[] = [];
		const errors: Error[] = [];
		const abort = new AbortController();
		const result = await Effect.runPromise(
			launcher({
				staged: true,
				signal: abort.signal,
				onReview: prompt => reviews.push(prompt),
				onError: error => errors.push(error),
			}),
		);

		assert.equal(result.ok, true);
		assert.equal(calls.length, 1);
		const call = calls[0]!;
		assert.equal(call.sessionId, "rex-sess-42");
		assert.equal(call.opts?.cwd, dir);
		assert.equal(call.opts?.focus, true);
		assert.ok(call.opts?.pane);
		assert.equal(call.opts?.label, "pirex diff --staged");

		const reviewDir = call.opts?.env?.["PIREX_REVIEW_DIR"];
		assert.ok(reviewDir && path.isAbsolute(reviewDir), "PIREX_REVIEW_DIR is an absolute path");
		assert.ok(reviewDir.startsWith(path.resolve(inbox) + path.sep), "review dir lives under conversation inbox");
		const extensionPath = path.join(reviewDir, "extension.mjs");
		assert.deepEqual(call.argv, [
			"/opt/homebrew/bin/hunk",
			"diff",
			"--watch",
			"--staged",
			"--extension",
			extensionPath,
		]);
		assert.equal(fs.readFileSync(extensionPath, "utf8"), hunkExtensionSource);
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(extensionPath).mode & 0o777, 0o600);
		}

		// Publishing a valid <uuid>.json review submission routes reviewPrompt(sessionId) to onReview.
		const sessionId = crypto.randomUUID();
		fs.writeFileSync(path.join(reviewDir, `${crypto.randomUUID()}.json`), JSON.stringify({ sessionId }));
		await waitFor(() => reviews.length === 1, "review delivery");
		assert.equal(errors.length, 0);
		assert.ok(reviews[0]!.includes(sessionId), "reviewPrompt targets the submitted Hunk session ID");
		assert.ok(reviews[0]!.includes("hunk session"), "reviewPrompt instructs using native hunk session commands");

		// Closing removes the per-launch directory and stops delivery.
		result.close();
		assert.equal(fs.existsSync(reviewDir), false, "per-launch review dir removed on close");
	});
});

test("hunkDiffLauncher falls back cleanly when hunk is missing without creating an inbox dir", async () => {
	await withTempDir(async dir => {
		const inbox = path.join(dir, "inbox");
		let ran = false;
		const launcher = hunkDiffLauncher(
			{ rexSessionId: "rex-sess-1", cwd: dir, inbox },
			{
				hunkBin: () => "hunk",
				findExecutable: () => undefined,
				runInSession: () =>
					Effect.sync(() => {
						ran = true;
						return { windowId: "w-1", blockId: "b-1" };
					}),
			},
		);

		const result = await Effect.runPromise(
			launcher({
				staged: false,
				signal: new AbortController().signal,
				onReview: () => {},
				onError: () => {},
			}),
		);
		assert.equal(result.ok, false);
		assert.match(result.reason, /hunk not found/);
		assert.equal(ran, false);
		assert.equal(fs.existsSync(inbox), false, "no inbox directory created when hunk is unavailable");
	});
});

test("hunkDiffLauncher cleans up the per-launch review directory when Rex launch fails or aborts mid-launch", async () => {
	await withTempDir(async dir => {
		const inbox = path.join(dir, "inbox");
		let createdDir: string | undefined;

		// Case 1: runInSession rejects.
		const failing = hunkDiffLauncher(
			{ rexSessionId: "rex-sess-1", cwd: dir, inbox },
			{
				findExecutable: () => "/opt/homebrew/bin/hunk",
				runInSession: (_sessionId, _argv, opts) =>
					Effect.suspend(() => {
						createdDir = opts?.env?.["PIREX_REVIEW_DIR"];
						assert.ok(createdDir && fs.existsSync(createdDir));
						return Effect.fail(new rex.RexError("rex run failed: server unreachable"));
					}),
			},
		);
		const failed = await Effect.runPromise(
			failing({
				staged: false,
				signal: new AbortController().signal,
				onReview: () => {},
				onError: () => {},
			}),
		);
		assert.equal(failed.ok, false);
		assert.match(failed.reason, /server unreachable/);
		assert.ok(createdDir);
		assert.equal(fs.existsSync(createdDir), false, "review dir cleaned up on launch failure");

		// Case 2: UI aborts while runInSession is in flight.
		let abortedDir: string | undefined;
		let finishRex!: () => void;
		const abort = new AbortController();
		const inFlight = hunkDiffLauncher(
			{ rexSessionId: "rex-sess-1", cwd: dir, inbox },
			{
				findExecutable: () => "/opt/homebrew/bin/hunk",
				runInSession: (_sessionId, _argv, opts) =>
					Effect.gen(function* () {
						abortedDir = opts?.env?.["PIREX_REVIEW_DIR"];
						yield* Effect.callback<void>(resume => {
							finishRex = () => resume(Effect.void);
						});
						return { windowId: "w-2", blockId: "b-2" };
					}),
			},
		);
		const pending = Effect.runPromise(
			inFlight({
				staged: false,
				signal: abort.signal,
				onReview: () => {},
				onError: () => {},
			}),
		);
		await waitFor(() => abortedDir !== undefined, "runInSession started");
		abort.abort();
		assert.equal(fs.existsSync(abortedDir!), false, "review dir cleaned up immediately on abort");
		finishRex();
		const abortedResult = await pending;
		assert.equal(abortedResult.ok, false);
	});
});
