// Keep Pirex's state directory out of version control without touching the user's `.gitignore`: when a run is
// created in a git work tree and its state directory lies inside it, add the directory to the repository's
// `info/exclude` (shared by every worktree), unless git already ignores it there.
import fs from "node:fs";
import path from "node:path";
import { attempt, Result } from "./effect.ts";
import { leavesDir } from "./fsutil.ts";

const git = (cwd: string, args: readonly string[]): { status: number | null; stdout: string } => {
	const command = attempt(() => {
		// Two quick queries (rev-parse, check-ignore), bounded to 5 s each, once when a run is created.
		// oxlint-disable-next-line pirex/no-spawn-sync
		const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: 5000,
		});
		return { status: result.exitCode, stdout: result.stdout.toString("utf8") };
	});
	return Result.getOrElse(command, () => ({ status: null, stdout: "" }));
};

/**
 * Make git ignore `stateDir` (an existing directory) when it is inside the git work tree holding `workspace`. Returns
 * the line added to `info/exclude`, or undefined when nothing was needed or possible: no git, not a work tree, the state
 * directory outside it, already ignored, or already listed. Never throws.
 */
export function excludeStateDir(workspace: string, stateDir: string): string | undefined {
	const excluded = attempt(() => {
		const found = git(workspace, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
		if (found.status !== 0) return undefined;
		const [top, common] = found.stdout.split("\n");
		if (!top || !common) return undefined;
		const topLevel = fs.realpathSync(top);
		const relative = path.relative(topLevel, fs.realpathSync(stateDir));
		if (!relative || leavesDir(relative)) return undefined;
		const posix = relative.split(path.sep).join("/");
		// 0: ignored; 1: not ignored; anything else: git could not tell, so leave the file alone.
		const ignored = git(topLevel, ["check-ignore", "-q", "--no-index", `${posix}/`]).status;
		if (ignored !== 1) return undefined;
		const line = `/${posix.replace(/([*?[\\])/g, "\\$1")}/`;
		const exclude = path.join(path.resolve(workspace, common), "info", "exclude");
		const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
		// Listed but not ignored (a `.gitignore` re-includes it): the user decided; don't add it again.
		if (current.split("\n").some(entry => entry.trim() === line)) return undefined;
		fs.mkdirSync(path.dirname(exclude), { recursive: true });
		const separator = current === "" || current.endsWith("\n") ? "" : "\n";
		fs.appendFileSync(exclude, `${separator}# Pirex run state\n${line}\n`);
		return line;
	});
	return Result.getOrUndefined(excluded);
}
