// Single-writer locks: one process drives a run's parent conversation (`parent.lock`), and one worker a child's
// (`worker.lock`).
//
// Each lock is a `<base>.lock` SQLite file held under `BEGIN EXCLUSIVE` for the life of the holder. The lock is
// an OS file lock, so it is released by the kernel when the holder exits or is killed; there is no stale-lock cleanup
// and no PID-reuse ambiguity. A JSON `<base>.owner.json` next to it records who took it, for humans and `inspect`;
// it is informational only and never decides ownership. (The functions keep their historical `Store` names.)
import fs from "node:fs";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { type LockRole, Records, type StoreOwner, type StoreOwnerInfo } from "./domain.js";
import { errorMessage, readRecordLenient, writeJsonAtomic } from "./fsutil.js";

export class StoreLockedError extends Error {
	readonly store: string;
	readonly owner: StoreOwner | undefined;

	constructor(store: string, owner: StoreOwner | undefined) {
		super(
			`${store} is locked by another Pirex process` +
				(owner ? ` (${owner.role} pid ${owner.pid} on ${owner.host} since ${owner.acquiredAt})` : ""),
		);
		this.name = "StoreLockedError";
		this.store = store;
		this.owner = owner;
	}
}

/** A held writer lock. The lock also ends when the process ends. */
export type StoreLock = {
	readonly owner: StoreOwner;
	release(): void;
};

/** Whether another process holds a store's writer lock, and who it says it is. */
export type LockProbe = { readonly held: false } | { readonly held: true; readonly owner: StoreOwner | undefined };

const isBusy = (error: unknown): boolean => /locked|busy/i.test(errorMessage(error));
const readOwner = (store: string): StoreOwner | undefined => readRecordLenient(Records.owner, `${store}.owner.json`);

/**
 * Take the writer lock of `store` (the SQLite file path). Waits up to `waitMs` for a current holder to exit, then
 * throws `StoreLockedError`.
 */
export function acquireStoreLock(
	store: string,
	{ role, waitMs = 0, info = {} }: { role: LockRole; waitMs?: number; info?: StoreOwnerInfo },
): StoreLock {
	const lockPath = `${store}.lock`;
	const ownerPath = `${store}.owner.json`;
	const db = new DatabaseSync(lockPath, { timeout: waitMs });
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if (isBusy(error)) throw new StoreLockedError(store, readOwner(store));
		throw error;
	}
	const owner: StoreOwner = { role, pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString(), ...info };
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
export function probeStoreLock(store: string): LockProbe {
	const lockPath = `${store}.lock`;
	if (!fs.existsSync(lockPath)) return { held: false };
	const db = new DatabaseSync(lockPath, { timeout: 0 });
	try {
		db.exec("BEGIN EXCLUSIVE");
		db.exec("ROLLBACK");
		return { held: false };
	} catch (error) {
		if (isBusy(error)) return { held: true, owner: readOwner(store) };
		throw error;
	} finally {
		db.close();
	}
}
