// A pane has one active harness. Browsing another provider starts it lazily, without sending a prompt.
// Its native session ID belongs to that provider alone. Selection commits the change, Esc discards it.
//
// A switch never happens mid-turn: one chosen while the pane works is queued and applies when the work ends. Moving to
// another provider hands the conversation off (handoff.ts): a provider that never saw it gets the whole history, one
// whose earlier session is resumed gets what it missed. The handoff is owed in session.json (`handoff`, pending) and
// goes inline with the next prompt and is marked injected on the provider's acknowledgement.
// `/model PROVIDER --fresh` switches without one.
import { saveModelPreference, listAgents, parseAgentRef, startAgent } from "./agents/registry.js";
import type { ModelChoice, StartOptions } from "./agents/types.js";
import type { Conversation } from "./conversation.js";
import { readTranscript } from "./transcript.js";
import type { HandoffStrategy, PendingHandoff, SessionRecord } from "./domain.js";
import { errorMessage, writeJsonAtomic } from "./fsutil.js";
import { buildHandoff, type Handoff, transitionPolicy } from "./handoff.js";
import { queryUsage, type UsageReport } from "./usage.js";
import { currentVersion, VERSIONED } from "./migrate.js";

export type Catalog = {
	provider: string;
	context: "active" | "new" | "resumed";
	/** What the provider will be handed when the switch applies (none for the active provider or `--fresh`). */
	handoff: HandoffStrategy | undefined;
	models: ModelChoice[];
	/** Applies the choice now, or queues it until the pane's work ends. */
	select: (choice: ModelChoice, effort?: string) => Promise<"applied" | "queued">;
};

export type HandoffPreview = { readonly note: string; readonly handoff?: Handoff | undefined };

