// A small JSON-RPC peer over a child process's stdio or a shared server's Unix WebSocket:
// requests and responses in both directions, plus notifications.
import net from "node:net";
import { Fiber, Stream } from "effect";
// Bun replaces the bare "ws" import with a client that lacks ws+unix support.
import WebSocket from "pirex-ws";
import { attempt, Result, Effect, fromSync, fromPromise, runDetached } from "@/effect.ts";
import { commandArgv, errorMessage, settleWithin } from "@/fsutil.ts";

export type JsonRpcHandlers = {
	/** A notification from the server. */
	notification?: (method: string, params: unknown) => void;
	/** A request from the server; fail the effect to answer with an error. */
	request?: (method: string, params: unknown) => Effect.Effect<unknown, unknown>;
	/** The process ended (or could not start). */
	exit?: (reason: string) => void;
	/** stderr lines and protocol oddities. */
	log?: (line: string) => void;
};

export class JsonRpcError extends Error {
	constructor(
		message: string,
		readonly code: number,
		readonly data: unknown = undefined,
	) {
		super(message);
		this.name = "JsonRpcError";
	}
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
	return Stream.fromReadableStream({ evaluate: () => stream, onError: e => e }).pipe(
		Stream.decodeText(),
		Stream.splitLines,
		Stream.runForEach(line => fromSync(() => onLine(line))),
	);
}

export class JsonRpcProcess {
	readonly child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	#next = 1;
	#pending = new Map<number | string, Pending>();
	#handlers: JsonRpcHandlers;
	#exited: string | undefined;
	#stderrTail: string[] = [];
	/** Resolves once the process has ended, or could not start (then no `exit` event comes). */
	#gone?: Fiber.Fiber<void>;
	#closing?: Fiber.Fiber<void>;
	#version: Record<string, string>;
	#socket?: WebSocket;

