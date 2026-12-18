import { Cause, Effect, type Fiber, Result } from "effect";

// Keep the original error available to callers that inspect codes or rethrow.
export function attempt<A>(run: () => A): Result.Result<A, unknown> {
	return Result.try({ try: run, catch: error => error });
}

export function fromSync<A>(run: () => A): Effect.Effect<A, unknown> {
	return Effect.try({ try: run, catch: error => error });
}

export { Result };

// Adapt a foreign async operation while preserving its rejection reason. Interrupting the effect aborts `signal`.
export function fromPromise<A>(run: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, unknown> {
	return Effect.tryPromise({ try: run, catch: error => error });
}

export { Effect };

/**
 * Run `effect` in a fiber nobody joins. Effect reports nothing when such a fiber fails or dies, so `report` receives the
 * error (the squashed cause) instead (by default it goes to `console.error`, which the TUI captures). Interruption is deliberate, and is not
 * reported. The returned fiber can still be interrupted.
 */
export function runDetached<A, E>(
	effect: Effect.Effect<A, E>,
	report: (error: unknown, cause: Cause.Cause<E>) => void = (_, cause) =>
		console.error(`pirex: background task failed\n${Cause.pretty(cause)}`),
): Fiber.Fiber<void> {
	return Effect.runFork(
		Effect.catchCause(Effect.asVoid(effect), cause =>
			Cause.hasInterruptsOnly(cause)
				? Effect.void
				: Effect.sync(() => {
						attempt(() => report(Cause.squash(cause), cause));
					}),
		),
	);
}
