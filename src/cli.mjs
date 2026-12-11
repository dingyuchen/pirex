import fs from "node:fs";
import { parseArgs } from "node:util";
import { StoreLockedError } from "./lock.mjs";
import { ModelSelectionError } from "./models.mjs";

const USAGE = `pirex — coordinate coding work through durable Pi agents hosted in Rex

Usage:
  pirex run [options] <task...>        create a run and drive its parent agent to an answer
  pirex resume <run> [--continue]      reopen a run's parent store and drive it again
  pirex inspect <run> [--json]         show a run, its stores, workers, and results (read-only)
  pirex cancel <run> [--child ID]      ask workers to cancel their children
  pirex worker --run-dir DIR --child ID [--launch N]   (internal) run one child worker; launched through Rex

<run> is a run directory or a run ID under <state-dir>/runs.

run options:
  --model MODEL            parent model, provider/modelId (or a model ID with --provider)   [required]
  --provider PROVIDER      parent provider
  --child-model MODEL      default child model, provider/modelId or a model ID of the parent's provider
  --workspace DIR          workspace shared by Codex workers (default: current directory)
  --rex-session SESSION    run workers in this Rex session (ID, label, or a block ID in it);
                           default: create a new session "pirex <runId>"
  --state-dir DIR          where runs live (default: <workspace>/.pirex)
  --task-file FILE         read the task from FILE
  --codex-bin PATH         coding CLI binary (default: codex)
  --codex-arg ARG          extra argument for \`codex exec\` (repeatable; e.g. --codex-arg=--sandbox=workspace-write)
  --codex-env NAME=VALUE   extra environment for Codex (repeatable; stored in run.json, so never secrets)
  --max-worker-launches N  launches per child before it is reported missing (default 2)
  --close-worker-panes     close a worker's Rex pane when it exits (default: keep it for inspection)
  --json                   print the result as JSON

Exit codes: 0 answered, 1 error, 2 usage, 3 store locked by another writer, 4 run ended unanswered,
5 (worker) its launch was given up or replaced by the parent, so it ran nothing.`;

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

async function main(argv) {
	const [command, ...rest] = argv;
	if (!command || command === "help" || command === "--help" || command === "-h") return usage(), command ? 0 : 2;

	switch (command) {
		case "run": {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: {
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
				},
			});
			if (values.help) return usage(), 0;
			const task = values["task-file"] ? fs.readFileSync(values["task-file"], "utf8") : positionals.join(" ");
			if (!task.trim()) return usage("a task is required");
			if (!values.model) return usage("--model is required");
			const codexEnv = {};
			for (const pair of values["codex-env"]) {
				const eq = pair.indexOf("=");
				if (eq <= 0) return usage(`--codex-env expects NAME=VALUE, got "${pair}"`);
				codexEnv[pair.slice(0, eq)] = pair.slice(eq + 1);
			}
			const { createRun, driveParent } = await import("./parent.mjs");
			const runDir = await createRun({
				task,
				model: values.model,
				provider: values.provider,
				childModel: values["child-model"],
				workspace: values.workspace,
				stateDir: values["state-dir"],
				rexSession: values["rex-session"],
				codexBin: values["codex-bin"],
				codexArgs: values["codex-arg"],
				codexEnv,
				maxWorkerLaunches: values["max-worker-launches"] ? Number(values["max-worker-launches"]) : undefined,
				keepWorkerPanes: !values["close-worker-panes"],
			});
			console.error(`pirex: run ${runDir}`);
			return printResult(await driveParent(runDir), values.json);
		}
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