export type ModelSource = {
	newSession?: () => Promise<void>;
	usage?: (signal: AbortSignal) => Promise<UsageReport[]>;
	providers: () => ModelChoice[];
	open: (provider: string, signal: AbortSignal, options?: { fresh?: boolean }) => Promise<Catalog>;
	/** What the next message would carry, or (with `provider`) what switching to that provider would hand off. */
	preview?: (provider?: string) => HandoffPreview;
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

/**
 * What a reopened pane owes its session. A native session that cannot reopen (an ACP agent without `loadSession`, an
 * expired thread) is replaced by an empty one, which needs the whole history: a pending delta becomes a full handoff,
 * and a session that had already been used (with any handoff it got already injected) is owed one afresh.
 */
export function handoffAfterReopen(earlier: SessionRecord | undefined, resumed: boolean): PendingHandoff | undefined {
	const handoff = earlier?.handoff;
	if (resumed || !earlier) return handoff;
	const since = earlier.contextStart ?? 0;
	if (handoff?.state === "pending") {
		return handoff.strategy === "delta_since_target_last_seen"
			? { ...handoff, strategy: "full_thread_summary", since }
			: handoff;
	}
	if (earlier.unused) return handoff;
	return {
		state: "pending",
		strategy: "full_thread_summary",
		from: earlier.agent,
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

	type Queued = { provider: string; label: string; apply: () => Promise<void>; discard: () => void; fresh: boolean };
	let queued: Queued | undefined;
	let closed = false;
	let changing = false;
	async function change<T>(action: () => Promise<T>): Promise<T> {
		if (closed) throw new Error("The pane is closed");
		if (changing) throw new Error("A session change is already in progress");
		changing = true;
		try {
			return await action();
		} finally {
			changing = false;
		}
	}

	async function reset(): Promise<void> {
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
		check();
		const candidate = await startAgent(active.agent, {
			...pane.options,
			resume: undefined,
			effort: record.effort,
			model: active.model === "default" ? undefined : active.model,
		});
		try {
			check();
			if (candidate.sessionId === active.sessionId) throw new Error("The provider reused the current session");
			const now = new Date().toISOString();
			const next: SessionRecord = {
				version: currentVersion(VERSIONED.session),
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
		} catch (error) {
			await candidate.close().catch(() => {});
			throw error;
		}
		conversation.replaceSession(candidate, { reset: true });
	}

	const dropQueued = (): void => {
		queued?.discard();
		queued = undefined;
	};
	const applyQueued = (): void => {
		const next = queued;
		if (!next) return;
		queued = undefined;
		void change(next.apply).catch((error: unknown) => {
			next.discard();
			conversation.record({
				kind: "notice",
				level: "warn",
				text: `Switching to ${next.label} failed: ${errorMessage(error)}`,
			});
		});
	};
	conversation.beforePrompt = applyQueued;
	conversation.on(event => {
		if (event.type === "closed") {
			closed = true;
			return dropQueued();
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
				label:
					a.name === "claude"
						? "Claude Code"
						: a.name === "codex"
							? "Codex"
							: a.name === "agy"
								? "Antigravity (agy)"
								: a.name + " (ACP)",
				current: a.name === current,
			}))
			.sort((a, b) => Number(b.current) - Number(a.current));
	};

	async function open(
		provider: string,
		signal: AbortSignal,
		{ fresh = false }: { fresh?: boolean } = {},
	): Promise<Catalog> {
		const option = providers().find(p => p.id === provider);
		if (!option) throw new Error(`Provider "${provider}" is unavailable. See pirex agents`);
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
			: await start(saved?.sessionId).catch((error: unknown) => {
					if (!saved || signal.aborted) throw error;
					return start(undefined);
				});
		let retained = candidate === active;
		const discard = () => {
			if (retained) return;
			retained = true;
			void candidate.close().catch(() => {});
		};
		signal.addEventListener("abort", discard, { once: true });
		try {
			signal.throwIfAborted();
			const models = (await candidate.listModels?.()) ?? [];
			signal.throwIfAborted();
			// An ACP agent may offer only its own default, with no model-selection capability.
			if (!models.length) models.push({ id: "", label: candidate.model || "Provider default", current: true });
			const priorEffort = option.current ? record.effort : saved?.effort;
			const current = models.find(m => m.current);
			if (current && priorEffort && !current.explicitEffort) current.effort = priorEffort;
			const context = option.current ? "active" : saved && saved.sessionId === candidate.sessionId ? "resumed" : "new";
			const transition = transitionPolicy({
				sameProvider: option.current === true,
				sameModel: false,
				resumable: context === "resumed",
				fresh,
			});
			const strategy = "handoff" in transition ? transition.handoff : undefined;
			return {
				provider,
				context,
				models,
				handoff: strategy,
				select: (choice, effort) =>
					change(async () => {
						signal.throwIfAborted();
						if (!models.includes(choice) || active !== conversation.session)
							throw new Error("Reopen /model to refresh the list");
						if (effort && effort !== choice.effort && !choice.efforts?.includes(effort))
							throw new Error("Unsupported effort");
						const remember = () => {
							if (!pane.updateRun) return;
							try {
								saveModelPreference(
									choice.id && choice.id !== "default" ? provider + ":" + choice.id : candidate.agent,
									effort,
								);
							} catch (error) {
								conversation.record({
									kind: "notice",
									level: "warn",
									text: "Could not save model preference: " + errorMessage(error),
								});
							}
						};
						// A provider that reports its live effort (ACP) may have changed it since the record was written.
						const unchanged = effort === priorEffort && (!choice.explicitEffort || !effort || effort === choice.effort);
						if (choice.current && context === "active" && unchanged) {
							if (queued) {
								dropQueued();
								conversation.record({ kind: "notice", level: "info", text: "Queued model switch cancelled" });
							}
							remember();
							return "applied";
						}
						// Another provider's session is made ready now; the switch itself waits for the pane to be idle.
						if ((choice.id || effort) && candidate !== active) {
							if (!candidate.setModel) throw new Error("This agent does not support model selection");
							await candidate.setModel(choice.id, effort);
							signal.throwIfAborted();
						}
						retained = true;
						const release = () => {
							if (candidate !== active && candidate !== conversation.session) void candidate.close().catch(() => {});
						};
						const apply = async (): Promise<void> => {
							if (active !== conversation.session) throw new Error("the pane changed provider meanwhile");
							if (conversation.busy) {
								queue();
								return;
							}
							if (candidate !== active) return commit(strategy);
							const setModel = active.setModel?.bind(active);
							if (!setModel) throw new Error("This agent does not support model selection");
							const before = models.find(m => m.current)?.id ?? active.model;
							// The model changes in the session over several requests: prompts wait until it is done.
							await conversation.hold(
								(async () => {
									await setModel(choice.id, effort);
									// Closed meanwhile (the pane left and released its lock): its records are no longer this pane's to write.
									if (closed || active !== conversation.session) return;
									try {
										commit(strategy);
									} catch (error) {
										if (before) await setModel(before, priorEffort).catch(() => {});
										throw error;
									}
								})(),
							);
						};
						const commit = (handoff: HandoffStrategy | undefined): void => {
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
								version: currentVersion(VERSIONED.session),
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
							try {
								pane.updateRun?.(next.agent, effort);
							} catch (error) {
								save();
								throw error;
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
							conversation.record({
								kind: "notice",
								level: "info",
								text: `Model changed to ${candidate.agent}${effort ? " · " + effort : ""}${detail}`,
							});
						};
						const label = provider + (choice.id ? `:${choice.id}` : "");
						const queue = (): void => {
							dropQueued();
							queued = { provider, label, apply, discard: release, fresh };
						};
						const busy = conversation.busy;
						if (busy || (candidate !== active && pane.hasOutstandingChildren?.())) {
							queue();
							const when = busy ? "when the current work ends" : "before the next message";
							conversation.record({
								kind: "notice",
								level: "info",
								text: `Switch to ${label} queued: it applies ${when}`,
							});
							return "queued";
						}
						dropQueued();
						try {
							await apply();
						} catch (error) {
							release();
							throw error;
						}
						return "applied";
					}),
			};
		} catch (error) {
			discard();
			throw error;
		}
	}

	function preview(provider?: string): HandoffPreview {
		const target = provider === "claudecode" ? "claude" : provider;
		if (!target) {
			if (queued && queued.provider !== providerOf(conversation.session.agent)) {
				return queued.fresh
					? { note: `The queued switch to ${queued.label} skips the handoff` }
					: preview(queued.provider);
			}
			const pending = record.handoff;
			if (pending?.state !== "pending") {
				return {
					note: `No handoff is pending: ${conversation.session.agent} has seen this conversation. /handoff PROVIDER previews a switch.`,
				};
			}
			const handoff = history(pending.strategy, pending.since, pending.from, conversation.session.agent);
			return handoff
				? {
						note: `Pending for ${conversation.session.agent} (${pending.strategy}): sent before your next message`,
						handoff,
					}
				: { note: "Nothing to hand off yet" };
		}
		if (target === providerOf(conversation.session.agent))
			return { note: `${target} is the active provider: switching models keeps its session, with no handoff` };
		if (!providers().some(p => p.id === target))
			throw new Error(`Provider "${target}" is unavailable. See pirex agents`);
		const saved = previousFor(target);
		const strategy = transitionPolicy({ sameProvider: false, sameModel: false, resumable: saved !== undefined });
		const handoff = history(
			"handoff" in strategy && strategy.handoff ? strategy.handoff : "full_thread_summary",
			saved?.seen ?? 0,
			origin(),
			target,
		);
		const how = saved
			? `resumes its earlier session and hands off what it missed`
			: `starts a new session and hands off the conversation`;
		return handoff
			? { note: `Switching to ${target} ${how} (/model ${target} --fresh skips it)`, handoff }
			: { note: `Switching to ${target} would hand off nothing: it has seen everything` };
	}

	const hasQueuedProvider = (): boolean =>
		queued !== undefined && queued.provider !== providerOf(conversation.session.agent);

	return {
		providers,
		open,
		preview,
		hasQueuedProvider,
		newSession: () => change(reset),
		usage: signal => queryUsage(providers(), pane.options.cwd, signal),
	};
}
