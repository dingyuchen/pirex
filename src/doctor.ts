// `pirex doctor`: check, before a run finds out the hard way, everything Pirex needs: the runtime and OpenTUI's native
// library, a reachable Rex server, the Codex and Claude Code CLIs (version and sign-in, without sending a prompt), that
// each registered ACP agent answers `initialize`, the image protocol Pirex would draw with, and whether the state
// directory is kept out of git.
//
// Every check ends ✓ (ok), ⚠ (warn: Pirex may still work) or ✗ (fail), and every non-ok check carries a one-line fix.
// A problem with Codex or Claude fails only when that agent is the default one (otherwise it warns): many people use
// only one of them. A registered ACP agent that does not start always fails, since someone registered it to use it.
import fs from "node:fs";
import path from "node:path";
import { displaySafe } from "./attachments.js";
import { PROTOCOL_VERSION, type AcpCommand } from "./agents/acp.js";
import { claudeBin, claudeUnavailable } from "./agents/claude.js";
import { codexBin } from "./agents/codex.js";
import { JsonRpcError, JsonRpcProcess } from "./agents/jsonrpc.js";
import { agentsFile, defaultAgentRef, findExecutable, parseAgentRef, registeredAgents } from "./agents/registry.js";
import { errorCode, errorMessage, leavesDir, realish } from "./fsutil.js";
import { COMPILED } from "./pane.js";
import { REX_BIN } from "./rex.js";
import { VERSION } from "./version.js";

/**
 * The versions Pirex is tested with. Below `min` or at `below` and above, a tool still runs, so doctor only warns;
 * the runtime minimum is a hard requirement (`engines` in package.json).
 */
export const TESTED_VERSIONS = {
	bun: { min: "1.4.5" },
	rex: { min: "1.0.0", below: "2.0.0" },
	codex: { min: "0.175.0", below: "0.200.0" },
	claude: { min: "2.1.341", below: "3.0.0" },
} as const;

export type VersionRange = { readonly min: string; readonly below?: string };

/** The default time each probe (a CLI call, an ACP `initialize`) may take. */
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export type CheckStatus = "ok" | "warn" | "fail";
export type Check = {
	readonly name: string;
	readonly status: CheckStatus;
	readonly detail: string;
	readonly fix?: string;
};
export type DoctorReport = { readonly ok: boolean; readonly checks: readonly Check[] };

export type DoctorOptions = {
	/** The workspace a run would use (for the git check). */
	readonly workspace: string;
	/** The state directory a run would use. */
	readonly stateDir: string;
	readonly timeoutMs?: number;
};

const check = (name: string, status: CheckStatus, detail: string, fix?: string): Check =>
	fix ? { name, status, detail, fix } : { name, status, detail };
const ok = (name: string, detail: string): Check => check(name, "ok", detail);

/** The first `x.y.z` in `text`. */
export function parseVersion(text: string): string | undefined {
	return /\d+\.\d+\.\d+/.exec(text)?.[0];
}

/** Compare two `x.y.z` versions numerically: negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff) return diff;
	}
	return 0;
}

/** Where `version` stands against a tested range: undefined when inside it, else why not. */
export function outsideRange(version: string, range: VersionRange): string | undefined {
	const tested = range.below ? `tested ${range.min} up to, not including, ${range.below}` : `tested from ${range.min}`;
	if (compareVersions(version, range.min) < 0) return `older than tested (${tested})`;
	if (range.below && compareVersions(version, range.below) >= 0) return `newer than tested (${tested})`;
	return undefined;
}

type Ran = {
	readonly ok: boolean;
	readonly code: number | string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly reason: string;
};

