// The Win32 calls Pirex needs where Node's portable API has no equivalent on Windows: directories private to the user,
// the identity of a process, processes that outlive their terminal, and stopping a process with everything it started.
// Nothing here is loaded, or may be called, on another platform.
import { dlopen, type Pointer, read } from "bun:ffi";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";

const load = () => ({
	...dlopen("kernel32.dll", {
		AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
		CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
		CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
		CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
		CreateProcessW: {
			args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
			returns: "i32",
		},
		GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
		LocalFree: { args: ["u64"], returns: "u64" },
		MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
		OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
		QueryInformationJobObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
		TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
	}).symbols,
	...dlopen("advapi32.dll", {
		ConvertSecurityDescriptorToStringSecurityDescriptorW: {
			args: ["u64", "u32", "u32", "ptr", "ptr"],
			returns: "i32",
		},
		ConvertSidToStringSidW: { args: ["u64", "ptr"], returns: "i32" },
		ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
		GetNamedSecurityInfoW: { args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
		GetTokenInformation: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
		OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
	}).symbols,
	...dlopen("ntdll.dll", {
		NtQueryInformationFile: { args: ["u64", "ptr", "ptr", "u32", "i32"], returns: "i32" },
	}).symbols,
});

let loaded: ReturnType<typeof load> | undefined;
const win32 = () => (loaded ??= load());

/** `text` as the NUL-terminated UTF-16 the Win32 API takes. */
const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

/** The value a call stored in an 8-byte out parameter (a handle or a pointer). */
const out = () => new BigUint64Array(1);

/** Copy the NUL-terminated UTF-16 string at `address`, and free it. */
function takeString(address: bigint): string {
	const units: number[] = [];
	for (let i = 0; ; i += 2) {
		const unit = read.u16(Number(address) as Pointer, i);
		if (unit === 0) break;
		units.push(unit);
	}
	win32().LocalFree(address);
	return String.fromCharCode(...units);
}

// ── private directories ────────────────────────────────────────────────────────────────────────────────────────────

const OWNER_AND_DACL = 1 | 4;

let userSid: string | undefined;

/** The security identifier of the user running this process. */
function currentUserSid(): string {
	if (userSid) return userSid;
	const api = win32();
	const process_ = api.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, process.pid);
	const token = out();
	const opened = api.OpenProcessToken(process_, 8 /* TOKEN_QUERY */, token);
	api.CloseHandle(process_);
	if (!opened) throw new Error("could not read the current Windows user");
	try {
		// TOKEN_USER: a pointer to the SID, its attributes, then the SID itself (at most 68 bytes).
		const user = new BigUint64Array(16);
		const text = out();
		if (
			!api.GetTokenInformation(token[0]!, 1 /* TokenUser */, user, user.byteLength, new Uint32Array(1)) ||
			!api.ConvertSidToStringSidW(user[0]!, text)
		)
			throw new Error("could not read the current Windows user");
		return (userSid = takeString(text[0]!));
	} finally {
		api.CloseHandle(token[0]!);
	}
}

/** Run `use` with the security descriptor `sddl` describes. */
function withDescriptor<T>(sddl: string, use: (descriptor: bigint) => T): T {
	const api = win32();
	const descriptor = out();
	if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, descriptor, null))
		throw new Error("could not build a Windows security descriptor");
	try {
		return use(descriptor[0]!);
	} finally {
		api.LocalFree(descriptor[0]!);
	}
}

/** The owner and access list of a descriptor as text, without the flag that only records how they were inherited. */
function describe(descriptor: bigint): string {
	const text = out();
	if (!win32().ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, OWNER_AND_DACL, text, null))
		throw new Error("could not read a Windows security descriptor");
	return takeString(text[0]!).replace(/D:([A-Z]*)/, (_, flags: string) => `D:${flags.replace("AI", "")}`);
}

/**
 * Create `dir` so that only the current user can open it or anything in it, or check that an existing one is like that.
 * An existing directory is never repaired: someone may already hold it open. The descriptor is the one Codex requires of
 * the directory its socket is in.
 */
