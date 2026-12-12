#!/usr/bin/env -S bun --no-env-file
import { takeResumeToken } from "../src/resume.js";
import { cli } from "../src/cli.js";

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
