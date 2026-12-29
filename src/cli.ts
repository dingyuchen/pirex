import { Cause } from "effect";
import { Effect, fromPromise } from "./effect.ts";
import { childPaths, defaultStateDir, runPaths } from "./layout.ts";
import { displaySafe } from "./attachments.ts";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { AgentRefError, listAgents, registerAgent, unregisterAgent, agentsFile } from "./agents/registry.ts";
import { ACCESS_MODES, type Access } from "./agents/types.ts";
import { type ParentResult, Records } from "./domain.ts";
import { errorCode, errorMessage, readRecordLenient } from "./fsutil.ts";
import { StoreLockedError } from "./lock.ts";
import { childTerminalTitle, parentTerminalTitle, savedTerminalTitle, withTerminalTitle } from "./title.ts";

const USAGE = `pirex — a coding agent that delegates to other coding agents, each in its own interactive Rex pane

Agents run on the tools you're already signed in to: Codex (through \`codex app-server\`), Claude (through the Claude
Agent SDK and your Claude Code login), OpenCode (through \`opencode serve\`), or an Agent Client Protocol agent.

Usage:
  pirex [run options] [task...]        on a terminal: talk to a new run's parent agent here (interactive)
  pirex run [options] <task...>        create a run and drive its parent agent to an answer (batch)
  pirex attach <run> [--child ID]      reopen a run's parent, or one child's conversation, in this terminal
  pirex resume <run> [--continue]      drive a run again (deliver finished children, carry on cut-off work)
  pirex list [query] [--json]          find saved runs by task, agent or ID (newest first)
  pirex inspect <run> [--json]         show a run, its agents, workers, and results (read-only)
  pirex cancel <run> [--child ID]      ask unfinished children to stop
  pirex prune [--older-than 30d] [--dry-run] [--json]   delete finished runs last active before the cutoff
  pirex agents                         list the agents Pirex can run
  pirex agents add NAME [--env K=V] -- COMMAND [ARGS...]   register an ACP agent (e.g. gemini -- gemini --experimental-acp)
  pirex agents remove NAME             unregister an ACP agent
  pirex doctor [--json] [--timeout S]  check the runtime, Rex, agent CLIs and sign-ins, and registered ACP agents
  pirex worker --run-dir DIR --child ID [--launch N]   (internal) one child's worker; its Rex pane runs it
  pirex mcp --run-dir DIR [--child ID] (internal) stdio Code Mode for ACP

<run> is a run directory or a run ID under <state-dir>/runs.

Each delegated child opens in a Rex pane running its own interactive Pirex conversation: the task starts at once,
and whatever you type there steers it (Enter sends). Once its result reaches the parent, an idle delegated child
and its pane close automatically while keeping its saved conversation reopenable via /lineage or \`pirex attach\`.
If you follow up in the pane or reopen it later, use /exit to close the conversation.

run options:
  --agent AGENT            parent agent: codex, claude, opencode, or an ACP agent, optionally :MODEL
                           (codex:gpt-5.5, opencode:provider/model). Default: $PIREX_AGENT, else the model last chosen
                           with /model, else the first installed CLI in order: codex, claude, agy, opencode
  --child-agent AGENT      default agent for children (default: the parent's)
  --access full|supervised full (default): agents act without asking. supervised: what an agent's own policy would
                           ask about is put to you in its pane (y/n)
  --workspace DIR          workspace shared by the agents (default: current directory)
  --rex-session SESSION    open child panes in this Rex session (ID, label, or a block ID in it); default: a new
                           session "pirex <runId>" (interactive \`pirex\` inside Rex: the session holding your pane)
  --state-dir DIR          where runs live (default: <workspace>/.pirex)
  --task-file FILE         read the task from FILE (use - for batch stdin)
  --attach FILE            attach a file or image to the task (repeatable; up to 10, each up to 20 MB). Interactive:
                           it waits in the composer until you send the first message
  --max-worker-launches N  launches per child before it is reported missing (default 2)
  --no-auto-resume         when an account hits its usage limit, fail the work instead of waiting for the reset and
                           carrying on (default: wait, when the reset time is known; /continue or /cancel in the pane)
  --json                   (run) print the result as JSON

Exit codes: 0 answered, 1 error, 2 usage, 3 locked by another Pirex process, 4 run ended without an answer,
5 (worker) its launch was given up or replaced by the parent, so it ran nothing.`;

/** `parseArgs` defaults must be mutable arrays, so this is typed rather than an `as const` literal. */
const noStrings: string[] = [];

const common = {
	"state-dir": { type: "string" },
	workspace: { type: "string" },
	json: { type: "boolean", default: false },
	help: { type: "boolean", short: "h", default: false },
} as const;

