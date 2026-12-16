import fs from "node:fs";
import { Effect, fromSync } from "../effect.ts";
import { acquireStoreLock, StoreLockedError } from "../lock.ts";

export function identity(parts: readonly string[]) {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

export function privateDirectory(name: string) {
	const uid = process.getuid!();
	const dir = `/tmp/pirex-${name}-${uid}`;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
		throw new Error(`Expected a private Pirex directory: ${dir}`);
	return dir;
}

export function withStartupLock<T>(dir: string, work: Effect.Effect<T, unknown>) {
	// Retry asynchronously so a sibling fiber can finish starting the service.
	const lock = fromSync(() => acquireStoreLock(`${dir}/gate`, { role: "supervisor" })).pipe(
		Effect.retry({
			times: 1200,
			while: error =>
				error instanceof StoreLockedError ? Effect.sleep(25).pipe(Effect.as(true)) : Effect.succeed(false),
		}),
	);
	return Effect.acquireUseRelease(
		lock,
		() => Effect.uninterruptible(work),
		owner => Effect.sync(() => owner.release()),
	);
}
