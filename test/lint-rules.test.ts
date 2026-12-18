// Each project lint rule must flag the pattern it was written against, and leave the sanctioned alternative alone.
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");

type Case = { rule: string; bad: string[]; good: string[] };

const cases: Case[] = [
	{
		rule: "no-relative-src-import",
		bad: [
			'import { a } from "../src/a.ts";',
			'export { a } from "../src/agents/a.ts";',
			'export * from "../src/a.ts";',
			'const m = await import("../src/a.ts");',
		],
		good: [
			'import { a } from "./a.ts";',
			'import { a } from "./agents/a.ts";',
			'import { a } from "@/agents/a.ts";',
			'const m = await import("./a.ts");',
			'import pkg from "../package.json";',
		],
	},
	{
		rule: "no-run-sync",
		bad: ["Effect.runSync(Effect.succeed(1));", "Effect.runSyncExit(Effect.succeed(1));"],
		good: ["attempt(() => 1);"],
	},
	{
		rule: "no-abort-signal",
		bad: [
			"export function f(signal: AbortSignal): Effect.Effect<void> { return Effect.void; }",
			"export function f(o: { signal?: AbortSignal }) { return o; }",
			"Effect.raceFirst(work, aborted(signal));",
		],
		good: ["export const f = (run: (signal: AbortSignal) => Promise<void>) => fromPromise(run);"],
	},
	{
		rule: "no-uninterruptible",
		bad: ["work.pipe(Effect.uninterruptible);", "Effect.uninterruptible(work);"],
		good: ["Effect.uninterruptibleMask(restore => restore(work));"],
	},
	{
		rule: "no-waiting-acquire",
		bad: [
			"Effect.acquireUseRelease(take.pipe(Effect.retry(schedule)), use, release);",
			"Effect.acquireRelease(Effect.gen(function* () { yield* Effect.sleep(25); }), release);",
		],
		good: ["Effect.acquireUseRelease(take, use, release);"],
	},
	{
		rule: "no-pipe-text",
		bad: ["new Response(proc.stdout).text();", "proc.stderr.text();", "Bun.readableStreamToText(proc.stdout);"],
		good: ["commandOutput(proc);"],
	},
	{
		rule: "no-spawn-sync",
		bad: ['Bun.spawnSync(["git", "status"]);', 'execFileSync("git", ["status"]);'],
		good: ['Bun.spawn(["git", "status"]);'],
	},
	{
		rule: "no-unobserved-fork",
		bad: [
			"Effect.runFork(work);",
			"const run = () => Effect.runFork(work);",
			"Effect.runFork(work.pipe(Effect.catch(() => Effect.void)));",
			"Effect.runFork(Effect.ignore(work));",
		],
		good: [
			"runDetached(work);",
			"const fiber = Effect.runFork(work);",
			"Effect.runFork(work.pipe(Effect.catchCause(() => Effect.void)));",
			"Effect.runFork(Effect.ignoreCause(work));",
		],
	},
	{
		rule: "no-maybe-effect",
		bad: ["type T = { intercept: () => boolean | Effect.Effect<boolean> };"],
		good: ["let pending: Effect.Effect<void> | undefined;"],
	},
	{
		rule: "infallible-close",
		bad: [
			"interface S { close(): Effect.Effect<void, unknown> }",
			"class C { close(): Effect.Effect<void, Error> { return Effect.void; } }",
			"type T = { close: () => Effect.Effect<void, unknown> };",
		],
		good: [
			"interface S { close(): Effect.Effect<void> }",
			"type T = { close: () => Effect.Effect<Result | undefined, unknown> };",
		],
	},
	{
		rule: "no-detached-close",
		bad: ["Effect.runFork(session.close());", "runDetached(candidate.close());"],
		good: [
			"conversation.retire(session);",
			"runDetached(this.close());",
			"const closing = Effect.runFork(session.close());",
		],
	},
	{
		rule: "run-promise-signal",
		bad: ["async function handle(signal: AbortSignal) { return Effect.runPromise(work); }"],
		good: [
			"async function handle(signal: AbortSignal) { return Effect.runPromise(work, { signal }); }",
			"async function handle() { return Effect.runPromise(work); }",
		],
	},
];

/** The rules oxlint reports for `source`, linted as a file under `src/` with the project's configuration. */
function lint(dir: string, name: string, source: string): string[] {
	const file = path.join(dir, "src", name);
	fs.writeFileSync(file, source);
	const proc = Bun.spawnSync(
		[path.join(root, "node_modules/.bin/oxlint"), "-c", path.join(root, ".oxlintrc.json"), "-f", "unix", file],
		{ cwd: dir, stdout: "pipe", stderr: "pipe" },
	);
	const output = proc.stdout.toString();
	return [...output.matchAll(/\[\w+\/pirex\(([\w-]+)\)\]/g)].map(match => match[1]!);
}

test("each project lint rule flags its pattern and accepts the alternative", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-lint-"));
	fs.mkdirSync(path.join(dir, "src"));
	try {
		const failures: string[] = [];
		cases.forEach(({ rule, bad, good }, i) => {
			bad.forEach((source, j) => {
				if (!lint(dir, `bad-${i}-${j}.ts`, source).includes(rule)) failures.push(`${rule} missed: ${source}`);
			});
			good.forEach((source, j) => {
				if (lint(dir, `good-${i}-${j}.ts`, source).includes(rule)) failures.push(`${rule} flagged: ${source}`);
			});
		});
		expect(failures).toEqual([]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