function usage(message?: string): number {
	if (message) console.error(`pirex: ${message}\n`);
	console.error(USAGE);
	return 2;
}

function printResult(result: ParentResult, json: boolean): number {
	if (json) console.log(JSON.stringify(result, null, 2));
	else if (result.status === "done") console.log(result.answer);
	else
		console.log(
			`Run ${result.runId} ended ${result.status}${result.reason ? `: ${result.reason}` : ""}${result.answer ? `\n${result.answer}` : ""}`,
		);
	return result.status === "done" ? 0 : 4;
}

const runOptions = {
	...common,
	agent: { type: "string" },
	"child-agent": { type: "string" },
	access: { type: "string" },
	"rex-session": { type: "string" },
	"task-file": { type: "string" },
	attach: { type: "string", multiple: true, default: noStrings },
	"max-worker-launches": { type: "string" },
	// Accepted for older callers. Worker panes now always close on exit.
	"close-worker-panes": { type: "boolean", default: false },
	"no-auto-resume": { type: "boolean", default: false },
} as const;

const isTerminal = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);
const isAccess = (value: string): value is Access => (ACCESS_MODES as readonly string[]).includes(value);

function initialParentTitle(runDir: string): string | undefined {
	const run = readRecordLenient(Records.run, runPaths(runDir).manifest);
	return run ? (savedTerminalTitle(runDir) ?? parentTerminalTitle(run.workspace)) : undefined;
}

function initialChildTitle(runDir: string, childId: string): string {
	const child = readRecordLenient(Records.child, childPaths(runDir, childId).manifest);
	return childTerminalTitle(childId, child?.name);
}

/** A count option's value: undefined when absent, NaN when it is not a whole number of at least `min`. */
function countOption(value: string | undefined, min: number): number | undefined {
	if (value === undefined) return undefined;
	const n = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
	return Number.isSafeInteger(n) && n >= min ? n : NaN;
}

/** `pirex run` (batch), or plain `pirex` (interactive: the parent conversation in this terminal). */
const runCommand = Effect.fnUntraced(function* (
	args: string[],
	{ interactive }: { interactive: boolean },
): Effect.fn.Return<number, unknown> {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: runOptions });
	if (values.help) return (usage(), 0);
	const taskFile = values["task-file"];
	if (interactive && taskFile === "-") return usage("stdin tasks require pirex run");
	const task = taskFile ? fs.readFileSync(taskFile === "-" ? 0 : taskFile, "utf8") : positionals.join(" ");
	if (!interactive && !task.trim()) return usage("a task is required");
	if (interactive && !isTerminal())
		return usage("plain `pirex` is interactive and needs a terminal; use `pirex run <task>`");
	const access = values.access;
	if (access !== undefined && !isAccess(access)) return usage(`--access is full or supervised, not "${access}"`);
	const maxWorkerLaunches = countOption(values["max-worker-launches"], 1);
	if (Number.isNaN(maxWorkerLaunches)) {
		return usage(`--max-worker-launches takes a whole number of at least 1, not "${values["max-worker-launches"]}"`);
	}
	const { createRun, driveParent, interactiveParent } = yield* fromPromise(() => import("./parent.ts"));
	const runDir = yield* createRun({
		task: interactive ? null : task,
		agent: values.agent,
		childAgent: values["child-agent"],
		access,
		workspace: values.workspace,
		stateDir: values["state-dir"],
		rexSession: values["rex-session"],
		sessionOfCaller: interactive,
		maxWorkerLaunches,
		keepWorkerPanes: !values["close-worker-panes"],
		autoResume: !values["no-auto-resume"],
		// Interactive: the files go in the composer instead, with the first message.
		attachments: interactive ? [] : values.attach,
	});
	if (interactive) {
		const title = initialParentTitle(runDir);
		return yield* withTerminalTitle(title, () =>
			interactiveParent(runDir, {
				freshParent: true,
				respectTarget: Boolean(values["rex-session"]),
				task: task.trim() || undefined,
				attach: values.attach,
			}),
		);
	}
	console.error(`pirex: run ${runDir}`);
	return printResult(yield* driveParent(runDir), values.json);
});

