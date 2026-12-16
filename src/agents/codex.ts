// Each pane owns a connection and thread on a shared Codex app-server.
// Codex keeps the thread (under ~/.codex), signs in with your `codex login`, and reads your config.toml; Pirex
// only starts threads and turns, steers them (`turn/steer`), interrupts them, and answers approval requests.
//
// Attachments: an image goes as a `localImage` input item (Codex reads Pirex's stored copy and sends it to the model),
// a small text file as a text item holding its content, anything else by the path in the attachment note. Images the
// agent looks at (`imageView` items) or generates (`imageGeneration`) come back as media.
import { Cause, Fiber, Semaphore } from "effect";
import { Result, Effect, fromSync } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { type Obj, list, obj, str } from "./json.ts";
import { classifyFailure, type FailureSignals } from "./failures.ts";
import { codexLimits, exhaustedReset } from "./limits.ts";
import { decodeBase64, inlineText, textWithNotes } from "../attachments.ts";
import { asyncQuestions, type Attachment } from "../domain.ts";
import { JsonRpcError, JsonRpcProcess } from "./jsonrpc.ts";
import { codexEndpoint, type CodexEndpoint } from "./codex-server.ts";
import { ThreadOwner } from "../servers/thread.ts";
import {
	aborted,
	type CodeModeSpec,
	type Failure,
	type McpServerSpec,
	oneLine,
	type SendOptions,
	SessionBase,
	type ModelChoice,
	type StartOptions,
} from "./types.ts";
import { codexBin } from "./binaries.ts";
export { codexBin };
import { VERSION } from "../version.ts";

const CLIENT = { name: "pirex", title: "Pirex", version: VERSION };
const RATE_LIMIT_READ_TIMEOUT_MS = 5_000;

