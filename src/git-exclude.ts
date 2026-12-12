// Keep Pirex's state directory out of version control without touching the user's `.gitignore`: when a run is
// created in a git work tree and its state directory lies inside it, add the directory to the repository's
// `info/exclude` (shared by every worktree), unless git already ignores it there.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const git = (cwd: string, args: readonly string[]): { status: number | null; stdout: string } => {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
	return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
};

/**
 * Make git ignore `stateDir` (an existing directory) when it is inside the git work tree holding `workspace`. Returns
 * the line added to `info/exclude`, or undefined when nothing was needed or possible: no git, not a work tree, the state
 * directory outside it, already ignored, or already listed. Never throws.
 */
export function excludeStateDir(workspace: string, stateDir: string): string | undefined {
	try {
		const found = git(workspace, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
		if (found.status !== 0) return undefined;
		const [top, common] = found.stdout.split("\n");
		if (!top || !common) return undefined;
		const topLevel = fs.realpathSync(top);
		const relative = path.relative(topLevel, fs.realpathSync(stateDir));
		if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
		const posix = relative.split(path.sep).join("/");
		// 0: ignored; 1: not ignored; anything else: git could not tell, so leave the file alone.
		const ignored = git(topLevel, ["check-ignore", "-q", "--no-index", `${posix}/`]).status;
		if (ignored !== 1) return undefined;
		const line = `/${posix.replace(/([*?[\\])/g, "\\$1")}/`;
		const exclude = path.join(path.resolve(workspace, common), "info", "exclude");
		const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
		// Listed but not ignored (a `.gitignore` re-includes it): the user decided; don't add it again.
		if (current.split("\n").some((entry) => entry.trim() === line)) return undefined;
		fs.mkdirSync(path.dirname(exclude), { recursive: true });
		const separator = current === "" || current.endsWith("\n") ? "" : "\n";
		fs.appendFileSync(exclude, `${separator}# Pirex run state\n${line}\n`);
		return line;
	} catch {
		return undefined;
	}
}
