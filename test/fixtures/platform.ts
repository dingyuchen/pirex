// What the tests need done differently on Windows.
import fs from "node:fs";
import path from "node:path";
import { attempt, Result } from "@/effect.ts";

export const WINDOWS = process.platform === "win32";

let gitShell: string | undefined;
/** A POSIX shell: on Windows the one Git brings, which also runs Git's hooks. */
export function shell(): string {
	if (!WINDOWS) return "/bin/sh";
	if (gitShell) return gitShell;
	const { stdout } = Bun.spawnSync(["git", "--exec-path"]);
	return (gitShell = path.resolve(stdout.toString().trim(), "../../../bin/sh.exe"));
}

/** Shell text that expands to the PID the operating system knows the shell by. */
export const SHELL_PID = WINDOWS ? "$(cat /proc/$$/winpid)" : "$$";

/**
 * Write an executable script whose first line names `/bin/sh` or this Bun, and return the command that runs it: `file`
 * itself, or on Windows, which has no such line, a `.cmd` beside it.
 */
export function writeScript(file: string, source: string): string {
	if (!WINDOWS) {
		fs.writeFileSync(file, source, { mode: 0o755 });
		return file;
	}
	const isShell = source.startsWith("#!/bin/sh");
	const script = `${file}.${isShell ? "sh" : "ts"}`;
	fs.writeFileSync(script, source.replace(/^#!.*\n/, ""));
	const run = isShell ? [shell()] : [process.execPath, "--no-env-file", "--config=NUL"];
	const command = `${file}.cmd`;
	fs.writeFileSync(command, `@${[...run, script].map(arg => `"${arg}"`).join(" ")} %*\r\n`);
	return command;
}

/** Link `link` to the directory `target`. Windows lets every user make a junction. */
export function linkDir(target: string, link: string): void {
	fs.symlinkSync(target, link, WINDOWS ? "junction" : undefined);
}

/**
 * Link `link` to the file `target`, and return whether it could. Windows reserves this for administrators and Developer
 * Mode, so without either the caller leaves out what it says about file links. CI has the privilege.
 */
export function linkFile(target: string, link: string): boolean {
	const linked = attempt(() => fs.symlinkSync(target, link, "file"));
	if (Result.isSuccess(linked)) return true;
	if (WINDOWS && (linked.failure as NodeJS.ErrnoException).code === "EPERM") return false;
	throw linked.failure;
}

/** Create a FIFO, which only POSIX file systems have, and return whether it could. */
export function makeFifo(file: string): boolean {
	if (WINDOWS) return false;
	const made = Bun.spawnSync(["mkfifo", file]);
	if (made.exitCode !== 0) throw new Error(made.stderr.toString());
	return true;
}

/** Assert-friendly permission bits. Windows has none; there the directory's access list decides. */
export const permissions = (file: string, onWindows: number): number =>
	WINDOWS ? onWindows : fs.statSync(file).mode & 0o777;

/**
 * Delete a directory a test used. Windows refuses while a process that is still exiting has its working directory or
 * a file in it.
 */
export async function removeDir(dir: string): Promise<void> {
	for (let tries = 0; ; tries++) {
		const removed = attempt(() => fs.rmSync(dir, { recursive: true, force: true }));
		if (Result.isSuccess(removed)) return;
		if (!WINDOWS || tries >= 100) throw removed.failure;
		await Bun.sleep(50);
	}
}
