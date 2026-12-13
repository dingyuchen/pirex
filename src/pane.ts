// The program a delegated child's Rex pane runs.
//
// A small POSIX `sh` wrapper starts the interactive worker (`pirex worker`, which shows the child's own conversation
// in Pirex's OpenTUI interface and takes keyboard input), waits for it, and records how it ended in `launch-<n>.exit.json`.
// Completed delegated workers close themselves and their pane automatically once their result reaches the parent (via
// `launch-<n>.close`), and parent explicit exit closes owned panes via `stop.json`. Otherwise, by default, the wrapper
// replaces itself with the user's login shell in the child's workspace, so the pane stays a usable terminal. With
// `--close-worker-panes` it exits with the worker's code instead and the pane closes.
//
// Because the pane outlives the worker as a shell, the parent never judges the worker by the pane's process state:
// it uses the child's result file, the child's worker lock, and this exit record.
/**
 * Whether this process is the compiled `pirex` binary (`bun build --compile`). Its modules then live in Bun's embedded
 * file system (`/$bunfs/root/…`, or `B:\~BUN\root\…` on Windows) instead of on disk.
 */
export const COMPILED = import.meta.url.includes("$bunfs") || /^B:[\\/]~BUN/i.test(import.meta.path);

/**
 * The command that starts Pirex again, for worker panes, MCP servers and OSC 7577: the compiled binary itself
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

// Positional parameters: $1 run dir, $2 child ID, $3 launch, $4 exit record, $5 shell|close, $6 workspace, then the
// Pirex command (PIREX_COMMAND). `trap : INT` keeps a stray Ctrl-C (before the worker owns the terminal) from killing
// the wrapper instead of the worker; a trap with a command is reset in the worker, so the worker still gets SIGINT.
const SCRIPT = `trap : INT
run=$1 child=$2 launch=$3 record=$4 mode=$5 workspace=$6
shift 6
"$@" worker --run-dir "$run" --child "$child" --launch "$launch"
code=$?
printf '{"code":%d,"at":"%s","pid":%d}\\n' "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$$" > "$record.tmp" && mv -f "$record.tmp" "$record"
close_marker="$run/children/$child/launch-$launch.close"
if [ "$mode" = shell ] && [ ! -f "$run/children/$child/stop.json" ] && [ ! -f "$close_marker" ]; then
  printf '\\n[pirex] worker exited (code %d). Shell in %s. Re-enter the conversation: %s attach %s --child %s\\n' "$code" "$workspace" "$*" "$run" "$child"
  cd "$workspace" || cd
  trap - INT
  unset PIREX_OWNED_PANE PIREX_REX_SESSION
  exec "\${SHELL:-/bin/sh}" -l
fi
rm -f "$close_marker"
exit "$code"`;

/** argv for `rex run`: the worker for launch `n` of `childId`, then a shell in `workspace` unless `closeOnExit`. */
export function workerPaneArgv({
	runDir,
	childId,
	n,
	exitRecord,
	workspace,
	closeOnExit = false,
}: {
	runDir: string;
	childId: string;
	n: number;
	exitRecord: string;
	workspace: string;
	closeOnExit?: boolean;
}): string[] {
	return [
		"/bin/sh",
		"-c",
		SCRIPT,
		"pirex-pane",
		runDir,
		childId,
		String(n),
		exitRecord,
		closeOnExit ? "close" : "shell",
		workspace,
		...PIREX_COMMAND,
	];
}
