// The parent's `delegate` tool and the supervisor that runs one child worker through Rex.
//
// Each call:
//   1. derives a stable child ID from the run and the call (memoized in the tool task), and a stable request ID.
//   2. selects the child model (per-delegation override > run's child default > parent model) and, unless the child
//      already exists, validates it. An invalid model ends the call with an error result; no worker is launched and
//      no child is recorded. A replay of a recorded child never re-checks credentials, so losing a key cannot turn a
//      finished child into a refusal.
//   3. writes the child's spawn record once (`child.json`), and records the child in the parent store.
//   4. reconciles against saved state before acting: a recorded result is delivered; a live worker (holding the child
//      store's lock) is waited for; a launch recorded but not confirmed is looked up in Rex by its label; otherwise a
//      worker is launched in a new, unfocused Rex tab of the run's session.
//   5. delivers the worker's recorded `result.json` as the tool result, and marks it delivered in the parent store.
//
// The tool is replay-safe: a parent crash reruns it from the top, and steps 1-4 find the same child, the same
// request, and the worker or result that already exists, so nothing is submitted or launched twice for one call.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { ParentDoc } from "./docs.mjs";
import { appendJsonl, createJsonExclusive, readJson, sleep, writeJsonAtomic } from "./fsutil.mjs";
import { childAgentId, childPaths, childRequestId, parentAgentId, runPaths } from "./layout.mjs";
import { acquireStoreLock, probeStoreLock, StoreLockedError } from "./lock.mjs";
import { formatModelRef, ModelSelectionError, selectChildModel, validateModel } from "./models.mjs";
import { workerPaneArgv } from "./pane.mjs";
import { ensureCodexGroupGone } from "./procgroup.mjs";
import * as rex from "./rex.mjs";
import { HOOKS_ENV, testHooks } from "./testhooks.mjs";

const text = (value) => [{ type: "text", text: value }];

export const deriveChildId = (runId, callId) =>
	`c-${createHash("sha256").update(`${runId}\0${callId}`).digest("hex").slice(0, 10)}`;

function abortError(signal) {
	const error = new Error("Delegation wait cancelled");
	error.name = "AbortError";
	error.cause = signal?.reason;
	return error;
}

const LOCKED = Symbol("locked");

/**
 * Run `fn` while holding the child store's writer lock, or return `LOCKED` when a worker holds it. A worker checks its
 * launch against `child.json` only under the same lock, so a launch the supervisor ends here can never start work.
 */
async function underChildLock(paths, fn) {
	let lock;
	try {
		lock = acquireStoreLock(paths.store, { role: "supervisor" });
	} catch (error) {
		if (error instanceof StoreLockedError) return LOCKED;
		throw error;
	}
	try {
		return await fn();
	} finally {
		lock.release();
	}
}

const launchLabel = (childId, n) => `pirex ${childId}${n > 1 ? ` #${n}` : ""}`;
/** Launches that Rex is known to have placed; only these count toward `maxWorkerLaunches`. */
const placedLaunches = (manifest) => manifest.launches.filter((launch) => launch.blockId !== undefined);

/**
 * Wait for the child's result, launching or relaunching its worker when no live worker exists. Returns the recorded
 * result, or `{ status: "worker_missing", ... }` once `maxLaunches` placed launches ended without a result.
 *
 * Every change to the launch history happens under the child store's lock, and a launch is recorded (`placement:
 * "pending"`) before Rex is asked to place it, so a parent that dies in between finds the record, and the block by its
 * label, when it resumes.
 */
