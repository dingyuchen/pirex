import { Effect, Result } from "effect";

// Keep the original error available to callers that inspect codes or rethrow.
export function attempt<A>(run: () => A): Result.Result<A, unknown> {
	return Effect.runSync(Effect.result(fromSync(run)));
}

export function fromSync<A>(run: () => A): Effect.Effect<A, unknown> {
	return Effect.try({ try: run, catch: error => error });
}

export { Result };

// Adapt a foreign async operation while preserving its rejection reason.
export function fromPromise<A>(run: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, unknown> {
	return Effect.tryPromise({ try: run, catch: error => error });
}

export { Effect };
