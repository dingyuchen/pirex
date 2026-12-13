// A local stand-in for the OpenAI Responses API, enough for the real Codex (`codex app-server`) to complete turns
// offline.
// Every request is answered with one assistant message that quotes the start of the last user input, so a test can
// see that the prompt travelled through the real CLI. Requests are recorded in `requests`, with the content parts of
// every user message (so a test can see the images Codex sent). `[slow:MS]` in the last user input delays the answer.
// `[fail:STATUS]` fails the request instead: `[fail:429:SECONDS]` is a usage limit that resets in SECONDS (with Codex's
// rate-limit headers showing the window used up), 401 a refused key, any other status a server error.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** A content part of a user message: its type, and its text or image URL. */
export type FakePart = { type: string; text?: string; imageUrl?: string };

/** One request the server answered. */
export type FakeRequest = { url: string; model: unknown; effort: unknown; userParts: FakePart[] };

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
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

/** Answer with an error, as the Responses API (and ChatGPT's usage limits) would. */
function failWith(res: http.ServerResponse, status: number, resetIn: number): void {
	const json = { "content-type": "application/json" };
	if (status === 429) {
		const reset = Math.floor(Date.now() / 1000) + resetIn;
		res.writeHead(429, {
			...json,
			"x-codex-primary-used-percent": "100",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": String(reset),
		});
		res.end(
			JSON.stringify({
				error: {
					type: "usage_limit_reached",
					message: "You've hit your usage limit",
					plan_type: "plus",
					resets_at: reset,
					resets_in_seconds: resetIn,
				},
			}),
		);
	} else if (status === 401) {
		res
			.writeHead(401, json)
			.end(JSON.stringify({ error: { type: "invalid_api_key", message: "Incorrect API key provided" } }));
	} else {
		res
			.writeHead(status, json)
			.end(JSON.stringify({ error: { type: "server_error", message: "The server is overloaded" } }));
	}
}

export async function startFakeResponsesServer(): Promise<FakeResponsesServer> {
	const requests: FakeRequest[] = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
		req.on("end", () => {
			const url = req.url ?? "";
			if (req.method !== "POST" || !url.endsWith("/responses")) {
				res.writeHead(404).end();
				return;
			}
			const body = parseBody(raw);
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
				failWith(res, Number(fail[1]), Number(fail[2] ?? 60));
				return;
			}
			const answer = (): void => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				const send = (event: { type: string; [field: string]: unknown }) =>
					res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
				send({ type: "response.created", response: { id } });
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
				res.end();
			};
			setTimeout(answer, delay);
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake Responses server has no TCP address");
	const { port } = address;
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
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	};
}
