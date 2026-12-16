// A pane has one active harness. Browsing another provider starts it lazily, without sending a prompt.
// Its native session ID belongs to that provider alone. Selection commits the change, Esc discards it.
//
// A switch never happens mid-turn: one chosen while the pane works is queued and applies when the work ends. Moving to
// another provider hands the conversation off (handoff.ts): a provider that never saw it gets the whole history, one
// whose earlier session is resumed gets what it missed. The handoff is owed in session.json (`handoff`, pending) and
// goes inline with the next prompt and is marked injected on the provider's acknowledgement.
// `/model PROVIDER --fresh` switches without one.
import { attempt, Effect, fromSync, Result } from "./effect.ts";
import fs from "node:fs";
import { saveModelPreference, listAgents, parseAgentRef, providerLabel, startAgent } from "./agents/registry.ts";
import { aborted, type ModelChoice, type StartOptions } from "./agents/types.ts";
import { ThreadBusyError } from "./servers/thread.ts";
import { type Conversation, HANDOFF_CONTINUE_PROMPT } from "./conversation.ts";
import { readTranscript } from "./transcript.ts";
import {
	Records,
	type HandoffStrategy,
	type PendingHandoff,
	type SessionRecord,
	type TranscriptEntry,
} from "./domain.ts";
import { errorCode, errorMessage, readRecord, writeJsonAtomic } from "./fsutil.ts";
import { buildHandoff, transitionPolicy } from "./handoff.ts";
import { queryUsage, type UsageReport } from "./usage.ts";

export type Catalog = {
	provider: string;
	context: "active" | "new" | "resumed";
	/** What the provider will be handed when the switch applies (none for the active provider or `--fresh`). */
	handoff: HandoffStrategy | undefined;
	models: ModelChoice[];
	/** Applies the choice now, or queues it until the pane's work ends. */
	select: (choice: ModelChoice, effort?: string) => Effect.Effect<"applied" | "queued", unknown>;
};

export type ModelSource = {
	newSession?: () => Effect.Effect<void, unknown>;
	usage?: (signal: AbortSignal) => Effect.Effect<UsageReport[], unknown>;
	providers: () => ModelChoice[];
	open: (provider: string, signal: AbortSignal, options?: { fresh?: boolean }) => Effect.Effect<Catalog, unknown>;
	/** Discover models for `provider` without keeping a temporary preview session open. */
	listModels?: (provider: string, signal: AbortSignal) => Effect.Effect<ModelChoice[], unknown>;
	/** Whether a switch to another provider is queued (chosen while the pane works): the next prompt goes there. */
	hasQueuedProvider?: () => boolean;
};

type PaneOptions = {
	conversation: Conversation;
	sessionFile: string;
	record: SessionRecord;
	options: StartOptions;
	hasOutstandingChildren?: () => boolean;
	/** The parent also tracks the active agent in run.json for future delegations. */
	updateRun?: (ref: string, effort?: string) => void;
};

const providerOf = (agent: string): string => parseAgentRef(agent).name;

/** Only replace damaged metadata if a transcript survives. Backup is deferred until the open commits. */
export function readSavedSession(file: string, replay: readonly TranscriptEntry[]) {
	const saved = attempt(() => readRecord(Records.session, file));
	if (Result.isSuccess(saved)) return { earlier: saved.success };
	const error = saved.failure;
	if (errorCode(error) || !replay.length) throw error;
	return {
		earlier: undefined,
		backup: () => {
			const backup = file + ".damaged-" + crypto.randomUUID();
			fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
			return backup;
		},
	};
}

/**
 * What a reopened pane owes its session. A native session that cannot reopen (an ACP agent without `loadSession`, an
 * expired thread) is replaced by an empty one, which needs the whole history: a pending delta becomes a full handoff,
 * and a session that had already been used (with any handoff it got already injected) is owed one afresh.
 */
