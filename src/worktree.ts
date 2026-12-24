import { attempt, Effect, fromSync, Result } from "./effect.ts";
import fs from "node:fs";
import path from "node:path";
import type { ChildWorktree } from "./domain.ts";
import { commandOutput, realPath, sleep } from "./fsutil.ts";
import { trackProcessTree } from "./windows.ts";

/** Checking out a large repository, or a slow hook, can take minutes. */
const GIT_TIMEOUT_MS = 5 * 60_000;
/** How long an interrupted Git, and what it started, may take to exit before SIGKILL. */
const GIT_STOP_MS = 2000;

const WINDOWS = process.platform === "win32";
/** A checkout inside a run adds some 80 characters to every path, which can take it past Windows' usual limit of 260. */
const GIT_OPTIONS = WINDOWS ? ["-c", "core.longpaths=true"] : [];

/** End the process group `pid` leads, and wait until it is gone: until then it can still write to the checkout. */
const stopGroup = (pid: number) =>
	Effect.gen(function* () {
		const signal = (value: NodeJS.Signals | 0) => Result.isSuccess(attempt(() => process.kill(-pid, value)));
		const killAt = Date.now() + GIT_STOP_MS;
		let running = signal("SIGTERM");
		while (running && Date.now() < killAt) {
			yield* sleep(20);
			running = signal(0);
		}
		if (running) signal("SIGKILL");
	});

const git = Effect.fnUntraced(function* (cwd: string, ...args: string[]): Effect.fn.Return<string, unknown> {
	// Its own process group: Git checks files out and runs hooks in children that outlive it when only it is killed.
	const proc = yield* fromSync(() =>
		Bun.spawn(["git", ...GIT_OPTIONS, "-C", cwd, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			// A detached process on Windows has no console, so each of its children would open a window of its own.
			detached: !WINDOWS,
			windowsHide: true,
		}),
	);
	// Windows has no process groups to signal.
	const tree = WINDOWS ? trackProcessTree(proc.pid) : undefined;
	const { stdout, stderr, ok } = yield* commandOutput(proc).pipe(
		Effect.onInterrupt(() => tree?.stop ?? stopGroup(proc.pid)),
		Effect.timeoutOrElse({
			duration: GIT_TIMEOUT_MS,
			orElse: () => Effect.fail(new Error(`git ${args[0]} timed out`)),
		}),
		Effect.ensuring(Effect.sync(() => tree?.release())),
	);
	if (!ok) return yield* Effect.fail(new Error(stderr.trim() || `git ${args[0]} failed`));
	return stdout.replace(/\n$/, "");
});

/** Start at the delegating pane's committed HEAD, keeping its position within the repository. */
export const createWorktree = Effect.fnUntraced(function* (
	parentWorkspace: string,
	worktreeDir: string,
	branch: string,
): Effect.fn.Return<{ worktree: ChildWorktree; workspace: string }, unknown> {
	const { repoRoot, baseCommit } = yield* Effect.all({
		// Git prints forward slashes on Windows; `resolve` gives the path everything else uses.
		repoRoot: Effect.map(git(parentWorkspace, "rev-parse", "--show-toplevel"), root => path.resolve(root)),
		baseCommit: git(parentWorkspace, "rev-parse", "--verify", "HEAD^{commit}"),
	}).pipe(
		Effect.mapError(cause => new Error("worktree requires a Git repository with at least one commit", { cause })),
	);
	const relative = path.relative(repoRoot, yield* fromSync(() => realPath(parentWorkspace)));
	const worktree = { path: worktreeDir, branch, baseCommit, repoRoot };
	const workspace = path.join(worktreeDir, relative);
	const existed = fs.existsSync(worktreeDir);
	const branchExisted = Boolean(yield* git(repoRoot, "branch", "--list", branch));
	// Git can fail or be stopped after it made the branch or registered the worktree. Never remove a checkout or branch
	// that was there before.
	const discard = Effect.gen(function* () {
		if (existed) return;
		if (fs.existsSync(path.join(worktreeDir, ".git"))) yield* removeWorktree(worktree, { evenIfLocked: true });
		attempt(() => fs.rmSync(worktreeDir, { recursive: true, force: true }));
		if (!branchExisted) yield* Effect.ignore(git(repoRoot, "branch", "-d", "--", branch));
	});
	yield* Effect.gen(function* () {
		yield* git(repoRoot, "worktree", "add", "-b", branch, worktreeDir, baseCommit);
		if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory())
			return yield* Effect.fail(new Error(`workspace ${relative} is missing from the worktree at HEAD`));
	}).pipe(Effect.onError(() => discard));
	return { worktree, workspace };
});

/** What a worktree holds now. One that cannot be read counts as missing. */
export function inspectWorktree({ path: dir, baseCommit }: ChildWorktree): Effect.Effect<{
	exists: boolean;
	commitsAhead: number;
	dirty: number;
	branch?: string;
}> {
	const missing = { exists: false, commitsAhead: 0, dirty: 0 };
	return Effect.gen(function* () {
		// A missing .git file would otherwise make Git report the enclosing workspace's status.
		if (!fs.existsSync(path.join(dir, ".git"))) return missing;
		const branch = yield* git(dir, "branch", "--show-current");
		const commitsAhead = Number(yield* git(dir, "rev-list", "--count", `${baseCommit}..HEAD`));
		const status = yield* git(dir, "status", "--porcelain");
		return {
			exists: true,
			commitsAhead,
			dirty: status ? status.split("\n").length : 0,
			...(branch ? { branch } : {}),
		};
	}).pipe(Effect.orElseSucceed(() => missing));
}

/** Best effort, including when someone already removed the checkout. Leave unmerged branches for review. */
export const removeWorktree = (
	{ repoRoot, path: dir, branch }: ChildWorktree,
	{
		deleteBranchIfMerged = false,
		// Git keeps a checkout locked while it creates it, and leaves it so when it is killed.
		evenIfLocked = false,
	}: { deleteBranchIfMerged?: boolean; evenIfLocked?: boolean } = {},
): Effect.Effect<void> =>
	// Git refuses to delete a branch with outstanding commits or a checkout still in use.
	Effect.gen(function* () {
		const force = evenIfLocked ? ["--force", "--force"] : ["--force"];
		if (fs.existsSync(dir)) yield* git(repoRoot, "worktree", "remove", ...force, dir);
		else yield* git(repoRoot, "worktree", "prune");
		if (deleteBranchIfMerged) yield* git(repoRoot, "branch", "-d", "--", branch);
	}).pipe(Effect.ignore);
