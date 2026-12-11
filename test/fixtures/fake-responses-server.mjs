// A local stand-in for the OpenAI Responses API, enough for the real `codex exec` to complete one turn offline.
// Every request is answered with one assistant message that quotes the start of the last user input, so a test can
// see that the prompt travelled through the real CLI. Requests are recorded in `requests`.
import http from "node:http";

function lastUserText(body) {
	const input = Array.isArray(body?.input) ? body.input : [];
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (item?.role !== "user") continue;
		const parts = Array.isArray(item.content) ? item.content : [];
		const text = parts
			.map((part) => part.text ?? "")
			.join(" ")
			.trim();
		if (text && !text.startsWith("<")) return text;
	}
	return "";
}

export async function startFakeResponsesServer() {
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			if (req.method !== "POST" || !req.url.endsWith("/responses")) {
				res.writeHead(404).end();
				return;
			}
			let body;
			try {
				body = JSON.parse(raw);
			} catch {
				body = {};
			}
			requests.push({ url: req.url, model: body.model });
			const quoted = lastUserText(body).slice(0, 80);
			const id = `resp_${requests.length}`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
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
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	return {
		port,
		requests,
		/** `codex exec` arguments that route the real CLI to this server. Pair with `codexEnv(home)`. */
		codexArgs: [
			"--skip-git-repo-check",
			"--ephemeral",
			"-c",
			`model_providers.pirexfake={name="pirexfake",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",env_key="PIREX_FAKE_UPSTREAM_KEY",request_max_retries=0,stream_max_retries=0}`,
			"-c",
			"model_provider=pirexfake",
			"-m",
			"pirex-fake-model",
		],
		/** Isolated, non-secret environment: a throwaway CODEX_HOME and a dummy key for the fake provider. */
		codexEnv: (home) => ({ CODEX_HOME: home, PIREX_FAKE_UPSTREAM_KEY: "offline-dummy" }),
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}
