// Codex through its app-server (`codex app-server`): JSON-RPC over stdio, the same interface Codex's own rich clients
// use. Codex keeps the thread (under ~/.codex), signs in with your `codex login`, and reads your config.toml; Pirex
// only starts threads and turns, steers them (`turn/steer`), interrupts them, and answers approval requests.
//
// Attachments: an image goes as a `localImage` input item (Codex reads Pirex's stored copy and sends it to the model),
// a small text file as a text item holding its content, anything else by the path in the attachment note. Images the
// agent looks at (`imageView` items) or generates (`imageGeneration`) come back as media.
import { errorMessage } from "../fsutil.js";
import { type Obj, obj, str } from "./json.js";
import { classifyFailure, type FailureSignals } from "./failures.js";
import { codexLimits, exhaustedReset } from "./limits.js";
import { decodeBase64, inlineText, textWithNotes } from "../attachments.js";
import { asyncQuestions, type Attachment } from "../domain.js";
import { JsonRpcError, JsonRpcProcess } from "./jsonrpc.js";
import {
	type CodeModeSpec,
	type Failure,
	type McpServerSpec,
	oneLine,
	type SendOptions,
	SessionBase,
	type ModelChoice,
	type StartOptions,
} from "./types.js";
import { VERSION } from "../version.js";

const CLIENT = { name: "pirex", title: "Pirex", version: VERSION };
const RATE_LIMIT_READ_TIMEOUT_MS = 5_000;

/** The binary Pirex runs as Codex: `$PIREX_CODEX_BIN`, else `codex` on PATH. */
export const codexBin = (): string => process.env["PIREX_CODEX_BIN"] || "codex";

/** thread/start's `config`: Pirex's MCP servers, as config.toml's `mcp_servers` table would hold them. */
function mcpConfig(servers: readonly McpServerSpec[]): Obj {
	const table: Obj = {};
	for (const server of servers) {
		table[server.name] = {
			command: server.command,
			args: [...server.args],
			...(Object.keys(server.env).length ? { env: { ...server.env } } : {}),
			// Delegation returns at once, but give it room on a slow machine.
			tool_timeout_sec: 120,
		};
	}
	return Object.keys(table).length ? { mcp_servers: table } : {};
}

function describeItem(item: Obj): { name: string; detail: string; changedPaths?: string[] } | undefined {
	switch (item["type"]) {
		case "commandExecution":
			return { name: "shell", detail: oneLine(item["command"]) };
		case "fileChange": {
			const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
			const paths = changes.flatMap(change => str(obj(change)["path"]) ?? []);
			return { name: "edit", detail: oneLine(paths.join(", ")), changedPaths: paths };
		}
		case "mcpToolCall":
			return {
				name: `${str(item["server"]) ?? "mcp"}.${str(item["tool"]) ?? "tool"}`,
				detail: oneLine(item["arguments"]),
			};
		case "dynamicToolCall":
			return { name: str(item["tool"]) ?? "tool", detail: oneLine(item["arguments"]) };
		case "webSearch":
			return { name: "web search", detail: oneLine(item["query"]) };
		case "imageView":
			return { name: "view image", detail: oneLine(item["path"]) };
		case "imageGeneration":
			return { name: "generate image", detail: oneLine(item["revisedPrompt"] ?? "") };
		case "collabAgentToolCall":
			return { name: `agent ${str(item["tool"]) ?? ""}`.trim(), detail: oneLine(item["prompt"] ?? "") };
		default:
			return undefined;
	}
}

function itemResult(item: Obj): { ok: boolean; detail?: string | undefined } {
	switch (item["type"]) {
		case "commandExecution": {
			const code = item["exitCode"];
			const ok = str(item["status"]) === "completed" && (code === 0 || code === null || code === undefined);
			return { ok, detail: typeof code === "number" ? `exit ${code}` : str(item["status"]) };
		}
		case "fileChange":
			return {
				ok: str(item["status"]) === "completed",
				...(str(item["status"]) ? { detail: str(item["status"]) } : {}),
			};
		case "mcpToolCall": {
			const error = obj(item["error"]);
			const result = obj(item["result"]);
			const content = Array.isArray(result["content"]) ? result["content"] : [];
			const text = content
				.map(block => str(obj(block)["text"]) ?? "")
				.join("")
				.trim();
			const failed = str(item["status"]) === "failed" || result["isError"] === true;
			return { ok: !failed, detail: oneLine(str(error["message"]) ?? text, 400) };
		}
		default:
			return { ok: str(item["status"]) !== "failed" };
	}
}

