// Small filesystem helpers: atomic JSON writes and tolerant reads.
import fs from "node:fs";
import path from "node:path";
import { type LoggedEvent, parseRecord, type RecordKind, Records, type RunEvent } from "./domain.ts";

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
	try {
		try {
			fs.writeFileSync(fd, text);
			if (sync) fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return tmp;
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

/** Write `value` as JSON to `file` atomically: a temp file in the same directory, fsync, then rename. */
export function writeJsonAtomic(file: string, value: unknown): void {
	const tmp = stageJson(file, value, true);
	try {
		fs.renameSync(tmp, file);
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

/** Create `file` with `value` only if it does not exist. Returns true when this call created it. */
export function createJsonExclusive(file: string, value: unknown): boolean {
	const tmp = stageJson(file, value, false);
	try {
		fs.linkSync(tmp, file); // atomic create-if-absent
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

/** Read text, ignoring only missing files. */
export function readText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		return undefined;
	}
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
	try {
		const value = readJson(file);
		return kind.check(value) ? value : undefined;
	} catch {
		return undefined;
	}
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

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
	if (signal?.aborted) return Promise.resolve();
	return new Promise(resolve => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
};

/** Bound shutdown even if a provider or one of its inherited pipes never closes. */
export async function settleWithin(tasks: Promise<unknown>[], timeoutMs: number, ref = true): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	using timer = setTimeout(resolve, timeoutMs);
	if (!ref) timer.unref();
	await Promise.race([Promise.allSettled(tasks), promise]);
}

/** Drain both pipes concurrently so a full buffer cannot stall the process. */
export async function commandOutput(proc: Bun.Subprocess<"ignore", "pipe", "pipe">) {
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, ok: proc.exitCode === 0 && proc.signalCode === null };
}

/** The absolute path of `command` (a path, or a name on PATH), or undefined when there is none. */
export function findExecutable(command: string): string | undefined {
	if (!command) return undefined;
	const found = Bun.which(command, { PATH: process.env["PATH"] ?? "" });
	return found ? path.resolve(found) : undefined;
}

/** `p` with its longest existing ancestor resolved through symlinks (so /tmp and /private/tmp compare equal). */
export function realish(p: string): string {
	const abs = path.resolve(p);
	let base = abs;
	const rest: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync(base), ...rest);
		} catch {
			const parent = path.dirname(base);
			if (parent === base) return abs;
			rest.unshift(path.basename(base));
			base = parent;
		}
	}
}

/** Whether a `path.relative` result leads out of its base directory (`..notes` is a name inside it, not out). */
export const leavesDir = (relative: string): boolean =>
	relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

/** Whether `file` (after symlinks, even when it does not exist yet) is `dir` or inside it. */
export const isWithin = (file: string, dir: string): boolean => !leavesDir(path.relative(realish(dir), realish(file)));
