#!/usr/bin/env -S BUN_OPTIONS="--no-env-file\_--config=/dev/null" bun
// The options keep Bun from reading the workspace's `.env` and `bunfig.toml`. They are in the environment because Rex
// recognises `bun <path>/pirex` as `pirex`, and so trusts its resume command, only without flags before the path.
// Windows cannot run this line: `bun run link:windows` installs a `pirex.cmd` that does the same there.
import { cli } from "@/cli.ts";
import { Effect } from "@/effect.ts";
import { takeResumeToken } from "@/resume.ts";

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
// Set by the launcher for this process alone, not for the agents and tools it starts.
if (/^--no-env-file --config=(?:\/dev\/null|NUL)$/.test(process.env["BUN_OPTIONS"] ?? ""))
	delete process.env["BUN_OPTIONS"];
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
