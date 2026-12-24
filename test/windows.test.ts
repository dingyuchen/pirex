// The Win32 calls that stand in for file modes, process groups and lsof.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, test } from "bun:test";
import { attempt, Effect, Result } from "@/effect.ts";
import {
	killTree,
	moveIfAbsent,
	privateWindowsDirectory,
	processCreated,
	processesUsing,
	quoteArgument,
	spawnBackground,
	trackProcessTree,
	unwrapShim,
	windowsLauncher,
} from "@/windows.ts";
import { removeDir, WINDOWS } from "./fixtures/platform.ts";
import { realPath } from "@/fsutil.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex windows-"));
afterAll(() => removeDir(dir));

const alive = (pid: number) => Result.isSuccess(attempt(() => process.kill(pid, 0)));
async function until(condition: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(20);
	assert.ok(condition(), what);
}

test("arguments are quoted the way Windows programs read them", () => {
	assert.equal(quoteArgument("plain"), "plain");
	assert.equal(quoteArgument(""), '""');
	assert.equal(quoteArgument("a b"), '"a b"');
	assert.equal(quoteArgument('say "hi"'), '"say \\"hi\\""');
	assert.equal(quoteArgument("C:\\a b\\"), '"C:\\a b\\\\"');
	assert.equal(quoteArgument('a\\"b'), '"a\\\\\\"b"');
});

test("the launcher passes on its arguments and keeps the user's name out of cmd.exe's code page", () => {
	const text = windowsLauncher("D:\\bun\\bun.exe", "D:\\100% pirex\\bin\\pirex.ts");
	assert.ok(text.includes('"D:\\bun\\bun.exe" "D:\\100%% pirex\\bin\\pirex.ts" %*\r\n'), text);
	assert.throws(() => windowsLauncher("D:\\bun.exe", "D:\\\u5de5\\pirex.ts"), /cannot run a path/);
	const home = `${os.homedir()}\\x\\bun.exe`;
	assert.ok(windowsLauncher(home, home).includes('"%USERPROFILE%\\x\\bun.exe"'));
});

test("an npm .cmd shim runs its program without cmd.exe", () => {
	const shim = path.join(dir, "tool.cmd");
	const script = path.join(dir, "node_modules", "tool", "cli.js");
	fs.mkdirSync(path.dirname(script), { recursive: true });
	fs.writeFileSync(script, "");
	fs.writeFileSync(
		shim,
		'@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n' +
			'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n',
	);
	if (WINDOWS)
		assert.deepEqual(
			unwrapShim(shim, () => "C:\\node.exe"),
			["C:\\node.exe", script],
		);
	fs.writeFileSync(shim, "@echo off\r\necho something else\r\n");
	assert.deepEqual(
		unwrapShim(shim, () => undefined),
		[shim],
	);
});

describe.skipIf(!WINDOWS)("Win32 (only Windows has these calls)", () => {
	const access = (target: string) =>
		Bun.spawnSync(["icacls.exe", target])
			.stdout.toString()
			.split("\n")
			.filter(line => /:\(/.test(line));

	test("a private directory admits only its user, and one that others can write to is refused", () => {
		const made = path.join(dir, "private");
		assert.equal(privateWindowsDirectory(made), made);
		assert.equal(access(made).length, 1, "one entry");
		assert.match(access(made)[0]!, /\(OI\)\(CI\)\(F\)/);
		const file = path.join(made, "secret");
		fs.writeFileSync(file, "x");
		assert.equal(access(file).length, 1, "files inherit it");
		assert.equal(privateWindowsDirectory(made), made, "accepted again");
		assert.equal(Bun.spawnSync(["icacls.exe", made, "/grant", "*S-1-1-0:(OI)(CI)R"]).exitCode, 0);
		assert.throws(() => privateWindowsDirectory(made));
	});

	test("a process is identified by its creation time", async () => {
		const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
		const created = processCreated(child.pid);
		assert.ok(created);
		assert.equal(processCreated(child.pid), created);
		child.kill();
		await child.exited;
		assert.notEqual(processCreated(child.pid), created);
	});

	test("the processes that hold a file open are found", async () => {
		const file = path.join(dir, "held");
		fs.writeFileSync(file, "x");
		assert.deepEqual(processesUsing(file), []);
		const held = fs.openSync(file, "r");
		try {
			assert.deepEqual(processesUsing(file), [process.pid]);
		} finally {
			fs.closeSync(held);
		}
	});

	test("a new file is moved into place only when nothing is there, and can be replaced at once", () => {
		const [first, second, target] = ["first", "second", "target"].map(name => path.join(dir, `move-${name}`));
		fs.writeFileSync(first!, "1");
		fs.writeFileSync(second!, "2");
		assert.equal(moveIfAbsent(first!, target!), true);
		assert.equal(moveIfAbsent(second!, target!), false);
		assert.equal(fs.readFileSync(target!, "utf8"), "1");
		fs.renameSync(second!, target!);
		assert.equal(fs.readFileSync(target!, "utf8"), "2");
	});

	const parent = (pidFile: string) =>
		`const c = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
		await Bun.write(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`;

	test("stopping a tracked process stops its children too", async () => {
		const pidFile = path.join(dir, "tracked.pid");
		const child = Bun.spawn([process.execPath, "-e", `await Bun.stdin.text(); ${parent(pidFile)}`], { stdin: "pipe" });
		const tree = trackProcessTree(child.pid);
		child.stdin.end();
		await until(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, "grandchild started");
		const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
		assert.ok(alive(grandchild));
		await Effect.runPromise(tree.stop);
		tree.release();
		await child.exited;
		await until(() => !alive(grandchild), "grandchild stopped");
	});

	test("a background process gets its arguments, environment and directory, and killTree ends it", async () => {
		const out = path.join(dir, "background.json");
		const pidFile = path.join(dir, "background.pid");
		const args = ["a b", 'q"uote', "back\\slash\\", "", "\u732b"];
		const source = `await Bun.write(${JSON.stringify(out)}, JSON.stringify([process.argv.slice(1), process.cwd(), process.env.MARK]));
		${parent(pidFile)}`;
		const pid = spawnBackground([process.execPath, "-e", source, ...args], dir, { ...process.env, MARK: "\u732b=1" });
		await until(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, "started");
		const [argv, cwd, mark] = JSON.parse(fs.readFileSync(out, "utf8"));
		assert.deepEqual(argv, args);
		assert.equal(realPath(cwd), realPath(dir));
		assert.equal(mark, "\u732b=1");
		const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
		killTree(pid);
		await until(() => !alive(pid) && !alive(grandchild), "both ended");
	});
});
