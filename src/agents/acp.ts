// Any agent that speaks the Agent Client Protocol (https://agentclientprotocol.com): Gemini CLI, the Claude Code and
// Codex ACP adapters, and others, registered by name with `pirex agents add` (registry.ts). Pirex is the ACP client:
// it starts the agent's command, opens a session in the workspace with Pirex's MCP servers, sends prompts, shows the
// session updates, and answers permission requests. The agent signs in however it already does.
//
// ACP has no steering: input sent while the agent works is queued and sent as the next prompt of the same busy period.
//
// Attachments follow the agent's `promptCapabilities`: an image is an `image` block when the agent accepts images, a
// file an embedded `resource` (text, or a base64 blob) when it accepts embedded context, and otherwise a
// `resource_link` to Pirex's stored copy, which every ACP agent must accept. Image blocks the agent sends back, in its
// messages or in tool call content, come back as media.
import { pathToFileURL } from "node:url";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { decodeBase64, inlineText, isImageMime, readAttachment, textWithNotes } from "../attachments.js";
import type { Attachment } from "../domain.js";
import { classifyFailure } from "./failures.js";
import { JsonRpcError, JsonRpcProcess } from "./jsonrpc.js";
import { type Failure, type ModelChoice, oneLine, SessionBase, type StartOptions } from "./types.js";

/** What an ACP agent said it accepts in prompts, beyond text and resource links. */
export type AcpPromptCapabilities = { readonly image: boolean; readonly embeddedContext: boolean };

/** Largest file embedded as a base64 resource blob; larger ones go as links. */
const ACP_MAX_BLOB_BYTES = 5 * 1024 * 1024;

/** The prompt blocks for a message: its text (with a note per attachment), then a block per attachment. */
export function acpPrompt(text: string, attachments: readonly Attachment[], capabilities: AcpPromptCapabilities): ContentBlock[] {
	const prompt: ContentBlock[] = [{ type: "text", text: textWithNotes(text, attachments) }];
	for (const attachment of attachments) {
		const uri = pathToFileURL(attachment.path).href;
		const { mime, name } = attachment;
		if (attachment.kind === "image" && isImageMime(mime) && capabilities.image) {
			prompt.push({ type: "image", mimeType: mime, data: readAttachment(attachment).toString("base64"), uri });
			continue;
		}
		if (capabilities.embeddedContext) {
			const text = inlineText(attachment);
			if (text !== undefined) {
				prompt.push({ type: "resource", resource: { uri, mimeType: mime, text } });
				continue;
			}
			if (attachment.bytes <= ACP_MAX_BLOB_BYTES) {
				prompt.push({ type: "resource", resource: { uri, mimeType: mime, blob: readAttachment(attachment).toString("base64") } });
				continue;
			}
		}
		prompt.push({ type: "resource_link", uri, name, mimeType: mime, size: attachment.bytes });
	}
	return prompt;
}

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

export const PROTOCOL_VERSION = 1;

/** The text of an ACP content block, or of a tool call content item wrapping one. */
function contentText(value: unknown): string {
	const item = obj(value);
	if (item["type"] === "text") return str(item["text"]) ?? "";
	if (item["type"] === "content") return contentText(item["content"]);
	if (item["type"] === "diff") return `edited ${str(item["path"]) ?? "a file"}`;
	return "";
}

/**
 * The bytes of an ACP image block (or of an embedded image resource): undefined when `value` is not one, null when it
 * is one too large to decode.
 */
function imageBytes(value: unknown): Buffer | null | undefined {
	const block = obj(value);
	if (block["type"] === "image") return decodeBase64(str(block["data"]) ?? "") ?? null;
	const resource = obj(block["resource"]);
	if (block["type"] === "resource" && isImageMime(str(resource["mimeType"]) ?? "") && str(resource["blob"])) {
		return decodeBase64(str(resource["blob"]) ?? "") ?? null;
	}
	return undefined;
}

/**
 * The models an ACP session offers: a `select` config option of category `model` (its ID is `configId`), else the
 * older unstable `models` state, else none.
 */