/** thread/start's `config`: additional MCP servers, as config.toml's `mcp_servers` table would hold them. */
function mcpConfig(servers: readonly McpServerSpec[]): Obj {
	const table: Obj = {};
	for (const server of servers) {
		table[server.name] = {
			command: server.command,
			args: [...server.args],
			...(Object.keys(server.env).length ? { env: { ...server.env } } : {}),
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
			const paths = list(item["changes"]).flatMap(change => str(obj(change)["path"]) ?? []);
			return { name: "edit", detail: oneLine(paths.join(", ")), changedPaths: paths };
		}
		case "mcpToolCall":
			return {
				name: `${str(item["server"]) ?? "mcp"}.${str(item["tool"]) ?? "tool"}`,
				detail: oneLine(item["arguments"]),
			};
		case "dynamicToolCall":
			return {
				name: [str(item["namespace"]), str(item["tool"]) ?? "tool"].filter(Boolean).join("."),
				detail: oneLine(item["arguments"]),
			};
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
	const status = str(item["status"]);
	switch (item["type"]) {
		case "commandExecution": {
			const code = item["exitCode"];
			const ok = status === "completed" && (code === 0 || code == null);
			return { ok, detail: typeof code === "number" ? `exit ${code}` : status };
		}
		case "fileChange":
			return {
				ok: status === "completed",
				...(status ? { detail: status } : {}),
			};
		case "mcpToolCall": {
			const error = obj(item["error"]);
			const result = obj(item["result"]);
			const text = list(result["content"])
				.map(block => str(obj(block)["text"]) ?? "")
				.join("")
				.trim();
			const failed = status === "failed" || result["isError"] === true;
			return { ok: !failed, detail: oneLine(str(error["message"]) ?? text, 400) };
		}
		default:
			return { ok: status !== "failed" };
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
	#endpoint: CodexEndpoint;
	#idle?: Timer;
	#reconnect = Semaphore.makeUnsafe(1);
	#unloaded = false;
	#accepted = false;
	#threadId = "";
	#owner = new ThreadOwner("codex");
	#effort: string | undefined;
	#defaultEfforts = new Map<string, string>();
	#model: string | undefined;
	#turnId: string | undefined;
	/** The last turn `turn/completed` reported, so a late `turn/start` response cannot bring it back. */
	#endedTurnId: string | undefined;
	#starting: Fiber.Fiber<void> | undefined;
	#refreshing: Fiber.Fiber<void> | undefined;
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

	private constructor(agent: string, options: StartOptions, endpoint: CodexEndpoint) {
		super();
		this.agent = agent;
		this.#options = options;
		this.#effort = options.effort;
		this.#endpoint = endpoint;
		this.#rpc = this.#connect(endpoint);
	}

	#connect(endpoint: CodexEndpoint): JsonRpcProcess {
		const rpc = new JsonRpcProcess(endpoint, [], {
			cwd: this.#options.cwd,
			handlers: {
				notification: (method, params) => this.#notification(method, obj(params)),
				request: (method, params) => this.#request(method, obj(params)),
				exit: reason => {
					if (this.closed || this.#rpc !== rpc || this.#unloaded) return;
					this.#refreshing?.interruptUnsafe();
					this.emit({ type: "notice", level: "error", text: `Codex app-server stopped: ${reason}` });
					this.#turnId = undefined;
					this.finish("failed", reason);
				},
				log: line => this.#options.log?.(`codex: ${line}`),
			},
		});
		return rpc;
	}

	get sessionId(): string {
		return this.#threadId;
	}

	get model(): string | undefined {
		return this.#model;
	}

	static start(agent: string, options: StartOptions): Effect.Effect<CodexSession, unknown> {
		return Effect.gen(function* () {
			const endpoint = yield* options.signal
				? Effect.raceFirst(codexEndpoint(options.cwd), aborted(options.signal))
				: codexEndpoint(options.cwd);
			const session = yield* fromSync(() => new CodexSession(agent, options, endpoint));
			return yield* session.initialize(options.signal, () => session.#init());
		});
	}

	listModels(): Effect.Effect<ModelChoice[], unknown> {
		return Effect.gen({ self: this }, function* () {
			yield* this.#ensureConnected();
			const choices = new Map<string, ModelChoice>();
			const cursors = new Set<string>();
			let cursor: string | undefined;
			for (;;) {
				const page = obj(yield* this.#rpc.request("model/list", { cursor, includeHidden: false }));
				if (!Array.isArray(page["data"])) return yield* Effect.fail(new Error("Invalid Codex model list"));
				for (const row of page["data"].map(obj)) {
					const id = str(row["model"]) || str(row["id"]);
					if (!id || row["hidden"] === true) continue;
					const defaultEffort = str(row["defaultReasoningEffort"]);
					if (defaultEffort) this.#defaultEfforts.set(id, defaultEffort);
					const efforts = list(row["supportedReasoningEfforts"]).flatMap(
						item => str(obj(item)["reasoningEffort"]) || [],
					);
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
			this.#scheduleUnload();
			return [...choices.values()];
		});
	}

	setModel(id: string, effort?: string): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (this.busy || this.closed) return yield* Effect.fail(new Error("Codex is not idle"));
			this.#model = id;
			// Codex retains the last turn's effort when turn/start omits it, including across model changes.
			this.#effort = effort ?? this.#defaultEfforts.get(id);
			this.agent = "codex:" + id;
		});
	}

	#init(): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			const o = this.#options;
			const servers = o.mcpServers ?? [];
			const native = servers.find(server => server.codeMode)?.codeMode;
			this.#native = native;
			yield* this.#rpc.request("initialize", {
				clientInfo: CLIENT,
				capabilities: native ? { experimentalApi: true } : null,
			});
			yield* fromSync(() => this.#rpc.notify("initialized"));
			const policy =
				o.access === "full"
					? { approvalPolicy: "never", sandbox: "danger-full-access" }
					: { approvalPolicy: "on-request", sandbox: "workspace-write" };
			const common = {
				cwd: o.cwd,
				...policy,
				config: {
					...mcpConfig(servers.filter(server => !server.codeMode)),
					...(native?.operations ? { "features.code_mode": true } : {}),
				},
				...(o.model ? { model: o.model } : {}),
				...(o.instructions ? { developerInstructions: o.instructions } : {}),
			};
			// Codex persists dynamic tools with the thread. Resume only needs the call handler.
			const dynamicTools = native?.operations
				? [
						{
							type: "namespace",
							name: "pirex",
							description: "Pirex multi-agent orchestration tools",
							tools: native.operations.map(({ name, description, inputSchema, outputSchema }) => ({
								type: "function",
								name,
								description,
								inputSchema,
								outputSchema,
							})),
						},
					]
				: native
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
			const resume = this.#threadId || o.resume;
			if (resume) yield* fromSync(() => this.#owner.claim(resume));
			const start = this.#rpc.request("thread/start", { ...common, dynamicTools });
			const response = obj(
				yield* resume
					? this.#rpc.request("thread/resume", { threadId: resume, excludeTurns: true, ...common }).pipe(
							// A new connection can race the old connection's asynchronous unload.
							Effect.retry({
								times: 40,
								while: error =>
									error instanceof JsonRpcError && error.message.includes("is closing; retry thread/resume")
										? Effect.sleep(50).pipe(Effect.as(true))
										: Effect.succeed(false),
							}),
							// Codex doesn't persist a new thread until its first turn. Only
							// replace a lost empty thread, never an existing conversation.
							Effect.catch(error =>
								!o.resume &&
								!this.#accepted &&
								error instanceof JsonRpcError &&
								error.message.includes("no rollout found")
									? start
									: Effect.fail(error),
							),
						)
					: start,
			);
			const thread = obj(response["thread"]);
			this.#threadId = str(thread["id"]) ?? resume ?? "";
			this.#model ??= str(response["model"]) ?? o.model;
			if (!this.#threadId) return yield* Effect.fail(new Error("Codex app-server returned no thread ID"));
			yield* fromSync(() => this.#owner.claim(this.#threadId));
			this.#scheduleUnload();
		}).pipe(
			Effect.timeout("30 seconds"),
			Effect.tapError(error => this.#onTimeout(error)),
		);
	}

	// A single stuck thread is not evidence that the whole process is hung.
	// Test a fresh connection before invalidating discovery for other panes.
	#onTimeout(error: unknown) {
		if (!Cause.isTimeoutError(error)) return Effect.void;
		const endpoint = this.#endpoint;
		const probe = Effect.acquireUseRelease(
			fromSync(() => new JsonRpcProcess(endpoint, [], { cwd: this.#options.cwd, handlers: {} })),
			rpc => rpc.request("initialize", { clientInfo: CLIENT, capabilities: null }).pipe(Effect.timeout("3 seconds")),
			rpc => Effect.ignore(rpc.close()),
		);
		this.#unloaded = true;
		return probe.pipe(
			Effect.matchEffect({ onSuccess: () => Effect.void, onFailure: () => endpoint.invalidate }),
			Effect.ensuring(Effect.ignore(this.#rpc.close())),
		);
	}

	#ensureConnected(): Effect.Effect<void, unknown> {
		return this.#reconnect.withPermit(
			Effect.gen({ self: this }, function* () {
				if (this.closed) return yield* Effect.fail(new Error("the Codex session is closed"));
				if (!this.#rpc.exited && !this.#unloaded) return;
				const endpoint = yield* codexEndpoint(this.#options.cwd);
				if (this.closed) {
					return yield* Effect.fail(new Error("the Codex session is closed"));
				}
				this.#endpoint = endpoint;
				this.#rpc = yield* fromSync(() => this.#connect(endpoint));
				this.#unloaded = false;
				yield* this.#init().pipe(
					Effect.onError(() => {
						this.#unloaded = true;
						return this.#rpc.close().pipe(Effect.ignore);
					}),
				);
			}),
		);
	}

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		if (this.closed) throw new Error("the Codex session is closed");
		clearTimeout(this.#idle);
		const items = codexInput(text, attachments);
		if (this.#turnId === undefined && this.#starting === undefined && this.#refreshing === undefined) {
			this.#interrupted = false;
			this.#redirecting = false;
			this.begin();
			this.#startTurn(items);
		} else if (options?.immediate) {
			this.#queue.push(...items);
			if (this.#refreshing !== undefined) {
				this.#refreshing?.interruptUnsafe();
				return;
			}
			this.#redirecting = true;
			Effect.runFork(this.#interruptTurn(++this.#redirectGen));
		} else if (this.#turnId !== undefined) {
			const turnId = this.#turnId;
			Effect.runFork(
				this.#rpc.request("turn/steer", { threadId: this.#threadId, input: items, expectedTurnId: turnId }).pipe(
					Effect.catch(() =>
						Effect.sync(() => {
							// The turn ended before the steer arrived: run it as the next turn of this busy period, or of a new
							// one when that period is over (unless it ended interrupted: then the input goes with it).
							if (this.closed) return;
							this.#queue.push(...items);
							if (!this.busy && !this.#interrupted) this.begin();
							this.#drain();
						}),
					),
				),
			);
		} else {
			this.#queue.push(...items); // a turn is starting or limits are refreshing; it goes next
		}
	}

	#interruptTurn(redirectGen?: number): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (this.#starting) yield* Fiber.await(this.#starting);
			if (redirectGen === undefined) {
				if (this.#refreshing) yield* Fiber.await(this.#refreshing);
			} else if (this.closed || !this.#redirecting || this.#redirectGen !== redirectGen) return;
			const turnId = this.#turnId;
			if (turnId !== undefined)
				yield* Effect.ignore(this.#rpc.request("turn/interrupt", { threadId: this.#threadId, turnId }));
		});
	}

	#startTurn(items: Obj[]): void {
		// Notifications can overtake turn/start's response: the turn may have started, and even completed, already.
		let turnId: string | undefined;
		let startFailed = false;
		this.#lastFailure = undefined;
		this.#lastFailureSignals = undefined;
		this.#starting = Effect.runFork(
			this.#ensureConnected().pipe(
				Effect.andThen(() =>
					this.#rpc
						.request("turn/start", { threadId: this.#threadId, input: items, model: this.#model, effort: this.#effort })
						.pipe(
							Effect.timeout("30 seconds"),
							Effect.tapError(error => this.#onTimeout(error)),
						),
				),
				Effect.match({
					onSuccess: response => {
						turnId = str(obj(obj(response)["turn"])["id"]);
						if (turnId !== undefined && turnId !== this.#endedTurnId) this.#turnId = turnId;
					},
					onFailure: (error: unknown) => {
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
					},
				}),
			),
		);
		this.#starting.addObserver(() => {
			this.#starting = undefined;
			// turn/completed came before turn/start settled, or turn/start itself failed.
			if (startFailed || (turnId !== undefined && turnId === this.#endedTurnId)) this.#drain();
		});
	}

	/** After a turn ends: run queued input as the next turn, or end the busy period. */
	#drain(allowRefresh = true): void {
		if (this.closed || this.#turnId !== undefined || this.#starting !== undefined || this.#refreshing !== undefined)
			return;
		this.#redirecting = false;
		const queued = this.#queue;
		this.#queue = [];
		if (queued.length && !this.#interrupted) return this.#startTurn(queued);
		if (
			allowRefresh &&
			!this.#interrupted &&
			this.#lastStatus === "failed" &&
			this.#lastFailure?.kind === "usage_limit" &&
			this.#lastFailureSignals &&
			exhaustedReset(this.limits) === undefined
		) {
			this.#refreshLimits(this.#lastFailureSignals);
			return;
		}
		this.finish(this.#interrupted ? "interrupted" : this.#lastStatus, this.#lastError, this.#lastFailure);
		this.#scheduleUnload();
	}

	#scheduleUnload() {
		clearTimeout(this.#idle);
		// Keep an unpersisted thread's ID stable until its first accepted turn.
		if (!this.#accepted && !this.#options.resume) return;
		if (!this.busy && !this.closed)
			this.#idle = setTimeout(() => {
				if (!this.busy && !this.closed) {
					this.#unloaded = true;
					Effect.runFork(this.#rpc.close());
				}
			}, 5 * 60_000).unref();
	}

	/**
	 * Refresh live account rate limits before ending a usage-limit failure whose cached limits have no exhausted window
	 * (e.g. another process exhausted the quota while this thread was idle).
	 */
	#refreshLimits(signals: FailureSignals): void {
		this.#refreshing = Effect.runFork(
			this.#rpc.request("account/rateLimits/read", {}).pipe(
				Effect.timeout(RATE_LIMIT_READ_TIMEOUT_MS),
				Effect.catch(() => Effect.succeed(undefined)),
				Effect.map(response => {
					if (this.closed) return;
					const limits = codexLimits(response);
					if (limits.length) this.limits = limits;
					this.#lastFailure = classifyFailure({ ...signals, limits: this.limits });
				}),
			),
		);
		this.#refreshing.addObserver(() => {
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
				this.#accepted = true;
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
					const summary = list(item["summary"])
						.filter(s => typeof s === "string")
						.join(" ");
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
		}
	}

	/** The image an `imageView` or `imageGeneration` item shows, as media of that tool call. */
	#itemMedia(item: Obj, id: string): void {
		const generated = item["type"] === "imageGeneration";
		if (!generated && item["type"] !== "imageView") return;
		const path = str(item[generated ? "savedPath" : "path"]);
		if (path) this.emit({ type: "media", media: { path }, toolId: id });
		else if (generated) {
			const result = str(item["result"]);
			const data = result && decodeBase64(result);
			if (data) this.emit({ type: "media", media: { data, name: "generated-image" }, toolId: id });
		}
	}

	#request(method: string, params: Obj): Effect.Effect<unknown, unknown> {
		return Effect.gen({ self: this }, function* () {
			const thread = params["threadId"] ?? params["conversationId"];
			if (thread !== undefined && thread !== this.#threadId)
				return yield* Effect.fail(new Error("Unexpected Codex thread"));
			switch (method) {
				case "item/tool/call": {
					if (!this.#native || params["threadId"] !== this.#threadId)
						return yield* Effect.fail(new Error("Unexpected Codex tool call"));
					if (params["namespace"] === "pirex") {
						const operation = this.#native.operations?.find(op => op.name === params["tool"]);
						if (!operation) return yield* Effect.fail(new Error("Unknown Pirex operation"));
						return yield* operation.invoke(params["arguments"]).pipe(
							Effect.match({
								onSuccess: structuredContent => ({ structuredContent, success: true }),
								onFailure: errorMessage => ({ errorMessage, success: false }),
							}),
						);
					}
					// Older threads persist the single Psychoscript tool.
					if (params["tool"] !== "pirex_execute" || params["namespace"] != null)
						return yield* Effect.fail(new Error("Unexpected Codex tool call"));
					const code = str(obj(params["arguments"])["code"]);
					const native = this.#native;
					const result = yield* Effect.result(
						Effect.gen(function* () {
							if (code === undefined) return yield* Effect.fail(new Error("Expected a string code argument"));
							const { text, isError } = yield* native.execute(code);
							return { contentItems: [{ type: "inputText", text }], success: !isError };
						}),
					);
					return Result.getOrElse(result, error => ({
						contentItems: [{ type: "inputText", text: errorMessage(error) }],
						success: false,
					}));
				}
				case "item/commandExecution/requestApproval": {
					const command = oneLine(params["command"] ?? params["reason"] ?? "a command");
					const allow = yield* this.#approve(`run ${command}`, str(params["reason"]), "command");
					return { decision: allow ? "accept" : "decline" };
				}
				case "item/fileChange/requestApproval": {
					const allow = yield* this.#approve("apply a file change", str(params["reason"]), "file change");
					return { decision: allow ? "accept" : "decline" };
				}
				case "execCommandApproval":
				case "applyPatchApproval": {
					const exec = method === "execCommandApproval";
					const allow = yield* this.#approve(
						exec ? `run ${oneLine(params["command"])}` : "apply a patch",
						str(params["reason"]),
						exec ? "command" : "file change",
					);
					return { decision: allow ? "approved" : "denied" };
				}
				default:
					return yield* Effect.fail(new Error(`Pirex does not handle ${method}`));
			}
		});
	}

	#approve(title: string, detail: string | undefined, tool: string): Effect.Effect<boolean, unknown> {
		if (this.#options.access === "full") return Effect.succeed(true);
		return this.requestApproval({ title, detail, tool });
	}

	interrupt(): Effect.Effect<void, unknown> {
		return Effect.suspend(() => {
			this.#interrupted = true;
			this.#redirecting = false;
			this.#redirectGen++;
			this.#queue = [];
			return this.#refreshing
				? Fiber.interrupt(this.#refreshing).pipe(Effect.andThen(this.#interruptTurn()))
				: this.#interruptTurn();
		});
	}

	close(): Effect.Effect<void, unknown> {
		return Effect.gen({ self: this }, function* () {
			if (this.closed) return;
			this.closed = true;
			clearTimeout(this.#idle);
			yield* this.interrupt().pipe(Effect.timeout("2 seconds"), Effect.ignore);
			yield* this.#rpc.close().pipe(Effect.ensuring(Effect.sync(() => this.#owner.release())));
		});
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
export function codexUsage(cwd: string, signal: AbortSignal): Effect.Effect<unknown, unknown> {
	return Effect.acquireUseRelease(
		Effect.raceFirst(codexEndpoint(cwd), aborted(signal)).pipe(
			Effect.flatMap(endpoint => fromSync(() => new JsonRpcProcess(endpoint, [], { cwd, handlers: {} }))),
		),
		rpc =>
			Effect.gen(function* () {
				if (signal.aborted) return yield* Effect.fail(signal.reason);
				yield* rpc.request("initialize", { clientInfo: CLIENT, capabilities: null });
				yield* fromSync(() => rpc.notify("initialized"));
				return yield* rpc.request("account/rateLimits/read", {});
			}).pipe(Effect.raceFirst(aborted(signal))),
		rpc => Effect.ignore(rpc.close()),
	);
}
