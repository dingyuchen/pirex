// A control request belongs to one live worker, never to a future attach or relaunch.
// Keep it separate from the chat inbox and acknowledge only the live catalog's decision.
import fs from "node:fs";
import path from "node:path";
import { canonicalProvider } from "./agents/registry.ts";
import { Records, type StoreOwner } from "./domain.ts";
import {
	errorCode,
	errorMessage,
	readJson,
	readRecordLenient,
	requireRecord,
	sleep,
	writeJsonAtomic,
} from "./fsutil.ts";
import { childPaths, isChildId, runPaths } from "./layout.ts";
import { PARENT } from "./messages.ts";
import { probeStoreLock } from "./lock.ts";
import { directModel, modelEffort } from "./model-choice.ts";
import type { ModelSource } from "./models.ts";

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

type ModelTarget = {
	readonly provider?: string | undefined;
	readonly model?: string | undefined;
	readonly effort?: string | undefined;
};

function singleToken(name: "provider" | "model" | "effort", value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`Expected \`${name}\` to be a non-empty string`);
	const trimmed = value.trim();
	if (!trimmed || /\s/.test(trimmed)) throw new Error(`Expected \`${name}\` to be a non-empty token without spaces`);
	if (name === "provider") {
		if (trimmed.includes(":"))
			throw new Error("Expected `provider` to be a provider name without `:model`; pass `model` separately");
		return canonicalProvider(trimmed);
	}
	return trimmed;
}

function parseTarget(input: Record<string, unknown>): ModelTarget {
	const provider = singleToken("provider", input["provider"]);
	const model = singleToken("model", input["model"]);
	const effort = singleToken("effort", input["effort"]);
	if (!provider && !model && !effort) throw new Error("Supply at least one of provider, model, or effort");
	return { provider, model, effort };
}

function targetLabel(target: ModelTarget): string {
	const parts = [
		[target.provider, target.model].filter(Boolean).join(":"),
		target.effort ? `effort ${target.effort}` : "",
	].filter(Boolean);
	return parts.join(" · ");
}

const SWITCH_KEYS = new Set(["child_id", "provider", "model", "effort"]);

export async function switchChildModel(
	runDir: string,
	args: Record<string, unknown>,
	parentId: string = PARENT,
): Promise<{ status: "applied" | "queued"; message: string }> {
	if (Object.keys(args).some(key => !SWITCH_KEYS.has(key))) {
		throw new Error(
			"For an existing child, supply only child_id with provider, model, and/or effort. Use send_message for follow-ups.",
		);
	}
	const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
	if (!isChildId(id)) throw new Error("Expected child_id such as c-1a2b3c4d5e");
	const spec = parseTarget(args);
	const paths = childPaths(runDir, id);
	const run = requireRecord(Records.run, runPaths(runDir).manifest);
	const child = readRecordLenient(Records.child, paths.manifest);
	if (child?.childId !== id || child.runId !== run.runId) throw new Error(`${id} is not a child of this run`);
	if (id === parentId || (child.parentId ?? PARENT) !== parentId) throw new Error(`${id} is not your direct child`);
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
		fs.writeFileSync(
			file,
			JSON.stringify({
				...(spec.provider ? { provider: spec.provider } : {}),
				...(spec.model ? { model: spec.model } : {}),
				...(spec.effort ? { effort: spec.effort } : {}),
				deadline,
			}),
			{ flag: "wx" },
		);
		fs.renameSync(file, file + ".request");
		while (Date.now() < deadline) {
			await sleep(50);
			const reply = readJson(file + ".reply");
			if (reply === "queued" || reply === "applied")
				return { status: reply, message: `${id}: switch to ${targetLabel(spec)} ${reply}.` };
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
		const request = readJson(file + ".request") as Record<string, unknown> | undefined;
		if (!request || typeof request["deadline"] !== "number" || request["deadline"] <= Date.now()) return;
		const controller = new AbortController();
		active = controller;
		const timer = setTimeout(() => controller.abort(), Math.min(15000, request["deadline"] - Date.now()));
		let reply: string;
		try {
			const spec = parseTarget(request);
			const provider = spec.provider ?? models.providers().find(p => p.current)?.id;
			if (!provider) throw new Error("No active provider");
			const catalog = await models.open(provider, controller.signal);
			controller.signal.throwIfAborted();
			clearTimeout(timer);
			// Without a model, keep the current one. Guess only for another provider; on the active one, an effort-only
			// request must never switch models.
			const choice = spec.model
				? directModel(catalog, spec.model)
				: (catalog.models.find(m => m.current) ?? (catalog.context === "active" ? undefined : catalog.models[0]));
			if (!choice) {
				throw new Error(
					catalog.models.length
						? `${catalog.provider} reports no current model; pass \`model\` too`
						: `${catalog.provider} offers no models`,
				);
			}
			if (spec.effort !== undefined && !choice.efforts?.includes(spec.effort)) {
				const known = choice.efforts?.length
					? ` (supported: ${choice.efforts.join(", ")})`
					: " (this model has no effort levels)";
				throw new Error(
					`${catalog.provider}${choice.id ? `:${choice.id}` : ""} does not support effort "${spec.effort}"${known}`,
				);
			}
			const effort = spec.effort !== undefined ? spec.effort : modelEffort(choice);
			reply = await catalog.select(choice, effort);
		} catch (error) {
			reply = controller.signal.aborted ? "Model lookup timed out" : "Selection failed: " + errorMessage(error);
		} finally {
			clearTimeout(timer);
			controller.abort();
			active = undefined;
		}
		if (!closed && Date.now() < request["deadline"]) writeJsonAtomic(file + ".reply", reply);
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