export function acpModelCatalog(response: unknown): { configId?: string; models: ModelChoice[]; current?: string } {
	const r = obj(response);
	const option = (Array.isArray(r["configOptions"]) ? r["configOptions"] : []).map(obj).find((o) => o["category"] === "model" && o["type"] === "select");
	if (option) {
		const current = str(option["currentValue"]);
		const flat = (Array.isArray(option["options"]) ? option["options"] : []).map(obj).flatMap((o) => (Array.isArray(o["options"]) ? o["options"].map(obj) : [o]));
		const models = flat.flatMap((o) => {
			const id = str(o["value"]);
			return id ? [{ id, label: str(o["name"]) ?? id, ...(id === current ? { current: true } : {}) }] : [];
		});
		const configId = str(option["id"]);
		return { ...(configId ? { configId } : {}), models, ...(current ? { current } : {}) };
	}
	const legacy = obj(r["models"]);
	const current = str(legacy["currentModelId"]);
	const models = (Array.isArray(legacy["availableModels"]) ? legacy["availableModels"] : []).map(obj).flatMap((m) => {
		const id = str(m["modelId"]);
		return id ? [{ id, label: str(m["name"]) ?? id, ...(id === current ? { current: true } : {}) }] : [];
	});
	return { models, ...(current ? { current } : {}) };
}

/** ACP's "authentication required" error code. */
const AUTH_REQUIRED = -32000;

/**
 * The failure an ACP agent reported by failing `session/prompt`. ACP standardizes only "authentication required";
 * otherwise the error's data may say more (`status`/`httpStatus`/`statusCode`, `code`/`type`/`kind`,
 * `resetsAt`/`resets_at`), and its message says the rest.
 */
export function acpFailure(error: unknown): Failure {
	const message = error instanceof Error ? error.message : String(error);
	if (!(error instanceof JsonRpcError)) return classifyFailure({ message });
	const data = obj(error.data);
	const status = [data["status"], data["httpStatus"], data["statusCode"]].find((value) => typeof value === "number");
	const code = error.code === AUTH_REQUIRED ? "auth_required" : [data["code"], data["type"], data["kind"]].map(str).find(Boolean);
	const reset = [data["resetsAt"], data["resets_at"]].find((value) => typeof value === "number" || typeof value === "string");
	return classifyFailure({
		message,
		...(typeof status === "number" ? { status } : {}),
		...(code ? { code } : {}),
		...(typeof reset === "number" || typeof reset === "string" ? { resetsAt: reset } : {}),
	});
}

