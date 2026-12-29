// Hunk `/diff` launcher: creates a private per-launch review inbox under the invoking conversation's `inbox/`,
// writes the embedded Hunk extension to `<dir>/extension.mjs`, and opens a focused Hunk pane in the run's Rex session.
// Any unavailability or launch failure cleans up the per-launch directory and reports a fallback reason so `/diff`
// can display the local Git diff instead.
import fs from "node:fs";
import path from "node:path";
import { attempt, Effect, Result } from "@/effect.ts";
import { commandArgv, errorMessage, findExecutable } from "@/fsutil.ts";
import { hunkExtensionSource } from "./extension.ts";
import { createReviewInbox, reviewPrompt } from "./inbox.ts";
import * as rex from "@/rex.ts";

/** Readability targets for each pane, allowing one cell for the divider. */
export function hunkPosition(columns: number, rows: number) {
	if (columns >= 2 * 80 + 1 && rows >= 16) return "right";
	if (columns >= 80 && rows >= 2 * 16 + 1) return "below";
	return "float";
}

/** The Hunk CLI Pirex runs: `$PIREX_HUNK_BIN`, else `hunk` on PATH. */
export const HUNK_BIN = (): string => process.env["PIREX_HUNK_BIN"] || "hunk";

/** Build the `hunk diff` argv for a launch. */
export function hunkDiffArgv(hunkBin: string, extensionPath: string, staged: boolean): string[] {
	return commandArgv(hunkBin, ["diff", "--watch", ...(staged ? ["--staged"] : []), "--extension", extensionPath]);
}

export type DiffLaunchCallbacks = {
	/** Called when the user submits review comments from Hunk; receives the turn prompt to send to the originating conversation. */
	readonly onReview: (prompt: string) => void;
	/** Called on an inbox error after launch. */
	readonly onError: (error: Error) => void;
};

export type DiffLaunchResult =
	| {
			readonly ok: true;
			readonly close: () => void;
			readonly placement?: rex.Placement;
	  }
	| {
			readonly ok: false;
			readonly reason: string;
	  };

/** Launch `/diff` (or `/diff --staged`) in an interactive reviewer, or report why it is unavailable. */
export type DiffLauncher = (
	options: { readonly staged: boolean; readonly signal: AbortSignal } & DiffLaunchCallbacks,
) => Effect.Effect<DiffLaunchResult, unknown>;

export type HunkLaunchTarget = {
	readonly rexSessionId: string | (() => string);
	/** Optional recovery hook when `rexSessionId` no longer exists in Rex. */
	readonly rebindRexSession?: (failedSessionId: string) => Effect.Effect<string | undefined, unknown>;
	readonly cwd: string;
	/** Existing Pirex conversation inbox directory (`<runDir>/inbox` or `<childDir>/inbox`). */
	readonly inbox: string;
};

export type HunkLaunchDeps = {
	readonly hunkBin?: () => string;
	readonly findExecutable?: (command: string) => string | undefined;
	readonly runInSession?: typeof rex.runInSession;
};

/**
 * Create a `/diff` launcher bound to one conversation's Rex session, workspace, and inbox directory.
 * Each invocation creates its own unique per-launch review directory, writes `<dir>/extension.mjs`, and opens a
 * focused Hunk pane with `PIREX_REVIEW_DIR` pointing at `<dir>`.
 */
export function hunkDiffLauncher(target: HunkLaunchTarget, deps: HunkLaunchDeps = {}): DiffLauncher {
	const getHunkBin = deps.hunkBin ?? HUNK_BIN;
	const resolveBin = deps.findExecutable ?? findExecutable;
	const runInSession = deps.runInSession ?? rex.runInSession;

	return ({ staged, signal, onReview, onError }) =>
		Effect.gen(function* () {
			if (signal.aborted) return { ok: false, reason: "pane closed" };
			const requestedBin = getHunkBin();
			const hunkBin = resolveBin(requestedBin);
			if (!hunkBin) return { ok: false, reason: `${requestedBin} not found` };

			const inbox = attempt(() => createReviewInbox(target.inbox, id => onReview(reviewPrompt(id)), onError));
			if (Result.isFailure(inbox)) return { ok: false, reason: errorMessage(inbox.failure) };
			const review = inbox.success;
			const close = () => {
				signal.removeEventListener("abort", close);
				review.close();
			};
			signal.addEventListener("abort", close, { once: true });
			const failed = (error: unknown): DiffLaunchResult => {
				close();
				return { ok: false, reason: errorMessage(error) };
			};
			const setup = attempt(() => {
				const extensionPath = path.join(review.dir, "extension.mjs");
				fs.writeFileSync(extensionPath, hunkExtensionSource, { mode: 0o600 });
				const launchIn = (sessionId: string) =>
					runInSession(sessionId, hunkDiffArgv(hunkBin, extensionPath, staged), {
						cwd: target.cwd,
						label: staged ? "pirex diff --staged" : "pirex diff",
						focus: true,
						pane: {
							position: hunkPosition(process.stdout.columns, process.stdout.rows),
							anchor: process.env["REX_BLOCK"]?.trim(),
						},
						env: { PIREX_REVIEW_DIR: review.dir, PIREX_HUNK_BIN: hunkBin },
					});
				const sessionId = typeof target.rexSessionId === "function" ? target.rexSessionId() : target.rexSessionId;
				return { sessionId, launchIn };
			});
			if (Result.isFailure(setup)) return failed(setup.failure);
			const { sessionId, launchIn } = setup.success;
			const launch = yield* Effect.result(
				launchIn(sessionId).pipe(
					Effect.catch(error =>
						Effect.gen(function* () {
							if (signal.aborted || !rex.isTargetNotFound(error) || !target.rebindRexSession)
								return yield* Effect.fail(error);
							const rebound = yield* target.rebindRexSession(sessionId);
							if (signal.aborted || !rebound || rebound === sessionId) return yield* Effect.fail(error);
							return yield* launchIn(rebound);
						}),
					),
					Effect.onInterrupt(() => Effect.sync(close)),
				),
			);
			if (Result.isFailure(launch)) return failed(launch.failure);
			if (signal.aborted) return { ok: false, reason: "pane closed" };
			return { ok: true, placement: launch.success, close };
		});
}
