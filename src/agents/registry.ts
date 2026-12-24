// Which agents Pirex can run, and how to start one from a reference.
//
// A reference is `NAME` or `NAME:MODEL`. Besides the native providers, ACP agents are detected on PATH or registered:
//
//   { "agents": { "gemini": { "command": "gemini", "args": ["--experimental-acp"], "env": {} } } }
//
// at $PIREX_AGENTS_FILE, else $XDG_CONFIG_HOME/pirex/agents.json, else ~/.config/pirex/agents.json.
// `pirex agents add NAME -- COMMAND [ARGS...]` writes it.
import { attempt, Result, Effect, fromSync, fromPromise } from "@/effect.ts";
import os from "node:os";
import path from "node:path";
import { arr, map, opt, str } from "@earendil-works/pi-schema";
import { openObject, recordKind } from "@/domain.ts";
import { findExecutable, readRecord, writeJsonAtomic } from "@/fsutil.ts";
import type { AcpCommand } from "./acp.ts";
import { claudeBin, claudeUnavailable, codexBin, opencodeBin } from "./binaries.ts";
import type { AgentSession, StartOptions } from "./types.ts";

export const BUILTIN_AGENTS = ["codex", "claude", "opencode"] as const;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const AgentsFileKind = recordKind(
	"agents file",
	openObject({ agents: map(openObject({ command: str(), args: opt(arr(str())), env: opt(map(str())) })) }),
);

export class AgentRefError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AgentRefError";
	}
}

export type AgentRef = { readonly name: string; readonly model: string | undefined };

export function parseAgentRef(ref: string): AgentRef {
	const trimmed = ref.trim();
	const colon = trimmed.indexOf(":");
	const name = colon < 0 ? trimmed : trimmed.slice(0, colon);
	const model = colon < 0 ? undefined : trimmed.slice(colon + 1).trim() || undefined;
	if (!NAME.test(name)) throw new AgentRefError(`"${ref}" is not an agent reference (NAME or NAME:MODEL)`);
	return { name, model };
}

export const formatAgentRef = ({ name, model }: AgentRef): string => (model ? `${name}:${model}` : name);

export function agentsFile(): string {
	const explicit = process.env["PIREX_AGENTS_FILE"];
	if (explicit) return explicit;
	const base = process.env["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config");
	return path.join(base, "pirex", "agents.json");
}

/** ACP agents registered in the agents file, by name. */
export function registeredAgents(): Map<string, AcpCommand> {
	const file = agentsFile();
	const record = readRecord(AgentsFileKind, file);
	const agents = new Map<string, AcpCommand>();
	for (const [name, entry] of Object.entries(record?.agents ?? {})) {
		if (!entry) continue;
		agents.set(name, { command: entry.command, args: entry.args ?? [], env: entry.env ?? {} });
	}
	return agents;
}

export function registerAgent(name: string, command: AcpCommand): string {
	if (!NAME.test(name)) throw new AgentRefError(`"${name}" is not a valid agent name`);
	if ((BUILTIN_AGENTS as readonly string[]).includes(name)) throw new AgentRefError(`"${name}" is built in`);
	const file = agentsFile();
	const record = readRecord(AgentsFileKind, file) ?? { agents: {} };
	record.agents[name] = { command: command.command, args: [...command.args], env: { ...command.env } };
	writeJsonAtomic(file, record);
	return file;
}

export function unregisterAgent(name: string): boolean {
	const file = agentsFile();
	const record = readRecord(AgentsFileKind, file);
	if (!record?.agents[name]) return false;
	delete record.agents[name];
	writeJsonAtomic(file, record);
	return true;
}

export { findExecutable };

const labels = new Map([
	["claude", "Claude Code"],
	["codex", "Codex"],
	["agy", "Antigravity (agy)"],
	["opencode", "OpenCode"],
]);

export function providerLabel(name: string): string {
	return labels.get(name) ?? `${name} (ACP)`;
}

/** Whether `command` runs the Antigravity CLI. */
export const isAgy = ({ command }: Pick<AcpCommand, "command">): boolean =>
	path.basename(command).replace(/\.(?:exe|cmd)$/i, "") === "agy";

/** Prefer an explicit ACP registration, including an alias for Antigravity. */
export function acpAgents(): Map<string, AcpCommand> {
	const agents = registeredAgents();
	agents.delete("opencode");
	if (!agents.has("agy") && ![...agents.values()].some(a => isAgy(a)) && findExecutable("agy")) {
		agents.set("agy", { command: "agy", args: ["acp"], env: {} });
	}
	return agents;
}

/** A provider name as a model would write it: `claudecode` means Claude unless an ACP agent is registered as such. */
export function canonicalProvider(name: string): string {
	return name === "claudecode" && !acpAgents().has(name) ? "claude" : name;
}

