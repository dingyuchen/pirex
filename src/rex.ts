// Rex adapter. Every call names its session explicitly (`-s`), and new panes default to not taking focus
// (`--focus=false`), so Pirex never acts on whatever session or pane the user happens to be looking at unless a
// command explicitly asks to focus the new tab. Rex's JSON output is checked against the fields Pirex reads before it
// is used.
import { arr, compile, int, nullable, obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { type JsonObject, JsonObjectSchema, parseRecord, recordKind } from "./domain.js";
import { errorCode, errorMessage } from "./fsutil.js";

/** The Rex CLI Pirex runs: `$PIREX_REX_BIN`, else `rex` on PATH. */
export const REX_BIN = (): string => process.env["PIREX_REX_BIN"] || "rex";

export class RexError extends Error {
	readonly args: readonly string[] | undefined;
	readonly stderr: string | undefined;
	readonly code: string | number | null | undefined;

	constructor(
		message: string,
		{ args, stderr, code }: { args?: readonly string[]; stderr?: string; code?: string | number | null } = {},
	) {
		super(message);
		this.name = "RexError";
		this.args = args;
		this.stderr = stderr;
		this.code = code;
	}
}

/** Whether `error` came from Rex reporting a missing session or block target (never a missing `rex` binary). */
export function isTargetNotFound(error: unknown): boolean {
	if (!(error instanceof RexError)) return false;
	if (typeof error.code !== "number") return false;
	return /^(?:Error: )?(?:session|block) target "[^"\n]+" not found\b/im.test(error.stderr ?? "");
}

