#!/usr/bin/env bun
// A deterministic ACP agent for Pirex's offline tests, built on the official ACP SDK (so Pirex's ACP client is checked
// against the reference implementation). Register it with `pirex agents add fake -- bun <this file>`.
//
// What it does with a prompt:
//   - Lines `delegate: TASK` or `delegate[provider=NAME,model=ID,effort=LEVEL]: TASK` (any of the three): call Pirex's
//     `delegate` tool through the MCP server Pirex gave the session, once per line, then answer `delegated N task(s)`.
//   - A message from Pirex about a child (`[Pirex] Child ...`): answer `parent saw: <first line of the child's final
//     message>`.
//   - Lines `send[to=ADDRESS]: TEXT`: call Pirex's `send_message` tool once per line, then answer `sent N message(s)`
//     followed by each tool result on its own line. `[slow:MS]` on a line by itself waits MS first.
//   - Another agent's message (`[Pirex] Message from ...`): answer `answered: <first line of the message>`; a reply
//     (`[Pirex] Reply from ...`): answer `got reply: <first line of the reply>`.
//   - Anything else is a task: report a tool call, write `pirex-fixture/<slug>.txt` in the session's cwd (appending
//     one line per prompt), and answer `done: <first line>`. `[slow:MS]` waits MS first, in steps, so a test can steer,
//     cancel, or kill it mid-task; cancellation answers with stopReason `cancelled`.
//   - Attachments: it accepts images and embedded resources (not with FAKE_ACP_PLAIN=1, which leaves it with ACP's
//     baseline of text and resource links). Every prompt's blocks are appended to `pirex-fixture/prompts.jsonl` (type,
//     MIME type, byte count, SHA-256, URI), and an answer to a prompt with attachments ends `[got: image/png, ...]`.
//     The parent forwards every attached file (`file://` URIs) with each `delegate` call.
//   - `[progress]` at the start: a tool call whose content grows over updates (`line a`, then `line a`, `line b`).
//   - `[reply-image]` in a task: the tool call's content and the answer each include a picture (an image block).
//   - `[ask]` in a task: before writing, ask the client for permission (`session/request_permission`, kind `edit`);
//     declined or cancelled, it writes nothing and answers `declined: <first line>`.
//   - `[fail:usage_limit:SECONDS]`, `[fail:auth]`, `[fail:overloaded]` in a task: fail `session/prompt` with a usage
//     limit that resets in SECONDS (HTTP status 429 and `resetsAt` in the error data), ACP's "authentication
//     required", or an overloaded provider (status 529).
//   - `[warn: TEXT]` in a task: like Antigravity, say `⚠ TEXT` after some work and end the turn normally.
//     `[warn-refused: TEXT]` says only that, on the session's first prompt; `[warn-passing: TEXT]` then does the task.
//   - Models: sessions offer a `model` config option with `fake-fast` (current at start) and `fake-smart`, set with
//     `session/set_config_option`; answers end ` [model: ID]` once a model was changed. FAKE_ACP_NO_MODELS=1 offers none.
//     Misbehaviour for rollback tests: FAKE_ACP_EXTRA_MODEL=1 also offers `fake-tiny`; FAKE_ACP_SUBSTITUTE=REQ=ACTUAL
//     selects ACTUAL when asked for REQ; FAKE_ACP_EFFORT_MOVES_MODEL=ID selects ID whenever the effort is set;
//     FAKE_ACP_MODEL_RESETS_EFFORT=1 drops the effort back to its default when the model changes.
//   - A Pirex handoff before the prompt (`[Pirex handoff ...]` ... `User message:`) is read as context: the agent acts
//     on the user message after it, and its answer ends ` [handoff]`.
// Sessions can be loaded (any ID): the agent keeps no history of its own.
import { executePirex } from "./execute.ts";
import fs from "node:fs";
import path from "node:path";
import { agent, type ContentBlock, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { encodePng } from "./png.ts";

type McpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
type Session = {
	cwd: string;
	mcpServers: McpServer[];
	cancel?: AbortController;
	prompts: number;
	model: string;
	effort?: string;
	modelChanged?: boolean;
	pendingQuestionToolId?: string | undefined;
};
const sessions = new Map<string, Session>();
let clientSupportsFormElicitation = false;

const slug = (text: string): string =>
	text
		.toLowerCase()
		.replace(/\[[^\]]*\]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40) || "task";