export type AgentInfo = {
	name: string;
	kind: "codex app-server" | "Claude Agent SDK" | "OpenCode API" | "ACP";
	command: string;
	available: boolean;
};

export function listAgents(): AgentInfo[] {
	const claude = claudeBin();
	const unbundled = claudeUnavailable() !== undefined;
	const list: AgentInfo[] = [
		{
			name: "codex",
			kind: "codex app-server",
			command: `${codexBin()} app-server`,
			available: Boolean(findExecutable(codexBin())),
		},
		// Without a `claude` on PATH the SDK runs the Claude Code it bundles (which still needs a login), except in the
		// compiled binary, which cannot reach it.
		{
			name: "claude",
			kind: "Claude Agent SDK",
			command:
				claude ?? (unbundled ? "(not found: put claude on PATH or set PIREX_CLAUDE_BIN)" : "(bundled Claude Code)"),
			available: claude ? Boolean(findExecutable(claude)) : !unbundled,
		},
		{
			name: "opencode",
			kind: "OpenCode API",
			command: `${opencodeBin()} serve`,
			available: Boolean(findExecutable(opencodeBin())),
		},
	];
	for (const [name, command] of acpAgents()) {
		list.push({
			name,
			kind: "ACP",
			command: [command.command, ...command.args].join(" "),
			available: Boolean(findExecutable(command.command)),
		});
	}
	return list;
}

/** Check that `ref` names an agent Pirex can start, and return it normalized. */
export function resolveAgentRef(ref: string): string {
	const parsed = parseAgentRef(ref);
	if (!(BUILTIN_AGENTS as readonly string[]).includes(parsed.name) && !acpAgents().has(parsed.name)) {
		const known = [...BUILTIN_AGENTS, ...acpAgents().keys()].join(", ");
		throw new AgentRefError(
			`unknown agent "${parsed.name}" (known: ${known}; register ACP agents with \`pirex agents add\`)`,
		);
	}
	return formatAgentRef(parsed);
}

// Open, like every other record: a newer Pirex may add fields.
const preferenceKind = recordKind("model preference", openObject({ agent: str(), effort: opt(str()) }));
const preferenceFile = () => path.join(path.dirname(agentsFile()), "model.json");

export function saveModelPreference(agent: string, effort?: string): void {
	writeJsonAtomic(preferenceFile(), { agent, effort });
}

export function defaultModel(): { agent: string; effort?: string | undefined } {
	const explicit = process.env["PIREX_AGENT"];
	if (explicit) return { agent: resolveAgentRef(explicit) };
	// A damaged preference should not prevent startup.
	const preference = attempt(() => {
		const saved = readRecord(preferenceKind, preferenceFile());
		if (saved && listAgents().some(a => a.available && a.name === parseAgentRef(saved.agent).name)) {
			return { agent: saved.agent, ...(saved.effort ? { effort: saved.effort } : {}) };
		}
		return undefined;
	});
	if (Result.isSuccess(preference) && preference.success) return preference.success;
	if (findExecutable(codexBin())) return { agent: "codex" };
	const claude = claudeBin();
	if (claude && findExecutable(claude)) return { agent: "claude" };
	for (const [name, command] of acpAgents()) {
		if ((name === "agy" || isAgy(command)) && findExecutable(command.command)) {
			return { agent: name };
		}
	}
	if (findExecutable(opencodeBin())) return { agent: "opencode" };
	if (!claude && !claudeUnavailable()) return { agent: "claude" };
	throw new AgentRefError(
		"No coding agent found. Install codex, claude, agy or opencode, or select a registered ACP agent with --agent.",
	);
}

export function defaultAgentRef(): string {
	return defaultModel().agent;
}

/** Start a session with the agent `ref` refers to. */
export function startAgent(ref: string, options: StartOptions): Effect.Effect<AgentSession, unknown> {
	return Effect.gen(function* () {
		const { name, model } = yield* fromSync(() => parseAgentRef(ref));
		const withModel: StartOptions = { ...options, model: model ?? options.model };
		if (name === "codex")
			return yield* (yield* fromPromise(() => import("./codex.ts"))).CodexSession.start(ref, withModel);
		if (name === "claude")
			return yield* (yield* fromPromise(() => import("./claude.ts"))).ClaudeSession.start(ref, withModel);
		if (name === "opencode")
			return yield* (yield* fromPromise(() => import("./opencode.ts"))).OpenCodeSession.start(ref, withModel);
		const command = yield* fromSync(() => acpAgents().get(name));
		if (!command) return yield* Effect.fail(new AgentRefError(`unknown agent "${name}"`));
		return yield* (yield* fromPromise(() => import("./acp.ts"))).AcpSession.start(ref, command, withModel);
	});
}