export function privateWindowsDirectory(dir: string): string {
	const api = win32();
	const sid = currentUserSid();
	return withDescriptor(`O:${sid}D:P(A;OICI;FA;;;${sid})`, descriptor => {
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		// SECURITY_ATTRIBUTES: its size, the descriptor, and no handle inheritance. This fails when `dir` exists.
		api.CreateDirectoryW(wide(dir), new BigUint64Array([24n, descriptor, 0n]));
		const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
		const found = out();
		const read =
			stat?.isDirectory() &&
			api.GetNamedSecurityInfoW(wide(dir), 1 /* SE_FILE_OBJECT */, OWNER_AND_DACL, null, null, null, null, found) === 0;
		if (!read) throw new Error(`Expected a private Pirex directory: ${dir}`);
		try {
			if (describe(found[0]!) !== describe(descriptor))
				throw new Error(`Expected a private Pirex directory: ${dir} is open to other users`);
		} finally {
			api.LocalFree(found[0]!);
		}
		return dir;
	});
}

/** Where a program keeps this user's data on this machine. */
export const localAppData = (): string => process.env["LOCALAPPDATA"] || path.join(os.homedir(), "AppData", "Local");

// ── processes ──────────────────────────────────────────────────────────────────────────────────────────────────────

const STILL_RUNNING = 0x102; // WAIT_TIMEOUT

/**
 * When the running process `pid` was created, or undefined when there is none (or it belongs to someone else). With the
 * PID it identifies a process: Windows reuses PIDs quickly.
 */