const stripInstructions = (text: string): string =>
	text.replace(/<instructions>[\s\S]*?<\/instructions>\s*/g, "").trim();

const plain = process.env["FAKE_ACP_PLAIN"] === "1";
const MODELS =
	process.env["FAKE_ACP_NO_MODELS"] === "1"
		? []
		: [
				{ value: "fake-fast", name: "Fake Fast" },
				{ value: "fake-smart", name: "Fake Smart" },
				...(process.env["FAKE_ACP_EXTRA_MODEL"] === "1" ? [{ value: "fake-tiny", name: "Fake Tiny" }] : []),
			];
const [substituteFrom, substituteTo] = (process.env["FAKE_ACP_SUBSTITUTE"] ?? "").split("=");
const effortMovesModel = process.env["FAKE_ACP_EFFORT_MOVES_MODEL"];
const modelResetsEffort = process.env["FAKE_ACP_MODEL_RESETS_EFFORT"] === "1";
const antigravity = process.env["FAKE_ACP_ANTIGRAVITY"] === "1";
const ignoreModel = process.env["FAKE_ACP_IGNORE_MODEL"] === "1";
/** `all`: never answer a model or effort change. `effort`: stop answering them from the first effort change on. */
let stalled = process.env["FAKE_ACP_STALL"] === "all";
const stallFromEffort = process.env["FAKE_ACP_STALL"] === "effort";
const hasEffort = Boolean(process.env["FAKE_ACP_EFFORT"]) || antigravity;
const configOptions = (session: Session) =>
	MODELS.length
		? [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select" as const,
					currentValue: session.model,
					options: MODELS,
				},
				...(hasEffort
					? [
							{
								id: "thinking",
								name: "Thinking",
								category: "thought_level",
								type: "select" as const,
								currentValue: session.effort ?? "low",
								options: ["low", "high"].map(value => ({ value, name: value })),
							},
						]
					: []),
			]
		: [];
const antigravityMeta = (session: Session) =>
	antigravity && MODELS.length
		? {
				_meta: { antigravity: true },
				models: {
					currentModelId: `${session.model}-${session.effort ?? "low"}`,
					availableModels: MODELS.flatMap(m =>
						["low", "high"].map(level => ({ modelId: `${m.value}-${level}`, name: `${m.name} (${level})` })),
					),
				},
			}
		: {};
const newSession = (cwd: string, mcpServers: unknown): Session => ({
	cwd,
	mcpServers: mcpServers as McpServer[],
	prompts: 0,
	model: MODELS[0]?.value ?? "",
});

/** A record of one prompt block, without its payload. */
type BlockRecord = {
	type: string;
	mimeType?: string;
	bytes?: number;
	sha256?: string;
	uri?: string;
	name?: string;
	text?: string;
};

function describeBlock(block: ContentBlock): BlockRecord {
	const digest = (data: Buffer) => ({
		bytes: data.length,
		sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex"),
	});
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "image":
			return {
				type: "image",
				mimeType: block.mimeType,
				...digest(Buffer.from(block.data, "base64")),
				...(block.uri ? { uri: block.uri } : {}),
			};
		case "resource": {
			const { resource } = block;
			const data = "text" in resource ? Buffer.from(resource.text, "utf8") : Buffer.from(resource.blob, "base64");
			return {
				type: "text" in resource ? "resource:text" : "resource:blob",
				uri: resource.uri,
				...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
				...digest(data),
			};
		}
		case "resource_link":
			return {
				type: "resource_link",
				uri: block.uri,
				name: block.name,
				...(block.mimeType ? { mimeType: block.mimeType } : {}),
				...(block.size ? { bytes: block.size } : {}),
			};
		default:
			return { type: block.type };
	}
}

