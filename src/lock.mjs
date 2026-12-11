// Single-writer locks for agent stores.
//
// Pi Durable's SQLite storage has no cross-process locking: one process may write a store at a time. Pirex guards each
// store with a sidecar `<store>.lock` SQLite file held under `BEGIN EXCLUSIVE` for the life of the writer. The lock is
// an OS file lock, so it is released by the kernel when the holder exits or is killed; there is no stale-lock cleanup
// and no PID-reuse ambiguity. A JSON `<store>.owner.json` next to it records who took it, for humans and `inspect`;
// it is informational only and never decides ownership.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import { readJson, writeJsonAtomic } from "./fsutil.mjs";

export class StoreLockedError extends Error {
	constructor(store, owner) {
		super(
			`Store ${store} is locked by another writer` +
				(owner ? ` (${owner.role} pid ${owner.pid} on ${owner.host} since ${owner.acquiredAt})` : ""),
		);
		this.name = "StoreLockedError";
		this.store = store;
		this.owner = owner;
	}
}

const isBusy = (error) => /locked|busy/i.test(String(error?.message ?? error));

/**
 * Take the writer lock of `store` (the SQLite file path). Waits up to `waitMs` for a current holder to exit, then
 * throws `StoreLockedError`. Returns `{ release() }`; the lock also ends when the process ends.
 */
export function acquireStoreLock(store, { role, waitMs = 0, info = {} } = {}) {
	const lockPath = `${store}.lock`;
	const ownerPath = `${store}.owner.json`;
	const db = new DatabaseSync(lockPath, { timeout: waitMs });
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if (isBusy(error)) throw new StoreLockedError(store, readJson(ownerPath));
		throw error;
	}
	const owner = { role, pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString(), ...info };
	writeJsonAtomic(ownerPath, owner);
	let released = false;
	return {
		owner,
		release() {
			if (released) return;
			released = true;
			try {
				fs.rmSync(ownerPath, { force: true });
				db.exec("ROLLBACK");
			} finally {
				db.close();
			}
		},
	};
}

/**
 * Whether another process holds the writer lock of `store` right now, with the recorded owner. Probes by taking and
 * dropping the lock without waiting; a writer that starts during the probe waits on its own busy timeout.
 */
export function probeStoreLock(store) {
	const lockPath = `${store}.lock`;
	if (!fs.existsSync(lockPath)) return { held: false };
	const db = new DatabaseSync(lockPath, { timeout: 0 });
	try {
		db.exec("BEGIN EXCLUSIVE");
		db.exec("ROLLBACK");
		return { held: false };
	} catch (error) {
		if (isBusy(error)) return { held: true, owner: readJson(`${store}.owner.json`) };
		throw error;
	} finally {
		db.close();
	}
}