export function handoffAfterReopen(
	earlier: SessionRecord | undefined,
	resumed: boolean,
	replay: readonly TranscriptEntry[],
	agent: string,
): PendingHandoff | undefined {
	const handoff = earlier?.handoff;
	if (resumed) return handoff;
	const since = earlier?.contextStart ?? 0;
	if (handoff?.state === "pending") {
		return handoff.strategy === "delta_since_target_last_seen"
			? { ...handoff, strategy: "full_thread_summary", since }
			: handoff;
	}
	// An unused --fresh switch has older history by design. A prompt recorded *after* the
	// session was opened can precede the busy event that would have cleared unused.
	if (!earlier || earlier.unused) {
		const hasWork = replay
			.slice(since)
			.some(
				entry =>
					["user", "task", "pirex", "busy", "message"].includes(entry.kind) &&
					(!earlier || Date.parse(entry.at) >= Date.parse(earlier.updatedAt)),
			);
		if (!hasWork) return handoff;
	}
	return {
		state: "pending",
		strategy: "full_thread_summary",
		from: earlier?.agent ?? agent,
		since,
		at: new Date().toISOString(),
	};
}

/** Keep the resolved model even for a bare provider ref when reopening a reset pane. */
export function sessionModel(record: SessionRecord | undefined): string | undefined {
	return record?.contextStart !== undefined && record.model !== "default" ? (record.model ?? undefined) : undefined;
}