/**
 * A Codex `TurnError`'s `codexErrorInfo`: a bare variant (`"usageLimitExceeded"`) or one with fields
 * (`{ "httpConnectionFailed": { "httpStatusCode": 503 } }`), as its code and HTTP status.
 */
export function codexErrorInfo(info: unknown): { code?: string; status?: number } {
	if (typeof info === "string") return { code: info };
	const [code] = Object.keys(obj(info));
	if (!code) return {};
	const status = obj(obj(info)[code])["httpStatusCode"];
	return { code, ...(typeof status === "number" ? { status } : {}) };
}

export class CodexSession extends SessionBase {
	agent: string;
	readonly steering = "native" as const;
	#rpc: JsonRpcProcess;
	#threadId = "";
	#effort: string | undefined;
	#defaultEfforts = new Map<string, string>();
	#model: string | undefined;
	#turnId: string | undefined;
	/** The last turn `turn/completed` reported, so a late `turn/start` response cannot bring it back. */
	#endedTurnId: string | undefined;
	#starting: Promise<void> | undefined;
	#refreshing: Promise<void> | undefined;
	#refreshAbort: AbortController | undefined;
	/** Input items waiting for the next turn of this busy period. */
	#queue: Obj[] = [];
	#interrupted = false;
	/** Interrupting the active turn to run an immediate steering message next, without ending the busy period. */
	#redirecting = false;
	#redirectGen = 0;
	#lastStatus: "completed" | "interrupted" | "failed" = "completed";
	#lastError: string | undefined;
	#lastFailure: Failure | undefined;
	#lastFailureSignals: FailureSignals | undefined;
	#lastNotice: string | undefined;
	#options: StartOptions;
	#native: CodeModeSpec | undefined;

