// Any agent that speaks the Agent Client Protocol (https://agentclientprotocol.com): Gemini CLI, the Claude Code and
// Codex ACP adapters, and others, registered by name with `pirex agents add` (registry.ts). Pirex is the ACP client:
// it starts the agent's command, opens a session in the workspace with Pirex's MCP servers, sends prompts, shows the
// session updates, and answers permission requests. The agent signs in however it already does.
//
// ACP has no steering: input sent while the agent works is queued and sent as the next prompt of the same busy period.
import { JsonRpcProcess } from "./jsonrpc.js";
import { oneLine, SessionBase, type StartOptions } from "./types.js";

/** How to start a registered ACP agent. */
export type AcpCommand = {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
};

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const obj = (value: unknown): Obj => (isObj(value) ? value : {});
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const PROTOCOL_VERSION = 1;

/** The text of an ACP content block, or of a tool call content item wrapping one. */
function contentText(value: unknown): string {
	const item = obj(value);
	if (item["type"] === "text") return str(item["text"]) ?? "";
	if (item["type"] === "content") return contentText(item["content"]);
	if (item["type"] === "diff") return `edited ${str(item["path"]) ?? "a file"}`;
	return "";
}

export class AcpSession extends SessionBase {
	readonly agent: string;
	readonly steering = "queued" as const;
	#rpc: JsonRpcProcess;
	#sessionId = "";
	#model: string | undefined;
	#options: StartOptions;
	#queue: string[] = [];
	#prompting = false;
	#interrupted = false;
	#failure: string | undefined;
	#text = "";
	#instructionsPending: boolean;
	#loading = false;
	#tools = new Map<string, { title: string; shown: number }>();

