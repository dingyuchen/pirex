// The CLI entry point itself: output must be complete when the process exits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { arr, obj } from "@earendil-works/pi-schema";
import { LoggedEventSchema, parseRecord, recordKind, type RunManifest } from "../src/domain.js";
import { writeJsonAtomic } from "../src/fsutil.js";

const PIREX = fileURLToPath(new URL("../bin/pirex.js", import.meta.url));
/** The part of `inspect --json` this test reads. */
const InspectEvents = recordKind("inspect view", obj({ events: arr(LoggedEventSchema) }, { open: true }));
let tmp = "";
before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-cli-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("a multi-megabyte `inspect --json` reaches a slow reader whole, and the exit code is kept", async () => {
	const runDir = path.join(tmp, "big-run");
	fs.mkdirSync(runDir, { recursive: true });
	const run: RunManifest = {
		version: 2,
		runId: "rbig",
		createdAt: new Date().toISOString(),
		workspace: tmp,
		task: "a large run",
		agent: "codex",
		childAgent: null,
		access: "full",
		rex: { sessionId: "unused", created: false },
		maxWorkerLaunches: null,
		keepWorkerPanes: false,
	};
	writeJsonAtomic(path.join(runDir, "run.json"), run);
	const padding = "x".repeat(1000);
	const lines: string[] = [];
	for (let i = 0; i < 6000; i++) lines.push(JSON.stringify({ at: new Date().toISOString(), type: "filler", i, padding }));
	lines.push(JSON.stringify({ type: "final-marker" }));
	fs.writeFileSync(path.join(runDir, "events.jsonl"), `${lines.join("\n")}\n`);

	// Started without --experimental-ffi: the entry point runs itself again with it, and the output still arrives whole.
	const child = spawn(process.execPath, [PIREX, "inspect", runDir, "--json", "--no-rex"], { stdio: ["ignore", "pipe", "pipe"] });
	const chunks: Buffer[] = [];
	let stderr = "";
	child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
	// A slow reader: take a chunk, pause, then come back for the next one.
	child.stdout.on("data", (chunk: Buffer) => {
		chunks.push(chunk);
		child.stdout.pause();
		setTimeout(() => child.stdout.resume(), 5);
	});
	const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
	const text = Buffer.concat(chunks).toString("utf8");
	assert.equal(code, 0, stderr);
	assert.ok(text.length > 4 * 1024 * 1024, `got ${text.length} bytes`);
	const view = parseRecord(InspectEvents, JSON.parse(text), "inspect --json output");
	assert.equal(view.events.length, 6001);
	assert.equal(view.events.at(-1)?.type, "final-marker");
});

test("`pirex agents` lists the built-in agents and registered ACP agents", async () => {
	const agentsFile = path.join(tmp, "agents.json");
	const run = (args: string[]) =>
		new Promise<{ code: number | null; stdout: string }>((resolve) => {
			const child = spawn(process.execPath, [PIREX, ...args], { env: { ...process.env, PIREX_AGENTS_FILE: agentsFile } });
			let stdout = "";
			child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
			child.on("close", (code) => resolve({ code, stdout }));
		});
	assert.equal((await run(["agents", "add", "gem", "--env", "A=b", "--", "gemini", "--experimental-acp"])).code, 0);
	const listed = await run(["agents"]);
	assert.equal(listed.code, 0);
	assert.match(listed.stdout, /codex +codex app-server/);
	assert.match(listed.stdout, /claude +Claude Agent SDK/);
	assert.match(listed.stdout, /gem +ACP +gemini --experimental-acp/);
	assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, "utf8")), { agents: { gem: { command: "gemini", args: ["--experimental-acp"], env: { A: "b" } } } });
	assert.equal((await run(["agents", "remove", "gem"])).code, 0);
	assert.equal((await run(["run", "--agent", "nope", "x"])).code, 2);
});

test("list searches saved tasks newest first without starting Rex or an agent", async () => {
	const { execFileSync } = await import("node:child_process");
	const list = (...args: string[]) => execFileSync(PIREX, ["list", "--state-dir", tmp, ...args], { encoding: "utf8" });
	assert.deepEqual(JSON.parse(list("--json")), []);
	for (const id of ["a", "b"]) {
		const run: RunManifest = {
			version: 2, runId: id, createdAt: id === "a" ? "2025-01-01" : "2026-01-01", workspace: tmp,
			task: "Test " + id, agent: "codex", childAgent: null, access: "full",
			rex: { sessionId: "unused", created: false }, maxWorkerLaunches: null, keepWorkerPanes: false,
		};
		writeJsonAtomic(path.join(tmp, "runs", id, "run.json"), run);
	}
	assert.deepEqual(JSON.parse(list("test", "--json")).map((r: RunManifest) => r.runId), ["b", "a"]);
	assert.match(list("test A"), /^a +open +codex +Test a\n$/);
});