	/** `jsonrpc2` adds `"jsonrpc": "2.0"` to every message (ACP needs it; Codex leaves it out). */
	constructor(
		command: string | { socketPath: string },
		args: readonly string[],
		{
			cwd,
			env,
			handlers,
			jsonrpc2 = false,
		}: {
			cwd: string;
			env?: NodeJS.ProcessEnv;
			handlers: JsonRpcHandlers;
			jsonrpc2?: boolean;
		},
	) {
		this.#handlers = handlers;
		this.#version = jsonrpc2 ? { jsonrpc: "2.0" } : {};
		if (typeof command !== "string") {
			const { socketPath } = command;
			// A Windows path cannot be part of a ws+unix URL: its drive letter reads as the start of the request path.
			const socket =
				process.platform === "win32"
					? new WebSocket("ws://localhost/", {
							handshakeTimeout: 5000,
							createConnection: () => net.connect(socketPath),
						})
					: new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 5000 });
			this.#socket = socket;
			socket.on("message", data => this.#line(data.toString()));
			socket.on("error", error => this.#exit(error.message));
			socket.on("close", code => this.#exit(`socket closed (${code})`));
			return;
		}
		const spawned = attempt(() =>
			Bun.spawn(commandArgv(command, args), {
				cwd,
				env: env ?? process.env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
		if (Result.isFailure(spawned)) {
			this.#exit(`could not start ${command}: ${errorMessage(spawned.failure)}`);
			return;
		}
		const child = spawned.success;
		this.child = child;
		const outDone = readLines(child.stdout, line => this.#line(line));
		const errDone = readLines(child.stderr, line => {
			this.#stderrTail.push(line);
			if (this.#stderrTail.length > 5) this.#stderrTail.shift();
			this.#handlers.log?.(`stderr: ${line}`);
		});
		this.#gone = Effect.runFork(
			Effect.gen({ self: this }, function* () {
				const readers = yield* Effect.forkChild(
					Effect.all([outDone, errDone], { concurrency: "unbounded", mode: "result" }),
				);
				const code = yield* Effect.promise(() => child.exited);
				yield* settleWithin([Fiber.await(readers)], 100, false);
				const signal = child.signalCode;
				this.#exit(`${command} exited (${signal ?? `code ${code}`})${this.#tail()}`);
			}),
		);
	}

	get exited(): string | undefined {
		return this.#exited;
	}

	#tail(): string {
		const tail = this.#stderrTail.join("\n").trim();
		return tail ? `: ${tail}` : "";
	}

	#exit(reason: string): void {
		if (this.#exited !== undefined) return;
		this.#exited = reason;
		for (const pending of this.#pending.values()) pending.reject(new Error(`${pending.method}: ${reason}`));
		this.#pending.clear();
		this.#handlers.exit?.(reason);
	}

	#write(message: Record<string, unknown>): void {
		if (this.#socket && !this.#exited) {
			const socket = this.#socket;
			const text = JSON.stringify({ ...this.#version, ...message });
			if (socket.readyState === WebSocket.CONNECTING) socket.once("open", () => socket.send(text));
			else socket.send(text);
			return;
		}
		if (this.#exited !== undefined || !this.child) throw new Error(`the agent process has ended: ${this.#exited}`);
		const child = this.child;
		attempt(() => child.stdin.write(`${JSON.stringify({ ...this.#version, ...message })}\n`));
	}

	request<T = unknown>(method: string, params: unknown): Effect.Effect<T, unknown> {
		return Effect.callback<T, unknown>(resume => {
			const id = this.#next++;
			const reject = (error: Error) => resume(Effect.fail(error));
			this.#pending.set(id, { resolve: value => resume(Effect.succeed(value as T)), reject, method });
			const sent = attempt(() => this.#write({ id, method, params }));
			if (Result.isFailure(sent)) {
				const error = sent.failure;
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
			return Effect.sync(() => {
				this.#pending.delete(id);
			});
		});
	}

	notify(method: string, params?: unknown): void {
		this.#write({ method, params });
	}

	#line(line: string): void {
		if (!line.trim()) return;
		const parsed = attempt<unknown>(() => JSON.parse(line));
		if (Result.isFailure(parsed)) {
			this.#handlers.log?.(`non-JSON line: ${line.slice(0, 200)}`);
			return;
		}
		const message = parsed.success;
		if (!isObject(message)) return;
		const id = message["id"];
		const method = message["method"];
		const hasId = typeof id === "number" || typeof id === "string";
		if (typeof method === "string" && hasId) {
			runDetached(this.#serve(id, method, message["params"]), error =>
				this.#handlers.log?.(`answering ${method} failed: ${errorMessage(error)}`),
			);
		} else if (typeof method === "string") {
			this.#handlers.notification?.(method, message["params"]);
		} else if (hasId) {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			const error = message["error"];
			if (isObject(error)) {
				const code = typeof error["code"] === "number" ? error["code"] : -32000;
				pending.reject(
					new JsonRpcError(`${pending.method}: ${String(error["message"] ?? "error")}`, code, error["data"]),
				);
			} else pending.resolve(message["result"]);
		}
	}

	#serve(id: number | string, method: string, params: unknown) {
		return Effect.gen({ self: this }, function* () {
			if (!this.#handlers.request) return yield* Effect.fail(new JsonRpcError(`unsupported request ${method}`, -32601));
			const result = yield* this.#handlers.request(method, params);
			yield* fromSync(() => this.#write({ id, result: result ?? null }));
		}).pipe(
			Effect.catch(error =>
				Effect.sync(() => {
					const code = error instanceof JsonRpcError ? error.code : -32000;
					attempt(() => this.#write({ id, error: { code, message: errorMessage(error) } }));
				}),
			),
		);
	}

	/** End the process: close stdin, then SIGTERM, then SIGKILL. */
	close(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.#socket) {
				this.#socket.terminate();
				this.#exit("connection closed");
				return;
			}
			const child = this.child,
				gone = this.#gone;
			if (!child || !gone || this.#exited !== undefined) return;
			// Shutdown must continue even if the caller stops waiting for us.
			this.#closing ??= yield* Effect.forkDetach(
				Effect.gen(function* () {
					yield* Effect.forkChild(Effect.ignore(fromPromise(() => Promise.resolve(child.stdin.end()))), {
						startImmediately: true,
					});
					yield* Effect.forkChild(Effect.sleep(1500).pipe(Effect.map(() => child.kill("SIGTERM"))));
					yield* Effect.forkChild(Effect.sleep(4000).pipe(Effect.map(() => child.kill("SIGKILL"))));
					yield* Fiber.join(gone);
				}),
			);
			yield* Fiber.join(this.#closing);
		});
	}
}