/** The local files a prompt's blocks point at (`file://` URIs). */
const attachedFiles = (records: readonly BlockRecord[]): string[] => [
	...new Set(records.flatMap(record => (record.uri?.startsWith("file://") ? [Bun.fileURLToPath(record.uri)] : []))),
];

/** A small picture: a horizontal gradient from green to magenta. */
const replyImage = (): string =>
	encodePng(8, 4, x => [Math.round((x / 7) * 255), 200 - x * 20, Math.round((x / 7) * 255), 255]).toString("base64");

async function callTool(session: Session, name: string, args: Record<string, unknown>): Promise<string> {
	const server = session.mcpServers.find(s => s.name === "pirex");
	if (!server) return "no pirex MCP server";
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	for (const { name, value } of server.env) env[name] = value;
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
	const transport = new StdioClientTransport({ command: server.command, args: server.args, env, stderr: "ignore" });
	const client = new Client({ name: "fake-acp-agent", version: "1.0.0" });
	await client.connect(transport);
	try {
		const result = await executePirex(client, { name, arguments: args });
		const content = Array.isArray(result.content) ? result.content : [];
		const payload = JSON.parse(content[0].text);
		return payload.ok ? payload.value.message : payload.error.message;
	} finally {
		await client.close();
	}
}

const sleep = (ms: number, signal: AbortSignal): Promise<boolean> =>
	new Promise(resolve => {
		if (signal.aborted) return resolve(false);
		const timer = setTimeout(() => resolve(true), ms);
		signal.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve(false);
		});
	});

