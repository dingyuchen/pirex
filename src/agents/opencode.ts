// Each pane owns a private OpenCode v2 server. Its inline MCP configuration belongs to
// that pane alone; the CLI still owns credentials, project configuration and session storage.
import { Deferred, Fiber, Stream } from "effect";
import { readLines } from "./jsonrpc.ts";
import { OpenCode, type OpenCodeClient, type OpenCodeEvent, type ModelRef } from "@opencode/client";
import { decodeBase64, isImageMime, textWithNotes } from "../attachments.ts";
import type { Attachment } from "../domain.ts";
import { attempt, Result, Effect, fromSync, fromPromise } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import { opencodeBin } from "./binaries.ts";
import { classifyFailure } from "./failures.ts";
import { aborted, oneLine, SessionBase, type ModelChoice, type SendOptions, type StartOptions } from "./types.ts";

const modelId = (model: ModelRef) => `${model.providerID}/${model.id}`;

function serverConfig(options: StartOptions) {
	const inline = process.env["OPENCODE_CONFIG_CONTENT"];
	const config = inline ? JSON.parse(inline) : {};
	const servers = { ...config.mcp?.servers };
	for (const server of options.mcpServers ?? []) {
		servers[server.name] = {
			type: "local",
			command: [server.command, ...server.args],
			environment: server.env,
			codemode: false,
		};
	}
	return JSON.stringify({ ...config, mcp: { ...config.mcp, servers } });
}

export class OpenCodeSession extends SessionBase {
	readonly steering = "native";
	agent: string;
	sessionId = "";
	model: string | undefined;
	#effort: string | undefined;
	#models: ModelChoice[] = [];
	#client!: OpenCodeClient;
	#server?: Bun.Subprocess;
	#stop = new AbortController();
	#tools = new Map<string, string>();
	#sending?: Fiber.Fiber<void>;
	#pending = 0;
	#idle = false;
	#interrupted = false;
	#failure: ReturnType<typeof classifyFailure> | undefined;

	private constructor(
		agent: string,
		private options: StartOptions,
	) {
		super();
		this.agent = agent;
	}

