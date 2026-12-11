#!/usr/bin/env node
// Offline end-to-end acceptance for Pirex: real Rex panes running Pirex's OpenTUI workers, real processes, and the
// fake ACP agent (test/fixtures/fake-acp-agent.ts, built on the official ACP SDK) as both parent and children. The
// parent's `delegate` calls go through Pirex's real MCP server.
//
//   npm run acceptance [-- --keep]        (builds, then runs node dist/test/acceptance.js)
//
// It creates its own Rex session ("pirex-acceptance-<time>"), passes it explicitly to every run, and kills it at the
// end unless --keep is given. Nothing else in Rex is touched. Child panes are real interactive terminals; some
// scenarios type into them (`rex send`, `rex send-key`) and read them back (`rex capture`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTranscript } from "../src/conversation.js";
import { type ChildResult, type ParentResult, Records } from "../src/domain.js";
import { errorMessage, readEvents, readRecord, sleep } from "../src/fsutil.js";
import { childPaths, runPaths } from "../src/layout.js";
import { NODE_FLAGS } from "../src/pane.js";
import * as rex from "../src/rex.js";

const DIST = fileURLToPath(new URL("..", import.meta.url));
const PIREX = path.join(DIST, "bin", "pirex.js");
const FAKE = path.join(DIST, "test", "fixtures", "fake-acp-agent.js");
const keep = process.argv.includes("--keep");

