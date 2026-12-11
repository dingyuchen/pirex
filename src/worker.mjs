// A child worker: one process, launched by the parent through Rex, owning one child's Pi Durable store.
//
// It takes the child store's writer lock, checks that its launch is still the one the parent is waiting for, makes
// sure no Codex process group of an earlier worker is still running, opens its own Harness on `child.sqlite`, records
// its identity and parent relationship in the store (`pirex.child`), submits the delegated input under the child's
// stable request ID, and writes the settled outcome to `result.json` atomically before releasing the lock.
// Human-readable progress goes to the Rex pane and `worker.log`; machine-readable state stays in the store and the
// JSON files.
import fs from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	AgentDoc,
	AssistantEntry,
	createRegistry,
	defineExtension,
	Harness,
	section,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodexTool } from "./codex.mjs";
import { ChildDoc } from "./docs.mjs";
import { appendJsonl, readJson, sleep, writeJsonAtomic } from "./fsutil.mjs";
import { childPaths, runPaths } from "./layout.mjs";
import { acquireStoreLock, StoreLockedError } from "./lock.mjs";
import { formatModelRef, loadModels, ModelSelectionError, validateModel } from "./models.mjs";
import { isOfflineProvider } from "./offline-provider.mjs";
import { ensureCodexGroupGone } from "./procgroup.mjs";
import { testHooks } from "./testhooks.mjs";

export const WORKER_INSTRUCTIONS =
	"You are a Pirex coding worker. Carry out the delegated task in the workspace by calling the codex tool with a " +
	"complete instruction, then report what Codex did in one short paragraph. If Codex fails, report the failure.";

const assistantText = (entry) =>
	(entry?.model ?? [])
		.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();

/**
 * Result codes the Harness writes for a call it did not let finish: cut off by a crash (`interrupted`, `restart_limit`),
 * or stopped by an abort (`aborted`, `abandoned`). The call's external effect is unknown in every case.
 */
const AMBIGUOUS_CODES = new Set(["interrupted", "restart_limit", "aborted", "abandoned"]);

