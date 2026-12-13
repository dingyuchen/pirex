import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import { hunkExtensionSource } from "../src/hunk-extension.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_JSON_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

type RegisteredCommand = {
	command: { id: string; title: string; key?: string | string[] };
	handler: (ctx: { notify: (message: string, type?: string) => void }) => Promise<void> | void;
};

type Notification = { message: string; type: string | undefined };

async function loadExtensionFrom(dir: string): Promise<{
	commands: RegisteredCommand[];
	extPath: string;
}> {
	const extPath = path.join(dir, "extension.mjs");
	fs.writeFileSync(extPath, hunkExtensionSource, { encoding: "utf8", mode: 0o600 });
	// Unique query busts Bun's ESM cache so each test gets a fresh closure (e.g. `submitting` state).
	const mod = (await import(`${pathToFileURL(extPath).href}?t=${Date.now()}-${Math.random()}`)) as {
		default?: unknown;
	};
	assert.equal(typeof mod.default, "function", "extension must default-export a factory function");
	const commands: RegisteredCommand[] = [];
	(
		mod.default as (hunk: {
			registerCommand: (command: RegisteredCommand["command"], handler: RegisteredCommand["handler"]) => void;
		}) => void
	)({
		registerCommand(command, handler) {
			commands.push({ command, handler });
		},
	});
	return { commands, extPath };
}

