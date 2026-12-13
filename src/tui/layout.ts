import { basename } from "node:path";
import type { Attachment, TranscriptEntry } from "../domain.js";

export const gutter = (width: number) => (width >= 100 ? 12 : width >= 60 ? 6 : 2);
export const agentLabel = (ref: string) => ref.split(":")[0]!;
export const attachmentKey = (a: Attachment) => a.sha256 + "\0" + a.name;
export const foldedByDefault = (e: TranscriptEntry) => e.kind === "media" && e.id !== undefined;

export function clock(at: string): string {
	const date = new Date(at);
	return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
}

// Read old transcripts as well as deliveries with explicit sender metadata.
export function parseDelivery(text: string) {
	const header = /^\[Pirex\] Child (\S+) \((.+?)\), task: (.*)\n/.exec(text);
	if (!header) return;
	const sender = { childId: header[1]!, agent: header[2]!, summary: header[3]! };
	const body = text.slice(header[0].length);
	const missing =
		/^Its worker went missing and was not relaunched again: (.*?)\. Nothing more will come from it\.$/s.exec(body);
	if (missing) return { ...sender, status: "worker missing: " + missing[1], answer: "", warning: undefined };
	const match =
		/^(Finished|Ended [\s\S]*?)\.\n(?:(Warning: .*?)\n)?(?:It sent back \d+ images?, attached to this message\.\n)?(?:Its final message:\n([\s\S]*)|It gave no final message\.)$/.exec(
			body,
		);
	if (!match) return;
	return {
		...sender,
		status: match[1]!.replace(/^./, c => c.toLowerCase()),
		warning: match[2],
		answer: match[3] ?? "",
	};
}

export function speakerOf(e: TranscriptEntry, ctx: { child: boolean }) {
	switch (e.kind) {
		case "busy":
			return "hidden";
		case "idle":
			return e.status && e.status !== "completed" ? "system" : "hidden";
		case "notice":
		case "handoff":
			return "system";
		case "task":
			return ctx.child ? "parent" : "you";
		case "user":
		case "steer":
			return "you";
		// Another agent's message or reply (messages.ts), or a child's result.
		case "pirex":
			return e.name === "message" || e.name === "reply"
				? "peer"
				: e.from || parseDelivery(e.text ?? "")
					? "child"
					: "pirex";
		default:
			return "agent";
	}
}

export function originOf(a: Attachment, e: TranscriptEntry): string {
	const child = e.from ?? (e.kind === "pirex" ? parseDelivery(e.text ?? "")?.childId : undefined);
	if (child) return "from " + child;
	if (e.kind === "media") return foldedByDefault(e) ? "from tool" : "from agent";
	if (a.source === "clipboard" || a.source === "paste") return "pasted";
	return basename(a.source ?? "");
}
