// Rex adapter. Every call names its session explicitly (`-s`), and new panes never take focus (`--focus=false`), so
// Pirex never acts on whatever session or pane the user happens to be looking at.
import { execFile } from "node:child_process";

const REX_BIN = () => process.env.PIREX_REX_BIN || "rex";

export class RexError extends Error {
	constructor(message, { args, stderr, code } = {}) {
		super(message);
		this.name = "RexError";
		this.args = args;
		this.stderr = stderr;
		this.code = code;
	}
}

function rex(args, { timeoutMs = 20_000 } = {}) {
	return new Promise((resolve, reject) => {
		execFile(REX_BIN(), args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(
					new RexError(`rex ${args[0]} failed: ${(stderr || error.message).trim()}`, {
						args,
						stderr,
						code: error.code,
					}),
				);
			} else resolve(stdout);
		});
	});
}

const json = async (args, options) => JSON.parse(await rex(args, options));

/** Who and where the calling process is in Rex (`rex whoami --json`). */
export const whoami = () => json(["whoami", "--json"]);

/** Create a session (does not ask any app to display it) and return its full ID. */
export async function createSession(label, { cwd } = {}) {
	const args = ["new", label, "--window", "pirex", "--json"];
	if (cwd) args.push("-c", cwd);
	const created = await json(args);
	return created.session_id;
}

/** Resolve a user-supplied session target (full ID, label, or a block ID inside it) to a full session ID. */
export async function resolveSession(target) {
	const inspected = await json(["session", "inspect", target, "--json"]);
	const id = inspected.session_id ?? inspected.session?.session_id ?? inspected.id;
	if (typeof id !== "string") throw new RexError(`Cannot resolve Rex session "${target}"`);
	return id;
}

/**
 * Run `argv` in a new tab of `sessionId` without taking focus. The pane is a real terminal: it runs through the user's
 * login-shell environment (PATH, provider keys), starts in `cwd`, and takes keyboard input. `keepOpen` passes Rex's
 * `--keep-open`, which leaves a dead, input-less pane behind; Pirex's worker panes don't use it, because their wrapper
 * hands the pane to a live shell instead (see pane.mjs). `env` values are saved with the terminal, so never pass
 * secrets. Returns `{ windowId, blockId }`.
 */
export async function runInSession(sessionId, argv, { cwd, label, keepOpen = false, env = {} } = {}) {
	const args = ["run", "-s", sessionId, "--focus=false", "--json"];
	if (cwd) args.push("-c", cwd);
	if (label) args.push("--label", label);
	if (keepOpen) args.push("--keep-open");
	for (const [name, value] of Object.entries(env)) args.push("--env", `${name}=${value}`);
	args.push("--", ...argv);
	const created = await json(args);
	return { windowId: created.window_id, blockId: created.block_ids?.[0] };
}

/**
 * Process state of a block: `{ state: "running" }`, `{ state: "exited", exitCode }`, or `{ state: "gone" }` when the
 * block no longer exists. `{ state: "unknown", error }` when Rex itself cannot be reached.
 */
export async function blockProcess(sessionId, blockId) {
	try {
		const out = await json(["block", "call", "-s", sessionId, "-b", blockId, "process"]);
		if (out.last_exit) return { state: "exited", exitCode: out.last_exit.exit_code ?? null, detail: out.last_exit };
		return { state: "running", detail: out };
	} catch (error) {
		if (/not found/i.test(error.stderr ?? error.message)) return { state: "gone" };
		return { state: "unknown", error: error.message };
	}
}

export const listBlocks = async (sessionId) => (await json(["block", "ls", "-s", sessionId, "--json"])).blocks ?? [];

export const capture = (sessionId, blockId) => rex(["capture", "-s", sessionId, "-b", blockId, "--trim"]);

/** Type `text` into a block exactly as given (no Enter). */
export const send = (sessionId, blockId, text) => rex(["send", "-s", sessionId, "-b", blockId, text]);

/** Press keys in a block, in Rex's key syntax (`enter`, `ctrl+c`, ...). */
export const sendKey = (sessionId, blockId, ...keys) => rex(["send-key", "-s", sessionId, "-b", blockId, ...keys]);

export const killSession = (sessionId) => rex(["kill", sessionId]);
