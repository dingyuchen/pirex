// The CLI entry point itself: output must be complete when the process exits.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { arr, obj } from "@earendil-works/pi-schema";
import { LoggedEventSchema, parseRecord, recordKind, type RunManifest } from "@/domain.ts";
import { writeJsonAtomic } from "@/fsutil.ts";
import { PIREX_COMMAND } from "@/pane.ts";
import { removeDir, writeScript } from "./fixtures/platform.ts";

const [pirex, ...pirexArgs] = PIREX_COMMAND;
/** The part of `inspect --json` this test reads. */
const InspectEvents = recordKind("inspect view", obj({ events: arr(LoggedEventSchema) }, { open: true }));
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-cli-"));
});
afterAll(() => removeDir(tmp));

test("a multi-megabyte `inspect --json` reaches a slow reader whole, and the exit code is kept", async () => {
	const runDir = path.join(tmp, "big-run");
	fs.mkdirSync(runDir, { recursive: true });
	const run: RunManifest = {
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
	const child = Bun.spawn([pirex, ...pirexArgs, "inspect", runDir, "--json", "--no-rex"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const chunks: Uint8Array[] = [];
	const stderrPromise = new Response(child.stderr).text();
	// A slow reader: take a chunk, pause, then come back for the next one.
	const reader = child.stdout.getReader();
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
		await Bun.sleep(5);
	}
	const [code, stderr] = await Promise.all([child.exited, stderrPromise]);
	const text = Buffer.concat(chunks).toString("utf8");
	assert.equal(code, 0, stderr);
	assert.ok(text.length > 4 * 1024 * 1024, `got ${text.length} bytes`);
	const view = parseRecord(InspectEvents, JSON.parse(text), "inspect --json output");
	assert.equal(view.events.length, 6001);
	assert.equal(view.events.at(-1)?.type, "final-marker");
});

test("`pirex agents` lists the built-in agents and registered ACP agents", async () => {
	const agentsFile = path.join(tmp, "agents.json");
	const run = async (args: string[]) => {
		const child = Bun.spawn([pirex, ...pirexArgs, ...args], {
			env: { ...process.env, PIREX_AGENTS_FILE: agentsFile },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { code, stdout };
	};
	assert.equal((await run(["agents", "add", "gem", "--env", "A=b", "--", "gemini", "--experimental-acp"])).code, 0);
	const listed = await run(["agents"]);
	assert.equal(listed.code, 0);
	assert.match(listed.stdout, /codex +codex app-server/);
	assert.match(listed.stdout, /claude +Claude Agent SDK/);
	assert.match(listed.stdout, /opencode +OpenCode API/);
	assert.match(listed.stdout, /gem +ACP +gemini --experimental-acp/);
	assert.deepEqual(await Bun.file(agentsFile).json(), {
		agents: { gem: { command: "gemini", args: ["--experimental-acp"], env: { A: "b" } } },
	});
	assert.equal((await run(["agents", "remove", "gem"])).code, 0);
	assert.equal((await run(["run", "--agent", "nope", "x"])).code, 2);
});

function runUsage(args: string[], env = process.env) {
	return Bun.spawnSync([pirex, ...pirexArgs, ...args], {
		// Bun's parallel test workers can inherit FORCE_COLOR=1 even when the CLI's stderr is piped.
		env: { ...env, FORCE_COLOR: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
}

test("usage and help are captured as plain text even in a color-forcing test worker", () => {
	const env = { ...process.env, FORCE_COLOR: "1" };
	const help = runUsage(["resume", "--help"], env);
	const usage = runUsage(["resume", "one", "two"], env);
	assert.equal(help.exitCode, 0);
	assert.equal(usage.exitCode, 2);
	assert.ok(help.stderr.toString().startsWith("pirex —"));
	assert.equal(usage.stderr.toString(), `pirex: resume takes one <run>\n\n${help.stderr.toString()}`);
});

test("plain `pirex` without a terminal shows the usage", () => {
	const help = runUsage(["--help"]);
	const plain = runUsage([]);
	assert.equal(plain.exitCode, 2);
	assert.equal(plain.stderr.toString(), help.stderr.toString());
});

test("saved-run commands validate their own options and one target before opening a run", () => {
	const usageError = (...args: string[]) => {
		const result = runUsage(args);
		const stderr = result.stderr.toString();
		assert.equal(result.exitCode, 2, stderr);
		return stderr;
	};
	for (const command of ["resume", "inspect", "attach", "cancel"]) {
		assert.ok(usageError(command, "one", "two").startsWith(`pirex: ${command} takes one <run>\n`));
	}
	assert.match(usageError("inspect", "--continue", "missing"), /^pirex: .*--continue/);
	assert.match(usageError("attach", "--child", "id", "missing"), /^pirex: attach is interactive/);
	assert.match(usageError("ordinary", "task"), /^pirex: plain .* is interactive/);
});

test("--help succeeds for every command; --max-worker-launches takes a whole number of at least 1", () => {
	for (const args of [
		["resume", "--help"],
		["cancel", "-h"],
		["agents", "--help"],
		["agents", "-h"],
		["run", "--help"],
		["--help"],
	]) {
		const result = runUsage(args);
		const stderr = result.stderr.toString();
		assert.equal(result.exitCode, 0, `${args.join(" ")}: ${stderr}`);
		assert.match(stderr, /^pirex —/m, args.join(" "));
	}
	const state = path.join(tmp, "launches-state");
	for (const value of ["0", "-1", "1.5", "abc", ""]) {
		const result = runUsage(["run", "--state-dir", state, `--max-worker-launches=${value}`, "task"]);
		const stderr = result.stderr.toString();
		assert.equal(result.exitCode, 2, `${value}: ${stderr}`);
		assert.match(stderr, /--max-worker-launches takes a whole number of at least 1/);
	}
	assert.equal(fs.existsSync(state), false, "nothing was created");
});

test("list searches saved tasks newest first without starting Rex or an agent", () => {
	const list = (...args: string[]) => {
		const result = Bun.spawnSync([pirex, ...pirexArgs, "list", "--state-dir", tmp, ...args], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== 0) throw new Error(`pirex list failed: ${result.stderr.toString()}`);
		return result.stdout.toString();
	};
	assert.deepEqual(JSON.parse(list("--json")), []);
	for (const id of ["a", "b"]) {
		const run: RunManifest = {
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
	const arms = Object.entries(cases)
		.map(([arg, body]) => `  ${arg}) ${body} ;;`)
		.join("\n");
	return writeScript(path.join(dir, name), `#!/bin/sh\ncase "$1" in\n${arms}\n  *) exit 64 ;;\nesac\n`);
}

/** Fakes for Rex, Codex and Claude Code that pass, and an empty agents file, in a fresh directory. */
function doctorSetup(name: string): { dir: string; env: NodeJS.ProcessEnv } {
	const dir = path.join(tmp, name);
	fs.mkdirSync(dir, { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PIREX_REX_BIN: fakeCli(dir, "rex", { server: `echo '{"rex_version": "1.0.1", "endpoint": "unix:///fake.sock"}'` }),
		PIREX_OPENCODE_BIN: fakeCli(dir, "opencode", { "--version": "echo 'opencode v2.5.1'" }),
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

async function runDoctor(
	env: NodeJS.ProcessEnv,
	args: string[],
): Promise<{ code: number; stdout: string; checks: DoctorCheck[] }> {
	const child = Bun.spawn([pirex, ...pirexArgs, "doctor", ...args], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const json = args.includes("--json");
	if (json) assert.ok(stdout, `no output; stderr: ${stderr}`);
	const checks = json ? (JSON.parse(stdout) as { checks: DoctorCheck[] }).checks : [];
	return { code, stdout, checks };
}

const named = (checks: DoctorCheck[], name: string): DoctorCheck => {
	const found = checks.find(c => c.name === name);
	assert.ok(found, `no ${name} check in ${JSON.stringify(checks)}`);
	return found;
};

test("`pirex doctor` passes when everything is in place, and starts each registered ACP agent", async () => {
	const { dir, env } = doctorSetup("doctor-ok");
	const fakeAcp = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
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
	assert.equal(named(checks, "opencode").detail, "2.5.1");
	assert.match(named(checks, "claude login").detail, /signed in \(claude\.ai\)/);
	assert.match(named(checks, "acp fake").detail, /initialize answered/);
	assert.match(named(checks, "git").detail, /not in a git repository/);
	assert.match(named(checks, "opentui").detail, /loaded/);
	assert.match(named(checks, "file search").detail, /loaded/);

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
	const init = Bun.spawnSync(["git", "init", "-q", workspace], { stdout: "pipe", stderr: "pipe" });
	assert.equal(init.exitCode, 0, init.stderr.toString());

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
	const { VERSION } = await import("@/version.ts");
	const pkg: unknown = await Bun.file(path.resolve(import.meta.dir, "../package.json")).json();
	assert.equal(VERSION, typeof pkg === "object" && pkg !== null && "version" in pkg ? pkg.version : undefined);
});