export function processCreated(pid: number): string | undefined {
	const api = win32();
	const handle = api.OpenProcess(0x101000 /* SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
	if (!handle) return undefined;
	try {
		const created = out();
		if (api.WaitForSingleObject(handle, 0) !== STILL_RUNNING) return undefined;
		return api.GetProcessTimes(handle, created, out(), out(), out()) ? String(created[0]) : undefined;
	} finally {
		api.CloseHandle(handle);
	}
}

/** Quote one argument the way C runtimes split a Windows command line. */
export function quoteArgument(arg: string): string {
	if (arg && !/[\s"]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Start a process that outlives this one and its terminal, without a window or any output. Rex ends every process of a
 * pane with the pane, including `detached` ones, unless they leave the pane's job when they are created.
 */
export function spawnBackground(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv): number {
	const command = argv.map(quoteArgument).join(" ");
	const variables = Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}\0`]));
	const startup = new Uint32Array(26); // STARTUPINFOW, which starts with its own size
	startup[0] = startup.byteLength;
	const info = new Uint8Array(24); // PROCESS_INFORMATION: process and thread handles, then their IDs
	const NEW_GROUP_NO_WINDOW_UNICODE = 0x200 | 0x08000000 | 0x400;
	const create = (flags: number) =>
		win32().CreateProcessW(
			null,
			wide(command),
			null,
			null,
			0,
			NEW_GROUP_NO_WINDOW_UNICODE | flags,
			wide(variables.join("")),
			wide(cwd),
			startup,
			info,
		);
	// A job that does not let its processes leave refuses the first call.
	if (!create(0x01000000 /* CREATE_BREAKAWAY_FROM_JOB */) && !create(0)) throw new Error(`could not start ${argv[0]}`);
	const view = new DataView(info.buffer);
	for (const offset of [0, 8]) win32().CloseHandle(view.getBigUint64(offset, true));
	return view.getUint32(16, true);
}

/**
 * `spawnBackground` for a caller that starts and watches an ordinary child process: this process stands in for the real
 * one, failing if it exits within a minute. Both work in `cwd`.
 */
export const runInBackground = Effect.fnUntraced(function* (
	argv: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
) {
	process.chdir(cwd);
	const pid = spawnBackground(argv, cwd, env);
	const created = processCreated(pid);
	for (let i = 0; i < 300; i++) {
		if (created === undefined || processCreated(pid) !== created) return 1;
		yield* Effect.sleep(200);
	}
	return 0;
});

/** End `pid` and every process descended from it. */
export function killTree(pid: number): void {
	const taskkill = path.join(process.env["SystemRoot"] || "C:\\Windows", "System32", "taskkill.exe");
	// Rare (a server that never started listening), and it returns within milliseconds.
	// oxlint-disable-next-line pirex/no-spawn-sync
	Bun.spawnSync([taskkill, "/PID", String(pid), "/T", "/F"], { windowsHide: true });
}

/**
 * Track the running process `pid` and everything it starts from now on, so `stop` can end them all, even those whose
 * parent has already exited. `release` stops tracking and leaves them running.
 */
export function trackProcessTree(pid: number): { stop: Effect.Effect<void>; release: () => void } {
	const api = win32();
	const job = api.CreateJobObjectW(null, null);
	const handle = api.OpenProcess(0x101 /* PROCESS_TERMINATE | PROCESS_SET_QUOTA */, 0, pid);
	if (handle) {
		api.AssignProcessToJobObject(job, handle);
		api.CloseHandle(handle);
	}
	const active = () => {
		const counts = new Uint32Array(12); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION; [10] is ActiveProcesses
		return api.QueryInformationJobObject(job, 1, counts, counts.byteLength, null) ? counts[10]! : 0;
	};
	return {
		stop: Effect.gen(function* () {
			api.TerminateJobObject(job, 1);
			// Their files stay open, and so cannot be deleted, until they are gone.
			for (let i = 0; active() > 0 && i < 100; i++) yield* Effect.sleep(20);
		}),
		release: () => void api.CloseHandle(job),
	};
}

/** `file` as the Win32 API takes it, however long. */
const widePath = (file: string) => wide(path.toNamespacedPath(file));

/** The processes that have `file` open, or none when it cannot be read. */
export function processesUsing(file: string): number[] {
	const api = win32();
	const handle = api.CreateFileW(
		widePath(file),
		0x80 /* FILE_READ_ATTRIBUTES */,
		7 /* share everything */,
		null,
		3 /* OPEN_EXISTING */,
		0,
		null,
	);
	if (BigInt.asIntN(64, handle) === -1n) return [];
	try {
		// FILE_PROCESS_IDS_USING_FILE_INFORMATION: a 32-bit count, then a 64-bit PID each.
		const list = new BigUint64Array(129);
		const status = api.NtQueryInformationFile(handle, new BigUint64Array(2), list, list.byteLength, 47);
		return status === 0 ? Array.from(list.subarray(1, 1 + Number(list[0]! & 0xffffffffn)), Number) : [];
	} finally {
		api.CloseHandle(handle);
	}
}

/** Move `from` to `to` unless that exists, in one step. Returns whether it moved. */
export const moveIfAbsent = (from: string, to: string): boolean =>
	win32().MoveFileExW(widePath(from), widePath(to), 0) !== 0;

// ── command shims ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What an npm `.cmd` shim runs: the program, or Node and the script. Running that directly keeps `cmd.exe` from
 * reinterpreting the arguments, and makes the process Pirex starts the one it can stop. Other files stay as they are.
 */
export function unwrapShim(file: string, findExecutable: (command: string) => string | undefined): string[] {
	if (!/\.cmd$/i.test(file)) return [file];
	const shim = fs.readFileSync(file, "utf8");
	const target = [...shim.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/g)].at(-1)?.[1];
	if (!target) return [file];
	const resolved = path.resolve(path.dirname(file), target);
	if (/\.exe$/i.test(resolved)) return [resolved];
	if (!/\.[cm]?js$/i.test(resolved)) return [file];
	const beside = path.join(path.dirname(file), "node.exe");
	const node = fs.existsSync(beside) ? beside : findExecutable("node");
	return node ? [node, resolved] : [file];
}

/**
 * `pirex.cmd`, which runs Pirex from source: what the first line of `bin/pirex.ts` does elsewhere. Bun reads neither
 * the workspace's `.env` nor its `bunfig.toml`, and is told so in the environment to keep flags out of the command.
 */
export function windowsLauncher(bun: string, script: string): string {
	const quoted = (file: string) => {
		const home = os.homedir();
		// cmd.exe reads the file in the machine's old code page, so keep the user's name out of it.
		const inHome = file.toLowerCase().startsWith(`${home.toLowerCase()}\\`);
		const rest = (inHome ? file.slice(home.length) : file).replaceAll("%", "%%");
		if (/[^\x20-\x7e]/.test(rest)) throw new Error(`cmd.exe cannot run a path with these characters: ${file}`);
		return `"${inHome ? "%USERPROFILE%" : ""}${rest}"`;
	};
	return [
		"@echo off",
		"setlocal",
		'set "BUN_OPTIONS=--no-env-file --config=NUL"',
		`${quoted(bun)} ${quoted(script)} %*`,
		"",
	].join("\r\n");
}
