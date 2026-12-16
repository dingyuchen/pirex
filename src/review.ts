// Local review commands. Their output stays in the UI, outside the agent conversation.
import { Effect, fromSync } from "./effect.ts";
import { commandOutput } from "./fsutil.ts";
import { displaySafe } from "./attachments.ts";
import type { TranscriptEntry } from "./domain.ts";
import { clock } from "./tui/layout.ts";

export function gitReview(cwd: string, action: "changes" | "diff", staged = false): Effect.Effect<string[], unknown> {
	return Effect.gen(function* () {
		const args =
			action === "changes"
				? ["status", "--short", "--branch"]
				: ["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...(staged ? ["--cached"] : []), "--"];
		const proc = yield* fromSync(() =>
			Bun.spawn(["git", "--no-pager", "--no-optional-locks", ...args], {
				cwd,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				maxBuffer: 4 * 1024 * 1024,
			}),
		);
		const { stdout, stderr, ok } = yield* commandOutput(proc);
		if (!ok) {
			return yield* Effect.fail(
				new Error(stderr.trim() || `git ${action} failed (${proc.signalCode ?? `code ${proc.exitCode}`})`),
			);
		}
		if (!stdout) return [staged ? "No staged changes" : "No unstaged changes to tracked files"];
		const lines = stdout.trimEnd().split("\n");
		const shown = lines.slice(0, 200).map(line => displaySafe(line.replaceAll("\t", "    "), 400));
		if (lines.length > shown.length)
			shown.push(`… ${lines.length - shown.length} more lines (open Git for the full output)`);
		return shown;
	});
}

export function findEntries(entries: readonly TranscriptEntry[], query: string): string[] {
	const needle = query.toLowerCase();
	const matches: string[] = [];
	for (let i = entries.length - 1; i >= 0 && matches.length < 20; i--) {
		const entry = entries[i]!;
		const text = [entry.name, entry.text, ...(entry.attachments ?? []).map(a => a.name)].filter(Boolean).join(" ");
		const index = text.toLowerCase().indexOf(needle);
		if (index < 0) continue;
		const snippet = text.slice(Math.max(0, index - 48)).replace(/\s+/g, " ");
		matches.push(`${clock(entry.at)} ${entry.kind}  ${index > 48 ? "…" : ""}${displaySafe(snippet, 160)}`);
	}
	return matches.reverse();
}
