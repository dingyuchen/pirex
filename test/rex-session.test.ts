import { Fiber } from "effect";
import { Effect } from "../src/effect.ts";
// Stale Rex session rebinding on /resume, attach, delegation, /lineage, /diff,
// orphaned parent lock recovery when a previous pane did not exit properly, and parent /new creating a fresh run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { registerAgent } from "../src/agents/registry.ts";
import { type ChildManifest, Records, type RunManifest } from "../src/domain.ts";
import { readRecord, writeJsonAtomic } from "../src/fsutil.ts";
import { unavailable, workspaceThreads } from "../src/history.ts";
import { hunkDiffLauncher } from "../src/hunk/launch.ts";
import { childPaths, runPaths } from "../src/layout.ts";
import { activateLineageNode, type LineageNode } from "../src/lineage.ts";
import { probeStoreLock, StoreLockedError } from "../src/lock.ts";
import { PIREX_COMMAND } from "../src/pane.ts";
import { createRun, openParent, finishPane } from "../src/parent.ts";
import { resumeSequence } from "../src/resume.ts";
import { createSession, isTargetNotFound, RexError } from "../src/rex.ts";
import { rebindDeadRexSession, reclaimOrphanedPaneLock } from "../src/rex-session.ts";
import { superviseChild } from "../src/supervise.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-rex-session-"));
	process.env["PIREX_AGENTS_FILE"] = path.join(tmp, "agents.json");
	registerAgent("fake", { command: process.execPath, args: [FAKE_ACP], env: {} });
});
afterAll(() => {
	delete process.env["PIREX_AGENTS_FILE"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(patch)) {
		saved[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

function makeRun(rexSessionId = "session:dead-old"): { runDir: string; workspace: string; run: RunManifest } {
	const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
	const runDir = path.join(workspace, ".pirex", "runs", "r1");
	const run: RunManifest = {
		runId: "r1",
		createdAt: new Date().toISOString(),
		workspace,
		task: "existing task",
		agent: "fake",
		childAgent: null,
		access: "full",
		rex: { sessionId: rexSessionId, created: false },
		maxWorkerLaunches: 2,
		keepWorkerPanes: true,
	};
	writeJsonAtomic(runPaths(runDir).manifest, run);
	return { runDir, workspace, run };
}

function writeFakeRex(dir: string, script: string): string {
	const bin = path.join(dir, "fake-rex");
	fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return bin;
}

test("isTargetNotFound matches Rex missing-target errors and ignores ENOENT / server errors", () => {
	assert.equal(
		isTargetNotFound(
			new RexError('rex run failed: Error: session target "session:old" not found', {
				code: 1,
				stderr: 'Error: session target "session:old" not found\n',
			}),
		),
		true,
	);
	assert.equal(
		isTargetNotFound(
			new RexError('rex session failed: Executable not found in $PATH: "rex"', {
				code: "ENOENT",
				stderr: "",
			}),
		),
		false,
	);
	assert.equal(
		isTargetNotFound(
			new RexError("rex session failed: Error: cannot connect to the Rex server", {
				code: 1,
				stderr: "Error: cannot connect to the Rex server\n",
			}),
		),
		false,
	);
});

test("openParent rebinds stale Rex session from $REX_BLOCK only when start() commits", async () => {
	const { runDir, workspace } = makeRun("session:dead-old");
	const rexBin = writeFakeRex(
		workspace,
		`if [ "$1" = "session" ] && [ "$2" = "inspect" ] && [ "$3" = "block:live-pane" ]; then
  echo '{"session_id":"session:live-now"}'
  exit 0
fi
exit 1`,
	);

	await withEnv({ PIREX_REX_BIN: rexBin, REX_BLOCK: "block:live-pane" }, async () => {
		// Abandoned /resume (close without start): run.json on disk stays untouched.
		const abandoned = await Effect.runPromise(openParent(runDir, { log: () => {}, interactive: true }));
		assert.equal(abandoned.run.rex.sessionId, "session:live-now");
		assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.rex.sessionId, "session:dead-old");
		await Effect.runPromise(abandoned.close());
		assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.rex.sessionId, "session:dead-old");

		// Committed /resume (start called): run.json and parent.owner.json record the live session.
		const logs: string[] = [];
		const opened = await Effect.runPromise(openParent(runDir, { log: line => logs.push(line), interactive: true }));
		try {
			const owner = readRecord(Records.owner, `${runPaths(runDir).lock}.owner.json`);
			assert.equal(owner?.rexSessionId, "session:live-now");
			opened.start();
			const saved = readRecord(Records.run, runPaths(runDir).manifest);
			assert.deepEqual(saved?.rex, { sessionId: "session:live-now", created: false });
			assert.ok(logs.some(line => line.includes("rebound Rex session from session:dead-old to session:live-now")));
		} finally {
			await Effect.runPromise(opened.close());
		}
	});
});

test("superviseChild rebinds a dead Rex session automatically and retries placement", async () => {
	const { runDir, workspace, run } = makeRun("session:dead-old");
	const childId = "c-0123456789";
	const child: ChildManifest = {
		childId,
		runId: run.runId,
		workspace,
		agent: "fake",
		task: "do work",
		createdAt: new Date().toISOString(),
		launches: [],
	};
	const cp = childPaths(runDir, childId);
	writeJsonAtomic(cp.manifest, child);
	const resultPath = cp.result;
	const rexBin = writeFakeRex(
		workspace,
		`if [ "$1" = "run" ] && [ "$2" = "-s" ] && [ "$3" = "session:dead-old" ]; then
  echo 'Error: session target "session:dead-old" not found' >&2
  exit 1
fi
if [ "$1" = "new" ]; then
  echo '{"session_id":"session:fresh-created"}'
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "-s" ] && [ "$3" = "session:fresh-created" ]; then
  cat <<'EOF' > "${resultPath}"
{"childId":"${childId}","agent":"fake","model":null,"launch":1,"finishedAt":"2026-12-14T12:00:00.000Z","status":"done","answer":"ok","reason":null,"interrupted":false}
EOF
  echo '{"window_id":"window:1","block_ids":["block:1"]}'
  exit 0
fi
exit 1`,
	);

	await withEnv({ PIREX_REX_BIN: rexBin, REX_BLOCK: undefined }, async () => {
		const logs: string[] = [];
		const delivery = await Effect.runPromise(
			superviseChild({
				run,
				runDir,
				childId,
				log: line => logs.push(line),
				options: { pollMs: 20, startupTimeoutMs: 2000 },
			}),
		);
		assert.equal(delivery.status, "done");
		assert.deepEqual(run.rex, { sessionId: "session:fresh-created", created: true });
		assert.deepEqual(readRecord(Records.run, runPaths(runDir).manifest)?.rex, {
			sessionId: "session:fresh-created",
			created: true,
		});
		const savedChild = readRecord(Records.child, cp.manifest);
		assert.equal(savedChild?.launches.length, 1);
		assert.equal(savedChild?.launches[0]?.sessionId, "session:fresh-created");
		assert.equal(savedChild?.launches[0]?.placement, "placed");
		assert.ok(logs.some(line => line.includes("rebound run r1 to session:fresh-created")));
	});
});

test("activateLineageNode rebinds a dead Rex session when reopening a closed pane", async () => {
	const { runDir, workspace, run } = makeRun("session:dead-old");
	const childId = "c-abcdef0123";
	const child: ChildManifest = {
		childId,
		runId: run.runId,
		workspace,
		agent: "fake",
		task: "child task",
		createdAt: new Date().toISOString(),
		launches: [],
	};
	writeJsonAtomic(childPaths(runDir, childId).manifest, child);
	const node: LineageNode = {
		address: childId,
		parentId: "parent",
		label: childId,
		title: "child task",
		agent: "fake",
		status: "done",
		createdAt: child.createdAt,
		current: false,
		pane: "closed",
	};
	const seenSessions: string[] = [];
	const action = await withEnv({ REX_BLOCK: undefined }, () =>
		Effect.runPromise(
			activateLineageNode(runDir, "parent", node, {
				listBlocks: () => Effect.sync(() => []),
				blockProcess: () => Effect.sync(() => ({ state: "gone" })),
				resolveSession: () => Effect.fail(new RexError("not found", { code: 1, stderr: "not found" })),
				createSession: () => Effect.sync(() => "session:rebound-lineage"),
				focus: () => Effect.sync(() => ""),
				closeBlock: () => Effect.sync(() => false),
				runInSession: sessionId =>
					Effect.gen(function* () {
						seenSessions.push(sessionId);
						if (sessionId === "session:dead-old") {
							return yield* Effect.fail(
								new RexError('rex run failed: Error: session target "session:dead-old" not found', {
									code: 1,
									stderr: 'Error: session target "session:dead-old" not found',
								}),
							);
						}
						return { windowId: "window:2", blockId: "block:2" };
					}),
			}),
		),
	);
	assert.deepEqual(seenSessions, ["session:dead-old", "session:rebound-lineage"]);
	assert.deepEqual(action, {
		action: "reopened",
		address: childId,
		blockId: "block:2",
		sessionId: "session:rebound-lineage",
	});
	assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.rex.sessionId, "session:rebound-lineage");
});

test("hunkDiffLauncher retries on a rebound session when the saved Rex session is gone", async () => {
	const { runDir, workspace, run } = makeRun("session:dead-old");
	const inbox = runPaths(runDir).inbox;
	const seenSessions: string[] = [];
	const launcher = hunkDiffLauncher(
		{
			rexSessionId: () => run.rex.sessionId,
			rebindRexSession: failed =>
				rebindDeadRexSession(runDir, run, failed, {
					rex: {
						resolveSession: () => Effect.fail(new RexError("not found", { code: 1, stderr: "not found" })),
						createSession: () => Effect.sync(() => "session:hunk-rebound"),
					},
				}),
			cwd: workspace,
			inbox,
		},
		{
			hunkBin: () => "hunk",
			findExecutable: () => "/usr/local/bin/hunk",
			runInSession: sessionId =>
				Effect.gen(function* () {
					seenSessions.push(sessionId);
					if (sessionId === "session:dead-old") {
						return yield* Effect.fail(
							new RexError('rex run failed: Error: session target "session:dead-old" not found', {
								code: 1,
								stderr: 'Error: session target "session:dead-old" not found',
							}),
						);
					}
					return { windowId: "window:h", blockId: "block:h" };
				}),
		},
	);
	const result = await withEnv({ REX_BLOCK: undefined }, () =>
		Effect.runPromise(
			launcher({
				staged: false,
				signal: new AbortController().signal,
				onReview: () => {},
				onError: () => {},
			}),
		),
	);
	assert.equal(result.ok, true);
	if (result.ok) result.close();
	assert.deepEqual(seenSessions, ["session:dead-old", "session:hunk-rebound"]);
	assert.equal(run.rex.sessionId, "session:hunk-rebound");
});

test.skipIf(process.platform === "win32")(
	"openParent refuses a live Rex lock holder, and reclaims an orphaned lock holder whose Rex pane is gone",
	async () => {
		const { runDir, workspace } = makeRun("session:dead-old");
		const lockBase = runPaths(runDir).lock;
		const lockModule = path.resolve(import.meta.dir, "../src/lock.ts");
		// Hold parent.lock from a separate process mimicking an interactive Rex pane that did not exit cleanly.
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import fs from "node:fs";
import { acquireStoreLock } from ${JSON.stringify(lockModule)};
const lock = acquireStoreLock(${JSON.stringify(lockBase)}, {
  role: "parent",
  info: { runId: "r1", interactive: true, blockId: "block:orphan-1", rexSessionId: "session:dead-old" },
});
console.log("LOCKED");
// Releasing removes the owner record, then drops the lock. Stretch the moment in between.
process.on("SIGTERM", () => {
  fs.rmSync(${JSON.stringify(lockBase + ".owner.json")});
  setTimeout(() => { lock.release(); process.exit(0); }, 200);
});
setInterval(() => {}, 1000);`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const reader = holder.stdout.getReader();
		try {
			const chunk = await reader.read();
			assert.match(Buffer.from(chunk.value ?? []).toString(), /LOCKED/);

			// workspaceThreads marks it locked + reclaimable so /resume can verify liveness instead of dead-ending.
			const threads = workspaceThreads(path.join(workspace, ".pirex"), workspace);
			assert.equal(threads.length, 1);
			assert.equal(threads[0]?.locked, true);
			assert.equal(threads[0]?.reclaimable, true);
			assert.equal(unavailable(threads[0]!), undefined);

			// Case 1: Rex says the block is still running -> refuse and keep holder alive!
			const liveRex = writeFakeRex(
				workspace,
				`if [ "$1" = "session" ] && [ "$2" = "inspect" ] && [ "$3" = "block:orphan-1" ]; then
  echo '{"session_id":"session:still-alive"}'
  exit 0
fi
if [ "$1" = "block" ] && [ "$2" = "call" ]; then
  echo '{"pid":999}'
  exit 0
fi
exit 1`,
			);
			await withEnv({ PIREX_REX_BIN: liveRex, REX_BLOCK: undefined }, async () => {
				await assert.rejects(
					Effect.runPromise(openParent(runDir, { log: () => {}, interactive: true })),
					StoreLockedError,
				);
			});
			assert.equal(holder.exitCode, null, "live Rex pane holder must not be killed");

			// Case 2: Rex says block:orphan-1 is gone -> reclaim orphaned lock and rebind to current Rex session!
			const goneRex = writeFakeRex(
				workspace,
				`if [ "$1" = "session" ] && [ "$2" = "inspect" ] && [ "$3" = "block:live-new" ]; then
  echo '{"session_id":"session:live-new"}'
  exit 0
fi
if [ "$1" = "session" ] && [ "$2" = "inspect" ] && [ "$3" = "block:orphan-1" ]; then
  echo 'Error: session target "block:orphan-1" not found' >&2
  exit 1
fi
exit 1`,
			);
			await withEnv({ PIREX_REX_BIN: goneRex, REX_BLOCK: "block:live-new" }, async () => {
				const opened = await Effect.runPromise(openParent(runDir, { log: () => {}, interactive: true }));
				try {
					opened.start();
					assert.equal(opened.run.rex.sessionId, "session:live-new");
					assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.rex.sessionId, "session:live-new");
				} finally {
					await Effect.runPromise(opened.close());
				}
			});
			await holder.exited;
			assert.equal(probeStoreLock(lockBase).held, false);
		} finally {
			reader.releaseLock();
			if (holder.exitCode === null) holder.kill("SIGKILL");
			await holder.exited;
		}
	},
);

test.skipIf(process.platform === "win32")(
	"interactive parent /new creates a fresh run with the live Rex session and preserves the old run",
	async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-new-run-"));
		const token = "n".repeat(22);
		const agents = path.join(cwd, "agents.json");
		const rex = path.join(cwd, "rex");
		const runsDir = path.join(cwd, ".pirex", "runs");
		const firstDir = path.join(runsDir, "first");
		try {
			fs.writeFileSync(
				rex,
				`#!/bin/sh
if [ "$1" = "session" ] && [ "$2" = "inspect" ] && [ "$3" = "block:current" ]; then
  echo '{"session_id":"session:live-current"}'
  exit 0
fi
if [ "$1" = "new" ]; then
  echo '{"session_id":"session:created"}'
  exit 0
fi
exit 1
`,
				{ mode: 0o755 },
			);
			fs.writeFileSync(
				agents,
				JSON.stringify({
					agents: {
						fake: {
							command: process.execPath,
							args: [FAKE_ACP],
							env: {},
						},
					},
				}),
			);
			writeJsonAtomic(path.join(firstDir, "run.json"), {
				runId: "first",
				createdAt: new Date().toISOString(),
				workspace: cwd,
				task: "older conversation",
				agent: "fake",
				childAgent: null,
				access: "full",
				rex: { sessionId: "session:stale-old", created: false },
				maxWorkerLaunches: 2,
				keepWorkerPanes: true,
			});

			let output = "";
			const child = Bun.spawn([...PIREX_COMMAND, "attach", firstDir], {
				cwd,
				env: {
					...process.env,
					OSC7577_TOKEN: token,
					PIREX_AGENTS_FILE: agents,
					PIREX_REX_BIN: rex,
					REX_BLOCK: "block:current",
					TERM: "xterm-256color",
				},
				terminal: {
					cols: 100,
					rows: 30,
					data(_, data) {
						output += Buffer.from(data).toString();
					},
				},
			});
			const wait = async (condition: () => boolean) => {
				for (let i = 0; i < 600 && !condition() && child.exitCode === null; i++) await Bun.sleep(10);
				assert.ok(condition(), output.slice(-1500));
			};
			try {
				await wait(() => output.includes("done: older conversation") && output.includes("◇ idle"));
				const tty = child.terminal!;
				// Even an attached run without a saved title cannot use the fresh-parent tool.
				tty.write("[title] Reopened\r");
				await wait(() => output.includes("Title reply:"));
				assert.equal(fs.existsSync(runPaths(firstDir).title), false);
				tty.write("/new\r");
				await wait(() => output.includes("new session · fresh context"));
				const createdIds = fs.readdirSync(runsDir).filter(id => id !== "first");
				assert.equal(createdIds.length, 1, "a single fresh run directory was created");
				const freshDir = path.join(runsDir, createdIds[0]!);
				const freshManifest = readRecord(Records.run, runPaths(freshDir).manifest);
				assert.equal(freshManifest?.task, null);
				assert.deepEqual(freshManifest?.rex, { sessionId: "session:live-current", created: false });

				// OSC 7577 switched to the fresh run directory.
				const matches = Array.from(output.matchAll(/\x1b\]7577;pid=\d+:time=(\d+):[^\x1b]+\x1b\\/g));
				assert.ok(
					matches.some(
						([seq, time]) => seq === resumeSequence(token, child.pid, Number(time), { runDir: freshDir, cwd }),
					),
					"OSC 7577 updated to the fresh run",
				);

				tty.write("[title] Check login\r");
				await wait(() => output.includes("\x1b]0;Check login\x07") && output.includes("Terminal title set."));
				assert.equal(JSON.parse(fs.readFileSync(runPaths(freshDir).title, "utf8")), "Check login");

				// Old run remained intact and unlocked.
				assert.equal(readRecord(Records.run, runPaths(firstDir).manifest)?.task, "older conversation");
				assert.equal(probeStoreLock(runPaths(firstDir).lock).held, false);

				tty.write("\x04");
				await wait(() => child.exitCode !== null);
				await child.exited;
			} finally {
				if (child.exitCode === null) child.kill();
				child.terminal?.close();
				await child.exited;
			}
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	},
);

test("concurrent replacement launches share a Rex session and preserve newer manifest fields", async () => {
	const { runDir, run } = makeRun();
	const paths = runPaths(runDir);
	const other = structuredClone(run);
	let created = 0;
	await withEnv({ REX_BLOCK: undefined }, async () => {
		const deps = {
			createSession: () =>
				Effect.gen(function* () {
					created++;
					yield* Effect.yieldNow;
					writeJsonAtomic(paths.manifest, { ...run, task: "newer task" });
					return "session:replacement";
				}),
		};
		await Effect.runPromise(
			Effect.all(
				[run, other].map(manifest => rebindDeadRexSession(runDir, manifest, manifest.rex.sessionId, { rex: deps })),
				{ concurrency: "unbounded" },
			),
		);
	});
	assert.equal(created, 1);
	assert.equal(readRecord(Records.run, paths.manifest)?.task, "newer task");
	assert.equal(run.rex.sessionId, "session:replacement");
	assert.deepEqual(other.rex, run.rex);
});

test("an unrelated Rex error does not establish that a pane is missing", () => {
	assert.equal(
		isTargetNotFound(new RexError("failure", { code: 1, stderr: "Error: Rex server socket not found" })),
		false,
	);
});

test("the initial interactive open honors an explicit --rex-session", async () => {
	const { runDir, workspace } = makeRun("session:explicit");
	const bin = writeFakeRex(workspace, `echo '{"session_id":"session:caller"}'`);
	await withEnv({ REX_BLOCK: "block:caller", PIREX_REX_BIN: bin }, async () => {
		const opened = await Effect.runPromise(
			openParent(runDir, { interactive: true, respectTarget: true, log: () => {} }),
		);
		try {
			opened.start();
			assert.equal(readRecord(Records.run, runPaths(runDir).manifest)?.rex.sessionId, "session:explicit");
		} finally {
			await Effect.runPromise(opened.close());
		}
	});
});

test("bounded shutdown finishes even if a provider never closes", async () => {
	await Effect.runPromise(
		finishPane([Effect.fail(new Error("failed close")), Effect.uninterruptible(Effect.never)], 20),
	);
});

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
	"verify the holder, refuse an unconfirmed terminal, and release an orphaned worker",
	async () => {
		const { runDir } = makeRun();
		const base = runPaths(runDir).lock;
		const lockModule = path.resolve(import.meta.dir, "../src/lock.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
 import {acquireStoreLock} from ${JSON.stringify(lockModule)};
 acquireStoreLock(${JSON.stringify(base)},{role:"worker",info:{interactive:true,blockId:"block:missing"}});
 console.log("ready");
 setInterval(()=>{},1000);
 `,
			],
			{ stdout: "pipe", stdin: "ignore" },
		);
		const other = Bun.spawn([process.execPath, "-e", "setInterval(()=>{},1000)"]);
		const ownerFile = base + ".owner.json";
		try {
			await child.stdout.getReader().read();
			const owner = readRecord(Records.owner, ownerFile)!;
			const rex = {
				resolveSession: () =>
					Effect.fail(new RexError("gone", { code: 1, stderr: 'Error: session target "block:missing" not found' })),
			};
			const stale = { ...owner, pid: other.pid };
			writeJsonAtomic(ownerFile, stale);
			assert.equal(await Effect.runPromise(reclaimOrphanedPaneLock(base, stale, { role: "worker", rex })), false);
			assert.equal(other.exitCode, null);
			const noPane = { ...owner };
			delete noPane.blockId;
			writeJsonAtomic(ownerFile, noPane);
			assert.equal(await Effect.runPromise(reclaimOrphanedPaneLock(base, noPane, { role: "worker", rex })), false);
			assert.equal(child.exitCode, null);
			writeJsonAtomic(ownerFile, owner);
			assert.equal(await Effect.runPromise(reclaimOrphanedPaneLock(base, owner, { role: "worker", rex })), true);
			assert.equal(probeStoreLock(base).held, false);
		} finally {
			for (const proc of [child, other]) {
				if (proc.exitCode === null) proc.kill("SIGKILL");
				await proc.exited;
			}
		}
	},
);

