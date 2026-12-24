import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { mediaSince, readTranscript } from "@/transcript.ts";
import type { Attachment, TranscriptEntry } from "@/domain.ts";
import { WINDOWS } from "./fixtures/platform.ts";

test("strict transcript reads tolerate missing files and damaged lines but report I/O errors", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-transcript-"));
	try {
		const file = path.join(dir, "transcript.jsonl");
		assert.deepEqual(readTranscript(file, { strict: true }), []);
		const busy = { kind: "busy", at: "2026-01-01T00:00:00Z" };
		const idle = { ...busy, kind: "idle" };
		fs.writeFileSync(file, [JSON.stringify(busy), "{", "{}", "", JSON.stringify(idle)].join("\n"));
		assert.deepEqual(readTranscript(file, { strict: true }), [busy, idle]);
		// Windows reports a path below a file as missing.
		const invalid = WINDOWS ? dir : path.join(file, "child");
		assert.deepEqual(readTranscript(invalid), []);
		assert.throws(() => readTranscript(invalid, { strict: true }), { code: WINDOWS ? /^E/ : "ENOTDIR" });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("mediaSince limits agent images after the offset and preserves their order", () => {
	const image = (name: string): Attachment => ({
		kind: "image",
		name,
		path: "/" + name,
		mime: "image/png",
		bytes: 1,
		sha256: "",
	});
	const at = "2026-01-01T00:00:00Z";
	const entries: TranscriptEntry[] = [
		{ at, kind: "media", attachments: [image("old")] },
		{ at, kind: "media", attachments: [image("a"), image("b")] },
		{ at, kind: "user", attachments: [image("user")] },
		{ at, kind: "media", attachments: [image("c")] },
	];
	assert.deepEqual(mediaSince(entries, 1, 4), [image("a"), image("b"), image("c")]);
	assert.deepEqual(mediaSince(entries, 0, 2), [image("b"), image("c")]);
	assert.deepEqual(mediaSince(entries, 0, 0), []);
});
