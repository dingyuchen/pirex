// What the fake ACP agent received: `pirex-fixture/prompts.jsonl` in its session's cwd, one line per prompt, each block
// described without its payload (type, MIME type, byte count, SHA-256, URI). Read back checked against its schema.
import fs from "node:fs";
import path from "node:path";
import { arr, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { parseRecord, recordKind } from "../../src/domain.js";

const open = { open: true } as const;

export const PromptBlockSchema = obj(
	{
		type: str(),
		mimeType: opt(str()),
		bytes: opt(num()),
		sha256: opt(str()),
		uri: opt(str()),
		name: opt(str()),
		text: opt(str()),
	},
	open,
);
export type PromptBlock = Static<typeof PromptBlockSchema>;
const PromptRecordSchema = obj({ sessionId: str(), blocks: arr(PromptBlockSchema) }, open);
export type PromptRecord = Static<typeof PromptRecordSchema>;
const PromptRecord = recordKind("fake agent prompt record", PromptRecordSchema);

/** Every prompt the fake agent received with `cwd` as its session's directory, oldest first. */
export function readPromptLog(cwd: string): PromptRecord[] {
	const file = path.join(cwd, "pirex-fixture", "prompts.jsonl");
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line, i) => {
			const value: unknown = JSON.parse(line);
			return parseRecord(PromptRecord, value, `${file} line ${i + 1}`);
		});
}
