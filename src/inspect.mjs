// `pirex inspect`: a read-only view of a run. Stores are opened through a read-only Harness, which is safe beside a
// live writer and commits, recovers, or runs nothing.
import fs from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AgentDoc, createRegistry, Harness, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ChildDoc, ParentDoc } from "./docs.mjs";
import { readJson, readJsonl } from "./fsutil.mjs";
import { childPaths, runPaths } from "./layout.mjs";
import { probeStoreLock } from "./lock.mjs";
import { formatModelRef, loadModels } from "./models.mjs";
import * as rex from "./rex.mjs";

const clip = (text, max = 160) => (text.length > max ? `${text.slice(0, max)}…` : text);

function summarizeEntry(entry) {
	const message = entry.model?.[0];
	let summary = "";
	if (message) {
		const content = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content) }];
		summary = content
			.map((block) =>
				block.type === "text"
					? block.text
					: block.type === "toolCall"
						? `${block.name}(${JSON.stringify(block.arguments)})`
						: `[${block.type}]`,
			)
			.join(" ");
	}
	return {
		id: entry.id,
		kind: entry.kind,
		...(message?.role === "assistant" ? { model: `${message.provider}/${message.model}` } : {}),
		...(message?.role === "toolResult" ? { tool: message.toolName, isError: message.isError } : {}),
		text: clip(summary.replace(/\s+/g, " ").trim()),
	};
}

/** Read one store without writing to it. Returns undefined when the store file does not exist yet. */
export async function readStore(file, models, docToken) {
	if (!fs.existsSync(file)) return undefined;
	// The storage open runs Pi Durable's idempotent schema check (CREATE IF NOT EXISTS / INSERT OR IGNORE), which a
	// SQLite read-only connection refuses, so the connection is read-write and the Harness is read-only: it commits
	// nothing, recovers nothing, and runs no task. SQLite's own locking keeps this safe beside a live writer.
	const harness = await Harness.open(
		await openNodeSqliteStorage(file),
		{ models, registry: createRegistry(), readOnly: true },
		ctx,
	);
	try {
		const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
		if (!root) return { exists: true, conversations: 0 };
		const entries = [];
		let cursor;
		do {
			const page = await root.entries({ order: "ascending" }, 500, cursor, ctx);
			entries.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);
		const agent = await harness.snapshot(AgentDoc, root.id, ctx);
		const live = await harness.snapshot(LiveDoc, root.id, ctx);
		const doc = await harness.snapshot(docToken, root.id, ctx);
		const inspection = await harness.inspect(ctx);
		const userInputs = entries.filter((entry) => entry.kind === "pi.user").length;
		return {
			exists: true,
			model: agent?.model ? formatModelRef(agent.model) : null,
			busy: live?.run !== undefined,
			runFailure: live?.runFailure ?? null,
			userInputs,
			steers: entries.filter((entry) => entry.kind === "pirex.steer").length,
			assistantAnswers: entries.filter((entry) => entry.kind === "pi.assistant").length,
			liveTasks: inspection.tasks.map((task) => ({ id: task.record.id, kind: task.record.kind, state: task.state.kind })),
			pendingSubmissions: inspection.submissions.length,
			doc,
			transcript: entries.map(summarizeEntry),
		};
	} finally {
		await harness.close(ctx);
	}
}

export async function inspectRun(runDir, { rexStatus = true } = {}) {
	const paths = runPaths(runDir);
	const run = readJson(paths.manifest);
	const models = await loadModels({ offlineOnly: true }); // reads need no provider
	const parent = {
		lock: probeStoreLock(paths.store),
		result: readJson(paths.result) ?? null,
		store: await readStore(paths.store, models, ParentDoc),
	};
	const children = [];
	const ids = fs.existsSync(paths.children) ? fs.readdirSync(paths.children).sort() : [];
	for (const childId of ids) {
		const cp = childPaths(runDir, childId);
		const manifest = readJson(cp.manifest);
		if (!manifest) continue;
		const last = manifest.launches.at(-1);
		children.push({
			childId,
			agentId: manifest.agentId,
			requestId: manifest.requestId,
			model: formatModelRef(manifest.model),
			input: manifest.input,
			parentToolCallId: manifest.parent.toolCallId,
			launches: manifest.launches.map((launch) => ({ ...launch, workerExit: readJson(cp.launchExit(launch.n)) ?? null })),
			cancelRequested: fs.existsSync(cp.cancel),
			codexGroup: readJson(cp.codexGroup) ?? null,
			lock: probeStoreLock(cp.store),
			result: readJson(cp.result) ?? null,
			rex: last && rexStatus ? { blockId: last.blockId, ...(await rex.blockProcess(run.rex.sessionId, last.blockId)) } : null,
			store: await readStore(cp.store, models, ChildDoc),
			paths: { dir: cp.dir, store: cp.store, log: cp.log },
		});
	}
	return { runDir, run, parent, children, events: readJsonl(paths.events) };
}

