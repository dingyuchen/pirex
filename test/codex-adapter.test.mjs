// The coding CLI adapter, through its normal interface: a real child process speaking `codex exec --json` JSONL.
// Most cases use the fixture CLI; the last runs the installed Codex itself against a local fake upstream (offline).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodexError, runCodex } from "../src/codex.mjs";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
let workspace;
let logFile;

before(() => {
	workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-adapter-"));
	logFile = path.join(workspace, "..", `${path.basename(workspace)}-codex.jsonl`);
});
after(() => {
	fs.rmSync(workspace, { recursive: true, force: true });
	fs.rmSync(logFile, { force: true });
});

const fixture = (prompt, extra = {}) =>
	runCodex({ prompt, workspace, bin: FIXTURE, env: { FAKE_CODEX_LOG: logFile }, ...extra });

const invocations = () =>
	fs.existsSync(logFile)
		? fs
				.readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];

test("success: parses events, final message, file changes and usage", async () => {
	const events = [];
	const result = await fixture("Add a greeting file", { onEvent: (event) => events.push(event.type) });
	assert.equal(result.exitCode, 0);
	assert.match(result.threadId, /^fake-thread-/);
	assert.equal(result.finalMessage, "Wrote pirex-fixture/add-a-greeting-file.txt");
	assert.equal(result.usage.input_tokens, 42);
	assert.deepEqual(events.slice(0, 2), ["thread.started", "turn.started"]);
	assert.ok(fs.existsSync(path.join(workspace, "pirex-fixture", "add-a-greeting-file.txt")));
	// The prompt goes over stdin, and Pirex adds no permission flags of its own.
	const call = invocations().at(-1);
	assert.equal(call.prompt, "Add a greeting file");
	assert.deepEqual(call.argv, ["exec", "--json", "-C", workspace, "-"]);
	assert.equal(call.workspace, workspace);
});

test("user-supplied CLI arguments pass through unchanged", async () => {
	await fixture("passthrough", { args: ["--sandbox", "read-only", "--profile", "ci"] });
	assert.deepEqual(invocations().at(-1).argv, ["exec", "--json", "-C", workspace, "--sandbox", "read-only", "--profile", "ci", "-"]);
});

test("protocol error: a non-JSON stdout line stops the process", async () => {
	await assert.rejects(fixture("[protocol-error]"), (error) => error instanceof CodexError && error.kind === "protocol");
});

test("protocol error: exit 0 without turn.completed", async () => {
	await assert.rejects(
		fixture("[no-complete]"),
		(error) => error instanceof CodexError && error.kind === "protocol" && /turn\.completed/.test(error.message),
	);
});

test("turn.failed is a turn error carrying Codex's message", async () => {
	await assert.rejects(
		fixture("[fail]"),
		(error) => error.kind === "turn" && /simulated upstream failure/.test(error.message) && error.result.exitCode === 1,
	);
});

test("non-zero exit is an exit error with the code and stderr", async () => {
	await assert.rejects(
		fixture("[exit:7]"),
		(error) => error.kind === "exit" && error.result.exitCode === 7 && /crashing on request/.test(error.result.stderr),
	);
});

test("missing binary is a spawn error", async () => {
	await assert.rejects(
		runCodex({ prompt: "x", workspace, bin: path.join(workspace, "no-such-codex") }),
		(error) => error.kind === "spawn",
	);
});

test("cancellation kills the process group and rejects as cancelled", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const pending = fixture("[hang]", {
		signal: controller.signal,
		killGraceMs: 500,
		onEvent: (event) => {
			if (event.type === "turn.started") controller.abort();
		},
	});
	await assert.rejects(pending, (error) => error.kind === "cancelled");
	assert.ok(Date.now() - started < 5000);
	const pid = invocations().at(-1).pid;
	assert.throws(() => process.kill(pid, 0), /ESRCH/, "the fixture process is gone");
});

const hasCodex = (() => {
	try {
		execFileSync("codex", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

test("real codex CLI, offline: JSONL protocol end to end", { skip: !hasCodex && "codex not installed" }, async () => {
	const upstream = await startFakeResponsesServer();
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-codex-home-"));
	try {
		const result = await runCodex({
			prompt: "Say hello from the adapter test",
			workspace,
			bin: "codex",
			args: upstream.codexArgs,
			env: upstream.codexEnv(home),
		});
		assert.equal(result.exitCode, 0);
		assert.ok(result.threadId);
		assert.match(result.finalMessage, /real codex \(offline upstream\) handled: Say hello from the adapter test/);
		assert.ok(result.usage);
		assert.ok(upstream.requests.length >= 1);
	} finally {
		await upstream.close();
		fs.rmSync(home, { recursive: true, force: true });
	}
});
