import { Effect, fromPromise, fromSync } from "../effect.ts";

// A source install can be invoked from a workspace with its own bunfig, or no bunfig at all.
declare const PIREX_COMPILED: boolean | undefined;
export function loadUI() {
	return Effect.gen(function* () {
		if (typeof PIREX_COMPILED === "undefined") {
			const { ensureSolidTransformPlugin } = yield* fromPromise(() => import("@opentui/solid/bun-plugin"));
			yield* fromSync(ensureSolidTransformPlugin);
		}
		return yield* fromPromise(() => import("./index.tsx"));
	});
}
