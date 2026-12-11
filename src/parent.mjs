// The parent agent: `pirex run` creates a run and drives it; `pirex resume` reopens it and drives it again.
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	AgentDoc,
	AssistantEntry,
	createRegistry,
	defineExtension,
	Harness,
	LiveDoc,
	section,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createDelegateTool } from "./delegate.mjs";
import { ParentDoc } from "./docs.mjs";
import { appendJsonl, readJson, writeJsonAtomic } from "./fsutil.mjs";
import {
	childPaths,
	defaultStateDir,
	newRunId,
	parentAgentId,
	parentContinueRequestId,
	parentRequestId,
	runPaths,
} from "./layout.mjs";
import { acquireStoreLock } from "./lock.mjs";
import { formatModelRef, loadModels, parseModelRef, validateModel } from "./models.mjs";
import * as rex from "./rex.mjs";

export const PARENT_INSTRUCTIONS =
	"You coordinate coding work. Split the user's request into self-contained tasks and hand each to a worker with " +
	"the delegate tool (optionally choosing a model per task). Workers share one workspace, so do not delegate " +
	"conflicting edits at once. When the results are in, summarize them for the user, including any failures.";

/** Create a run: validate models, pick the explicit Rex session, write the manifest. Returns the run directory. */
export async function createRun(options) {
	const workspace = path.resolve(options.workspace ?? process.cwd());
	if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(`Workspace ${workspace} is not a directory`);
	}
	const models = await loadModels();
	// With --provider the model ID is taken verbatim (it may contain "/"); without it, "provider/modelId".
	const parentModel = options.provider
		? { provider: options.provider, modelId: options.model }
		: parseModelRef(options.model, models);
	await validateModel(models, parentModel);
	let childModel = null;
	if (options.childModel) {
		childModel = parseModelRef(options.childModel, models, parentModel.provider);
		await validateModel(models, childModel);
	}

	const runId = newRunId();
	const stateDir = path.resolve(options.stateDir ?? defaultStateDir(workspace));
	const runDir = path.join(stateDir, "runs", runId);

	let sessionId;
	let sessionCreated = false;
	if (options.rexSession) {
		sessionId = await rex.resolveSession(options.rexSession);
	} else {
		sessionId = await rex.createSession(`pirex ${runId}`, { cwd: workspace });
		sessionCreated = true;
	}

	const manifest = {
		version: 1,
		runId,
		agentId: parentAgentId(runId),
		requestId: parentRequestId(runId),
		createdAt: new Date().toISOString(),
		workspace,
		task: options.task,
		parentModel,
		childModel,
		rex: { sessionId, created: sessionCreated },
		codex: { bin: options.codexBin ?? "codex", args: options.codexArgs ?? [], env: options.codexEnv ?? {} },
		maxWorkerLaunches: options.maxWorkerLaunches ?? 2,
		keepWorkerPanes: options.keepWorkerPanes ?? true,
	};
	fs.mkdirSync(path.join(runDir, "children"), { recursive: true });
	writeJsonAtomic(runPaths(runDir).manifest, manifest);
	appendJsonl(runPaths(runDir).events, {
		at: manifest.createdAt,
		type: "run_created",
		runId,
		parentModel: formatModelRef(parentModel),
		childModel: childModel ? formatModelRef(childModel) : null,
		rexSessionId: sessionId,
	});
	return runDir;
}

const assistantText = (entry) =>
	(entry?.model ?? [])
		.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();

const isSettled = (record) => record?.status === "done" || record?.status === "unanswered";

/**
 * Open the parent store under its writer lock and drive the run to an answer. The run's submissions are the task,
 * under its stable request ID, then each `resume --continue`, under `pirex:<runId>:continue:<k>`; the latest of them is
 * the run's outcome. On a reopened store the request IDs find what was already submitted: a settled outcome is
 * reported as it is (no model request, so no credentials needed), and an unsettled one is waited for while the
 * scheduler continues any interrupted generation or delegation. Nothing is submitted twice. `continueRun` submits the
 * next `continue` only when the latest outcome is unanswered (e.g. a model error).
 */