	static start(agent: string, options: StartOptions) {
		return Effect.gen(function* () {
			const session = yield* fromSync(() => new OpenCodeSession(agent, options));
			return yield* session.initialize(options.signal, () => session.#init());
		});
	}

	#init() {
		return Effect.gen({ self: this }, function* () {
			const o = this.options;
			const password = crypto.randomUUID();
			const server = yield* fromSync(() =>
				Bun.spawn([opencodeBin(), "serve", "--hostname", "127.0.0.1", "--port", "0"], {
					cwd: o.cwd,
					env: {
						...process.env,
						OPENCODE_SERVER_USERNAME: "opencode",
						OPENCODE_SERVER_PASSWORD: password,
						OPENCODE_CONFIG_CONTENT: serverConfig(o),
					},
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				}),
			);
			this.#server = server;
			yield* Effect.forkDetach(
				fromPromise(() => server.exited).pipe(Effect.map(code => this.#lost(`OpenCode exited (code ${code})`))),
			);
			const address = yield* Deferred.make<string, unknown>();
			const log = (line: string) => o.log?.(`opencode: ${line}`);
			yield* Effect.forkDetach(
				readLines(server.stdout, line => {
					const url = line.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
					if (url) Deferred.doneUnsafe(address, Effect.succeed(url));
					else log(line);
				}).pipe(
					Effect.andThen(Effect.fail(new Error("OpenCode did not start; install OpenCode v2.5.1 or newer"))),
					Effect.catch(error => Deferred.fail(address, error)),
				),
			);
			yield* Effect.forkDetach(
				readLines(server.stderr, log).pipe(Effect.catch(error => Effect.sync(() => o.log?.(errorMessage(error))))),
			);
			const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(30000), ...(o.signal ? [o.signal] : [])]);
			const baseUrl = yield* Effect.raceFirst(Deferred.await(address), aborted(signal));
			const client = yield* fromSync(() =>
				OpenCode.make({
					baseUrl,
					headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
				}),
			);
			this.#client = client;
			const location = { directory: o.cwd };
			// Models can appear before pane tools. Subscribe before reading either catalog
			// so we can't miss a readiness update between the snapshot and the subscription.
			yield* Stream.fromAsyncIterable(
				client.event.subscribe({
					types: ["model.updated", "integration.updated", "provider.updated", "mcp.status.changed"],
					signal,
				}),
				e => e,
			).pipe(
				Stream.runForEachWhile(() =>
					Effect.gen({ self: this }, function* () {
						if (o.mcpServers?.length) {
							const { data } = yield* fromPromise(() => client.mcp.list({ location }, { signal }));
							const ready = yield* fromSync(() =>
								o.mcpServers!.every(({ name }) => {
									const state = data.find(server => server.name === name)?.status;
									if (!state || state.status === "pending") return false;
									if (state.status === "connected") return true;
									throw new Error(`OpenCode MCP server "${name}": ${"error" in state ? state.error : state.status}`);
								}),
							);
							if (!ready) return true;
						}
						const { data } = yield* fromPromise(() => client.model.list({ location, types: ["chat"] }, { signal }));
						if (!data.length) return true;
						this.#models = data.map(m => ({
							id: modelId(m),
							label: `${m.providerID} / ${m.name}`,
							...(m.variants.length ? { efforts: m.variants.map(v => v.id) } : {}),
						}));
						return false;
					}),
				),
			);
			if (!this.#models.length)
				return yield* Effect.fail(new Error("OpenCode returned no models; check `opencode models`"));
			const saved = o.resume
				? yield* fromPromise(() => client.session.get({ sessionID: o.resume! }, { signal }))
				: undefined;
			const fallback = saved?.model ?? (yield* fromPromise(() => client.model.default({ location }, { signal }))).data;
			const id = o.model ?? (fallback && modelId(fallback));
			if (!id) return yield* Effect.fail(new Error("Choose an OpenCode model with --agent opencode:provider/model"));
			const savedVariant = saved?.model?.variant === "default" ? undefined : saved?.model?.variant;
			const model = yield* fromSync(() =>
				this.#ref(id, o.effort ?? (saved?.model && id === modelId(saved.model) ? savedVariant : undefined)),
			);
			const session = saved ?? (yield* fromPromise(() => client.session.create({ location, model }, { signal })));
			this.sessionId = session.id;
			if (saved && (!saved.model || modelId(saved.model) !== id || savedVariant !== model.variant))
				yield* fromPromise(() => client.session.switchModel({ sessionID: session.id, model }, { signal }));
			this.model = id;
			this.#effort = model.variant;
			if (o.instructions)
				yield* fromPromise(() =>
					client.experimental.session.instructions.entry.put(
						{
							sessionID: session.id,
							key: "pirex",
							value: o.instructions!,
						},
						{ signal },
					),
				);
			const ready = yield* Deferred.make<void, unknown>();
			yield* Effect.forkDetach(
				this.#listen(() => Deferred.doneUnsafe(ready, Effect.void)).pipe(
					Effect.catch(error =>
						Effect.gen({ self: this }, function* () {
							yield* Deferred.fail(ready, error);
							this.#lost(errorMessage(error));
						}),
					),
				),
			);
			yield* Effect.raceFirst(Deferred.await(ready), aborted(signal));
		});
	}

	#ref(id: string, effort?: string): ModelRef {
		const choice = this.#models.find(m => m.id === id);
		if (!choice) throw new Error(`Unknown OpenCode model "${id}"; check opencode models`);
		if (effort && !choice.efforts?.includes(effort)) throw new Error(`Unsupported effort "${effort}" for ${id}`);
		const slash = id.indexOf("/");
		return { providerID: id.slice(0, slash), id: id.slice(slash + 1), ...(effort ? { variant: effort } : {}) };
	}

	listModels() {
		return Effect.sync(() => {
			return this.#models.map(m =>
				m.id === this.model ? { ...m, current: true, ...(this.#effort ? { effort: this.#effort } : {}) } : m,
			);
		});
	}

	setModel(id: string, effort?: string) {
		return Effect.gen({ self: this }, function* () {
			if (this.closed || this.busy) return yield* Effect.fail(new Error("OpenCode must be idle to change models"));
			yield* fromPromise(() =>
				this.#client.session.switchModel({ sessionID: this.sessionId, model: this.#ref(id, effort) }),
			);
			this.model = id;
			this.agent = `opencode:${id}`;
			this.#effort = effort;
		});
	}

	#listen(ready: () => void) {
		return Effect.gen({ self: this }, function* () {
			yield* Stream.fromAsyncIterable(this.#client.event.subscribe({ signal: this.#stop.signal }), e => e).pipe(
				Stream.runForEach(event => {
					if (event.type === "server.connected") ready();
					else if (event.type === "form.created" && event.data.form.sessionID === this.sessionId) {
						// A headless server has no form UI. Ask the agent to use conversation text instead.
						return fromPromise(() =>
							this.#client.session.form.cancel({
								sessionID: this.sessionId,
								formID: event.data.form.id,
								message: "Ask the user in your text response instead.",
							}),
						);
					} else if (event.data && "sessionID" in event.data && event.data.sessionID === this.sessionId)
						return fromSync(() => this.#event(event));
					return Effect.void;
				}),
			);
			return yield* Effect.fail(new Error("OpenCode event stream ended"));
		});
	}

	#event(event: OpenCodeEvent) {
		switch (event.type) {
			case "session.inbox.enqueued":
				// Use the event stream, not the HTTP response, to order a steer against
				// the preceding execution's completion or interruption.
				if (this.#pending) this.#pending--;
				this.#idle = false;
				this.emit({ type: "prompt-accepted" });
				break;
			case "session.execution.started":
				this.#interrupted = this.#idle = false;
				this.#failure = undefined;
				break;
			case "session.text.ended":
				this.message(event.data.text);
				break;
			case "session.reasoning.ended":
				this.emit({ type: "reasoning", text: event.data.text });
				break;
			case "session.tool.input.started":
				this.#tools.set(event.data.id, event.data.name);
				break;
			case "session.tool.called": {
				const { id, input } = event.data;
				this.emit({ type: "tool", id, name: this.#tools.get(id) ?? "tool", detail: oneLine(input) });
				break;
			}
			case "session.tool.success":
			case "session.tool.failed": {
				const { id, content } = event.data;
				this.#tools.delete(id);
				const output = content?.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
				for (const item of content ?? []) {
					if (item.type !== "file" || !isImageMime(item.mime)) continue;
					const prefix = `data:${item.mime};base64,`;
					const data = item.uri.startsWith(prefix) && decodeBase64(item.uri.slice(prefix.length));
					if (data) this.emit({ type: "media", toolId: id, media: { data, name: item.name } });
				}
				this.emit({
					type: "tool-done",
					id,
					ok: event.type === "session.tool.success",
					output: output || ("error" in event.data ? event.data.error.message : ""),
				});
				break;
			}
			case "permission.asked": {
				const { sessionID, id, action, resources, message } = event.data;
				const allowed =
					this.options.access === "full"
						? Effect.succeed(true)
						: this.requestApproval({ title: message ?? action, tool: action, detail: resources.join("\n") });
				Effect.runFork(
					allowed.pipe(
						Effect.flatMap(allow =>
							fromPromise(() =>
								this.#client.permission.reply({ sessionID, requestID: id, decision: allow ? "once" : "reject" }),
							),
						),
						Effect.catch(error => Effect.sync(() => this.#lost(errorMessage(error)))),
					),
				);
				break;
			}
			case "session.execution.failed": {
				const { message, status, type } = event.data.error;
				this.#failure = classifyFailure({ message, status, code: type });
				this.#idle = true;
				this.#finishIdle();
				break;
			}
			case "session.execution.interrupted":
			case "session.execution.succeeded":
				this.#interrupted = event.type === "session.execution.interrupted";
				this.#idle = true;
				this.#finishIdle();
				break;
		}
	}

	#finishIdle() {
		if (this.#idle && !this.#pending) this.finishTurn(this.#interrupted, this.#failure?.message, this.#failure);
	}

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions) {
		if (this.closed) throw new Error("OpenCode session closed");
		const redirect = this.busy && options?.immediate;
		if (!this.busy) {
			this.#interrupted = false;
			this.#failure = undefined;
		}
		this.begin();
		this.#idle = false;
		this.#pending++;
		const sessionID = this.sessionId;
		const previous = this.#sending;
		this.#sending = Effect.runFork(
			Effect.gen({ self: this }, function* () {
				if (previous) yield* Fiber.await(previous);
				if (this.closed) return;
				if (redirect) yield* fromPromise(() => this.#client.session.interrupt({ sessionID }));
				yield* fromPromise(() =>
					this.#client.session.prompt(
						{
							sessionID,
							text: textWithNotes(text, attachments),
							delivery: "steer",
							files: attachments.map(a => ({ uri: Bun.pathToFileURL(a.path).href, name: a.name })),
						},
						{ signal: this.#stop.signal },
					),
				);
			}).pipe(
				Effect.catch(error =>
					Effect.sync(() => {
						if (this.#pending) this.#pending--;
						this.#failure = classifyFailure({ message: errorMessage(error) });
						this.#idle = true;
						this.#finishIdle();
					}),
				),
			),
		);
	}

	interrupt() {
		return Effect.gen({ self: this }, function* () {
			if (this.#sending) yield* Fiber.await(this.#sending);
			if (this.busy) yield* fromPromise(() => this.#client.session.interrupt({ sessionID: this.sessionId }));
		});
	}

	#lost(reason: string) {
		if (this.closed) return;
		this.emit({ type: "notice", level: "error", text: reason });
		this.finish("failed", reason);
		Effect.runFork(this.close());
	}

	close() {
		return Effect.gen({ self: this }, function* () {
			if (this.closed) return;
			this.closed = true;
			this.#stop.abort();
			const server = this.#server;
			if (!server || server.exitCode !== null) return;
			const killed = attempt(() => server.kill());
			if (Result.isFailure(killed)) this.options.log?.(errorMessage(killed.failure));
			const stopped = yield* Effect.forkDetach(
				Effect.gen(function* () {
					yield* Effect.forkChild(Effect.sleep(3000).pipe(Effect.map(() => server.kill("SIGKILL"))));
					yield* fromPromise(() => server.exited);
				}),
			);
			yield* Fiber.join(stopped);
		});
	}
}
