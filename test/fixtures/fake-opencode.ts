// A stand-in for the OpenCode service, in this process: enough of its HTTP API to open one session, with the session's
// events and the answers to its requests in the test's hands.
import fs from "node:fs";
import path from "node:path";
import { openCodeState } from "../../src/agents/opencode-server.ts";
import { randomHex, writeJsonAtomic } from "../../src/fsutil.ts";

/** Answers a request the session made; undefined gives the usual success. */
export type Answer = () => Response | undefined | Promise<Response | undefined>;

/** Start it and register it where Pirex looks for its service. Set XDG_STATE_HOME to a directory of the test first. */
export function startFakeOpenCode() {
	const sessionID = `ses_${randomHex(12)}`;
	const model = { providerID: "fake", id: "fast" };
	// No process has this ID, so the client can never signal the test for an unhealthy service.
	const pid = 2 ** 30;
	const requests: string[] = [];
	const answers = new Map<string, Answer>();
	const streams = new Set<ReadableStreamDefaultController<string>>();
	const frame = (type: string, data: object) => `data: ${JSON.stringify({ type, data })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const route = `${request.method} ${new URL(request.url).pathname.replace(`/api/session/${sessionID}/`, "")}`;
			switch (route) {
				case "GET /api/info":
					return Response.json({ version: "2.5.1", pid });
				case "GET /api/event": {
					let stream: ReadableStreamDefaultController<string>;
					const body = new ReadableStream<string>({
						start(controller) {
							stream = controller;
							streams.add(stream);
							stream.enqueue(frame("server.connected", {}));
						},
						cancel: () => void streams.delete(stream),
					});
					return new Response(body, { headers: { "content-type": "text/event-stream" } });
				}
				case "GET /api/model":
					return Response.json({ data: ["fast", "smart"].map(id => ({ ...model, id, name: id, variants: [] })) });
				case "GET /api/model/default":
					return Response.json({ data: model });
				case "POST /api/session":
					return Response.json({ data: { id: sessionID, model } });
			}
			requests.push(route);
			const answer = await answers.get(route)?.();
			if (answer) return answer;
			return route === "POST prompt" || route === "POST interrupt"
				? Response.json({ data: {} })
				: new Response(null, { status: 204 });
		},
	});
	const state = path.join(openCodeState(), "opencode");
	fs.mkdirSync(state, { recursive: true });
	writeJsonAtomic(path.join(state, "service.json"), { version: "2.5.1", url: server.url.href, pid });
	return {
		/** The session's own requests, oldest first: the method and the path below the session. */
		requests,
		/** Answer every later `route` request with `answer`. */
		answer: (route: string, answer: Answer) => void answers.set(route, answer),
		emit(type: string, data: object = {}) {
			for (const stream of streams) stream.enqueue(frame(type, { sessionID, ...data }));
		},
		sessionID,
		close: () => server.stop(true),
	};
}
