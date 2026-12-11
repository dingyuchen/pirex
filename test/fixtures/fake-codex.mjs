#!/usr/bin/env node
// Fixture standing in for `codex exec --json`. It speaks the same JSONL event protocol as Codex 0.175 on stdout,
// reads the prompt from stdin (`-`), honours `-C <dir>`, and records every invocation (argv, pid, prompt) as one JSON
// line in $FAKE_CODEX_LOG. Markers in the prompt choose a behaviour:
//   [slow:MS]          wait MS milliseconds after turn.started (for interruption tests)
//   [protocol-error]   print a non-JSON line on stdout
//   [fail]             emit turn.failed and exit 1
//   [exit:N]           exit N without turn.completed
//   [no-complete]      exit 0 without turn.completed
//   [hang]             never finish (for cancellation tests)
//   [descendant]       first start a child in the same process group that ignores SIGTERM and has its own stdio
//                      (none of Codex's pipes); its PID is logged as `descendantPid`
// Otherwise it writes `pirex-fixture/<slug>.txt` in the workspace and reports it like Codex does.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (argv[0] !== "exec" || !argv.includes("--json")) {
	process.stderr.write("fake-codex: expected `exec --json`\n");
	process.exit(2);
}
const cdIndex = argv.indexOf("-C");
const workspace = cdIndex >= 0 ? argv[cdIndex + 1] : process.cwd();

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

let descendantPid;
if (prompt.includes("[descendant]")) {
	const descendant = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);"],
		{ stdio: "ignore" },
	);
	descendant.unref();
	descendantPid = descendant.pid;
	await sleep(200); // let it install its SIGTERM handler
}

const threadId = `fake-thread-${process.pid}`;
if (process.env.FAKE_CODEX_LOG) {
	fs.appendFileSync(
		process.env.FAKE_CODEX_LOG,
		`${JSON.stringify({ pid: process.pid, descendantPid, argv, workspace, prompt, threadId, at: new Date().toISOString() })}\n`,
	);
}
process.stderr.write("Reading additional input from stdin...\n");

emit({ type: "thread.started", thread_id: threadId });
emit({ type: "turn.started" });

const slow = /\[slow:(\d+)\]/.exec(prompt);
if (prompt.includes("[hang]")) {
	setInterval(() => {}, 1 << 30);
	await new Promise(() => {});
}
if (slow) await sleep(Number(slow[1]));
if (prompt.includes("[protocol-error]")) {
	process.stdout.write("this is not json\n");
	await sleep(50);
	emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
	process.exit(0);
}
if (prompt.includes("[fail]")) {
	emit({ type: "error", message: "simulated upstream failure" });
	emit({ type: "turn.failed", error: { message: "simulated upstream failure" } });
	process.exit(1);
}
const exit = /\[exit:(\d+)\]/.exec(prompt);
if (exit) {
	process.stderr.write("fake-codex: crashing on request\n");
	process.exit(Number(exit[1]));
}
if (prompt.includes("[no-complete]")) process.exit(0);

const slug =
	prompt
		.toLowerCase()
		.replace(/\[[^\]]*\]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40) || "task";
const relative = path.join("pirex-fixture", `${slug}.txt`);
fs.mkdirSync(path.join(workspace, "pirex-fixture"), { recursive: true });
fs.writeFileSync(path.join(workspace, relative), `${prompt.trim()}\n`);

const command = `printf %s > ${relative}`;
emit({ type: "item.started", item: { id: "item_0", type: "command_execution", command, status: "in_progress" } });
emit({
	type: "item.completed",
	item: { id: "item_0", type: "command_execution", command, aggregated_output: "", exit_code: 0, status: "completed" },
});
emit({
	type: "item.completed",
	item: { id: "item_1", type: "file_change", changes: [{ path: relative, kind: "add" }], status: "completed" },
});
emit({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: `Wrote ${relative}` } });
emit({
	type: "turn.completed",
	usage: { input_tokens: 42, cached_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0 },
});
