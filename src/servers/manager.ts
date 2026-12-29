import fs from "node:fs";
import path from "node:path";
import { Fiber } from "effect";
import { Effect, fromSync } from "@/effect.ts";
import { acquireStoreLock, StoreLockedError } from "@/lock.ts";
import { localAppData, privateWindowsDirectory } from "@/windows.ts";

export function identity(parts: readonly string[]) {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

/** A directory of this name that only the current user can use. */
export function privateDirectory(name: string) {
	if (process.platform === "win32") return privateWindowsDirectory(path.join(localAppData(), "pirex", name));
	const uid = process.getuid!();
	const dir = `/tmp/pirex-${name}-${uid}`;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
		throw new Error(`Expected a private Pirex directory: ${dir}`);
	return dir;
}

/**
 * Run `work` while holding the startup gate in `dir`. An interrupted caller returns at once, whether it was waiting for
 * the gate or for `work`. Work that has begun still finishes, and gives the gate back only then, so the next caller
 * finds the service it started.
 */
export function withStartupLock<T>(dir: string, work: Effect.Effect<T, unknown>): Effect.Effect<T, unknown> {
	return Effect.uninterruptibleMask(restore =>
		Effect.gen(function* () {
			// Retry asynchronously so a sibling fiber can finish starting the service.
			const owner = yield* fromSync(() => acquireStoreLock(`${dir}/gate`, { role: "supervisor" })).pipe(
				Effect.retry({
					times: 1200,
					while: error =>
						error instanceof StoreLockedError ? restore(Effect.sleep(25)).pipe(Effect.as(true)) : Effect.succeed(false),
				}),
			);
			const working = yield* Effect.forkDetach(work.pipe(Effect.ensuring(Effect.sync(() => owner.release()))), {
				startImmediately: true,
			});
			return yield* restore(Fiber.join(working));
		}),
	);
}
