// The parent's `delegate` tool and the supervisor that runs one child worker through Rex.
//
// Each call:
//   1. selects the child model (per-delegation override > run's child default > parent model) and validates it.
//      An invalid model ends the call with an error result; no worker is launched and no child is recorded.
//   2. derives a stable child ID from the run and the call (memoized in the tool task), and a stable request ID.
//   3. writes the child's spawn record once (`child.json`), and records the child in the parent store.
//   4. reconciles against saved state before acting: a recorded result is delivered; a live worker (holding the child
//      store's lock) is waited for; otherwise a worker is launched in a new, unfocused Rex tab of the run's session.
//   5. delivers the worker's recorded `result.json` as the tool result, and marks it delivered in the parent store.
//
// The tool is replay-safe: a parent crash reruns it from the top, and steps 2-4 find the same child, the same
// request, and the worker or result that already exists, so nothing is submitted or launched twice for one call.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { ParentDoc } from "./docs.mjs";
import { appendJsonl, createJsonExclusive, readJson, sleep, writeJsonAtomic } from "./fsutil.mjs";
import { childAgentId, childPaths, childRequestId, parentAgentId, runPaths } from "./layout.mjs";
import { probeStoreLock } from "./lock.mjs";
import { formatModelRef, ModelSelectionError, selectChildModel, validateModel } from "./models.mjs";
import * as rex from "./rex.mjs";

const PIREX_BIN = fileURLToPath(new URL("../bin/pirex.mjs", import.meta.url));

const text = (value) => [{ type: "text", text: value }];

export const deriveChildId = (runId, callId) =>
	`c-${createHash("sha256").update(`${runId}\0${callId}`).digest("hex").slice(0, 10)}`;

function abortError(signal) {
	const error = new Error("Delegation wait cancelled");
	error.name = "AbortError";
	error.cause = signal?.reason;
	return error;
}

/**
 * Wait for the child's result, launching or relaunching its worker when no live worker exists. Returns the recorded
 * result, or `{ status: "worker_missing", ... }` once `maxLaunches` launches ended without a result.
 */
export async function superviseChild({ run, runDir, childId, signal, log = () => {}, options = {} }) {
	const paths = childPaths(runDir, childId);
	const events = runPaths(runDir).events;
	const pollMs = options.pollMs ?? 300;
	const startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
	const maxLaunches = run.maxWorkerLaunches ?? 2;
	let lockSeenForLaunch;

	for (;;) {
		if (signal?.aborted) throw abortError(signal);
		let result = readJson(paths.result);
		if (result) return result;

		const lock = probeStoreLock(paths.store);
		const manifest = readJson(paths.manifest);
		const last = manifest.launches.at(-1);
		if (lock.held) {
			if (last) lockSeenForLaunch = last.n;
			await sleep(pollMs);
			continue;
		}
		// The worker writes its result before releasing the lock: look again now that the lock is free.
		result = readJson(paths.result);
		if (result) return result;

		if (last && last.ended === undefined) {
			const proc = await rex.blockProcess(run.rex.sessionId, last.blockId);
			const age = Date.now() - Date.parse(last.at);
			const starting =
				lockSeenForLaunch !== last.n && (proc.state === "running" || proc.state === "unknown") && age < startupTimeoutMs;
			if (starting) {
				await sleep(pollMs);
				continue;
			}
			const reason =
				proc.state === "exited"
					? `worker exited (code ${proc.exitCode}) without a result`
					: proc.state === "gone"
						? "worker pane is gone"
						: lockSeenForLaunch === last.n
							? "worker released its store without a result"
							: `worker did not start within ${startupTimeoutMs} ms`;
			last.ended = { at: new Date().toISOString(), reason };
			writeJsonAtomic(paths.manifest, manifest);
			appendJsonl(events, { at: last.ended.at, type: "worker_missing", childId, launch: last.n, reason });
			log(`child ${childId}: ${reason}`);
		}

		if (manifest.launches.length >= maxLaunches) {
			return {
				status: "worker_missing",
				childId,
				requestId: manifest.requestId,
				reason: `no result after ${manifest.launches.length} worker launch(es): ${manifest.launches
					.map((launch) => launch.ended?.reason ?? "unknown")
					.join("; ")}`,
			};
		}

		const n = manifest.launches.length + 1;
		const argv = [process.execPath, PIREX_BIN, "worker", "--run-dir", runDir, "--child", childId];
		const placed = await rex.runInSession(run.rex.sessionId, argv, {
			cwd: run.workspace,
			label: `pirex ${childId}${n > 1 ? ` #${n}` : ""}`,
			keepOpen: run.keepWorkerPanes !== false,
		});
		const launch = { n, at: new Date().toISOString(), sessionId: run.rex.sessionId, ...placed };
		manifest.launches.push(launch);
		writeJsonAtomic(paths.manifest, manifest);
		appendJsonl(events, { at: launch.at, type: n === 1 ? "worker_launched" : "worker_relaunched", childId, ...placed });
		log(`child ${childId}: worker ${n > 1 ? "re" : ""}launched in Rex block ${placed.blockId}`);
		await sleep(pollMs);
	}
}

