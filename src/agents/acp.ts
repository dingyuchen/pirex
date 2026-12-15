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
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { decodeBase64, inlineText, isImageMime, readAttachment, textWithNotes } from "../attachments.ts";
import {
	acpToolQuestions,
	buildElicitationResponse,
	isAskQuestionTool,
	isQuestionTextDump,
	parseElicitationForm,
	type ParsedElicitation,
} from "./acp/questions.ts";
import type { AsyncQuestion, Attachment } from "../domain.ts";
import { type Obj, obj, str } from "./json.ts";
import { classifyFailure } from "./failures.ts";
import { JsonRpcError, JsonRpcProcess } from "./jsonrpc.ts";
import { type Failure, type ModelChoice, oneLine, type SendOptions, SessionBase, type StartOptions } from "./types.ts";
import { VERSION } from "../version.ts";

/** What an ACP agent said it accepts in prompts, beyond text and resource links. */
export type AcpPromptCapabilities = { readonly image: boolean; readonly embeddedContext: boolean };

/** Largest file embedded as a base64 resource blob; larger ones go as links. */
const ACP_MAX_BLOB_BYTES = 5 * 1024 * 1024;

/** The prompt blocks for a message: its text (with a note per attachment), then a block per attachment. */
export function acpPrompt(
	text: string,
	attachments: readonly Attachment[],
	capabilities: AcpPromptCapabilities,
): ContentBlock[] {
	const prompt: ContentBlock[] = [{ type: "text", text: textWithNotes(text, attachments) }];
	for (const attachment of attachments) {
		const uri = Bun.pathToFileURL(attachment.path).href;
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
				prompt.push({
					type: "resource",
					resource: { uri, mimeType: mime, blob: readAttachment(attachment).toString("base64") },
				});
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

export const PROTOCOL_VERSION = 1;

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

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

function selectOption(response: unknown, category: string): Obj | undefined {
	const options = obj(response)["configOptions"];
	if (!Array.isArray(options)) return undefined;
	return options.map(obj).find(o => o["category"] === category && o["type"] === "select");
}

/** ACP select options can be individual values or groups of values. */
function selectValues(option: Obj): Obj[] {
	const options = option["options"];
	if (!Array.isArray(options)) return [];
	return options.map(obj).flatMap(o => (Array.isArray(o["options"]) ? o["options"].map(obj) : [o]));
}

/**
 * The models an ACP session offers: a `select` config option of category `model` (its ID is `configId`), else the
 * older unstable `models` state, else none.
 */
export function acpModelCatalog(response: unknown): { configId?: string; models: ModelChoice[]; current?: string } {
	function catalog(values: Obj[], idKey: "value" | "modelId", current: string | undefined, configId?: string) {
		const models: ModelChoice[] = [];
		for (const value of values) {
			const id = str(value[idKey]);
			if (id) models.push({ id, label: str(value["name"]) ?? id, ...(id === current ? { current: true } : {}) });
		}
		return { ...(configId ? { configId } : {}), models, ...(current ? { current } : {}) };
	}

	const option = selectOption(response, "model");
	if (option) return catalog(selectValues(option), "value", str(option["currentValue"]), str(option["id"]));

	const legacy = obj(obj(response)["models"]);
	const available = legacy["availableModels"];
	return catalog(Array.isArray(available) ? available.map(obj) : [], "modelId", str(legacy["currentModelId"]));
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
	const status = [data["status"], data["httpStatus"], data["statusCode"]].find(value => typeof value === "number");
	const code =
		error.code === AUTH_REQUIRED ? "auth_required" : [data["code"], data["type"], data["kind"]].map(str).find(Boolean);
	const reset = [data["resetsAt"], data["resets_at"], data["resetAt"], data["reset_at"]].find(
		value => typeof value === "number" || typeof value === "string",
	);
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
	/** Cancelling the in-flight prompt to run an immediate steering message next, without ending the busy period. */
	#redirecting = false;
	#failure: string | undefined;
	#failureKind: Failure | undefined;
	#text = "";
	#instructionsPending: boolean;
	#loading = false;
	#tools = new Map<string, { title: string; shown: number; changedPaths?: Set<string> }>();
	/** Suppressed `ask_question` tool calls, keyed by `toolCallId`, so they render via `QuestionList` instead of hanging tool rows. */
	#questionTools = new Map<string, { questions?: readonly AsyncQuestion[]; emitted: boolean }>();
	/** Pending ACP `elicitation/create` requests waiting for the user's reply. */
	#pendingElicitations: { parsed: ParsedElicitation; resolve: (response: Obj) => void }[] = [];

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
				exit: reason => {
					if (this.closed) return;
					this.#cancelElicitations();
					this.#questionTools.clear();
					this.emit({ type: "notice", level: "error", text: `${agent} stopped: ${reason}` });
					this.#queue = [];
					this.finish("failed", reason);
				},
				log: line => options.log?.(`${agent}: ${line}`),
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
		return session.initialize(options.signal, () => session.#init());
	}

	async #init(): Promise<void> {
		const o = this.#options;
		const init = obj(
			await this.#rpc.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
				clientInfo: { name: "pirex", title: "Pirex", version: VERSION },
			}),
		);
		const capabilities = obj(init["agentCapabilities"]);
		const prompt = obj(capabilities["promptCapabilities"]);
		this.#capabilities = { image: prompt["image"] === true, embeddedContext: prompt["embeddedContext"] === true };
		const mcpServers = (o.mcpServers ?? []).map(server => ({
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
				this.emit({
					type: "notice",
					level: "warn",
					text: `${this.agent} cannot reopen sessions over ACP; starting a new one`,
				});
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
		this.#log(
			`acp session ${this.#sessionId}: model=${this.#model ?? "(none)"}` +
				`${this.#thought ? ` effort=${this.#thought.current} (${this.#thought.levels.join(",")})` : ""}` +
				` catalog=${this.#catalog.models.length}`,
		);
		const resolved = this.#resolveStartupModel(o.model, o.effort);
		if (resolved.model && resolved.model !== this.#model) await this.#selectModel(resolved.model);
		if (resolved.model && resolved.model !== o.model) this.agent = `${this.agent.split(":")[0]}:${resolved.model}`;
		if (resolved.effort) await this.#setEffort(resolved.effort);
		if (resolved.model && this.#model !== resolved.model)
			throw new Error(`${this.agent} did not keep model "${resolved.model}" (active: "${this.#model ?? "(none)"}")`);
	}

	#log(line: string): void {
		this.#options.log?.(`${this.agent}: ${line}`);
	}

	#resolveStartupModel(
		model: string | undefined,
		effort: string | undefined,
	): { model: string | undefined; effort: string | undefined } {
		if (!model) return { model, effort };
		const { models } = this.#catalog;
		if (!models.length || models.some(m => m.id === model)) return { model, effort };
		// Antigravity's legacy catalog exposes `<base>-<effort>` variants; map them to base model + thought_level.
		if (this.#variants?.has(model)) {
			const sorted = [...models].sort((a, b) => b.id.length - a.id.length);
			for (const base of sorted) {
				if (!model.startsWith(`${base.id}-`)) continue;
				const suffix = model.slice(base.id.length + 1);
				if (!(EFFORT_LEVELS as readonly string[]).includes(suffix)) continue;
				if (effort && effort !== suffix) {
					throw new Error(`Conflicting effort "${effort}" for legacy model variant "${model}"`);
				}
				this.#log(`normalized legacy ACP model variant "${model}" to model=${base.id} effort=${suffix}`);
				return { model: base.id, effort: effort ?? suffix };
			}
		}
		throw new Error(`${this.agent} has no model "${model}" (known: ${models.map(m => m.id).join(", ")})`);
	}

	#setCatalog(response: unknown): void {
		const thought = selectOption(response, "thought_level");
		this.#thought = undefined;
		if (thought) {
			const id = str(thought["id"]);
			const current = str(thought["currentValue"]);
			const levels = selectValues(thought).flatMap(o => str(o["value"]) || []);
			if (id && current && levels.includes(current)) this.#thought = { id, levels, current };
		}
		this.#catalog = acpModelCatalog(response);
		if (this.#catalog.current) this.#model = this.#catalog.current;
	}

	async #setEffort(value: string): Promise<void> {
		const before = this.#thought;
		if (before?.current === value) return;
		if (!before?.levels.includes(value)) {
			const known = before?.levels.length ? ` (known: ${before.levels.join(", ")})` : "";
			throw new Error(`Unsupported effort "${value}"${known}`);
		}
		const response = await this.#rpc.request("session/set_config_option", {
			sessionId: this.#sessionId,
			configId: before.id,
			value,
		});
		if (Array.isArray(obj(response)["configOptions"])) {
			this.#setCatalog(response);
			if (this.#thought && this.#thought.current !== value) {
				this.#log(`acp effort mismatch: requested=${value}, active=${this.#thought.current}`);
				throw new Error(`${this.agent} did not switch to effort "${value}" (active: "${this.#thought.current}")`);
			}
			// A response without the option does not say it went away: keep its levels, unconfirmed.
			if (!this.#thought) {
				this.#log(`acp effort ${value}: not confirmed (no thought_level option in the response)`);
				this.#thought = { ...before, current: value };
			}
		} else {
			this.#thought = { ...before, current: value };
		}
		this.#log(`acp effort set: ${this.#thought?.current ?? value}`);
	}

	async #selectModel(id: string): Promise<void> {
		const { configId } = this.#catalog;
		if (configId) {
			const response = await this.#rpc.request("session/set_config_option", {
				sessionId: this.#sessionId,
				configId,
				value: id,
			});
			if (Array.isArray(obj(response)["configOptions"])) {
				this.#setCatalog(response);
				if (this.#catalog.current && this.#catalog.current !== id) {
					this.#log(`acp model mismatch: requested=${id}, active=${this.#catalog.current}`);
					throw new Error(`${this.agent} did not switch to model "${id}" (active: "${this.#catalog.current}")`);
				}
				if (!this.#catalog.current) this.#model = id;
			} else {
				this.#model = id;
			}
		} else {
			// The older, unstable model selection; agents that lack it refuse the request.
			await this.#rpc.request("session/set_model", { sessionId: this.#sessionId, modelId: id });
			this.#model = id;
		}
		this.#log(`acp model set: ${this.#model ?? id}`);
	}

	/** The models this agent offers (empty when it publishes no catalog), marking the current one. */
	async listModels(): Promise<ModelChoice[]> {
		const models = this.#catalog.models;
		const thought = this.#thought;
		const rows = !models.length && thought ? [{ id: "", label: this.#model || "Provider default" }] : models;
		return rows.map(({ id, label }) => {
			const current = !id || id === this.#model;
			const row: ModelChoice = { id, label, ...(current ? { current: true } : {}) };
			const levels =
				this.#variants && !current
					? EFFORT_LEVELS.filter(level => this.#variants?.has(id + "-" + level))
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
		if (models.length && !models.some(m => m.id === id))
			throw new Error(`${this.agent} has no model "${id}" (known: ${models.map(m => m.id).join(", ")})`);
		const before = { model: this.#model, effort: this.#thought?.current };
		try {
			if (id) await this.#selectModel(id);
			if (effort) await this.#setEffort(effort);
			// Setting the effort refreshes the whole catalog: it must not have moved the model.
			if (id && this.#model !== id)
				throw new Error(`${this.agent} did not keep model "${id}" (active: "${this.#model ?? "(none)"}")`);
		} catch (error) {
			// The failure is what matters; a failed rollback is logged, never thrown over it.
			await this.#restore(before).catch(rollback => this.#log(`acp rollback failed: ${String(rollback)}`));
			throw error;
		}
		if (id) this.agent = `${this.agent.split(":")[0]}:${id}`;
	}

	/** Put the model and effort back as they were before a failed `setModel`. */
	async #restore(before: { model: string | undefined; effort: string | undefined }): Promise<void> {
		if (before.model && this.#model !== before.model) await this.#selectModel(before.model);
		if (before.effort && this.#thought?.current !== before.effort && this.#thought?.levels.includes(before.effort))
			await this.#setEffort(before.effort);
	}

	/** What this agent accepts in prompts (from `initialize`). */
	get promptCapabilities(): AcpPromptCapabilities {
		return this.#capabilities;
	}

	send(text: string, attachments: readonly Attachment[] = [], options?: SendOptions): void {
		if (this.closed) throw new Error(`the ${this.agent} session is closed`);
		const elicitation = this.#pendingElicitations.shift();
		if (elicitation) {
			elicitation.resolve(buildElicitationResponse(elicitation.parsed, text));
			return;
		}
		const prompt = acpPrompt(text, attachments, this.#capabilities);
		if (this.#prompting) {
			this.#queue.push(prompt);
			if (options?.immediate) {
				this.#redirecting = true;
				this.#cancelElicitations();
				try {
					this.#rpc.notify("session/cancel", { sessionId: this.#sessionId });
				} catch {}
			}
			return;
		}
		this.#interrupted = false;
		this.#redirecting = false;
		this.begin();
		void this.#prompt(prompt);
	}

	async #prompt(blocks: ContentBlock[]): Promise<void> {
		this.#prompting = true;
		// Each prompt settles on its own outcome: a queued prompt that succeeds after a failed one ends the work well.
		this.#failure = undefined;
		this.#failureKind = undefined;
		this.#promptAccepted = false;
		let prompt = blocks;
		const [first, ...rest] = blocks;
		if (this.#instructionsPending && this.#options.instructions && first?.type === "text") {
			prompt = [
				{ ...first, text: `<instructions>\n${this.#options.instructions}\n</instructions>\n\n${first.text}` },
				...rest,
			];
			this.#instructionsPending = false;
		}
		try {
			const response = obj(await this.#rpc.request("session/prompt", { sessionId: this.#sessionId, prompt }));
			this.#acceptPrompt();
			const stop = str(response["stopReason"]);
			if (stop && stop !== "end_turn") this.#log(`acp session/prompt stopReason=${stop}`);
			if (stop === "cancelled" && !this.#redirecting) this.#interrupted = true;
			else if (stop === "refusal") this.#failure = "the agent refused";
			else if (stop === "max_tokens" || stop === "max_turn_requests") this.#failure = `stopped: ${stop}`;
			if (this.#failure) this.#failureKind = { kind: "other", message: this.#failure };
		} catch (error) {
			this.#failure = error instanceof Error ? error.message : String(error);
			this.#failureKind = acpFailure(error);
			this.#log(
				`acp session/prompt failed (${this.#failureKind.kind}${error instanceof JsonRpcError ? ` code=${error.code}` : ""}): ${this.#failure}`,
			);
			if (!this.closed && !this.#redirecting) this.emit({ type: "notice", level: "error", text: this.#failure });
		}
		this.#cancelElicitations();
		this.#flushFallbackQuestions();
		this.#flushText();
		this.#prompting = false;
		if (this.closed) return;
		if (this.#queue.length && !this.#interrupted) {
			this.#redirecting = false;
			void this.#prompt(this.#queue.splice(0).flat());
			return;
		}
		this.#redirecting = false;
		this.#queue = [];
		if (this.#interrupted) this.finish("interrupted");
		else if (this.#failure) this.finish("failed", this.#failure, this.#failureKind);
		else this.finish("completed");
	}

	#cancelElicitations(): void {
		for (const pending of this.#pendingElicitations.splice(0)) pending.resolve({ action: "cancel" });
	}

	/**
	 * For ACP agents that emit `ask_question` tool calls + a plain-text dump without `elicitation/create`, surface the
	 * structured questions as `AsyncQuestion[]` and suppress the duplicate plain-text options dump.
	 */
	#flushFallbackQuestions(): void {
		for (const entry of this.#questionTools.values()) {
			if (entry.emitted || !entry.questions?.length) continue;
			entry.emitted = true;
			const raw = this.#text.trim();
			const text =
				!raw || isQuestionTextDump(raw, entry.questions) ? entry.questions.map(q => q.title).join("\n") : raw;
			this.#text = "";
			this.message(text, entry.questions);
		}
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
		if (
			["agent_message_chunk", "agent_thought_chunk", "tool_call", "plan"].includes(str(update["sessionUpdate"]) ?? "")
		)
			this.#acceptPrompt();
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
				if (thought) this.emit({ type: "reasoning", text: thought });
				break;
			}
			case "tool_call": {
				this.#flushText();
				const id = str(update["toolCallId"]) ?? "";
				if (isAskQuestionTool(update)) {
					const status = str(update["status"]);
					if (status !== "completed" && status !== "failed") {
						const questions = acpToolQuestions(update);
						this.#questionTools.set(id, { ...(questions ? { questions } : {}), emitted: false });
					}
					break;
				}
				const title = str(update["title"]) ?? "tool";
				const kind = str(update["kind"]);
				const edit = kind === "edit" || kind === "delete" || kind === "move";
				this.#tools.set(id, { title, shown: 0, ...(edit ? { changedPaths: new Set<string>() } : {}) });
				this.emit({
					type: "tool",
					id,
					name: oneLine(title, 100),
					detail: kind && kind !== "other" ? `(${kind})` : "",
					...(edit ? { changedPaths: [] } : {}),
				});
				this.#toolProgress(id, update);
				break;
			}
			case "tool_call_update": {
				const id = str(update["toolCallId"]) ?? "";
				const questionTool = this.#questionTools.get(id);
				if (questionTool) {
					if (!questionTool.questions) {
						const parsed = acpToolQuestions(update);
						if (parsed) questionTool.questions = parsed;
					}
					const status = str(update["status"]);
					if (status === "completed" || status === "failed") this.#questionTools.delete(id);
					break;
				}
				this.#toolProgress(id, update);
				break;
			}
			case "config_option_update": {
				const prevModel = this.#model;
				const prevEffort = this.#thought?.current;
				this.#setCatalog(update);
				if (this.#model !== prevModel || this.#thought?.current !== prevEffort) {
					this.#log(
						`acp config_option_update: model=${prevModel ?? "(none)"}->${this.#model ?? "(none)"}` +
							`${prevEffort || this.#thought?.current ? ` effort=${prevEffort ?? "(none)"}->${this.#thought?.current ?? "(none)"}` : ""}`,
					);
				}
				break;
			}
			case "plan": {
				const entries = Array.isArray(update["entries"]) ? update["entries"] : [];
				const lines = entries.map(
					entry => `${str(obj(entry)["status"]) === "completed" ? "✓" : "·"} ${str(obj(entry)["content"]) ?? ""}`,
				);
				if (lines.length) this.emit({ type: "reasoning", text: `plan: ${lines.join("  ")}` });
				break;
			}
			default:
				break;
		}
	}

	#media(image: Buffer | null, toolId: string | undefined): void {
		if (image)
			this.emit({
				type: "media",
				media: { data: image, name: toolId === undefined ? "agent-image" : "tool-image" },
				toolId,
			});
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
			// Content is replaced on each update, so only items not seen before are new.
			const added = content.slice(tool.shown);
			const fresh = added.map(contentText).filter(Boolean).join("\n");
			if (fresh) this.emit({ type: "tool-output", id, text: `${fresh}\n` });
			for (const item of added) {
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
			this.emit({
				type: "tool-done",
				id,
				ok: status === "completed",
				detail,
				...(tool.changedPaths ? { changedPaths: [...tool.changedPaths] } : {}),
			});
		}
	}

	async #request(method: string, params: Obj): Promise<unknown> {
		if (method === "elicitation/create") return this.#handleElicitation(params);
		if (method !== "session/request_permission") throw new Error(`Pirex does not offer ${method}`);
		const options = (Array.isArray(params["options"]) ? params["options"] : []).map(obj);
		const pick = (kinds: string[]): string | undefined =>
			kinds
				.map(kind => options.find(option => option["kind"] === kind))
				.map(option => str(option?.["optionId"]))
				.find(Boolean);
		const allowId = pick(["allow_once", "allow_always"]);
		const rejectId = pick(["reject_once", "reject_always"]);
		const toolCall = obj(params["toolCall"]);
		const allow =
			this.#options.access === "full" ||
			(await this.requestApproval({
				title: str(toolCall["title"]) ?? "a tool call",
				tool: str(toolCall["kind"]),
			}));
		const optionId = allow ? allowId : rejectId;
		return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
	}

	async #handleElicitation(params: Obj): Promise<Obj> {
		const sessionId = str(params["sessionId"]);
		if (sessionId && sessionId !== this.#sessionId) return { action: "decline" };
		const mode = str(params["mode"]);
		if (mode && mode !== "form") throw new JsonRpcError(`Pirex does not support elicitation mode ${mode}`, -32602);
		const parsed = parseElicitationForm(params);
		if (!parsed) return { action: "decline" };
		this.#acceptPrompt();
		this.#flushText();
		const toolCallId = str(params["toolCallId"]);
		if (toolCallId) {
			const tracked = this.#questionTools.get(toolCallId);
			if (tracked) tracked.emitted = true;
		}
		const titles = parsed.questions.map(q => q.title).join("\n");
		const note = str(params["message"])?.trim();
		const text =
			note && !/^The agent has (?:\d+|a) questions?\.?$/i.test(note) && note !== titles ? `${note}\n${titles}` : titles;
		this.message(text, parsed.questions);
		if (this.closed) return { action: "cancel" };
		return new Promise<Obj>(resolve => {
			this.#pendingElicitations.push({ parsed, resolve });
		});
	}

	async interrupt(): Promise<void> {
		if (!this.#prompting) return;
		this.#interrupted = true;
		this.#redirecting = false;
		this.#queue = [];
		this.#cancelElicitations();
		try {
			this.#rpc.notify("session/cancel", { sessionId: this.#sessionId });
		} catch {}
	}

	async close(): Promise<void> {
		this.closed = true;
		this.#cancelElicitations();
		this.#questionTools.clear();
		await this.#rpc.close();
	}
}