export class AcpSession extends SessionBase {
	/** The agent ref; becomes `provider:model` after `setModel`. */
	agent: string;
	readonly steering = "queued" as const;
	#rpc: JsonRpcProcess;
	#sessionId = "";
	#model: string | undefined;
	/** The model catalog from the last session response or config update. */
	#variants: Set<string> | undefined;
	#thought: { id: string; levels: string[]; current: string } | undefined;
	#catalog: ReturnType<typeof acpModelCatalog> = { models: [] };
	#options: StartOptions;
	/** Prompts waiting to be sent, as blocks. */
	#queue: ContentBlock[][] = [];
	#capabilities: AcpPromptCapabilities = { image: false, embeddedContext: false };
	#prompting = false;
	#promptAccepted = false;
	#interrupted = false;
	#failure: string | undefined;
	#failureKind: Failure | undefined;
	#text = "";
	#instructionsPending: boolean;
	#loading = false;
	#tools = new Map<string, { title: string; shown: number; changedPaths?: Set<string> }>();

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
		const abort = () => { void session.close(); };
		options.signal?.addEventListener("abort", abort, { once: true });
		try {
			options.signal?.throwIfAborted();
			await session.#init();
		} catch (error) {
			await session.close();
			throw error;
		} finally {
			options.signal?.removeEventListener("abort", abort);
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
		const prompt = obj(capabilities["promptCapabilities"]);
		this.#capabilities = { image: prompt["image"] === true, embeddedContext: prompt["embeddedContext"] === true };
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
		// Antigravity's thought_level lists only the current model's options.
		// Its legacy catalog includes the full set of model-effort pairs.
		const variants = obj(response["models"])["availableModels"];
		if (obj(response["_meta"])["antigravity"] && Array.isArray(variants)) {
			this.#variants = new Set(variants.flatMap(m => str(obj(m)["modelId"]) || []));
		}
		this.#setCatalog(response);
		if (o.model && o.model !== this.#model) await this.#selectModel(o.model);
		if (o.effort) await this.#setEffort(o.effort);
	}

	#setCatalog(response: unknown): void {
		const options = obj(response)["configOptions"];
		const thought = Array.isArray(options) && options.map(obj).find(o => o["category"] === "thought_level" && o["type"] === "select");
		this.#thought = undefined;
		if (thought && Array.isArray(thought["options"])) {
			const id = str(thought["id"]);
			const current = str(thought["currentValue"]);
			const levels = thought["options"].map(obj).flatMap(o => Array.isArray(o["options"]) ? o["options"].map(obj) : [o])
				.flatMap(o => str(o["value"]) || []);
			if (id && current && levels.includes(current)) this.#thought = { id, levels, current };
		}
		this.#catalog = acpModelCatalog(response);
		if (this.#catalog.current) this.#model = this.#catalog.current;
	}

	async #setEffort(value: string): Promise<void> {
		if (this.#thought?.current === value) return;
		if (!this.#thought?.levels.includes(value)) throw new Error(`Unsupported effort "${value}"`);
		const response = await this.#rpc.request("session/set_config_option", { sessionId: this.#sessionId, configId: this.#thought.id, value });
		this.#setCatalog(response);
	}

	async #selectModel(id: string): Promise<void> {
		const { configId } = this.#catalog;
		if (configId) {
			const response = await this.#rpc.request("session/set_config_option", { sessionId: this.#sessionId, configId, value: id });
			if (Array.isArray(obj(response)["configOptions"])) this.#setCatalog(response);
		} else {
			// The older, unstable model selection; agents that lack it refuse the request.
			await this.#rpc.request("session/set_model", { sessionId: this.#sessionId, modelId: id });
		}
		this.#model = id;
	}

	/** The models this agent offers (empty when it publishes no catalog), marking the current one. */
	async listModels(): Promise<ModelChoice[]> {
		const models = this.#catalog.models;
		const thought = this.#thought;
		const rows = !models.length && thought ? [{ id: "", label: this.#model || "Provider default" }] : models;
		return rows.map(({ id, label }) => {
			const current = !id || id === this.#model;
			const row: ModelChoice = { id, label, ...(current ? { current: true } : {}) };
			const levels = this.#variants && !current
				? ["minimal", "low", "medium", "high", "xhigh", "max"].filter(level => this.#variants?.has(id + "-" + level))
				: thought?.levels;
			if (!levels?.length) return row;
			const effort = thought && levels.includes(thought.current) ? thought.current : levels[0]!;
			return { ...row, efforts: levels, effort, explicitEffort: true };
		});
	}

	/** Switch the session to model `id`; refused while the agent works. On success the agent ref becomes `provider:id`. */
	async setModel(id: string, effort?: string): Promise<void> {
		if (this.closed) throw new Error(`the ${this.agent} session is closed`);
		if (this.busy || this.#prompting) throw new Error(`${this.agent} is working; change the model when it is idle`);
		const { models } = this.#catalog;
		if (models.length && !models.some((m) => m.id === id)) throw new Error(`${this.agent} has no model "${id}" (known: ${models.map((m) => m.id).join(", ")})`);
		const before = this.#model;
		if (id) await this.#selectModel(id);
		try {
			if (effort) await this.#setEffort(effort);
		} catch (error) {
			if (before && id && id !== before) await this.#selectModel(before);
			throw error;
		}
		if (id) this.agent = `${this.agent.split(":")[0]}:${id}`;
	}

	/** What this agent accepts in prompts (from `initialize`). */
	get promptCapabilities(): AcpPromptCapabilities {
		return this.#capabilities;
	}

	send(text: string, attachments: readonly Attachment[] = []): void {
		if (this.closed) throw new Error(`the ${this.agent} session is closed`);
		const prompt = acpPrompt(text, attachments, this.#capabilities);
		if (this.#prompting) {
			this.#queue.push(prompt);
			return;
		}
		this.#interrupted = false;
		this.#failure = undefined;
		this.#failureKind = undefined;
		this.begin();
		void this.#prompt(prompt);
	}

	async #prompt(blocks: ContentBlock[]): Promise<void> {
		this.#prompting = true;
		this.#promptAccepted = false;
		let prompt = blocks;
		const [first, ...rest] = blocks;
		if (this.#instructionsPending && this.#options.instructions && first?.type === "text") {
			prompt = [{ ...first, text: `<instructions>\n${this.#options.instructions}\n</instructions>\n\n${first.text}` }, ...rest];
			this.#instructionsPending = false;
		}
		try {
			const response = obj(await this.#rpc.request("session/prompt", { sessionId: this.#sessionId, prompt }));
			this.#acceptPrompt();
			const stop = str(response["stopReason"]);
			if (stop === "cancelled") this.#interrupted = true;
			else if (stop === "refusal") this.#failure = "the agent refused";
			else if (stop === "max_tokens" || stop === "max_turn_requests") this.#failure = `stopped: ${stop}`;
			if (this.#failure) this.#failureKind = { kind: "other", message: this.#failure };
		} catch (error) {
			this.#failure = error instanceof Error ? error.message : String(error);
			this.#failureKind = acpFailure(error);
			if (!this.closed) this.emit({ type: "notice", level: "error", text: this.#failure });
		}
		this.#flushText();
		this.#prompting = false;
		if (this.closed) return;
		if (this.#queue.length && !this.#interrupted) {
			void this.#prompt(this.#queue.splice(0).flat());
			return;
		}
		this.#queue = [];
		if (this.#interrupted) this.finish("interrupted");
		else if (this.#failure) this.finish("failed", this.#failure, this.#failureKind);
		else this.finish("completed");
	}

	#flushText(): void {
		if (this.#text.trim()) this.message(this.#text);
		this.#text = "";
	}

	#acceptPrompt(): void {
		if (!this.#prompting || this.#promptAccepted) return;
		this.#promptAccepted = true;
		this.emit({ type: "prompt-accepted" });
	}

	#update(params: Obj): void {
		if (this.#loading || str(params["sessionId"]) !== this.#sessionId) return;
		const update = obj(params["update"]);
		if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "plan"].includes(str(update["sessionUpdate"]) ?? "")) this.#acceptPrompt();
		switch (update["sessionUpdate"]) {
			case "agent_message_chunk": {
				const image = imageBytes(update["content"]);
				if (image === undefined) this.#text += contentText(update["content"]);
				else {
					// Keep the order: the text so far, then the image.
					this.#flushText();
					this.#media(image, undefined);
				}
				break;
			}
			case "agent_thought_chunk": {
				const thought = contentText(update["content"]).trim();
				if (thought) this.emit({ type: "reasoning", text: oneLine(thought, 400) });
				break;
			}
			case "tool_call": {
				this.#flushText();
				const id = str(update["toolCallId"]) ?? "";
				const title = str(update["title"]) ?? "tool";
				const kind = str(update["kind"]);
				const edit = kind === "edit" || kind === "delete" || kind === "move";
				this.#tools.set(id, { title, shown: 0, ...(edit ? { changedPaths: new Set<string>() } : {}) });
				this.emit({ type: "tool", id, name: oneLine(title, 100), detail: kind && kind !== "other" ? `(${kind})` : "", ...(edit ? { changedPaths: [] } : {}) });
				this.#toolProgress(id, update);
				break;
			}
			case "tool_call_update":
				this.#toolProgress(str(update["toolCallId"]) ?? "", update);
				break;
			case "config_option_update":
				this.#setCatalog(update);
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

	#media(image: Buffer | null, toolId: string | undefined): void {
		if (image) this.emit({ type: "media", media: { data: image, name: toolId === undefined ? "agent-image" : "tool-image" }, toolId });
		else this.emit({ type: "notice", level: "warn", text: `an image from ${this.agent} was too large to keep` });
	}

	#toolProgress(id: string, update: Obj): void {
		const tool = this.#tools.get(id);
		if (!tool) return;
		const content = Array.isArray(update["content"]) ? update["content"] : [];
		for (const item of content.map(obj)) {
			const path = str(item["path"]);
			if (item["type"] === "diff" && path) (tool.changedPaths ??= new Set()).add(path);
		}
		if (tool.changedPaths && Array.isArray(update["locations"])) {
			for (const location of update["locations"]) {
				const path = str(obj(location)["path"]);
				if (path) tool.changedPaths.add(path);
			}
		}
		const text = content.map(contentText).filter(Boolean).join("\n");
		if (content.length > tool.shown) {
			if (text) this.emit({ type: "tool-output", id, text: `${text}\n` });
			// Content is replaced on each update, so only items not seen before are new.
			for (const item of content.slice(tool.shown)) {
				const image = imageBytes(obj(item)["type"] === "content" ? obj(item)["content"] : undefined);
				if (image !== undefined) this.#media(image, id);
			}
			tool.shown = content.length;
		}
		const status = str(update["status"]);
		if (status === "completed" || status === "failed") {
			this.#tools.delete(id);
			// Output already shown isn't repeated as the result.
			const detail = tool.shown ? undefined : oneLine(text.split("\n")[0] ?? "", 300) || undefined;
			this.emit({ type: "tool-done", id, ok: status === "completed", detail, ...(tool.changedPaths ? { changedPaths: [...tool.changedPaths] } : {}) });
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
						tool: str(toolCall["kind"]),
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
