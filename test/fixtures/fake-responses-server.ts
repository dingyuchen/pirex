// A local stand-in for the OpenAI Responses API, enough for the real Codex (`codex app-server`) to complete turns
// offline.
// Every request is answered with one assistant message that quotes the start of the last user input, so a test can
// see that the prompt travelled through the real CLI. Requests are recorded in `requests`.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** One request the server answered. */
export type FakeRequest = { url: string; model: unknown };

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
	typeof value === "object" && value !== null && key in value ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;

/** `value` as a list, or empty when it is not one. */
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function lastUserText(body: unknown): string {
	const input = list(field(body, "input"));
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (field(item, "role") !== "user") continue;
		const text = list(field(item, "content"))
			.map((part) => {
				const value = field(part, "text");
				return typeof value === "string" ? value : "";
			})
			.join(" ")
			.trim();
		if (text && !text.startsWith("<")) return text;
	}
	return "";
}

function parseBody(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return {};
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
			requests.push({ url, model: field(body, "model") });
			const quoted = lastUserText(body).slice(0, 80);
			const id = `resp_${requests.length}`;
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
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake Responses server has no TCP address");
	const { port } = address;
	return {
		port,
		requests,
		model: "pirex-fake-model",
		codexHome: (home) => {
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
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
