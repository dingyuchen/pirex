#!/usr/bin/env -S node --experimental-ffi --no-warnings=ExperimentalWarning
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { takeResumeToken } from "../src/resume.js";
import { cli } from "../src/cli.js";
import { NODE_FLAGS } from "../src/pane.js";

// OpenTUI's native renderer needs Node's FFI. Started without the flag (`node dist/bin/pirex.js`), run again with it.
if (!process.execArgv.includes("--experimental-ffi")) {
	const child = spawnSync(process.execPath, [...NODE_FLAGS, ...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
		stdio: "inherit",
	});
	process.exit(child.status ?? (child.signal ? 128 : 1));
}

/** Resolve once everything written to `stream` has reached the OS (or the stream can take no more). */
function drained(stream: NodeJS.WriteStream): Promise<void> {
	return new Promise((resolve) => {
		const check = (): void => {
			if (stream.writableLength === 0 || stream.destroyed || stream.writableEnded) {
				stream.off("drain", check);
				stream.off("error", check);
				clearInterval(timer);
				resolve();
			}
		};
		const timer = setInterval(check, 20);
		stream.on("drain", check);
		stream.on("error", check);
		check();
	});
}

takeResumeToken();
const code = await cli(process.argv.slice(2));
process.exitCode = code;
// Stores are closed before `cli` returns. Exit explicitly (a dependency may leave a handle open), but only after
// stdout and stderr are flushed: on a pipe they are asynchronous, and exiting early would truncate large output.
await Promise.all([drained(process.stdout), drained(process.stderr)]);
process.exit(code);