const app = agent({ name: "fake-acp-agent" })
	.onRequest(methods.agent.initialize, ({ params }) => {
		const caps = (params.clientCapabilities ?? {}) as { elicitation?: { form?: unknown } | null };
		clientSupportsFormElicitation = Boolean(caps.elicitation?.form);
		return {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: process.env["FAKE_ACP_NO_LOAD"] !== "1",
				promptCapabilities: { image: !plain, embeddedContext: !plain },
				...(antigravity ? { _meta: { antigravity: { turnUsage: true } } } : {}),
			},
			agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
		};
	})
	.onRequest(methods.agent.session.new, ({ params }) => {
		const sessionId = crypto.randomUUID();
		const session = newSession(params.cwd, params.mcpServers);
		sessions.set(sessionId, session);
		return { sessionId, configOptions: configOptions(session), ...antigravityMeta(session) };
	})
	.onRequest(methods.agent.session.load, ({ params }) => {
		const session = newSession(params.cwd, params.mcpServers);
		sessions.set(params.sessionId, session);
		return { configOptions: configOptions(session), ...antigravityMeta(session) };
	})
	.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
		if (stallFromEffort && params.configId === "thinking") stalled = true;
		if (stalled) await new Promise(() => {});
		const session = sessions.get(params.sessionId);
		if (!session) throw new Error(`unknown session ${params.sessionId}`);
		if (params.configId === "thinking") {
			session.effort = String(params.value);
			if (effortMovesModel) session.model = effortMovesModel;
			return { configOptions: configOptions(session) };
		}
		if (params.configId !== "model" || !MODELS.some(m => m.value === params.value))
			throw new Error(`bad config ${params.configId}=${String(params.value)}`);
		if (!ignoreModel) {
			const model = substituteFrom && params.value === substituteFrom ? substituteTo! : String(params.value);
			if (modelResetsEffort && model !== session.model) delete session.effort;
			session.model = model;
			session.modelChanged = true;
		}
		return { configOptions: configOptions(session) };
	})
	.onNotification(methods.agent.session.cancel, ({ params }) => {
		sessions.get(params.sessionId)?.cancel?.abort();
	})
	.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
		const session = sessions.get(params.sessionId);
		if (!session) throw new Error(`unknown session ${params.sessionId}`);
		session.prompts++;
		const full = stripInstructions(params.prompt.map(block => (block.type === "text" ? block.text : "")).join("\n"));
		const handoff = /^\[Pirex handoff[\s\S]*?\n\[End of handoff history\]\n\nUser message:\n/.exec(full);
		const text = handoff ? full.slice(handoff[0].length) : full;
		if (text === "[reject-prompt]") throw new Error("prompt rejected before work started");
		const records = params.prompt.map(describeBlock);
		fs.mkdirSync(path.join(session.cwd, "pirex-fixture"), { recursive: true });
		fs.appendFileSync(
			path.join(session.cwd, "pirex-fixture", "prompts.jsonl"),
			`${JSON.stringify({ sessionId: params.sessionId, blocks: records })}\n`,
		);
		const extras = records.filter(record => record.type !== "text");
		const got =
			(extras.length
				? ` [got: ${extras.map(record => `${record.type}${record.mimeType ? ` ${record.mimeType}` : ""}`).join(", ")}]`
				: "") +
			(session.modelChanged ? ` [model: ${session.model}]` : "") +
			(handoff ? " [handoff]" : "");
		const say = (message: string) =>
			client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } },
			});
		const sayImage = () =>
			client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "image", mimeType: "image/png", data: replyImage() },
				},
			});
		const cancel = new AbortController();
		session.cancel = cancel;

		if (session.pendingQuestionToolId) {
			const id = session.pendingQuestionToolId;
			session.pendingQuestionToolId = undefined;
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" },
			});
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" },
			});
			await say(`fallback answered: ${text}`);
			return { stopReason: "end_turn" };
		}

		if (text.startsWith("[ask-question")) {
			const fallback = text.startsWith("[ask-question-fallback]");
			const single = text.startsWith("[ask-question-single]");
			const id = `ask-${session.prompts}`;
			const rawQuestions = single
				? [
						{
							is_multi_select: false,
							question: "Which scope should be migrated?",
							options: [
								"(Recommended) Full repo (src/, scripts/, test/) — keep node:assert/strict in tests",
								"scripts/build.ts only",
							],
						},
					]
				: [
						{ is_multi_select: false, question: "Pick a fruit?", options: ["Apple", "Banana"] },
						{ is_multi_select: true, question: "Pick colors?", options: ["Red", "Blue", "Green"] },
					];
			await say("Before I proceed, a quick question.");
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: id,
					title: "Run ask_question",
					kind: "other",
					status: "in_progress",
					rawInput: { questions: rawQuestions },
				},
			});
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: id,
					title: "Run ask_question",
					kind: "other",
					status: "pending",
					rawInput: { questions: rawQuestions },
				},
			});
			if (fallback || !clientSupportsFormElicitation) {
				session.pendingQuestionToolId = id;
				const dump = rawQuestions
					.map(q => `${q.question}\n${q.options.map((opt, i) => `- [${i + 1}] ${opt}`).join("\n")}`)
					.join("\n\n");
				await say(`\n${dump}\n`);
				return { stopReason: "end_turn" };
			}
			const properties: Record<string, unknown> = {};
			rawQuestions.forEach((q, idx) => {
				const key = `q${idx + 1}`;
				if (q.is_multi_select) {
					properties[key] = {
						type: "array",
						title: q.question,
						items: { anyOf: q.options.map((opt, i) => ({ const: String(i + 1), title: opt })) },
					};
				} else {
					properties[key] = {
						type: "string",
						title: q.question,
						oneOf: q.options.map((opt, i) => ({ const: String(i + 1), title: opt })),
					};
				}
				properties[`${key}_other`] = {
					type: "string",
					title: "Other",
					description: `Optional free-form answer to: ${q.question}`,
				};
			});
			const response = (await client.request(methods.client.elicitation.create, {
				sessionId: params.sessionId,
				toolCallId: id,
				mode: "form",
				message: `The agent has ${rawQuestions.length} question${rawQuestions.length === 1 ? "" : "s"}.`,
				requestedSchema: { type: "object", properties: properties as never },
			})) as { action?: string; content?: Record<string, unknown> };
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" },
			});
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" },
			});
			if (response.action !== "accept") {
				await say(rawQuestions.map((_, i) => `A${i + 1}: User Skipped`).join("\n"));
				return { stopReason: "end_turn" };
			}
			const content = response.content ?? {};
			const lines = rawQuestions.map((q, idx) => {
				const key = `q${idx + 1}`;
				const parts: string[] = [];
				const selected = content[key];
				if (typeof selected === "string") {
					const label = q.options[Number(selected) - 1] ?? selected;
					if (label) parts.push(label);
				} else if (Array.isArray(selected)) {
					for (const item of selected) {
						const label = q.options[Number(item) - 1] ?? String(item);
						if (label) parts.push(label);
					}
				}
				const other = content[`${key}_other`];
				if (typeof other === "string" && other.trim()) parts.push(other.trim());
				return `A${idx + 1}: ${parts.length ? parts.join(", ") : "User Skipped"}`;
			});
			await say(lines.join("\n"));
			return { stopReason: "end_turn" };
		}

		if (text.startsWith("[title]")) {
			await say("Title reply: " + (await callTool(session, "set_title", { title: text.slice(7).trim() })));
			return { stopReason: "end_turn" };
		}

		if (text.startsWith("[display]")) {
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "show",
					title: "pirex_execute",
					kind: "other",
					status: "in_progress",
				},
			});
			const reply = await callTool(session, "display", { path: "plot.png", markdown: "**Build** succeeded" });
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "show",
					status: "completed",
					content: [{ type: "content", content: { type: "text", text: reply } }],
				},
			});
			await say("Here is the *result*.");
			return { stopReason: "end_turn" };
		}

		if (text.startsWith("[progress]")) {
			// A tool whose content grows: each update repeats the items before it.
			const part = (t: string) => ({ type: "content" as const, content: { type: "text" as const, text: t } });
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "run",
					title: "run tests",
					kind: "execute",
					status: "in_progress",
				},
			});
			for (const [status, content] of [
				["in_progress", [part("line a")]],
				["in_progress", [part("line a"), part("line b")]],
				["completed", [part("line a"), part("line b")]],
			] as const) {
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "run", status, content: [...content] },
				});
			}
			await say("ran");
			return { stopReason: "end_turn" };
		}

		if (text.includes("[emit-config-update]")) {
			session.model = "fake-smart";
			await client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "config_option_update",
					configOptions: configOptions(session),
				},
			});
			await say("updated");
			return { stopReason: "end_turn" };
		}

		const delegations = [...text.matchAll(/^delegate(?:\[([^\]]+)\])?:\s*(.+)$/gm)];
		if (delegations.length) {
			for (const [i, match] of delegations.entries()) {
				const id = `delegate-${i}`;
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: id,
						title: `delegate ${match[2]}`,
						kind: "other",
						status: "in_progress",
					},
				});
				const delegateArgs: Record<string, unknown> = {
					task: match[2],
					attachments: attachedFiles(records),
				};
				for (const part of (match[1] ?? "").split(",").filter(Boolean)) {
					const eq = part.indexOf("=");
					if (eq < 0) continue;
					const key = part.slice(0, eq).trim();
					const val = part.slice(eq + 1).trim();
					if ((key === "provider" || key === "model" || key === "effort") && val) {
						delegateArgs[key] = val;
					}
				}
				const reply = await callTool(session, "delegate", delegateArgs);
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: id,
						status: "completed",
						content: [{ type: "content", content: { type: "text", text: reply } }],
					},
				});
			}
			await say(`delegated ${delegations.length} task(s)${got}`);
			return { stopReason: "end_turn" };
		}
		const sends = [...text.matchAll(/^send\[to=([^\]]+)\]:\s*(.+)$/gm)];
		if (sends.length) {
			const wait = Number(/^\[slow:(\d+)\]$/m.exec(text)?.[1] ?? 0);
			for (let waited = 0; waited < wait; waited += 100)
				if (!(await sleep(100, cancel.signal))) return { stopReason: "cancelled" };
			const results: string[] = [];
			for (const [i, match] of sends.entries()) {
				const id = `send-${i}`;
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: id,
						title: `send_message ${match[1]}`,
						kind: "other",
						status: "in_progress",
					},
				});
				const reply = await callTool(session, "send_message", { to: match[1], text: match[2] });
				results.push(reply);
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: id,
						status: "completed",
						content: [{ type: "content", content: { type: "text", text: reply } }],
					},
				});
			}
			await say(`sent ${sends.length} message(s)\n${results.join("\n")}`);
			return { stopReason: "end_turn" };
		}
		const incoming = /^\[Pirex\] (Message|Reply) from [^\n]*\n(.*)/.exec(text);
		if (incoming) {
			await say(`${incoming[1] === "Message" ? "answered" : "got reply"}: ${incoming[2]}${got}`);
			return { stopReason: "end_turn" };
		}
		if (text.startsWith("[Pirex]")) {
			const final = /Its final message:\n(.*)/.exec(text)?.[1] ?? /Ended (\w+)/.exec(text)?.[0] ?? "no final message";
			await say(`parent saw: ${final}${got}`);
			return { stopReason: "end_turn" };
		}

		const fail = /\[fail:(usage_limit|auth|overloaded)(?::(\d+))?\]/.exec(text);
		if (fail?.[1] === "auth") throw RequestError.authRequired();
		const refused = text.includes("[refuse-once]") && session.prompts === 1;
		if (fail?.[1] === "usage_limit" || refused) {
			// A mid-turn limit follows an acknowledgement; a refused prompt never got that far.
			if (!refused) await say("Starting work");
			throw new RequestError(-32603, "Usage limit reached for this account", {
				status: 429,
				resetsAt: Math.floor(Date.now() / 1000) + Number(fail?.[2] ?? 60),
			});
		}
		const warn = /\[warn(-refused|-passing)?: ([^\]]+)\]/.exec(text);
		if (warn && (warn[1] !== "-refused" || session.prompts === 1)) {
			if (warn[1] !== "-refused") await say("Starting work");
			await say(`⚠ ${warn[2]}`);
			if (warn[1] !== "-passing") return { stopReason: "end_turn" };
		}
		if (fail) {
			await say("Starting work");
			throw new RequestError(-32603, "The model is overloaded", { status: 529 });
		}
		const firstLine = text.split("\n").find(line => line.trim() && !line.startsWith("Pirex restarted")) ?? text;
		const slow = Number(/\[slow:(\d+)\]/.exec(text)?.[1] ?? 0);
		const file = path.join(session.cwd, "pirex-fixture", `${slug(firstLine)}.txt`);
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "write",
				title: `write ${path.relative(session.cwd, file)}`,
				kind: "edit",
				status: "in_progress",
			},
		});
		if (text.includes("[ask]")) {
			const answer = await client.request(methods.client.session.requestPermission, {
				sessionId: params.sessionId,
				toolCall: { toolCallId: "write", title: `write ${path.relative(session.cwd, file)}`, kind: "edit" },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			if (answer.outcome.outcome !== "selected" || answer.outcome.optionId !== "allow") {
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "write", status: "failed" },
				});
				await say(`declined: ${firstLine.replace("[ask]", "").trim()}${got}`);
				return { stopReason: "end_turn" };
			}
		}
		for (let waited = 0; waited < slow; waited += 200) {
			if (!(await sleep(200, cancel.signal))) {
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "write", status: "failed" },
				});
				return { stopReason: "cancelled" };
			}
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${firstLine.trim()}\n`);
		const pictures = text.includes("[reply-image]");
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "write",
				status: "completed",
				content: [
					{ type: "content", content: { type: "text", text: `wrote ${file}` } },
					...(pictures
						? [
								{
									type: "content" as const,
									content: { type: "image" as const, mimeType: "image/png", data: replyImage() },
								},
							]
						: []),
				],
			},
		});
		await say(
			`done: ${firstLine
				.replace(/\[slow:\d+\]/g, "")
				.replace("[reply-image]", "")
				.replace("[ask]", "")
				.trim()}${got}`,
		);
		if (pictures) await sayImage();
		return { stopReason: "end_turn" };
	});

const stdout = Bun.stdout.writer();
const output = new WritableStream<Uint8Array>({
	async write(chunk) {
		stdout.write(chunk);
		await stdout.flush();
	},
});
app.connect(ndJsonStream(output, Bun.stdin.stream()));