export function formatInspection(view) {
	const { run, parent, children } = view;
	const out = [];
	out.push(`Run ${run.runId}  (${view.runDir})`);
	out.push(`  workspace     ${run.workspace}`);
	out.push(`  rex session   ${run.rex.sessionId}${run.rex.created ? " (created for this run)" : ""}`);
	out.push(`  parent agent  ${run.agentId} on ${formatModelRef(run.parentModel)}`);
	out.push(`  child default ${run.childModel ? formatModelRef(run.childModel) : "(parent model)"}`);
	out.push(`  task          ${run.task ? clip(run.task.replace(/\s+/g, " "), 200) : "(none yet: interactive run)"}`);
	const ps = parent.store;
	out.push(
		`  parent store  ${parent.lock.held ? `LOCKED by ${parent.lock.owner?.role ?? "?"} pid ${parent.lock.owner?.pid ?? "?"}` : "not open"}; ` +
			(ps ? `${ps.userInputs} input(s), ${ps.assistantAnswers} assistant message(s), ${ps.busy ? "busy" : "idle"}` : "not created"),
	);
	if (ps?.runFailure) out.push(`  run failure   ${JSON.stringify(ps.runFailure)}`);
	out.push(`  result        ${parent.result ? `${parent.result.status}` : "(none yet)"}`);
	if (parent.result?.answer) for (const line of parent.result.answer.split("\n")) out.push(`      ${line}`);
	out.push(`Children (${children.length})`);
	for (const child of children) {
		const store = child.store;
		out.push(`  ${child.childId}  ${child.model}  request ${child.requestId}`);
		out.push(`      input     ${clip(child.input.replace(/\s+/g, " "), 120)}`);
		out.push(
			`      worker    ${child.lock.held ? `running (pid ${child.lock.owner?.pid ?? "?"}${child.lock.owner?.interactive ? ", interactive" : ""})` : "not running"}; ` +
				`${child.launches.length} launch(es)` +
				(child.rex ? `; Rex pane ${child.rex.blockId} ${child.rex.state}${child.rex.exitCode !== undefined ? ` (exit ${child.rex.exitCode})` : ""}` : ""),
		);
		for (const launch of child.launches) {
			if (launch.placement === "pending") out.push(`      launch ${launch.n}  placement not yet confirmed by Rex`);
			if (launch.placement === "adopted") out.push(`      launch ${launch.n}  placement recovered from Rex after a parent restart`);
			if (launch.workerExit) out.push(`      launch ${launch.n}  worker exited with code ${launch.workerExit.code} at ${launch.workerExit.at}`);
			if (launch.ended) out.push(`      launch ${launch.n}  ended: ${launch.ended.reason}`);
		}
		if (child.codexGroup) {
			out.push(`      codex     call ${child.codexGroup.callId ?? "?"} in process group ${child.codexGroup.pgid ?? "?"} (worker pid ${child.codexGroup.workerPid ?? "?"})`);
		}
		if (store) out.push(`      store     model ${store.model}; ${store.userInputs} input(s), ${store.steers} steer(s); ${store.busy ? "busy" : "idle"}`);
		out.push(`      result    ${child.result ? `${child.result.status}${child.result.answer ? `: ${clip(child.result.answer.replace(/\s+/g, " "), 140)}` : ""}` : "(none yet)"}`);
		for (const op of child.result?.ambiguousOperations ?? []) out.push(`      AMBIGUOUS ${op.tool} ${op.callId} was ${op.reason ?? "interrupted"}; workspace effect unknown`);
	}
	return out.join("\n");
}
