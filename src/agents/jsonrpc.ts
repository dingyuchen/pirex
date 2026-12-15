// A small JSON-RPC peer over newline-delimited JSON on a child process's stdio, as Codex's app-server speaks it:
// requests and responses in both directions, plus notifications.
import { errorMessage, settleWithin } from "../fsutil.ts";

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

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
	let tail = "";
	try {
		for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
			const lines = chunk.split("\n");
			lines[0] = tail + lines[0];
			tail = lines.pop()!;
			for (const line of lines) onLine(line.replace(/\r$/, ""));
		}
		if (tail) onLine(tail.replace(/\r$/, ""));
	} catch {
		// Stream aborted or closed while tearing down the child process.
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
			this.#gone = Promise.resolve();
			return;
		}
		this.child = child;
		const outDone = readLines(child.stdout, line => this.#line(line));
		const errDone = readLines(child.stderr, line => {
			this.#stderrTail.push(line);
			if (this.#stderrTail.length > 5) this.#stderrTail.shift();
			this.#handlers.log?.(`stderr: ${line}`);
		});
		this.#gone = child.exited.then(async code => {
			await settleWithin([outDone, errDone], 100, false);
			const signal = child.signalCode;
			this.#exit(`${command} exited (${signal ?? `code ${code}`})${this.#tail()}`);
		});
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
		this.#write({ method, params });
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
		const hasId = typeof id === "number" || typeof id === "string";
		if (typeof method === "string" && hasId) {
			void this.#serve(id, method, message["params"]);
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
		using _term = setTimeout(() => child.kill("SIGTERM"), 1500);
		using _kill = setTimeout(() => child.kill("SIGKILL"), 4000);
		await this.#gone;
	}
}
