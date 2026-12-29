import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { WINDOWS, writeScript } from "../fixtures/platform.ts";

// Run the real opener with an isolated PATH so no command can reach a user's client.
test("image links open through Rex in a Rex pane, and everything else opens locally", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-open-"));
	try {
		const local = process.platform === "darwin" ? "open" : "xdg-open";
		const log = path.join(dir, "args");
		for (const command of [local, "rex"])
			writeScript(path.join(dir, command), '#!/bin/sh\nprintf "%s\\n" "$REX_CLIENT" "$@" >> "$LOG"\nexit "$STATUS"\n');
		// Bun refuses to pass `%` to the `.cmd` that stands in for Rex on Windows. Rex itself is an .exe.
		const href = `http://localhost:1234/token/${WINDOWS ? "cat" : "%E7%8C%AB%20%23100%25"}.png`;
		function run(block: string, opener = "openImage", status = 0, client = "") {
			fs.writeFileSync(log, "");
			const result = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`import { Effect } from "effect"; import { ${opener} } from "./src/tui/links.tsx"; await Effect.runPromise(${opener}(process.env.HREF));`,
				],
				{
					cwd: path.resolve(import.meta.dir, "../.."),
					env: { PATH: dir, REX_CLIENT: client, REX_BLOCK: block, HREF: href, LOG: log, STATUS: String(status) },
				},
			);
			const error = result.stderr.toString();
			if (status) {
				assert.notEqual(result.exitCode, 0);
				assert.match(error, /Could not open image/);
			} else assert.equal(result.exitCode, 0, error);
			return fs.readFileSync(log, "utf8").split("\n").slice(0, -1);
		}
		const rexArgs = ["open", "--", href];
		const localArgs = ["", href];
		assert.deepEqual(run("pane"), ["", ...rexArgs]);
		assert.deepEqual(run("pane", "openImage", 0, "iPhone"), ["iPhone", ...rexArgs]);
		assert.deepEqual(run("pane", "openImage", 1), ["", ...rexArgs]);
		// Windows opens links with a system program that nothing on PATH can stand in for.
		if (WINDOWS) return;
		assert.deepEqual(run("pane", "openLink"), localArgs);
		assert.deepEqual(run(""), localArgs);
		assert.deepEqual(run("  "), localArgs);
		fs.unlinkSync(path.join(dir, "rex"));
		assert.deepEqual(run("pane"), localArgs);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
