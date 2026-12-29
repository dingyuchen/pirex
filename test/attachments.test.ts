// Attachments: what is accepted, how it is typed and stored, and the boundaries (size, kind of file, names, paths).
import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import {
	AttachmentError,
	attachmentNotes,
	decodeBase64,
	displaySafe,
	importBytes,
	importFile,
	imageSize,
	LIMITS,
	pastedPaths,
	resolveAttachmentPath,
	safeName,
	shellWords,
	sniffMime,
} from "@/attachments.ts";
import { createChild } from "@/children.ts";
import type { RunManifest } from "@/domain.ts";
import { redOverBlue } from "./fixtures/png.ts";
import { linkDir, linkFile, makeFifo, permissions, WINDOWS } from "./fixtures/platform.ts";

let tmp = "";
let store = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-attachments-"));
	store = path.join(tmp, "store");
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (name: string, data: string | Uint8Array): string => {
	const file = path.join(tmp, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, data);
	return file;
};

test("an image is sniffed from its content, sized from its header, and stored by hash", () => {
	const png = redOverBlue(40, 20);
	const file = write("shots/screen shot.data", png); // the name says nothing about the type
	const attachment = importFile(file, store);
	assert.equal(attachment.kind, "image");
	assert.equal(attachment.mime, "image/png");
	assert.equal(attachment.width, 40);
	assert.equal(attachment.height, 20);
	assert.equal(attachment.bytes, png.length);
	assert.equal(attachment.sha256, new Bun.CryptoHasher("sha256").update(png).digest("hex"));
	assert.equal(attachment.source, file);
	assert.equal(path.dirname(attachment.path), store);
	assert.ok(path.basename(attachment.path).startsWith(attachment.sha256.slice(0, 16)));
	assert.deepEqual(fs.readFileSync(attachment.path), png, "Pirex keeps its own copy");
	assert.equal(permissions(attachment.path, 0o600), 0o600);
	// The same content again is the same stored file.
	assert.equal(importFile(write("again.png", png), store).sha256, attachment.sha256);
	// The original may go; the copy stays.
	fs.rmSync(file);
	assert.ok(fs.existsSync(attachment.path));
});

test("header sizes of JPEG, GIF and WebP; other files are typed as text, PDF or binary", () => {
	// A JPEG's SOF0 segment after an APP0 segment: 300 wide, 200 high.
	const jpeg = Uint8Array.from([
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x03, 0, 0, 0,
		0, 0, 0, 0, 0, 0,
	]);
	assert.equal(sniffMime(jpeg, "x"), "image/jpeg");
	assert.deepEqual(imageSize(jpeg, "image/jpeg"), { width: 300, height: 200 });
	const gif = Uint8Array.from([...Buffer.from("GIF89a"), 0x0a, 0x00, 0x05, 0x00, 0, 0, 0]);
	assert.deepEqual(imageSize(gif, "image/gif"), { width: 10, height: 5 });
	const webp = Buffer.alloc(30);
	webp.write("RIFF", 0);
	webp.write("WEBPVP8X", 8);
	webp.writeUIntLE(639, 24, 3);
	webp.writeUIntLE(479, 27, 3);
	assert.equal(sniffMime(webp, "x"), "image/webp");
	assert.deepEqual(imageSize(webp, "image/webp"), { width: 640, height: 480 });

	assert.equal(importFile(write("notes.md", "# Notes\nhello\n"), store).mime, "text/markdown");
	assert.equal(importFile(write("notes.md", "# Notes\nhello\n"), store).kind, "file");
	assert.equal(importFile(write("report", "%PDF-1.7\n..."), store).mime, "application/pdf");
	assert.equal(importFile(write("blob.bin", Uint8Array.from([0, 1, 2, 255])), store).mime, "application/octet-stream");
	// A PNG whose header claims more pixels than Pirex decodes is kept as a file, never decoded.
	const huge = redOverBlue(2, 2);
	huge.writeUInt32BE(100_000, 16);
	huge.writeUInt32BE(100_000, 20);
	const big = importFile(write("huge.png", huge), store);
	assert.equal(big.kind, "file");
	assert.equal(big.mime, "image/png");
});