/** Tool calls the Harness ended on the tool's behalf: their external effect on the workspace is unknown. */
export async function findAmbiguousOperations(conversation, context) {
	const ambiguous = [];
	let cursor;
	do {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, context);
		for (const entry of page.items) {
			if (entry.kind !== "pi.tool-result") continue;
			const message = entry.model?.[0];
			const codes = [
				...(entry.data?.diagnostics ?? []),
				...(message?.diagnostics ?? []),
				...(message?.details?.diagnostics ?? []),
			].map((d) => d?.code);
			const reason = codes.find((code) => AMBIGUOUS_CODES.has(code));
			if (reason) {
				ambiguous.push({
					tool: message?.toolName ?? "unknown",
					callId: message?.toolCallId ?? null,
					entryId: entry.id,
					reason,
				});
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return ambiguous;
}

/** Exit code of a worker whose launch the parent gave up on or replaced: it ran nothing. */
export const EXIT_SUPERSEDED = 5;

/**
 * Why launch `n` may not run, judged under the child store's lock: the supervisor marks a launch ended, or records a
 * newer one, only while holding that lock, so a worker that gets the lock afterwards always sees it.
 */
function fenced(manifest, n) {
	if (manifest.launches.length === 0) return undefined;
	const mine = manifest.launches.find((launch) => launch.n === n);
	const latest = manifest.launches.at(-1);
	if (!mine) return `launch ${n} is not recorded for this child`;
	if (mine.ended) return `the parent gave up on launch ${n}: ${mine.ended.reason}`;
	if (latest.n !== n) return `launch ${n} was superseded by launch ${latest.n}`;
	return undefined;
}

const settledStatus = (record) => record?.status === "done" || record?.status === "unanswered";

export async function runWorker({ runDir, childId, launch: launchArg }) {
	const paths = childPaths(runDir, childId);
	const events = runPaths(runDir).events;
	const log = (line) => {
		const stamped = `[${new Date().toISOString()}] ${line}`;
		console.log(stamped);
		fs.appendFileSync(paths.log, `${stamped}\n`);
	};
	let manifest = readJson(paths.manifest);
	if (!manifest) throw new Error(`No child record at ${paths.manifest}`);
	const run = readJson(runPaths(runDir).manifest);
	const launch = launchArg ?? manifest.launches.at(-1)?.n ?? 0;

	const existing = readJson(paths.result);
	if (existing) {
		log(`child ${childId} already has a recorded result (${existing.status}); nothing to do`);
		return 0;
	}

	const hooks = testHooks();
	if (hooks.workerEnv) Object.assign(process.env, hooks.workerEnv);
	if (hooks.holdWorkerUntil) {
		log(`test hook: holding before the store lock until ${hooks.holdWorkerUntil} exists`);
		while (!fs.existsSync(hooks.holdWorkerUntil)) await sleep(100);
	}

	// Another worker holding the store is refused after 5 s. The parent's supervisor holds it only briefly (though it
	// may wait there for an orphaned Codex group to die), so a supervisor-held lock is waited for longer.
	let lock;
	const started = Date.now();
	for (;;) {
		try {
			lock = acquireStoreLock(paths.store, { role: "worker", waitMs: 250, info: { runId: run.runId, childId, launch } });
			break;
		} catch (error) {
			if (!(error instanceof StoreLockedError)) throw error;
			const limit = error.owner?.role === "supervisor" ? 30_000 : 5_000;
			if (Date.now() - started >= limit) {
				log(`refusing to start: ${error.message}`);
				return 3;
			}
		}
	}

	// Under the lock: is this launch still wanted, and is the child still without a result?
	manifest = readJson(paths.manifest);
	const refusal = fenced(manifest, launch);
	if (refusal) {
		log(`refusing to start: ${refusal}`);
		appendJsonl(events, { at: new Date().toISOString(), type: "worker_refused", childId, launch, reason: refusal });
		lock.release();
		return EXIT_SUPERSEDED;
	}
	if (readJson(paths.result)) {
		log(`child ${childId} already has a recorded result; nothing to do`);
		lock.release();
		return 0;
	}

	// A Codex call of a worker that died may still be running: it must be gone before recovery reports it interrupted.
	const group = await ensureCodexGroupGone(paths.codexGroup);
	if (group.state !== "none") {
		log(`earlier Codex process group ${group.pgid ?? "?"}: ${group.state}${group.members ? ` (pids ${group.members.join(", ")})` : ""}`);
		appendJsonl(events, { at: new Date().toISOString(), type: "codex_group_recovered", childId, launch, ...group });
	}

	log(`worker for ${childId} (launch ${launch}) pid ${process.pid}, model ${formatModelRef(manifest.model)}`);
	appendJsonl(events, { at: new Date().toISOString(), type: "worker_started", childId, pid: process.pid, launch });

	const writeResult = (result) => {
		writeJsonAtomic(paths.result, {
			childId,
			agentId: manifest.agentId,
			requestId: manifest.requestId,
			model: manifest.model,
			finishedAt: new Date().toISOString(),
			launch,
			...result,
		});
		appendJsonl(events, { at: new Date().toISOString(), type: "child_result", childId, status: result.status });
	};

	const models = await loadModels({ offlineOnly: isOfflineProvider(manifest.model.provider) });
	const registry = createRegistry();
	const Worker = defineExtension({
		name: "pirex-worker",
		tools: [
			createCodexTool({
				workspace: manifest.workspace,
				config: manifest.codex ?? {},
				onProgress: (line) => log(`  codex | ${line}`),
				groupRecord: paths.codexGroup,
			}),
		],
		sections: [section("workspace", () => `Workspace: ${manifest.workspace}`)],
	});
	registry.install(Worker);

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
		log(`${signal}: closing the store; the run can be resumed`);
		await harness.close(ctx).catch(() => {});
		lock.release();
		process.exit(130);
	};
	process.once("SIGINT", () => void shutdown("SIGINT"));
	process.once("SIGTERM", () => void shutdown("SIGTERM"));
	process.once("SIGHUP", () => void shutdown("SIGHUP"));
	const end = async (code) => {
		await harness.close(ctx);
		lock.release();
		return code;
	};

	try {
		const root = await harness.root(ctx, {
			agent: { model: manifest.model, cwd: manifest.workspace, instructions: WORKER_INSTRUCTIONS },
			init: async (tx, conversationId) => {
				Object.assign(await tx.doc(ChildDoc, conversationId), {
					childId,
					agentId: manifest.agentId,
					requestId: manifest.requestId,
					runId: manifest.runId,
					workspace: manifest.workspace,
					model: manifest.model,
					input: manifest.input,
					parent: manifest.parent,
					createdAt: manifest.createdAt,
				});
			},
		});
		const stored = (await harness.snapshot(AgentDoc, root.id, ctx))?.model;
		if (stored && formatModelRef(stored) !== formatModelRef(manifest.model)) {
			throw new Error(`Child store runs ${formatModelRef(stored)} but its record says ${formatModelRef(manifest.model)}`);
		}

		// Explicit cancellation (`pirex cancel`) is a file the worker watches. Look before anything can run.
		const cancelRequested = () => fs.existsSync(paths.cancel);
		const earlier = await root.commit((tx) => tx.submissionByRequest(root.id, manifest.requestId), ctx);
		if (!earlier && cancelRequested()) {
			log("cancellation was requested before the child started; nothing was submitted");
			writeResult({ status: "cancelled", submissionId: null, reason: "cancelled_before_start", detail: null, ambiguousOperations: [] });
			return await end(0);
		}

		let settled;
		if (settledStatus(earlier)) {
			// Settled by an earlier worker that died before writing result.json: record it; nothing runs, so the model
			// and its credentials are not needed.
			log(`submission ${earlier.id} already settled (${earlier.status}); recording it`);
			settled = earlier;
		} else {
			try {
				await validateModel(models, manifest.model);
			} catch (error) {
				if (!(error instanceof ModelSelectionError)) throw error;
				log(`invalid model: ${error.message}`);
				writeResult({ status: "failed", reason: `invalid_model: ${error.message}` });
				return await end(1);
			}
			if (cancelRequested()) {
				log("cancellation requested; aborting the child conversation before it continues");
				await root.abort(ctx);
			}
			harness.resume();
			let cancelTimer;
			const watchCancel = () => {
				if (!cancelRequested()) return;
				clearInterval(cancelTimer);
				log("cancellation requested; aborting the child conversation");
				void root.abort(ctx).catch(() => {});
			};
			cancelTimer = setInterval(watchCancel, 300);
			cancelTimer.unref();

			const submission = await root.submit(
				{ type: "input", content: manifest.input, requestId: manifest.requestId },
				ctx,
			);
			log(`submission ${submission.id} for request ${manifest.requestId}`);
			settled = await submission.wait(ctx);
			clearInterval(cancelTimer);
		}

		const ambiguousOperations = await findAmbiguousOperations(root, ctx);
		if (settled.status === "done") {
			const answer = assistantText(await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx));
			log(`done: ${answer}`);
			writeResult({ status: "done", submissionId: settled.id, answer, ambiguousOperations });
		} else {
			const cancelled = cancelRequested();
			log(`unanswered: ${settled.reason ?? "unknown"}`);
			writeResult({
				status: cancelled ? "cancelled" : "failed",
				submissionId: settled.id,
				reason: settled.reason ?? null,
				detail: settled.detail ?? null,
				ambiguousOperations,
			});
		}
		return await end(0);
	} catch (error) {
		if (stopping) return 130;
		log(`worker error: ${error.stack ?? error}`);
		await harness.close(ctx).catch(() => {});
		lock.release();
		return 1;
	}
}
