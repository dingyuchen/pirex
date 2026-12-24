import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";
import { AttachmentServer } from "@/attachment-server.ts";
import { redOverBlue } from "./fixtures/png.ts";
import { WINDOWS } from "./fixtures/platform.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-attachment-server-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("the attachment server shows opened attachments and nothing else", async () => {
	const dir = path.join(tmp, "attachments");
	fs.mkdirSync(dir);
	const png = redOverBlue(16, 8);
	const write = (name: string, content: string | Uint8Array) => {
		fs.writeFileSync(path.join(dir, name), content);
		return path.join(dir, name);
	};
	const image = write(WINDOWS ? "猫 #100% & ;+.png" : "猫 #100% & ?*.png", png);
	write("unopened.png", png);
	const outside = path.join(tmp, "outside.png");
	fs.writeFileSync(outside, png);

	const server = new AttachmentServer(dir);
	const other = new AttachmentServer(dir);
	try {
		const url = server.url(image);
		assert.match(url, /^http:\/\/localhost:\d+\/[0-9a-f]{32}\/[^/?#*]+$/);
		const response = await fetch(url);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("x-content-type-options"), "nosniff");
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(png));

		// Each file opened later gets a route on the running server.
		const types: [name: string, content: string | Uint8Array, type: string, sandboxed: boolean][] = [
			["shot.png", png, "image/png", true],
			["page.html", "<script>alert(1)</script>", "text/html;charset=utf-8", true],
			["drawing.svg", "<svg/>", "image/svg+xml", true],
			["notes.md", "# 猫", "text/plain; charset=utf-8", true],
			["doc.pdf", "%PDF-1.7", "application/pdf", false],
			["data", new Uint8Array([0, 1, 2]), "application/octet-stream", true],
		];
		for (const [name, content, type, sandboxed] of types) {
			const { status, headers } = await fetch(server.url(write(name, content)));
			assert.equal(status, 200, name);
			assert.equal(headers.get("content-type"), type);
			const policy = headers.get("content-security-policy");
			assert.equal(policy?.startsWith("sandbox; default-src 'none'") ?? false, sandboxed, name);
		}
		assert.equal((await fetch(url)).status, 200, "earlier links keep working");

		const base = url.slice(0, url.lastIndexOf("/") + 1);
		const refused = ["", "missing.png", "unopened.png", "..%2Foutside.png", "%2e%2e%2foutside.png", "%", "%00"];
		for (const name of [...refused, encodeURIComponent(outside)])
			assert.equal((await fetch(base + name)).status, 404, name);
		const { origin } = new URL(url);
		assert.equal((await fetch(`${origin}/shot.png`)).status, 404, "the token is required");
		assert.equal((await fetch(`${origin}/${"0".repeat(32)}/shot.png`)).status, 404);
		assert.notEqual(other.url(image).split("/")[3], url.split("/")[3], "each server has its own token");

		// A diagram is replaced on disk under the same name.
		const drawing = server.url(path.join(dir, "drawing.svg"));
		fs.renameSync(write("next", "<svg>second version</svg>"), path.join(dir, "drawing.svg"));
		assert.equal(await (await fetch(drawing)).text(), "<svg>second version</svg>");
		fs.unlinkSync(path.join(dir, "drawing.svg"));
		assert.equal((await fetch(drawing)).status, 404);

		// A file from elsewhere is stored once, and only then served.
		const imported = server.url(outside);
		assert.equal(server.url(outside), imported);
		assert.equal((await fetch(imported)).status, 200);
		assert.equal(fs.readdirSync(dir).filter(file => file.endsWith("-outside.png")).length, 1);
		assert.throws(() => server.url(path.join(tmp, "gone.png")), /no such file/);

		server.stop();
		await assert.rejects(fetch(url));
	} finally {
		server.stop();
		other.stop();
	}
});
