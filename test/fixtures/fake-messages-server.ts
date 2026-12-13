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
import http from "node:http";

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

export async function startFakeMessagesServer(): Promise<FakeMessagesServer> {
	const requests: MessagesRequest[] = [];
	let n = 0;
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
		req.on("end", () => {
			const url = req.url ?? "";
			if (req.method !== "POST" || !url.startsWith("/v1/messages") || url.includes("count_tokens")) {
				res.writeHead(404, { "content-type": "application/json" }).end("{}");
				return;
			}
			let body: unknown = {};
			try {
				body = JSON.parse(raw);
			} catch {}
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
				res
					.writeHead(status, { "content-type": "application/json" })
					.end(JSON.stringify({ type: "error", error: { type, message } }));
				return;
			}
			const answer = (): void => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				const send = (type: string, data: Record<string, unknown>) =>
					res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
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
				if (readImage && !hasToolResult) {
					send("content_block_start", {
						index: 0,
						content_block: { type: "tool_use", id: `toolu_${n}`, name: "Read", input: {} },
					});
					send("content_block_delta", {
						index: 0,
						delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: readImage }) },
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
				res.end();
			};
			setTimeout(answer, delay);
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake Messages server has no TCP address");
	return {
		requests,
		env: configDir => ({
			CLAUDE_CONFIG_DIR: configDir,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
			ANTHROPIC_API_KEY: "offline-dummy",
			DISABLE_TELEMETRY: "1",
			CLAUDE_CODE_MAX_RETRIES: "0",
			DISABLE_ERROR_REPORTING: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		}),
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	};
}
