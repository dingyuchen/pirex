import { defaultStateDir } from "./layout.js";
import { displaySafe } from "./attachments.js";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { AgentRefError } from "./agents/registry.js";
import { ACCESS_MODES, type Access } from "./agents/types.js";
import type { ParentResult } from "./domain.js";
import { errorCode, errorMessage } from "./fsutil.js";
import { StoreLockedError } from "./lock.js";

const USAGE = `pirex — a coding agent that delegates to other coding agents, each in its own interactive Rex pane

Agents run on the tools you're already signed in to: Codex (through \`codex app-server\`), Claude (through the Claude
Agent SDK and your Claude Code login), or any Agent Client Protocol agent you register. Pirex needs no API keys.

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
  pirex mcp --run-dir DIR [--child ID] (internal) the pane’s MCP tools

<run> is a run directory or a run ID under <state-dir>/runs.

Each delegated child opens in a Rex pane running its own interactive Pirex conversation: the task starts at once,
and whatever you type there steers it (Enter sends). After the task the child stays at its prompt for more turns;
/exit leaves it for a shell in the workspace. The parent gets each child's result as a message when its work ends.

run options:
  --agent AGENT            parent agent: codex, claude, or a registered ACP agent, optionally :MODEL
                           (codex:gpt-5.5, claude:claude-opus-5-5). Default: $PIREX_AGENT, else codex when installed,
                           else claude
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
  --max-children N         children the parent may delegate in this run, in all (default 8)
  --max-concurrent-children N
                           children that may work at once (default 4); a child stops counting once its result is in
  --close-worker-panes     close a child's pane when its worker exits, instead of leaving a shell in it
  --no-auto-resume         when an account hits its usage limit, fail the work instead of waiting for the reset and
                           carrying on (default: wait, when the reset time is known; /resume or /cancel in the pane)
  --json                   (run) print the result as JSON

Exit codes: 0 answered, 1 error, 2 usage, 3 locked by another Pirex process, 4 run ended without an answer,
5 (worker) its launch was given up or replaced by the parent, so it ran nothing.`;

/** `parseArgs` defaults must be mutable arrays, so this is typed rather than an `as const` literal. */
const noStrings: string[] = [];

const COMMANDS = new Set(["run", "list", "attach", "resume", "inspect", "cancel", "prune", "agents", "doctor", "worker", "mcp"]);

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
	else console.log(`Run ${result.runId} ended ${result.status}${result.reason ? `: ${result.reason}` : ""}${result.answer ? `\n${result.answer}` : ""}`);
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
	"max-children": { type: "string" },
	"max-concurrent-children": { type: "string" },
	"close-worker-panes": { type: "boolean", default: false },
	"no-auto-resume": { type: "boolean", default: false },
} as const;

const isTerminal = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);
const isAccess = (value: string): value is Access => (ACCESS_MODES as readonly string[]).includes(value);

/** A count option's value: undefined when absent, NaN when it is not a whole number of at least `min`. */
function countOption(value: string | undefined, min: number): number | undefined {
	if (value === undefined) return undefined;
	const n = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
	return Number.isSafeInteger(n) && n >= min ? n : NaN;
}