export async function superviseChild({ run, runDir, childId, signal, log = () => {}, options = {} }) {
	const paths = childPaths(runDir, childId);
	const events = runPaths(runDir).events;
	const hooks = testHooks();
	const pollMs = options.pollMs ?? 300;
	const startupTimeoutMs = options.startupTimeoutMs ?? hooks.startupTimeoutMs ?? 60_000;
	const maxLaunches = run.maxWorkerLaunches ?? 2;
	let lockSeenForLaunch;
	const event = (value) => appendJsonl(events, { at: new Date().toISOString(), childId, ...value });

	/** Under the lock: end launch `n` with `reason` unless it already ended, first making sure its Codex is gone. */
	const endLaunch = (n, reason, extra = {}) =>
		underChildLock(paths, async () => {
			if (readJson(paths.result)) return;
			const manifest = readJson(paths.manifest);
			const launch = manifest.launches.find((entry) => entry.n === n);
			if (!launch || launch.ended) return;
			const group = await ensureCodexGroupGone(paths.codexGroup);
			if (group.state !== "none") event({ type: "codex_group_recovered", launch: n, ...group });
			Object.assign(launch, extra);
			launch.ended = { at: new Date().toISOString(), reason };
			writeJsonAtomic(paths.manifest, manifest);
			event({ type: "worker_missing", launch: n, reason });
			log(`child ${childId}: ${reason}`);
		});

	for (;;) {
		if (signal?.aborted) throw abortError(signal);
		const result = readJson(paths.result);
		if (result) return result;

		const probe = probeStoreLock(paths.store);
		const manifest = readJson(paths.manifest);
		const last = manifest.launches.at(-1);
		if (probe.held) {
			if (probe.owner?.role === "worker") lockSeenForLaunch = probe.owner.launch ?? last?.n;
			await sleep(pollMs);
			continue;
		}

		if (last && last.ended === undefined && last.blockId === undefined) {
			// Recorded but not confirmed: the parent died after asking Rex for the block and before saving its ID.
			let blocks;
			try {
				blocks = await rex.listBlocks(run.rex.sessionId);
			} catch {}
			const block = blocks?.find((entry) => entry.label === last.label);
			const age = Date.now() - Date.parse(last.at);
			if (block) {
				const adopted = await underChildLock(paths, () => {
					const current = readJson(paths.manifest);
					const launch = current.launches.find((entry) => entry.n === last.n);
					if (!launch || launch.ended || launch.blockId) return;
					Object.assign(launch, { windowId: block.window_id, blockId: block.block_id, placement: "adopted" });
					writeJsonAtomic(paths.manifest, current);
					event({ type: "worker_adopted", launch: last.n, blockId: block.block_id });
					log(`child ${childId}: found unrecorded launch ${last.n} in Rex block ${block.block_id}`);
				});
				if (adopted === LOCKED) await sleep(pollMs);
			} else if (blocks !== undefined || age >= startupTimeoutMs) {
				await endLaunch(last.n, `placement not confirmed: no Rex block labelled "${last.label}"`, { placement: "unconfirmed" });
			} else {
				await sleep(pollMs);
			}
			continue;
		}

		if (last && last.ended === undefined) {
			// The pane goes on as a shell after its worker exits, so "running" says nothing about the worker. How the
			// worker process ended comes from the exit record its pane wrapper writes; the pane's own state only tells
			// a closed pane (or one whose wrapper died) apart from one still starting.
			const exited = readJson(paths.launchExit(last.n));
			const proc = exited ? undefined : await rex.blockProcess(run.rex.sessionId, last.blockId);
			const age = Date.now() - Date.parse(last.at);
			const starting =
				!exited &&
				lockSeenForLaunch !== last.n &&
				(proc.state === "running" || proc.state === "unknown") &&
				age < startupTimeoutMs;
			if (starting) {
				await sleep(pollMs);
				continue;
			}
			const reason = exited
				? `worker exited (code ${exited.code}) without a result`
				: proc.state === "exited"
					? `worker pane exited (code ${proc.exitCode}) without a result`
					: proc.state === "gone"
						? "worker pane is gone"
						: lockSeenForLaunch === last.n
							? "worker released its store without a result"
							: `worker did not start within ${startupTimeoutMs} ms`;
			// A worker that takes the lock after this sees its launch ended and refuses to run.
			if ((await endLaunch(last.n, reason)) === LOCKED) await sleep(pollMs);
			continue;
		}

		// No live launch: give up, or record the next launch before asking Rex to place it.
		const next = await underChildLock(paths, async () => {
			if (readJson(paths.result)) return undefined;
			const current = readJson(paths.manifest);
			if (current.launches.some((launch) => launch.ended === undefined)) return undefined; // look again
			const group = await ensureCodexGroupGone(paths.codexGroup);
			if (group.state !== "none") event({ type: "codex_group_recovered", ...group });
			const placed = placedLaunches(current);
			if (placed.length >= maxLaunches) {
				return {
					missing: {
						status: "worker_missing",
						childId,
						requestId: current.requestId,
						reason: `no result after ${placed.length} worker launch(es): ${placed
							.map((launch) => launch.ended?.reason ?? "unknown")
							.join("; ")}`,
					},
				};
			}
			const n = current.launches.length + 1;
			const launch = {
				n,
				at: new Date().toISOString(),
				sessionId: run.rex.sessionId,
				label: launchLabel(childId, n),
				placement: "pending",
			};
			current.launches.push(launch);
			writeJsonAtomic(paths.manifest, current);
			return { launch };
		});
		if (next === LOCKED || next === undefined) {
			if (next === LOCKED) await sleep(pollMs);
			continue;
		}
		if (next.missing) return next.missing;

		const { n, label } = next.launch;
		const argv = workerPaneArgv({
			runDir,
			childId,
			n,
			exitRecord: paths.launchExit(n),
			workspace: run.workspace,
			closeOnExit: run.keepWorkerPanes === false,
		});
		let placed;
		try {
			placed = await rex.runInSession(run.rex.sessionId, argv, {
				cwd: run.workspace,
				label,
				env: process.env[HOOKS_ENV] ? { [HOOKS_ENV]: process.env[HOOKS_ENV] } : {},
			});
		} catch (error) {
			await endLaunch(n, `placement failed: ${error.message}`, { placement: "failed" });
			throw error;
		}
		if (hooks.crashAfterPlacement) process.kill(process.pid, "SIGKILL");
		// Only this supervisor writes child.json, and a worker never depends on the block ID: no lock needed here.
		const current = readJson(paths.manifest);
		const launch = current.launches.find((entry) => entry.n === n);
		if (launch && launch.blockId === undefined) {
			Object.assign(launch, placed, { placement: "placed" });
			writeJsonAtomic(paths.manifest, current);
		}
		event({ type: n === 1 ? "worker_launched" : "worker_relaunched", launch: n, ...placed });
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
			"Delegate a self-contained coding task to a separate durable Pirex agent in its own interactive terminal pane, where it works in the shared workspace (through the Codex CLI) and a person may steer it, and get its result.",
		parameters: obj({
			task: str({ description: "Complete, self-contained instruction for the worker" }),
			model: opt(str({ description: "Optional provider/modelId for this worker; defaults to the run's child model" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			// Stable identity first: a replay must find the child it already created.
			const childId = await api.memo("pirex.childId", deriveChildId(run.runId, api.callId), context);
			const requestId = childRequestId(run.runId, childId);
			const paths = childPaths(runDir, childId);
			const recorded = readJson(paths.manifest);

			// 1. Model selection and validation, before anything is recorded or launched. A replay of a delegation that
			//    already has a child skips the credential check: the child's model was validated when it was recorded, its
			//    worker validates it again before running anything, and a recorded result needs no model at all.
			let modelRef;
			try {
				modelRef = selectChildModel(models, {
					override: args.model,
					childDefault: run.childModel,
					parent: run.parentModel,
				});
				if (!recorded) await validateModel(models, modelRef);
			} catch (error) {
				if (!(error instanceof ModelSelectionError)) throw error;
				if (recorded) throw new Error(`Child ${childId} exists, but its delegation no longer selects a model: ${error.message}`);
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
				// Also the call's live output, so an interactive parent shows where its child's pane is.
				log: (line) => {
					log(line);
					try {
						api.output(`${line}\n`);
					} catch {}
				},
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
