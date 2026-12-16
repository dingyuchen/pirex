// Only the live conversation that launched Hunk consumes this directory. The ordinary agent inbox ignores subdirectories.
import fs from "node:fs";
import path from "node:path";
import { attempt, Result } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readSubmission(file: string): string {
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.size > 65536) throw new Error("Invalid Hunk submission file");
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const record = JSON.parse(fs.readFileSync(fd, "utf8")) as { sessionId?: unknown } | null;
		const id = record?.sessionId;
		if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid Hunk session ID");
		return id;
	} finally {
		fs.closeSync(fd);
	}
}

export function createReviewInbox(
	inbox: string,
	onReview: (sessionId: string) => void,
	onError: (error: Error) => void,
): { dir: string; close(): void } {
	if (!inbox.trim()) throw new Error("Review inbox path must be non-empty");
	const dir = path.resolve(inbox, `hunk-${crypto.randomUUID()}`);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const seen = new Set<string>();
	let closed = false;

	function close(): void {
		if (closed) return;
		closed = true;
		clearInterval(timer);
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// Match InboxPump's cadence. The extension publishes by atomic rename and this directory has a single reader.
	const timer = setInterval(() => {
		const names = attempt(() => fs.readdirSync(dir));
		if (Result.isFailure(names)) {
			clearInterval(timer);
			onError(new Error(`Cannot read Hunk inbox: ${errorMessage(names.failure)}`));
			return;
		}
		for (const name of names.success) {
			if (closed) return;
			if (!name.endsWith(".json") || !uuid.test(name.slice(0, -5))) continue;
			const file = path.join(dir, name);
			const submission = attempt(() => {
				let sessionId: string;
				try {
					if (seen.has(name)) return;
					seen.add(name);
					sessionId = readSubmission(file);
				} finally {
					fs.rmSync(file, { recursive: true, force: true });
				}
				onReview(sessionId);
			});
			if (Result.isFailure(submission)) {
				onError(new Error(`Hunk submission failed: ${errorMessage(submission.failure)}`));
			}
		}
	}, 300);
	timer.unref();
	return { dir, close };
}

export function reviewPrompt(sessionId: string): string {
	if (!uuid.test(sessionId)) throw new Error("Invalid Hunk session ID");
	const session = `hunk session`;
	return [
		`Please reply to my Hunk review. Target only session ${sessionId}, never --repo. See hunk skill show for help.`,
		`Read the context with ${session} review ${sessionId} --include-notes --json and ${session} comment list ${sessionId} --type all --json.`,
		`Reply inline to each outstanding user comment and follow-up with ${session} comment add ${sessionId} --reply-to <note-id> --summary <text>. Skip already answered comments.`,
		"Do not make unrequested edits. If this session has closed, tell me here.",
	].join("\n");
}
