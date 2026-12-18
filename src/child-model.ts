// A control request belongs to one live worker, never to a future attach or relaunch.
// Keep it separate from the chat inbox and acknowledge only the live catalog's decision.
import fs from "node:fs";
import path from "node:path";
import { Cause, Fiber } from "effect";
import { attempt, Effect, fromSync, Result, runDetached } from "./effect.ts";
import { canonicalProvider } from "./agents/registry.ts";
import { Records, type StoreOwner } from "./domain.ts";
import { errorCode, errorMessage, readJson, readRecordLenient, requireRecord, writeJsonAtomic } from "./fsutil.ts";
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
	return Result.getOrElse(
		attempt(() => fs.readdirSync(dir).some(name => name.endsWith(".request"))),
		() => false,
	);
}

export function modelTarget(input: Record<string, unknown>, mode: "switch" | "delegate") {
	function token(name: "provider" | "model" | "effort") {
		const value = input[name];
		const field = "`" + name + "`";
		const expected = mode === "switch" ? "Expected " + field + " to be" : "delegate's " + field + " must be";
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw new Error(`${expected} a non-empty string`);
		const trimmed = value.trim();
		if (!trimmed || /\s/.test(trimmed)) throw new Error(`${expected} a non-empty token without spaces`);
		if (name === "provider") {
			if (trimmed.includes(":"))
				throw new Error(`${expected} a provider name without \`:model\`; pass \`model\` separately`);
			if (mode === "switch") return canonicalProvider(trimmed);
		}
		return trimmed;
	}

	const provider = token("provider");
	const model = token("model");
	const effort = token("effort");
	if (mode === "switch" && !provider && !model && !effort)
		throw new Error("Supply at least one of provider, model, or effort");
	return { provider, model, effort };
}

function targetLabel(target: ReturnType<typeof modelTarget>): string {
	const parts = [
		[target.provider, target.model].filter(Boolean).join(":"),
		target.effort ? `effort ${target.effort}` : "",
	].filter(Boolean);
	return parts.join(" · ");
}

const SWITCH_KEYS = new Set(["child_id", "provider", "model", "effort"]);

export function switchChildModel(
	runDir: string,
	args: Record<string, unknown>,
	parentId: string = PARENT,
): Effect.Effect<{ status: "applied" | "queued"; message: string }, unknown> {
	return Effect.gen(function* () {
		const { id, spec, current, dir, file, deadline } = yield* fromSync(() => {
			if (Object.keys(args).some(key => !SWITCH_KEYS.has(key))) {
				throw new Error(
					"For an existing child, supply only child_id with provider, model, and/or effort. Use send_message for follow-ups.",
				);
			}
			const id = typeof args["child_id"] === "string" ? args["child_id"].trim() : "";
			if (!isChildId(id)) throw new Error("Expected child_id such as c-1a2b3c4d5e");
			const spec = modelTarget(args, "switch");
			const paths = childPaths(runDir, id);
			const run = requireRecord(Records.run, runPaths(runDir).manifest);
			const child = readRecordLenient(Records.child, paths.manifest);
			if (child?.childId !== id || child.runId !== run.runId) throw new Error(`${id} is not a child of this run`);
			if (id === parentId || (child.parentId ?? PARENT) !== parentId) throw new Error(`${id} is not your direct child`);
			const current = () => {
				const lock = probeStoreLock(paths.lock);
				const owner = lock.held ? lock.owner : undefined;
				if (owner?.role === "worker" && owner.childId === id && owner.runId === run.runId)
					return channel(paths.dir, owner);
				return undefined;
			};
			const dir = current();
			if (!dir || !fs.existsSync(dir)) throw new Error(`${id}'s worker is closed or unavailable`);
			const file = path.join(dir, crypto.randomUUID());
			const deadline = Date.now() + 25000;
			return { id, spec, current, dir, file, deadline };
		});
		const closed = () => new Error(`${id}'s worker closed before confirming the switch`);
		return yield* Effect.gen(function* () {
			// Publish by rename without recreating a channel that closed meanwhile.
			yield* fromSync(() => {
				fs.writeFileSync(file, JSON.stringify({ ...spec, deadline }), { flag: "wx" });
				fs.renameSync(file, file + ".request");
			});
			while (Date.now() < deadline) {
				yield* Effect.sleep(50);
				const reply = yield* fromSync(() => readJson(file + ".reply"));
				if (reply === "queued" || reply === "applied")
					return { status: reply, message: `${id}: switch to ${targetLabel(spec)} ${reply}.` } as const;
				if (typeof reply === "string") return yield* Effect.fail(new Error(reply));
				if (!(yield* fromSync(() => current() === dir && fs.existsSync(dir)))) return yield* Effect.fail(closed());
			}
			return yield* Effect.fail(new Error(`${id}'s worker timed out. Switch status unknown`));
		}).pipe(
			Effect.mapError(error => (errorCode(error) === "ENOENT" ? closed() : error)),
			Effect.ensuring(
				Effect.sync(() => {
					for (const suffix of ["", ".request", ".reply"]) fs.rmSync(file + suffix, { force: true });
				}),
			),
		);
	});
}

