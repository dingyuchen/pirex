// Claude through the Claude Agent SDK: one streaming `query()` per conversation, fed from an input queue, so input sent
// while Claude works joins the running turn. The SDK runs Claude Code itself (your installed `claude` when it is on
// PATH), which signs in with your Claude Code login and loads your settings and CLAUDE.md files as the CLI would. The
// compiled `pirex` binary cannot reach the Claude Code the SDK bundles, so it needs `claude` on PATH.
// Claude Code keeps the session; Pirex reopens it with `resume`.
//
// Attachments go as Messages API content blocks: an image as an `image` block (base64; PNG, JPEG, GIF or WebP up to
// 5 MB, the API's limit), a PDF or small text file as a `document` block, anything else by the path in the attachment
// note. Image blocks in Claude's replies and in tool results (the Read tool on an image) come back as media.
import { classifyFailure } from "./failures.js";
import { accountLimits } from "./limits.js";
import {
	createSdkMcpServer,
	tool,
	type CanUseTool,
	type EffortLevel,
	type McpServerConfig,
	type Options,
	type PermissionResult,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { decodeBase64, inlineText, isImageMime, readAttachment, textWithNotes } from "../attachments.js";
import type { Attachment } from "../domain.js";
import { errorMessage, findExecutable } from "../fsutil.js";
import { COMPILED } from "../pane.js";
import {
	type CodeModeSpec,
	type Failure,
	oneLine,
	type SendOptions,
	SessionBase,
	type ModelChoice,
	type StartOptions,
} from "./types.js";

export function claudeCodeServer(name: string, mode: CodeModeSpec) {
	return createSdkMcpServer({
		name,
		tools: [
			tool("pirex_execute", mode.description, { code: z.string() }, async ({ code }) => {
				const { text, isError } = await mode.execute(code);
				return { content: [{ type: "text", text }], isError };
			}),
		],
	});
}

/** A user message's content, as the SDK takes it. */
export type ClaudeContent = SDKUserMessage["message"]["content"];
type ClaudeBlock = Exclude<ClaudeContent, string>[number];

/** The Messages API's limit for one base64 image. */
const CLAUDE_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** The Messages API's limit for one PDF document. */
const CLAUDE_MAX_PDF_BYTES = 32 * 1024 * 1024;

/**
 * The content of a user message: plain text when nothing is attached; otherwise a text block (with a note per
 * attachment), then an image block per image and a document block per PDF or small text file.
 */
export function claudeContent(text: string, attachments: readonly Attachment[] = []): ClaudeContent {
	if (!attachments.length) return text;
	const content: ClaudeBlock[] = [{ type: "text", text: textWithNotes(text, attachments) }];
	for (const attachment of attachments) {
		const { mime } = attachment;
		if (attachment.kind === "image" && isImageMime(mime) && attachment.bytes <= CLAUDE_MAX_IMAGE_BYTES) {
			content.push({
				type: "image",
				source: { type: "base64", media_type: mime, data: readAttachment(attachment).toString("base64") },
			});
		} else if (mime === "application/pdf" && attachment.bytes <= CLAUDE_MAX_PDF_BYTES) {
			const data = readAttachment(attachment).toString("base64");
			content.push({
				type: "document",
				title: attachment.name,
				source: { type: "base64", media_type: "application/pdf", data },
			});
		} else {
			const data = inlineText(attachment);
			if (data !== undefined)
				content.push({
					type: "document",
					title: attachment.name,
					source: { type: "text", media_type: "text/plain", data },
				});
		}
	}
	return content;
}

/**
 * `$PIREX_CLAUDE_BIN`, else `claude` on PATH, else undefined: the SDK's bundled Claude Code, which only Pirex run from
 * source can use (see `claudeUnavailable`).
 */
export function claudeBin(): string | undefined {
	const explicit = process.env["PIREX_CLAUDE_BIN"];
	if (explicit) return explicit;
	return findExecutable("claude");
}

/**
 * Why Pirex cannot run Claude, or undefined when it can. The SDK ships Claude Code as a per-platform package that a
 * compiled `pirex` binary cannot find, so the compiled binary needs `claude` on PATH or `$PIREX_CLAUDE_BIN`.
 */
export function claudeUnavailable(): string | undefined {
	if (COMPILED && claudeBin() === undefined) {
		return "Claude Code not found: install `claude` on PATH or set PIREX_CLAUDE_BIN (the pirex binary cannot use the SDK's bundled Claude Code)";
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
			await new Promise<void>(resolve => (this.#wake = resolve));
			this.#wake = undefined;
		}
	}
}

type Block = { type: string; [key: string]: unknown };
const blocks = (content: unknown): Block[] =>
	Array.isArray(content)
		? content.filter((b): b is Block => typeof b === "object" && b !== null && typeof b.type === "string")
		: [];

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
	typeof content === "string"
		? content
		: blocks(content)
				.map(b => (typeof b["text"] === "string" ? b["text"] : ""))
				.join("");

export class ClaudeSession extends SessionBase {
	agent: string;
	readonly steering = "native" as const;
	readonly sessionId: string;
	#effort: string | undefined;
	#model: string | undefined;
	#input = new InputQueue();
	#query: Query;
	#interrupted = false;
	/** Interrupting the active turn to run an immediate steering message next, without ending the busy period. */
	#redirecting = false;
	#failure: string | undefined;
	#failureKind: Failure | undefined;
	/** The `error` code of the last assistant message that carried one (`rate_limit`, `authentication_failed`, ...). */
	#errorCode: string | undefined;
	/** When the usage limit that rejected requests resets (Unix seconds), from the last rejecting rate-limit event. */
	#rejectedUntil: number | undefined;
	/** Inputs sent, and inputs Claude Code has taken up (it replays each one as it consumes it). */
	#sent = 0;
	#consumed = 0;

	private constructor(agent: string, options: StartOptions) {
		super();
		this.agent = agent;
		this.sessionId = options.resume ?? crypto.randomUUID();
		this.#model = options.model;
		this.#effort = options.effort;
		const mcpServers: Record<string, McpServerConfig> = {};
		for (const server of options.mcpServers ?? []) {
			if (server.codeMode) {
				mcpServers[server.name] = claudeCodeServer(server.name, server.codeMode);
				continue;
			}
			mcpServers[server.name] = {
				type: "stdio",
				command: server.command,
				args: [...server.args],
				env: { ...server.env },
			};
		}
		const executable = claudeBin();
		const sdkOptions: Options = {
			cwd: options.cwd,
			...(options.effort ? { effort: options.effort as EffortLevel } : {}),
			...(options.model ? { model: options.model } : {}),
			...(options.resume ? { resume: options.resume } : { sessionId: this.sessionId }),
			...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
			mcpServers,
			systemPrompt: options.instructions
				? { type: "preset", preset: "claude_code", append: options.instructions }
				: { type: "preset", preset: "claude_code" },
			stderr: data => options.log?.(`claude: ${data.trimEnd()}`),
			// Echo each input when Claude Code takes it up, so a result that comes before a late input is not
			// mistaken for the end of the work.
			extraArgs: { "replay-user-messages": null },
			...(options.access === "full"
				? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }
				: {
						permissionMode: "default",
						canUseTool: (name, input, context) => {
							if (options.mcpServers?.some(server => server.codeMode && name === `mcp__${server.name}__pirex_execute`))
								return Promise.resolve({ behavior: "allow" as const, updatedInput: input });
							return this.#canUseTool(name, input, context);
						},
					}),
		};
		this.#query = query({ prompt: this.#input, options: sdkOptions });
		void this.#consume();
	}

	get model(): string | undefined {
		return this.#model;
	}

	async listModels(): Promise<ModelChoice[]> {
		const models = await this.#query.supportedModels();
		const active = this.agent.split(":").slice(1).join(":") || this.model || "default";
		const exact = models.some(m => m.value === active);
		const choices = models.map(m => ({
			id: m.value,
			label: m.displayName,
			...(m.supportedEffortLevels?.length ? { efforts: m.supportedEffortLevels } : {}),
			...(m.resolvedModel ? { resolved: m.resolvedModel } : {}),
			current: exact ? m.value === active : m.value !== "default" && m.resolvedModel === active,
		}));
		if (!choices.some(m => m.current)) choices.unshift({ id: active, label: active, current: true });
		return choices;
	}

	async setModel(id: string, effort?: string): Promise<void> {
		if (this.busy || this.closed) throw new Error("Claude Code is not idle");
		await this.#query.setModel(id === "default" ? undefined : id);
		if (effort !== this.#effort) {
			try {
				await this.#query.applyFlagSettings({ effortLevel: (effort as EffortLevel | undefined) ?? null });
			} catch (error) {
				// The effort's failure is what matters; a failed rollback must not hide it.
				await this.#query.setModel(this.agent.split(":").slice(1).join(":") || undefined).catch(() => {});
				throw error;
			}
		}
		this.#effort = effort;
		this.#model = id;
		this.agent = id === "default" ? "claude" : "claude:" + id;
	}

	static start(agent: string, options: StartOptions): Promise<ClaudeSession> {
		const unavailable = claudeUnavailable();
		if (unavailable) return Promise.reject(new Error(unavailable));
		return Promise.resolve(new ClaudeSession(agent, options));
	}

	#canUseTool: CanUseTool = async (toolName, input): Promise<PermissionResult> => {
		const allow = await this.requestApproval({ title: `${toolName} ${describeInput(input)}`, tool: toolName });
		return allow
			? { behavior: "allow", updatedInput: input }
			: { behavior: "deny", message: "The person declined this in Pirex." };
	};

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		if (this.closed) throw new Error("the Claude session is closed");
		const content = claudeContent(text, attachments);
		const steer = this.busy;
		if (!steer) {
			this.#interrupted = false;
			this.#redirecting = false;
			this.#failure = undefined;
			this.#failureKind = undefined;
			this.#errorCode = undefined;
			this.#rejectedUntil = undefined;
			this.begin();
		}
		const immediate = steer && options?.immediate === true;
		if (immediate) this.#redirecting = true;
		this.#sent++;
		this.#input.push({
			type: "user",
			message: { role: "user", content },
			parent_tool_use_id: null,
			// Input sent while Claude works joins the running turn after its current tool round;
			// immediate steering interrupts the active turn so this message starts right away.
			...(steer && !immediate ? { priority: "next" as const } : {}),
		});
		if (immediate) void this.#query.interrupt().catch(() => {});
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
			this.finish(
				"failed",
				text,
				classifyFailure({ message: text, code: this.#errorCode, resetsAt: this.#rejectedUntil, limits: this.limits }),
			);
		}
	}

	#handle(message: SDKMessage): void {
		switch (message.type) {
			case "rate_limit_event": {
				const info = message.rate_limit_info;
				const limits = accountLimits("claude", info);
				if (limits.length) this.limits = limits;
				const rejected =
					info.status === "rejected" || (info.overageStatus === "rejected" && info.isUsingOverage === true);
				const until = info.status === "rejected" ? info.resetsAt : info.overageResetsAt;
				this.#rejectedUntil = rejected ? until : undefined;
				break;
			}
			case "system":
				if (message.subtype === "init") this.#model = message.model;
				break;
			case "assistant": {
				if (message.parent_tool_use_id !== null) break; // a subagent's own work
				if (message.error) {
					this.#errorCode = message.error;
					this.emit({ type: "notice", level: "error", text: `Claude: ${message.error}` });
				}
				for (const block of blocks(message.message.content)) {
					if (block.type === "text" && typeof block["text"] === "string") this.message(block["text"]);
					else if (block.type === "thinking" && typeof block["thinking"] === "string" && block["thinking"].trim()) {
						this.emit({ type: "reasoning", text: block["thinking"] });
					} else if (block.type === "tool_use") {
						const name = String(block["name"]);
						const input = block["input"] as Record<string, unknown> | undefined;
						const path = input?.["file_path"] ?? input?.["notebook_path"];
						const edit = ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(name);
						this.emit({
							type: "tool",
							id: String(block["id"]),
							name,
							detail: describeInput(input),
							...(edit ? { changedPaths: typeof path === "string" ? [path] : [] } : {}),
						});
					} else if (block.type === "image") {
						this.#image(block, undefined);
					}
				}
				break;
			}
			case "user": {
				if (message.parent_tool_use_id !== null) break;
				if ("isReplay" in message && message.isReplay) {
					if (!message.isSynthetic && this.#consumed < this.#sent) {
						this.#consumed++;
						if (this.#consumed >= this.#sent) this.#redirecting = false;
						this.emit({ type: "prompt-accepted" });
					}
					break;
				}
				for (const block of blocks(message.message.content)) {
					if (block.type !== "tool_result") continue;
					const toolId = String(block["tool_use_id"]);
					for (const part of blocks(block["content"])) if (part.type === "image") this.#image(part, toolId);
					const text = resultText(block["content"]).trim();
					this.emit({
						type: "tool-done",
						id: String(block["tool_use_id"]),
						ok: block["is_error"] !== true,
						detail: oneLine(text.split("\n")[0] ?? "", 300),
						...(text ? { output: text } : {}),
					});
				}
				break;
			}
			case "result":
				// Each result settles its own turn: a failed turn followed by a steered one that succeeds ends the work well.
				this.#failure = undefined;
				this.#failureKind = undefined;
				if (message.subtype !== "success") {
					this.#failure = message.errors.join("; ") || message.subtype;
				} else if (message.is_error) {
					this.#failure = message.result || "Claude ended the turn with an error";
				}
				if (this.#failure) {
					const status = message.subtype === "success" ? (message.api_error_status ?? undefined) : undefined;
					const apiType =
						"api_error_type" in message && typeof message.api_error_type === "string"
							? message.api_error_type
							: undefined;
					this.#failureKind = classifyFailure({
						message: this.#failure,
						status,
						code: this.#errorCode ?? apiType,
						resetsAt: this.#rejectedUntil,
						limits: this.limits,
					});
				}
				this.#errorCode = undefined;
				this.#rejectedUntil = undefined;
				if (this.#failure && !this.#interrupted && !this.#redirecting)
					this.emit({ type: "notice", level: "error", text: this.#failure });
				// The work is over once every input sent has been taken up; otherwise a late one starts the next turn.
				if (this.#consumed >= this.#sent || this.#interrupted) this.#end();
				break;
			default:
				break;
		}
	}

	/** A base64 image block from Claude or a tool result, as media. */
	#image(block: Block, toolId: string | undefined): void {
		const source = block["source"];
		if (typeof source !== "object" || source === null || !("data" in source) || typeof source.data !== "string") return;
		const data = decodeBase64(source.data);
		if (data)
			this.emit({ type: "media", media: { data, name: toolId === undefined ? "claude-image" : "tool-image" }, toolId });
		else this.emit({ type: "notice", level: "warn", text: "an image from Claude was too large to keep" });
	}

	#end(): void {
		if (this.#interrupted) this.finish("interrupted");
		else if (this.#failure) this.finish("failed", this.#failure, this.#failureKind);
		else this.finish("completed");
	}

	async interrupt(): Promise<void> {
		if (!this.busy) return;
		this.#interrupted = true;
		this.#redirecting = false;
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

/** Read the SDK's plan windows without sending a message or scanning local transcripts. */
export async function claudeUsage(cwd: string, signal: AbortSignal) {
	const input = new InputQueue();
	const executable = claudeBin();
	const client = query({
		prompt: input,
		options: {
			cwd,
			persistSession: false,
			settingSources: [],
			strictMcpConfig: true,
			...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
		},
	});
	const stop = () => {
		input.end();
		client.close();
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		const result = await client.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
		return result.rate_limits;
	} finally {
		signal.removeEventListener("abort", stop);
		if (!signal.aborted) stop();
	}
}