function deliveryText(childId, model, result) {
	const lines = [];
	if (result.status === "done") {
		lines.push(`Child ${childId} (${model}) finished: ${result.answer}`);
	} else if (result.status === "worker_missing") {
		lines.push(`Child ${childId} (${model}) has no worker: ${result.reason}. Its store is kept; nothing was retried.`);
	} else {
		lines.push(`Child ${childId} (${model}) ended ${result.status}${result.reason ? ` (${result.reason})` : ""}.`);
		if (result.answer) lines.push(result.answer);
	}
	for (const op of result.ambiguousOperations ?? []) {
		lines.push(
			`WARNING: external operation ${op.tool} (${op.callId}) was ${op.reason ?? "interrupted"} and not retried; ` +
				`workspace changes it made may be partial.`,
		);
	}
	return lines.join("\n");
}

/** The `delegate` tool for the parent agent of `run` (the parsed run manifest). */
export function createDelegateTool({ run, runDir, models, log = () => {}, supervisorOptions }) {
	return defineTool({
		name: "delegate",
		description:
			"Delegate a self-contained coding task to a separate durable worker agent that runs the Codex CLI in the shared workspace, and get its result.",
		parameters: obj({
			task: str({ description: "Complete, self-contained instruction for the worker" }),
			model: opt(str({ description: "Optional provider/modelId for this worker; defaults to the run's child model" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			// 1. Model selection and validation, before anything is recorded or launched.
			let modelRef;
			try {
				modelRef = selectChildModel(models, {
					override: args.model,
					childDefault: run.childModel,
					parent: run.parentModel,
				});
				await validateModel(models, modelRef);
			} catch (error) {
				if (!(error instanceof ModelSelectionError)) throw error;
				appendJsonl(runPaths(runDir).events, {
					at: new Date().toISOString(),
					type: "delegation_refused",
					callId: api.callId,
					model: args.model ?? null,
					reason: error.message,
				});
				return {
					output: text(`Delegation refused: ${error.message}. No worker was launched.`),
					isError: true,
					details: { status: "invalid_model", requested: args.model ?? null, reason: error.message },
				};
			}
			const model = formatModelRef(modelRef);

			// 2. Stable identity.
			const childId = await api.memo("pirex.childId", deriveChildId(run.runId, api.callId), context);
			const requestId = childRequestId(run.runId, childId);
			const paths = childPaths(runDir, childId);

			// 3. Spawn record, written once. A replay finds it and checks it describes the same delegation.
			const record = {
				childId,
				agentId: childAgentId(run.runId, childId),
				requestId,
				runId: run.runId,
				workspace: run.workspace,
				model: modelRef,
				input: args.task,
				parent: {
					runId: run.runId,
					agentId: parentAgentId(run.runId),
					conversationId: api.conversationId,
					toolCallId: api.callId,
					toolTaskId: api.taskId,
				},
				codex: run.codex,
				createdAt: new Date().toISOString(),
				launches: [],
			};
			if (createJsonExclusive(paths.manifest, record)) {
				appendJsonl(runPaths(runDir).events, { at: record.createdAt, type: "child_created", childId, model, requestId });
			} else {
				const existing = readJson(paths.manifest);
				if (existing.input !== record.input || formatModelRef(existing.model) !== model) {
					throw new Error(`Child ${childId} already exists with a different input or model; refusing to reuse it`);
				}
			}
			await api.commit(async (tx) => {
				const doc = await tx.doc(ParentDoc, api.conversationId);
				if (!doc.children[childId]) {
					doc.children[childId] = {
						childId,
						requestId,
						model,
						input: args.task,
						toolCallId: api.callId,
						toolTaskId: api.taskId,
						status: "running",
						dir: path.relative(runDir, paths.dir),
					};
				}
			}, context);
			await api.details({ childId, requestId, model, status: "running" }, context);
			api.output(`delegating to ${childId} on ${model}\n`);

			// 4. Reconcile and wait.
			const result = await superviseChild({
				run,
				runDir,
				childId,
				signal: context.abortSignal,
				log,
				options: supervisorOptions,
			});

			// 5. Deliver.
			const manifest = readJson(paths.manifest);
			const deliveredAt = new Date().toISOString();
			await api.commit(async (tx) => {
				const doc = await tx.doc(ParentDoc, api.conversationId);
				const entry = doc.children[childId];
				entry.status = result.status === "done" ? "delivered" : result.status;
				entry.deliveredAt = deliveredAt;
				entry.resultStatus = result.status;
				entry.launches = manifest.launches.length;
			}, context);
			appendJsonl(runPaths(runDir).events, { at: deliveredAt, type: "result_delivered", childId, status: result.status });
			const ok = result.status === "done" && (result.ambiguousOperations ?? []).length === 0;
			return {
				output: text(deliveryText(childId, model, result)),
				isError: !ok,
				details: {
					childId,
					requestId,
					model,
					status: result.status,
					submissionId: result.submissionId ?? null,
					ambiguousOperations: result.ambiguousOperations ?? [],
					launches: manifest.launches.map((launch) => ({ n: launch.n, blockId: launch.blockId, ended: launch.ended ?? null })),
					resultPath: path.relative(runDir, paths.result),
				},
			};
		},
	});
}

export const childDirExists = (runDir, childId) => fs.existsSync(childPaths(runDir, childId).dir);
