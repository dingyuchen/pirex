#!/usr/bin/env node
// Stand-in for a worker: runs one fixture Codex call through `runCodex` and prints `ready` once Codex has started.
// The adapter test SIGKILLs this process to check that the Codex process group does not outlive its owner.
//   node codex-owner.mjs <workspace> <fake-codex> <log> <prompt> <killGraceMs>
import { runCodex } from "../../src/codex.mjs";

const [workspace, bin, log, prompt, grace] = process.argv.slice(2);
await runCodex({
	prompt,
	workspace,
	bin,
	env: { FAKE_CODEX_LOG: log },
	killGraceMs: Number(grace),
	onEvent: (event) => {
		if (event.type === "turn.started") console.log("ready");
	},
}).catch(() => {});