/** Run a command without a shell, within `timeoutMs`; never rejects. */
async function run(
	command: string,
	args: readonly string[],
	{ timeoutMs, cwd }: { timeoutMs: number; cwd?: string },
): Promise<Ran> {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn([command, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			...(cwd ? { cwd } : {}),
		});
	} catch (error) {
		return { ok: false, code: errorCode(error) ?? null, stdout: "", stderr: "", reason: errorMessage(error) };
	}
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (proc.exitCode === 0 && proc.signalCode === null) return { ok: true, code: 0, stdout, stderr, reason: "" };
	const timedOut = proc.signalCode === "SIGKILL";
	const code = proc.exitCode;
	const reason = timedOut
		? `no answer within ${timeoutMs / 1000}s`
		: firstLine(stderr) ||
			firstLine(stdout) ||
			(code !== null ? `exit code ${code}` : `terminated by ${proc.signalCode}`);
	return { ok: false, code, stdout, stderr, reason };
}

/** The first non-empty line of `text`, display-safe. */
const firstLine = (text: string): string =>
	displaySafe(
		text
			.split("\n")
			.map(line => line.trim())
			.find(Boolean) ?? "",
		160,
	);

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : {};
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function parseJson(text: string): Obj | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : undefined;
	} catch {
		return undefined;
	}
}

// ── runtime ────────────────────────────────────────────────────────────────────────────────────────────────────────

async function runtimeChecks(): Promise<Check[]> {
	const checks: Check[] = [];
	const bun = process.versions["bun"];
	const { min } = TESTED_VERSIONS.bun;
	const version = parseVersion(bun ?? "");
	const fixRuntime = COMPILED ? "download a newer Pirex release" : `install Bun ${min} or later`;
	if (!version) checks.push(check("runtime", "fail", "could not detect the Bun version", fixRuntime));
	else if (compareVersions(version, min) < 0)
		checks.push(check("runtime", "fail", `Bun ${bun} is below the required version ${min}`, fixRuntime));
	else checks.push(ok("runtime", `Bun ${bun}${COMPILED ? " (embedded)" : ""}`));
	try {
		const { resolveRenderLib } = await import("@opentui/core");
		resolveRenderLib();
		checks.push(ok("opentui", "native library loaded"));
	} catch (error) {
		const fix = COMPILED
			? "download the Pirex binary for this operating system and architecture"
			: "reinstall Pirex's dependencies with `bun install`";
		checks.push(check("opentui", "fail", `native library did not load: ${displaySafe(errorMessage(error), 160)}`, fix));
	}
	return checks;
}

// ── Rex ────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function rexChecks(timeoutMs: number): Promise<Check[]> {
	const bin = REX_BIN();
	const where = findExecutable(bin);
	const source = process.env["PIREX_REX_BIN"] ? "PIREX_REX_BIN" : "PATH";
	if (!where)
		return [
			check(
				"rex",
				"fail",
				`${displaySafe(bin, 200)} not found (${source})`,
				"install Rex and put `rex` on PATH, or set PIREX_REX_BIN to its CLI",
			),
		];
	const status = await run(where, ["server", "status", "--json"], { timeoutMs });
	if (!status.ok) {
		return [
			ok("rex", displaySafe(where, 160)),
			check(
				"rex server",
				"fail",
				`not reachable: ${status.reason}`,
				"start Rex: open the Rex app, or run `rex server start`",
			),
		];
	}
	const info = parseJson(status.stdout);
	const version = str(info?.["rex_version"]);
	const endpoint = str(info?.["endpoint"]);
	const at = endpoint ? ` at ${displaySafe(endpoint, 120)}` : "";
	const outside = version ? outsideRange(version, TESTED_VERSIONS.rex) : undefined;
	const server = !version
		? ok("rex server", `reachable${at}`)
		: outside
			? check("rex server", "warn", `Rex ${displaySafe(version, 20)}${at}, ${outside}`, "install a tested Rex version")
			: ok("rex server", `Rex ${displaySafe(version, 20)}${at}`);
	return [ok("rex", displaySafe(where, 160)), server];
}

// ── Codex and Claude Code ──────────────────────────────────────────────────────────────────────────────────────────

