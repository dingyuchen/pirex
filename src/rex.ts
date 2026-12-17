// Rex adapter. Every call names its session explicitly (`-s`), and new panes default to not taking focus
// (`--focus=false`), so Pirex never acts on whatever session or pane the user happens to be looking at unless a
// command explicitly asks to focus the new tab. Rex's JSON output is checked against the fields Pirex reads before it
// is used.
import { attempt, Effect, Result } from "./effect.ts";
import { arr, compile, int, nullable, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { type JsonObject, JsonObjectSchema, parseRecord, openObject, recordKind } from "./domain.ts";
import { commandOutput, errorCode, errorMessage } from "./fsutil.ts";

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
export function isTargetNotFound(error: RexError): boolean {
	if (typeof error.code !== "number") return false;
	return /^(?:Error: )?(?:session|block) target "[^"\n]+" not found\b/im.test(error.stderr ?? "");
}

function rex(args: readonly string[]): Effect.Effect<string, RexError> {
	const failed = (error: unknown) =>
		new RexError(`rex ${args[0] ?? ""} failed: ${errorMessage(error).trim()}`, {
			args,
			stderr: "",
			code: errorCode(error) ?? null,
		});
	return Effect.gen(function* () {
		const proc = yield* Effect.try({
			try: () =>
				Bun.spawn([REX_BIN(), ...args], {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					timeout: 20_000,
					maxBuffer: 16 * 1024 * 1024,
				}),
			catch: failed,
		});
		const { stdout, stderr, ok } = yield* commandOutput(proc).pipe(Effect.mapError(failed));
		if (!ok) {
			const detail =
				stderr.trim() || (proc.signalCode ? `terminated by ${proc.signalCode}` : `exit code ${proc.exitCode}`);
			return yield* Effect.fail(
				new RexError(`rex ${args[0] ?? ""} failed: ${detail}`, {
					args,
					stderr,
					code: proc.exitCode,
				}),
			);
		}
		return stdout;
	});
}

const json = <T>(schema: Schema<T>, args: readonly string[]): Effect.Effect<T, RexError> =>
	rex(args).pipe(
		Effect.flatMap(text =>
			Effect.try({
				try: () =>
					parseRecord(recordKind(`\`rex ${args[0] ?? ""}\` output`, schema), JSON.parse(text), `rex ${args.join(" ")}`),
				catch: error => new RexError(errorMessage(error), { args }),
			}),
		),
	);

/** Who and where the calling process is in Rex (`rex whoami --json`). */
export const whoami = (): Effect.Effect<JsonObject, RexError> => json(JsonObjectSchema, ["whoami", "--json"]);

/** Create a session (does not ask any app to display it) and return its full ID. */
export function createSession(label: string, { cwd }: { cwd?: string } = {}): Effect.Effect<string, RexError> {
	return Effect.gen(function* () {
		const args = ["new", label, "--window", "pirex", "--json"];
		if (cwd) args.push("-c", cwd);
		const created = yield* json(openObject({ session_id: str() }), args);
		return created.session_id;
	});
}

const InspectedSession = openObject({
	session_id: opt(str()),
	session: opt(openObject({ session_id: opt(str()) })),
	id: opt(str()),
});

/** Resolve a user-supplied session target (full ID, label, or a block ID inside it) to a full session ID. */
export function resolveSession(target: string): Effect.Effect<string, RexError> {
	return Effect.gen(function* () {
		const inspected = yield* json(InspectedSession, ["session", "inspect", target, "--json"]);
		const id = inspected.session_id ?? inspected.session?.session_id ?? inspected.id;
		if (typeof id !== "string") return yield* Effect.fail(new RexError(`Cannot resolve Rex session "${target}"`));
		return id;
	});
}

/** Rex can report a split by block ID alone. */
export type Placement = { readonly blockId: string; readonly windowId?: string };
const BlockIds = arr(str(), { minItems: 1 });

/**
 * Run `argv` in a new tab, split or floating layer of `sessionId`, without taking focus by default. The
 * pane is a real terminal: it runs through the user's login-shell environment (PATH, provider keys), starts in `cwd`,
 * and takes keyboard input. `keepOpen` passes Rex's `--keep-open`, which leaves a dead, input-less pane behind;
 * worker panes run `pirex worker` directly and close on exit. Rex saves `env` values with the terminal, so never
 * pass secrets.
 */
