// Rex runs `pirex worker` directly so it attributes the foreground process and terminal title to Pirex.
// The worker records its own exit, and Rex closes the pane when the worker exits.

/**
 * Whether this process is the compiled `pirex` binary (`bun build --compile`). Its modules then live in Bun's embedded
 * file system (`/$bunfs/root/…`, or `B:\~BUN\root\…` on Windows) instead of on disk.
 */
export const COMPILED = import.meta.url.includes("$bunfs") || /^B:[\\/]~BUN/i.test(import.meta.path);

/**
 * The command that starts Pirex again, for worker panes, MCP servers and, when no `pirex` on PATH is this installation,
 * OSC 7577 (see `resumeCommand`): the compiled binary itself
 * (`process.execPath`), or Bun running the entry point `bin/pirex.ts` beside this module's `src/`. Either way Pirex
 * reads no `.env` or `bunfig.toml` from the workspace it runs in: the binary is built without them, and from source
 * Bun is told to skip `.env` and use Pirex's own `bunfig.toml`.
 */
export const PIREX_COMMAND: readonly [string, ...string[]] = COMPILED
	? [process.execPath]
	: [
			process.execPath,
			"--no-env-file",
			`--config=${Bun.fileURLToPath(new URL("../bunfig.toml", import.meta.url))}`,
			Bun.fileURLToPath(new URL("../bin/pirex.ts", import.meta.url)),
		];

/** Command passed directly to `rex run` for launch `n` of `childId`. */
export function workerPaneArgv({ runDir, childId, n }: { runDir: string; childId: string; n: number }): string[] {
	return [...PIREX_COMMAND, "worker", "--run-dir", runDir, "--child", childId, "--launch", String(n)];
}
