// A small JSON-RPC peer over newline-delimited JSON on a child process's stdio, as Codex's app-server speaks it:
// requests and responses in both directions, plus notifications.
import { errorMessage } from "../fsutil.ts";

export type JsonRpcHandlers = {
	/** A notification from the server. */
	notification?: (method: string, params: unknown) => void;
	/** A request from the server; return the result, or throw to answer with an error. */
	request?: (method: string, params: unknown) => Promise<unknown>;
	/** The process ended (or could not start). */
	exit?: (reason: string) => void;
	/** stderr lines and protocol oddities. */
	log?: (line: string) => void;
};

export class JsonRpcError extends Error {
	readonly code: number;
	readonly data: unknown;
	constructor(message: string, code: number, data?: unknown) {
		super(message);
		this.name = "JsonRpcError";
		this.code = code;
		this.data = data;
	}
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let nl: number;
			while ((nl = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) onLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
	} catch {
		// Stream aborted or closed while tearing down the child process.
	} finally {
		reader.releaseLock();
	}
}

export class JsonRpcProcess {
	readonly child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	#next = 1;
	#pending = new Map<number | string, Pending>();
	#handlers: JsonRpcHandlers;
	#exited: string | undefined;
	#stderrTail: string[] = [];
	/** Resolves once the process has ended, or could not start (then no `exit` event comes). */
	#gone: Promise<void>;
	#markGone!: () => void;
	#version: Record<string, string>;

	/** `jsonrpc2` adds `"jsonrpc": "2.0"` to every message (ACP needs it; Codex leaves it out). */
	constructor(
		command: string,
		args: readonly string[],
		{
			cwd,
			env,
			handlers,
			jsonrpc2 = false,
		}: { cwd: string; env?: NodeJS.ProcessEnv; handlers: JsonRpcHandlers; jsonrpc2?: boolean },
	) {
		this.#handlers = handlers;
		this.#gone = new Promise(resolve => (this.#markGone = resolve));
		this.#version = jsonrpc2 ? { jsonrpc: "2.0" } : {};
		let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
		try {
			child = Bun.spawn([command, ...args], {
				cwd,
				env: env ?? process.env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
		} catch (error) {
			this.#exit(`could not start ${command}: ${errorMessage(error)}`);
			this.#markGone();
			return;
		}
		this.child = child;
		const outDone = readLines(child.stdout, line => this.#line(line));
		const errDone = readLines(child.stderr, line => {
			this.#stderrTail.push(line);
			if (this.#stderrTail.length > 20) this.#stderrTail.shift();
			this.#handlers.log?.(`stderr: ${line}`);
		});
		void child.exited.then(async code => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.allSettled([outDone, errDone]),
				new Promise<void>(resolve => {
					timer = setTimeout(resolve, 100);
					timer.unref();
				}),
			]);
			clearTimeout(timer);
			const signal = child.signalCode;
			this.#exit(`${command} exited (${signal ?? `code ${code}`})${this.#tail()}`);
			this.#markGone();
		});
	}

	get exited(): string | undefined {
		return this.#exited;
	}

	#tail(): string {
		const tail = this.#stderrTail.slice(-5).join("\n").trim();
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
		if (this.#exited !== undefined || !this.child) throw new Error(`the agent process has ended: ${this.#exited}`);
		try {
			this.child.stdin.write(`${JSON.stringify({ ...this.#version, ...message })}\n`);
		} catch {}
	}

	request<T = unknown>(method: string, params: unknown): Promise<T> {
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, { resolve: value => resolve(value as T), reject, method });
			try {
				this.#write({ id, method, params });
			} catch (error) {
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	notify(method: string, params?: unknown): void {
		this.#write(params === undefined ? { method } : { method, params });
	}

	#line(line: string): void {
		if (!line.trim()) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			this.#handlers.log?.(`non-JSON line: ${line.slice(0, 200)}`);
			return;
		}
		if (!isObject(message)) return;
		const id = message["id"];
		const method = message["method"];
		if (typeof method === "string" && (typeof id === "number" || typeof id === "string")) {
			void this.#serve(id, method, message["params"]);
		} else if (typeof method === "string") {
			this.#handlers.notification?.(method, message["params"]);
		} else if (typeof id === "number" || typeof id === "string") {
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

	async #serve(id: number | string, method: string, params: unknown): Promise<void> {
		try {
			if (!this.#handlers.request) throw new JsonRpcError(`unsupported request ${method}`, -32601);
			const result = await this.#handlers.request(method, params);
			this.#write({ id, result: result ?? null });
		} catch (error) {
			const code = error instanceof JsonRpcError ? error.code : -32000;
			try {
				this.#write({ id, error: { code, message: errorMessage(error) } });
			} catch {}
		}
	}

	/** End the process: close stdin, then SIGTERM, then SIGKILL. */
	async close(): Promise<void> {
		if (this.#exited !== undefined || !this.child) return;
		const child = this.child;
		try {
			void Promise.resolve(child.stdin.end()).catch(() => {});
		} catch {}
		const term = setTimeout(() => child.kill("SIGTERM"), 1500);
		const kill = setTimeout(() => child.kill("SIGKILL"), 4000);
		try {
			await this.#gone;
		} finally {
			clearTimeout(term);
			clearTimeout(kill);
		}
	}
}