	private constructor(agent: string, options: StartOptions) {
		super();
		this.agent = agent;
		this.#options = options;
		this.#effort = options.effort;
		this.#rpc = new JsonRpcProcess(codexBin(), ["app-server"], {
			cwd: options.cwd,
			handlers: {
				notification: (method, params) => this.#notification(method, obj(params)),
				request: (method, params) => this.#request(method, obj(params)),
				exit: reason => {
					if (this.closed) return;
					this.#refreshAbort?.abort();
					this.emit({ type: "notice", level: "error", text: `Codex app-server stopped: ${reason}` });
					this.#turnId = undefined;
					this.finish("failed", reason);
				},
				log: line => options.log?.(`codex: ${line}`),
			},
		});
	}

	get sessionId(): string {
		return this.#threadId;
	}

	get model(): string | undefined {
		return this.#model;
	}

	static async start(agent: string, options: StartOptions): Promise<CodexSession> {
		const session = new CodexSession(agent, options);
		return session.initialize(options.signal, () => session.#init());
	}

	async listModels(): Promise<ModelChoice[]> {
		const choices = new Map<string, ModelChoice>();
		const cursors = new Set<string>();
		let cursor: string | undefined;
		for (;;) {
			const page = obj(await this.#rpc.request("model/list", { cursor, includeHidden: false }));
			if (!Array.isArray(page["data"])) throw new Error("Invalid Codex model list");
			for (const row of page["data"].map(obj)) {
				const id = str(row["model"]) || str(row["id"]);
				if (!id || row["hidden"] === true) continue;
				const defaultEffort = str(row["defaultReasoningEffort"]);
				if (defaultEffort) this.#defaultEfforts.set(id, defaultEffort);
				const supported = row["supportedReasoningEfforts"];
				const efforts = Array.isArray(supported)
					? supported.flatMap(item => str(obj(item)["reasoningEffort"]) || [])
					: [];
				choices.set(id, {
					id,
					label: str(row["displayName"]) || id,
					current: id === this.model,
					...(defaultEffort ? { defaultEffort } : {}),
					...(efforts.length ? { efforts } : {}),
				});
			}
			cursor = str(page["nextCursor"]);
			if (!cursor || cursors.has(cursor)) break;
			cursors.add(cursor);
		}
		// A custom configured model can be usable even when absent from the public catalog.
		if (this.model && !choices.has(this.model)) {
			choices.set(this.model, { id: this.model, label: this.model, current: true });
		}
		return [...choices.values()];
	}

	async setModel(id: string, effort?: string): Promise<void> {
		if (this.busy || this.closed) throw new Error("Codex is not idle");
		this.#model = id;
		// Codex retains the last turn's effort when turn/start omits it, including across model changes.
		this.#effort = effort ?? this.#defaultEfforts.get(id);
		this.agent = "codex:" + id;
	}

	async #init(): Promise<void> {
		const o = this.#options;
		const servers = o.mcpServers ?? [];
		const native = servers.find(server => server.codeMode)?.codeMode;
		this.#native = native;
		await this.#rpc.request("initialize", {
			clientInfo: CLIENT,
			capabilities: native ? { experimentalApi: true, requestAttestation: false } : null,
		});
		this.#rpc.notify("initialized");
		const policy =
			o.access === "full"
				? { approvalPolicy: "never", sandbox: "danger-full-access" }
				: { approvalPolicy: "on-request", sandbox: "workspace-write" };
		const common = {
			cwd: o.cwd,
			...policy,
			config: mcpConfig(servers.filter(server => !server.codeMode)),
			...(o.model ? { model: o.model } : {}),
			...(o.instructions ? { developerInstructions: o.instructions } : {}),
		};
		// Codex persists dynamic tools with the thread. Resume only needs the call handler.
		const dynamicTools = native
			? [
					{
						type: "function",
						name: "pirex_execute",
						description: native.description,
						inputSchema: {
							type: "object",
							properties: { code: { type: "string" } },
							required: ["code"],
							additionalProperties: false,
						},
					},
				]
			: undefined;
		const response = obj(
			o.resume
				? await this.#rpc.request("thread/resume", { threadId: o.resume, excludeTurns: true, ...common })
				: await this.#rpc.request("thread/start", { ...common, dynamicTools }),
		);
		const thread = obj(response["thread"]);
		this.#threadId = str(thread["id"]) ?? o.resume ?? "";
		this.#model = str(response["model"]) ?? o.model;
		if (!this.#threadId) throw new Error("Codex app-server returned no thread ID");
	}

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		if (this.closed) throw new Error("the Codex session is closed");
		const items = codexInput(text, attachments);
		if (this.#turnId === undefined && this.#starting === undefined && this.#refreshing === undefined) {
			this.#interrupted = false;
			this.#redirecting = false;
			this.begin();
			this.#startTurn(items);
		} else if (options?.immediate) {
			this.#queue.push(...items);
			if (this.#refreshing !== undefined) {
				this.#refreshAbort?.abort();
				return;
			}
			this.#redirecting = true;
			const gen = ++this.#redirectGen;
			void this.#interruptForRedirect(gen);
		} else if (this.#turnId !== undefined) {
			const turnId = this.#turnId;
			this.#rpc.request("turn/steer", { threadId: this.#threadId, input: items, expectedTurnId: turnId }).catch(() => {
				// The turn ended before the steer arrived: run it as the next turn of this busy period, or of a new
				// one when that period is over (unless it ended interrupted: then the input goes with it).
				if (this.closed) return;
				this.#queue.push(...items);
				if (!this.busy && !this.#interrupted) this.begin();
				this.#drain();
			});
		} else {
			this.#queue.push(...items); // a turn is starting or limits are refreshing; it goes next
		}
	}

	async #interruptForRedirect(gen: number): Promise<void> {
		await this.#starting?.catch(() => {});
		if (this.closed || !this.#redirecting || this.#redirectGen !== gen) return;
		const turnId = this.#turnId;
		if (turnId !== undefined)
			await this.#rpc.request("turn/interrupt", { threadId: this.#threadId, turnId }).catch(() => {});
	}

	#startTurn(items: Obj[]): void {
		// Notifications can overtake turn/start's response: the turn may have started, and even completed, already.
		let turnId: string | undefined;
		let startFailed = false;
		this.#lastFailure = undefined;
		this.#lastFailureSignals = undefined;
		this.#starting = this.#rpc
			.request("turn/start", { threadId: this.#threadId, input: items, model: this.#model, effort: this.#effort })
			.then(response => {
				turnId = str(obj(obj(response)["turn"])["id"]);
				if (turnId !== undefined && turnId !== this.#endedTurnId) this.#turnId = turnId;
			})
			.catch((error: unknown) => {
				if (this.closed) return;
				const message = error instanceof Error ? error.message : String(error);
				this.emit({
					type: "notice",
					level: "error",
					text: `Codex refused the turn: ${message}`,
				});
				const info = error instanceof JsonRpcError ? codexErrorInfo(obj(error.data)["codexErrorInfo"]) : {};
				this.#lastStatus = "failed";
				this.#lastError = message;
				this.#lastFailureSignals = { message, ...info };
				this.#lastFailure = classifyFailure({ ...this.#lastFailureSignals, limits: this.limits });
				this.#turnId = undefined;
				this.#queue = [];
				startFailed = true;
			})
			.finally(() => {
				this.#starting = undefined;
				// turn/completed came before turn/start settled, or turn/start itself failed.
				if (startFailed || (turnId !== undefined && turnId === this.#endedTurnId)) this.#drain();
			});
	}

	/** After a turn ends: run queued input as the next turn, or end the busy period. */
	#drain(allowRefresh = true): void {
		if (this.closed || this.#turnId !== undefined || this.#starting !== undefined || this.#refreshing !== undefined)
			return;
		if (this.#queue.length && !this.#interrupted) {
			this.#redirecting = false;
			this.#startTurn(this.#queue.splice(0));
			return;
		}
		this.#redirecting = false;
		this.#queue = [];
		if (
			allowRefresh &&
			!this.#interrupted &&
			this.#lastStatus === "failed" &&
			this.#lastFailure?.kind === "usage_limit" &&
			this.#lastFailureSignals &&
			exhaustedReset(this.limits) === undefined
		) {
			this.#refreshLimits();
			return;
		}
		this.finish(this.#interrupted ? "interrupted" : this.#lastStatus, this.#lastError, this.#lastFailure);
	}

	/**
	 * Refresh live account rate limits before ending a usage-limit failure whose cached limits have no exhausted window
	 * (e.g. another process exhausted the quota while this thread was idle).
	 */
	#refreshLimits(): void {
		const signals = this.#lastFailureSignals;
		if (!signals || this.closed) return;
		const abort = new AbortController();
		this.#refreshAbort = abort;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = this.#rpc.request("account/rateLimits/read", {});
		void read.catch(() => {});
		const stop = new Promise<undefined>(resolve => {
			timer = setTimeout(() => resolve(undefined), RATE_LIMIT_READ_TIMEOUT_MS);
			timer.unref?.();
			abort.signal.addEventListener("abort", () => resolve(undefined), { once: true });
		});
		this.#refreshing = Promise.race([read.catch(() => undefined), stop])
			.then(response => {
				if (this.closed || abort.signal.aborted) return;
				const limits = codexLimits(response);
				if (limits.length) this.limits = limits;
				this.#lastFailure = classifyFailure({ ...signals, limits: this.limits });
			})
			.finally(() => {
				clearTimeout(timer);
				if (this.#refreshAbort === abort) this.#refreshAbort = undefined;
				this.#refreshing = undefined;
				if (!this.closed && this.busy) this.#drain(false);
			});
	}

	#notification(method: string, params: Obj): void {
		if (str(params["threadId"]) !== undefined && params["threadId"] !== this.#threadId) return;
		switch (method) {
			case "account/rateLimits/updated": {
				const limits = codexLimits(params);
				if (limits.length) this.limits = limits;
				break;
			}
			case "turn/started": {
				const id = str(obj(params["turn"])["id"]);
				if (id) this.#turnId = id;
				this.begin();
				this.emit({ type: "prompt-accepted" });
				break;
			}
			case "turn/completed": {
				const turn = obj(params["turn"]);
				const status = str(turn["status"]);
				this.#lastStatus = status === "failed" ? "failed" : status === "interrupted" ? "interrupted" : "completed";
				const turnError = obj(turn["error"]);
				const error = str(turnError["message"]);
				// The same failure usually arrived as an `error` notification already.
				if (this.#lastStatus === "failed" && error && error !== this.#lastNotice)
					this.emit({ type: "notice", level: "error", text: error });
				this.#lastError = error;
				if (this.#lastStatus === "failed") {
					this.#lastFailureSignals = {
						message: error ?? "the turn failed",
						...codexErrorInfo(turnError["codexErrorInfo"]),
					};
					this.#lastFailure = classifyFailure({ ...this.#lastFailureSignals, limits: this.limits });
				} else {
					this.#lastFailureSignals = undefined;
					this.#lastFailure = undefined;
				}
				this.#endedTurnId = str(turn["id"]);
				this.#turnId = undefined;
				this.#drain();
				break;
			}
			case "item/started": {
				const item = obj(params["item"]);
				const shown = describeItem(item);
				if (shown) this.emit({ type: "tool", id: str(item["id"]) ?? "", ...shown });
				break;
			}
			case "item/completed": {
				const item = obj(params["item"]);
				const id = str(item["id"]) ?? "";
				if (item["type"] === "agentMessage") {
					const phase = item["phase"];
					const questions = item["delivery"] === "async" ? item["questions"] : undefined;
					// Codex already includes the options in the message text.
					this.message(
						str(item["text"]) ?? "",
						asyncQuestions.check(questions) ? questions : undefined,
						phase === "commentary" || phase === "final_answer" ? phase : undefined,
					);
				} else if (item["type"] === "reasoning") {
					const summary = Array.isArray(item["summary"])
						? item["summary"].filter(s => typeof s === "string").join(" ")
						: "";
					if (summary.trim()) this.emit({ type: "reasoning", text: summary });
				} else {
					const shown = describeItem(item);
					if (!shown) break;
					this.#itemMedia(item, id);
					const { ok, detail } = itemResult(item);
					const output = item["type"] === "commandExecution" ? str(item["aggregatedOutput"]) : undefined;
					// A file change's paths may only be complete once it is done.
					const changedPaths = shown.changedPaths?.length ? { changedPaths: shown.changedPaths } : {};
					this.emit({ type: "tool-done", id, ok, detail, ...(output ? { output } : {}), ...changedPaths });
				}
				break;
			}
			case "item/commandExecution/outputDelta":
			case "item/fileChange/outputDelta": {
				const delta = str(params["delta"]);
				if (delta) this.emit({ type: "tool-output", id: str(params["itemId"]) ?? "", text: delta });
				break;
			}
			case "error": {
				const error = obj(params["error"]);
				const retry = params["willRetry"] === true;
				this.#lastNotice = str(error["message"]);
				this.emit({
					type: "notice",
					level: retry ? "warn" : "error",
					text: `${retry ? "retrying: " : ""}${str(error["message"]) ?? "error"}`,
				});
				break;
			}
			default:
				break;
		}
	}

	/** The image an `imageView` or `imageGeneration` item shows, as media of that tool call. */
	#itemMedia(item: Obj, id: string): void {
		const savedPath = str(item["savedPath"]);
		if (item["type"] === "imageView" && str(item["path"]))
			this.emit({ type: "media", media: { path: str(item["path"]) ?? "" }, toolId: id });
		else if (item["type"] === "imageGeneration" && savedPath)
			this.emit({ type: "media", media: { path: savedPath }, toolId: id });
		else if (item["type"] === "imageGeneration" && str(item["result"])) {
			const data = decodeBase64(str(item["result"]) ?? "");
			if (data) this.emit({ type: "media", media: { data, name: "generated-image" }, toolId: id });
		}
	}

	async #request(method: string, params: Obj): Promise<unknown> {
		switch (method) {
			case "item/tool/call": {
				if (
					!this.#native ||
					params["tool"] !== "pirex_execute" ||
					params["namespace"] != null ||
					params["threadId"] !== this.#threadId
				)
					throw new Error("Unexpected Codex tool call");
				const code = str(obj(params["arguments"])["code"]);
				try {
					if (code === undefined) throw new Error("Expected a string code argument");
					const { text, isError } = await this.#native.execute(code);
					return { contentItems: [{ type: "inputText", text }], success: !isError };
				} catch (error) {
					return { contentItems: [{ type: "inputText", text: errorMessage(error) }], success: false };
				}
			}
			case "item/commandExecution/requestApproval": {
				const command = oneLine(params["command"] ?? params["reason"] ?? "a command");
				const allow = await this.#approve(`run ${command}`, str(params["reason"]), "command");
				return { decision: allow ? "accept" : "decline" };
			}
			case "item/fileChange/requestApproval": {
				const allow = await this.#approve("apply a file change", str(params["reason"]), "file change");
				return { decision: allow ? "accept" : "decline" };
			}
			case "execCommandApproval":
			case "applyPatchApproval": {
				const exec = method === "execCommandApproval";
				const allow = await this.#approve(
					exec ? `run ${oneLine(params["command"])}` : "apply a patch",
					str(params["reason"]),
					exec ? "command" : "file change",
				);
				return { decision: allow ? "approved" : "denied" };
			}
			default:
				throw new Error(`Pirex does not handle ${method}`);
		}
	}

	#approve(title: string, detail: string | undefined, tool: string): Promise<boolean> {
		if (this.#options.access === "full") return Promise.resolve(true);
		return this.requestApproval({ title, detail, tool });
	}

	async interrupt(): Promise<void> {
		this.#interrupted = true;
		this.#redirecting = false;
		this.#redirectGen++;
		this.#queue = [];
		this.#refreshAbort?.abort();
		await this.#starting?.catch(() => {});
		await this.#refreshing?.catch(() => {});
		const turnId = this.#turnId;
		if (turnId !== undefined)
			await this.#rpc.request("turn/interrupt", { threadId: this.#threadId, turnId }).catch(() => {});
	}

	async close(): Promise<void> {
		this.closed = true;
		this.#refreshAbort?.abort();
		await this.#rpc.close();
	}
}

const textItem = (text: string): Obj => ({ type: "text", text, text_elements: [] });

/**
 * The `UserInput` items for a message (turn/start and turn/steer take the same): the text with a note per attachment,
 * then each image as a `localImage` (Pirex's stored copy), and each small text file's content as a text item.
 */
export function codexInput(text: string, attachments: readonly Attachment[] = []): Obj[] {
	const items: Obj[] = [textItem(textWithNotes(text, attachments))];
	for (const attachment of attachments) {
		if (attachment.kind === "image") {
			items.push({ type: "localImage", path: attachment.path });
			continue;
		}
		const content = inlineText(attachment);
		if (content !== undefined)
			items.push(
				textItem(
					`<attachment name=${JSON.stringify(attachment.name)} path=${JSON.stringify(attachment.path)}>\n${content}\n</attachment>`,
				),
			);
	}
	return items;
}

/** A separate account query doesn't open a thread or interrupt an active turn. */
export async function codexUsage(cwd: string, signal: AbortSignal): Promise<unknown> {
	const rpc = new JsonRpcProcess(codexBin(), ["app-server"], { cwd, handlers: {} });
	const stop = () => {
		void rpc.close();
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		await rpc.request("initialize", { clientInfo: CLIENT, capabilities: null });
		rpc.notify("initialized");
		return await rpc.request("account/rateLimits/read", {});
	} finally {
		signal.removeEventListener("abort", stop);
		if (!signal.aborted) stop();
	}
}
