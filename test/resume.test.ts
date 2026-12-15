// Exercise the real CLI, OpenTUI focus handling and signal shutdown in a private PTY.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runPaths } from "../src/layout.js";
import { PIREX_COMMAND } from "../src/pane.js";
import { resumeSequence } from "../src/resume.js";

test.skipIf(process.platform === "win32")(
	"OSC 7577 follows committed thread switches and survives hangup until explicit exit",
	async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-resume-"));
		const token = "t".repeat(22);
		const agents = path.join(cwd, "agents.json");
		const rex = path.join(cwd, "rex");
		const env = {
			...process.env,
			OSC7577_TOKEN: token,
			PIREX_AGENTS_FILE: agents,
			PIREX_REX_BIN: rex,
			TERM: "xterm-256color",
		};
		const run = (id: string) => path.join(cwd, ".pirex", "runs", id);
		const open = async (id: "first" | "second") => {
			let output = "";
			const child = Bun.spawn([...PIREX_COMMAND, "attach", run(id)], {
				cwd,
				env,
				terminal: {
					cols: 100,
					rows: 30,
					data(_, data) {
						output += Buffer.from(data).toString();
					},
				},
			});
			const wait = async (stage: string, condition: () => boolean) => {
				for (let i = 0; i < 500 && !condition() && child.exitCode === null; i++) await Bun.sleep(10);
				assert.ok(condition(), `${id}: waiting for ${stage}\n${output.slice(-1500)}`);
			};
			const records = () =>
				Array.from(output.matchAll(/\x1b\]7577;pid=\d+:time=(\d+):[^\x1b]+\x1b\\/g), ([seq, time]) => {
					for (const name of ["first", "second", "clear"]) {
						if (
							seq ===
							resumeSequence(token, child.pid, Number(time), name === "clear" ? undefined : { runDir: run(name), cwd })
						)
							return name;
					}
					throw new Error("unexpected resume command or signature");
				});
			try {
				await wait("initial registration", () => records().length > 0);
				assert.deepEqual(records(), [id]);
				const tty = child.terminal;
				assert.ok(tty);
				if (id === "first") {
					tty.write("\x1b[O\x1b[I");
					await wait("registration on focus", () => records().length >= 2);
					assert.deepEqual(records(), ["first", "first"]);
					// The renderer accepts focus reports while the opening task is still running, but /resume requires idle.
					const { result } = runPaths(run(id));
					await wait("opening task to settle", () => fs.existsSync(result));
					tty.write("/resume second\r");
					await wait("thread picker", () => output.includes("Resume a thread"));
					tty.write("\r");
					// The commit publishes immediately, then the replacement renderer registers.
					await wait(
						"switch commit and replacement registration",
						() => records().filter(name => name === "second").length >= 2,
					);
					child.kill("SIGHUP");
				} else tty.write("\x04");
				await wait("process exit", () => child.exitCode !== null);
				await child.exited;
				return records();
			} finally {
				if (child.exitCode === null) child.kill();
				child.terminal?.close();
				await child.exited;
			}
		};
		try {
			fs.writeFileSync(rex, '#!/bin/sh\ntest -z "$OSC7577_TOKEN" || exit 1\necho \'{"session_id":"offline"}\'\n', {
				mode: 0o755,
			});
			fs.writeFileSync(
				agents,
				JSON.stringify({
					agents: {
						fake: {
							command: process.execPath,
							args: [path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts")],
							env: {},
						},
					},
				}),
			);
			for (const id of ["first", "second"]) {
				fs.mkdirSync(run(id), { recursive: true });
				fs.writeFileSync(
					path.join(run(id), "run.json"),
					JSON.stringify({
						runId: id,
						createdAt: new Date().toISOString(),
						workspace: cwd,
						task: id,
						agent: "fake",
						childAgent: null,
						access: "full",
						rex: { sessionId: "offline", created: false },
						maxWorkerLaunches: null,
						keepWorkerPanes: false,
					}),
				);
			}
			assert.deepEqual(await open("first"), ["first", "first", "second", "second"]);
			assert.deepEqual(await open("second"), ["second", "clear"]);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);
