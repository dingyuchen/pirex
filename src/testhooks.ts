// Fault-injection hooks for Pirex's own acceptance tests. Inert unless PIREX_TEST_HOOKS holds a JSON object; never set
// it in normal use. The parent forwards the variable to the workers it launches (`rex run --env`).
//
//   startupTimeoutMs      parent: how long a launched worker may take to take its store lock (default 60 000)
//   crashAfterPlacement   parent: SIGKILL itself right after Rex accepts a worker placement, before recording it
//   holdWorkerUntil       worker: wait, before taking the store lock, until this file exists
//   workerEnv             worker: extra environment variables, set before models load
//   clipboardImage        any pane: read this file instead of the system clipboard for Ctrl-V / /paste
//   usageJitterMs         parent and worker: the most added to a usage-limit reset before resuming (default 20 000)
import { parseRecord, Records, type TestHooks } from "./domain.js";

export const HOOKS_ENV = "PIREX_TEST_HOOKS";

export function testHooks(): TestHooks {
	const raw = process.env[HOOKS_ENV];
	if (!raw) return {};
	const hooks: unknown = JSON.parse(raw);
	if (hooks === null || typeof hooks !== "object") throw new Error(`${HOOKS_ENV} must be a JSON object`);
	return parseRecord(Records.testHooks, hooks, HOOKS_ENV);
}
