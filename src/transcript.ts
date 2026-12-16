import { attempt, Result } from "./effect.ts";
import type { TurnOutcome } from "./agents/types.ts";
import { LIMITS } from "./attachments.ts";
import { Records, type Attachment, type TranscriptEntry } from "./domain.ts";
import { readText } from "./fsutil.ts";

/** Every entry of a transcript file (none when it does not exist); malformed lines are skipped. */
export function readTranscript(file: string, { strict = false } = {}): TranscriptEntry[] {
	const text = attempt(() => readText(file) ?? "");
	if (Result.isFailure(text)) {
		if (strict) throw text.failure;
		return [];
	}
	return text.success.split("\n").flatMap(line => {
		if (!line.trim()) return [];
		return Result.getOrElse(
			attempt(() => {
				const value: unknown = JSON.parse(line);
				return Records.transcript.check(value) ? [value] : [];
			}),
			() => [],
		);
	});
}

/** Whether the transcript ends inside a busy period: the work was cut off when the process ended. */
export function endsBusy(entries: readonly TranscriptEntry[]): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		const kind = entries[i]?.kind;
		if (kind === "idle") return false;
		// Prompts are appended before session.send can emit busy.
		if (kind === "busy" || kind === "task" || kind === "user" || kind === "pirex") return true;
	}
	return false;
}

/** An idle entry stores the error, if any. The answer comes from a separate message entry. */
export function outcomeFromIdle(idle: TranscriptEntry, text: string): TurnOutcome {
	const status = idle.status === "failed" || idle.status === "interrupted" ? idle.status : "completed";
	return {
		status,
		text,
		...(idle.text ? { error: idle.text } : {}),
		...(idle.failure ? { failure: idle.failure } : {}),
	};
}

/** The last `max` images sent by the agent from entry `from` onward, in transcript order. */
export function mediaSince(
	entries: readonly TranscriptEntry[],
	from: number,
	max: number = LIMITS.maxResultImages,
): Attachment[] {
	if (max <= 0) return [];
	const found = entries
		.slice(Math.max(0, from))
		.flatMap(entry => (entry.kind === "media" ? (entry.attachments ?? []) : []));
	return found.filter(attachment => attachment.kind === "image").slice(-max);
}