export async function driveParent(runDir, { continueRun = false, log = (line) => console.error(line), supervisorOptions } = {}) {
	const paths = runPaths(runDir);
	const run = readJson(paths.manifest);
	if (!run) throw new Error(`No run manifest at ${paths.manifest}`);
	const lock = acquireStoreLock(paths.store, { role: "parent", info: { runId: run.runId } });
	appendJsonl(paths.events, { at: new Date().toISOString(), type: "parent_opened", pid: process.pid });

	const models = await loadModels();
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "pirex-parent",
			tools: [createDelegateTool({ run, runDir, models, log, supervisorOptions })],
			sections: [section("workspace", () => `Workspace: ${run.workspace}`)],
		}),
	);
	const harness = await Harness.open(
		await openNodeSqliteStorage(paths.store),
		{
			models,
			registry,
			identity: { attribution: { name: "pirex" } },
			onReport: (report) => log(`report ${report.kind}: ${report.error?.message ?? report.error}`),
		},
		ctx,
	);

	let stopping = false;
	const shutdown = async (signal) => {
		if (stopping) return;
		stopping = true;
		log(`${signal}: closing the parent store; workers keep running. Resume with: pirex resume ${runDir}`);
		await harness.close(ctx).catch(() => {});
		lock.release();
		process.exit(130);
	};
	const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
		const handler = () => void shutdown(signal);
		process.once(signal, handler);
		return [signal, handler];
	});

	try {
		const root = await harness.root(ctx, {
			agent: { model: run.parentModel, cwd: run.workspace, instructions: PARENT_INSTRUCTIONS },
			init: async (tx, conversationId) => {
				Object.assign(await tx.doc(ParentDoc, conversationId), {
					runId: run.runId,
					agentId: run.agentId,
					workspace: run.workspace,
					task: run.task,
					rexSessionId: run.rex.sessionId,
				});
			},
		});
		const stored = (await harness.snapshot(AgentDoc, root.id, ctx))?.model;
		if (stored && formatModelRef(stored) !== formatModelRef(run.parentModel)) {
			throw new Error(`Parent store runs ${formatModelRef(stored)} but the run says ${formatModelRef(run.parentModel)}`);
		}
		// Anything that can start work (a model request, a delegation) needs a usable model first.
		let started = false;
		const start = async () => {
			if (started) return;
			await validateModel(models, run.parentModel);
			harness.resume();
			started = true;
		};
		const byRequest = (requestId) => root.commit((tx) => tx.submissionByRequest(root.id, requestId), ctx);
		let latest = await byRequest(run.requestId);
		let continuations = 0;
		while (latest) {
			const next = await byRequest(parentContinueRequestId(run.runId, continuations + 1));
			if (!next) break;
			latest = next;
			continuations++;
		}

		let settled;
		if (isSettled(latest)) {
			settled = latest;
		} else if (latest) {
			await start();
			settled = await (await harness.submission(latest.id, ctx)).wait(ctx);
		} else {
			await start();
			const submission = await root.submit({ type: "input", content: run.task, requestId: run.requestId }, ctx);
			settled = await submission.wait(ctx);
		}
		if (settled.status !== "done" && continueRun) {
			const live = await harness.snapshot(LiveDoc, root.id, ctx);
			if (live?.run === undefined) {
				await start();
				continuations++;
				log(`previous run ended unanswered (${settled.reason}); continuing`);
				const requestId = parentContinueRequestId(run.runId, continuations);
				const resumed = await root.submit({ type: "continue", requestId }, ctx);
				settled = await resumed.wait(ctx);
			}
		}
		const result = {
			runId: run.runId,
			agentId: run.agentId,
			requestId: settled.requestId ?? run.requestId,
			continuations,
			submissionId: settled.id,
			status: settled.status,
			finishedAt: new Date().toISOString(),
		};
		if (settled.status === "done") {
			result.answer = assistantText(await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx));
		} else {
			result.reason = settled.reason ?? null;
			result.detail = settled.detail ?? null;
		}
		writeJsonAtomic(paths.result, result);
		appendJsonl(paths.events, { at: result.finishedAt, type: "parent_settled", status: result.status });
		return result;
	} finally {
		for (const [signal, handler] of handlers) process.removeListener(signal, handler);
		if (!stopping) {
			await harness.close(ctx).catch(() => {});
			lock.release();
		}
	}
}

/** Request cancellation of one child or of every child that has no result yet. */
export function cancelChildren(runDir, childId) {
	const dir = runPaths(runDir).children;
	const ids = childId ? [childId] : fs.existsSync(dir) ? fs.readdirSync(dir) : [];
	const requested = [];
	for (const id of ids) {
		const paths = childPaths(runDir, id);
		if (!fs.existsSync(paths.manifest) || fs.existsSync(paths.result)) continue;
		writeJsonAtomic(paths.cancel, { requestedAt: new Date().toISOString(), by: process.pid });
		appendJsonl(runPaths(runDir).events, { at: new Date().toISOString(), type: "cancel_requested", childId: id });
		requested.push(id);
	}
	return requested;
}

/** Resolve a `<run>` argument: a run directory, or a run ID under the state directory. */
export function resolveRunDir(target, { stateDir, workspace } = {}) {
	if (fs.existsSync(path.join(target, "run.json"))) return path.resolve(target);
	const base = path.resolve(stateDir ?? defaultStateDir(path.resolve(workspace ?? process.cwd())));
	const candidate = path.join(base, "runs", target);
	if (fs.existsSync(path.join(candidate, "run.json"))) return candidate;
	throw new Error(`No run "${target}" (looked for ${target}/run.json and ${candidate}/run.json)`);
}
