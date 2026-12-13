// Single-writer locks: one process drives a run's parent conversation (`parent.lock`), and one worker a child's
// (`worker.lock`).
//
// Each lock is a `<base>.lock` SQLite file held under `BEGIN EXCLUSIVE` for the life of the holder. The lock is
// an OS file lock, so it is released by the kernel when the holder exits or is killed; there is no stale-lock cleanup
// and no PID-reuse ambiguity. A JSON `<base>.owner.json` next to it records who took it, for humans and `inspect`;
// it is informational only and never decides ownership. (The functions keep their historical `Store` names.)
import fs from "node:fs";
import os from "node:os";
import { Database } from "bun:sqlite";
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

/**
 * The connections holding this process's locks. Bun closes a `Database` once it is garbage collected, which would drop
 * the lock while the holder still runs; keeping each one here pins it until `release()`.
 */
const held = new Set<Database>();

const isBusy = (error: unknown): boolean => /locked|busy/i.test(errorMessage(error));

/** Open a lock file, waiting up to `waitMs` on a busy lock before failing with SQLITE_BUSY. */
function openLockDb(lockPath: string, waitMs: number): Database {
	const db = new Database(lockPath, { create: true, readwrite: true });
	db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
	return db;
}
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
	const db = openLockDb(lockPath, waitMs);
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if (isBusy(error)) throw new StoreLockedError(store, readOwner(store));
		throw error;
	}
	const owner: StoreOwner = {
		role,
		pid: process.pid,
		host: os.hostname(),
		acquiredAt: new Date().toISOString(),
		...info,
	};
	try {
		writeJsonAtomic(ownerPath, owner);
	} catch (error) {
		// No caller will receive a handle to release this transaction.
		db.close();
		throw error;
	}
	held.add(db);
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
				held.delete(db);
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
	const db = openLockDb(lockPath, 0);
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
