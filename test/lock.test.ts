// Writer locks are OS file locks: another process sees them held, and the kernel releases them when the holder dies,
// even by SIGKILL, with no stale-lock cleanup.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { createJsonExclusive, readJson } from "@/fsutil.ts";
import { acquireStoreLock, probeStoreLock, StoreLockedError } from "@/lock.ts";
import { removeDir } from "./fixtures/platform.ts";

const LOCK_MODULE = path.resolve(import.meta.dir, "../src/lock.ts");
let tmp = "";
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-lock-"));
});
afterAll(() => removeDir(tmp));

/**
 * Another process that takes the lock of `store`, says "held", and keeps it until killed or `releaseAfterMs`. Without
 * `releaseAfterMs` it drops its reference to the lock, as a long-lived holder may.
 */
async function holder(store: string, releaseAfterMs?: number): Promise<Bun.Subprocess<"ignore", "pipe", "inherit">> {
	const script = `
		const { acquireStoreLock } = await import(${JSON.stringify(LOCK_MODULE)});
		const lock = acquireStoreLock(${JSON.stringify(store)}, { role: "worker" });
		// The lock must outlive a garbage collection even when the holder keeps no reference to it.
		Bun.gc(true);
		console.log("held");
		${releaseAfterMs === undefined ? "setInterval(() => {}, 1000);" : `setTimeout(() => lock.release(), ${releaseAfterMs}); setTimeout(() => {}, ${releaseAfterMs + 2000});`}
	`;
	const child = Bun.spawn([process.execPath, "-e", script], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let out = "";
	while (!out.includes("held")) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`holder exited early (${await child.exited})`);
		out += decoder.decode(value, { stream: true });
	}
	reader.releaseLock();
	return child;
}

test("a lock held by another process is seen and refused; SIGKILL releases it", async () => {
	const store = path.join(tmp, "killed");
	assert.deepEqual(probeStoreLock(store), { held: false });
	const child = await holder(store);
	try {
		const probe = probeStoreLock(store);
		assert.equal(probe.held, true);
		assert.equal(probe.held && probe.owner?.pid, child.pid);
		assert.throws(() => acquireStoreLock(store, { role: "parent" }), StoreLockedError);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
	// The owner file is left behind (informational only); the lock itself is gone with the process.
	assert.ok(fs.existsSync(`${store}.owner.json`));
	assert.equal(probeStoreLock(store).held, false);
	const lock = acquireStoreLock(store, { role: "parent" });
	assert.equal(lock.owner.pid, process.pid);
	lock.release();
	assert.ok(!fs.existsSync(`${store}.owner.json`));
});

test("exclusive JSON creation preserves the first record and removes staging files", () => {
	const dir = path.join(tmp, "exclusive");
	const file = path.join(dir, "child.json");
	assert.equal(createJsonExclusive(file, { task: "first" }), true);
	assert.equal(createJsonExclusive(file, { task: "second" }), false);
	assert.deepEqual(readJson(file), { task: "first" });
	assert.deepEqual(fs.readdirSync(dir), ["child.json"]);
});

test("a failed owner write releases the lock for the next caller", () => {
	const store = path.join(tmp, "owner-error");
	const ownerPath = `${store}.owner.json`;
	fs.mkdirSync(ownerPath); // Prevent the atomic rename after BEGIN EXCLUSIVE.
	assert.throws(() => acquireStoreLock(store, { role: "parent" }));
	fs.rmdirSync(ownerPath);
	assert.ok(!fs.readdirSync(tmp).some(name => name.startsWith("owner-error.owner.json.")));
	assert.deepEqual(probeStoreLock(store), { held: false });
	acquireStoreLock(store, { role: "parent" }).release();
});

test("waitMs waits for the holder to release the lock", async () => {
	const store = path.join(tmp, "released");
	const child = await holder(store, 300);
	try {
		const started = Date.now();
		// acquireStoreLock blocks this thread while it waits, so the holder must release on its own.
		const lock = acquireStoreLock(store, { role: "parent", waitMs: 10_000 });
		assert.ok(Date.now() - started < 10_000);
		lock.release();
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
});
