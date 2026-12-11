// The coding CLI adapter, through its normal interface: a real child process speaking `codex exec --json` JSONL.
// Most cases use the fixture CLI; the last runs the installed Codex itself against a local fake upstream (offline).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodexError, runCodex } from "../src/codex.mjs";
import { ensureCodexGroupGone, groupExists } from "../src/procgroup.mjs";
import { startFakeResponsesServer } from "./fixtures/fake-responses-server.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const OWNER = fileURLToPath(new URL("./fixtures/codex-owner.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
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

test("cancellation waits for a same-group descendant that ignores SIGTERM and closed its stdio", async () => {
	const controller = new AbortController();
	let pgid;
	const pending = fixture("[descendant] [hang]", {
		signal: controller.signal,
		killGraceMs: 500,
		onSpawn: (info) => (pgid = info.pgid),
		onEvent: (event) => {
			if (event.type === "turn.started") controller.abort();
		},
	});
	await assert.rejects(pending, (error) => error.kind === "cancelled");
	const { pid, descendantPid } = invocations().at(-1);
	assert.ok(descendantPid, "the fixture started its descendant");
	// Checked right when the call settles: nothing of the call may still run.
	assert.equal(alive(pid), false, "the Codex process is gone");
	assert.equal(alive(descendantPid), false, "the SIGTERM-ignoring descendant is gone");
	assert.equal(groupExists(pgid), false, "the process group is empty");
});

test("a successful call settles only after leftover descendants are gone", async () => {
	let pgid;
	const result = await fixture("[descendant] leave a helper behind", { killGraceMs: 300, onSpawn: (info) => (pgid = info.pgid) });
	assert.equal(result.exitCode, 0);
	assert.equal(alive(invocations().at(-1).descendantPid), false);
	assert.equal(groupExists(pgid), false);
});

test("the Codex group dies with its owner, and the write it was waiting to make never happens", async () => {
	const owner = spawn(process.execPath, [OWNER, workspace, FIXTURE, logFile, "write late [slow:1500]", "500"], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise((resolve) => owner.stdout.on("data", (chunk) => String(chunk).includes("ready") && resolve()));
	const { pid } = invocations().at(-1);
	owner.kill("SIGKILL");
	const deadline = Date.now() + 3000;
	while (alive(pid) && Date.now() < deadline) await sleep(50);
	assert.equal(alive(pid), false, "Codex was stopped after its owner died");
	await sleep(1800); // past the moment the fixture would have written
	assert.equal(fs.existsSync(path.join(workspace, "pirex-fixture", "write-late.txt")), false);
});

test("recovery kills a recorded group whose owner died, and only that group", async () => {
	// A group record left by a dead owner, for a group whose reaper is still running: recovery kills it at once.
	const record = path.join(workspace, "..", `${path.basename(workspace)}-codex-group.json`);
	let info;
	let started;
	const ready = new Promise((resolve) => (started = resolve));
	const pending = fixture("[hang]", {
		killGraceMs: 60_000,
		onSpawn: (spawned) => {
			info = spawned;
			fs.writeFileSync(record, JSON.stringify({ token: spawned.token, pgid: spawned.pgid }));
		},
		onEvent: (event) => event.type === "turn.started" && started(),
	}).then(
		() => "resolved",
		(error) => error,
	);
	await ready;
	const startedAt = Date.now();
	const outcome = await ensureCodexGroupGone(record);
	assert.equal(outcome.state, "killed");
	assert.ok(Date.now() - startedAt < 5000, "did not wait for the 60 s grace");
	assert.equal(groupExists(info.pgid), false);
	assert.equal(fs.existsSync(record), false, "the record is removed once the group is gone");
	assert.equal((await pending).kind, "exit", "the call ended because its group was killed");
	// A record whose token does not match the group's leader is never acted on.
	const ownPgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
	fs.writeFileSync(record, JSON.stringify({ token: "pirex-codex-not-this-one", pgid: ownPgid }));
	const foreign = await ensureCodexGroupGone(record, { timeoutMs: 300 });
	assert.equal(foreign.state, "unverified");
	assert.ok(alive(process.pid));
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
