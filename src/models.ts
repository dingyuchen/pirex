// A pane has one active harness. Browsing another provider starts it lazily, without sending a prompt.
// Its native session ID belongs to that provider alone. Selection commits the change, Esc discards it.
import { listAgents, parseAgentRef, startAgent } from "./agents/registry.js";
import type { ModelChoice, StartOptions } from "./agents/types.js";
import type { Conversation } from "./conversation.js";
import type { SessionRecord } from "./domain.js";
import { writeJsonAtomic } from "./fsutil.js";
import { currentVersion, VERSIONED } from "./migrate.js";

export type Catalog = {
	provider: string;
	context: "active" | "new" | "resumed";
	models: ModelChoice[];
	select: (choice: ModelChoice) => Promise<void>;
};

export type ModelSource = {
	providers: () => ModelChoice[];
	open: (provider: string, signal: AbortSignal) => Promise<Catalog>;
};

type PaneOptions = {
	conversation: Conversation;
	sessionFile: string;
	record: SessionRecord;
	options: StartOptions;
	/** The parent also tracks the active agent in run.json for future delegations. */
	updateRun?: (ref: string) => void;
	blocked?: () => boolean;
};

export function paneModels(pane: PaneOptions): ModelSource {
	const { conversation, record } = pane;
	// Codex and Claude may only create a resumable thread when they get their first prompt.
	conversation.on(event => {
		if (record.unused && event.type === "entry" && event.entry.kind === "busy") {
			record.unused = false;
			writeJsonAtomic(pane.sessionFile, record);
		}
	});
	const checkIdle = () => {
		if (conversation.busy || pane.blocked?.()) throw new Error("Wait for this pane and its delegated tasks to finish before switching models");
	};
	const providers = () => {
		const current = parseAgentRef(conversation.session.agent).name;
		return listAgents().filter(a => a.available || a.name === current).map(a => ({
			id: a.name, label: a.name === "claude" ? "Claude Code" : a.name === "codex" ? "Codex" : a.name + " (ACP)",
			current: a.name === current,
		})).sort((a, b) => Number(b.current) - Number(a.current));
	};

	async function open(provider: string, signal: AbortSignal): Promise<Catalog> {
		const option = providers().find(p => p.id === provider);
		if (!option) throw new Error(`Provider "${provider}" is unavailable. See pirex agents`);
		const active = conversation.session;
		const saved = record.previous?.find(s => parseAgentRef(s.agent).name === provider);
		const candidate = option.current ? active : await startAgent(saved?.agent ?? provider, {
			...pane.options, signal, resume: saved?.sessionId,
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
			const models = await candidate.listModels?.() ?? [];
			signal.throwIfAborted();
			// An ACP agent may offer only its own default, with no model-selection capability.
			if (!models.length) models.push({ id: "", label: candidate.model || "Provider default", current: true });
			const context = option.current ? "active" : saved?.sessionId === candidate.sessionId ? "resumed" : "new";
			return {
				provider, context, models,
				async select(choice) {
					signal.throwIfAborted();
					checkIdle();
					if (!models.includes(choice) || active !== conversation.session) throw new Error("Reopen /model to refresh the list");
					if (choice.current && context === "active") return;
					const before = models.find(m => m.current)?.id ?? active.model;
					const oldAgent = active.agent;
					if (choice.id && (!choice.current || context !== "active")) {
						if (!candidate.setModel) throw new Error("This agent does not support model selection");
						await candidate.setModel(choice.id);
					}
					try {
						signal.throwIfAborted();
						checkIdle();
						const now = new Date().toISOString();
						const previous = (record.previous ?? []).filter(s => parseAgentRef(s.agent).name !== provider);
						if (context !== "active" && !record.unused) {
							previous.push({ agent: oldAgent, sessionId: active.sessionId, startedAt: record.startedAt });
						}
						const next: SessionRecord = {
							version: currentVersion(VERSIONED.session),
							agent: candidate.agent, sessionId: candidate.sessionId, model: candidate.model ?? null,
							startedAt: context === "active" ? record.startedAt : context === "resumed" ? saved!.startedAt : now,
							updatedAt: now, previous, unused: context === "active" ? Boolean(record.unused) : context === "new",
						};
						writeJsonAtomic(pane.sessionFile, next);
						try {
							pane.updateRun?.(next.agent);
						} catch (error) {
							writeJsonAtomic(pane.sessionFile, record);
							throw error;
						}
						Object.assign(record, next);
					} catch (error) {
						if (candidate === active && before) await active.setModel?.(before);
						throw error;
					}
					retained = true;
					if (candidate !== active) conversation.replaceSession(candidate);
					const detail = context === "new" ? " · new provider session" : context === "resumed" ? " · resumed provider session" : "";
					conversation.record({ kind: "notice", level: "info", text: `Model changed to ${candidate.agent}${detail}` });
				},
			};
		} catch (error) {
			discard();
			throw error;
		}
	}
	return { providers, open };
}