/** The version check for an agent CLI at `bin`. */
async function versionCheck(
	name: string,
	bin: string,
	range: VersionRange,
	severity: CheckStatus,
	timeoutMs: number,
	label = "",
): Promise<Check> {
	const ran = await run(bin, ["--version"], { timeoutMs });
	const version = ran.ok ? parseVersion(ran.stdout) : undefined;
	if (!version) {
		return check(
			name,
			severity,
			`${displaySafe(bin, 120)} --version failed: ${ran.reason || "no version in its output"}`,
			`reinstall ${name}, or point Pirex at a working one`,
		);
	}
	const outside = outsideRange(version, range);
	const detail = `${version}${label}`;
	return outside ? check(name, "warn", `${detail}, ${outside}`, `install a tested ${name} version`) : ok(name, detail);
}

async function codexChecks(severity: CheckStatus, timeoutMs: number): Promise<Check[]> {
	const bin = codexBin();
	const where = findExecutable(bin);
	const fixInstall =
		"install the Codex CLI (`npm install -g @openai/codex`) and run `codex login`, or use another agent";
	if (!where)
		return [
			check(
				"codex",
				severity,
				`${displaySafe(bin, 200)} not found (${process.env["PIREX_CODEX_BIN"] ? "PIREX_CODEX_BIN" : "PATH"})`,
				fixInstall,
			),
		];
	const [version, login] = await Promise.all([
		versionCheck("codex", where, TESTED_VERSIONS.codex, severity, timeoutMs),
		run(where, ["login", "status"], { timeoutMs }),
	]);
	const signIn = login.ok
		? ok("codex login", firstLine(login.stdout) || firstLine(login.stderr) || "signed in")
		: check("codex login", severity, `not signed in: ${login.reason}`, "run `codex login`");
	return [version, signIn];
}

/** The Claude Code the Agent SDK bundles for this platform, when installed. */
function bundledClaudeBin(): string | undefined {
	const exe = process.platform === "win32" ? "claude.exe" : "claude";
	for (const suffix of ["", "-musl"]) {
		try {
			const pkg = Bun.resolveSync(
				`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`,
				import.meta.dir,
			);
			const candidate = path.join(path.dirname(pkg), exe);
			if (fs.existsSync(candidate)) return candidate;
		} catch {}
	}
	return undefined;
}

async function claudeChecks(severity: CheckStatus, timeoutMs: number): Promise<Check[]> {
	const fixInstall = "install Claude Code on PATH or set PIREX_CLAUDE_BIN, then sign in";
	const unavailable = claudeUnavailable();
	if (unavailable) return [check("claude", severity, unavailable, fixInstall)];
	const explicit = claudeBin();
	const bin = explicit ?? (COMPILED ? undefined : bundledClaudeBin());
	if (!bin)
		return [
			check("claude", severity, "no `claude` on PATH, and the Agent SDK's bundled Claude Code is missing", fixInstall),
		];
	const where = findExecutable(bin);
	if (!where)
		return [
			check(
				"claude",
				severity,
				`${displaySafe(bin, 200)} not found (${process.env["PIREX_CLAUDE_BIN"] ? "PIREX_CLAUDE_BIN" : "PATH"})`,
				fixInstall,
			),
		];
	const label = explicit ? "" : " (bundled with the Agent SDK)";
	const [version, status] = await Promise.all([
		versionCheck("claude", where, TESTED_VERSIONS.claude, severity, timeoutMs, label),
		run(where, ["auth", "status", "--json"], { timeoutMs }),
	]);
	// `claude auth status` exits non-zero when signed out, still printing its JSON.
	const info = parseJson(status.stdout);
	const loggedIn = info?.["loggedIn"];
	let signIn: Check;
	if (loggedIn === true) {
		const how = [str(info?.["authMethod"]), str(info?.["subscriptionType"])].flatMap(s =>
			s ? [displaySafe(s, 40)] : [],
		);
		signIn = ok("claude login", `signed in${how.length ? ` (${how.join(", ")})` : ""}`);
	} else if (loggedIn === false) signIn = check("claude login", severity, "not signed in", "run `claude`, then /login");
	else
		signIn = check(
			"claude login",
			"warn",
			`could not check sign-in: ${status.reason || "unexpected `claude auth status` output"}`,
			"update Claude Code, then run `claude auth status`",
		);
	return [version, signIn];
}

