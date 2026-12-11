// The program a delegated child's Rex pane runs.
//
// A small POSIX `sh` wrapper starts the interactive worker (`pirex worker`, which shows the child's own conversation
// in Pirex's OpenTUI interface and takes keyboard input), waits for it, and records how it ended in `launch-<n>.exit.json`. Then, by
// default, it replaces itself with the user's login shell in the child's workspace, so the pane stays a usable
// terminal. With `--close-worker-panes` it exits with the worker's code instead and the pane closes.
//
// Because the pane outlives the worker as a shell, the parent never judges the worker by the pane's process state:
// it uses the child's result file, the child's worker lock, and this exit record.
import { fileURLToPath } from "node:url";

/** The compiled CLI entry point (dist/bin/pirex.js), beside this module's dist/src/. */
export const PIREX_BIN = fileURLToPath(new URL("../bin/pirex.js", import.meta.url));

/** Node flags every Pirex process runs with: OpenTUI's native renderer needs Node's FFI. */
export const NODE_FLAGS = ["--experimental-ffi", "--no-warnings=ExperimentalWarning"] as const;

// Positional parameters: $1 node, $2 pirex, $3 run dir, $4 child ID, $5 launch, $6 exit record, $7 shell|close,
// $8 workspace. `trap : INT` keeps a stray Ctrl-C (before the worker owns the terminal) from killing the wrapper
// instead of the worker; a trap with a command is reset in the worker, so the worker still gets SIGINT.
const SCRIPT = `trap : INT
"$1" ${NODE_FLAGS.join(" ")} "$2" worker --run-dir "$3" --child "$4" --launch "$5"
code=$?
printf '{"code":%d,"at":"%s","pid":%d}\\n' "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$$" > "$6.tmp" && mv -f "$6.tmp" "$6"
if [ "$7" = shell ]; then
  printf '\\n[pirex] worker exited (code %d). Shell in %s. Re-enter the conversation: %s attach %s --child %s\\n' "$code" "$8" "$2" "$3" "$4"
  cd "$8" || cd
  trap - INT
  exec "\${SHELL:-/bin/sh}" -l
fi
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
		process.execPath,
		PIREX_BIN,
		runDir,
		childId,
		String(n),
		exitRecord,
		closeOnExit ? "close" : "shell",
		workspace,
	];
}