function writeExecutable(filePath: string, body: string): void {
	fs.writeFileSync(filePath, body, { encoding: "utf8", mode: 0o755 });
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function findRealHunk(): string | undefined {
	try {
		const out = execFileSync("which", ["hunk"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		return out.length > 0 ? out : undefined;
	} catch {
		return undefined;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs: number, intervalMs = 50): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await Bun.sleep(intervalMs);
	}
	return predicate();
}

test("hunkExtensionSource registers Ctrl+Enter command and publishes {sessionId} atomically", async () => {
	assert.doesNotMatch(hunkExtensionSource, /\bmkdir(?:Sync)?\b/, "extension must never recreate PIREX_REVIEW_DIR");
	assert.doesNotMatch(hunkExtensionSource, /\brex\b/i, "extension must not invoke Rex");

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-ext-"));
	try {
		const reviewDir = path.join(root, "review");
		const binDir = path.join(root, "bin");
		fs.mkdirSync(reviewDir, { mode: 0o700 });
		fs.mkdirSync(binDir, { mode: 0o700 });

		const expectedSessionId = "11111111-2222-4333-8444-555555555555";
		const otherSessionId = "99999999-8888-4777-8666-555555555555";
		const argsLog = path.join(root, "args.log");
		writeExecutable(
			path.join(binDir, "hunk"),
			[
				"#!/bin/sh",
				`printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
				`printf '{"sessions":[{"pid":1,"sessionId":"${otherSessionId}"},{"pid":${process.pid},"sessionId":"${expectedSessionId}"}]}\\n'`,
				"",
			].join("\n"),
		);

		const { commands } = await loadExtensionFrom(reviewDir);
		assert.equal(commands.length, 1);
		assert.equal(commands[0]!.command.id, "submit-review");
		assert.equal(commands[0]!.command.key, "ctrl+enter");
		assert.ok(commands[0]!.command.title.length > 0);

		const notices: Notification[] = [];
		const ctx = { notify: (message: string, type?: string) => notices.push({ message, type }) };

		await withEnv(
			{
				PIREX_REVIEW_DIR: reviewDir,
				PIREX_HUNK_BIN: undefined,
				PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
			},
			async () => {
				await commands[0]!.handler(ctx);
				await commands[0]!.handler(ctx);
			},
		);

		const entries = fs.readdirSync(reviewDir);
		const jsonFiles = entries.filter(name => name.endsWith(".json"));
		const tmpFiles = entries.filter(name => name.endsWith(".tmp"));
		assert.equal(jsonFiles.length, 2, "each Ctrl+Enter publishes a new unique record");
		assert.equal(tmpFiles.length, 0, "no temporary files left behind");
		assert.notEqual(jsonFiles[0], jsonFiles[1]);

		for (const file of jsonFiles) {
			assert.match(file, UUID_JSON_RE);
			const parsed = JSON.parse(fs.readFileSync(path.join(reviewDir, file), "utf8")) as Record<string, unknown>;
			assert.deepEqual(parsed, { sessionId: expectedSessionId });
		}

		assert.deepEqual(fs.readFileSync(argsLog, "utf8").trim().split("\n"), [
			"session list --json",
			"session list --json",
		]);
		assert.equal(notices.length, 2);
		assert.equal(notices[0]!.type, "info");
		assert.match(notices[0]!.message, /Pirex/i);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("hunkExtensionSource validates PIREX_REVIEW_DIR and never recreates missing directories", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-ext-dir-"));
	try {
		const scriptDir = path.join(root, "script");
		const binDir = path.join(root, "bin");
		const symlinkTarget = path.join(root, "target");
		const symlinkDir = path.join(root, "link");
		const missingDir = path.join(root, "deleted-review");
		const raceDir = path.join(root, "race-review");
		fs.mkdirSync(scriptDir, { mode: 0o700 });
		fs.mkdirSync(binDir, { mode: 0o700 });
		fs.mkdirSync(symlinkTarget, { mode: 0o700 });
		fs.symlinkSync(symlinkTarget, symlinkDir);
		fs.mkdirSync(raceDir, { mode: 0o700 });

		const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		writeExecutable(
			path.join(binDir, "hunk"),
			[
				"#!/bin/sh",
				`if [ -n "$DELETE_DIR_DURING_LIST" ]; then rm -rf "$DELETE_DIR_DURING_LIST"; fi`,
				`printf '{"sessions":[{"pid":${process.pid},"sessionId":"${sessionId}"}]}\\n'`,
				"",
			].join("\n"),
		);

		const { commands } = await loadExtensionFrom(scriptDir);
		const handler = commands[0]!.handler;

		// 1. Missing env var
		const missingNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: undefined, PIREX_HUNK_BIN: undefined, PATH: binDir }, async () => {
			await handler({ notify: (message, type) => missingNotices.push({ message, type }) });
		});
		assert.equal(missingNotices[0]?.type, "error");
		assert.match(missingNotices[0]!.message, /PIREX_REVIEW_DIR/);

		// 2. Relative path
		const relNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: "relative/dir", PIREX_HUNK_BIN: undefined, PATH: binDir }, async () => {
			await handler({ notify: (message, type) => relNotices.push({ message, type }) });
		});
		assert.equal(relNotices[0]?.type, "error");

		// 3. Deleted/missing directory is never recreated
		const deletedNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: missingDir, PIREX_HUNK_BIN: undefined, PATH: binDir }, async () => {
			await handler({ notify: (message, type) => deletedNotices.push({ message, type }) });
		});
		assert.equal(deletedNotices[0]?.type, "error");
		assert.equal(fs.existsSync(missingDir), false, "missing review directory must never be recreated");

		// 4. Symlink directory is rejected without writing to target
		const linkNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: symlinkDir, PIREX_HUNK_BIN: undefined, PATH: binDir }, async () => {
			await handler({ notify: (message, type) => linkNotices.push({ message, type }) });
		});
		assert.equal(linkNotices[0]?.type, "error");
		assert.deepEqual(fs.readdirSync(symlinkTarget), []);

		// 5. Directory removed while `hunk session list --json` is running is never recreated
		const raceNotices: Notification[] = [];
		await withEnv(
			{
				PIREX_REVIEW_DIR: raceDir,
				PIREX_HUNK_BIN: undefined,
				DELETE_DIR_DURING_LIST: raceDir,
				PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
			},
			async () => {
				await handler({ notify: (message, type) => raceNotices.push({ message, type }) });
			},
		);
		assert.equal(raceNotices[0]?.type, "error");
		assert.equal(fs.existsSync(raceDir), false, "removed review directory must not be recreated during publish");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("hunkExtensionSource handles daemon/list errors and deduplicates overlapping submissions", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-ext-err-"));
	try {
		const reviewDir = path.join(root, "review");
		const binDir = path.join(root, "bin");
		fs.mkdirSync(reviewDir, { mode: 0o700 });
		fs.mkdirSync(binDir, { mode: 0o700 });

		const { commands } = await loadExtensionFrom(reviewDir);
		const handler = commands[0]!.handler;

		const fakeHunk = path.join(binDir, "hunk");

		// No matching PID
		writeExecutable(
			fakeHunk,
			'#!/bin/sh\nprintf \'{"sessions":[{"pid":99999999,"sessionId":"11111111-1111-4111-8111-111111111111"}]}\\n\'\n',
		);
		const noMatchNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: reviewDir, PIREX_HUNK_BIN: fakeHunk }, async () => {
			await handler({ notify: (message, type) => noMatchNotices.push({ message, type }) });
		});
		assert.equal(noMatchNotices[0]?.type, "error");
		assert.deepEqual(
			fs.readdirSync(reviewDir).filter(f => f.endsWith(".json")),
			[],
		);

		// Malformed JSON
		writeExecutable(fakeHunk, "#!/bin/sh\nprintf 'not-json\\n'\n");
		const badJsonNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: reviewDir, PIREX_HUNK_BIN: fakeHunk }, async () => {
			await handler({ notify: (message, type) => badJsonNotices.push({ message, type }) });
		});
		assert.equal(badJsonNotices[0]?.type, "error");
		assert.deepEqual(
			fs.readdirSync(reviewDir).filter(f => f.endsWith(".json")),
			[],
		);

		// Non-zero exit
		writeExecutable(fakeHunk, "#!/bin/sh\necho daemon down >&2\nexit 1\n");
		const failNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: reviewDir, PIREX_HUNK_BIN: fakeHunk }, async () => {
			await handler({ notify: (message, type) => failNotices.push({ message, type }) });
		});
		assert.equal(failNotices[0]?.type, "error");
		assert.deepEqual(
			fs.readdirSync(reviewDir).filter(f => f.endsWith(".json")),
			[],
		);

		// Overlapping invocations deduplicate while in-flight
		const sessionId = "22222222-3333-4444-8555-666666666666";
		writeExecutable(
			fakeHunk,
			`#!/bin/sh\nsleep 0.2\nprintf '{"sessions":[{"pid":${process.pid},"sessionId":"${sessionId}"}]}\\n'\n`,
		);
		const overlapNotices: Notification[] = [];
		await withEnv({ PIREX_REVIEW_DIR: reviewDir, PIREX_HUNK_BIN: fakeHunk }, async () => {
			const ctx = { notify: (message: string, type?: string) => overlapNotices.push({ message, type }) };
			const first = handler(ctx);
			const second = handler(ctx);
			await Promise.all([first, second]);
		});
		const published = fs.readdirSync(reviewDir).filter(f => f.endsWith(".json"));
		assert.equal(published.length, 1, "overlapping Ctrl+Enter should publish only once");
		assert.ok(overlapNotices.some(n => /already sending/i.test(n.message)));
		assert.ok(overlapNotices.some(n => /sent saved review comments/i.test(n.message)));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("real Hunk 0.25.0 loads extension and triggers Ctrl+Enter on modifyOtherKeys and Kitty CSI u", async () => {
	const realHunk = findRealHunk();
	if (!realHunk) return;

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-hunk-real-"));
	let proc: Bun.Subprocess | undefined;
	try {
		const repo = path.join(root, "repo");
		const reviewDir = path.join(root, "review");
		const homeDir = path.join(root, "home");
		const binDir = path.join(root, "bin");
		fs.mkdirSync(repo, { recursive: true });
		fs.mkdirSync(reviewDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "T");
		git("config", "commit.gpgsign", "false");
		fs.writeFileSync(path.join(repo, "file.txt"), "one\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		fs.writeFileSync(path.join(repo, "file.txt"), "one\ntwo\n");

		const extPath = path.join(reviewDir, "extension.mjs");
		fs.writeFileSync(extPath, hunkExtensionSource, { encoding: "utf8", mode: 0o600 });

		const expectedSessionId = "33333333-4444-4555-8666-777777777777";
		const pidLog = path.join(root, "ppid.log");
		writeExecutable(
			path.join(binDir, "hunk"),
			[
				"#!/bin/sh",
				'if [ "$1" = "session" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then',
				`  printf '%s\\n' "$PPID" >> ${JSON.stringify(pidLog)}`,
				`  printf '{"sessions":[{"pid":1,"sessionId":"00000000-0000-4000-8000-000000000000"},{"pid":%s,"sessionId":"${expectedSessionId}"}]}\\n' "$PPID"`,
				"  exit 0",
				"fi",
				`exec ${JSON.stringify(realHunk)} "$@"`,
				"",
			].join("\n"),
		);

		const env: Record<string, string> = {
			...(process.env as Record<string, string>),
			PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
			HOME: homeDir,
			XDG_CONFIG_HOME: path.join(homeDir, ".config"),
			XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
			XDG_RUNTIME_DIR: path.join(root, "runtime"),
			PIREX_REVIEW_DIR: reviewDir,
			TERM: "xterm-256color",
		};
		delete env["PIREX_HUNK_BIN"];

		let screen = "";
		proc = Bun.spawn([realHunk, "diff", "--extension", extPath], {
			cwd: repo,
			env,
			terminal: {
				cols: 120,
				rows: 36,
				data(_term, chunk) {
					screen += Buffer.from(chunk).toString("utf8");
				},
			},
		});

		const ready = await waitFor(() => screen.includes("file.txt") && screen.includes("Extensions"), 8000);
		assert.equal(ready, true, "Hunk should render the diff and load the Extensions menu");
		await Bun.sleep(200);

		const listJsonFiles = () => fs.readdirSync(reviewDir).filter(name => name.endsWith(".json"));

		// Plain CR (what legacy terminals without Kitty/modifyOtherKeys send for Ctrl+Enter) must not publish.
		proc.terminal!.write("\r");
		await Bun.sleep(300);
		assert.equal(listJsonFiles().length, 0, "plain Enter must not trigger Ctrl+Enter submit");

		// xterm modifyOtherKeys Ctrl+Enter: ESC [ 27 ; 5 ; 13 ~
		proc.terminal!.write("\x1b[27;5;13~");
		assert.equal(
			await waitFor(() => listJsonFiles().length === 1, 5000),
			true,
			"modifyOtherKeys Ctrl+Enter should publish a review record",
		);
		assert.equal(
			await waitFor(() => screen.includes("Sent saved review comments to Pirex"), 3000),
			true,
			"Hunk should display the extension confirmation toast",
		);

		// Kitty CSI u Ctrl+Enter: ESC [ 13 ; 5 u
		proc.terminal!.write("\x1b[13;5u");
		assert.equal(
			await waitFor(() => listJsonFiles().length === 2, 5000),
			true,
			"Kitty CSI u Ctrl+Enter should publish a second review record",
		);

		const published = listJsonFiles();
		assert.equal(published.length, 2);
		for (const file of published) {
			assert.match(file, UUID_JSON_RE);
			const parsed = JSON.parse(fs.readFileSync(path.join(reviewDir, file), "utf8")) as { sessionId?: unknown };
			assert.deepEqual(parsed, { sessionId: expectedSessionId });
			assert.match(String(parsed.sessionId), UUID_RE);
		}
		assert.deepEqual(
			fs.readdirSync(reviewDir).filter(name => name.endsWith(".tmp")),
			[],
		);

		const seenPids = fs.readFileSync(pidLog, "utf8").trim().split("\n");
		assert.deepEqual(seenPids, [String(proc.pid), String(proc.pid)]);
	} finally {
		if (proc) {
			proc.kill();
			await proc.exited;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
