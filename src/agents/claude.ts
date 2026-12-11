// Claude through the Claude Agent SDK: one streaming `query()` per conversation, fed from an input queue, so input sent
// while Claude works joins the running turn. The SDK runs Claude Code itself (your installed `claude` when it is on
// PATH), which signs in with your Claude Code login and loads your settings and CLAUDE.md files as the CLI would.
// Claude Code keeps the session; Pirex reopens it with `resume`.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	type CanUseTool,
	type McpServerConfig,
	type Options,
	type PermissionResult,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { errorMessage } from "../fsutil.js";
import { oneLine, SessionBase, type StartOptions } from "./types.js";

/** `$PIREX_CLAUDE_BIN`, else `claude` on PATH, else undefined (the SDK's bundled Claude Code). */
export function claudeBin(): string | undefined {
	const explicit = process.env["PIREX_CLAUDE_BIN"];
	if (explicit) return explicit;
	for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, "claude");
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

/** An async queue the SDK reads user messages from, for the life of the session. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
	#items: SDKUserMessage[] = [];
	#wake: (() => void) | undefined;
	#ended = false;

	push(message: SDKUserMessage): void {
		this.#items.push(message);
		this.#wake?.();
	}

	end(): void {
		this.#ended = true;
		this.#wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
		for (;;) {
			const next = this.#items.shift();
			if (next) {
				yield next;
				continue;
			}
			if (this.#ended) return;
			await new Promise<void>((resolve) => (this.#wake = resolve));
			this.#wake = undefined;
		}
	}
}

type Block = { type: string; [key: string]: unknown };
const blocks = (content: unknown): Block[] =>
	Array.isArray(content) ? content.filter((b): b is Block => typeof b === "object" && b !== null && typeof b.type === "string") : [];

/** A one-line summary of a Claude Code tool call's input. */
function describeInput(input: unknown): string {
	if (typeof input !== "object" || input === null) return oneLine(input);
	const fields = input as Record<string, unknown>;
	for (const key of ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt", "task"]) {
		const value = fields[key];
		if (typeof value === "string" && value.trim()) return oneLine(value);
	}
	return oneLine(input);
}

const resultText = (content: unknown): string =>
	typeof content === "string" ? content : blocks(content).map((b) => (typeof b["text"] === "string" ? b["text"] : "")).join("");

export class ClaudeSession extends SessionBase {
	readonly agent: string;
	readonly steering = "native" as const;
	readonly sessionId: string;
	#model: string | undefined;
	#input = new InputQueue();
	#query: Query;
	#interrupted = false;
	#failure: string | undefined;
	/** Inputs sent, and inputs Claude Code has taken up (it replays each one as it consumes it). */
	#sent = 0;
	#consumed = 0;

	private constructor(agent: string, options: StartOptions) {
		super();
		this.agent = agent;
		this.sessionId = options.resume ?? randomUUID();
		this.#model = options.model;
		const mcpServers: Record<string, McpServerConfig> = {};
		for (const server of options.mcpServers ?? []) {
			mcpServers[server.name] = { type: "stdio", command: server.command, args: [...server.args], env: { ...server.env } };
		}
		const executable = claudeBin();
		const sdkOptions: Options = {
			cwd: options.cwd,
			...(options.model ? { model: options.model } : {}),
			...(options.resume ? { resume: options.resume } : { sessionId: this.sessionId }),
			...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
			mcpServers,
			// Pirex's own tools never need a prompt.
			allowedTools: (options.mcpServers ?? []).map((server) => `mcp__${server.name}`),
			systemPrompt: options.instructions
				? { type: "preset", preset: "claude_code", append: options.instructions }
				: { type: "preset", preset: "claude_code" },
			stderr: (data) => options.log?.(`claude: ${data.trimEnd()}`),
			// Echo each input when Claude Code takes it up, so a result that comes before a late input is not
			// mistaken for the end of the work.
			extraArgs: { "replay-user-messages": null },
			...(options.access === "full"
				? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }
				: { permissionMode: "default", canUseTool: this.#canUseTool }),
		};
		this.#query = query({ prompt: this.#input, options: sdkOptions });
		void this.#consume();
	}

	get model(): string | undefined {
		return this.#model;
	}

	static start(agent: string, options: StartOptions): Promise<ClaudeSession> {
		return Promise.resolve(new ClaudeSession(agent, options));
	}

	#canUseTool: CanUseTool = (toolName, input) =>
		new Promise<PermissionResult>((resolve) => {
			let answered = false;
			this.emit({
				type: "approval",
				request: {
					title: `${toolName} ${describeInput(input)}`,
					respond: (allow) => {
						if (answered) return;
						answered = true;
						resolve(allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The person declined this in Pirex." });
					},
				},
			});
		});

	send(text: string): void {
		if (this.closed) throw new Error("the Claude session is closed");
		const steer = this.busy;
		if (!steer) {
			this.#interrupted = false;
			this.#failure = undefined;
			this.begin();
		}
		this.#sent++;
		this.#input.push({
			type: "user",
			message: { role: "user", content: text },
			parent_tool_use_id: null,
			// Input sent while Claude works joins the running turn after its current tool round.
			...(steer ? { priority: "next" as const } : {}),
		});
	}