// ── ACP agents ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type AcpProbe =
	| { readonly ok: true; readonly protocolVersion: number | undefined; readonly agent: string | undefined }
	| { readonly ok: false; readonly reason: string };

/** Start an ACP agent, send `initialize`, and end it: whether it answers within `timeoutMs`. */
export async function probeAcpAgent(
	command: AcpCommand,
	{ timeoutMs, cwd }: { timeoutMs: number; cwd: string },
): Promise<AcpProbe> {
	const rpc = new JsonRpcProcess(command.command, command.args, {
		cwd,
		env: { ...process.env, ...command.env },
		jsonrpc2: true,
		handlers: {
			request: async method => {
				throw new JsonRpcError(`pirex doctor does not serve ${method}`, -32601);
			},
		},
	});
	let timer: NodeJS.Timeout | undefined;
	let timedOut = false;
	try {
		const init = rpc.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "pirex", title: "Pirex doctor", version: VERSION },
		});
		init.catch(() => {});
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				timedOut = true;
				reject(new Error(`no answer to initialize within ${timeoutMs / 1000}s`));
			}, timeoutMs);
		});
		const result = obj(await Promise.race([init, deadline]));
		const version = result["protocolVersion"];
		const info = obj(result["agentInfo"]);
		const name = str(info["title"]) ?? str(info["name"]);
		const agent = name ? [name, str(info["version"])].filter(Boolean).join(" ") : undefined;
		return { ok: true, protocolVersion: typeof version === "number" ? version : undefined, agent };
	} catch (error) {
		return { ok: false, reason: errorMessage(error).replace(/^initialize: /, "") };
	} finally {
		clearTimeout(timer);
		if (timedOut) rpc.child?.kill("SIGTERM");
		await rpc.close();
	}
}

async function acpChecks(timeoutMs: number, cwd: string): Promise<Check[]> {
	let agents: Map<string, AcpCommand>;
	try {
		agents = registeredAgents();
	} catch (error) {
		return [check("agents file", "fail", displaySafe(errorMessage(error), 200), `fix or remove ${agentsFile()}`)];
	}
	return Promise.all(
		[...agents].map(async ([name, command]): Promise<Check> => {
			const label = `acp ${name}`;
			const line = displaySafe([command.command, ...command.args].join(" "), 80);
			const fix = `check that \`${line}\` starts an ACP agent, or \`pirex agents remove ${name}\``;
			if (!findExecutable(command.command))
				return check(label, "fail", `${displaySafe(command.command, 200)} not found`, fix);
			const probe = await probeAcpAgent(command, { timeoutMs, cwd });
			if (!probe.ok) return check(label, "fail", displaySafe(probe.reason.replace(/\s+/g, " "), 200), fix);
			const who = probe.agent ? `${displaySafe(probe.agent, 60)}, ` : "";
			if (probe.protocolVersion !== undefined && probe.protocolVersion !== PROTOCOL_VERSION) {
				return check(
					label,
					"warn",
					`${who}speaks ACP v${probe.protocolVersion}; Pirex speaks v${PROTOCOL_VERSION}`,
					"update the agent or Pirex",
				);
			}
			return ok(label, `${who}initialize answered`);
		}),
	);
}

// ── images and git ─────────────────────────────────────────────────────────────────────────────────────────────────

async function imageCheck(): Promise<Check> {
	const wanted = process.env["PIREX_IMAGE_PROTOCOL"];
	let protocol: string;
	try {
		protocol = (await import("./images.js")).imageProtocol();
	} catch (error) {
		return check("images", "warn", `cannot tell: ${displaySafe(errorMessage(error), 120)}`, "see the opentui check");
	}
	if (wanted && wanted !== protocol) {
		return check(
			"images",
			"warn",
			`PIREX_IMAGE_PROTOCOL="${displaySafe(wanted, 20)}" is not auto, kitty, sixel or blocks; using ${protocol}`,
			"unset PIREX_IMAGE_PROTOCOL, or set a valid value",
		);
	}
	if (wanted) return ok("images", `${protocol} (PIREX_IMAGE_PROTOCOL)`);
	if (protocol === "kitty") return ok("images", "kitty graphics (Rex)");
	const nested = process.env["TERM_PROGRAM"]?.toLowerCase() === "rex" && (process.env["TMUX"] || process.env["STY"]);
	return ok(
		"images",
		`auto: kitty or sixel when the terminal supports them, else half-blocks${nested ? " (tmux or screen inside Rex may not pass graphics through)" : ""}`,
	);
}

