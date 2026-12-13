// Program Resume Protocol (OSC 7577). Only the interactive pane registers a command.
// Keep the pane token out of child processes and never embed user prompts or shell code.
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import path from "node:path";
import { PIREX_COMMAND } from "./pane.js";

let token: string | undefined;
export function takeResumeToken(): void {
	token = process.env["OSC7577_TOKEN"];
	delete process.env["OSC7577_TOKEN"];
}

const base64 = (arg: string) => Buffer.from(arg).toString("base64");
export type ResumeTarget = { runDir: string; cwd: string; childId?: string };

export function resumeSequence(secret: string, pid: number, time: number, target?: ResumeTarget): string {
	if (!/^[A-Za-z0-9_-]{22,64}$/.test(secret)) return "";
	let body = `pid=${pid}:time=${time}`;
	if (target) {
		const args = [...PIREX_COMMAND, "attach", path.resolve(target.runDir)];
		if (target.childId) args.push("--child", target.childId);
		if (!path.isAbsolute(target.cwd) || [...args, target.cwd].some(arg => /\p{Cc}/u.test(arg))) return "";
		body += `:argv=${args.map(base64).join(",")}:cwd=${base64(target.cwd)}`;
	} else body += ":clear=1";
	const mac = createHash("sha256")
		.update(body + ":" + secret)
		.digest("hex");
	return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

export function registerResume(target: ResumeTarget): (() => void) | undefined {
	if (!token || !process.stdout.isTTY) return;
	const secret = token;
	const report = (value?: ResumeTarget) => {
		const sequence = resumeSequence(secret, process.pid, Math.floor(Date.now() / 1000), value);
		if (!sequence) return false;
		try {
			return writeSync(1, sequence) === sequence.length;
		} catch {
			return false; // A disappearing terminal must not prevent cleanup.
		}
	};
	return report(target)
		? () => {
				report();
			}
		: undefined;
}