test("boundaries: size, non-regular files, missing files, empty files", () => {
	const oversized = path.join(tmp, "oversized.png");
	fs.writeFileSync(oversized, "");
	fs.truncateSync(oversized, LIMITS.maxBytes + 1);
	assert.throws(
		() => importFile(oversized, store),
		(error: unknown) => error instanceof AttachmentError && /up to 20\.0 MB/.test(error.message),
	);
	assert.throws(() => importFile(tmp, store), /not a regular file/);
	assert.throws(() => importFile(path.join(tmp, "nope.png"), store), /no such file/);
	assert.throws(() => importFile(write("empty.txt", ""), store), /is empty/);
	const fifo = path.join(tmp, "fifo");
	if (makeFifo(fifo))
		assert.throws(() => importFile(fifo, store), /not a regular file/, "a FIFO is refused without blocking");
	// A symlink to a regular file is followed; to a directory, refused.
	if (linkFile(write("target.txt", "target"), path.join(tmp, "link.txt")))
		assert.equal(importFile(path.join(tmp, "link.txt"), store).mime, "text/plain");
	linkDir(tmp, path.join(tmp, "dirlink"));
	assert.throws(() => importFile(path.join(tmp, "dirlink"), store), /not a regular file/);
	assert.throws(() => importBytes(new Uint8Array(LIMITS.maxBytes + 1), store, { name: "big" }), /up to/);
	assert.equal(
		decodeBase64("A".repeat(Math.ceil(LIMITS.maxBytes / 3) * 4 + 8)),
		undefined,
		"oversized base64 is never decoded",
	);
	assert.deepEqual(decodeBase64(Buffer.from("hi").toString("base64")), Buffer.from("hi"));
});