/** `pirex run` (batch), or plain `pirex` (interactive: the parent conversation in this terminal). */
async function runCommand(args: string[], { interactive }: { interactive: boolean }): Promise<number> {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: runOptions });
	if (values.help) return usage(), 0;
	const taskFile = values["task-file"];
	if (interactive && taskFile === "-") return usage("stdin tasks require pirex run");
	const task = taskFile ? fs.readFileSync(taskFile === "-" ? 0 : taskFile, "utf8") : positionals.join(" ");
	if (!interactive && !task.trim()) return usage("a task is required");
	if (interactive && !isTerminal()) return usage("plain `pirex` is interactive and needs a terminal; use `pirex run <task>`");
	const access = values.access;
	if (access !== undefined && !isAccess(access)) return usage(`--access is full or supervised, not "${access}"`);
	const maxChildren = countOption(values["max-children"], 0);
	if (Number.isNaN(maxChildren)) return usage(`--max-children takes a whole number, not "${values["max-children"]}"`);
	const maxConcurrentChildren = countOption(values["max-concurrent-children"], 1);
	if (Number.isNaN(maxConcurrentChildren)) {
		return usage(`--max-concurrent-children takes a whole number of at least 1, not "${values["max-concurrent-children"]}"`);
	}
	const { createRun, driveParent, interactiveParent } = await import("./parent.js");
	const maxWorkerLaunches = values["max-worker-launches"];
	const runDir = await createRun({
		task: interactive ? null : task,
		agent: values.agent,
		childAgent: values["child-agent"],
		access,
		workspace: values.workspace,
		stateDir: values["state-dir"],
		rexSession: values["rex-session"],
		sessionOfCaller: interactive,
		maxWorkerLaunches: maxWorkerLaunches ? Number(maxWorkerLaunches) : undefined,
		maxChildren,
		maxConcurrentChildren,
		keepWorkerPanes: !values["close-worker-panes"],
		autoResume: !values["no-auto-resume"],
		// Interactive: the files go in the composer instead, with the first message.
		attachments: interactive ? [] : values.attach,
	});
	if (interactive) return interactiveParent(runDir, { task: task.trim() || undefined, attach: values.attach });
	console.error(`pirex: run ${runDir}`);
	return printResult(await driveParent(runDir), values.json);
}