export function paneModels(pane: PaneOptions): ModelSource {
	const { conversation, record } = pane;
	const notice = (text: string, level: "info" | "warn" = "info") =>
		conversation.record({ kind: "notice", level, text });
	const save = (value: SessionRecord = record): void => writeJsonAtomic(pane.sessionFile, value);
	const replace = (next: SessionRecord): void => {
		for (const key of Object.keys(record)) delete (record as Record<string, unknown>)[key];
		Object.assign(record, next);
	};
	const entries = () => readTranscript(conversation.transcript, { strict: true });
	// Keep persisted offsets absolute, including when a delta falls back to a full handoff on reopen.
	const history = (strategy: HandoffStrategy, since: number, from: string, to: string) => {
		const start = record.contextStart ?? 0;
		return buildHandoff(entries().slice(start), { strategy, since: Math.max(0, since - start), from, to });
	};
	const previousFor = (provider: string) =>
		record.previous?.find(
			s =>
				providerOf(s.agent) === provider && (record.contextStart === undefined || (s.seen ?? 0) > record.contextStart),
		);
	/** The provider the history comes from: the one that last worked here (a new session that never got a prompt did not). */
	const origin = (): string => (record.unused && record.handoff ? record.handoff.from : conversation.session.agent);

	// A busy event is local. Keep the handoff pending until the harness acknowledges the prompt.
	conversation.prelude = () => {
		const pending = record.handoff;
		if (pending?.state !== "pending") return undefined;
		const handoff = history(pending.strategy, pending.since, pending.from, conversation.session.agent);
		if (!handoff) {
			delete record.handoff;
			save();
			return undefined;
		}
		return {
			context: handoff.text,
			entry: { from: pending.from, status: pending.strategy, items: handoff.items, omitted: handoff.omitted },
			accept() {
				const next = {
					...record,
					unused: false,
					handoff: { ...pending, state: "injected" as const, injectedAt: new Date().toISOString() },
				};
				save(next);
				Object.assign(record, next);
			},
		};
	};

	type Queued = {
		provider: string;
		label: string;
		apply: () => Effect.Effect<void, unknown>;
		discard: Effect.Effect<void>;
	};
	let queued: Queued | undefined;
	let closed = false;
	let changing = false;
	function change<T>(action: () => Effect.Effect<T, unknown>): Effect.Effect<T, unknown> {
		return Effect.acquireUseRelease(
			fromSync(() => {
				if (closed) throw new Error("The pane is closed");
				if (changing) throw new Error("A session change is already in progress");
				changing = true;
			}),
			action,
			() =>
				Effect.sync(() => {
					changing = false;
				}),
		);
	}
	const reset = Effect.fnUntraced(function* () {
		const active = conversation.session;
		const count = conversation.recorded.length;
		const check = () => {
			if (closed || active !== conversation.session) throw new Error("The pane closed or changed session");
			if (conversation.busy || count !== conversation.recorded.length)
				throw new Error("Wait for the pane to be idle before starting a new session");
			if (pane.hasOutstandingChildren?.())
				throw new Error("Wait for outstanding children before starting a new session");
			if (queued) throw new Error("A model switch is queued");
		};
		yield* fromSync(check);
		const candidate = yield* startAgent(active.agent, {
			...pane.options,
			resume: undefined,
			effort: record.effort,
			model: active.model === "default" ? undefined : active.model,
		});
		yield* fromSync(() => {
			check();
			if (candidate.sessionId === active.sessionId) throw new Error("The provider reused the current session");
			const now = new Date().toISOString();
			const next: SessionRecord = {
				agent: candidate.agent,
				sessionId: candidate.sessionId,
				model: candidate.model ?? null,
				...(record.effort ? { effort: record.effort } : {}),
				startedAt: now,
				updatedAt: now,
				unused: true,
				contextStart: entries().length,
			};
			save(next);
			replace(next);
		}).pipe(Effect.onError(() => Effect.ignore(candidate.close())));
		conversation.replaceSession(candidate, { reset: true });
	});

	const dropQueued = Effect.suspend(() => {
		const previous = queued;
		queued = undefined;
		return previous?.discard ?? Effect.void;
	});
	const applyQueued = (): void => {
		const next = queued;
		if (!next) return;
		queued = undefined;
		Effect.runFork(
			change(next.apply).pipe(
				Effect.catch(error =>
					Effect.map(next.discard, () => {
						notice(`Switching to ${next.label} failed: ${errorMessage(error)}`, "warn");
					}),
				),
			),
		);
	};
	conversation.beforePrompt = applyQueued;
	conversation.on(event => {
		if (event.type === "closed") {
			closed = true;
			Effect.runFork(dropQueued);
			return;
		}
		if (event.type !== "entry") return;
		const { kind } = event.entry;
		if (kind === "busy" && record.unused && record.handoff?.state !== "pending") {
			record.unused = false;
			save();
		}
		// The work ended: a queued switch applies before anything else is sent.
		if (kind === "idle") applyQueued();
	});

	const providers = () => {
		const current = providerOf(conversation.session.agent);
		return listAgents()
			.filter(a => a.available || a.name === current)
			.map(a => ({
				id: a.name,
				label: providerLabel(a.name),
				current: a.name === current,
			}))
			.sort((a, b) => Number(b.current) - Number(a.current));
	};

	function providerOption(provider: string) {
		const option = providers().find(p => p.id === provider);
		if (!option) throw new Error(`Provider "${provider}" is unavailable. See pirex agents`);
		return option;
	}

	function open(
		provider: string,
		signal: AbortSignal,
		{ fresh = false }: { fresh?: boolean } = {},
	): Effect.Effect<Catalog, unknown> {
		return Effect.gen(function* () {
			const option = yield* fromSync(() => providerOption(provider));
			const active = conversation.session;
			const saved = option.current || fresh ? undefined : previousFor(provider);
			const start = (resume: string | undefined) =>
				startAgent(saved?.agent ?? provider, {
					...pane.options,
					model: undefined,
					effort: saved?.effort,
					signal,
					resume,
				});
			// A saved session that cannot reopen is replaced by a new one, which is then handed the whole history.
			const candidate = option.current
				? active
				: yield* start(saved?.sessionId).pipe(
						Effect.catch(error => {
							if (!saved || signal.aborted || error instanceof ThreadBusyError) return Effect.fail(error);
							return start(undefined);
						}),
					);
			let retained = candidate === active;
			const discard = Effect.suspend(() => {
				if (retained) return Effect.void;
				retained = true;
				return Effect.ignore(candidate.close());
			});
			const onAbort = () => Effect.runFork(discard);
			if (!retained) signal.addEventListener("abort", onAbort, { once: true });
			return yield* Effect.gen(function* (): Effect.fn.Return<Catalog, unknown> {
				if (signal.aborted) return yield* Effect.fail(signal.reason);
				const models = candidate.listModels ? yield* candidate.listModels() : [];
				if (signal.aborted) return yield* Effect.fail(signal.reason);
				// An ACP agent may offer only its own default, with no model-selection capability.
				if (!models.length) models.push({ id: "", label: candidate.model || "Provider default", current: true });
				const priorEffort = option.current ? record.effort : saved?.effort;
				const current = models.find(m => m.current);
				if (current && priorEffort && !current.explicitEffort) current.effort = priorEffort;
				const context = option.current
					? "active"
					: saved && saved.sessionId === candidate.sessionId
						? "resumed"
						: "new";
				const transition = transitionPolicy({
					sameProvider: option.current === true,
					sameModel: false,
					resumable: context === "resumed",
					fresh,
				});
				const handoff = "handoff" in transition ? transition.handoff : undefined;
				return {
					provider,
					context,
					models,
					handoff,
					select: (choice, effort) =>
						change(() =>
							Effect.gen(function* () {
								if (signal.aborted) return yield* Effect.fail(signal.reason);
								if (!models.includes(choice) || active !== conversation.session)
									return yield* Effect.fail(new Error("Reopen /model to refresh the list"));
								if (effort && effort !== choice.effort && !choice.efforts?.includes(effort))
									return yield* Effect.fail(new Error("Unsupported effort"));
								const remember = () => {
									if (!pane.updateRun) return;
									const preference = attempt(() => {
										saveModelPreference(
											choice.id && choice.id !== "default" ? provider + ":" + choice.id : candidate.agent,
											effort,
										);
									});
									if (Result.isFailure(preference)) {
										const error = preference.failure;
										notice("Could not save model preference: " + errorMessage(error), "warn");
									}
								};
								// A provider that reports its live effort (ACP) may have changed it since the record was written.
								const unchanged =
									effort === priorEffort && (!choice.explicitEffort || !effort || effort === choice.effort);
								if (choice.current && context === "active" && unchanged) {
									if (queued) {
										yield* dropQueued;
										notice("Queued model switch cancelled");
									}
									remember();
									return "applied" as const;
								}
								// Another provider's session is made ready now; the switch itself waits for the pane to be idle.
								if ((choice.id || effort) && candidate !== active) {
									if (!candidate.setModel)
										return yield* Effect.fail(new Error("This agent does not support model selection"));
									yield* candidate.setModel(choice.id, effort);
									if (signal.aborted) return yield* Effect.fail(signal.reason);
								}
								retained = true;
								signal.removeEventListener("abort", onAbort);
								const release = Effect.gen(function* () {
									if (candidate !== active && candidate !== conversation.session)
										yield* Effect.forkDetach(Effect.ignore(candidate.close()), { startImmediately: true });
								});
								const apply = Effect.fnUntraced(function* (): Effect.fn.Return<void, unknown> {
									if (active !== conversation.session)
										return yield* Effect.fail(new Error("the pane changed provider meanwhile"));
									if (conversation.busy && !conversation.usageWait) return yield* queue;
									if (candidate !== active) return yield* fromSync(commit);
									const setModel = active.setModel?.bind(active);
									if (!setModel) return yield* Effect.fail(new Error("This agent does not support model selection"));
									const before = models.find(m => m.current)?.id ?? active.model;
									// The model changes in the session over several requests: prompts wait until it is done.
									yield* conversation.hold(
										Effect.gen(function* () {
											yield* setModel(choice.id, effort);
											// Closed meanwhile (the pane left and released its lock): its records are no longer this pane's to write.
											if (closed || active !== conversation.session) return;
											yield* fromSync(commit).pipe(
												Effect.onError(() => (before ? Effect.ignore(setModel(before, priorEffort)) : Effect.void)),
											);
										}),
									);
								});
								const commit = (): void => {
									const now = new Date().toISOString();
									const oldAgent = active.agent;
									const previous = (record.previous ?? []).filter(s => providerOf(s.agent) !== provider);
									if (context !== "active" && !record.unused) {
										// What the session had seen: everything so far, except a handoff it was owed but never got.
										const seen = record.handoff?.state === "pending" ? record.handoff.since : entries().length;
										previous.push({
											...(record.effort ? { effort: record.effort } : {}),
											agent: oldAgent,
											sessionId: active.sessionId,
											startedAt: record.startedAt,
											seen,
										});
									}
									const owed: PendingHandoff | undefined =
										context === "active"
											? record.handoff
											: handoff
												? {
														state: "pending",
														strategy: handoff,
														from: origin(),
														since: context === "resumed" ? (saved?.seen ?? 0) : (record.contextStart ?? 0),
														at: now,
													}
												: undefined;
									const next: SessionRecord = {
										...(effort ? { effort } : {}),
										agent: candidate.agent,
										sessionId: candidate.sessionId,
										model: candidate.model ?? null,
										startedAt: context === "active" ? record.startedAt : context === "resumed" ? saved!.startedAt : now,
										updatedAt: now,
										previous,
										unused: context === "active" ? Boolean(record.unused) : context === "new",
										...(record.contextStart !== undefined ? { contextStart: record.contextStart } : {}),
										...(owed ? { handoff: owed } : {}),
									};
									save(next);
									const updated = attempt(() => pane.updateRun?.(next.agent, effort));
									if (Result.isFailure(updated)) {
										save();
										throw updated.failure;
									}
									replace(next);
									if (candidate !== active) conversation.replaceSession(candidate);
									remember();
									const detail =
										context === "new"
											? ` · new provider session${handoff ? " · the conversation is handed off with the next message" : " · no handoff"}`
											: context === "resumed"
												? ` · resumed provider session${handoff ? " · what it missed is handed off with the next message" : ""}`
												: "";
									notice(`Model changed to ${candidate.agent}${effort ? " · " + effort : ""}${detail}`);
								};
								const label = provider + (choice.id ? `:${choice.id}` : "");
								const queue = Effect.map(dropQueued, () => {
									queued = { provider, label, apply, discard: release };
								});
								const busy = conversation.busy;
								const wait = conversation.usageWait;
								if (!wait && (busy || (candidate !== active && pane.hasOutstandingChildren?.()))) {
									yield* queue;
									const when = busy ? "when the current work ends" : "before the next message";
									notice(`Switch to ${label} queued: it applies ${when}`);
									return "queued" as const;
								}
								yield* dropQueued;
								yield* apply().pipe(Effect.onError(() => release));
								if (wait && conversation.usageWait === wait && !closed)
									conversation.resumeNow("resumed", candidate !== active ? HANDOFF_CONTINUE_PROMPT : undefined);
								return "applied" as const;
							}),
						),
				};
			}).pipe(
				Effect.onError(() => {
					signal.removeEventListener("abort", onAbort);
					return discard;
				}),
			);
		});
	}

	const listModels = Effect.fnUntraced(function* (provider: string, signal: AbortSignal) {
		const option = yield* fromSync(() => providerOption(provider));
		if (signal.aborted) return yield* Effect.fail(signal.reason);
		if (option.current) {
			const session = conversation.session;
			const models = session.listModels ? yield* session.listModels() : [];
			if (signal.aborted) return yield* Effect.fail(signal.reason);
			return models.map(m => (m.current && record.effort && !m.explicitEffort ? { ...m, effort: record.effort } : m));
		}
		const candidate = yield* startAgent(provider, {
			...pane.options,
			model: undefined,
			resume: undefined,
			signal,
		});
		return yield* Effect.raceFirst(aborted(signal), candidate.listModels?.() ?? Effect.succeed([])).pipe(
			Effect.ensuring(Effect.ignore(candidate.close())),
		);
	});

	const hasQueuedProvider = (): boolean =>
		queued !== undefined && queued.provider !== providerOf(conversation.session.agent);

	return {
		providers,
		open,
		listModels,
		hasQueuedProvider,
		newSession: () => change(reset),
		usage: signal => queryUsage(providers(), pane.options.cwd, signal),
	};
}