test("names are reduced to safe base names; display text has no control or bidi characters", () => {
	assert.equal(safeName("../../etc/passwd"), "passwd");
	assert.equal(safeName("C:\\Users\\me\\shot.png"), "shot.png");
	assert.equal(safeName("\u001b[31mred\u001b[0m.png"), "[31mred[0m.png");
	assert.equal(safeName(".."), "attachment");
	assert.equal(displaySafe("a\u001b]8;;x\u0007b\u202ec"), "a?]8;;x?b?c");
	const attachment = importBytes(redOverBlue(4, 4), store, { name: "\u001b[2Jevil" });
	assert.equal(attachment.name, "[2Jevil.png", "a nameless image gets its extension; escapes are dropped");
	assert.doesNotMatch(attachmentNotes([attachment]), /\u001b/);
	assert.match(
		attachmentNotes([attachment]),
		/^\[Attachment 1: image "\[2Jevil\.png" \(image\/png, 4x4, \d+ B\) saved at (?:\/|[A-Z]:\\)/,
	);
});

test("paths as people give them: quotes, file:// URLs, ~, escaped spaces; pastes of paths", () => {
	const spaced = write("dir with space/a b.png", redOverBlue(2, 2));
	assert.equal(resolveAttachmentPath(`'${spaced}'`, "/"), spaced);
	assert.equal(resolveAttachmentPath(Bun.pathToFileURL(spaced).href, "/"), spaced);
	// Windows terminals quote a path with spaces; elsewhere they may escape them.
	const pasted = WINDOWS ? `"${spaced}"` : spaced.replace(/ /g, "\\ ");
	assert.equal(resolveAttachmentPath(pasted, "/"), spaced);
	assert.equal(resolveAttachmentPath("~/x", "/"), path.join(os.homedir(), "x"));
	assert.equal(resolveAttachmentPath("rel/x", "/base"), path.resolve("/base/rel/x"));
	if (WINDOWS) {
		assert.deepEqual(shellWords(`a "b c" C:\\d 'f' O'Neil`), ["a", "b c", "C:\\d", "f", "O'Neil"]);
		assert.equal(resolveAttachmentPath("~\\x", "/"), path.join(os.homedir(), "x"));
		assert.equal(pastedPaths("\\\\server\\share\\x.png", tmp), undefined, "a network path is never looked up");
		// The same file through this computer's own administrative share, where that is reachable.
		const share = spaced
			.replaceAll("\\", "/")
			.replace(/^([a-z]):/i, "file:////localhost/$1$")
			.replaceAll(" ", "%20");
		assert.equal(pastedPaths(share, tmp), undefined, "nor one inside a file:// URL");
	} else assert.deepEqual(shellWords(`a "b c" d\\ e 'f'`), ["a", "b c", "d e", "f"]);
	assert.equal(shellWords(`"open`), undefined);

	const other = write("other.txt", "x");
	// As terminals paste dragged files: escaped spaces, several separated by spaces.
	assert.deepEqual(pastedPaths(`${pasted} ${other}`, tmp), [spaced, other]);
	assert.deepEqual(pastedPaths(`'${spaced}'\n`, tmp), [spaced]);
	assert.deepEqual(pastedPaths("./other.txt", tmp), [other]);
	assert.equal(pastedPaths("fix the bug in other.txt", tmp), undefined, "ordinary text is typed, not attached");
	assert.equal(pastedPaths(`${other} /no/such/file`, tmp), undefined);
	assert.equal(pastedPaths(tmp, tmp), undefined, "a directory is not attached");
});

test("delegate: files are copied into the child; under supervised access only workspace and run files may go", async () => {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run = (access: RunManifest["access"]): RunManifest => ({
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "t",
		agent: "claude",
		childAgent: null,
		access,
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	});
	fs.writeFileSync(path.join(workspace, "inside.png"), redOverBlue(4, 4));
	const outside = write("secret.txt", "not for the child");
	const linked = linkFile(outside, path.join(workspace, "sneaky.txt"));
	const stored = importFile("inside.png", path.join(runDir, "attachments"), { cwd: workspace });

	const child = await Effect.runPromise(
		createChild(runDir, run("supervised"), { task: "look", attachments: ["inside.png", stored.path] }),
	);
	assert.deepEqual(
		child.attachments?.map(a => a.name),
		["inside.png", "inside.png"],
		"a stored copy keeps its name",
	);
	assert.ok(
		child.attachments?.every(a => a.path.startsWith(path.join(runDir, "children", child.childId, "attachments"))),
	);
	await assert.rejects(
		() => Effect.runPromise(createChild(runDir, run("supervised"), { task: "x", attachments: [outside] })),
		/outside the workspace/,
	);
	if (linked)
		await assert.rejects(
			() => Effect.runPromise(createChild(runDir, run("supervised"), { task: "x", attachments: ["sneaky.txt"] })),
			/outside the workspace/,
			"symlinks are resolved first",
		);
	await assert.rejects(
		() => Effect.runPromise(createChild(runDir, run("full"), { task: "x", attachments: ["missing.png"] })),
		/no such file/,
	);
	assert.equal(
		(await Effect.runPromise(createChild(runDir, run("full"), { task: "x", attachments: [outside] }))).attachments?.[0]
			?.name,
		"secret.txt",
		"full access may pass any file",
	);
	await assert.rejects(
		() =>
			Effect.runPromise(
				createChild(runDir, run("full"), { task: "x", attachments: Array.from({ length: 11 }, () => "inside.png") }),
			),
		/at most 10/,
	);
});

test("supervised delegate: a name starting with .. is inside the workspace; a missing file is missing, not outside", async () => {
	// tmpdir is reached through a symlink on macOS (/var → /private/var), as many workspaces are.
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-dots-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "t",
		agent: "claude",
		childAgent: null,
		access: "supervised",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	fs.writeFileSync(path.join(workspace, "..notes.png"), redOverBlue(4, 4));
	assert.equal(
		(await Effect.runPromise(createChild(runDir, run, { task: "look", attachments: ["..notes.png"] }))).attachments?.[0]
			?.name,
		"..notes.png",
	);
	await assert.rejects(
		() => Effect.runPromise(createChild(runDir, run, { task: "x", attachments: ["missing.png"] })),
		/no such file/,
	);
	await assert.rejects(
		() => Effect.runPromise(createChild(runDir, run, { task: "x", attachments: ["../elsewhere.png"] })),
		/outside the workspace/,
	);
});