export function runInSession(
	sessionId: string,
	argv: readonly string[],
	{
		cwd,
		label,
		focus = false,
		pane,
		keepOpen = false,
		env = {},
	}: {
		cwd?: string;
		label?: string;
		focus?: boolean;
		pane?: { position: "right" | "below" | "float"; anchor: string | undefined };
		keepOpen?: boolean;
		env?: Readonly<Record<string, string>>;
	} = {},
): Effect.Effect<Placement, RexError> {
	return Effect.gen(function* () {
		if (pane?.position === "float") {
			const windowId = pane.anchor
				? (yield* listBlocks(sessionId)).find(block => block.block_id === pane.anchor)?.window_id
				: (yield* json(openObject({ active_window_id: str() }), ["window", "ls", "-s", sessionId, "--json"]))
						.active_window_id;
			if (!windowId) return yield* Effect.fail(new RexError("Cannot locate the Rex window for the floating pane"));
			const block = {
				flavor: "com.superlogical.terminal.shell",
				label,
				options: { command: argv, cwd, env, exit: { on_completion: !keepOpen } },
			};
			const request = { window_id: windowId, bounds: [0.025, 0.025, 0.95, 0.95], focus, layout: { block } };
			const created = yield* json(openObject({ block_ids: BlockIds }), [
				"api",
				"call",
				"-s",
				sessionId,
				"session.new_layer",
				JSON.stringify(request),
			]);
			return { windowId, blockId: created.block_ids[0]! };
		}
		const args = ["run", "-s", sessionId, `--focus=${focus}`, "--json"];
		if (cwd) args.push("-c", cwd);
		if (pane) {
			args.push(`--split=${pane.position}`);
			if (pane.anchor) args.push("-b", pane.anchor);
		}
		if (label) args.push("--label", label);
		if (keepOpen) args.push("--keep-open");
		for (const [name, value] of Object.entries(env)) args.push("--env", `${name}=${value}`);
		args.push("--", ...argv);
		const created = yield* json(openObject({ window_id: opt(str()), block_ids: BlockIds }), args);
		const blockId = created.block_ids[0]!;
		return created.window_id === undefined ? { blockId } : { blockId, windowId: created.window_id };
	});
}

const ProcessSchema = openObject({ last_exit: opt(nullable(openObject({ exit_code: opt(nullable(int())) }))) });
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
export function blockProcess(sessionId: string, blockId: string): Effect.Effect<BlockProcess> {
	return Effect.gen(function* () {
		const called = yield* Effect.result(rex(["block", "call", "-s", sessionId, "-b", blockId, "process"]));
		if (Result.isFailure(called)) {
			const error = called.failure;
			if (isTargetNotFound(error)) return { state: "gone" };
			return { state: "unknown", error: error.message };
		}
		const parsed = attempt((): unknown => JSON.parse(called.success));
		if (Result.isFailure(parsed)) return { state: "unknown", error: errorMessage(parsed.failure) };
		const out = parsed.success;
		if (!processInfo.check(out) || !processDetail.check(out)) {
			return { state: "unknown", error: `unexpected \`rex block call process\` output: ${JSON.stringify(out)}` };
		}
		const lastExit = out.last_exit;
		if (lastExit) return { state: "exited", exitCode: lastExit.exit_code ?? null, detail: lastExit };
		return { state: "running", detail: out };
	});
}

const BlockSchema = openObject({ block_id: str(), window_id: opt(str()), label: opt(str()) });
/** One block of a session, as `rex block ls` lists it. */
export type Block = Static<typeof BlockSchema>;

export const listBlocks = (sessionId: string): Effect.Effect<Block[], RexError> =>
	json(openObject({ blocks: opt(arr(BlockSchema)) }), ["block", "ls", "-s", sessionId, "--json"]).pipe(
		Effect.map(result => result.blocks ?? []),
	);

/** A block's screen and scrollback: plain text, or (`vt`) with its terminal control sequences (colors included). */
export const capture = (
	sessionId: string,
	blockId: string,
	{ format = "text" }: { format?: "text" | "vt" } = {},
): Effect.Effect<string, RexError> =>
	rex(["capture", "-s", sessionId, "-b", blockId, "--trim", ...(format === "text" ? [] : ["--format", format])]);

/** Type `text` into a block exactly as given (no Enter). */
export const send = (sessionId: string, blockId: string, text: string): Effect.Effect<string, RexError> =>
	rex(["send", "-s", sessionId, "-b", blockId, text]);

/** Press keys in a block, in Rex's key syntax (`enter`, `ctrl+c`, ...). */
export const sendKey = (sessionId: string, blockId: string, ...keys: string[]): Effect.Effect<string, RexError> =>
	rex(["send-key", "-s", sessionId, "-b", blockId, ...keys]);

/** Focus `target` (a block or window ID) in `sessionId`. */
export const focus = (sessionId: string, target: string): Effect.Effect<string, RexError> =>
	rex(["focus", "-s", sessionId, target]);

/** Close `blockId` in `sessionId`. Returns false when the block is already gone. */
export function closeBlock(sessionId: string, blockId: string): Effect.Effect<boolean, RexError> {
	return Effect.gen(function* () {
		const closed = yield* Effect.result(rex(["block", "close", "-s", sessionId, blockId]));
		if (Result.isSuccess(closed)) return true;
		const error = closed.failure;
		if (/not found/i.test(error.stderr ?? error.message)) return false;
		return yield* Effect.fail(error);
	});
}

export const killSession = (sessionId: string): Effect.Effect<string, RexError> => rex(["kill", sessionId]);

/** `blockProcess` of a launch's block; `unknown` while the launch has no block recorded. */
export const launchProcess = (sessionId: string, blockId: string | undefined): Effect.Effect<BlockProcess> =>
	blockId === undefined
		? Effect.succeed({ state: "unknown", error: "the launch has no Rex block recorded" })
		: blockProcess(sessionId, blockId);
