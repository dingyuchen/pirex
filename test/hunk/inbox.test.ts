// Per-launch Hunk review inbox (hunk-inbox.ts): private directory isolation, atomic file consumption, UUID and payload
// validation, repeated and concurrent submissions, duplicate prevention, teardown cleanup, and reviewPrompt().
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, jest, onTestFinished, test } from "bun:test";
import { writeJsonAtomic } from "@/fsutil.ts";
import { createReviewInbox, reviewPrompt } from "@/hunk/inbox.ts";
import { runPaths } from "@/layout.ts";
import { PARENT, postMessage, readInbox } from "@/messages.ts";
import { linkFile } from "../fixtures/platform.ts";

let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-inbox-"));
});
afterAll(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
});

function makeInboxDir(prefix = "conv-"): string {
	return path.join(fs.mkdtempSync(path.join(tmp, prefix)), "inbox");
}

function publishSubmission(dir: string, payload: unknown, id = crypto.randomUUID()): string {
	const target = path.join(dir, `${id}.json`);
	writeJsonAtomic(target, payload);
	return target;
}

// Polling is synchronous. Advance its clock while keeping all filesystem operations real.
beforeEach(() => {
	jest.useFakeTimers();
});
afterEach(() => {
	jest.useRealTimers();
});

function waitFor(predicate: () => boolean, timeoutMs = 2000): void {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		jest.advanceTimersByTime(100);
	}
}

test("creates private unique absolute subdirectories and isolates concurrent launches and Pirex inbox messages", () => {
	const runDir = fs.mkdtempSync(path.join(tmp, "run-"));
	const inbox = runPaths(runDir).inbox;
	// Regular Pirex message in the same conversation inbox.
	postMessage(runDir, { from: PARENT, to: PARENT, kind: "result", text: "existing message" });

	const receivedA: string[] = [];
	const errorsA: Error[] = [];
	const receivedB: string[] = [];
	const errorsB: Error[] = [];
	const otherInbox = makeInboxDir("other-");
	const receivedOther: string[] = [];
	const errorsOther: Error[] = [];

	const reviewA = createReviewInbox(
		inbox,
		id => receivedA.push(id),
		err => errorsA.push(err),
	);
	const reviewB = createReviewInbox(
		inbox,
		id => receivedB.push(id),
		err => errorsB.push(err),
	);
	const reviewOther = createReviewInbox(
		otherInbox,
		id => receivedOther.push(id),
		err => errorsOther.push(err),
	);
	onTestFinished(() => {
		reviewA.close();
		reviewB.close();
		reviewOther.close();
	});

	assert.ok(path.isAbsolute(reviewA.dir));
	assert.ok(path.isAbsolute(reviewB.dir));
	assert.equal(path.dirname(reviewA.dir), path.resolve(inbox));
	assert.equal(path.dirname(reviewB.dir), path.resolve(inbox));
	assert.notEqual(reviewA.dir, reviewB.dir);
	if (process.platform !== "win32") {
		assert.equal(fs.statSync(reviewA.dir).mode & 0o777, 0o700);
		assert.equal(fs.statSync(reviewB.dir).mode & 0o777, 0o700);
	}

	// Launcher writes extension.mjs into dir; watcher must leave it untouched and report no errors.
	const extPath = path.join(reviewA.dir, "extension.mjs");
	fs.writeFileSync(extPath, "export default function () {}\n", "utf8");
	fs.writeFileSync(path.join(reviewA.dir, `${crypto.randomUUID()}.json.tmp`), '{"sessionId":"in-flight"}', "utf8");

	// Pirex's own readInbox ignores review subdirectories and keeps reading agent messages normally.
	assert.equal(readInbox(inbox).length, 1);

	const sessionA = crypto.randomUUID();
	const sessionB = crypto.randomUUID();
	const sessionOther = crypto.randomUUID();
	publishSubmission(reviewA.dir, { sessionId: sessionA, extra: true });
	publishSubmission(reviewB.dir, { sessionId: sessionB });
	publishSubmission(reviewOther.dir, { sessionId: sessionOther });

	waitFor(() => receivedA.length === 1 && receivedB.length === 1 && receivedOther.length === 1);
	assert.deepEqual(receivedA, [sessionA]);
	assert.deepEqual(receivedB, [sessionB]);
	assert.deepEqual(receivedOther, [sessionOther]);
	assert.equal(errorsA.length, 0);
	assert.equal(errorsB.length, 0);
	assert.equal(errorsOther.length, 0);

	// Submission file was atomically consumed; extension.mjs stays intact.
	assert.ok(fs.existsSync(extPath));
	assert.deepEqual(
		fs.readdirSync(reviewA.dir).filter(name => name.endsWith(".json")),
		[],
	);
	assert.deepEqual(
		fs.readdirSync(reviewA.dir).filter(name => name.startsWith(".claim-")),
		[],
	);
});

