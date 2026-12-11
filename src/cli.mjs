import fs from "node:fs";
import { parseArgs } from "node:util";
import { StoreLockedError } from "./lock.mjs";
import { DEFAULT_MODEL_CANDIDATES, ModelSelectionError } from "./models.mjs";

const USAGE = `pirex — a coding agent that delegates to durable Pi agents, each in its own interactive Rex pane

Usage:
  pirex [run options] [task...]        on a terminal: talk to a new run's parent agent here (interactive)
  pirex run [options] <task...>        create a run and drive its parent agent to an answer (batch)
  pirex attach <run> [--child ID]      open a run's parent, or one child's conversation, in this terminal
  pirex resume <run> [--continue]      reopen a run's parent store and drive it again
  pirex inspect <run> [--json]         show a run, its stores, workers, and results (read-only)
  pirex cancel <run> [--child ID]      ask workers to cancel their children
  pirex models [--all]                 list models whose provider has credentials
  pirex worker --run-dir DIR --child ID [--launch N]   (internal) one child's worker; its Rex pane runs it

<run> is a run directory or a run ID under <state-dir>/runs.

Each delegated child opens in a Rex pane running its own interactive Pirex conversation: the task starts at once,
and whatever you type there steers it (Enter sends). After the task the child stays at its prompt for more turns;
/exit leaves it for a shell in the workspace. The parent gets the task's result as soon as it settles.

run options:
  --model MODEL            parent model, provider/modelId (or a model ID with --provider)
                           default: $PIREX_MODEL, else the first of ${DEFAULT_MODEL_CANDIDATES.join(", ")}
                           whose provider has credentials
  --provider PROVIDER      parent provider
  --child-model MODEL      default child model, provider/modelId or a model ID of the parent's provider
  --workspace DIR          workspace shared by the children (default: current directory)
  --rex-session SESSION    open child panes in this Rex session (ID, label, or a block ID in it); default: a new
                           session "pirex <runId>" (interactive \`pirex\` inside Rex: the session holding your pane)
  --state-dir DIR          where runs live (default: <workspace>/.pirex)
  --task-file FILE         read the task from FILE
  --codex-bin PATH         coding CLI binary (default: codex)
  --codex-arg ARG          extra argument for \`codex exec\` (repeatable; e.g. --codex-arg=--sandbox=workspace-write)
  --codex-env NAME=VALUE   extra environment for Codex (repeatable; stored in run.json, so never secrets)
  --max-worker-launches N  launches per child before it is reported missing (default 2)
  --close-worker-panes     close a child's pane when its worker exits, instead of leaving a shell in it
  --json                   (run) print the result as JSON

Exit codes: 0 answered, 1 error, 2 usage, 3 store locked by another writer, 4 run ended unanswered,
5 (worker) its launch was given up or replaced by the parent, so it ran nothing.`;

const COMMANDS = new Set(["run", "attach", "resume", "inspect", "cancel", "models", "worker"]);

const common = {
	"state-dir": { type: "string" },
	workspace: { type: "string" },
	json: { type: "boolean", default: false },
	help: { type: "boolean", short: "h", default: false },
};

function usage(message) {
	if (message) console.error(`pirex: ${message}\n`);
	console.error(USAGE);
	return 2;
}

function printResult(result, json) {
	if (json) console.log(JSON.stringify(result, null, 2));
	else if (result.status === "done") console.log(result.answer);
	else console.log(`Run ${result.runId} ended ${result.status}: ${result.reason ?? ""} ${result.detail ?? ""}`.trim());
	return result.status === "done" ? 0 : 4;
}

const runOptions = {
	...common,
	model: { type: "string" },
	provider: { type: "string" },
	"child-model": { type: "string" },
	"rex-session": { type: "string" },
	"task-file": { type: "string" },
	"codex-bin": { type: "string" },
	"codex-arg": { type: "string", multiple: true, default: [] },
	"codex-env": { type: "string", multiple: true, default: [] },
	"max-worker-launches": { type: "string" },
	"close-worker-panes": { type: "boolean", default: false },
};

const isTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** `pirex run` (batch), or plain `pirex` (interactive: the parent conversation in this terminal). */
async function runCommand(args, { interactive }) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: runOptions });
	if (values.help) return usage(), 0;
	const task = values["task-file"] ? fs.readFileSync(values["task-file"], "utf8") : positionals.join(" ");
	if (!interactive && !task.trim()) return usage("a task is required");
	if (interactive && !isTerminal()) return usage("plain `pirex` is interactive and needs a terminal; use `pirex run <task>`");
	const codexEnv = {};
	for (const pair of values["codex-env"]) {
		const eq = pair.indexOf("=");
		if (eq <= 0) return usage(`--codex-env expects NAME=VALUE, got "${pair}"`);
		codexEnv[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	const { createRun, driveParent, interactiveParent } = await import("./parent.mjs");
	const runDir = await createRun({
		task: interactive ? null : task,
		model: values.model,
		provider: values.provider,
		childModel: values["child-model"],
		workspace: values.workspace,
		stateDir: values["state-dir"],
		rexSession: values["rex-session"],
		sessionOfCaller: interactive,
		codexBin: values["codex-bin"],
		codexArgs: values["codex-arg"],
		codexEnv,
		maxWorkerLaunches: values["max-worker-launches"] ? Number(values["max-worker-launches"]) : undefined,
		keepWorkerPanes: !values["close-worker-panes"],
	});
	if (interactive) return interactiveParent(runDir, { task: task.trim() || undefined });
	console.error(`pirex: run ${runDir}`);
	return printResult(await driveParent(runDir), values.json);
}

async function main(argv) {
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
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, continue: { type: "boolean", default: false } },
			});
			if (values.help || positionals.length !== 1) return usage(values.help ? undefined : "resume takes one <run>");
			const { driveParent, resolveRunDir } = await import("./parent.mjs");
			const runDir = resolveRunDir(positionals[0], { stateDir: values["state-dir"], workspace: values.workspace });
			console.error(`pirex: resuming ${runDir}`);
			return printResult(await driveParent(runDir, { continueRun: values.continue }), values.json);
		}
		case "inspect": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, "no-rex": { type: "boolean", default: false } },
			});
			if (values.help || positionals.length !== 1) return usage(values.help ? undefined : "inspect takes one <run>");
			const { resolveRunDir } = await import("./parent.mjs");
			const { formatInspection, inspectRun } = await import("./inspect.mjs");
			const runDir = resolveRunDir(positionals[0], { stateDir: values["state-dir"], workspace: values.workspace });
			const view = await inspectRun(runDir, { rexStatus: !values["no-rex"] });
			console.log(values.json ? JSON.stringify(view, null, 2) : formatInspection(view));
			return 0;
		}
		case "cancel": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, child: { type: "string" } },
			});
			if (values.help || positionals.length !== 1) return usage(values.help ? undefined : "cancel takes one <run>");
			const { cancelChildren, resolveRunDir } = await import("./parent.mjs");
			const runDir = resolveRunDir(positionals[0], { stateDir: values["state-dir"], workspace: values.workspace });
			const requested = cancelChildren(runDir, values.child);
			console.log(requested.length ? `cancellation requested for ${requested.join(", ")}` : "no unfinished children");
			return 0;
		}
		case "attach": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: { ...common, child: { type: "string" } },
			});
			if (values.help || positionals.length !== 1) return usage(values.help ? undefined : "attach takes one <run>");
			if (!isTerminal()) return usage("attach is interactive and needs a terminal");
			const { interactiveParent, resolveRunDir } = await import("./parent.mjs");
			const runDir = resolveRunDir(positionals[0], { stateDir: values["state-dir"], workspace: values.workspace });
			if (!values.child) return interactiveParent(runDir);
			const { runWorker } = await import("./worker.mjs");
			return runWorker({ runDir, childId: values.child, interactive: true });
		}
		case "models": {
			const { values } = parseArgs({ args: rest, options: { all: { type: "boolean", default: false } } });
			const { listModels, loadModels } = await import("./models.mjs");
			console.log((await listModels(await loadModels(), { all: values.all })).join("\n"));
			return 0;
		}
		case "worker": {
			const { values } = parseArgs({
				args: rest,
				options: { "run-dir": { type: "string" }, child: { type: "string" }, launch: { type: "string" } },
			});
			if (!values["run-dir"] || !values.child) return usage("worker needs --run-dir and --child");
			const launch = values.launch === undefined ? undefined : Number(values.launch);
			if (launch !== undefined && !(Number.isInteger(launch) && launch > 0)) return usage("--launch takes a launch number");
			const { runWorker } = await import("./worker.mjs");
			return runWorker({ runDir: values["run-dir"], childId: values.child, launch });
		}
		default:
			return usage(`unknown command "${command}"`);
	}
}

export async function cli(argv) {
	try {
		return await main(argv);
	} catch (error) {
		if (error instanceof StoreLockedError) {
			console.error(`pirex: ${error.message}`);
			return 3;
		}
		if (error instanceof ModelSelectionError) {
			console.error(`pirex: invalid model: ${error.message}`);
			return 2;
		}
		if (error?.code?.startsWith?.("ERR_PARSE_ARGS")) return usage(error.message);
		console.error(`pirex: ${process.env.PIREX_DEBUG === "1" ? (error?.stack ?? error) : (error?.message ?? error)}`);
		return 1;
	}
}
