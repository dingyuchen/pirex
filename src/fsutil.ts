// Small filesystem helpers: atomic JSON writes and tolerant reads.
import fs from "node:fs";
import path from "node:path";
import { Fiber } from "effect";
import { attempt, Effect, fromPromise, Result } from "./effect.ts";
import { type LoggedEvent, parseRecord, type RecordKind, Records, type RunEvent } from "./domain.ts";
import { moveIfAbsent, unwrapShim } from "./windows.ts";

/** `bytes` cryptographically random bytes as lowercase hex. */
export const randomHex = (bytes: number): string =>
	Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

/** The `code` of a Node system error (`ENOENT`, `EEXIST`, ...), if `error` is one. */
export function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	return typeof error.code === "string" ? error.code : undefined;
}

/** The message of an error, or the value itself as text. */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Stage JSON beside its destination so both rename and link publish a complete record atomically. */
function stageJson(file: string, value: unknown, sync: boolean): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomHex(4)}.tmp`;
	const text = `${JSON.stringify(value, null, 2)}\n`;
	const fd = fs.openSync(tmp, "wx");
	const written = attempt(() => {
		try {
			fs.writeFileSync(fd, text);
			if (sync) fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	});
	if (Result.isFailure(written)) {
		fs.rmSync(tmp, { force: true });
		throw written.failure;
	}
	return tmp;
}

/**
 * Rename `from` over `to`. On Windows, an indexer or virus scanner that has just opened either file makes this fail for
 * a moment, so it is tried again for up to some two seconds.
 */
export function renameOver(from: string, to: string): void {
	for (let tries = 0; ; tries++) {
		const renamed = attempt(() => fs.renameSync(from, to));
		if (Result.isSuccess(renamed)) return;
		const busy = process.platform === "win32" && /^(?:EPERM|EACCES|EBUSY)$/.test(errorCode(renamed.failure) ?? "");
		if (!busy || tries >= 100 || fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()) throw renamed.failure;
		Bun.sleepSync(20);
	}
}

/** Write `value` as JSON to `file` atomically: a temp file in the same directory, fsync, then rename. */
export function writeJsonAtomic(file: string, value: unknown): void {
	const tmp = stageJson(file, value, true);
	const renamed = attempt(() => renameOver(tmp, file));
	if (Result.isFailure(renamed)) {
		fs.rmSync(tmp, { force: true });
		throw renamed.failure;
	}
}

/** `moveIfAbsent`, tried again like `renameOver`. */
function moveNew(from: string, to: string): boolean {
	for (let tries = 0; ; tries++) {
		if (moveIfAbsent(from, to)) return true;
		if (fs.existsSync(to)) return false;
		if (tries >= 100) throw new Error(`could not create ${to}`);
		Bun.sleepSync(20);
	}
}

/** Create `file` with `value` only if it does not exist. Returns true when this call created it. */
export function createJsonExclusive(file: string, value: unknown): boolean {
	const tmp = stageJson(file, value, false);
	try {
		// Windows can refuse to replace a file for many seconds after it was made as a hard link.
		if (process.platform === "win32") return moveNew(tmp, file);
		const linked = attempt(() => fs.linkSync(tmp, file)); // atomic create-if-absent
		if (Result.isSuccess(linked)) return true;
		const error = linked.failure;
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

/** Read text, ignoring only missing files. */
export function readText(file: string): string | undefined {
	const read = attempt(() => fs.readFileSync(file, "utf8"));
	if (Result.isSuccess(read)) return read.success;
	if (errorCode(read.failure) !== "ENOENT") throw read.failure;
	return undefined;
}

/** Parsed JSON, or undefined when the file does not exist. Throws on malformed JSON. */
export function readJson(file: string): unknown {
	const text = readText(file);
	return text === undefined ? undefined : JSON.parse(text);
}

/** The record of `kind` in `file`, or undefined when the file does not exist. Throws when it is not such a record. */
export function readRecord<T>(kind: RecordKind<T>, file: string): T | undefined {
	const value = readJson(file);
	return value === undefined ? undefined : parseRecord(kind, value, file);
}

/** Like `readRecord`, for informational files: undefined also when the file holds something else. */
export function readRecordLenient<T>(kind: RecordKind<T>, file: string): T | undefined {
	return Result.getOrUndefined(
		attempt(() => {
			const value = readJson(file);
			return kind.check(value) ? value : undefined;
		}),
	);
}

/** The record of `kind` in `file`; throws when the file is missing or holds something else. */
export function requireRecord<T>(kind: RecordKind<T>, file: string): T {
	const value = readRecord(kind, file);
	if (value === undefined) throw new Error(`No ${kind.name} at ${file}`);
	return value;
}

/** Append one JSON line (machine-readable event log). */
export function appendJsonl(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

/** Size past which `appendLog` moves a log aside to `<file>.1` (replacing the previous one) and starts it afresh. */
export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/**
 * Append `text` to a diagnostic log, rotating it first when the append would take it past `maxBytes`: the log becomes
 * `<file>.1` and a new one starts, so a log never takes much more than twice `maxBytes` on disk.
 */
export function appendLog(file: string, text: string, maxBytes: number = LOG_ROTATE_BYTES): void {
	const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
	if (size > 0 && size + Buffer.byteLength(text) > maxBytes) fs.renameSync(file, `${file}.1`);
	else if (size === 0) fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, text);
}

/** Append one event to a run's `events.jsonl`. */
export const appendEvent = (file: string, event: RunEvent): void => appendJsonl(file, event);

/** Every JSON line of `file` (none when it does not exist), each checked as `kind`. */
export function readJsonl<T>(file: string, kind: RecordKind<T>): T[] {
	const text = readText(file) ?? "";
	return text.split("\n").flatMap((line, index) => {
		if (line.trim() === "") return [];
		const value: unknown = JSON.parse(line);
		return [parseRecord(kind, value, `${file} line ${index + 1}`)];
	});
}

/** A run's event log. */
export const readEvents = (file: string): LoggedEvent[] => readJsonl(file, Records.event);

// Supervision stops cooperatively, between steps, rather than being interrupted in the middle of launching or
// adopting a worker. The signal is only read at those points (and wakes a poll early).
// oxlint-disable-next-line pirex/no-abort-signal
export const sleep = (ms: number, signal?: AbortSignal): Effect.Effect<void> => {
	if (!signal) return Effect.sleep(ms);
	return Effect.callback<void>(resume => {
		if (signal.aborted) return resume(Effect.void);
		const done = () => resume(Effect.void);
		signal.addEventListener("abort", done, { once: true });
		return Effect.sync(() => signal.removeEventListener("abort", done));
	}).pipe(Effect.raceFirst(Effect.sleep(ms)));
};

/** Bound shutdown even if a provider or one of its inherited pipes never closes. */
export function settleWithin(
	tasks: readonly Effect.Effect<unknown, unknown>[],
	timeoutMs: number,
	ref = true,
): Effect.Effect<void> {
	const deadline = Effect.callback<void>(resume => {
		const timer = setTimeout(() => resume(Effect.void), timeoutMs);
		if (!ref) timer.unref();
		return Effect.sync(() => clearTimeout(timer));
	});
	return Effect.gen(function* () {
		// Race the wait, not cleanup itself: interrupting a provider can block on its finalizers.
		const closing = yield* Effect.forkDetach(
			Effect.forEach(tasks, task => Effect.ignoreCause(task), { concurrency: "unbounded", discard: true }),
			{ startImmediately: true },
		);
		yield* Effect.raceFirst(Fiber.await(closing), deadline);
	});
}

/** How long to keep reading a command's output once it has exited. */
const OUTPUT_DRAIN_MS = 500;

/** Read `stream` to its end. `text` holds what has arrived so far. */
function collectText(stream: ReadableStream<Uint8Array>) {
	const collected = { text: "" };
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const read = fromPromise(async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			collected.text += decoder.decode(value, { stream: true });
		}
		collected.text += decoder.decode();
	}).pipe(Effect.ensuring(Effect.ignore(fromPromise(() => reader.cancel()))));
	return { collected, read };
}

/**
 * Drain both pipes concurrently so a full buffer cannot stall the process. The process's exit ends the wait, not the
 * end of its pipes: a background child can inherit them and hold them open long after the command, or its timeout.
 */
export const commandOutput = (proc: Bun.Subprocess<"ignore", "pipe", "pipe">) =>
	Effect.gen(function* () {
		const stdout = collectText(proc.stdout);
		const stderr = collectText(proc.stderr);
		const readers = yield* Effect.forkChild(
			Effect.all([stdout.read, stderr.read], { concurrency: "unbounded", discard: true }),
		);
		return yield* Effect.gen(function* () {
			yield* fromPromise(() => proc.exited);
			yield* Effect.raceFirst(Fiber.join(readers), Effect.sleep(OUTPUT_DRAIN_MS));
			return {
				stdout: stdout.collected.text,
				stderr: stderr.collected.text,
				ok: proc.exitCode === 0 && proc.signalCode === null,
			};
		}).pipe(Effect.ensuring(Fiber.interrupt(readers)));
	}).pipe(
		Effect.onInterrupt(() =>
			Effect.sync(() => {
				proc.kill();
			}),
		),
	);

/** The absolute path of `command` (a path, or a name on PATH), or undefined when there is none. */
export function findExecutable(command: string): string | undefined {
	if (!command) return undefined;
	const found = Bun.which(command, { PATH: process.env["PATH"] ?? "" });
	return found ? path.resolve(found) : undefined;
}

/** The argv that runs `command`. On Windows it goes past the `.cmd` shims npm installs (see `unwrapShim`). */
export function commandArgv(command: string, args: readonly string[]): string[] {
	if (process.platform !== "win32") return [command, ...args];
	return [...unwrapShim(findExecutable(command) ?? command, findExecutable), ...args];
}

/**
 * `file` without symlinks. On Windows also without the short names (`RUNNER~1`) that `%TEMP%` can have for a long user
 * name, since Git and other programs answer with the long ones.
 */
export const realPath = (file: string): string =>
	process.platform === "win32" ? fs.realpathSync.native(file) : fs.realpathSync(file);

/** `p` with its longest existing ancestor resolved through symlinks (so /tmp and /private/tmp compare equal). */
export function realish(p: string): string {
	const abs = path.resolve(p);
	let base = abs;
	const rest: string[] = [];
	for (;;) {
		const resolved = attempt(() => path.join(realPath(base), ...rest));
		if (Result.isSuccess(resolved)) return resolved.success;
		const parent = path.dirname(base);
		if (parent === base) return abs;
		rest.unshift(path.basename(base));
		base = parent;
	}
}

/** Whether a `path.relative` result leads out of its base directory (`..notes` is a name inside it, not out). */
export const leavesDir = (relative: string): boolean =>
	relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

/** Whether `file` (after symlinks, even when it does not exist yet) is `dir` or inside it. */
export const isWithin = (file: string, dir: string): boolean => !leavesDir(path.relative(realish(dir), realish(file)));