	private constructor(agent: string, command: AcpCommand, options: StartOptions) {
		super();
		this.agent = agent;
		this.#options = options;
		this.#instructionsPending = Boolean(options.instructions) && !options.resume;
		this.#rpc = new JsonRpcProcess(command.command, command.args, {
			cwd: options.cwd,
			env: { ...process.env, ...command.env },
			jsonrpc2: true,
			handlers: {
				notification: (method, params) => {
					if (method === "session/update") this.#update(obj(params));
				},
				request: (method, params) => this.#request(method, obj(params)),
				exit: (reason) => {
					if (this.closed) return;
					this.emit({ type: "notice", level: "error", text: `${agent} stopped: ${reason}` });
					this.#queue = [];
					this.finish("failed", reason);
				},
				log: (line) => options.log?.(`${agent}: ${line}`),
			},
		});
	}

	get sessionId(): string {
		return this.#sessionId;
	}

	get model(): string | undefined {
		return this.#model;
	}

	static async start(agent: string, command: AcpCommand, options: StartOptions): Promise<AcpSession> {
		const session = new AcpSession(agent, command, options);
		try {
			await session.#init();
		} catch (error) {
			await session.close();
			throw error;
		}
		return session;
	}

	async #init(): Promise<void> {
		const o = this.#options;
		const init = obj(
			await this.#rpc.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: "pirex", title: "Pirex", version: "0.2.0" },
			}),
		);
		const capabilities = obj(init["agentCapabilities"]);
		const mcpServers = (o.mcpServers ?? []).map((server) => ({
			name: server.name,
			command: server.command,
			args: [...server.args],
			env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
		}));
		let response: Obj | undefined;
		if (o.resume && capabilities["loadSession"] === true) {
			// The agent replays the conversation as session updates while it loads; that history isn't new work.
			this.#loading = true;
			try {
				response = obj(await this.#rpc.request("session/load", { sessionId: o.resume, cwd: o.cwd, mcpServers }));
				this.#sessionId = o.resume;
			} finally {
				this.#loading = false;
			}
		} else {
			if (o.resume) {
				this.emit({ type: "notice", level: "warn", text: `${this.agent} cannot reopen sessions over ACP; starting a new one` });
				this.#instructionsPending = Boolean(o.instructions);
			}
			response = obj(await this.#rpc.request("session/new", { cwd: o.cwd, mcpServers }));
			this.#sessionId = str(response["sessionId"]) ?? "";
		}
		if (!this.#sessionId) throw new Error(`${this.agent} returned no session ID`);
		this.#model = str(obj(response["models"])["currentModelId"]);
		if (o.model && o.model !== this.#model) {
			// Model selection is an unstable part of ACP; agents that lack it refuse the request.
			await this.#rpc.request("session/set_model", { sessionId: this.#sessionId, modelId: o.model });
			this.#model = o.model;
		}
	}

	send(text: string): void {
		if (this.closed) throw new Error(`the ${this.agent} session is closed`);
		if (this.#prompting) {
			this.#queue.push(text);
			return;
		}
		this.#interrupted = false;
		this.#failure = undefined;
		this.begin();
		void this.#prompt(text);
	}

	async #prompt(text: string): Promise<void> {
		this.#prompting = true;
		let body = text;
		if (this.#instructionsPending && this.#options.instructions) {
			body = `<instructions>\n${this.#options.instructions}\n</instructions>\n\n${text}`;
			this.#instructionsPending = false;
		}
		try {
			const response = obj(
				await this.#rpc.request("session/prompt", { sessionId: this.#sessionId, prompt: [{ type: "text", text: body }] }),
			);
			const stop = str(response["stopReason"]);
			if (stop === "cancelled") this.#interrupted = true;
			else if (stop === "refusal") this.#failure = "the agent refused";
			else if (stop === "max_tokens" || stop === "max_turn_requests") this.#failure = `stopped: ${stop}`;
		} catch (error) {
			this.#failure = error instanceof Error ? error.message : String(error);
			if (!this.closed) this.emit({ type: "notice", level: "error", text: this.#failure });
		}
		this.#flushText();
		this.#prompting = false;
		if (this.closed) return;
		if (this.#queue.length && !this.#interrupted) {
			void this.#prompt(this.#queue.splice(0).join("\n\n"));
			return;
		}
		this.#queue = [];
		if (this.#interrupted) this.finish("interrupted");
		else if (this.#failure) this.finish("failed", this.#failure);
		else this.finish("completed");
	}

	#flushText(): void {
		if (this.#text.trim()) this.message(this.#text);
		this.#text = "";
	}

	#update(params: Obj): void {
		if (this.#loading || str(params["sessionId"]) !== this.#sessionId) return;
		const update = obj(params["update"]);
		switch (update["sessionUpdate"]) {
			case "agent_message_chunk":
				this.#text += contentText(update["content"]);
				break;
			case "agent_thought_chunk": {
				const thought = contentText(update["content"]).trim();
				if (thought) this.emit({ type: "reasoning", text: oneLine(thought, 400) });
				break;
			}
			case "tool_call": {
				this.#flushText();
				const id = str(update["toolCallId"]) ?? "";
				const title = str(update["title"]) ?? "tool";
				this.#tools.set(id, { title, shown: 0 });
				const kind = str(update["kind"]);
				this.emit({ type: "tool", id, name: oneLine(title, 100), detail: kind && kind !== "other" ? `(${kind})` : "" });
				this.#toolProgress(id, update);
				break;
			}
			case "tool_call_update":
				this.#toolProgress(str(update["toolCallId"]) ?? "", update);
				break;
			case "plan": {
				const entries = Array.isArray(update["entries"]) ? update["entries"] : [];
				const lines = entries.map((entry) => `${str(obj(entry)["status"]) === "completed" ? "✓" : "·"} ${str(obj(entry)["content"]) ?? ""}`);
				if (lines.length) this.emit({ type: "reasoning", text: `plan: ${lines.join("  ")}` });
				break;
			}
			default:
				break;
		}
	}

	#toolProgress(id: string, update: Obj): void {
		const tool = this.#tools.get(id);
		if (!tool) return;
		const content = Array.isArray(update["content"]) ? update["content"] : [];
		const text = content.map(contentText).filter(Boolean).join("\n");
		if (text && content.length > tool.shown) {
			this.emit({ type: "tool-output", id, text: `${text}\n` });
			tool.shown = content.length;
		}
		const status = str(update["status"]);
		if (status === "completed" || status === "failed") {
			this.#tools.delete(id);
			// Output already shown isn't repeated as the result.
			const detail = tool.shown ? undefined : oneLine(text.split("\n")[0] ?? "", 300) || undefined;
			this.emit({ type: "tool-done", id, ok: status === "completed", detail });
		}
	}

	async #request(method: string, params: Obj): Promise<unknown> {
		if (method !== "session/request_permission") throw new Error(`Pirex does not offer ${method}`);
		const options = (Array.isArray(params["options"]) ? params["options"] : []).map(obj);
		const pick = (kinds: string[]): string | undefined =>
			kinds.map((kind) => options.find((option) => option["kind"] === kind)).map((option) => str(option?.["optionId"])).find(Boolean);
		const allowId = pick(["allow_once", "allow_always"]);
		const rejectId = pick(["reject_once", "reject_always"]);
		const toolCall = obj(params["toolCall"]);
		let allow = true;
		if (this.#options.access !== "full") {
			allow = await new Promise<boolean>((resolve) => {
				let answered = false;
				this.emit({
					type: "approval",
					request: {
						title: str(toolCall["title"]) ?? "a tool call",
						respond: (value) => {
							if (answered) return;
							answered = true;
							resolve(value);
						},
					},
				});
			});
		}
		const optionId = allow ? allowId : rejectId;
		return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
	}

	async interrupt(): Promise<void> {
		if (!this.#prompting) return;
		this.#interrupted = true;
		this.#queue = [];
		try {
			this.#rpc.notify("session/cancel", { sessionId: this.#sessionId });
		} catch {}
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.#rpc.close();
	}
}
