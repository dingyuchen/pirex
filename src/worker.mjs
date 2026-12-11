// A child worker: one process, launched by the parent through Rex, owning one child's Pi Durable store.
//
// It takes the child store's writer lock, opens its own Harness on `child.sqlite`, records its identity and parent
// relationship in the store (`pirex.child`), submits the delegated input under the child's stable request ID, and
// writes the settled outcome to `result.json` atomically before releasing the lock. Human-readable progress goes to
// the Rex pane and `worker.log`; machine-readable state stays in the store and the JSON files.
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
import { appendJsonl, readJson, writeJsonAtomic } from "./fsutil.mjs";
import { childPaths, runPaths } from "./layout.mjs";
import { acquireStoreLock, StoreLockedError } from "./lock.mjs";
import { formatModelRef, loadModels, ModelSelectionError, validateModel } from "./models.mjs";
import { OFFLINE_PROVIDER } from "./offline-provider.mjs";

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

export async function runWorker({ runDir, childId }) {
	const paths = childPaths(runDir, childId);
	const events = runPaths(runDir).events;
	const log = (line) => {
		const stamped = `[${new Date().toISOString()}] ${line}`;
		console.log(stamped);
		fs.appendFileSync(paths.log, `${stamped}\n`);
	};
	const manifest = readJson(paths.manifest);
	if (!manifest) throw new Error(`No child record at ${paths.manifest}`);
	const run = readJson(runPaths(runDir).manifest);

	const existing = readJson(paths.result);
	if (existing) {
		log(`child ${childId} already has a recorded result (${existing.status}); nothing to do`);
		return 0;
	}

	let lock;
	try {
		lock = acquireStoreLock(paths.store, { role: "worker", waitMs: 5000, info: { runId: run.runId, childId } });
	} catch (error) {
		if (error instanceof StoreLockedError) {
			log(`refusing to start: ${error.message}`);
			return 3;
		}
		throw error;
	}
	const launch = manifest.launches.at(-1)?.n ?? 0;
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

	const models = await loadModels({ offlineOnly: manifest.model.provider === OFFLINE_PROVIDER });
	try {
		await validateModel(models, manifest.model);
	} catch (error) {
		if (!(error instanceof ModelSelectionError)) throw error;
		log(`invalid model: ${error.message}`);
		writeResult({ status: "failed", reason: `invalid_model: ${error.message}` });
		lock.release();
		return 1;
	}

	const registry = createRegistry();
	const Worker = defineExtension({
		name: "pirex-worker",
		tools: [
			createCodexTool({
				workspace: manifest.workspace,
				config: manifest.codex ?? {},
				onProgress: (line) => log(`  codex | ${line}`),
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
		harness.resume();

		// Explicit cancellation (`pirex cancel`) is a file the worker watches.
		const cancelTimer = setInterval(() => {
			if (fs.existsSync(paths.cancel)) {
				clearInterval(cancelTimer);
				log("cancellation requested; aborting the child conversation");
				void root.abort(ctx).catch(() => {});
			}
		}, 300);
		cancelTimer.unref();

		const submission = await root.submit(
			{ type: "input", content: manifest.input, requestId: manifest.requestId },
			ctx,
		);
		log(`submission ${submission.id} for request ${manifest.requestId}`);
		const settled = await submission.wait(ctx);
		clearInterval(cancelTimer);

		const ambiguousOperations = await findAmbiguousOperations(root, ctx);
		if (settled.status === "done") {
			const answer = assistantText(await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx));
			log(`done: ${answer}`);
			writeResult({ status: "done", submissionId: settled.id, answer, ambiguousOperations });
		} else {
			const cancelled = fs.existsSync(paths.cancel);
			log(`unanswered: ${settled.reason ?? "unknown"}`);
			writeResult({
				status: cancelled ? "cancelled" : "failed",
				submissionId: settled.id,
				reason: settled.reason ?? null,
				detail: settled.detail ?? null,
				ambiguousOperations,
			});
		}
		await harness.close(ctx);
		lock.release();
		return 0;
	} catch (error) {
		if (stopping) return 130;
		log(`worker error: ${error.stack ?? error}`);
		await harness.close(ctx).catch(() => {});
		lock.release();
		return 1;
	}
}