	async #consume(): Promise<void> {
		try {
			for await (const message of this.#query) this.#handle(message);
			if (!this.closed) {
				this.emit({ type: "notice", level: "error", text: "Claude Code ended the session" });
				this.finish("failed", "Claude Code ended the session");
			}
		} catch (error) {
			if (this.closed) return;
			const text = errorMessage(error);
			this.emit({ type: "notice", level: "error", text: `Claude Code stopped: ${text}` });
			this.finish("failed", text);
		}
	}

	#handle(message: SDKMessage): void {
		switch (message.type) {
			case "system":
				if (message.subtype === "init") this.#model = message.model;
				break;
			case "assistant": {
				if (message.parent_tool_use_id !== null) break; // a subagent's own work
				if (message.error) this.emit({ type: "notice", level: "error", text: `Claude: ${message.error}` });
				for (const block of blocks(message.message.content)) {
					if (block.type === "text" && typeof block["text"] === "string") this.message(block["text"]);
					else if (block.type === "thinking" && typeof block["thinking"] === "string" && block["thinking"].trim()) {
						this.emit({ type: "reasoning", text: oneLine(block["thinking"], 400) });
					} else if (block.type === "tool_use") {
						this.emit({ type: "tool", id: String(block["id"]), name: String(block["name"]), detail: describeInput(block["input"]) });
					}
				}
				break;
			}
			case "user": {
				if (message.parent_tool_use_id !== null) break;
				if ("isReplay" in message && message.isReplay) {
					if (!message.isSynthetic) this.#consumed = Math.min(this.#consumed + 1, this.#sent);
					break;
				}
				for (const block of blocks(message.message.content)) {
					if (block.type !== "tool_result") continue;
					const text = resultText(block["content"]).trim();
					this.emit({
						type: "tool-done",
						id: String(block["tool_use_id"]),
						ok: block["is_error"] !== true,
						detail: oneLine(text.split("\n")[0] ?? "", 300),
					});
				}
				break;
			}
			case "result":
				if (message.subtype !== "success") {
					this.#failure = message.errors.join("; ") || message.subtype;
				} else if (message.is_error) {
					this.#failure = message.result || "Claude ended the turn with an error";
				}
				if (this.#failure && !this.#interrupted) this.emit({ type: "notice", level: "error", text: this.#failure });
				// The work is over once every input sent has been taken up; otherwise a late one starts the next turn.
				if (this.#consumed >= this.#sent || this.#interrupted) this.#end();
				break;
			default:
				break;
		}
	}

	#end(): void {
		if (this.#interrupted) this.finish("interrupted");
		else if (this.#failure) this.finish("failed", this.#failure);
		else this.finish("completed");
	}

	async interrupt(): Promise<void> {
		if (!this.busy) return;
		this.#interrupted = true;
		this.#consumed = this.#sent;
		await this.#query.interrupt().catch(() => {});
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.#input.end();
		this.#query.close();
	}
}
