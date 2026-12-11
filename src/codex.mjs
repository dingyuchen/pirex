// Coding CLI adapter: Codex through its machine-readable interface, `codex exec --json`.
//
// Pirex runs `codex exec --json -C <workspace> [user args...] -` with the prompt on stdin and reads one JSON event per
// stdout line (`thread.started`, `turn.started`, `item.started|updated|completed`, `turn.completed`, `turn.failed`,
// `error`). It adds no sandbox, approval, or model flags: the CLI's own permission settings (config.toml, profiles,
// and whatever the user passes in `args`) govern what Codex may do in the workspace.
//
// Failure classes, all reported as `CodexError` with a `kind`:
//   protocol   stdout carried a line that is not a JSON object, or the process exited 0 without `turn.completed`
//   turn       Codex reported `turn.failed`
//   exit       the process exited non-zero or by a signal
//   spawn      the binary could not be started
//   cancelled  the caller's abort signal fired; the process group got SIGTERM, then SIGKILL after `killGraceMs`
//
// Process group. Codex runs under `codex-reaper.mjs`, which leads a process group of its own and is tied to this
// process by a control socket. Nothing in the group outlives the call: a call settles only once the whole group is
// gone (Codex's descendants included, even ones that ignore SIGTERM and closed their stdio), and if the worker itself
// dies the reaper ends the group within `killGraceMs`. Recovery uses the group record (see procgroup.mjs) to make sure
// of it before an interrupted call is reported.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { writeJsonAtomic } from "./fsutil.mjs";
import { groupExists } from "./procgroup.mjs";

