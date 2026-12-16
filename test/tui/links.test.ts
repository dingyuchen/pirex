import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";

// Run the real opener with an isolated PATH so no command can reach a user's client.
test.skipIf(process.platform === "win32")(
	"image opening hands a decoded path to Rex and keeps ordinary links local",
	() => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-open-"));
		try {
			const local = process.platform === "darwin" ? "open" : "xdg-open";
			const log = path.join(dir, "args");
			for (const command of [local, "rex"]) {
				fs.writeFileSync(
					path.join(dir, command),
					'#!/bin/sh\nprintf "%s\\n" "$REX_CLIENT" "$0" "$@" >> "$LOG"\nexit "$STATUS"\n',
					{
						mode: 0o755,
					},
				);
			}
			const image = path.join(dir, "-猫 #100% & ?.png");
			const href = pathToFileURL(image).href;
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
			const remoteArgs = [path.join(dir, "rex"), "open", "--", image];
			const localArgs = ["", path.join(dir, local), href];
			assert.deepEqual(run("pane"), ["", ...remoteArgs]);
			assert.deepEqual(run("pane", "openImage", 0, "iPhone"), ["iPhone", ...remoteArgs]);
			assert.deepEqual(run("pane", "openImage", 1), ["", ...remoteArgs]);
			assert.deepEqual(run("pane", "openLink"), localArgs);
			assert.deepEqual(run(""), localArgs);
			assert.deepEqual(run("  "), localArgs);
			fs.unlinkSync(path.join(dir, "rex"));
			assert.deepEqual(run("pane"), localArgs);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	},
);
