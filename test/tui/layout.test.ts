import { Effect } from "effect";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { agentLabel, attachmentKey, clock, foldedByDefault, gutter, originOf, speakerOf } from "@/tui/layout.ts";
import { deliveryText, parseDelivery } from "@/parent.ts";
import type { Attachment, ChildResult, TranscriptEntry } from "@/domain.ts";
import { resumeCommand, resumeSequence } from "@/resume.ts";
import { PIREX_COMMAND } from "@/pane.ts";
import { COLORS } from "@/tui/style.ts";
import { removeDir, WINDOWS } from "../fixtures/platform.ts";

const at = "2026-11-02T04:05:00Z";
const child = {
	childId: "c-1",
	agent: "codex",
	model: null,
	finishedAt: at,
	launch: 1,
	status: "done",
	answer: "yes\nline two",
	interrupted: false,
	reason: null,
} satisfies ChildResult;
const image: Attachment = {
	name: "a.png",
	path: "/a.png",
	sha256: "abc",
	kind: "image",
	mime: "image/png",
	bytes: 123,
	source: "clipboard",
};

test("terminal palette, geometry, local timestamps and speaker identities", () => {
	assert.equal(COLORS.text.intent, "default");
	assert.equal(COLORS.magenta.intent, "indexed");
	assert.deepEqual([50, 59, 60, 80, 99, 100].map(gutter), [2, 2, 6, 6, 6, 12]);
	assert.equal(clock(at), new Date(at).toTimeString().slice(0, 5));
	assert.equal(agentLabel("claude:opus"), "claude");
	assert.equal(agentLabel("codex"), "codex");
	const expected = {
		task: "you",
		user: "you",
		steer: "you",
		pirex: "pirex",
		tool: "agent",
		"tool-done": "agent",
		media: "agent",
		message: "agent",
		reasoning: "agent",
		busy: "hidden",
		idle: "hidden",
		notice: "system",
		handoff: "system",
	} satisfies Record<TranscriptEntry["kind"], string>;
	for (const kind of Object.keys(expected) as TranscriptEntry["kind"][]) {
		for (const child of [true, false])
			assert.equal(speakerOf({ kind, at }, { child }), child && kind === "task" ? "parent" : expected[kind]);
	}
	assert.equal(speakerOf({ at, kind: "idle", status: "failed" }, { child: true }), "system");
	assert.equal(speakerOf({ at, kind: "pirex", from: "c-1" }, { child: false }), "child");
	assert.equal(attachmentKey(image), "abc\0a.png");
	assert.equal(originOf(image, { kind: "user", at }), "pasted");
	assert.equal(foldedByDefault({ kind: "media", at }), false);
	assert.equal(foldedByDefault({ kind: "media", id: "id", at }), true);
});

test("legacy child deliveries recover status, interruption, images and full answer", async () => {
	for (const result of [
		child,
		{ ...child, status: "failed", reason: "bad input", answer: "" } as const,
		{ ...child, interrupted: true, attachments: [image] },
		{ childId: "c-1", status: "worker_missing", reason: "lost" } as const,
	]) {
		const text = await Effect.runPromise(deliveryText("test\n this", "codex", "c-1", result));
		const parsed = parseDelivery(text);
		assert.equal(parsed?.summary, "test this");
		assert.equal(
			parsed?.status,
			result.status === "done"
				? "finished"
				: result.status === "failed"
					? "ended failed (bad input)"
					: "worker missing: lost",
		);
		assert.equal(parsed?.answer, "answer" in result ? result.answer : "");
		assert.equal(Boolean(parsed?.warning), "interrupted" in result && result.interrupted);
		assert.equal(speakerOf({ kind: "pirex", at, text }, { child: false }), "child");
		assert.equal(originOf(image, { kind: "pirex", at, text }), "from c-1");
	}
	assert.equal(parseDelivery("[Pirex] Continue"), undefined);
});

test("OSC 7577 authenticates parent, child and clear reports without disclosing the token", () => {
	const token = "a".repeat(32);
	for (const childId of ["", "c-1"]) {
		const target = { cwd: "/tmp/a b", runDir: path.resolve("/tmp/r:1"), childId };
		const argv = [...resumeCommand(), "attach", target.runDir, ...(childId ? ["--child", childId] : [])];
		const body =
			"pid=42:time=100:argv=" + argv.map(a => Buffer.from(a).toString("base64")).join(",") + ":cwd=L3RtcC9hIGI=";
		const mac = new Bun.CryptoHasher("sha256").update(body + ":" + token).digest("hex");
		assert.equal(resumeSequence(token, 42, 100, target), "\x1b]7577;" + body + ":mac=" + mac + "\x1b\\");
		assert.equal(resumeSequence(token, 42, 100, { ...target, cwd: "/bad\n" }), "");
	}
	assert.equal(resumeSequence("bad", 42, 100), "");
	assert.match(resumeSequence(token, 42, 100), /:clear=1:mac=[0-9a-f]{64}/);
});

test("OSC 7577 reports the pirex link on PATH only when it is this installation", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-link-"));
	const link = path.join(dir, WINDOWS ? "pirex.cmd" : "pirex");
	const before = process.env["PATH"];
	try {
		process.env["PATH"] = dir;
		assert.deepEqual(resumeCommand(), PIREX_COMMAND, "no pirex on PATH");
		fs.writeFileSync(link, "#!/bin/sh\n", { mode: 0o755 });
		assert.deepEqual(resumeCommand(), PIREX_COMMAND, "another pirex");
		fs.rmSync(link);
		if (WINDOWS) {
			const linked = Bun.spawnSync([process.execPath, "scripts/link-windows.ts"], {
				cwd: path.resolve(import.meta.dir, "../.."),
				env: { ...process.env, PATH: before, BUN_INSTALL_BIN: dir },
			});
			assert.equal(linked.exitCode, 0, linked.stderr.toString());
		} else {
			fs.symlinkSync(PIREX_COMMAND.at(-1)!, link);
			// The link starts Pirex as `bun <link>`, which Rex needs, without running the workspace's Bun configuration.
			assert.match(fs.readFileSync(link, "utf8"), /^#!.* bun\n/);
		}
		// Rex cannot start a `.cmd` when a path has a space, so on Windows the record has the command that one runs.
		assert.deepEqual(resumeCommand(), WINDOWS ? PIREX_COMMAND : [link]);
		fs.writeFileSync(path.join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
		fs.writeFileSync(path.join(dir, "preload.ts"), 'console.log("workspace preload");\n');
		const help = Bun.spawnSync([link, "--help"], { cwd: dir, env: { ...process.env, PATH: before } });
		assert.equal(help.exitCode, 0, help.stderr.toString());
		const output = help.stdout.toString() + help.stderr.toString();
		assert.match(output, /pirex attach/);
		assert.doesNotMatch(output, /workspace preload/);
	} finally {
		process.env["PATH"] = before;
		await removeDir(dir);
	}
});
