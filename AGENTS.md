# Delegating work

Spawn subagents through Pirex. Give each agent an interactive Rex pane so the user can watch, steer, and continue the conversation after the task finishes.

Use `pirex_execute` when available. Pass a program such as `return await tools.pirex.delegate({ name, task, provider, model, effort })` with the desired values. Otherwise, launch interactive Pirex in a new Rex tab. For example, to use Opus 5.5 from the repository root, run

```sh
rex run -s "$session_id" -c "$PWD" --focus=false -- pirex --agent claude:claude-opus-5-5 "$task"
```

Use the requested model. Avoid batch commands such as `claude -p` and `pirex run` for subagents.
Be mindful of token limits and assign the appropriate agent for the job with the remaining budget across providers.

# Ubuntu verification

Run Ubuntu tests on `hermes-agent` through Rex. Create a dedicated session with `rex -S hermes-agent new Pirex-Ubuntu --json`. Use its session ID for `rex -S hermes-agent run -s "$session_id"` and pass both session and block IDs when capturing output.

Test the exact revision in a fresh directory under the remote home directory. For a committed revision, transfer a `git archive` with `rex -S hermes-agent cp`. Include pending changes when testing an uncommitted revision. Keep local dependencies out of the transfer.

Use the Bun, Codex and Claude Code versions pinned in `.github/workflows/ci.yml`. Check `bun --version` before installing dependencies.

Run the CI checks and both Rex acceptance suites from the remote checkout.

```sh
bun install --frozen-lockfile
bun run lint
bun run format:check
bun run typecheck
bun run test
bun run build
alone=$(mktemp -d "$HOME/pirex-binary.XXXXXXXX")
cp dist/pirex "$alone/"
(cd "$alone" && ./pirex agents)
bun run acceptance
PIREX_ACCEPTANCE_BIN="$alone/pirex" bun run acceptance
```

Run the suites sequentially. To investigate failures, rerun affected files serially with `bun test --timeout 120000 <files>` and report both runs. To isolate the source parallelism check, run `bun test --timeout 120000 ./test/acceptance.ts -t "two delegations run in parallel"`.

Report the tested revision, failures and skipped tests. Clean up temporary checkouts, tools, binaries and Rex sessions after verification.
