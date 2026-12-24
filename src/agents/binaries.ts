import { commandArgv, findExecutable } from "@/fsutil.ts";
import { COMPILED } from "@/pane.ts";

/** The binary Pirex runs as Codex: `$PIREX_CODEX_BIN`, else `codex` on PATH. */
export const codexBin = (): string => process.env["PIREX_CODEX_BIN"] || "codex";
export const opencodeBin = (): string => process.env["PIREX_OPENCODE_BIN"] || "opencode";

/**
 * `$PIREX_CLAUDE_BIN`, else `claude` on PATH, else undefined: the SDK's bundled Claude Code, which only Pirex run from
 * source can use (see `claudeUnavailable`).
 */
export function claudeBin(): string | undefined {
	return process.env["PIREX_CLAUDE_BIN"] || findExecutable("claude");
}

/** What the Agent SDK should run: `claudeBin()`, or on Windows the program behind npm's `claude.cmd`. */
export function claudeExecutable(): string | undefined {
	const bin = claudeBin();
	return bin && commandArgv(bin, []).at(-1);
}

/**
 * Why Pirex cannot run Claude, or undefined when it can. The SDK ships Claude Code as a per-platform package that a
 * compiled `pirex` binary cannot find, so the compiled binary needs `claude` on PATH or `$PIREX_CLAUDE_BIN`.
 */
export function claudeUnavailable(): string | undefined {
	if (COMPILED && claudeBin() === undefined) {
		return "Claude Code not found: install `claude` on PATH or set PIREX_CLAUDE_BIN (the pirex binary cannot use the SDK's bundled Claude Code)";
	}
	return undefined;
}