test("a run that is not created leaves no directory, whether Rex fails or creation is interrupted", async () => {
	const { workspace } = makeRun();
	const stateDir = path.join(workspace, "state");
	const runs = path.join(stateDir, "runs");
	const file = path.join(workspace, "notes.txt");
	fs.writeFileSync(file, "notes");
	const asked = path.join(workspace, "asked");
	const create = createRun({ task: "x", agent: "fake", workspace, stateDir, rexSession: "mine", attachments: [file] });
	await withEnv({ PIREX_REX_BIN: writeFakeRex(workspace, "exit 1") }, async () => {
		await assert.rejects(Effect.runPromise(create), RexError);
	});
	assert.deepEqual(fs.readdirSync(runs), []);

	await withEnv({ PIREX_REX_BIN: writeFakeRex(workspace, `touch "${asked}"; exec sleep 30`) }, async () => {
		const creating = Effect.runFork(create);
		while (!fs.existsSync(asked)) await Bun.sleep(10);
		assert.equal(fs.readdirSync(runs).length, 1, "the attachment was imported");
		await Effect.runPromise(Fiber.interrupt(creating));
	});
	assert.deepEqual(fs.readdirSync(runs), []);
});

test("unexpected Rex output fails with a RexError", async () => {
	const { workspace } = makeRun();
	for (const output of ["not json", "{}"]) {
		await withEnv({ PIREX_REX_BIN: writeFakeRex(workspace, `echo '${output}'`) }, () =>
			assert.rejects(Effect.runPromise(createSession("label")), RexError),
		);
	}
});
