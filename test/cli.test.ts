// The CLI entry point itself: output must be complete when the process exits.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { arr, obj } from "@earendil-works/pi-schema";
import { LoggedEventSchema, parseRecord, recordKind, type RunManifest } from "../src/domain.js";
import { writeJsonAtomic } from "../src/fsutil.js";
import { PIREX_COMMAND } from "../src/pane.js";

const [pirex, ...pirexArgs] = PIREX_COMMAND;
/** The part of `inspect --json` this test reads. */
const InspectEvents = recordKind("inspect view", obj({ events: arr(LoggedEventSchema) }, { open: true }));
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-cli-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
	for (let i = 0; i < 6000; i++)
		lines.push(JSON.stringify({ at: new Date().toISOString(), type: "filler", i, padding }));
	lines.push(JSON.stringify({ type: "final-marker" }));
	fs.writeFileSync(path.join(runDir, "events.jsonl"), `${lines.join("\n")}\n`);

	// Run as `bun bin/pirex.ts`, the way `pirex` starts from a checkout: the output still arrives whole.
	const child = spawn(pirex, [...pirexArgs, "inspect", runDir, "--json", "--no-rex"], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const chunks: Buffer[] = [];
	let stderr = "";
	child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
	// A slow reader: take a chunk, pause, then come back for the next one.
	child.stdout.on("data", (chunk: Buffer) => {
		chunks.push(chunk);
		child.stdout.pause();
		setTimeout(() => child.stdout.resume(), 5);
	});
	const code = await new Promise<number | null>(resolve => child.on("close", resolve));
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
		new Promise<{ code: number | null; stdout: string }>(resolve => {
			const child = spawn(pirex, [...pirexArgs, ...args], { env: { ...process.env, PIREX_AGENTS_FILE: agentsFile } });
			let stdout = "";
			child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
			child.on("close", code => resolve({ code, stdout }));
		});
	assert.equal((await run(["agents", "add", "gem", "--env", "A=b", "--", "gemini", "--experimental-acp"])).code, 0);
	const listed = await run(["agents"]);
	assert.equal(listed.code, 0);
	assert.match(listed.stdout, /codex +codex app-server/);
	assert.match(listed.stdout, /claude +Claude Agent SDK/);
	assert.match(listed.stdout, /gem +ACP +gemini --experimental-acp/);
	assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, "utf8")), {
		agents: { gem: { command: "gemini", args: ["--experimental-acp"], env: { A: "b" } } },
	});
	assert.equal((await run(["agents", "remove", "gem"])).code, 0);
	assert.equal((await run(["run", "--agent", "nope", "x"])).code, 2);
});

test("saved-run commands validate their own options and one target before opening a run", () => {
	const usageError = (...args: string[]) => {
		const result = spawnSync(pirex, [...pirexArgs, ...args], { encoding: "utf8" });
		assert.equal(result.status, 2, result.stderr);
		return result.stderr;
	};
	for (const command of ["resume", "inspect", "attach", "cancel"]) {
		assert.ok(usageError(command, "one", "two").startsWith(`pirex: ${command} takes one <run>\n`));
	}
	assert.match(usageError("inspect", "--continue", "missing"), /^pirex: .*--continue/);
	assert.match(usageError("attach", "--child", "id", "missing"), /^pirex: attach is interactive/);
	assert.match(usageError("ordinary", "task"), /^pirex: plain .* is interactive/);
});

test("--help succeeds for every command; --max-worker-launches takes a whole number of at least 1", () => {
	const run = (...args: string[]) => spawnSync(pirex, [...pirexArgs, ...args], { encoding: "utf8" });
	for (const args of [
		["resume", "--help"],
		["cancel", "-h"],
		["agents", "--help"],
		["agents", "-h"],
		["run", "--help"],
		["--help"],
	]) {
		const result = run(...args);
		assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
		assert.match(result.stderr, /^pirex —/m, args.join(" "));
	}
	const state = path.join(tmp, "launches-state");
	for (const value of ["0", "-1", "1.5", "abc", ""]) {
		const result = run("run", "--state-dir", state, `--max-worker-launches=${value}`, "task");
		assert.equal(result.status, 2, `${value}: ${result.stderr}`);
		assert.match(result.stderr, /--max-worker-launches takes a whole number of at least 1/);
	}
	assert.equal(fs.existsSync(state), false, "nothing was created");
});

test("list searches saved tasks newest first without starting Rex or an agent", async () => {
	const { execFileSync } = await import("node:child_process");
	const list = (...args: string[]) =>
		execFileSync(pirex, [...pirexArgs, "list", "--state-dir", tmp, ...args], { encoding: "utf8" });
	assert.deepEqual(JSON.parse(list("--json")), []);
	for (const id of ["a", "b"]) {
		const run: RunManifest = {
			version: 2,
			runId: id,
			createdAt: id === "a" ? "2025-01-01" : "2026-01-01",
			workspace: tmp,
			task: "Test " + id,
			agent: "codex",
			childAgent: null,
			access: "full",
			rex: { sessionId: "unused", created: false },
			maxWorkerLaunches: null,
			keepWorkerPanes: false,
		};
		writeJsonAtomic(path.join(tmp, "runs", id, "run.json"), run);
	}
	assert.deepEqual(
		JSON.parse(list("test", "--json")).map((r: RunManifest) => r.runId),
		["b", "a"],
	);
	assert.match(list("test A"), /^a +open +codex +Test a\n$/);
});