const checks: { name: string; ok: boolean }[] = [];
function check(name: string, fn: () => void): void {
	try {
		fn();
		checks.push({ name, ok: true });
		console.log(`  ok   ${name}`);
	} catch (error) {
		checks.push({ name, ok: false });
		console.log(`  FAIL ${name}\n       ${errorMessage(error).split("\n").join("\n       ")}`);
	}
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acceptance-"));
const env: Record<string, string> = { PIREX_AGENTS_FILE: path.join(tmp, "agents.json"), PIREX_TEST_HOOKS: "" };
type Exit = { code: number | null; stdout: string; stderr: string };

function pirex(args: string[]): Promise<Exit> & { pid: number | undefined } {
	const child = spawn(process.execPath, [...NODE_FLAGS, PIREX, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
	child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
	const done = new Promise<Exit>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
	return Object.assign(done, { pid: child.pid });
}

async function until<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
	}
}

let workspaceCount = 0;
function workspace(): string {
	const dir = path.join(tmp, `ws-${++workspaceCount}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}
const runDirOf = (ws: string): string => {
	const runs = path.join(ws, ".pirex", "runs");
	const [id] = fs.readdirSync(runs);
	if (!id) throw new Error(`no run in ${ws}`);
	return path.join(runs, id);
};
const children = (runDir: string): string[] => (fs.existsSync(path.join(runDir, "children")) ? fs.readdirSync(path.join(runDir, "children")) : []);
const childResult = (runDir: string, id: string): ChildResult | undefined => readRecord(Records.childResult, childPaths(runDir, id).result);
const parentResult = (runDir: string): ParentResult | undefined => readRecord(Records.parentResult, runPaths(runDir).result);
const fixture = (ws: string, name: string): string => fs.readFileSync(path.join(ws, "pirex-fixture", `${name}.txt`), "utf8");
const blockOf = (runDir: string, id: string, n = 1): string | undefined =>
	readRecord(Records.child, childPaths(runDir, id).manifest)?.launches.find((launch) => launch.n === n)?.blockId;

async function main(): Promise<void> {
	const session = await rex.createSession(`pirex-acceptance-${Date.now()}`, { cwd: tmp });
	const run = (ws: string, ...args: string[]) => pirex(["run", "--workspace", ws, "--rex-session", session, "--agent", "fake", ...args]);
	console.log(`Rex session ${session}; temp ${tmp}`);
	try {
		const add = await pirex(["agents", "add", "fake", "--", process.execPath, FAKE]);
		assert.equal(add.code, 0, add.stderr);

		console.log("1. two delegations run in parallel, each in its own pane, and the parent answers");
		{
			const ws = workspace();
			const exit = await run(ws, "delegate: create alpha [slow:2000]\ndelegate: create beta [slow:2000]");
			const runDir = runDirOf(ws);
			const ids = children(runDir);
			check("exit 0 with the parent's answer", () => {
				assert.equal(exit.code, 0, exit.stderr);
				assert.match(exit.stdout, /^parent saw: done: create (alpha|beta)$/m);
			});
			check("both children done, delivered, and their work is in the workspace", () => {
				assert.equal(ids.length, 2);
				for (const id of ids) {
					assert.equal(childResult(runDir, id)?.status, "done");
					assert.ok(fs.existsSync(childPaths(runDir, id).delivered));
				}
				assert.equal(fixture(ws, "create-alpha"), "create alpha [slow:2000]\n");
				assert.equal(fixture(ws, "create-beta"), "create beta [slow:2000]\n");
			});
			check("the children ran at the same time", () => {
				const intervals = ids.map((id) => {
					const entries = readTranscript(childPaths(runDir, id).transcript);
					const start = entries.find((entry) => entry.kind === "tool" && entry.id === "write");
					const end = entries.find((entry) => entry.kind === "tool-done" && entry.id === "write");
					assert.ok(start && end, `missing write tool events for ${id}`);
					return { start: Date.parse(start.at), end: Date.parse(end.at) };
				});
				assert.equal(intervals.length, 2);
				assert.ok(Math.max(...intervals.map((i) => i.start)) < Math.min(...intervals.map((i) => i.end)), "child tool execution intervals did not overlap");
			});
			const [first] = ids;
			const block = first ? blockOf(runDir, first) : undefined;
			const screen = block ? await rex.capture(session, block) : "";
			check("a child pane shows the header, the task from the parent, the tool call, and the answer", () => {
				assert.match(screen, /Pirex child c-/);
				assert.match(screen, /task \(from parent\) ▸ create/);
				assert.match(screen, /⚙ write pirex-fixture\/create-\w+\.txt \(edit\)/);
				assert.match(screen, /● done: create/);
			});
			check("result.json and the event log", () => {
				assert.equal(parentResult(runDir)?.status, "done");
				const types = readEvents(runPaths(runDir).events).map((event) => event.type);
				for (const type of ["run_created", "parent_opened", "child_created", "worker_launched", "worker_started", "child_result", "result_delivered", "parent_settled"]) {
					assert.ok(types.includes(type), `missing ${type}`);
				}
			});
		}

		console.log("2. a line typed into a working child's pane steers it, and the parent gets the steered outcome");
		{
			const ws = workspace();
			const running = run(ws, "delegate: build the parser [slow:4000]");
			const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
			const id = await until("the child", () => children(runDir)[0]);
			const block = await until("the child's pane", () => blockOf(runDir, id));
			await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
			await until("the pane's UI", async () => /message|queued/.test(await rex.capture(session, block)));
			await rex.send(session, block, "also write the lexer");
			await rex.sendKey(session, block, "enter");
			const exit = await running;
			const transcript = readTranscript(childPaths(runDir, id).transcript);
			check("the steer is recorded in the child's transcript", () => assert.ok(transcript.some((entry) => entry.kind === "steer" && entry.text === "also write the lexer")));
			check("the child's result is the steered work's outcome", () => assert.equal(childResult(runDir, id)?.answer, "done: also write the lexer"));
			check("the parent saw it", () => assert.match(exit.stdout, /parent saw: done: also write the lexer/));
			await rex.send(session, block, "/exit");
			await rex.sendKey(session, block, "enter");
			await until("the worker to exit", () => fs.existsSync(childPaths(runDir, id).launchExit(1)));
			check("leaving the pane records the worker's exit and leaves a shell", () => assert.equal(readRecord(Records.launchExit, childPaths(runDir, id).launchExit(1))?.code, 0));
		}

		console.log("3. a worker killed mid-task is relaunched, reopens its session, and finishes the task");
		{
			const ws = workspace();
			const running = run(ws, "delegate: migrate the schema [slow:5000]");
			const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
			const id = await until("the child", () => children(runDir)[0]);
			await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
			const owner = await until("the worker's lock", () => readRecord(Records.owner, `${childPaths(runDir, id).lock}.owner.json`));
			const firstSession = readRecord(Records.session, childPaths(runDir, id).session)?.sessionId;
			process.kill(owner.pid, "SIGKILL");
			const exit = await running;
			const manifest = readRecord(Records.child, childPaths(runDir, id).manifest);
			const result = childResult(runDir, id);
			check("exit 0, after a second launch", () => {
				assert.equal(exit.code, 0, exit.stderr);
				assert.equal(manifest?.launches.length, 2);
				assert.match(manifest?.launches[0]?.ended?.reason ?? "", /worker exited/);
			});
			check("the relaunch reopened the same agent session and continued the task", () => {
				assert.equal(readRecord(Records.session, childPaths(runDir, id).session)?.sessionId, firstSession);
				assert.ok(readTranscript(childPaths(runDir, id).transcript).some((entry) => entry.kind === "pirex" && /restarted the worker/.test(entry.text ?? "")));
				assert.equal(result?.status, "done");
				assert.equal(result?.interrupted, true);
				assert.equal(result?.launch, 2);
			});
			check("the parent was warned about the interruption", () =>
				assert.ok(readTranscript(runPaths(runDir).transcript).some((entry) => entry.kind === "pirex" && /stopped mid-task/.test(entry.text ?? ""))),
			);
		}

		console.log("4. cancellation, and /exit refused while the parent waits");
		{
			const ws = workspace();
			const running = run(ws, "delegate: run forever [slow:60000]");
			const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
			const id = await until("the child", () => children(runDir)[0]);
			const block = await until("the child's pane", () => blockOf(runDir, id));
			await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
			await until("the pane's UI", async () => /queued|message/.test(await rex.capture(session, block)));
			await rex.send(session, block, "/exit");
			await rex.sendKey(session, block, "enter");
			const refused = await until("the refusal", async () => {
				const screen = await rex.capture(session, block);
				return /still waiting for this task/.test(screen) && screen;
			}, 5000).catch(() => "");
			check("/exit is refused while the parent waits", () => assert.ok(refused));
			const cancel = await pirex(["cancel", runDir]);
			const exit = await running;
			check("`pirex cancel` stops the child; the parent gets `cancelled`", () => {
				assert.match(cancel.stdout, /cancellation requested/);
				assert.equal(childResult(runDir, id)?.status, "cancelled");
				assert.equal(exit.code, 0, exit.stderr);
				assert.match(exit.stdout, /parent saw: Ended cancelled/);
			});
		}

		console.log("5. a parent killed while a child works: `resume` delivers the result without relaunching");
		{
			const ws = workspace();
			const running = run(ws, "delegate: write docs [slow:3000]");
			const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
			const id = await until("the child", () => children(runDir)[0]);
			await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
			if (running.pid) process.kill(running.pid, "SIGKILL");
			await running;
			await until("the child's result", () => childResult(runDir, id), 20_000);
			check("the child finished without its parent, undelivered", () => assert.equal(fs.existsSync(childPaths(runDir, id).delivered), false));
			const resumed = await pirex(["resume", runDir]);
			check("resume delivers it and answers", () => {
				assert.equal(resumed.code, 0, resumed.stderr);
				assert.match(resumed.stdout, /parent saw: done: write docs/);
				assert.ok(fs.existsSync(childPaths(runDir, id).delivered));
				assert.equal(readRecord(Records.child, childPaths(runDir, id).manifest)?.launches.length, 1);
			});
			const again = await pirex(["resume", runDir]);
			check("a second resume prints the recorded answer and starts nothing", () => {
				assert.equal(again.code, 0);
				assert.equal(again.stdout.trim(), resumed.stdout.trim());
			});
		}

		console.log("6. an unknown agent is refused; nothing starts");
		{
			const ws = workspace();
			const exit = await run(ws, "delegate[agent=nope]: anything");
			const runDir = runDirOf(ws);
			check("no child, a delegation_refused event, and the parent still answers", () => {
				assert.equal(exit.code, 0, exit.stderr);
				assert.equal(children(runDir).length, 0);
				assert.ok(readEvents(runPaths(runDir).events).some((event) => event.type === "delegation_refused"));
			});
		}

		console.log("7. interactive `pirex` in a pane: the first line is the task, children report back into it");
		{
			const ws = workspace();
			const placed = await rex.runInSession(session, ["/usr/bin/env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, ...NODE_FLAGS, PIREX, "--agent", "fake", "--rex-session", session], {
				cwd: ws,
				label: "pirex parent",
			});
			const block = placed.blockId;
			assert.ok(block);
			await until("the parent's UI", async () => /Describe the work/.test(await rex.capture(session, block)));
			await rex.send(session, block, "delegate: create zeta");
			await rex.sendKey(session, block, "enter");
			const runDir = runDirOf(ws);
			const screen = await until("the child's result in the parent", async () => {
				const text = await rex.capture(session, block);
				return /parent saw: done: create zeta/.test(text) && text;
			});
			check("the parent pane shows the delivery and the answer; the transcript has the task", () => {
				assert.ok(readTranscript(runPaths(runDir).transcript).some((entry) => entry.kind === "task" && entry.text === "delegate: create zeta"));
				assert.match(screen, /pirex ▸ \[Pirex\] Child c-/);
				assert.match(screen, /● parent saw: done: create zeta/);
			});
			await until("result.json", () => parentResult(runDir));
			check("the run's task and result are recorded", () => {
				assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.task, "delegate: create zeta");
				assert.equal(parentResult(runDir)?.answer, "parent saw: done: create zeta");
			});
			await rex.send(session, block, "/exit");
			await rex.sendKey(session, block, "enter");
		}
	} finally {
		if (!keep) {
			await rex.killSession(session).catch(() => {});
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}
	const failed = checks.filter((c) => !c.ok);
	console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${keep ? ` (kept ${tmp} and the Rex session)` : ""}`);
	process.exitCode = failed.length ? 1 : 0;
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