test("rejects invalid records, non-UUID IDs, non-UUID filenames, symlinks, directories, and oversized files", () => {
	const inbox = makeInboxDir("invalid-");
	const received: string[] = [];
	const errors: Error[] = [];
	const review = createReviewInbox(
		inbox,
		id => received.push(id),
		err => errors.push(err),
	);
	onTestFinished(() => review.close());

	assert.throws(
		() =>
			createReviewInbox(
				"   ",
				() => {},
				() => {},
			),
		/non-empty/,
	);

	// Non-UUID .json filename is ignored even if its payload has a valid UUID.
	const ignoredName = path.join(review.dir, "not-a-uuid.json");
	writeJsonAtomic(ignoredName, { sessionId: crypto.randomUUID() });

	// Malformed JSON
	fs.writeFileSync(path.join(review.dir, `${crypto.randomUUID()}.json`), "{broken json", "utf8");
	// Non-object JSON
	publishSubmission(review.dir, ["not", "an", "object"]);
	publishSubmission(review.dir, null);
	// Missing / non-string / non-UUID sessionId
	publishSubmission(review.dir, {});
	publishSubmission(review.dir, { sessionId: 42 });
	publishSubmission(review.dir, { sessionId: "not-a-uuid" });
	publishSubmission(review.dir, { sessionId: "--repo ." });
	publishSubmission(review.dir, { sessionId: `${crypto.randomUUID()}\n` });

	// Symlink named <uuid>.json pointing outside dir must be rejected without touching target.
	const outsideTarget = path.join(tmp, `target-${crypto.randomUUID()}.json`);
	writeJsonAtomic(outsideTarget, { sessionId: crypto.randomUUID() });
	let links = Number(linkFile(outsideTarget, path.join(review.dir, `${crypto.randomUUID()}.json`)));

	// Broken symlink named <uuid>.json
	links += Number(
		linkFile(
			path.join(tmp, `missing-${crypto.randomUUID()}.json`),
			path.join(review.dir, `${crypto.randomUUID()}.json`),
		),
	);

	// Directory named <uuid>.json
	fs.mkdirSync(path.join(review.dir, `${crypto.randomUUID()}.json`));

	// Oversized <uuid>.json (> 64 KiB)
	fs.writeFileSync(
		path.join(review.dir, `${crypto.randomUUID()}.json`),
		JSON.stringify({ sessionId: crypto.randomUUID(), pad: "x".repeat(70 * 1024) }),
		"utf8",
	);

	// 10 invalid <uuid>.json records besides the links.
	const invalid = 10 + links;
	waitFor(() => errors.length === invalid);
	assert.equal(received.length, 0);
	assert.ok(fs.existsSync(outsideTarget), "symlink target outside dir must not be deleted");
	assert.ok(fs.existsSync(ignoredName), "non-UUID filename must not be consumed");

	// A valid submission after errors still succeeds cleanly.
	const validSession = crypto.randomUUID().toUpperCase();
	publishSubmission(review.dir, { sessionId: validSession });
	waitFor(() => received.length === 1);
	assert.deepEqual(received, [validSession]);
	assert.equal(errors.length, invalid);
});

