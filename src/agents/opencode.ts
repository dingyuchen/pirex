// Use a Pirex-specific service registration so the native TUI never inherits our MCP bridge.
import fs from "node:fs";
import path from "node:path";
import { openCodeEndpoint } from "./opencode-server.ts";
import { Deferred, Fiber, Stream } from "effect";
import {
	isFormAlreadySettledError,
	isFormNotFoundError,
	isPermissionNotFoundError,
	type ModelRef,
	OpenCode,
	type OpenCodeClient,
	type OpenCodeEvent,
} from "@opencode/client";
import { decodeBase64, isImageMime, textWithNotes } from "../attachments.ts";
import type { Attachment } from "../domain.ts";
import { attempt, Result, Effect, fromSync, fromPromise, runDetached } from "../effect.ts";
import { errorMessage, writeJsonAtomic } from "../fsutil.ts";
import { ThreadOwner } from "../servers/thread.ts";
import { classifyFailure } from "./failures.ts";
import { oneLine, SessionBase, type ModelChoice, type SendOptions, type StartOptions } from "./types.ts";

const modelId = (model: ModelRef) => `${model.providerID}/${model.id}`;

export class OpenCodeSession extends SessionBase {
	readonly steering = "native";
	agent: string;
	sessionId = "";
	model: string | undefined;
	#effort: string | undefined;
	#models: ModelChoice[] = [];
	#client!: OpenCodeClient;
	#route?: string;
	#owner = new ThreadOwner("opencode");
	#stop = new AbortController();
	#tools = new Map<string, string>();
	#sending?: Fiber.Fiber<void>;
	#pending = 0;
	#idle = false;
	/** The agent is working: an execution has started and not ended. */
	#executing = false;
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
			return yield* session.initialize(session.#init());
		});
	}

	#init() {
		return Effect.gen({ self: this }, function* () {
			const o = this.options;
			if (o.resume) yield* fromSync(() => this.#owner.claim(o.resume!));
			// Ends the requests and the subscription below when startup ends, however it does.
			const signal = yield* Effect.abortSignal;
			const { url, headers, routes } = yield* openCodeEndpoint();
			const client = OpenCode.make({ baseUrl: url, headers });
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
			yield* fromSync(() => this.#owner.claim(session.id));
			const pane = o.mcpServers?.find(server => server.pane)?.pane;
			if (pane)
				yield* fromSync(() => {
					if (!/^ses_[\w-]+$/.test(session.id)) throw new Error("Invalid OpenCode session ID");
					const file = path.join(routes, session.id);
					writeJsonAtomic(file, { ...pane, token: this.#owner.token });
					this.#route = file;
				});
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
			yield* Deferred.await(ready);
		}).pipe(Effect.scoped, Effect.timeout("30 seconds"));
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
			yield* fromPromise(signal =>
				this.#client.session.switchModel({ sessionID: this.sessionId, model: this.#ref(id, effort) }, { signal }),
			).pipe(Effect.timeout("30 seconds"));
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
						).pipe(Effect.catch(error => this.#answerFailed(error)));
					} else if (event.data && "sessionID" in event.data && event.data.sessionID === this.sessionId)
						return fromSync(() => this.#event(event));
					return Effect.void;
				}),
			);
			return yield* Effect.fail(new Error("OpenCode event stream ended"));
		});
	}

	/** An answer OpenCode did not take. It needs none if something else, such as an interrupt, settled the request. */
	#answerFailed(error: unknown) {
		return Effect.sync(() => {
			const settled =
				isPermissionNotFoundError(error) || isFormNotFoundError(error) || isFormAlreadySettledError(error);
			if (this.closed || settled) this.options.log?.(errorMessage(error));
			else
				this.emit({ type: "notice", level: "warn", text: `OpenCode did not take an answer: ${errorMessage(error)}` });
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
				this.#executing = true;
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
				runDetached(
					allowed.pipe(
						Effect.flatMap(allow =>
							fromPromise(() =>
								this.#client.permission.reply({ sessionID, requestID: id, decision: allow ? "once" : "reject" }),
							),
						),
						Effect.catch(error => this.#answerFailed(error)),
					),
				);
				break;
			}
			case "session.execution.failed": {
				const { message, status, type } = event.data.error;
				this.#failure = classifyFailure({ message, status, code: type });
				this.#executing = false;
				this.#idle = true;
				this.#finishIdle();
				break;
			}
			case "session.execution.interrupted":
			case "session.execution.succeeded":
				this.#interrupted = event.type === "session.execution.interrupted";
				this.#executing = false;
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
						// Closing aborts the request. The session stays busy so that close() interrupts the server.
						if (this.closed) return;
						if (this.#pending) this.#pending--;
						const message = errorMessage(error);
						if (this.#executing) {
							// Only this steer is lost: the execution's own end settles the busy period.
							this.emit({ type: "notice", level: "error", text: `OpenCode refused the message: ${message}` });
							return;
						}
						this.#failure = classifyFailure({ message });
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
		runDetached(this.close(), error => this.options.log?.(`close failed: ${errorMessage(error)}`));
	}

	close(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.closed) return;
			this.closed = true;
			this.#stop.abort();
			if (this.busy)
				yield* this.interrupt().pipe(
					Effect.timeout("2 seconds"),
					Effect.catch(error => Effect.sync(() => this.options.log?.(errorMessage(error)))),
				);
			const file = this.#route;
			if (file) {
				const removed = attempt(() => fs.rmSync(file, { force: true }));
				if (Result.isFailure(removed)) this.options.log?.(errorMessage(removed.failure));
			}
			this.#owner.release();
		});
	}
}
