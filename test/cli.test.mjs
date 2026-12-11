// The CLI entry point itself: output must be complete when the process exits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../src/fsutil.mjs";

const PIREX = fileURLToPath(new URL("../bin/pirex.mjs", import.meta.url));
let tmp;
before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-cli-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("a multi-megabyte `inspect --json` reaches a slow reader whole, and the exit code is kept", async () => {
	const runDir = path.join(tmp, "big-run");
	fs.mkdirSync(runDir, { recursive: true });
	writeJsonAtomic(path.join(runDir, "run.json"), {
		version: 1,
		runId: "rbig",
		workspace: tmp,
		rex: { sessionId: "unused" },
		parentModel: { provider: "pirex-offline", modelId: "planner" },
	});
	const padding = "x".repeat(1000);
	const lines = [];
	for (let i = 0; i < 6000; i++) lines.push(JSON.stringify({ at: new Date().toISOString(), type: "filler", i, padding }));
	lines.push(JSON.stringify({ type: "final-marker" }));
	fs.writeFileSync(path.join(runDir, "events.jsonl"), `${lines.join("\n")}\n`);

	const child = spawn(process.execPath, [PIREX, "inspect", runDir, "--json", "--no-rex"], { stdio: ["ignore", "pipe", "pipe"] });
	const chunks = [];
	let stderr = "";
	child.stderr.on("data", (d) => (stderr += d));
	// A slow reader: take a chunk, pause, then come back for the next one.
	child.stdout.on("data", (chunk) => {
		chunks.push(chunk);
		child.stdout.pause();
		setTimeout(() => child.stdout.resume(), 5);
	});
	const code = await new Promise((resolve) => child.on("close", resolve));
	const text = Buffer.concat(chunks).toString("utf8");
	assert.equal(code, 0, stderr);
	assert.ok(text.length > 4 * 1024 * 1024, `got ${text.length} bytes`);
	const view = JSON.parse(text);
	assert.equal(view.events.length, 6001);
	assert.equal(view.events.at(-1).type, "final-marker");
});
