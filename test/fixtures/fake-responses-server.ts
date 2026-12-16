// A local stand-in for the OpenAI Responses API, enough for the real Codex (`codex app-server`) to complete turns
// offline.
// Every request is answered with one assistant message that quotes the start of the last user input, so a test can
// see that the prompt travelled through the real CLI. Requests are recorded in `requests`, with the content parts of
// every user message (so a test can see the images Codex sent). `[slow:MS]` in the last user input delays the answer.
// `[fail:STATUS]` fails the request instead: `[fail:429:SECONDS]` is a usage limit that resets in SECONDS (with Codex's
// rate-limit headers showing the window used up), 401 a refused key, any other status a server error.
import fs from "node:fs";
import path from "node:path";
import { attempt, Result } from "../../src/effect.ts";

/** A content part of a user message: its type, and its text or image URL. */
export type FakePart = { type: string; text?: string; imageUrl?: string };

/** One request the server answered. */
export type FakeRequest = { url: string; model: unknown; effort: unknown; userParts: FakePart[]; execOutput?: string };

export type FakeResponsesServer = {
	port: number;
	requests: FakeRequest[];
	/**
	 * Point a throwaway CODEX_HOME at this server (its config.toml) and return the non-secret environment to run Codex
	 * with: that CODEX_HOME and a dummy key for the fake provider.
	 */
	codexHome: (home: string) => Record<string, string>;
	/** The model name the fake provider answers to. */
	model: string;
	close: () => Promise<void>;
};

/** `value[key]` when `value` is an object that has it. */
const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null && key in value
		? Object.getOwnPropertyDescriptor(value, key)?.value
		: undefined;

/** `value` as a list, or empty when it is not one. */
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function lastUserText(body: unknown): string {
	const input = list(field(body, "input"));
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (field(item, "role") !== "user") continue;
		const text = list(field(item, "content"))
			.map(part => {
				const value = field(part, "text");
				return typeof value === "string" ? value : "";
			})
			.join(" ")
			.trim();
		if (text && !text.startsWith("<")) return text;
	}
	return "";
}

/** Every content part of every user message in the request. */
function userParts(body: unknown): FakePart[] {
	return list(field(body, "input")).flatMap(item =>
		field(item, "role") !== "user"
			? []
			: list(field(item, "content")).map(part => {
					const text = field(part, "text");
					const imageUrl = field(part, "image_url");
					return {
						type: String(field(part, "type")),
						...(typeof text === "string" ? { text } : {}),
						...(typeof imageUrl === "string" ? { imageUrl } : {}),
					};
				}),
	);
}

function parseBody(raw: string): unknown {
	return Result.getOrElse(
		attempt((): unknown => JSON.parse(raw)),
		() => ({}),
	);
}

/** Answer with an error, as the Responses API (and ChatGPT's usage limits) would. */
function failWith(status: number, resetIn: number): Response {
	const json = { "content-type": "application/json" };
	if (status === 429) {
		const reset = Math.floor(Date.now() / 1000) + resetIn;
		return new Response(
			JSON.stringify({
				error: {
					type: "usage_limit_reached",
					message: "You've hit your usage limit",
					plan_type: "plus",
					resets_at: reset,
					resets_in_seconds: resetIn,
				},
			}),
			{
				status: 429,
				headers: {
					...json,
					"x-codex-primary-used-percent": "100",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": String(reset),
				},
			},
		);
	}
	if (status === 401) {
		return new Response(JSON.stringify({ error: { type: "invalid_api_key", message: "Incorrect API key provided" } }), {
			status: 401,
			headers: json,
		});
	}
	return new Response(JSON.stringify({ error: { type: "server_error", message: "The server is overloaded" } }), {
		status,
		headers: json,
	});
}

export async function startFakeResponsesServer(
	beforeReply?: (text: string) => Promise<void>,
): Promise<FakeResponsesServer> {
	const requests: FakeRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const parsed = new URL(req.url);
			const url = `${parsed.pathname}${parsed.search}`;
			if (req.method !== "POST" || !url.endsWith("/responses")) {
				return new Response(null, { status: 404 });
			}
			const body = parseBody(await req.text());
			requests.push({
				url,
				model: field(body, "model"),
				effort: field(field(body, "reasoning"), "effort"),
				userParts: userParts(body),
			});
			const last = lastUserText(body);
			const quoted = last.slice(0, 80);
			const id = `resp_${requests.length}`;
			const delay = Number(/\[slow:(\d+)\]/.exec(last)?.[1] ?? 0);
			const fail = /\[fail:(\d{3})(?::(\d+))?\]/.exec(last);
			if (fail) {
				return failWith(Number(fail[1]), Number(fail[2] ?? 60));
			}
			if (beforeReply) await beforeReply(last);
			if (delay > 0) await Bun.sleep(delay);
			const chunks: string[] = [];
			const send = (event: { type: string; [field: string]: unknown }) =>
				chunks.push(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			send({ type: "response.created", response: { id } });
			const codeRequest =
				last.includes("[pirex-execute]") && field(list(field(body, "input")).at(-1), "type") !== "function_call_output";
			const previous = list(field(body, "input")).at(-1);
			if (field(previous, "type") === "custom_tool_call_output") {
				requests.at(-1)!.execOutput = list(field(previous, "output"))
					.map(part => field(part, "text"))
					.join("");
			}
			if (last.includes("[native-pirex]") && field(previous, "role") === "user") {
				send({
					type: "response.output_item.done",
					item: {
						type: "custom_tool_call",
						name: "exec",
						call_id: `call_${id}`,
						id: `ctc_${id}`,
						input: "text((await tools.pirex__children({})).structuredContent);text(await tools.pirex__display({}))",
					},
				});
			} else if (codeRequest && requests.length <= 8) {
				send({
					type: "response.output_item.done",
					item: {
						type: "function_call",
						name: "pirex_execute",
						call_id: `call_${requests.length}`,
						id: `fc_${requests.length}`,
						arguments: JSON.stringify({ code: "return 42" }),
					},
				});
			} else
				send({
					type: "response.output_item.done",
					item: {
						type: "message",
						role: "assistant",
						id: `msg_${requests.length}`,
						content: [{ type: "output_text", text: `real codex (offline upstream) handled: ${quoted}` }],
					},
				});
			send({
				type: "response.completed",
				response: {
					id,
					usage: {
						input_tokens: 10,
						input_tokens_details: { cached_tokens: 0 },
						output_tokens: 5,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: 15,
					},
				},
			});
			return new Response(chunks.join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const { port } = server;
	if (port === undefined) throw new Error("fake Responses server has no TCP address");
	return {
		port,
		requests,
		model: "pirex-fake-model",
		codexHome: home => {
			fs.mkdirSync(home, { recursive: true });
			fs.writeFileSync(
				path.join(home, "config.toml"),
				[
					'model = "pirex-fake-model"',
					'model_provider = "pirexfake"',
					"",
					"[model_providers.pirexfake]",
					'name = "pirexfake"',
					`base_url = "http://127.0.0.1:${port}/v1"`,
					'wire_api = "responses"',
					'env_key = "PIREX_FAKE_UPSTREAM_KEY"',
					"request_max_retries = 0",
					"stream_max_retries = 0",
					"",
				].join("\n"),
			);
			return { CODEX_HOME: home, PIREX_FAKE_UPSTREAM_KEY: "offline-dummy" };
		},
		close: async () => {
			await server.stop(true);
		},
	};
}
