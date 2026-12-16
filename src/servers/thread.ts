import fs from "node:fs";
import { attempt, Result } from "../effect.ts";
import { acquireStoreLock, probeStoreLock, type StoreLock, StoreLockedError } from "../lock.ts";
import { identity, privateDirectory } from "./manager.ts";

function store(provider: string, id: string) {
	return `${privateDirectory("threads")}/${identity([provider, id])}`;
}

export function ownsRoute(id: string, token: unknown) {
	if (typeof token !== "string") return false;
	const probe = probeStoreLock(store("opencode", id));
	return probe.held && probe.owner?.claimToken === token;
}

// Never unlink a lock database: another process may already have it open.
// Take the same lock as the publisher before removing crash leftovers.
function pruneUnlocked(file: string, route?: string) {
	attempt(() => {
		const lock = acquireStoreLock(file, { role: "session" });
		try {
			if (route) fs.rmSync(route, { force: true });
		} finally {
			lock.release();
		}
	});
}

export function pruneRoutes(routes: string) {
	for (const id of fs.readdirSync(routes)) {
		if (/^ses_[\w-]+$/.test(id)) pruneUnlocked(store("opencode", id), `${routes}/${id}`);
	}
}

let swept = false;
function pruneOwners() {
	if (swept) return;
	swept = true;
	const dir = privateDirectory("threads");
	for (const name of fs.readdirSync(dir)) {
		if (/^[a-f0-9]{24}\.owner\.json$/.test(name)) pruneUnlocked(`${dir}/${name.slice(0, 24)}`);
	}
}

export class ThreadBusyError extends Error {}

// A saved provider ID can be referenced by more than one Pirex run. Keep
// ownership across server replacements and idle disconnects, not just turns.
export class ThreadOwner {
	#held: { id: string; lock: StoreLock } | undefined;
	constructor(private provider: "codex" | "opencode") {}

	get token() {
		return this.#held?.lock.owner.claimToken;
	}

	claim(id: string) {
		if (this.#held?.id === id) return;
		pruneOwners();
		const file = store(this.provider, id);
		const lock = attempt(() => acquireStoreLock(file, { role: "session", info: { claimToken: crypto.randomUUID() } }));
		if (Result.isFailure(lock)) {
			if (lock.failure instanceof StoreLockedError)
				throw new ThreadBusyError(`${this.provider} session ${id} is already attached to another Pirex pane`);
			throw lock.failure;
		}
		this.#held?.lock.release();
		this.#held = { id, lock: lock.success };
	}

	release() {
		this.#held?.lock.release();
		this.#held = undefined;
	}
}
