// Program Resume Protocol (OSC 7577). Only the interactive pane registers a command.
// Keep the pane token out of child processes and never embed user prompts or shell code.
import { attempt, Result } from "./effect.ts";
import { realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { findExecutable } from "./fsutil.ts";
import { PIREX_COMMAND } from "./pane.ts";

let token: string | undefined;
export function takeResumeToken(): void {
	token = process.env["OSC7577_TOKEN"];
	delete process.env["OSC7577_TOKEN"];
}

/**
 * The `pirex` on PATH when it is this installation, so the command stays the same when Bun or the checkout moves.
 * Bun resolves the link before Pirex starts, so it is looked up again here. Otherwise, the full command.
 * That includes a source install on Windows: its `pirex` is a `.cmd`, which Rex cannot start when a path has a space.
 */
export function resumeCommand(): readonly string[] {
	const link = findExecutable("pirex");
	const own = PIREX_COMMAND.at(-1);
	if (!link || !own) return PIREX_COMMAND;
	const same = attempt(() => realpathSync(link) === realpathSync(own));
	return Result.isSuccess(same) && same.success ? [link] : PIREX_COMMAND;
}

const base64 = (arg: string) => Buffer.from(arg).toString("base64");
export type ResumeTarget = { runDir: string; cwd: string; childId?: string };

export function resumeSequence(secret: string, pid: number, time: number, target?: ResumeTarget): string {
	if (!/^[A-Za-z0-9_-]{22,64}$/.test(secret)) return "";
	if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(time) || time < 0) return "";
	let body = `pid=${pid}:time=${time}`;
	if (target) {
		if (!target.runDir) return "";
		const args = [...resumeCommand(), "attach", path.resolve(target.runDir)];
		if (target.childId) args.push("--child", target.childId);
		if (!path.isAbsolute(target.cwd) || [...args, target.cwd].some(arg => /\p{Cc}/u.test(arg))) return "";
		body += `:argv=${args.map(base64).join(",")}:cwd=${base64(target.cwd)}`;
	} else body += ":clear=1";
	const mac = new Bun.CryptoHasher("sha256").update(body + ":" + secret).digest("hex");
	return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

/** Replace this process's report, or clear it when leaving the pane intentionally. */
export function reportResume(target?: ResumeTarget): void {
	if (!token || !process.stdout.isTTY || process.stdout.destroyed) return;
	const sequence = resumeSequence(token, process.pid, Math.floor(Date.now() / 1000), target);
	if (!sequence) return;
	const bytes = Buffer.from(sequence, "utf8");
	// A disappearing terminal must not prevent cleanup.
	attempt(() => {
		for (let offset = 0; offset < bytes.length;) {
			const written = writeSync(1, bytes, offset, bytes.length - offset);
			if (written <= 0) break;
			offset += written;
		}
	});
}
