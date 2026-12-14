// The harness starts MCP in another process. Pass the display to the owning pane on disk:
// ACP clients may omit the tool result, and image bytes shouldn't make a round trip through the model.
import fs from "node:fs";
import path from "node:path";
import { attachmentsDir, checkToolPath, importFile, LIMITS } from "./attachments.js";
import { Records, type RunManifest, type TranscriptEntry } from "./domain.js";
import { readRecordLenient, writeJsonAtomic } from "./fsutil.js";

const inbox = (transcript: string) => path.join(path.dirname(transcript), "display");
let sequence = 0;

export function postDisplay(
	transcript: string,
	runDir: string,
	run: RunManifest,
	args: Record<string, unknown>,
	workspace = run.workspace,
): void {
	const file = args["path"];
	const text = args["markdown"];
	if ((file !== undefined && typeof file !== "string") || (text !== undefined && typeof text !== "string")) {
		throw new Error("path and markdown must be strings");
	}
	if (!file?.trim() && !text?.trim()) throw new Error("supply an image path, markdown, or both");
	if (text && Buffer.byteLength(text) > LIMITS.maxInlineText) throw new Error("markdown exceeds 256 KiB");
	const entry: TranscriptEntry = { at: new Date().toISOString(), kind: "media", ...(text?.trim() ? { text } : {}) };
	if (file?.trim()) {
		checkToolPath(file, runDir, run, workspace);
		entry.attachments = [importFile(file, attachmentsDir(transcript), { cwd: workspace, imageOnly: true })];
	}
	const name = Date.now() + "-" + process.pid + "-" + String(sequence++).padStart(8, "0") + ".json";
	writeJsonAtomic(path.join(inbox(transcript), name), entry);
}

/** Only the pane holding the conversation lock consumes displays, including any left by a restart. */
export function drainDisplays(transcript: string, show: (entry: TranscriptEntry) => void): void {
	const dir = inbox(transcript);
	if (!fs.existsSync(dir)) return;
	for (const name of fs.readdirSync(dir).sort()) {
		if (!/^\d+-\d+-\d+\.json$/.test(name)) continue;
		const file = path.join(dir, name);
		const entry = readRecordLenient(Records.transcript, file);
		if (
			entry?.kind !== "media" ||
			entry.attachments?.some(a => a.kind !== "image" || path.dirname(a.path) !== attachmentsDir(transcript))
		)
			continue;
		show(entry);
		fs.unlinkSync(file);
	}
}

// Claude Code, Codex and ACP use different spellings for MCP tools.
export const isDisplay = (name: string): boolean =>
	/^(?:display$|(?:mcp__)?pirex(?:__|[.:/ ]\s*)display(?:$|[ (]))/i.test(name.trim());
