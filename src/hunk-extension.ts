// The compiled Pirex binary writes this standalone ESM module into each launch's review directory.
export const hunkExtensionSource = `import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function submit() {
	const dir = process.env.PIREX_REVIEW_DIR;
	if (!dir || !path.isAbsolute(dir) || !(await fs.lstat(dir)).isDirectory()) {
		throw new Error("Invalid PIREX_REVIEW_DIR.");
	}

	// Multiple agents can review the same checkout. Only the PID identifies this particular window.
	const { stdout } = await run(process.env.PIREX_HUNK_BIN || "hunk", ["session", "list", "--json"], {
		timeout: 10000, maxBuffer: 4 * 1024 * 1024,
	});
	const sessionId = JSON.parse(stdout).sessions.find(s => s.pid === process.pid)?.sessionId;
	if (!sessionId) throw new Error("This window is not registered with the Hunk daemon.");

	const id = randomUUID();
	const tmp = path.join(dir, "." + id + ".tmp");
	try {
		await fs.writeFile(tmp, JSON.stringify({ sessionId }), { flag: "wx", mode: 0o600 });
		await fs.rename(tmp, path.join(dir, id + ".json"));
	} catch (error) {
		await fs.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

export default function (hunk) {
	let submitting = false;
	hunk.registerCommand(
		{ id: "submit-review", title: "Submit saved review comments to Pirex", key: "ctrl+enter" },
		async ctx => {
			if (submitting) return ctx.notify("Already sending review to Pirex.", "info");
			submitting = true;
			try {
				await submit();
				ctx.notify("Sent saved review comments to Pirex.", "info");
			} catch (error) {
				const reason = error.code === "ENOENT" ? "Check that the Pirex conversation is still open and Hunk is installed." : error.message;
				ctx.notify("Could not send review to Pirex: " + reason, "error");
			} finally {
				submitting = false;
			}
		},
	);
}
`;