async function rex(args: readonly string[], { timeoutMs = 20_000 }: { timeoutMs?: number } = {}): Promise<string> {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn([REX_BIN(), ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch (error) {
		throw new RexError(`rex ${args[0] ?? ""} failed: ${errorMessage(error).trim()}`, {
			args,
			stderr: "",
			code: errorCode(error) ?? null,
		});
	}
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (proc.exitCode !== 0 || proc.signalCode !== null) {
		const detail =
			stderr.trim() || (proc.signalCode ? `terminated by ${proc.signalCode}` : `exit code ${proc.exitCode}`);
		throw new RexError(`rex ${args[0] ?? ""} failed: ${detail}`, {
			args,
			stderr,
			code: proc.exitCode,
		});
	}
	return stdout;
}

const open = { open: true } as const;
const json = async <T>(schema: Schema<T>, args: readonly string[]): Promise<T> => {
	const value: unknown = JSON.parse(await rex(args));
	return parseRecord(recordKind(`\`rex ${args[0] ?? ""}\` output`, schema), value, `rex ${args.join(" ")}`);
};

/** Who and where the calling process is in Rex (`rex whoami --json`). */
export const whoami = (): Promise<JsonObject> => json(JsonObjectSchema, ["whoami", "--json"]);

/** Create a session (does not ask any app to display it) and return its full ID. */
export async function createSession(label: string, { cwd }: { cwd?: string } = {}): Promise<string> {
	const args = ["new", label, "--window", "pirex", "--json"];
	if (cwd) args.push("-c", cwd);
	const created = await json(obj({ session_id: str() }, open), args);
	return created.session_id;
}

const InspectedSession = obj(
	{ session_id: opt(str()), session: opt(obj({ session_id: opt(str()) }, open)), id: opt(str()) },
	open,
);

/** Resolve a user-supplied session target (full ID, label, or a block ID inside it) to a full session ID. */
export async function resolveSession(target: string): Promise<string> {
	const inspected = await json(InspectedSession, ["session", "inspect", target, "--json"]);
	const id = inspected.session_id ?? inspected.session?.session_id ?? inspected.id;
	if (typeof id !== "string") throw new RexError(`Cannot resolve Rex session "${target}"`);
	return id;
}

/** Where `rex run` placed a command. */
export type Placement = { readonly windowId: string; readonly blockId?: string };

/**
 * Run `argv` in a new tab of `sessionId`, without taking focus by default (`focus: true` focuses the new tab). The
 * pane is a real terminal: it runs through the user's login-shell environment (PATH, provider keys), starts in `cwd`,
 * and takes keyboard input. `keepOpen` passes Rex's `--keep-open`, which leaves a dead, input-less pane behind;
 * worker panes run `pirex worker` directly and close on exit. Rex saves `env` values with the terminal, so never
 * pass secrets.
 */
export async function runInSession(
	sessionId: string,
	argv: readonly string[],
	{
		cwd,
		label,
		focus = false,
		keepOpen = false,
		env = {},
	}: { cwd?: string; label?: string; focus?: boolean; keepOpen?: boolean; env?: Readonly<Record<string, string>> } = {},
): Promise<Placement> {
	const args = ["run", "-s", sessionId, `--focus=${focus}`, "--json"];
	if (cwd) args.push("-c", cwd);
	if (label) args.push("--label", label);
	if (keepOpen) args.push("--keep-open");
	for (const [name, value] of Object.entries(env)) args.push("--env", `${name}=${value}`);
	args.push("--", ...argv);
	const created = await json(obj({ window_id: str(), block_ids: opt(arr(str())) }, open), args);
	const blockId = created.block_ids?.[0];
	return blockId === undefined ? { windowId: created.window_id } : { windowId: created.window_id, blockId };
}

const ProcessSchema = obj({ last_exit: opt(nullable(obj({ exit_code: opt(nullable(int())) }, open))) }, open);
const processInfo = compile(ProcessSchema);
const processDetail = compile(JsonObjectSchema);

/** What `rex block call … process` says about a block's process, as Rex reports it. */
export type ProcessDetail = Static<typeof ProcessSchema> & JsonObject;

/** Process state of a block. */
export type BlockProcess =
	| { readonly state: "running"; readonly detail: ProcessDetail }
	| { readonly state: "exited"; readonly exitCode: number | null; readonly detail: JsonObject }
	| { readonly state: "gone" }
	| { readonly state: "unknown"; readonly error: string };

/**
 * Process state of a block: `running`, `exited` with its exit code, or `gone` when the block no longer exists.
 * `unknown` when Rex itself cannot be reached (or answers with something else).
 */
export async function blockProcess(sessionId: string, blockId: string): Promise<BlockProcess> {
	let out: unknown;
	try {
		out = JSON.parse(await rex(["block", "call", "-s", sessionId, "-b", blockId, "process"]));
	} catch (error) {
		if (isTargetNotFound(error)) return { state: "gone" };
		return { state: "unknown", error: error instanceof Error ? error.message : String(error) };
	}
	if (!processInfo.check(out) || !processDetail.check(out)) {
		return { state: "unknown", error: `unexpected \`rex block call process\` output: ${JSON.stringify(out)}` };
	}
	const lastExit = out.last_exit;
	if (lastExit) return { state: "exited", exitCode: lastExit.exit_code ?? null, detail: lastExit };
	return { state: "running", detail: out };
}

const BlockSchema = obj({ block_id: str(), window_id: opt(str()), label: opt(str()) }, open);
/** One block of a session, as `rex block ls` lists it. */
export type Block = Static<typeof BlockSchema>;

export const listBlocks = async (sessionId: string): Promise<Block[]> =>
	(await json(obj({ blocks: opt(arr(BlockSchema)) }, open), ["block", "ls", "-s", sessionId, "--json"])).blocks ?? [];

/** A block's screen and scrollback: plain text, or (`vt`) with its terminal control sequences (colors included). */
export const capture = (
	sessionId: string,
	blockId: string,
	{ format = "text" }: { format?: "text" | "vt" } = {},
): Promise<string> =>
	rex(["capture", "-s", sessionId, "-b", blockId, "--trim", ...(format === "text" ? [] : ["--format", format])]);

/** Type `text` into a block exactly as given (no Enter). */
export const send = (sessionId: string, blockId: string, text: string): Promise<string> =>
	rex(["send", "-s", sessionId, "-b", blockId, text]);

/** Press keys in a block, in Rex's key syntax (`enter`, `ctrl+c`, ...). */
export const sendKey = (sessionId: string, blockId: string, ...keys: string[]): Promise<string> =>
	rex(["send-key", "-s", sessionId, "-b", blockId, ...keys]);

/** Focus `target` (a block or window ID) in `sessionId`. */
export const focus = (sessionId: string, target: string): Promise<string> => rex(["focus", "-s", sessionId, target]);

/** Close `blockId` in `sessionId`. Returns false when the block is already gone. */
export async function closeBlock(sessionId: string, blockId: string): Promise<boolean> {
	try {
		await rex(["block", "close", "-s", sessionId, blockId]);
		return true;
	} catch (error) {
		const text = error instanceof RexError ? (error.stderr ?? error.message) : String(error);
		if (/not found/i.test(text)) return false;
		throw error;
	}
}

export const killSession = (sessionId: string): Promise<string> => rex(["kill", sessionId]);

/** `blockProcess` of a launch's block; `unknown` while the launch has no block recorded. */
export const launchProcess = (sessionId: string, blockId: string | undefined): Promise<BlockProcess> =>
	blockId === undefined
		? Promise.resolve({ state: "unknown", error: "the launch has no Rex block recorded" })
		: blockProcess(sessionId, blockId);