test("delivers repeated submissions for the same session, handles bursts, ignores duplicate file IDs, and survives callback errors", () => {
	const inbox = makeInboxDir("repeat-");
	const received: string[] = [];
	const errors: Error[] = [];
	let triggerNested = false;
	let throwNext = false;
	const sessionId = crypto.randomUUID();

	const review = createReviewInbox(
		inbox,
		id => {
			if (throwNext) {
				throwNext = false;
				throw new Error("callback boom");
			}
			received.push(id);
			if (triggerNested) {
				triggerNested = false;
				publishSubmission(review.dir, { sessionId });
			}
		},
		err => errors.push(err),
	);
	onTestFinished(() => review.close());

	// Same sessionId submitted repeatedly across distinct <randomUUID>.json files (follow-up rounds).
	const firstFileId = crypto.randomUUID();
	publishSubmission(review.dir, { sessionId }, firstFileId);
	waitFor(() => received.length === 1);

	// Re-publishing the exact same file ID must be consumed without duplicate delivery.
	publishSubmission(review.dir, { sessionId }, firstFileId);
	waitFor(() => !fs.existsSync(path.join(review.dir, `${firstFileId}.json`)));
	jest.advanceTimersByTime(600);
	assert.equal(received.length, 1);

	// Re-entrant submission published synchronously inside onReview.
	triggerNested = true;
	publishSubmission(review.dir, { sessionId });
	waitFor(() => received.length === 3);

	// Burst of 10 concurrent submissions for the same sessionId.
	for (let i = 0; i < 10; i++) {
		publishSubmission(review.dir, { sessionId });
	}
	waitFor(() => received.length === 13);
	assert.equal(errors.length, 0);
	assert.ok(received.every(id => id === sessionId));

	// Throwing inside onReview reports via onError without wedging subsequent deliveries.
	throwNext = true;
	publishSubmission(review.dir, { sessionId });
	waitFor(() => errors.length === 1);
	assert.match(errors[0]!.message, /callback boom/);

	publishSubmission(review.dir, { sessionId });
	waitFor(() => received.length === 14);
});

test("close cleans up directory, is idempotent, prevents stale delivery, and external deletion reports once without recreating dir", () => {
	const inbox = makeInboxDir("teardown-");
	const received: string[] = [];
	const errors: Error[] = [];
	const review = createReviewInbox(
		inbox,
		id => {
			received.push(id);
			// Closing inside onReview must prevent any remaining queued file from delivering.
			review.close();
		},
		err => errors.push(err),
	);

	const dir = review.dir;
	fs.writeFileSync(path.join(dir, "extension.mjs"), "export default () => {}\n", "utf8");

	const firstSession = crypto.randomUUID();
	const secondSession = crypto.randomUUID();
	// Write two files before drain runs; close() during the first must drop the second.
	publishSubmission(dir, { sessionId: firstSession });
	publishSubmission(dir, { sessionId: secondSession });

	waitFor(() => received.length === 1);
	assert.ok(!fs.existsSync(dir), "close() must remove per-launch directory");
	assert.ok(fs.existsSync(inbox), "close() must leave parent conversation inbox intact");

	// Idempotent close().
	review.close();
	review.close();

	// Even if someone recreates dir externally after close(), nothing is delivered.
	fs.mkdirSync(dir, { recursive: true });
	publishSubmission(dir, { sessionId: crypto.randomUUID() });
	jest.advanceTimersByTime(600);
	assert.equal(received.length, 1);
	assert.equal(errors.length, 0);
	fs.rmSync(dir, { recursive: true, force: true });

	// External removal while open reports an error once and never recreates dir.
	const extErrors: Error[] = [];
	const review2 = createReviewInbox(
		inbox,
		() => {},
		err => extErrors.push(err),
	);
	onTestFinished(() => review2.close());
	const dir2 = review2.dir;
	fs.rmSync(dir2, { recursive: true, force: true });
	waitFor(() => extErrors.length >= 1);
	jest.advanceTimersByTime(600);
	assert.equal(extErrors.length, 1);
	assert.ok(!fs.existsSync(dir2), "inbox must never recreate a removed per-launch directory");
});

test("reviewPrompt validates UUID and instructs native Hunk review workflow targeting only supplied ID", () => {
	const sessionId = crypto.randomUUID();
	const prompt = reviewPrompt(sessionId);

	assert.ok(prompt.includes(sessionId));
	assert.ok(prompt.includes("hunk skill show"));
	assert.ok(prompt.includes(`hunk session comment list ${sessionId}`));
	assert.ok(prompt.includes(`hunk session review ${sessionId}`));
	assert.ok(prompt.includes(`hunk session comment add ${sessionId}`));
	assert.ok(prompt.includes("--reply-to"));
	assert.match(prompt, /target only/i);
	assert.match(prompt, /--repo/);
	assert.match(prompt, /context/i);
	assert.match(prompt, /follow-up/i);
	assert.match(prompt, /skip.*already answered/i);
	assert.match(prompt, /unrequested.*edit/i);

	for (const bad of ["", "not-a-uuid", "--repo .", `${sessionId}\n`, `${sessionId}; echo hi`]) {
		assert.throws(() => reviewPrompt(bad), /Invalid Hunk session ID/);
	}
});