async function gitCheck(workspace: string, stateDir: string, timeoutMs: number): Promise<Check> {
	const top = await run("git", ["-C", workspace, "rev-parse", "--show-toplevel"], { timeoutMs });
	if (!top.ok) return ok("git", "the workspace is not in a git repository");
	const root = realish(top.stdout.trim());
	const rel = path.relative(root, realish(stateDir));
	if (!rel || leavesDir(rel)) return ok("git", `the state directory is outside the repository`);
	const entry = `${rel.split(path.sep).join("/")}/`;
	const ignored = await run("git", ["-C", root, "check-ignore", "-q", "--", entry], { timeoutMs });
	if (ignored.ok) return ok("git", `${displaySafe(entry)} is ignored`);
	if (ignored.code === 1) {
		return check(
			"git",
			"warn",
			`${displaySafe(entry)} is not ignored, so run state could be committed`,
			`from the repository root: echo '/${entry}' >> "$(git rev-parse --git-path info/exclude)"`,
		);
	}
	return check(
		"git",
		"warn",
		`could not check whether ${displaySafe(entry)} is ignored: ${ignored.reason}`,
		"check that `git check-ignore` works in the workspace",
	);
}

// ── the report ─────────────────────────────────────────────────────────────────────────────────────────────────────

export async function doctor(options: DoctorOptions): Promise<DoctorReport> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	let defaultCheck: Check;
	let defaultName: string | undefined;
	try {
		const ref = defaultAgentRef();
		defaultName = parseAgentRef(ref).name;
		defaultCheck = ok("default agent", `${ref}${process.env["PIREX_AGENT"] ? " (PIREX_AGENT)" : ""}`);
	} catch (error) {
		defaultCheck = check(
			"default agent",
			"fail",
			displaySafe(errorMessage(error), 200),
			"set PIREX_AGENT to codex, claude or a registered agent, or unset it",
		);
	}
	// A built-in agent's problems fail only when it is the default; otherwise Pirex works without it.
	const severity = (name: string): CheckStatus => (defaultName === name ? "fail" : "warn");
	const groups = await Promise.all([
		runtimeChecks(),
		rexChecks(timeoutMs),
		Promise.resolve([defaultCheck]),
		codexChecks(severity("codex"), timeoutMs),
		claudeChecks(severity("claude"), timeoutMs),
		acpChecks(timeoutMs, options.workspace),
		imageCheck().then(c => [c]),
		gitCheck(options.workspace, options.stateDir, timeoutMs).then(c => [c]),
	]);
	const checks = groups.flat();
	return { ok: !checks.some(c => c.status === "fail"), checks };
}

const ICONS: Record<CheckStatus, string> = { ok: "✓", warn: "⚠", fail: "✗" };

export function formatReport(report: DoctorReport): string {
	const width = Math.max(...report.checks.map(c => c.name.length)) + 2;
	const lines: string[] = [];
	for (const c of report.checks) {
		lines.push(`${ICONS[c.status]} ${c.name.padEnd(width)}${c.detail}`);
		if (c.fix && c.status !== "ok") lines.push(`  ${" ".repeat(width)}fix: ${c.fix}`);
	}
	const fails = report.checks.filter(c => c.status === "fail").length;
	const warns = report.checks.filter(c => c.status === "warn").length;
	const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
	lines.push(
		"",
		fails || warns ? `${plural(fails, "problem")}, ${plural(warns, "warning")}` : "Everything Pirex needs is in place",
	);
	return lines.join("\n");
}
