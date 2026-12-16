// A local stand-in for the Anthropic Messages API, enough for the real Claude Code (through the Claude Agent SDK) to
// complete turns offline with a throwaway config directory and a dummy key. Every request body is recorded, so a test
// can check the exact content blocks Claude Code sent.
//
// Answers: when the last user message asks `[read-image PATH]` and holds no tool result yet, a `Read` tool call for
// PATH (Claude Code then sends the image back as a tool result); otherwise a text that lists the block types of the
// last user message: `fake claude saw: text,image,document`. `[slow:MS]` in the last user message delays the answer.
// `[fail:STATUS]` fails the request instead: `[fail:429:SECONDS]` a usage limit that resets in SECONDS (its message
// ends `|<reset>` as Claude's usage-limit errors did), 401 a refused key, 529 overloaded, any other status an API error.
// Only the newest text block is looked at for it. Claude Code is run with CLAUDE_CODE_MAX_RETRIES=0 (`env`), so it does
// not retry them itself.

import { attempt, Result } from "../../src/effect.ts";

export type MessagesRequest = { url: string; body: unknown };

export type FakeMessagesServer = {
	requests: MessagesRequest[];
	/** The environment that points Claude Code at this server, with its own config directory (unset ANTHROPIC_AUTH_TOKEN too). */
	env: (configDir: string) => Record<string, string>;
	close: () => Promise<void>;
};

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null && key in value
		? Object.getOwnPropertyDescriptor(value, key)?.value
		: undefined;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The content blocks of the last user message of a Messages request body. */
export function lastUserBlocks(body: unknown): readonly unknown[] {
	const messages = list(field(body, "messages"));
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (field(message, "role") !== "user") continue;
		const content = field(message, "content");
		return typeof content === "string" ? [{ type: "text", text: content }] : list(content);
	}
	return [];
}

export async function startFakeMessagesServer(
	beforeReply?: (text: string) => Promise<void>,
): Promise<FakeMessagesServer> {
	const requests: MessagesRequest[] = [];
	let n = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const parsed = new URL(req.url);
			const url = `${parsed.pathname}${parsed.search}`;
			if (req.method !== "POST" || !url.startsWith("/v1/messages") || url.includes("count_tokens")) {
				return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
			}
			const raw = await req.text();
			const body = Result.getOrElse(
				attempt((): unknown => JSON.parse(raw)),
				() => ({}),
			);
			requests.push({ url, body });
			const blocks = lastUserBlocks(body);
			const texts = blocks
				.map(block => field(block, "text"))
				.filter((text): text is string => typeof text === "string");
			const readImage = /\[read-image ([^\]]+)\]/.exec(texts.join("\n"))?.[1];
			const hasToolResult = blocks.some(block => field(block, "type") === "tool_result");
			const id = `msg_${++n}`;
			const delay = Number(/\[slow:(\d+)\]/.exec(texts.join("\n"))?.[1] ?? 0);
			// Only the newest text: after a failed turn Claude Code merges the next message into the same user message.
			const newest = texts.filter(text => !text.trimStart().startsWith("<")).at(-1) ?? "";
			const fail = /\[fail:(\d{3})(?::(\d+))?\]/.exec(newest);
			if (fail) {
				const status = Number(fail[1]);
				const reset = Math.floor(Date.now() / 1000) + Number(fail[2] ?? 60);
				const [type, message] =
					status === 429
						? ["rate_limit_error", `Claude AI usage limit reached|${reset}`]
						: status === 401
							? ["authentication_error", "invalid x-api-key"]
							: status === 529
								? ["overloaded_error", "Overloaded"]
								: ["api_error", "Internal server error"];
				return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
					status,
					headers: { "content-type": "application/json" },
				});
			}
			if (beforeReply) await beforeReply(newest);
			if (delay > 0) await Bun.sleep(delay);
			const chunks: string[] = [];
			const send = (type: string, data: Record<string, unknown>) =>
				chunks.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
			send("message_start", {
				message: {
					id,
					type: "message",
					role: "assistant",
					model: field(body, "model"),
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			});
			const execute = newest.includes("[pirex-execute]");
			if ((readImage || execute) && !hasToolResult) {
				send("content_block_start", {
					index: 0,
					content_block: {
						type: "tool_use",
						id: `toolu_${n}`,
						name: execute ? "mcp__pirex__pirex_execute" : "Read",
						input: {},
					},
				});
				send("content_block_delta", {
					index: 0,
					delta: {
						type: "input_json_delta",
						partial_json: JSON.stringify(execute ? { code: "return 42" } : { file_path: readImage }),
					},
				});
				send("content_block_stop", { index: 0 });
				send("message_delta", {
					delta: { stop_reason: "tool_use", stop_sequence: null },
					usage: { output_tokens: 3 },
				});
			} else {
				const types = blocks.map(block => String(field(block, "type"))).join(",");
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: `fake claude saw: ${types}` } });
				send("content_block_stop", { index: 0 });
				send("message_delta", {
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 3 },
				});
			}
			send("message_stop", {});
			return new Response(chunks.join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const { port } = server;
	if (port === undefined) throw new Error("fake Messages server has no TCP address");
	return {
		requests,
		env: configDir => ({
			CLAUDE_CONFIG_DIR: configDir,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
			ANTHROPIC_API_KEY: "offline-dummy",
			DISABLE_TELEMETRY: "1",
			CLAUDE_CODE_MAX_RETRIES: "0",
			DISABLE_ERROR_REPORTING: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		}),
		close: () => server.stop(true),
	};
}