function agentsCommand(args: string[]): number {
	const [sub, ...rest] = args;
	if (sub === "--help" || sub === "-h" || sub === "help") return (usage(), 0);
	if (sub === undefined || sub === "list") {
		for (const agent of listAgents()) {
			console.log(`${agent.available ? "✓" : "✗"} ${agent.name.padEnd(12)} ${agent.kind.padEnd(17)} ${agent.command}`);
		}
		console.log(`\nACP agents are registered in ${agentsFile()}`);
		return 0;
	}
	if (sub === "add") {
		const dash = rest.indexOf("--");
		if (dash < 0) return usage("agents add NAME [--env K=V] -- COMMAND [ARGS...]");
		const { values, positionals } = parseArgs({
			args: rest.slice(0, dash),
			allowPositionals: true,
			options: { env: { type: "string", multiple: true, default: noStrings } },
		});
		const [name] = positionals;
		const [command, ...commandArgs] = rest.slice(dash + 1);
		if (!name || !command || positionals.length !== 1) return usage("agents add NAME [--env K=V] -- COMMAND [ARGS...]");
		const env: Record<string, string> = {};
		for (const pair of values.env) {
			const eq = pair.indexOf("=");
			if (eq <= 0) return usage(`--env expects NAME=VALUE, got "${pair}"`);
			env[pair.slice(0, eq)] = pair.slice(eq + 1);
		}
		const file = registerAgent(name, { command, args: commandArgs, env });
		console.log(`registered ${name} in ${file}`);
		return 0;
	}
	if (sub === "remove" && rest.length === 1 && rest[0]) {
		console.log(unregisterAgent(rest[0]) ? `removed ${rest[0]}` : `no agent ${rest[0]}`);
		return 0;
	}
	return usage(`unknown agents command "${sub}"`);
}

type SavedRunCommand = "resume" | "inspect" | "attach" | "cancel";

function parseSavedRun(command: SavedRunCommand, args: string[]) {
	const config = { args, allowPositionals: true } as const;
	switch (command) {
		case "resume":
			return {
				command,
				...parseArgs({ ...config, options: { ...common, continue: { type: "boolean", default: false } } }),
			};
		case "inspect":
			return {
				command,
				...parseArgs({ ...config, options: { ...common, "no-rex": { type: "boolean", default: false } } }),
			};
		case "attach":
		case "cancel":
			return { command, ...parseArgs({ ...config, options: { ...common, child: { type: "string" } } }) };
	}
}

const savedRunCommand = Effect.fnUntraced(function* ({
	command,
	values,
	positionals,
}: ReturnType<typeof parseSavedRun>): Effect.fn.Return<number, unknown> {
	if (values.help) return (usage(), 0);
	const [target] = positionals;
	if (target === undefined || positionals.length !== 1) return usage(`${command} takes one <run>`);
	if (command === "attach" && !isTerminal()) return usage("attach is interactive and needs a terminal");

	const { driveParent, interactiveParent, resolveRunDir } = yield* fromPromise(() => import("./parent.ts"));
	const runDir = resolveRunDir(target, { stateDir: values["state-dir"], workspace: values.workspace });
	if (command === "resume") {
		console.error(`pirex: resuming ${runDir}`);
		return printResult(yield* driveParent(runDir, { continueRun: values.continue }), values.json);
	}
	if (command === "inspect") {
		const { formatInspection, inspectRun } = yield* fromPromise(() => import("./inspect.ts"));
		const view = yield* inspectRun(runDir, { rexStatus: !values["no-rex"] });
		console.log(values.json ? JSON.stringify(view, null, 2) : formatInspection(view));
		return 0;
	}
	if (command === "attach") {
		if (!values.child) {
			const title = initialParentTitle(runDir);
			return yield* withTerminalTitle(title, () => interactiveParent(runDir));
		}
		const { runWorker } = yield* fromPromise(() => import("./worker.ts"));
		const title = initialChildTitle(runDir, values.child);
		return yield* withTerminalTitle(title, () => runWorker({ runDir, childId: values.child!, interactive: true }));
	}
	const { cancelChildren } = yield* fromPromise(() => import("./children.ts"));
	const requested = cancelChildren(runDir, values.child);
	console.log(requested.length ? `cancellation requested for ${requested.join(", ")}` : "no unfinished children");
	return 0;
});

