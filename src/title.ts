// Terminal window/tab titles (OSC 0) for interactive Pirex instances.
//
// `ChatUI` sets the title through OpenTUI (`renderer.setTerminalTitle`), which clears it automatically on destroy.
// `withTerminalTitle` sets the same OSC 0 sequence before the agent finishes starting up so new Rex panes show their
// task name right away instead of the wrapper shell, and clears it on early exit if the UI never opened.
import { attempt, Effect, Result } from "./effect.ts";
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readJson } from "./fsutil.ts";
import { runPaths } from "./layout.ts";
import { displaySafe } from "./attachments.ts";

/** Abbreviate a path under `$HOME` with `~`. */
export function shortWorkspace(workspace: string): string {
	const home = homedir();
	return workspace === home || workspace.startsWith(home + path.sep) ? "~" + workspace.slice(home.length) : workspace;
}

/** Single-line, control-free terminal title safe for OSC 0. */
export function terminalTitle(text: string): string {
	return displaySafe(text.replace(/\s+/g, " ").trim(), 80);
}

/** Saved titles are optional and never trusted as terminal output. */
export function savedTerminalTitle(runDir: string): string | undefined {
	return Result.getOrUndefined(
		attempt(() => {
			const value = readJson(runPaths(runDir).title);
			return typeof value === "string" ? terminalTitle(value) || undefined : undefined;
		}),
	);
}

/** Terminal title for an interactive parent pane. */
export function parentTerminalTitle(workspace: string): string {
	return terminalTitle(`pirex ${shortWorkspace(workspace)}`);
}

/** Terminal title for an interactive child pane: its delegated name, or `pirex <childId>` when unnamed. */
export function childTerminalTitle(childId: string, name?: string): string {
	return terminalTitle(name || `pirex ${childId}`);
}

/** OSC 0 escape sequence setting the terminal title, or clearing it when `title` is empty. */
export function terminalTitleSequence(title: string): string {
	return `\x1b]0;${title ? terminalTitle(title) : ""}\x07`;
}

type TerminalTitleOptions = {
	write?: ((seq: string) => void) | undefined;
	isTTY?: boolean | undefined;
};

/** Write an OSC 0 terminal title to stdout when stdout is a TTY (best-effort). */
export function writeTerminalTitle(
	title: string,
	{ write = seq => void writeSync(1, seq), isTTY = Boolean(process.stdout.isTTY) }: TerminalTitleOptions = {},
): void {
	if (!isTTY) return;
	// A disappearing terminal must not interrupt startup or cleanup.
	attempt(() => write(terminalTitleSequence(title)));
}

/** Set an OSC 0 title around `fn` when on a TTY, and clear it when `fn` finishes or throws. */
export function withTerminalTitle<T, E, R>(
	title: string | undefined,
	fn: () => Effect.Effect<T, E, R>,
	options?: TerminalTitleOptions,
): Effect.Effect<T, E, R> {
	const safe = title ? terminalTitle(title) : "";
	if (!safe) return Effect.suspend(fn);
	return Effect.acquireUseRelease(
		Effect.sync(() => writeTerminalTitle(safe, options)),
		fn,
		() => Effect.sync(() => writeTerminalTitle("", options)),
	);
}
