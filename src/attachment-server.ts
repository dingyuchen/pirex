// Serves a conversation's stored attachments to the person's browser, so they open the same way wherever the terminal
// is: `rex open` forwards a localhost link to the computer running the Rex app, but refuses a file on that computer.
//
// Boundaries: it listens on 127.0.0.1 only, on a random port, behind a random token (any local program can reach the
// port), and has a route only for each attachment that was opened. Attachments can come from agents, so a page or SVG
// never runs scripts or loads anything else.
import path from "node:path";
import { importFile } from "./attachments.ts";
import { randomHex } from "./fsutil.ts";

/** Bun reads the file for each request, so a diagram written again for a new theme stays current. */
function fileResponse(file: string): Response {
	const body = Bun.file(file);
	// Show other text as plain text, since browsers download types such as Markdown.
	const plain = body.type.startsWith("text/") && !body.type.startsWith("text/html");
	return new Response(body, {
		headers: {
			"content-type": plain ? "text/plain; charset=utf-8" : body.type,
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
			"cache-control": "no-store",
			// Browsers refuse to show a PDF in a sandbox.
			...(body.type === "application/pdf"
				? {}
				: {
						"content-security-policy":
							"sandbox; default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'",
					}),
		},
	});
}

export class AttachmentServer {
	readonly #dir: string;
	readonly #prefix = `/${randomHex(16)}/`;
	readonly #routes: Record<string, Response> = {};
	readonly #server: Bun.Server<undefined>;

	constructor(attachments: string) {
		this.#dir = path.resolve(attachments);
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...this.#handlers() });
		// An idle server must not keep Pirex running.
		this.#server.unref();
	}

	/** The link that shows `file`. A file kept elsewhere (a Markdown image) is stored as an attachment first. */
	url(file: string): string {
		const stored = path.dirname(path.resolve(file)) === this.#dir ? file : importFile(file, this.#dir).path;
		// Bun reads `*` in a route as a wildcard.
		const route = this.#prefix + encodeURIComponent(path.basename(stored)).replaceAll("*", "%2A");
		if (!this.#routes[route]) {
			this.#routes[route] = fileResponse(stored);
			this.#server.reload(this.#handlers());
		}
		return `http://localhost:${this.#server.port}${route}`;
	}

	stop(): void {
		void this.#server.stop(true);
	}

	#handlers() {
		return { development: false, routes: this.#routes, fetch: () => new Response("Not found", { status: 404 }) };
	}
}