const main = Effect.fnUntraced(function* (argv: string[]): Effect.fn.Return<number, unknown> {
	const [command, ...rest] = argv;
	if (command === "help" || command === "--help" || command === "-h") return (usage(), 0);
	// Internal: how the OpenCode server starts outside its pane (see agents/opencode-server.ts).
	if (process.platform === "win32" && command === "windows-background") {
		const { runInBackground } = yield* fromPromise(() => import("./windows.ts"));
		return yield* runInBackground(rest.slice(2), rest[0]!, process.env);
	}
	switch (command) {
		case "run":
			return yield* runCommand(rest, { interactive: false });
		case "resume":
		case "inspect":
		case "attach":
		case "cancel":
			return yield* savedRunCommand(parseSavedRun(command, rest));
		case "list": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
			if (values.help) return (usage(), 0);
			const { listRuns } = yield* fromPromise(() => import("./inspect.ts"));
			const runs = listRuns(
				values["state-dir"] ?? defaultStateDir(values.workspace ?? process.cwd()),
				positionals.join(" "),
			);
			if (values.json) console.log(JSON.stringify(runs, null, 2));
			else if (!runs.length) console.log("No matching runs");
			else
				for (const run of runs) {
					const task = displaySafe(run.task?.replace(/\s+/g, " ") || "(no task)", 100);
					console.log(`${displaySafe(run.runId)}  ${run.status.padEnd(10)}  ${displaySafe(run.agent)}  ${task}`);
				}
			return 0;
		}
		case "prune": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, "older-than": { type: "string" }, "dry-run": { type: "boolean", default: false } },
			});
			if (values.help) return (usage(), 0);
			if (positionals.length) return usage("prune takes no <run>; it looks at every run under the state directory");
			const { DEFAULT_PRUNE_AGE, formatPrune, parseAge, pruneRuns } = yield* fromPromise(() => import("./prune.ts"));
			const olderThan = values["older-than"] ?? DEFAULT_PRUNE_AGE;
			if (parseAge(olderThan) === undefined)
				return usage(`--older-than takes an age such as 30d, 12h or 90m, not "${olderThan}"`);
			const stateDir = values["state-dir"] ?? defaultStateDir(path.resolve(values.workspace ?? process.cwd()));
			const report = yield* pruneRuns(stateDir, { olderThan, dryRun: values["dry-run"] });
			console.log(values.json ? JSON.stringify(report, null, 2) : formatPrune(report));
			return report.kept.some(run => run.reason === "failed") ? 1 : 0;
		}
		case "agents":
			return agentsCommand(rest);
		case "doctor": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, timeout: { type: "string" } },
			});
			if (values.help) return (usage(), 0);
			if (positionals.length) return usage("doctor takes no arguments");
			const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
			if (seconds !== undefined && !(Number.isFinite(seconds) && seconds > 0))
				return usage("--timeout takes a number of seconds");
			const { doctor, formatReport } = yield* fromPromise(() => import("./doctor.ts"));
			const workspace = values.workspace ?? process.cwd();
			const report = yield* doctor({
				workspace,
				stateDir: values["state-dir"] ?? defaultStateDir(workspace),
				...(seconds === undefined ? {} : { timeoutMs: seconds * 1000 }),
			});
			console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
			return report.ok ? 0 : 1;
		}
		case "worker": {
			const { values } = parseArgs({
				args: rest,
				options: { "run-dir": { type: "string" }, child: { type: "string" }, launch: { type: "string" } },
			});
			const runDir = values["run-dir"];
			const childId = values.child;
			if (!runDir || !childId) return usage("worker needs --run-dir and --child");
			const launch = values.launch === undefined ? undefined : Number(values.launch);
			if (launch !== undefined && !(Number.isInteger(launch) && launch > 0))
				return usage("--launch takes a launch number");
			const { runWorker } = yield* fromPromise(() => import("./worker.ts"));
			if (!isTerminal()) return yield* runWorker({ runDir, childId, launch });
			const title = initialChildTitle(runDir, childId);
			return yield* withTerminalTitle(title, () => runWorker({ runDir, childId, launch }));
		}
		case "mcp": {
			const { values } = parseArgs({
				args: rest,
				options: {
					"run-dir": { type: "string" },
					child: { type: "string" },
					"fresh-parent": { type: "boolean" },
					shared: { type: "boolean" },
				},
			});
			if (!values["run-dir"]) return usage("mcp needs --run-dir");
			const { serveMcp } = yield* fromPromise(() => import("./mcp.ts"));
			return yield* serveMcp(values["run-dir"], values.child, values["fresh-parent"], values.shared);
		}
		default:
			// Plain `pirex`, with run options or a task but no command.
			if (command === undefined && !isTerminal()) return usage();
			return yield* runCommand(argv, { interactive: true });
	}
});

export function cli(argv: string[]): Effect.Effect<number> {
	return main(argv).pipe(Effect.catchCause(cause => Effect.sync(() => reportError(Cause.squash(cause)))));
}

function reportError(error: unknown): number {
	if (error instanceof StoreLockedError || error instanceof AgentRefError) {
		console.error(`pirex: ${error.message}`);
		return error instanceof StoreLockedError ? 3 : 2;
	}
	if (errorCode(error)?.startsWith("ERR_PARSE_ARGS")) return usage(errorMessage(error));
	const debug = process.env["PIREX_DEBUG"] === "1";
	console.error(`pirex: ${debug && error instanceof Error ? (error.stack ?? error.message) : errorMessage(error)}`);
	return 1;
}
