// Offline end-to-end acceptance for Pirex: real Rex panes running Pirex's OpenTUI workers, real processes, and the
// fake ACP agent (test/fixtures/fake-acp-agent.ts, built on the official ACP SDK) as both parent and children. The
// parent's `delegate` calls go through Pirex's real MCP server.
//
//   bun run acceptance [--keep]           (runs test/acceptance.ts from source)
//   PIREX_ACCEPTANCE_BIN=dist/pirex bun run acceptance
//                                         (the same scenarios against a compiled binary; the fake agent still runs on Bun)
//
// It creates its own Rex session ("pirex-acceptance-<time>"), passes it explicitly to every run, and kills it at the
// end unless --keep is given. Nothing else in Rex is touched. Child panes are real interactive terminals; some
// scenarios type into them (`rex send`, `rex send-key`) and read them back (`rex capture`, as text, or as VT with
// colors to check the pictures' truecolor half-block cells).
import { afterAll, beforeAll, describe, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTranscript } from "../src/transcript.ts";
import { type ChildResult, type ParentResult, Records } from "../src/domain.ts";
import { attempt, Effect, fromPromise, Result } from "../src/effect.ts";
import { errorMessage, readEvents, readRecord, sleep } from "../src/fsutil.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import { PIREX_COMMAND } from "../src/pane.ts";
import * as rex from "../src/rex.ts";
import { encodePng, redOverBlue } from "./fixtures/png.ts";
import { readPromptLog } from "./fixtures/prompt-log.ts";

/** How each scenario starts Pirex: `$PIREX_ACCEPTANCE_BIN` (a compiled binary), else Bun running the sources. */
const PIREX: readonly string[] = process.env["PIREX_ACCEPTANCE_BIN"]
	? [path.resolve(process.env["PIREX_ACCEPTANCE_BIN"])]
	: PIREX_COMMAND;
const FAKE = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
const keep = process.env["PIREX_ACCEPTANCE_KEEP"] === "1";

