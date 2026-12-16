import { attempt, Result } from "./effect.ts";
import fs from "node:fs";
import path from "node:path";
import type { ChildWorktree } from "./domain.ts";

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
	return result.stdout.toString().replace(/\n$/, "");
}

/** Start at the delegating pane's committed HEAD, keeping its position within the repository. */
export function createWorktree(
	parentWorkspace: string,
	worktreeDir: string,
	branch: string,
): {
	worktree: ChildWorktree;
	workspace: string;
} {
	const repo = attempt(() => ({
		repoRoot: git(parentWorkspace, "rev-parse", "--show-toplevel"),
		baseCommit: git(parentWorkspace, "rev-parse", "--verify", "HEAD^{commit}"),
	}));
	if (Result.isFailure(repo))
		throw new Error("worktree requires a Git repository with at least one commit", { cause: repo.failure });
	const { repoRoot, baseCommit } = repo.success;
	const relative = path.relative(repoRoot, fs.realpathSync(parentWorkspace));
	const worktree = { path: worktreeDir, branch, baseCommit, repoRoot };
	const workspace = path.join(worktreeDir, relative);
	const existed = fs.existsSync(worktreeDir);
	const added = attempt(() => {
		git(repoRoot, "worktree", "add", "-b", branch, worktreeDir, baseCommit);
		if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory())
			throw new Error(`workspace ${relative} is missing from the worktree at HEAD`);
	});
	if (Result.isFailure(added)) {
		// A post-checkout hook can fail after Git registered the worktree. Never remove a pre-existing checkout.
		if (!existed && fs.existsSync(path.join(worktreeDir, ".git")))
			removeWorktree(worktree, { deleteBranchIfMerged: true });
		throw added.failure;
	}
	return { worktree, workspace };
}

export function inspectWorktree({ path: dir, baseCommit }: ChildWorktree): {
	exists: boolean;
	commitsAhead: number;
	dirty: number;
	branch?: string;
} {
	const missing = { exists: false, commitsAhead: 0, dirty: 0 };
	return Result.getOrElse(
		attempt(() => {
			// A missing .git file would otherwise make Git report the enclosing workspace's status.
			if (!fs.existsSync(path.join(dir, ".git"))) return missing;
			const branch = git(dir, "branch", "--show-current");
			const commitsAhead = Number(git(dir, "rev-list", "--count", `${baseCommit}..HEAD`));
			const status = git(dir, "status", "--porcelain");
			return {
				exists: true,
				commitsAhead,
				dirty: status ? status.split("\n").length : 0,
				...(branch ? { branch } : {}),
			};
		}),
		() => missing,
	);
}

/** Best effort, including when someone already removed the checkout. Leave unmerged branches for review. */
export function removeWorktree(
	{ repoRoot, path: dir, branch }: ChildWorktree,
	{ deleteBranchIfMerged = false }: { deleteBranchIfMerged?: boolean } = {},
): void {
	// Git refuses to delete a branch with outstanding commits or a checkout still in use.
	attempt(() => {
		if (fs.existsSync(dir)) git(repoRoot, "worktree", "remove", "--force", dir);
		else git(repoRoot, "worktree", "prune");
		if (deleteBranchIfMerged) git(repoRoot, "branch", "-d", "--", branch);
	});
}