const LOOKUP_TIMED_OUT = new Error("Model lookup timed out");

export function serveChildModels(dir: string, owner: StoreOwner, models: ModelSource, log: (message: string) => void) {
	const root = channel(dir, owner);
	fs.mkdirSync(root, { mode: 0o700 });
	/** Stops the lookup in progress, or closes the catalog it opened. */
	let cancel: (() => void) | undefined;
	let closed = false;
	const handle = Effect.fnUntraced(function* (file: string) {
		const request = yield* fromSync(() => readJson(file + ".request") as Record<string, unknown> | undefined);
		if (!request || typeof request["deadline"] !== "number" || request["deadline"] <= Date.now()) return;
		const timeoutMs = Math.min(15000, request["deadline"] - Date.now());
		const select = Effect.gen(function* () {
			const spec = yield* fromSync(() => modelTarget(request, "switch"));
			const provider = spec.provider ?? (yield* fromSync(() => models.providers().find(p => p.current)?.id));
			if (!provider) return yield* Effect.fail(new Error("No active provider"));
			const opening = yield* Effect.forkChild(
				models.open(provider).pipe(
					Effect.timeout(timeoutMs),
					Effect.mapError(error => (Cause.isTimeoutError(error) ? LOOKUP_TIMED_OUT : error)),
				),
			);
			cancel = () => opening.interruptUnsafe();
			const catalog = yield* Fiber.join(opening);
			cancel = () => runDetached(catalog.close);
			const { choice, effort } = yield* fromSync(() => {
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
				return { choice, effort: spec.effort ?? modelEffort(choice) };
			});
			return yield* catalog.select(choice, effort);
		});
		const reply = yield* select.pipe(
			Effect.catch(error =>
				Effect.succeed(
					error === LOOKUP_TIMED_OUT ? "Model lookup timed out" : "Selection failed: " + errorMessage(error),
				),
			),
			Effect.ensuring(
				Effect.sync(() => {
					cancel?.();
					cancel = undefined;
				}),
			),
		);
		if (!closed && Date.now() < request["deadline"]) yield* fromSync(() => writeJsonAtomic(file + ".reply", reply));
	});
	// Watch only this channel. Drain on notification so idle panes do no polling,
	// coalesced events lose no requests and catalog lookups never overlap.
	let draining = false;
	const drain = Effect.gen(function* () {
		while (!closed) {
			const name = yield* fromSync(() => fs.readdirSync(root).find(n => /^[a-f0-9-]{36}\.request$/.test(n)));
			if (!name) return;
			// Keep the request visible to autoclose throughout lookup and selection.
			yield* handle(path.join(root, path.basename(name, ".request"))).pipe(
				Effect.ensuring(Effect.sync(() => fs.rmSync(path.join(root, name), { force: true }))),
			);
		}
	});
	const report = (error: unknown) => log("Model control: " + errorMessage(error));
	const wake = () => {
		if (draining) return;
		draining = true;
		runDetached(
			drain.pipe(
				Effect.catch(error => Effect.sync(() => report(error))),
				Effect.ensuring(
					Effect.sync(() => {
						draining = false;
					}),
				),
			),
		);
	};
	let watcher: fs.FSWatcher | undefined;
	function close() {
		if (closed) return;
		closed = true;
		watcher?.close();
		cancel?.();
		const removed = attempt(() => fs.rmSync(root, { recursive: true, force: true }));
		if (Result.isFailure(removed)) log(errorMessage(removed.failure));
	}
	const started = attempt(() => {
		watcher = fs.watch(root, { persistent: false }, wake);
		watcher.on("error", error => {
			close();
			report(error);
		});
		wake();
	});
	if (Result.isFailure(started)) {
		close();
		throw started.failure;
	}
	return close;
}