function check(name: string, fn: () => void): void {
	const result = attempt(fn);
	if (Result.isFailure(result)) throw new Error(name, { cause: result.failure });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acceptance-"));
const env: Record<string, string> = {
	PIREX_IMAGE_PROTOCOL: "blocks",
	PIREX_AGENTS_FILE: path.join(tmp, "agents.json"),
	PIREX_TEST_HOOKS: "",
};
type Exit = { code: number | null; stdout: string; stderr: string };

function pirex(args: string[]): Promise<Exit> & { pid: number | undefined } {
	const child = Bun.spawn([...PIREX, ...args], {
		env: { ...process.env, ...env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const done = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(
		([code, stdout, stderr]) => ({ code, stdout, stderr }),
	);
	return Object.assign(done, { pid: child.pid });
}

async function rexOut(args: string[]): Promise<string> {
	const result = await Effect.runPromise(
		Effect.result(
			fromPromise(async () => {
				const child = Bun.spawn([process.env["PIREX_REX_BIN"] || "rex", ...args], {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				return stdout;
			}),
		),
	);
	return Result.getOrElse(result, () => "");
}

/**
 * Wait until the interactive parent in `block` has left: its farewell is on screen, or its process has already exited
 * and Rex has closed the pane (a fast exit can beat the capture).
 */
async function parentLeft(session: string, block: string): Promise<void> {
	await until(
		"the parent to leave",
		async () => {
			const capture = await Effect.runPromise(Effect.result(rex.capture(session, block)));
			if (Result.isSuccess(capture)) return /Left the parent conversation/.test(capture.success);
			if (/not.found/i.test(errorMessage(capture.failure))) return true;
			throw capture.failure;
		},
		15_000,
	);
}

async function until<T>(
	what: string,
	fn: () => T | undefined | false | Promise<T | undefined | false>,
	timeoutMs = 30_000,
): Promise<T> {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
	}
}

/** The picture cells of a VT capture: each half-block glyph with the colors of its upper and lower half. */
function vtPictureCells(vt: string): { top: number[]; bottom: number[] }[] {
	let fg: number[] = [];
	let bg: number[] = [];
	const cells: { top: number[]; bottom: number[] }[] = [];
	for (const token of vt.match(/\u001b\[[0-9;:]*m|[\s\S]/gu) ?? []) {
		if (token.startsWith("\u001b[")) {
			const params = token.slice(2, -1).split(/[;:]/).map(Number);
			for (let i = 0; i < params.length; i++) {
				const p = params[i] ?? 0;
				if (p === 0) {
					fg = [];
					bg = [];
				} else if (p === 39) fg = [];
				else if (p === 49) bg = [];
				else if ((p === 38 || p === 48) && params[i + 1] === 2) {
					const rgb = params.slice(i + 2, i + 5);
					if (p === 38) fg = rgb;
					else bg = rgb;
					i += 4;
				}
			}
		} else if (token === "▄") cells.push({ top: bg, bottom: fg });
		else if (token === "▀") cells.push({ top: fg, bottom: bg });
		else if (token === "█") cells.push({ top: fg, bottom: fg });
	}
	return cells;
}
const red = ([r = 0, g = 0, b = 0]: number[]): boolean => r > 200 && g < 60 && b < 60;
const blue = ([r = 0, g = 0, b = 0]: number[]): boolean => b > 200 && r < 60 && g < 60;
/** Whether a VT capture shows a red-over-blue picture: truecolor half-blocks with red upper and blue lower halves. */
const showsRedOverBlue = (vt: string): boolean => {
	const cells = vtPictureCells(vt);
	return cells.some(cell => red(cell.top)) && cells.some(cell => blue(cell.bottom));
};

/** Every page of a pane's conversation, from the top (PageUp/PageDown scroll Pirex's transcript), as text and as VT. */
async function scrollThrough(session: string, block: string): Promise<{ text: string; vt: string }> {
	await Effect.runPromise(rex.sendKey(session, block, ...Array.from({ length: 10 }, () => "pageup")));
	await sleep(300);
	let text = "";
	let vt = "";
	for (let page = 0; page < 8; page++) {
		text += await Effect.runPromise(rex.capture(session, block));
		vt += await Effect.runPromise(rex.capture(session, block, { format: "vt" }));
		await Effect.runPromise(rex.sendKey(session, block, "pagedown"));
		await sleep(200);
	}
	return { text, vt };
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
const children = (runDir: string): string[] =>
	fs.existsSync(path.join(runDir, "children")) ? fs.readdirSync(path.join(runDir, "children")) : [];
const childResult = (runDir: string, id: string): ChildResult | undefined =>
	readRecord(Records.childResult, childPaths(runDir, id).result);
const parentResult = (runDir: string): ParentResult | undefined =>
	readRecord(Records.parentResult, runPaths(runDir).result);
const fixture = (ws: string, name: string): string =>
	fs.readFileSync(path.join(ws, "pirex-fixture", `${name}.txt`), "utf8");
const blockOf = (runDir: string, id: string, n = 1): string | undefined =>
	readRecord(Records.child, childPaths(runDir, id).manifest)?.launches.find(launch => launch.n === n)?.blockId;

describe.serial("Rex acceptance", () => {
	let session: string;
	beforeAll(async () => {
		session = await Effect.runPromise(rex.createSession(`pirex-acceptance-${Date.now()}`, { cwd: tmp }));
		console.log(`Rex session ${session}; temp ${tmp}`);
		const add = await pirex(["agents", "add", "fake", "--", process.execPath, FAKE]);
		assert.equal(add.code, 0, add.stderr);
	});
	afterAll(async () => {
		if (keep) return;
		if (session) await Effect.runPromise(rex.killSession(session));
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	const waitStatus = (block: string, state: "idle" | "working" | "done") =>
		until(`Rex program status ${state}`, async () => {
			const status = await rexOut(["block", "call", "-s", session, "-b", block, "program_status"]);
			const { records }: { records: { app?: string; state: string }[] } = JSON.parse(status);
			return records.some(record => record.app === "pirex" && record.state === state);
		});
	const run = (ws: string, ...args: string[]) =>
		pirex(["run", "--workspace", ws, "--rex-session", session, "--agent", "fake", ...args]);
	const waitClosed = async (block: string) =>
		until(
			"completed worker pane to close",
			async () => !(await Effect.runPromise(rex.listBlocks(session))).some(b => b.block_id === block),
		);
	const reopen = async (dir: string, id: string) => {
		await waitClosed(blockOf(dir, id)!);
		const placed = await Effect.runPromise(
			rex.runInSession(session, [...PIREX, "attach", dir, "--child", id], {
				env,
				cwd: readRecord(Records.child, childPaths(dir, id).manifest)!.workspace,
			}),
		);
		const block = placed.blockId;
		assert.ok(block);
		await until("reopened child", async () =>
			(await Effect.runPromise(rex.capture(session, block))).includes("reopened"),
		);
		return block;
	};

	test("1. two delegations run in parallel, each in its own pane, and the parent answers", async () => {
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
			const intervals = ids.map(id => {
				const entries = readTranscript(childPaths(runDir, id).transcript);
				const start = entries.find(entry => entry.kind === "tool" && entry.id === "write");
				const end = entries.find(entry => entry.kind === "tool-done" && entry.id === "write");
				assert.ok(start && end, `missing write tool events for ${id}`);
				return { start: Date.parse(start.at), end: Date.parse(end.at) };
			});
			assert.equal(intervals.length, 2);
			assert.ok(
				Math.max(...intervals.map(i => i.start)) < Math.min(...intervals.map(i => i.end)),
				"child tool execution intervals did not overlap",
			);
		});
		const [first] = ids;
		const block = await reopen(runDir, first!);
		await Effect.runPromise(rex.send(session, block, "/unfold work"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const screen = await until("replayed write tool", async () => {
			const s = await Effect.runPromise(rex.capture(session, block));
			return s.includes("write pirex-fixture") && s;
		});
		check("a child pane shows the header, the task from the parent, the tool call, and the answer", () => {
			assert.match(screen, /child c-/);
			assert.match(screen, /parent \d\d:\d\d[\s\S]*?▏ create/);
			assert.match(screen, /▸ ✓ write pirex-fixture\/create-\w+\.txt/);
			assert.doesNotMatch(screen, /│ wrote |\(edit\)/);
			assert.match(screen, /▏ done: create/);
		});
		check("result.json and the event log", () => {
			assert.equal(parentResult(runDir)?.status, "done");
			const types = readEvents(runPaths(runDir).events).map(event => event.type);
			for (const type of [
				"run_created",
				"parent_opened",
				"child_created",
				"worker_launched",
				"worker_started",
				"child_result",
				"result_delivered",
				"parent_settled",
			]) {
				assert.ok(types.includes(type), `missing ${type}`);
			}
		});
	});

	test("child display returns an image to the parent", async () => {
		const ws = workspace();
		fs.writeFileSync(path.join(ws, "plot.png"), redOverBlue(8, 4));
		const exit = await run(ws, "delegate: [display]");
		const runDir = runDirOf(ws);
		const id = children(runDir)[0]!;
		const entries = readTranscript(childPaths(runDir, id).transcript);
		const block = await reopen(runDir, id);
		const screen = await Effect.runPromise(rex.capture(session, block));
		const vt = await Effect.runPromise(rex.capture(session, block, { format: "vt" }));
		check("display in a delegated pane renders Markdown and an inline image and delivers it to the parent", () => {
			assert.equal(exit.code, 0, exit.stderr);
			assert.equal(entries.find(e => e.kind === "media")?.text, "**Build** succeeded");
			assert.equal(entries.find(e => e.kind === "tool")?.name, "pirex_execute");
			assert.equal(entries.find(e => e.kind === "tool-done")?.ok, true);
			assert.match(screen, /Build succeeded[\s\S]*Here is the result/);
			assert.ok(showsRedOverBlue(vt));
			assert.doesNotMatch(screen, /pirex.display|Displayed in|\*Build|\*result|plot\.png|▣ #|\[z\] fold/);
			assert.equal(childResult(runDir, id)?.attachments?.[0]?.name, "plot.png");
			assert.match(exit.stdout, /got: image image\/png/);
		});
	});

	test("2. a line typed into a working child's pane steers it, and the parent gets the steered outcome", async () => {
		const ws = workspace();
		const running = run(ws, "delegate: build the parser [slow:4000]");
		const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
		const id = await until("the child", () => children(runDir)[0]);
		const block = await until("the child's pane", () => blockOf(runDir, id));
		await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
		await until("the pane's UI", async () =>
			/message|Enter queues/.test(await Effect.runPromise(rex.capture(session, block))),
		);
		await waitStatus(block, "working");
		await Effect.runPromise(rex.send(session, block, "also write the lexer"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		await until("the queued steer", async () =>
			(await Effect.runPromise(rex.capture(session, block))).includes("queued (1)"),
		);
		await Effect.runPromise(rex.sendKey(session, block, "ctrl+enter"));
		const exit = await running;
		const transcript = readTranscript(childPaths(runDir, id).transcript);
		check("the steer is recorded in the child's transcript", () =>
			assert.ok(transcript.some(entry => entry.kind === "steer" && entry.text === "also write the lexer")),
		);
		check("the child's result is the steered work's outcome", () =>
			assert.equal(childResult(runDir, id)?.answer, "done: also write the lexer"),
		);
		check("the parent saw it", () => assert.match(exit.stdout, /parent saw: done: also write the lexer/));
		await waitClosed(block);
		await until("the worker to exit", () => fs.existsSync(childPaths(runDir, id).launchExit(1)));
		check("delivery automatically closes the pane and records a clean exit", () =>
			assert.equal(readRecord(Records.launchExit, childPaths(runDir, id).launchExit(1))?.code, 0),
		);
	});

	test("3. a worker killed mid-task is relaunched, reopens its session, and finishes the task", async () => {
		const ws = workspace();
		const running = run(ws, "delegate: migrate the schema [slow:5000]");
		const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
		const id = await until("the child", () => children(runDir)[0]);
		await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
		const owner = await until("the worker's lock", () =>
			readRecord(Records.owner, `${childPaths(runDir, id).lock}.owner.json`),
		);
		const firstSession = readRecord(Records.session, childPaths(runDir, id).session)?.sessionId;
		process.kill(owner.pid, "SIGKILL");
		const exit = await running;
		const manifest = readRecord(Records.child, childPaths(runDir, id).manifest);
		const result = childResult(runDir, id);
		check("exit 0, after a second launch", () => {
			assert.equal(exit.code, 0, exit.stderr);
			assert.equal(manifest?.launches.length, 2);
			assert.match(manifest?.launches[0]?.ended?.reason ?? "", /^(?:worker exited\b|worker pane is gone$)/);
		});
		check("the relaunch reopened the same agent session and continued the task", () => {
			assert.equal(readRecord(Records.session, childPaths(runDir, id).session)?.sessionId, firstSession);
			assert.ok(
				readTranscript(childPaths(runDir, id).transcript).some(
					entry => entry.kind === "pirex" && /restarted the worker/.test(entry.text ?? ""),
				),
			);
			assert.equal(result?.status, "done");
			assert.equal(result?.interrupted, true);
			assert.equal(result?.launch, 2);
		});
		check("the parent was warned about the interruption", () =>
			assert.ok(
				readTranscript(runPaths(runDir).transcript).some(
					entry => entry.kind === "pirex" && /stopped mid-task/.test(entry.text ?? ""),
				),
			),
		);
	});

	test("4. cancellation, and /exit refused while the parent waits", async () => {
		const ws = workspace();
		const running = run(ws, "delegate: run forever [slow:60000]");
		const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
		const id = await until("the child", () => children(runDir)[0]);
		const block = await until("the child's pane", () => blockOf(runDir, id));
		await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
		await until("the pane's UI", async () =>
			/Enter queues|message/.test(await Effect.runPromise(rex.capture(session, block))),
		);
		await Effect.runPromise(rex.send(session, block, "/exit"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const refused = await until(
			"the refusal",
			async () => {
				const screen = await Effect.runPromise(rex.capture(session, block));
				return /still waiting for this task/.test(screen) && screen;
			},
			5000,
		).catch(() => "");
		check("/exit is refused while the parent waits", () => assert.ok(refused));
		const cancel = await pirex(["cancel", runDir]);
		const exit = await running;
		check("`pirex cancel` stops the child; the parent gets `cancelled`", () => {
			assert.match(cancel.stdout, /cancellation requested/);
			assert.equal(childResult(runDir, id)?.status, "cancelled");
			assert.equal(exit.code, 0, exit.stderr);
			assert.match(exit.stdout, /parent saw: Ended cancelled/);
		});
	});

	test("5. a parent killed while a child works: `resume` delivers the result without relaunching", async () => {
		const ws = workspace();
		const running = run(ws, "delegate: write docs [slow:3000]");
		const runDir = await until("the run", () => fs.existsSync(path.join(ws, ".pirex", "runs")) && runDirOf(ws));
		const id = await until("the child", () => children(runDir)[0]);
		await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
		if (running.pid) process.kill(running.pid, "SIGKILL");
		await running;
		await until("the child's result", () => childResult(runDir, id), 20_000);
		check("the child finished without its parent, undelivered", () =>
			assert.equal(fs.existsSync(childPaths(runDir, id).delivered), false),
		);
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
	});

	test("6. an unknown provider is refused; nothing starts", async () => {
		const ws = workspace();
		const exit = await run(ws, "delegate[provider=nope]: anything");
		const runDir = runDirOf(ws);
		check("no child, a delegation_refused event, and the parent still answers", () => {
			assert.equal(exit.code, 0, exit.stderr);
			assert.equal(children(runDir).length, 0);
			assert.ok(readEvents(runPaths(runDir).events).some(event => event.type === "delegation_refused"));
		});
	});

	test("7. interactive `pirex` in a pane: the first line is the task, children report back into it", async () => {
		const ws = workspace();
		const placed = await Effect.runPromise(
			rex.runInSession(
				session,
				[
					"/usr/bin/env",
					...Object.entries(env).map(([k, v]) => `${k}=${v}`),
					...PIREX,
					"--agent",
					"fake",
					"--rex-session",
					session,
				],
				{
					cwd: ws,
					label: "pirex parent",
				},
			),
		);
		const block = placed.blockId;
		assert.ok(block);
		await until("the parent's UI", async () =>
			/Describe the work/.test(await Effect.runPromise(rex.capture(session, block))),
		);
		await Effect.runPromise(rex.send(session, block, "delegate: create zeta"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const runDir = runDirOf(ws);
		const screen = await until("the child's result in the parent", async () => {
			const text = await Effect.runPromise(rex.capture(session, block));
			return /parent saw: done: create zeta/.test(text) && text;
		});
		check("the parent pane shows the delivery and the answer; the transcript has the task", () => {
			assert.ok(
				readTranscript(runPaths(runDir).transcript).some(
					entry => entry.kind === "task" && entry.text === "delegate: create zeta",
				),
			);
			assert.match(screen, /c-\S+ fake · \d\d:\d\d/);
			assert.match(screen, /▏ parent saw: done: create zeta/);
		});
		await until("result.json", () => parentResult(runDir));
		check("the run's task and result are recorded", () => {
			assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.task, "delegate: create zeta");
			assert.equal(parentResult(runDir)?.answer, "parent saw: done: create zeta");
		});
		await Effect.runPromise(rex.send(session, block, "/exit"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
	});

	test("8. attachments: files and a pasted screenshot go from the parent's composer to the parent, on to a child, and pictures come back; reopening shows them", async () => {
		const ws = workspace();
		const shot = redOverBlue(64, 32);
		fs.writeFileSync(path.join(ws, "shot.png"), shot);
		fs.writeFileSync(path.join(ws, "notes.md"), "# Notes\nthe header is off by 2px\n");
		const clip = path.join(tmp, "clipboard.png");
		fs.writeFileSync(
			clip,
			encodePng(32, 16, () => [0, 255, 0, 255]),
		);
		const paneEnv = { ...env, PIREX_TEST_HOOKS: JSON.stringify({ clipboardImage: clip }) };
		const command = (...args: string[]) => [
			"/usr/bin/env",
			...Object.entries(paneEnv).map(([k, v]) => `${k}=${v}`),
			...PIREX,
			...args,
		];
		const placed = await Effect.runPromise(
			rex.runInSession(session, command("--agent", "fake", "--rex-session", session), {
				cwd: ws,
				label: "pirex parent (attachments)",
			}),
		);
		const block = placed.blockId;
		assert.ok(block);
		await until("the parent's UI", async () =>
			/Describe the work/.test(await Effect.runPromise(rex.capture(session, block))),
		);

		await Effect.runPromise(rex.send(session, block, "/attach shot.png notes.md"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const tray = await until("the composer's chips", async () => {
			const text = await Effect.runPromise(rex.capture(session, block));
			return /#2 /.test(text) && text;
		});
		const trayVt = await Effect.runPromise(rex.capture(session, block, { format: "vt" }));
		check("/attach puts chips in the composer: a numbered preview of the picture, and a removable file", () => {
			assert.match(tray, /#1 /);
			assert.match(tray, /shot\.png/);
			assert.match(tray, /64×32/);
			assert.match(tray, /notes\.md/);
			assert.match(tray, /▤ #2 notes\.md ×/);
			assert.match(tray, /attached/);
			assert.ok(showsRedOverBlue(trayVt), "the chip's preview is drawn in truecolor half-blocks");
		});
		await Effect.runPromise(rex.sendKey(session, block, "ctrl+v"));
		const pasted = await until(
			"the clipboard chip",
			async () => {
				const text = await Effect.runPromise(rex.capture(session, block));
				return /#3 /.test(text) && text;
			},
			10_000,
		).catch(() => "");
		check("Ctrl-V attaches the clipboard's screenshot", () => assert.match(pasted, /screenshot-\d{8}-/));
		await Effect.runPromise(rex.sendKey(session, block, "backspace"));
		const removed = await until(
			"the clipboard chip removed",
			async () => {
				const text = await Effect.runPromise(rex.capture(session, block));
				return !/#3 /.test(text) && /#2 /.test(text) && text;
			},
			10_000,
		).catch(() => "");
		check("Backspace on an empty line removes the last chip", () => assert.doesNotMatch(removed, /screenshot-/));

		await Effect.runPromise(rex.send(session, block, "delegate: inspect the screenshot [reply-image]"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const runDir = runDirOf(ws);
		const screen = await until(
			"the child's result in the parent",
			async () => {
				const text = await Effect.runPromise(rex.capture(session, block));
				return /parent saw: done: inspect the screenshot/.test(text) && text;
			},
			45_000,
		);
		const [id] = children(runDir);
		assert.ok(id);
		const parentEntries = readTranscript(runPaths(runDir).transcript);
		const task = parentEntries.find(entry => entry.kind === "task");
		const child = readRecord(Records.child, childPaths(runDir, id).manifest);
		const result = childResult(runDir, id);
		const sha = (data: Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");
		check("the task went to the parent with both attachments (not the removed screenshot)", () => {
			assert.equal(task?.text, "delegate: inspect the screenshot [reply-image]");
			assert.deepEqual(
				task?.attachments?.map(a => a.name),
				["shot.png", "notes.md"],
			);
			assert.deepEqual(
				readRecord(Records.run, runPaths(runDir).manifest)?.taskAttachments?.map(a => a.name),
				["shot.png", "notes.md"],
			);
		});
		const childSession = readRecord(Records.session, childPaths(runDir, id).session)?.sessionId;
		const received = readPromptLog(ws);
		check(
			"the parent delegated them: the child agent received the picture as an image block and the notes as a resource",
			() => {
				assert.deepEqual(
					child?.attachments?.map(a => a.name),
					["shot.png", "notes.md"],
				);
				const childPrompt = received.find(record => record.sessionId === childSession);
				assert.ok(childPrompt, "the child's prompt was recorded");
				assert.ok(childPrompt.blocks.some(b => b.type === "image" && b.sha256 === sha(shot)));
				assert.ok(childPrompt.blocks.some(b => b.type === "resource:text" && b.mimeType === "text/markdown"));
			},
		);
		check("the child's images came back with its result and were delivered to the parent with them", () => {
			assert.equal(result?.status, "done");
			assert.equal(result?.attachments?.length, 2);
			const delivery = parentEntries.find(entry => entry.kind === "pirex");
			assert.equal(delivery?.from, id);
			assert.equal(delivery?.agent, "fake");
			assert.deepEqual(
				delivery?.attachments?.map(a => a.sha256),
				result?.attachments?.map(a => a.sha256),
			);
			assert.match(delivery?.text ?? "", /It sent back 2 images, attached to this message\./);
			assert.equal(
				readRecord(Records.parentResult, runPaths(runDir).result)?.answer ??
					parentEntries.findLast(e => e.kind === "message")?.text,
				"parent saw: done: inspect the screenshot [got: image image/png, resource:text text/markdown] [got: image image/png, image image/png]",
			);
		});
		check("the parent shows a collapsed child reply until its pictures are opened", () => {
			assert.match(screen, /▸ ✓ finished · inspect the screenshot/);
			assert.doesNotMatch(screen, /▣ #\d+ (agent|tool)-image\.png/);
		});
		await Effect.runPromise(rex.send(session, block, "/unfold all"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		const expanded = await until("the child's pictures", async () => {
			const text = await Effect.runPromise(rex.capture(session, block));
			return text.includes("agent-image.png") && text;
		});
		const parentVt = await Effect.runPromise(rex.capture(session, block, { format: "vt" }));
		check("unfolding the child's pictures reveals the reply", () => {
			assert.match(expanded, /▣ #\d+ tool-image\.png[\s\S]*?8×4/);
			assert.match(expanded, /▣ #\d+ agent-image\.png[\s\S]*?8×4/);
			// The fake agent's pictures: a gradient whose left column is (0, 200, 0).
			assert.ok(
				vtPictureCells(parentVt).some(cell => cell.top.join() === "0,200,0"),
				"drawn in truecolor half-blocks",
			);
		});
		const childBlock = await reopen(runDir, id);
		// Open the tool details while preserving the default folded tool image.
		for (const command of ["/unfold work", "/unfold tools"]) {
			await Effect.runPromise(rex.send(session, childBlock, command));
			await Effect.runPromise(rex.sendKey(session, childBlock, "enter"));
		}
		await until("replayed reply", async () => {
			const s = await Effect.runPromise(rex.capture(session, childBlock));
			return s.includes("agent-image") && s;
		});
		// The pane follows the end of the conversation and is too short to show all of it (the task's picture alone is
		// up to 8 rows high): page through it from the top.
		const pages = await scrollThrough(session, childBlock);
		check("the child pane shows the task's picture and file, and the pictures its agent and its tool sent back", () => {
			assert.match(pages.text, /fake \d\d:\d\d[\s\S]*▣ #\d+ agent-image/);
			assert.match(pages.text, /parent \d\d:\d\d[\s\S]*?▏ inspect the screenshot/);
			assert.match(pages.text, /▣ #\d+ shot\.png[\s\S]*?64×32/);
			assert.match(pages.text, /▤ #\d+ notes\.md · text\/markdown/);
			assert.match(pages.text, /\[▣ #\d+ tool-image\.png · 8×4 ▸\]/);
			assert.match(pages.text, /▣ #\d+ tool-image\.png[\s\S]*?8×4/);
			assert.match(pages.text, /▣ #\d+ agent-image\.png[\s\S]*?8×4/);
			assert.ok(showsRedOverBlue(pages.vt), "the screenshot is drawn in truecolor half-blocks in the child's pane");
		});

		await Effect.runPromise(rex.send(session, block, "/exit"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		await parentLeft(session, block);
		const reopened = await Effect.runPromise(
			rex.runInSession(session, command("attach", runDir), {
				cwd: ws,
				label: "pirex attach (attachments)",
			}),
		);
		const again = reopened.blockId;
		assert.ok(again);
		const reopenedScreen = await until("the reopened conversation", async () => {
			const text = await Effect.runPromise(rex.capture(session, again));
			return /reopened/.test(text) && /parent saw: done: inspect/.test(text) && text;
		});
		// Scroll back to the top of the transcript: the task and its picture.
		await Effect.runPromise(rex.sendKey(session, again, "pageup", "pageup", "pageup", "pageup", "pageup", "pageup"));
		const top = await until(
			"the task's picture",
			async () => {
				const vt = await Effect.runPromise(rex.capture(session, again, { format: "vt" }));
				return showsRedOverBlue(vt) && vt;
			},
			10_000,
		).catch(() => "");
		check("`pirex attach` reopens the conversation with its pictures", () => {
			assert.match(reopenedScreen, /▸ ✓ finished · inspect the screenshot/);
			assert.doesNotMatch(reopenedScreen, /▣ #\d+ (agent|tool)-image\.png/);
			assert.ok(top, "the screenshot is drawn again, in truecolor half-blocks");
		});
		await Effect.runPromise(rex.send(session, again, "/exit"));
		await Effect.runPromise(rex.sendKey(session, again, "enter"));
	});

	test("9. `pirex run --attach`: the task's file reaches the parent and the child; a working child's pane steers with an attachment", async () => {
		const ws = workspace();
		fs.writeFileSync(path.join(ws, "shot.png"), redOverBlue(64, 32));
		const second = encodePng(20, 10, () => [255, 255, 0, 255]);
		fs.writeFileSync(path.join(ws, "second.png"), second);
		const missing = await run(ws, "--attach", path.join(ws, "nope.png"), "anything");
		check("a missing attachment stops the run before anything starts", () => {
			assert.equal(missing.code, 1);
			assert.match(missing.stderr, /no such file/);
			const runs = path.join(ws, ".pirex", "runs");
			assert.ok(!fs.existsSync(runs) || fs.readdirSync(runs).length === 0, "no run directory is left behind");
		});
		const running = run(ws, "--attach", path.join(ws, "shot.png"), "delegate: build the gallery [slow:4000]");
		const runDir = await until("the run", () =>
			fs.existsSync(path.join(ws, ".pirex", "runs")) && fs.readdirSync(path.join(ws, ".pirex", "runs")).length > 0
				? runDirOf(ws)
				: undefined,
		);
		const id = await until("the child", () => children(runDir)[0]);
		const block = await until("the child's pane", () => blockOf(runDir, id));
		await until("the task to start", () => fs.existsSync(childPaths(runDir, id).started));
		await until("the pane's UI", async () =>
			/Enter queues|message/.test(await Effect.runPromise(rex.capture(session, block))),
		);
		await Effect.runPromise(rex.send(session, block, "/attach second.png"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		await until("the chip", async () => /#1 /.test(await Effect.runPromise(rex.capture(session, block))), 10_000);
		await Effect.runPromise(rex.send(session, block, "also add captions"));
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		await until("the queued steer", async () =>
			(await Effect.runPromise(rex.capture(session, block))).includes("queued (1)"),
		);
		await Effect.runPromise(rex.sendKey(session, block, "ctrl+enter"));
		const exit = await running;
		const sha = (data: Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");
		const steer = readTranscript(childPaths(runDir, id).transcript).find(entry => entry.kind === "steer");
		check("the run's task carries the file; the parent passed it to the child", () => {
			assert.equal(exit.code, 0, exit.stderr);
			assert.deepEqual(
				readRecord(Records.run, runPaths(runDir).manifest)?.taskAttachments?.map(a => a.name),
				["shot.png"],
			);
			assert.ok(
				readTranscript(runPaths(runDir).transcript).some(
					entry => entry.kind === "message" && entry.text === "delegated 1 task(s) [got: image image/png]",
				),
			);
			assert.deepEqual(
				readRecord(Records.child, childPaths(runDir, id).manifest)?.attachments?.map(a => a.name),
				["shot.png"],
			);
		});
		check(
			"the steer typed while the child worked carried its attachment to the agent, and the parent saw the outcome",
			() => {
				assert.equal(steer?.text, "also add captions");
				assert.equal(steer?.attachments?.[0]?.sha256, sha(second));
				assert.equal(childResult(runDir, id)?.answer, "done: also add captions [got: image image/png]");
				assert.match(exit.stdout, /parent saw: done: also add captions \[got: image image\/png\]/);
			},
		);
		await waitClosed(block);
	});

	test("10. /model changes a running pane: separate provider sessions, the conversation handed off, persistent selection", async () => {
		const ws = workspace();
		const added = await pirex(["agents", "add", "other", "--", process.execPath, FAKE]);
		assert.equal(added.code, 0, added.stderr);
		const open = async (...args: string[]) => {
			const pane = await Effect.runPromise(
				rex.runInSession(
					session,
					["/usr/bin/env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...PIREX, ...args],
					{ cwd: ws, label: "models" },
				),
			);
			assert.ok(pane.blockId);
			return pane.blockId;
		};
		let block = await open("--agent", "fake", "--rex-session", session);
		const see = (needle: string) =>
			until(needle, async () => (await Effect.runPromise(rex.capture(session, block))).includes(needle));
		const enter = async (line: string) => {
			await Effect.runPromise(rex.send(session, block, line));
			await Effect.runPromise(rex.sendKey(session, block, "enter"));
		};
		await see("Describe the work");
		const dir = runDirOf(ws);
		const saved = () => readRecord(Records.session, runPaths(dir).session);
		const first = saved()?.sessionId;
		await enter("/model fake");
		await see("Fake Smart");
		await Effect.runPromise(rex.sendKey(session, block, "down", "enter"));
		await see("fake · fake-smart");
		await enter("first");
		await see("done: first [model: fake-smart]");
		check("the next turn uses the selection in the original native session", () => {
			assert.equal(saved()?.sessionId, first);
			assert.equal(saved()?.agent, "fake:fake-smart");
		});
		await enter("/model other:fake-smart");
		await see("other · fake-smart");
		await enter("second");
		await see("done: second [model: fake-smart] [handoff]");
		await see("handed off from fake");
		await until("the second answer", () => parentResult(dir)?.answer === "done: second [model: fake-smart] [handoff]");
		const promptText = (n: number) => (readPromptLog(ws)[n]?.blocks ?? []).map(block => block.text ?? "").join("\n");
		check("switching providers starts a separate session and hands it the conversation once", () => {
			assert.notEqual(saved()?.sessionId, first);
			assert.equal(readPromptLog(ws).length, 2);
			// A new ACP session gets Pirex's instructions first, then the handoff, then the message.
			assert.match(
				promptText(1),
				/^(<instructions>[\s\S]*?<\/instructions>\n\n)?\[Pirex handoff · full_thread_summary\]/,
			);
			assert.match(promptText(1), /done: first \[model: fake-smart\]/);
			assert.match(promptText(1), /\n\nUser message:\nsecond$/);
			assert.equal(readTranscript(runPaths(dir).transcript).filter(entry => entry.kind === "handoff").length, 1);
			assert.equal(saved()?.handoff?.state, "injected");
		});
		await enter("/exit");
		await parentLeft(session, block);
		block = await open("attach", dir);
		await see("reopened");
		await see("other · fake-smart");
		await enter("/model fake:fake-smart");
		await see("resumed provider session");
		check("attach preserves the model and the original provider can be resumed", () => {
			assert.equal(saved()?.sessionId, first);
			assert.equal(readRecord(Records.run, runPaths(dir).manifest)?.agent, "fake:fake-smart");
			assert.equal(parentResult(dir)?.answer, "done: second [model: fake-smart] [handoff]");
		});
		await enter("third");
		await see("done: third [model: fake-smart] [handoff]");
		check("the resumed provider is handed only what it missed", () => {
			const sent = promptText(2);
			assert.match(sent, /^\[Pirex handoff · delta_since_target_last_seen\]/);
			assert.match(sent, /\]\nsecond\n/);
			assert.doesNotMatch(sent, /\]\nfirst\n/);
		});
		await enter("/exit");
		await parentLeft(session, block);
		block = await open("--agent", "fake", "--rex-session", session);
		await see("Describe the work");
		await enter("/resume");
		await see("Resume a thread");
		await Effect.runPromise(rex.sendKey(session, block, "enter"));
		await see("done: third [model: fake-smart] [handoff]");
		await enter("fourth");
		await see("done: fourth [model: fake-smart]");
		check("/resume replays the selected thread and sends the next message to its original session", () => {
			assert.equal(readPromptLog(ws).at(-1)?.sessionId, first);
			assert.ok(
				readTranscript(runPaths(dir).transcript).some(entry => entry.kind === "user" && entry.text === "fourth"),
			);
		});
		await enter("/exit");
	});

	test("11. supervised: a child's approval request shows in the parent's header and /status until the child's pane answers it", async () => {
		const ws = workspace();
		const placed = await Effect.runPromise(
			rex.runInSession(
				session,
				[
					"/usr/bin/env",
					...Object.entries(env).map(([k, v]) => `${k}=${v}`),
					...PIREX,
					"--agent",
					"fake",
					"--access",
					"supervised",
					"--rex-session",
					session,
				],
				{
					cwd: ws,
					label: "pirex parent (supervised)",
				},
			),
		);
		const block = placed.blockId;
		assert.ok(block);
		const enter = async (target: string, line: string) => {
			await Effect.runPromise(rex.send(session, target, line));
			await Effect.runPromise(rex.sendKey(session, target, "enter"));
		};
		await until("the parent's UI", async () =>
			/Describe the work/.test(await Effect.runPromise(rex.capture(session, block))),
		);
		await waitStatus(block, "idle");
		await enter(block, "delegate: write the config [ask]");
		const runDir = runDirOf(ws);
		const id = await until("the child", () => children(runDir)[0]);
		const approvalFile = childPaths(runDir, id).approval;
		const pending = await until("approval.json", () => readRecord(Records.approval, approvalFile));
		const note = new RegExp(`${id}needsapproval:writepirex-fixture/write-the-config\\.txt\\.Answeryorninitspane`);
		await until("the parent's approval header and supervisor note", async () => {
			const text = await Effect.runPromise(rex.capture(session, block));
			return text.includes(`⚠ ${id} needs approval`) && note.test(text.replace(/\s+/g, ""));
		});
		await enter(block, "/status");
		const status = await until(
			"/status",
			async () => {
				const text = await Effect.runPromise(rex.capture(session, block));
				// Lines wrap at spaces and after hyphens: compare without whitespace.
				return (
					/needsapprovalsince\d\d:\d\d:writepirex-fixture\/write-the-config\.txt\[edit\];answeryorninitspane/.test(
						text.replace(/\s+/g, ""),
					) && text
				);
			},
			10_000,
		).catch(() => "");
		const childBlock = await until("the child's pane", () => blockOf(runDir, id));
		const childScreen = await Effect.runPromise(rex.capture(session, childBlock));
		const programStatus = await rexOut(["block", "call", "-s", session, "-b", childBlock, "program_status"]);
		check("the request is recorded, and the parent shows it while the child still waits", () => {
			assert.equal(pending.requests[0]?.summary, "write pirex-fixture/write-the-config.txt");
			assert.equal(pending.requests[0]?.tool, "edit");
			assert.equal(childResult(runDir, id), undefined, "the child has not answered yet");
			assert.ok(
				!fs.existsSync(path.join(ws, "pirex-fixture", "write-the-config.txt")),
				"nothing written before the answer",
			);
			assert.ok(status, "/status lists the request");
			assert.match(childScreen, /allow write pirex-fixture\/write-the-config\.txt/);
			assert.ok(
				readEvents(runPaths(runDir).events).some(
					event => event.type === "approval_requested" && event["childId"] === id,
				),
			);
		});
		check("the child's pane tells Rex it is blocked on a permission", () => {
			assert.match(programStatus, /"state":\s*"blocked"/, programStatus);
			assert.match(programStatus, /permission/, programStatus);
		});
		await waitStatus(block, "working");
		await enter(childBlock, "y");
		const after = await until(
			"the child's result in the parent, and the header cleared",
			async () => {
				const text = await Effect.runPromise(rex.capture(session, block));
				return /parent saw: done: write the config/.test(text) && !text.includes(`⚠ ${id} needs approval`) && text;
			},
			20_000,
		).catch(() => "");
		await waitClosed(childBlock);
		await waitStatus(block, "done");
		check(
			"answering clears it: no approval.json, no header warning, an approval_answered event, and the work goes on",
			() => {
				assert.ok(after, "the header cleared once the result arrived");
				assert.equal(fs.existsSync(approvalFile), false);
				assert.ok(
					readEvents(runPaths(runDir).events).some(
						event => event.type === "approval_answered" && event["outcome"] === "allowed",
					),
				);
				assert.equal(childResult(runDir, id)?.status, "done");
				assert.equal(fixture(ws, "write-the-config"), "write the config [ask]\n");
			},
		);

		await enter(block, "/exit");
	});
	test("12. usage limits: a waiting child is visible in both panes and /continue continues on its session", async () => {
		const ws = workspace();
		const placed = await Effect.runPromise(
			rex.runInSession(
				session,
				[
					"/usr/bin/env",
					...Object.entries(env).map(([k, v]) => `${k}=${v}`),
					...PIREX,
					"--agent",
					"fake",
					"--rex-session",
					session,
				],
				{
					cwd: ws,
					label: "pirex parent (usage wait)",
				},
			),
		);
		const parent = placed.blockId;
		assert.ok(parent);
		const enter = async (block: string, line: string) => {
			await Effect.runPromise(rex.send(session, block, line));
			await Effect.runPromise(rex.sendKey(session, block, "enter"));
		};
		await until("the parent's UI", async () =>
			/Describe the work/.test(await Effect.runPromise(rex.capture(session, parent))),
		);
		await enter(parent, "delegate: build it [fail:usage_limit:120]");
		const dir = runDirOf(ws);
		const id = await until("the child", () => children(dir)[0]);
		const child = await until("the child's pane", () => blockOf(dir, id));
		const paths = childPaths(dir, id);
		const wait = await until("the usage wait", () => readRecord(Records.usageWait, paths.usageWait));
		const badge = await until("the parent's wait badge", async () =>
			/1 waiting · resumes \d\d:\d\d/.test(await Effect.runPromise(rex.capture(session, parent))),
		);
		const status = await until("the child's wait status", async () =>
			/waiting for usage reset · resumes \d\d:\d\d/.test(await Effect.runPromise(rex.capture(session, child))),
		);
		check("a child showing a usage wait has no task result and the parent shows its resume time", () => {
			assert.ok(badge && status);
			assert.equal(childResult(dir, id), undefined);
		});
		await enter(child, "/continue");
		const result = await until("the child result", () => childResult(dir, id));
		await until("the delivered result", () => fs.existsSync(paths.delivered));
		check("/continue continues in the same session and delivers the result", () => {
			assert.equal(result.status, "done");
			assert.equal(fs.existsSync(paths.usageWait), false);
			const prompt = readPromptLog(ws).find(entry =>
				entry.blocks.some(block => block.text?.includes("The user asked to try again now")),
			);
			assert.equal(prompt?.sessionId, wait.sessionId);
		});
		const reopened = await reopen(dir, id);
		await enter(reopened, "follow-up [fail:usage_limit:120]");
		await until("the follow-up usage wait", () => readRecord(Records.usageWait, paths.usageWait));
		await enter(reopened, "/continue");
		await until(
			"the follow-up finishing",
			() => readTranscript(paths.transcript).filter(entry => entry.kind === "idle").length === 2,
		);
		check("a follow-up wait leaves the original delegated result intact", () => {
			assert.deepEqual(childResult(dir, id), result);
			assert.equal(fs.existsSync(paths.usageWait), false);
		});
		await enter(reopened, "/exit");
		await enter(parent, "/exit");
	});
	test("13. /lineage focuses live panes or reopens closed ones; parent /exit stops active and idle subagents and closes their panes", async () => {
		const ws = workspace();
		const unrelated = await Effect.runPromise(
			rex.runInSession(session, ["/bin/sh", "-c", "sleep 300"], {
				cwd: ws,
				label: "unrelated shell",
				focus: false,
			}),
		);
		const unrelatedBlock = unrelated.blockId;
		assert.ok(unrelatedBlock);
		const placed = await Effect.runPromise(
			rex.runInSession(
				session,
				[
					"/usr/bin/env",
					...Object.entries(env).map(([k, v]) => `${k}=${v}`),
					...PIREX,
					"--agent",
					"fake",
					"--rex-session",
					session,
				],
				{
					cwd: ws,
					label: "pirex parent (lineage)",
				},
			),
		);
		const parent = placed.blockId;
		assert.ok(parent);
		const enter = async (block: string, line: string) => {
			await Effect.runPromise(rex.send(session, block, line));
			await Effect.runPromise(rex.sendKey(session, block, "enter"));
		};
		const activeWindow = async (): Promise<string | undefined> => {
			const result = await Effect.runPromise(
				Effect.result(
					fromPromise(async () => {
						const stdout = await rexOut(["session", "inspect", session, "--json"]);
						return (JSON.parse(stdout) as { active_window_id?: string }).active_window_id;
					}),
				),
			);
			return Result.getOrUndefined(result);
		};
		await until("the parent's UI", async () =>
			/Describe the work/.test(await Effect.runPromise(rex.capture(session, parent))),
		);
		await enter(parent, "delegate: finish alpha\ndelegate: finish beta");
		const dir = runDirOf(ws);
		await until("both children to finish and deliver", () => {
			const ids = children(dir);
			return (
				ids.length === 2 &&
				ids.every(id => childResult(dir, id)?.status === "done" && fs.existsSync(childPaths(dir, id).delivered))
			);
		});
		const ordered = children(dir).sort((a, b) =>
			(readRecord(Records.child, childPaths(dir, a).manifest)?.createdAt ?? "").localeCompare(
				readRecord(Records.child, childPaths(dir, b).manifest)?.createdAt ?? "",
			),
		);
		const [firstId, secondId] = ordered;
		assert.ok(firstId && secondId);
		const secondOldBlock = blockOf(dir, secondId)!;
		await waitClosed(secondOldBlock);
		const firstBlock = await reopen(dir, firstId);
		const firstWindow = (await Effect.runPromise(rex.listBlocks(session))).find(
			b => b.block_id === firstBlock,
		)?.window_id;
		assert.ok(firstWindow);
		// Start a third child that stays actively working.
		await enter(parent, "delegate: keep working gamma [slow:60000]");
		const thirdId = await until("the third child", () => children(dir).find(id => id !== firstId && id !== secondId));
		const thirdBlock = await until("the third child's pane", () => blockOf(dir, thirdId));
		await until("the third child to start", () => fs.existsSync(childPaths(dir, thirdId).started));

		// Open /lineage in parent: parent is selected, first & third are open, second (auto-closed) is closed.
		await enter(parent, "/lineage");
		const parentTree = await until("the parent's /lineage tree", async () => {
			const text = await Effect.runPromise(rex.capture(session, parent));
			return (
				text.includes("Lineage") &&
				text.includes("› ▾ parent") &&
				text.includes(`${firstId}`) &&
				text.includes(`${secondId}`) &&
				text.includes(`${thirdId}`) &&
				text
			);
		});
		check("/lineage in parent lists parent selected and all current and previously opened subagents", () => {
			assert.match(parentTree, /› ▾ parent.*this pane/);
			assert.match(parentTree, new RegExp(`${firstId}.*open`));
			assert.match(parentTree, new RegExp(`${secondId}.*closed`));
			assert.match(parentTree, new RegExp(`${thirdId}.*open`));
		});

		// Select first child (down, enter) -> jumps focus to firstBlock without creating a duplicate.
		const blockCountBeforeFocus = (await Effect.runPromise(rex.listBlocks(session))).length;
		await Effect.runPromise(rex.sendKey(session, parent, "down"));
		await until("first child highlighted", async () =>
			(await Effect.runPromise(rex.capture(session, parent))).includes(`› ├─ ${firstId}`),
		);
		await Effect.runPromise(rex.sendKey(session, parent, "enter"));
		await until("focus on first child window", async () => (await activeWindow()) === firstWindow);
		const blockCountAfterFocus = (await Effect.runPromise(rex.listBlocks(session))).length;
		check("Enter on an open instance jumps focus to its live Rex pane without duplicating it", () => {
			assert.equal(blockCountAfterFocus, blockCountBeforeFocus);
		});

		// Open /lineage in first child: firstId is selected; select closed secondId -> reopens via attach.
		await enter(firstBlock, "/lineage");
		const childTree = await until("the child's /lineage tree", async () => {
			const text = await Effect.runPromise(rex.capture(session, firstBlock));
			return text.includes(`› ├─ ${firstId}`) && text.includes("this pane") && text;
		});
		check("/lineage in a child pane opens with that child selected", () => {
			assert.match(childTree, new RegExp(`› ├─ ${firstId}.*this pane`));
			assert.match(childTree, /▾ parent.*open/);
		});
		await Effect.runPromise(rex.sendKey(session, firstBlock, "down"));
		await until("closed second child highlighted", async () =>
			(await Effect.runPromise(rex.capture(session, firstBlock))).includes(`› ├─ ${secondId}`),
		);
		const blocksBeforeReopen = new Set((await Effect.runPromise(rex.listBlocks(session))).map(b => b.block_id));
		await Effect.runPromise(rex.sendKey(session, firstBlock, "enter"));
		const secondReopenedBlock = await until("reopened second child pane", async () => {
			const blocks = await Effect.runPromise(rex.listBlocks(session));
			return blocks.find(b => !blocksBeforeReopen.has(b.block_id) && b.label === `pirex ${secondId}`)?.block_id;
		});
		const reopenedText = await until("reopened second child transcript", async () => {
			const text = await Effect.runPromise(rex.capture(session, secondReopenedBlock));
			return text.includes("reopened") && text.includes("done: finish beta") && text;
		});
		check("Enter on a closed instance reopens it in a new focused pane with its saved transcript", () => {
			assert.notEqual(secondReopenedBlock, secondOldBlock);
			assert.match(reopenedText, /reopened/);
			assert.match(reopenedText, /done: finish beta/);
		});

		// Explicit /exit in parent stops active & idle children, closes their owned panes, preserves unrelated shells.
		await enter(parent, "/exit");
		await parentLeft(session, parent);
		await until("owned worker panes to close", async () => {
			const ids = new Set((await Effect.runPromise(rex.listBlocks(session))).map(b => b.block_id));
			return !ids.has(thirdBlock) && !ids.has(secondReopenedBlock);
		});
		const remainingBlocks = new Set((await Effect.runPromise(rex.listBlocks(session))).map(b => b.block_id));
		check("parent /exit stops active and idle subagents, closes their panes, and preserves unrelated shells", () => {
			assert.equal(childResult(dir, thirdId)?.status, "cancelled");
			assert.equal(childResult(dir, firstId)?.status, "done");
			assert.equal(childResult(dir, secondId)?.status, "done");

			assert.equal(remainingBlocks.has(thirdBlock), false, "active child pane closed");
			assert.equal(remainingBlocks.has(secondReopenedBlock), false, "reopened child pane closed");
			assert.equal(remainingBlocks.has(secondOldBlock), false, "completed pane stays closed");
			assert.equal(remainingBlocks.has(unrelatedBlock), true, "unrelated shell preserved");
		});
	});
});
