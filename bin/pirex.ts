#!/usr/bin/env -S bun --no-env-file
import { cli } from "../src/cli.ts";
import { Effect } from "../src/effect.ts";
import { takeResumeToken } from "../src/resume.ts";

/** Resolve once everything written to `stream` has reached the OS (or the stream can take no more). */
function drained(stream: NodeJS.WriteStream): Effect.Effect<void> {
	return Effect.callback<void>(resume => {
		const cleanup = () => {
			stream.off("drain", check);
			stream.off("error", check);
			clearInterval(timer);
		};
		const check = (): void => {
			if (stream.writableLength === 0 || stream.destroyed || stream.writableEnded) {
				cleanup();
				resume(Effect.void);
			}
		};
		const timer = setInterval(check, 20);
		stream.on("drain", check);
		stream.on("error", check);
		check();
		return Effect.sync(cleanup);
	});
}

takeResumeToken();
const code = await Effect.runPromise(
	Effect.gen(function* () {
		const code = yield* cli(process.argv.slice(2));
		process.exitCode = code;
		// Stores are closed before `cli` returns. Exit explicitly (a dependency may leave a handle open), but only after
		// stdout and stderr are flushed: on a pipe they are asynchronous, and exiting early would truncate large output.
		yield* Effect.all([drained(process.stdout), drained(process.stderr)], { concurrency: "unbounded" });
		return code;
	}),
);
process.exit(code);