// ── pirex doctor ───────────────────────────────────────────────────────────────────────────────────────────────────

type DoctorCheck = { name: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };

/** A stand-in CLI: a shell script that prints what each first argument asks for. */
function fakeCli(dir: string, name: string, cases: Record<string, string>): string {
	const file = path.join(dir, name);
	const arms = Object.entries(cases)
		.map(([arg, body]) => `  ${arg}) ${body} ;;`)
		.join("\n");
	fs.writeFileSync(file, `#!/bin/sh\ncase "$1" in\n${arms}\n  *) exit 64 ;;\nesac\n`, { mode: 0o755 });
	return file;
}

/** Fakes for Rex, Codex and Claude Code that pass, and an empty agents file, in a fresh directory. */
function doctorSetup(name: string): { dir: string; env: NodeJS.ProcessEnv } {
	const dir = path.join(tmp, name);
	fs.mkdirSync(dir, { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PIREX_REX_BIN: fakeCli(dir, "rex", { server: `echo '{"rex_version": "1.0.1", "endpoint": "unix:///fake.sock"}'` }),
		PIREX_CODEX_BIN: fakeCli(dir, "codex", {
			"--version": "echo 'codex-cli 0.177.1'",
			login: "echo 'Logged in using ChatGPT'",
		}),
		PIREX_CLAUDE_BIN: fakeCli(dir, "claude", {
			"--version": "echo '2.1.346 (Claude Code)'",
			auth: `echo '{"loggedIn": true, "authMethod": "claude.ai"}'`,
		}),
		PIREX_AGENTS_FILE: path.join(dir, "agents.json"),
	};
	delete env["PIREX_AGENT"];
	delete env["PIREX_IMAGE_PROTOCOL"];
	return { dir, env };
}

function runDoctor(
	env: NodeJS.ProcessEnv,
	args: string[],
): Promise<{ code: number | null; stdout: string; checks: DoctorCheck[] }> {
	return new Promise((resolve, reject) => {
		const child = spawn(pirex, [...pirexArgs, "doctor", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", reject);
		child.on("close", code => {
			try {
				const json = args.includes("--json");
				if (json) assert.ok(stdout, `no output; stderr: ${stderr}`);
				const checks = json ? (JSON.parse(stdout) as { checks: DoctorCheck[] }).checks : [];
				resolve({ code, stdout, checks });
			} catch (error) {
				reject(error);
			}
		});
	});
}

const named = (checks: DoctorCheck[], name: string): DoctorCheck => {
	const found = checks.find(c => c.name === name);
	assert.ok(found, `no ${name} check in ${JSON.stringify(checks)}`);
	return found;
};

test("`pirex doctor` passes when everything is in place, and starts each registered ACP agent", async () => {
	const { dir, env } = doctorSetup("doctor-ok");
	const fakeAcp = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
	fs.writeFileSync(
		path.join(dir, "agents.json"),
		JSON.stringify({ agents: { fake: { command: process.execPath, args: [fakeAcp] } } }),
	);
	const workspace = path.join(dir, "ws");
	fs.mkdirSync(workspace);
	const { code, checks } = await runDoctor(env, ["--json", "--workspace", workspace]);
	assert.equal(code, 0, JSON.stringify(checks, null, 2));
	assert.deepEqual(
		checks.filter(c => c.status !== "ok"),
		[],
	);
	assert.match(named(checks, "rex server").detail, /Rex 1\.0\.1 at unix:\/\/\/fake\.sock/);
	assert.match(named(checks, "codex").detail, /^0\.177\.1$/);
	assert.match(named(checks, "claude login").detail, /signed in \(claude\.ai\)/);
	assert.match(named(checks, "acp fake").detail, /initialize answered/);
	assert.match(named(checks, "git").detail, /not in a git repository/);
	assert.match(named(checks, "opentui").detail, /loaded/);

	// The text report: a line per check, and the summary.
	const text = await runDoctor(env, ["--workspace", workspace]);
	assert.equal(text.code, 0);
	assert.match(text.stdout, /^✓ runtime +Bun /m);
	assert.match(text.stdout, /^✓ acp fake +/m);
	assert.match(text.stdout, /Everything Pirex needs is in place\n$/);
});

test("`pirex doctor` fails without `rex`, and says how to fix it", async () => {
	const { dir, env } = doctorSetup("doctor-no-rex");
	env["PIREX_REX_BIN"] = path.join(dir, "missing-rex");
	const { code, checks } = await runDoctor(env, ["--json", "--workspace", dir]);
	assert.equal(code, 1);
	const rex = named(checks, "rex");
	assert.equal(rex.status, "fail");
	assert.match(rex.detail, /missing-rex not found \(PIREX_REX_BIN\)/);
	assert.match(rex.fix ?? "", /PIREX_REX_BIN/);
	assert.equal(
		checks.find(c => c.name === "rex server"),
		undefined,
	);

	const text = await runDoctor(env, ["--workspace", dir]);
	assert.equal(text.code, 1);
	assert.match(text.stdout, /^✗ rex +.*missing-rex not found/m);
	assert.match(text.stdout, /^ +fix: install Rex/m);
	assert.match(text.stdout, /^1 problem, 0 warnings\n$/m);
});

test("`pirex doctor` fails when the Rex server is unreachable", async () => {
	const { dir, env } = doctorSetup("doctor-rex-down");
	env["PIREX_REX_BIN"] = fakeCli(dir, "rex", { server: "echo 'Error: cannot connect to the Rex server' >&2; exit 1" });
	const { code, checks } = await runDoctor(env, ["--json", "--workspace", dir]);
	assert.equal(code, 1);
	assert.equal(named(checks, "rex").status, "ok");
	const server = named(checks, "rex server");
	assert.equal(server.status, "fail");
	assert.match(server.detail, /not reachable: Error: cannot connect to the Rex server/);
	assert.match(server.fix ?? "", /rex server start/);
});

test("`pirex doctor` fails for a registered ACP agent that exits, hangs, or is missing", async () => {
	const { dir, env } = doctorSetup("doctor-acp");
	const agents = {
		exits: { command: process.execPath, args: ["-e", "console.error('boom: no config'); process.exit(3)"] },
		hangs: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
		missing: { command: path.join(dir, "no-such-agent"), args: [] },
	};
	fs.writeFileSync(path.join(dir, "agents.json"), JSON.stringify({ agents }));
	const started = Date.now();
	const { code, checks } = await runDoctor(env, ["--json", "--workspace", dir, "--timeout", "1"]);
	assert.equal(code, 1);
	assert.ok(Date.now() - started < 8000, "the hanging agent is given up on");
	const exits = named(checks, "acp exits");
	assert.equal(exits.status, "fail");
	assert.match(exits.detail, /exited \(code 3\).*boom: no config/);
	assert.match(exits.fix ?? "", /pirex agents remove exits/);
	assert.equal(named(checks, "acp hangs").status, "fail");
	assert.match(named(checks, "acp hangs").detail, /no answer to initialize within 1s/);
	assert.equal(named(checks, "acp missing").status, "fail");
	assert.match(named(checks, "acp missing").detail, /no-such-agent not found/);
	// Everything else still passes.
	assert.deepEqual(
		checks.filter(c => c.status !== "ok" && !c.name.startsWith("acp ")),
		[],
	);
});

test("`pirex doctor` fails only for the default agent's sign-in, and warns about a state directory git would commit", async () => {
	const { dir, env } = doctorSetup("doctor-signed-out");
	env["PIREX_CLAUDE_BIN"] = fakeCli(dir, "claude", {
		"--version": "echo '2.1.346 (Claude Code)'",
		auth: `echo '{"loggedIn": false}'; exit 1`,
	});
	env["PIREX_CODEX_BIN"] = fakeCli(dir, "codex", {
		"--version": "echo 'codex-cli 0.100.0'",
		login: "echo 'Not logged in' >&2; exit 1",
	});
	const workspace = path.join(dir, "repo");
	fs.mkdirSync(workspace);
	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["init", "-q", workspace]);

	// Codex is the default (it is installed): its sign-in fails; Claude's only warns.
	let { code, checks } = await runDoctor(env, ["--json", "--workspace", workspace]);
	assert.equal(code, 1);
	assert.equal(named(checks, "default agent").detail, "codex");
	assert.equal(named(checks, "codex login").status, "fail");
	assert.match(named(checks, "codex login").detail, /Not logged in/);
	assert.equal(named(checks, "codex").status, "warn");
	assert.match(named(checks, "codex").detail, /0\.100\.0, older than tested/);
	assert.equal(named(checks, "claude login").status, "warn");
	assert.equal(named(checks, "git").status, "warn");
	assert.match(named(checks, "git").detail, /^\.pirex\/ is not ignored/);

	// With Claude as the default and .pirex/ excluded: Claude's sign-in fails, Codex's warns, git passes.
	fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "/.pirex/\n");
	({ code, checks } = await runDoctor({ ...env, PIREX_AGENT: "claude" }, ["--json", "--workspace", workspace]));
	assert.equal(code, 1);
	assert.equal(named(checks, "claude login").status, "fail");
	assert.match(named(checks, "claude login").fix ?? "", /\/login/);
	assert.equal(named(checks, "codex login").status, "warn");
	assert.equal(named(checks, "git").status, "ok");
});

test("the version Pirex reports to agents is package.json's", async () => {
	const { VERSION } = await import("../src/version.js");
	const pkg: unknown = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
	assert.equal(VERSION, typeof pkg === "object" && pkg !== null && "version" in pkg ? pkg.version : undefined);
});
