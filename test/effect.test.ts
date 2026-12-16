import { expect, test } from "bun:test";
import { attempt, Effect, fromPromise, Result } from "../src/effect.ts";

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