const REAPER = fileURLToPath(new URL("./codex-reaper.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until no process is left in group `pgid`; SIGKILL the group if it outlasts `graceMs`. */
async function waitGroupGone(pgid, graceMs) {
	const start = Date.now();
	let killed = false;
	while (groupExists(pgid)) {
		if (!killed && Date.now() - start > graceMs) {
			killed = true;
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {}
		}
		if (Date.now() - start > graceMs + 5000) return false;
		await sleep(20);
	}
	return true;
}

export class CodexError extends Error {
	constructor(kind, message, result) {
		super(message);
		this.name = "CodexError";
		this.kind = kind;
		this.result = result;
	}
}

const tail = (text, max = 2000) => (text.length > max ? `…${text.slice(-max)}` : text);

/**
 * Run one Codex turn. Resolves with `{ threadId, finalMessage, items, usage, warnings, exitCode, argv }`; rejects with
 * `CodexError`. `onEvent(event)` sees every parsed event as it arrives. `onSpawn({ pgid, token })` is called
 * synchronously once the process group exists; `token` appears in the group leader's command line.
 */
export function runCodex({
	prompt,
	workspace,
	bin = "codex",
	args = [],
	env = {},
	signal,
	onEvent,
	onSpawn,
	killGraceMs = 3000,
	token = `pirex-codex-${randomUUID()}`,
}) {
	const argv = ["exec", "--json", "-C", workspace, ...args, "-"];
	return new Promise((resolve, reject) => {
		const result = {
			argv: [bin, ...argv],
			threadId: undefined,
			finalMessage: undefined,
			items: [],
			usage: undefined,
			warnings: [],
			unknownEvents: 0,
			exitCode: undefined,
			signal: undefined,
		};
		if (signal?.aborted) {
			reject(new CodexError("cancelled", "Codex call cancelled before it started", result));
			return;
		}
		let child;
		try {
			child = spawn(process.execPath, [REAPER, token, String(killGraceMs), bin, ...argv], {
				cwd: workspace,
				env: { ...process.env, ...env },
				stdio: ["pipe", "pipe", "pipe", "pipe"],
				detached: true, // the reaper leads a new process group, so cancellation reaches Codex's children too
			});
		} catch (error) {
			reject(new CodexError("spawn", `Cannot start ${bin}: ${error.message}`, result));
			return;
		}
		if (child.pid !== undefined) onSpawn?.({ pgid: child.pid, token });
		let reported; // what the reaper said about Codex: { exit: { code, signal } } or { spawnError }
		let controlBuffer = "";
		child.stdio[3].setEncoding("utf8");
		child.stdio[3].on("error", () => {});
		child.stdio[3].on("data", (chunk) => {
			controlBuffer += chunk;
			let newline = controlBuffer.indexOf("\n");
			while (newline !== -1) {
				try {
					reported = { ...reported, ...JSON.parse(controlBuffer.slice(0, newline)) };
				} catch {}
				controlBuffer = controlBuffer.slice(newline + 1);
				newline = controlBuffer.indexOf("\n");
			}
		});
		let settled = false;
		let failure;
		let turnCompleted = false;
		let turnFailed;
		let stderr = "";
		let buffer = "";
		let killTimer;

		const killGroup = (sig) => {
			try {
				process.kill(-child.pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {}
			}
		};
		const stop = (error) => {
			if (failure) return;
			failure = error;
			killGroup("SIGTERM");
			killTimer = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
			killTimer.unref?.();
		};
		const onAbort = () => stop(new CodexError("cancelled", "Codex call cancelled", result));
		signal?.addEventListener("abort", onAbort, { once: true });

		const handle = (event) => {
			onEvent?.(event);
			switch (event.type) {
				case "thread.started":
					result.threadId = event.thread_id;
					break;
				case "turn.started":
					break;
				case "item.started":
				case "item.updated":
					break;
				case "item.completed": {
					const item = event.item ?? {};
					result.items.push(item);
					if (item.type === "agent_message" && typeof item.text === "string") result.finalMessage = item.text;
					if (item.type === "error" && item.message) result.warnings.push(item.message);
					break;
				}
				case "turn.completed":
					turnCompleted = true;
					result.usage = event.usage;
					break;
				case "turn.failed":
					turnFailed = event.error?.message ?? "turn failed";
					break;
				case "error":
					// Transient notices (e.g. reconnecting); a fatal error also ends in turn.failed or a non-zero exit.
					result.warnings.push(event.message ?? JSON.stringify(event));
					break;
				default:
					result.unknownEvents++;
			}
		};
		const onLine = (line) => {
			if (line.trim() === "") return;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				stop(new CodexError("protocol", `Codex wrote a non-JSON line on stdout: ${tail(line, 200)}`, result));
				return;
			}
			if (event === null || typeof event !== "object" || typeof event.type !== "string") {
				stop(new CodexError("protocol", `Codex event without a type: ${tail(line, 200)}`, result));
				return;
			}
			handle(event);
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				onLine(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr = tail(stderr + chunk, 8000);
		});
		child.stdin.on("error", () => {}); // a CLI that exits early closes stdin; the exit reports it
		child.stdin.end(prompt);

		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(value);
		};
		child.on("error", (error) => {
			finish(new CodexError("spawn", `Cannot start ${bin}: ${error.message}`, result));
		});
		child.on("close", async (reaperCode, reaperSignal) => {
			if (buffer.trim() !== "") onLine(buffer);
			// Settle only once nothing of the call is left running.
			await waitGroupGone(child.pid, killGraceMs);
			if (reported?.spawnError) {
				return finish(new CodexError("spawn", `Cannot start ${bin}: ${reported.spawnError}`, result));
			}
			const code = reported?.exit ? reported.exit.code : reaperCode;
			const sig = reported?.exit ? reported.exit.signal : reaperSignal;
			result.exitCode = code;
			result.signal = sig ?? undefined;
			result.stderr = tail(stderr);
			if (failure) return finish(failure);
			if (turnFailed) return finish(new CodexError("turn", `Codex turn failed: ${turnFailed}`, result));
			if (code !== 0) {
				const why = sig ? `signal ${sig}` : `exit code ${code}`;
				const last = result.warnings.at(-1) ?? stderr.trim().split("\n").at(-1) ?? "";
				return finish(new CodexError("exit", `Codex exited with ${why}${last ? `: ${tail(last, 500)}` : ""}`, result));
			}
			if (!turnCompleted) {
				return finish(new CodexError("protocol", "Codex exited 0 without turn.completed", result));
			}
			finish(undefined, result);
		});
	});
}

function summarize(result) {
	const commands = result.items.filter((item) => item.type === "command_execution");
	const files = result.items
		.filter((item) => item.type === "file_change")
		.flatMap((item) => (item.changes ?? []).map((change) => `${change.kind ?? "change"} ${change.path}`));
	const lines = [result.finalMessage?.trim() || "(Codex returned no message)"];
	if (files.length > 0) lines.push(`Files: ${files.join(", ")}`);
	if (commands.length > 0) lines.push(`Commands run: ${commands.length}`);
	return lines.join("\n");
}

const describeEvent = (event) => {
	if (event.type === "item.completed") {
		const item = event.item ?? {};
		if (item.type === "command_execution") return `$ ${item.command} (exit ${item.exit_code ?? "?"})`;
		if (item.type === "file_change") return `files: ${(item.changes ?? []).map((c) => c.path).join(", ")}`;
		if (item.type === "agent_message") return `codex: ${tail(item.text ?? "", 300)}`;
		return `${item.type}`;
	}
	if (event.type === "thread.started") return `thread ${event.thread_id}`;
	return event.type;
};

/**
 * The `codex` tool for a durable agent. Not replay-safe: Codex changes the workspace, so a call a crash interrupted is
 * never run again by recovery; the agent instead gets an `interrupted` error result and the operation is reported as
 * ambiguous. `config` is `{ bin, args, env }` from the run manifest; `workspace` is fixed per worker. `onProgress` gets a
 * human-readable line per Codex event (the worker shows them in its Rex pane). `groupRecord` is the file that records
 * the running call's process group for recovery (`{ token, pgid, workerPid, callId, startedAt }`); it is written before
 * Codex starts and removed once the group is gone.
 */
export function createCodexTool({ workspace, config = {}, onProgress = () => {}, groupRecord, killGraceMs }) {
	return defineTool({
		name: "codex",
		description:
			"Run the Codex coding agent once in the shared workspace with a self-contained instruction and get its final message.",
		parameters: obj({ prompt: str({ description: "Complete instruction for Codex" }) }),
		replay: "unsafe",
		executionMode: "sequential",
		async execute(args, api, context) {
			const events = [];
			const token = `pirex-codex-${randomUUID()}`;
			const record = { token, workerPid: process.pid, callId: api.callId, startedAt: new Date().toISOString() };
			if (groupRecord) writeJsonAtomic(groupRecord, record);
			try {
				const result = await runCodex({
					prompt: args.prompt,
					workspace,
					bin: config.bin,
					args: config.args,
					env: config.env,
					signal: context.abortSignal,
					token,
					killGraceMs,
					onSpawn: ({ pgid }) => {
						if (groupRecord) writeJsonAtomic(groupRecord, { ...record, pgid });
					},
					onEvent: (event) => {
						events.push(event.type);
						const line = describeEvent(event);
						api.output(`${line}\n`);
						onProgress(line);
					},
				});
				if (groupRecord) fs.rmSync(groupRecord, { force: true }); // runCodex settles once the group is gone
				return {
					output: [{ type: "text", text: summarize(result) }],
					details: {
						threadId: result.threadId ?? null,
						exitCode: result.exitCode ?? null,
						usage: result.usage ?? null,
						warnings: result.warnings,
						argv: result.argv,
						events,
					},
				};
			} catch (error) {
				if (groupRecord && error instanceof CodexError) fs.rmSync(groupRecord, { force: true });
				if (!(error instanceof CodexError)) throw error;
				// Cancelled by the Harness (an abort, or a close): let the Harness record it as aborted, or as
				// interrupted when the store is reopened, instead of an ordinary tool failure.
				if (error.kind === "cancelled" && context.abortSignal?.aborted) throw error;
				return {
					output: [{ type: "text", text: `Codex ${error.kind} error: ${error.message}` }],
					isError: true,
					details: {
						errorKind: error.kind,
						threadId: error.result?.threadId ?? null,
						exitCode: error.result?.exitCode ?? null,
						signal: error.result?.signal ?? null,
						stderr: error.result?.stderr ?? "",
						argv: error.result?.argv ?? [],
						events,
					},
				};
			}
		},
	});
}
