import { expect, test } from "bun:test";
import { attempt, Effect, fromPromise, Result } from "@/effect.ts";
import { commandOutput } from "@/fsutil.ts";
import { shell } from "./fixtures/platform.ts";

test("attempt preserves the original filesystem error and code", () => {
	const error = Object.assign(new Error("missing"), { code: "ENOENT" });
	const result = attempt(() => {
		throw error;
	});
	expect(Result.isFailure(result)).toBe(true);
	if (Result.isFailure(result)) expect(result.failure).toBe(error);
});

test("fromPromise preserves both immediate throws and promise rejections", async () => {
	const reason = { code: "cancelled" };
	for (const run of [
		() => {
			throw reason;
		},
		() => Promise.reject(reason),
	]) {
		const result = await Effect.runPromise(Effect.result(fromPromise(run)));
		expect(Result.isFailure(result)).toBe(true);
		if (Result.isFailure(result)) expect(result.failure).toBe(reason);
	}
});

test("commandOutput returns once the command exits, even when a background child keeps its pipes", async () => {
	const proc = Bun.spawn([shell(), "-c", "sleep 20 & echo out; echo err >&2"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const started = performance.now();
	expect(await Effect.runPromise(commandOutput(proc))).toEqual({ stdout: "out\n", stderr: "err\n", ok: true });
	expect(performance.now() - started).toBeLessThan(5000);
});

test("commandOutput drains both pipes whole, and interrupting it kills the command", async () => {
	const spawn = (script: string) =>
		Bun.spawn([shell(), "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const large = await Effect.runPromise(
		commandOutput(spawn("head -c 3000000 /dev/zero | tr '\\0' a; head -c 3000000 /dev/zero | tr '\\0' b >&2; exit 3")),
	);
	expect([large.stdout.length, large.stderr.length, large.ok]).toEqual([3000000, 3000000, false]);

	const proc = spawn("exec sleep 20");
	await Effect.runPromise(commandOutput(proc).pipe(Effect.timeoutOption(50)));
	await proc.exited;
	expect(proc.signalCode).toBe("SIGTERM");
});
