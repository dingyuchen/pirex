// A control request belongs to one live worker, never to a future attach or relaunch.
// Keep it separate from the chat inbox and acknowledge only the live catalog's decision.
import fs from "node:fs";
import path from "node:path";
import { parseAgentRef } from "./agents/registry.js";
import type { StoreOwner } from "./domain.js";
import { errorCode, errorMessage, readJson, sleep, writeJsonAtomic } from "./fsutil.js";
import { childPaths, isChildId, runPaths } from "./layout.js";
import { probeStoreLock } from "./lock.js";
import { readVersionedLenient, requireVersioned, VERSIONED } from "./migrate.js";
import { directModel, modelEffort } from "./model-choice.js";
import type { ModelSource } from "./models.js";

const channel = (dir: string, owner: StoreOwner) =>
	path.join(dir, `model-${owner.pid}-${Date.parse(owner.acquiredAt)}`);

/** Read-only check for an in-flight remote model switch request in this worker's control channel (`child-model.ts`). */
export function hasPendingModelRequest(childDir: string, owner: StoreOwner): boolean {
	const dir = channel(childDir, owner);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return false;
	}
	return names.some(name => name.endsWith(".request"));
}

function target(value: unknown) {
	if (typeof value !== "string" || !value.trim() || /\s/.test(value.trim()))
		throw new Error("Expected agent in PROVIDER:MODEL form");
	const { name, model } = parseAgentRef(value);
	if (!model) throw new Error("Expected agent in PROVIDER:MODEL form");
	return { provider: name === "claudecode" ? "claude" : name, model };
}

export async function switchChildModel(runDir: string, args: Record<string, unknown>): Promise<string> {
	if (Object.keys(args).some(key => key !== "child_id" && key !== "agent"))
		throw new Error("For an existing child, supply only child_id and agent. Use send_message for follow-ups.");
	const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
	const model = typeof args["agent"] === "string" ? args["agent"].trim() : "";
	if (!isChildId(id)) throw new Error("Expected child_id such as c-1a2b3c4d5e");
	target(model);
	const paths = childPaths(runDir, id);
	const run = requireVersioned(VERSIONED.run, runPaths(runDir).manifest);
	const child = readVersionedLenient(VERSIONED.child, paths.manifest);
	if (child?.childId !== id || child.runId !== run.runId) throw new Error(`${id} is not a child of this run`);
	const current = () => {
		const lock = probeStoreLock(paths.lock);
		const owner = lock.held ? lock.owner : undefined;
		if (owner?.role === "worker" && owner.childId === id && owner.runId === run.runId) return channel(paths.dir, owner);
		return undefined;
	};
	const dir = current();
	if (!dir || !fs.existsSync(dir)) throw new Error(`${id}'s worker is closed or unavailable`);
	const file = path.join(dir, crypto.randomUUID());
	const deadline = Date.now() + 25000;
	try {
		// Publish by rename without recreating a channel that closed meanwhile.
		fs.writeFileSync(file, JSON.stringify({ model, deadline }), { flag: "wx" });
		fs.renameSync(file, file + ".request");
		while (Date.now() < deadline) {
			await sleep(50);
			const reply = readJson(file + ".reply");
			if (reply === "queued" || reply === "applied") return `${id}: switch to ${model} ${reply}.`;
			if (typeof reply === "string") throw new Error(reply);
			if (current() !== dir || !fs.existsSync(dir))
				throw new Error(`${id}'s worker closed before confirming the switch`);
		}
		throw new Error(`${id}'s worker timed out. Switch status unknown`);
	} catch (error) {
		if (errorCode(error) === "ENOENT") throw new Error(`${id}'s worker closed before confirming the switch`);
		throw error;
	} finally {
		for (const suffix of ["", ".request", ".reply"]) fs.rmSync(file + suffix, { force: true });
	}
}

export function serveChildModels(dir: string, owner: StoreOwner, models: ModelSource, log: (message: string) => void) {
	const root = channel(dir, owner);
	fs.mkdirSync(root, { mode: 0o700 });
	let active: AbortController | undefined;
	let closed = false;
	async function handle(file: string) {
		const request = readJson(file + ".request") as { model?: unknown; deadline?: unknown } | undefined;
		if (typeof request?.deadline !== "number" || request.deadline <= Date.now()) return;
		const controller = new AbortController();
		active = controller;
		const timer = setTimeout(() => controller.abort(), Math.min(15000, request.deadline - Date.now()));
		let reply: string;
		try {
			const { provider, model } = target(request.model);
			const catalog = await models.open(provider, controller.signal);
			controller.signal.throwIfAborted();
			clearTimeout(timer);
			const choice = directModel(catalog, model);
			reply = await catalog.select(choice, modelEffort(choice));
		} catch (error) {
			reply = controller.signal.aborted ? "Model lookup timed out" : "Selection failed: " + errorMessage(error);
		} finally {
			clearTimeout(timer);
			controller.abort();
			active = undefined;
		}
		if (!closed && Date.now() < request.deadline) writeJsonAtomic(file + ".reply", reply);
	}
	// Watch only this channel. Drain on notification so idle panes do no polling,
	// coalesced events lose no requests and catalog lookups never overlap.
	async function drain() {
		if (active) return;
		while (!closed) {
			const name = fs.readdirSync(root).find(n => /^[a-f0-9-]{36}\.request$/.test(n));
			if (!name) return;
			// Keep the request visible to autoclose throughout lookup and selection.
			try {
				await handle(path.join(root, path.basename(name, ".request")));
			} finally {
				fs.rmSync(path.join(root, name), { force: true });
			}
		}
	}
	const report = (error: unknown) => log("Model control: " + errorMessage(error));
	const wake = () => void drain().catch(report);
	let watcher: fs.FSWatcher | undefined;
	function close() {
		if (closed) return;
		closed = true;
		watcher?.close();
		active?.abort();
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch (error) {
			log(errorMessage(error));
		}
	}
	try {
		watcher = fs.watch(root, { persistent: false }, wake);
		watcher.on("error", error => {
			close();
			report(error);
		});
		wake();
		return close;
	} catch (error) {
		close();
		throw error;
	}
}
