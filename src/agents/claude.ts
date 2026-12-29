// Claude through the Claude Agent SDK: one streaming `query()` per conversation, fed from an input queue, so input sent
// while Claude works joins the running turn. The SDK runs Claude Code itself (your installed `claude` when it is on
// PATH), which signs in with your Claude Code login and loads your settings and CLAUDE.md files as the CLI would. The
// compiled `pirex` binary cannot reach the Claude Code the SDK bundles, so it needs `claude` on PATH.
// Claude Code keeps the session; Pirex reopens it with `resume`.
//
// Attachments go as Messages API content blocks: an image as an `image` block (base64; PNG, JPEG, GIF or WebP up to
// 5 MB, the API's limit), a PDF or small text file as a `document` block, anything else by the path in the attachment
// note. Image blocks in Claude's replies and in tool results (the Read tool on an image) come back as media.
import { Stream } from "effect";
import { attempt, Result, Effect, fromSync, fromPromise, runDetached } from "@/effect.ts";
import { classifyFailure } from "./failures.ts";
import { accountLimits } from "./limits.ts";
import {
	createSdkMcpServer,
	tool,
	type EffortLevel,
	type McpServerConfig,
	type Options,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { decodeBase64, inlineText, isImageMime, readAttachment, textWithNotes } from "@/attachments.ts";
import type { Attachment } from "@/domain.ts";
import { errorMessage } from "@/fsutil.ts";
import { claudeBin, claudeExecutable, claudeUnavailable } from "./binaries.ts";
export { claudeBin, claudeUnavailable };
import {
	type CodeModeSpec,
	type Failure,
	oneLine,
	type SendOptions,
	SessionBase,
	type ModelChoice,
	type StartOptions,
} from "./types.ts";

export function claudeCodeServer(name: string, mode: CodeModeSpec) {
	return createSdkMcpServer({
		name,
		tools: [
			tool("pirex_execute", mode.description, { code: z.string() }, async ({ code }, extra) => {
				// The SDK leaves `extra` untyped: it is the MCP request's, with the signal that cancels the call.
				// The MCP SDK cancels a tool call through this signal; it is handed straight to runPromise.
				// oxlint-disable-next-line pirex/no-abort-signal
				const { signal } = extra as { signal?: AbortSignal };
				const { text, isError } = await Effect.runPromise(mode.execute(code), { signal });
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

/** An async queue the SDK reads user messages from, for the life of the session. */
function inputQueue() {
	let input!: ReadableStreamDefaultController<SDKUserMessage>;
	const stream = new ReadableStream<SDKUserMessage>({
		start(controller) {
			input = controller;
		},
	});
	// A reader returning early must not close the producer before session shutdown.
	return { input, prompt: stream.values({ preventCancel: true }) };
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
	#queue = inputQueue();
	/** Claude Code's output has ended, so nothing reads the queue any more. */
	#ended = false;
	#log: (line: string) => void;
	#query: Query;
	#interrupted = false;
	/** Interrupting the active turn to run an immediate steering message next, without ending the busy period. */
	#redirecting = false;
	/** The `error` code of the last assistant message that carried one (`rate_limit`, `authentication_failed`, ...). */
	#errorCode: string | undefined;
	/** When the usage limit that rejected requests resets (Unix seconds), from the last rejecting rate-limit event. */
	#rejectedUntil: number | undefined;
	/** Inputs sent, and inputs Claude Code has taken up (it replays each one as it consumes it). */
	#sent = 0;
	#consumed = 0;
	#consumedAtStart = 0;

	private constructor(agent: string, options: StartOptions) {
		super();
		this.agent = agent;
		this.sessionId = options.resume ?? crypto.randomUUID();
		this.#model = options.model;
		this.#effort = options.effort;
		this.#log = line => options.log?.(`claude: ${line}`);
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
		const executable = claudeExecutable();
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
			stderr: data => this.#log(data.trimEnd()),
			// Echo each input when Claude Code takes it up, so a result that comes before a late input is not
			// mistaken for the end of the work.
			extraArgs: { "replay-user-messages": null },
			...(options.access === "full"
				? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }
				: {
						permissionMode: "default",
						canUseTool: async (name, input) => {
							const native = options.mcpServers?.some(
								server => server.codeMode && name === `mcp__${server.name}__pirex_execute`,
							);
							const allow =
								native ||
								(await Effect.runPromise(
									this.requestApproval({ title: `${name} ${describeInput(input)}`, tool: name }),
								));
							return allow
								? { behavior: "allow", updatedInput: input }
								: { behavior: "deny", message: "The person declined this in Pirex." };
						},
					}),
		};
		this.#query = query({ prompt: this.#queue.prompt, options: sdkOptions });
		runDetached(this.#consume(), error => this.#log(`stream reader failed: ${errorMessage(error)}`));
	}

	get model(): string | undefined {
		return this.#model;
	}

	listModels(): Effect.Effect<ModelChoice[], unknown> {
		return Effect.gen({ self: this }, function* () {
			const models = yield* fromPromise(() => this.#query.supportedModels());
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
		});
	}

	setModel(id: string, effort?: string): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (this.busy || this.closed) return yield* Effect.fail(new Error("Claude Code is not idle"));
			yield* fromPromise(() => this.#query.setModel(id === "default" ? undefined : id)).pipe(
				Effect.timeout("30 seconds"),
			);
			if (effort !== this.#effort) {
				yield* fromPromise(() =>
					this.#query.applyFlagSettings({ effortLevel: (effort as EffortLevel | undefined) ?? null }),
				).pipe(
					Effect.timeout("30 seconds"),
					// The effort's failure is what matters; a failed rollback must not hide it.
					Effect.onError(() =>
						Effect.ignore(
							fromPromise(() => this.#query.setModel(this.agent.split(":").slice(1).join(":") || undefined)).pipe(
								Effect.timeout("30 seconds"),
							),
						),
					),
				);
			}
			this.#effort = effort;
			this.#model = id;
			this.agent = id === "default" ? "claude" : "claude:" + id;
		});
	}

	static start(agent: string, options: StartOptions): Effect.Effect<ClaudeSession, unknown> {
		return fromSync(() => {
			const unavailable = claudeUnavailable();
			if (unavailable) throw new Error(unavailable);
			return new ClaudeSession(agent, options);
		});
	}

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		if (this.closed) throw new Error("the Claude session is closed");
		if (this.#ended) throw new Error("Claude Code ended the session");
		const content = claudeContent(text, attachments);
		const steer = this.busy;
		if (!steer) {
			this.#consumedAtStart = this.#consumed;
			this.#interrupted = false;
			this.#redirecting = false;
			this.#errorCode = undefined;
			this.#rejectedUntil = undefined;
			this.begin();
		}
		const immediate = steer && options?.immediate === true;
		if (immediate) this.#redirecting = true;
		this.#sent++;
		this.#queue.input.enqueue({
			type: "user",
			message: { role: "user", content },
			parent_tool_use_id: null,
			// Input sent while Claude works joins the running turn after its current tool round;
			// immediate steering interrupts the active turn so this message starts right away.
			...(steer && !immediate ? { priority: "next" as const } : {}),
		});
		if (immediate)
			runDetached(
				fromPromise(() => this.#query.interrupt()),
				error => this.#log(`interrupt for steering failed: ${errorMessage(error)}`),
			);
	}

	#consume(): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			const outcome = yield* Effect.result(
				Stream.fromAsyncIterable(this.#query, e => e).pipe(
					Stream.runForEach(message => fromSync(() => this.#handle(message))),
				),
			);
			// Before finishing: a listener may send again as soon as it hears the work ended.
			this.#ended = true;
			if (Result.isSuccess(outcome)) {
				if (!this.closed) {
					this.emit({ type: "notice", level: "error", text: "Claude Code ended the session" });
					this.finish("failed", "Claude Code ended the session");
				}
			} else {
				if (this.closed) return;
				const text = errorMessage(outcome.failure);
				this.emit({ type: "notice", level: "error", text: `Claude Code stopped: ${text}` });
				this.finish(
					"failed",
					text,
					classifyFailure({ message: text, code: this.#errorCode, resetsAt: this.#rejectedUntil, limits: this.limits }),
				);
			}
		});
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
						id: toolId,
						ok: block["is_error"] !== true,
						detail: oneLine(text.split("\n")[0] ?? "", 300),
						...(text ? { output: text } : {}),
					});
				}
				break;
			}
			case "result": {
				// Each result settles its own turn: a failed turn followed by a steered one that succeeds ends the work well.
				let error: string | undefined;
				let failure: Failure | undefined;
				if (message.subtype !== "success") {
					error = message.errors.join("; ") || message.subtype;
				} else if (message.is_error) {
					error = message.result || "Claude ended the turn with an error";
				}
				if (error) {
					const status = message.subtype === "success" ? (message.api_error_status ?? undefined) : undefined;
					const apiType =
						"api_error_type" in message && typeof message.api_error_type === "string"
							? message.api_error_type
							: undefined;
					failure = classifyFailure({
						message: error,
						status,
						code: this.#errorCode ?? apiType,
						resetsAt: this.#rejectedUntil,
						limits: this.limits,
					});
				}
				this.#errorCode = undefined;
				this.#rejectedUntil = undefined;
				if (error && !this.#interrupted && !this.#redirecting)
					this.emit({ type: "notice", level: "error", text: error });
				// A limit can reject the opening input before Claude echoes it. Retire that input so
				// recovery can start and the missing echo doesn't block all subsequent results.
				if (
					failure?.kind === "usage_limit" &&
					this.#consumed === this.#consumedAtStart &&
					this.#sent === this.#consumed + 1
				)
					this.#consumed++;
				// The work is over once every input sent has been taken up; otherwise a late one starts the next turn.
				if (this.#consumed >= this.#sent || this.#interrupted) this.finishTurn(this.#interrupted, error, failure);
				break;
			}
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

	interrupt(): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (!this.busy) return;
			this.#interrupted = true;
			this.#redirecting = false;
			this.#consumed = this.#sent;
			yield* Effect.ignore(fromPromise(() => this.#query.interrupt()));
		});
	}

	close(): Effect.Effect<void> {
		return Effect.sync(() => {
			if (this.closed) return;
			this.closed = true;
			this.#queue.input.close();
			const ended = attempt(() => this.#query.close());
			if (Result.isFailure(ended)) this.#log(`close failed: ${errorMessage(ended.failure)}`);
		});
	}
}

/** Read the SDK's plan windows without sending a message or scanning local transcripts. */
export function claudeUsage(cwd: string) {
	return Effect.gen(function* () {
		const { prompt, input } = inputQueue();
		const executable = claudeExecutable();
		const client = yield* fromSync(() =>
			query({
				prompt,
				options: {
					cwd,
					persistSession: false,
					settingSources: [],
					strictMcpConfig: true,
					...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
				},
			}),
		);
		const result = yield* fromPromise(() =>
			client.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
		).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					input.close();
					client.close();
				}),
			),
		);
		return result.rate_limits;
	});
}
