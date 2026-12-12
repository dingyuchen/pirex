// Which agents Pirex can run, and how to start one from a reference.
//
// A reference is `NAME` or `NAME:MODEL`. Two names are built in: `codex` (Codex app-server) and `claude` (Claude Agent
// SDK). Every other name is an ACP agent registered in the agents file:
//
//   { "agents": { "gemini": { "command": "gemini", "args": ["--experimental-acp"], "env": {} } } }
//
// at $PIREX_AGENTS_FILE, else $XDG_CONFIG_HOME/pirex/agents.json, else ~/.config/pirex/agents.json.
// `pirex agents add NAME -- COMMAND [ARGS...]` writes it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { arr, map, obj, opt, str } from "@earendil-works/pi-schema";
import { recordKind } from "../domain.js";
import { readRecord, writeJsonAtomic } from "../fsutil.js";
import { type AcpCommand, AcpSession } from "./acp.js";
import { ClaudeSession, claudeBin, claudeUnavailable } from "./claude.js";
import { CodexSession, codexBin } from "./codex.js";
import type { AgentSession, StartOptions } from "./types.js";

export const BUILTIN_AGENTS = ["codex", "claude"] as const;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const AgentsFileKind = recordKind(
	"agents file",
	obj({ agents: map(obj({ command: str(), args: opt(arr(str())), env: opt(map(str())) }, { open: true })) }, { open: true }),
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

/** The absolute path of `command` (a path, or a name on PATH), or undefined when there is none. */
export function findExecutable(command: string): string | undefined {
	const candidates = command.includes("/")
		? [path.resolve(command)]
		: (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
	for (const candidate of candidates) {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {}
	}
	return undefined;
}

/** Prefer an explicit ACP registration, including an alias for Antigravity. */
export function acpAgents(): Map<string, AcpCommand> {
	const agents = registeredAgents();
	if (!agents.has("agy") && ![...agents.values()].some(a => path.basename(a.command) === "agy") && findExecutable("agy")) {
		agents.set("agy", { command: "agy", args: ["acp"], env: {} });
	}
	return agents;
}

export type AgentInfo = { name: string; kind: "codex app-server" | "Claude Agent SDK" | "ACP"; command: string; available: boolean };

export function listAgents(): AgentInfo[] {
	const claude = claudeBin();
	const unbundled = claudeUnavailable() !== undefined;
	const list: AgentInfo[] = [
		{ name: "codex", kind: "codex app-server", command: `${codexBin()} app-server`, available: Boolean(findExecutable(codexBin())) },
		// Without a `claude` on PATH the SDK runs the Claude Code it bundles (which still needs a login), except in the
		// compiled binary, which cannot reach it.
		{
			name: "claude",
			kind: "Claude Agent SDK",
			command: claude ?? (unbundled ? "(not found: put claude on PATH or set PIREX_CLAUDE_BIN)" : "(bundled Claude Code)"),
			available: claude ? Boolean(findExecutable(claude)) : !unbundled,
		},
	];
	for (const [name, command] of acpAgents()) {
		list.push({ name, kind: "ACP", command: [command.command, ...command.args].join(" "), available: Boolean(findExecutable(command.command)) });
	}
	return list;
}

/** Check that `ref` names an agent Pirex can start, and return it normalized. */
export function resolveAgentRef(ref: string): string {
	const parsed = parseAgentRef(ref);
	if (!(BUILTIN_AGENTS as readonly string[]).includes(parsed.name) && !acpAgents().has(parsed.name)) {
		const known = [...BUILTIN_AGENTS, ...acpAgents().keys()].join(", ");
		throw new AgentRefError(`unknown agent "${parsed.name}" (known: ${known}; register ACP agents with \`pirex agents add\`)`);
	}
	return formatAgentRef(parsed);
}

const preferenceKind = recordKind("model preference", obj({ agent: str(), effort: opt(str()) }));
const preferenceFile = () => path.join(path.dirname(agentsFile()), "model.json");

export function saveModelPreference(agent: string, effort?: string): void {
	writeJsonAtomic(preferenceFile(), { agent, effort });
}

export function defaultModel(): { agent: string; effort?: string | undefined } {
	const explicit = process.env["PIREX_AGENT"];
	if (explicit) return { agent: resolveAgentRef(explicit) };
	try {
		const saved = readRecord(preferenceKind, preferenceFile());
		if (saved && listAgents().some(a => a.available && a.name === parseAgentRef(saved.agent).name)) return saved;
	} catch {
		// A damaged preference should not prevent startup.
	}
	return { agent: findExecutable(codexBin()) ? "codex" : "claude" };
}

export function defaultAgentRef(): string {
	return defaultModel().agent;
}

/** Start a session with the agent `ref` refers to. */
export async function startAgent(ref: string, options: StartOptions): Promise<AgentSession> {
	const { name, model } = parseAgentRef(ref);
	const withModel: StartOptions = { ...options, model: model ?? options.model };
	if (name === "codex") return CodexSession.start(ref, withModel);
	if (name === "claude") return ClaudeSession.start(ref, withModel);
	const command = acpAgents().get(name);
	if (!command) throw new AgentRefError(`unknown agent "${name}"`);
	return AcpSession.start(ref, command, withModel);
}
