import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, onTestFinished } from "bun:test";
import { Effect, Fiber } from "effect";
import { fromPromise } from "../src/effect.ts";
import { withStartupLock } from "../src/servers/manager.ts";
import { ThreadOwner, ownsRoute, pruneRoutes } from "../src/servers/thread.ts";

function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-manager-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("a canceled startup keeps the gate until native discovery finishes", async () => {
	const dir = fixture();
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const order: string[] = [];
	const fiber = Effect.runFork(
		withStartupLock(
			dir,
			Effect.promise(async () => {
				started.resolve();
				await resume.promise;
				order.push("started");
			}),
		),
	);
	await started.promise;
	fiber.interruptUnsafe();
	const second = Effect.runPromise(
		withStartupLock(
			dir,
			Effect.sync(() => order.push("joined")),
		),
	);
	await Bun.sleep(40);
	resume.resolve();
	await Effect.runPromise(Fiber.await(fiber));
	await second;
	assert.deepEqual(order, ["started", "joined"]);
});

test("a canceled startup returns at once, waiting for the gate or for its own work", async () => {
	const dir = fixture();
	const resume = Promise.withResolvers<void>();
	const working = Effect.runFork(
		withStartupLock(
			dir,
			fromPromise(() => resume.promise),
		),
	);
	const waiting = Effect.runFork(
		withStartupLock(
			dir,
			Effect.sync(() => assert.fail("a canceled waiter must not start")),
		),
	);
	await Bun.sleep(40);
	for (const fiber of [waiting, working]) {
		const started = performance.now();
		await Effect.runPromise(Fiber.interrupt(fiber));
		assert.ok(performance.now() - started < 1000);
	}
	resume.resolve();
	assert.equal(await Effect.runPromise(withStartupLock(dir, Effect.succeed("next"))), "next");
});

test("MCP routes require the exact live claim and pruning respects active writers", () => {
	const dir = fixture();
	const id = `ses_${crypto.randomUUID()}`;
	const file = path.join(dir, id);
	const owner = new ThreadOwner("opencode");
	try {
		owner.claim(id);
		const old = owner.token;
		fs.writeFileSync(file, JSON.stringify({ token: old }));
		pruneRoutes(dir);
		assert.ok(fs.existsSync(file));
		assert.ok(ownsRoute(id, old));
		owner.release();
		assert.ok(!ownsRoute(id, old));
		owner.claim(id);
		assert.ok(!ownsRoute(id, old));
		assert.ok(ownsRoute(id, owner.token));
	} finally {
		owner.release();
	}
	pruneRoutes(dir);
	assert.ok(!fs.existsSync(file));
});

test("a killed pane loses its MCP route before startup sweeps the file", async () => {
	const dir = fixture();
	const id = `ses_${crypto.randomUUID()}`;
	const file = path.join(dir, id);
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
			import { ThreadOwner } from ${JSON.stringify(new URL("../src/servers/thread.ts", import.meta.url).href)};
			const owner = new ThreadOwner("opencode");
			owner.claim(${JSON.stringify(id)});
			await Bun.write(${JSON.stringify(file)}, owner.token);
			console.log(owner.token);
			await Bun.stdin.text();
			`,
		],
		{ stdin: "pipe", stdout: "pipe" },
	);
	let token: string;
	try {
		const { value } = await child.stdout.getReader().read();
		token = new TextDecoder().decode(value).trim();
		assert.ok(ownsRoute(id, token));
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
	assert.ok(fs.existsSync(file));
	assert.ok(!ownsRoute(id, token));
	pruneRoutes(dir);
	assert.ok(!fs.existsSync(file));
});