async function agentsCommand(args: string[]): Promise<number> {
	const { listAgents, registerAgent, unregisterAgent, agentsFile } = await import("./agents/registry.js");
	const [sub, ...rest] = args;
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

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (command === "help" || command === "--help" || command === "-h") return usage(), 0;
	// Plain `pirex`, with run options or a task but no command: the interactive coding agent.
	if (command === undefined || command.startsWith("-") || !COMMANDS.has(command)) {
		if (command === undefined && !isTerminal()) return usage();
		return runCommand(argv, { interactive: true });
	}

	switch (command) {
		case "run":
			return runCommand(rest, { interactive: false });
		case "resume": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, continue: { type: "boolean", default: false } } });
			const [target] = positionals;
			if (values.help || target === undefined || positionals.length !== 1) return usage(values.help ? undefined : "resume takes one <run>");
			const { driveParent, resolveRunDir } = await import("./parent.js");
			const runDir = resolveRunDir(target, { stateDir: values["state-dir"], workspace: values.workspace });
			console.error(`pirex: resuming ${runDir}`);
			return printResult(await driveParent(runDir, { continueRun: values.continue }), values.json);
		}
		case "list": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
			if (values.help) return usage(), 0;
			const { listRuns } = await import("./inspect.js");
			const runs = listRuns(values["state-dir"] ?? defaultStateDir(values.workspace ?? process.cwd()), positionals.join(" "));
			if (values.json) console.log(JSON.stringify(runs, null, 2));
			else if (!runs.length) console.log("No matching runs");
			else for (const run of runs) {
				const task = displaySafe(run.task?.replace(/\s+/g, " ") || "(no task)", 100);
				console.log(`${displaySafe(run.runId)}  ${run.status.padEnd(10)}  ${displaySafe(run.agent)}  ${task}`);
			}
			return 0;
		}
		case "inspect": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, "no-rex": { type: "boolean", default: false } } });
			const [target] = positionals;
			if (values.help || target === undefined || positionals.length !== 1) return usage(values.help ? undefined : "inspect takes one <run>");
			const { resolveRunDir } = await import("./parent.js");
			const { formatInspection, inspectRun } = await import("./inspect.js");
			const runDir = resolveRunDir(target, { stateDir: values["state-dir"], workspace: values.workspace });
			const view = await inspectRun(runDir, { rexStatus: !values["no-rex"] });
			console.log(values.json ? JSON.stringify(view, null, 2) : formatInspection(view));
			return 0;
		}
		case "cancel": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, child: { type: "string" } } });
			const [target] = positionals;
			if (values.help || target === undefined || positionals.length !== 1) return usage(values.help ? undefined : "cancel takes one <run>");
			const { resolveRunDir } = await import("./parent.js");
			const { cancelChildren } = await import("./children.js");
			const runDir = resolveRunDir(target, { stateDir: values["state-dir"], workspace: values.workspace });
			const requested = cancelChildren(runDir, values.child);
			console.log(requested.length ? `cancellation requested for ${requested.join(", ")}` : "no unfinished children");
			return 0;
		}
		case "prune": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, "older-than": { type: "string" }, "dry-run": { type: "boolean", default: false } },
			});
			if (values.help) return usage(), 0;
			if (positionals.length) return usage("prune takes no <run>; it looks at every run under the state directory");
			const { DEFAULT_PRUNE_AGE, formatPrune, parseAge, pruneRuns } = await import("./prune.js");
			const olderThan = values["older-than"] ?? DEFAULT_PRUNE_AGE;
			if (parseAge(olderThan) === undefined) return usage(`--older-than takes an age such as 30d, 12h or 90m, not "${olderThan}"`);
			const stateDir = values["state-dir"] ?? defaultStateDir(path.resolve(values.workspace ?? process.cwd()));
			const report = pruneRuns(stateDir, { olderThan, dryRun: values["dry-run"] });
			console.log(values.json ? JSON.stringify(report, null, 2) : formatPrune(report));
			return report.kept.some((run) => run.reason === "failed") ? 1 : 0;
		}
		case "attach": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, child: { type: "string" } } });
			const [target] = positionals;
			if (values.help || target === undefined || positionals.length !== 1) return usage(values.help ? undefined : "attach takes one <run>");
			if (!isTerminal()) return usage("attach is interactive and needs a terminal");
			const { interactiveParent, resolveRunDir } = await import("./parent.js");
			const runDir = resolveRunDir(target, { stateDir: values["state-dir"], workspace: values.workspace });
			if (!values.child) return interactiveParent(runDir);
			const { runWorker } = await import("./worker.js");
			return runWorker({ runDir, childId: values.child, interactive: true });
		}
		case "agents":
			return agentsCommand(rest);
		case "doctor": {
			const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, timeout: { type: "string" } } });
			if (values.help) return usage(), 0;
			if (positionals.length) return usage("doctor takes no arguments");
			const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
			if (seconds !== undefined && !(Number.isFinite(seconds) && seconds > 0)) return usage("--timeout takes a number of seconds");
			const { doctor, formatReport } = await import("./doctor.js");
			const workspace = values.workspace ?? process.cwd();
			const report = await doctor({
				workspace,
				stateDir: values["state-dir"] ?? defaultStateDir(workspace),
				...(seconds === undefined ? {} : { timeoutMs: seconds * 1000 }),
			});
			console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
			return report.ok ? 0 : 1;
		}
		case "worker": {
			const { values } = parseArgs({ args: rest, options: { "run-dir": { type: "string" }, child: { type: "string" }, launch: { type: "string" } } });
			const runDir = values["run-dir"];
			const childId = values.child;
			if (!runDir || !childId) return usage("worker needs --run-dir and --child");
			const launch = values.launch === undefined ? undefined : Number(values.launch);
			if (launch !== undefined && !(Number.isInteger(launch) && launch > 0)) return usage("--launch takes a launch number");
			const { runWorker } = await import("./worker.js");
			return runWorker({ runDir, childId, launch });
		}
		case "mcp": {
			const { values } = parseArgs({ args: rest, options: { "run-dir": { type: "string" }, child: { type: "string" } } });
			if (!values["run-dir"]) return usage("mcp needs --run-dir");
			const { serveMcp } = await import("./mcp.js");
			return serveMcp(values["run-dir"], values.child);
		}
		default:
			return usage(`unknown command "${command}"`);
	}
}

export async function cli(argv: string[]): Promise<number> {
	try {
		return await main(argv);
	} catch (error) {
		if (error instanceof StoreLockedError) {
			console.error(`pirex: ${error.message}`);
			return 3;
		}
		if (error instanceof AgentRefError) {
			console.error(`pirex: ${error.message}`);
			return 2;
		}
		if (errorCode(error)?.startsWith("ERR_PARSE_ARGS")) return usage(errorMessage(error));
		const debug = process.env["PIREX_DEBUG"] === "1";
		console.error(`pirex: ${debug && error instanceof Error ? (error.stack ?? error.message) : errorMessage(error)}`);
		return 1;
	}
}
