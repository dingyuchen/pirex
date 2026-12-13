# Pre-ship tasks

Work Pirex needs before its first release. Each task is sized for one agent in its own git worktree and branch. Tasks
list the files they are expected to touch, so parallel work can be merged with few conflicts.

Every task:

- Keeps `npm run typecheck` and `npm test` passing (or their Bun equivalents once task 6 lands), and adds tests for
  what it changes.
- Updates `README.md` or `docs/reference.md` where behaviour a user can see changes.
- Follows the existing style: strict TypeScript, pi-schema records in `src/domain.ts`, atomic writes through
  `src/fsutil.ts`, events appended to `events.jsonl`.

## 1. Escalate child approval requests to the parent

**Why.** Child panes open unfocused. Under `--access supervised`, a child that needs approval waits on a `y`/`n` in a
pane nobody is looking at; the parent and its header show nothing, so the run silently stalls.

**Scope.**

- While an approval request is pending, the worker writes `children/<id>/approval.json` (request summary, tool,
  requested at) atomically and removes it once answered or cancelled.
- The supervisor watches for it. The parent header shows `⚠ <childId> needs approval`, and `/status` lists the
  request. Ask Rex to draw attention to the child's pane (bell or tab marker, whichever Rex supports).
- `pirex inspect` shows pending approvals. Add `approval_requested` / `approval_answered` events.

**Done when.** An acceptance scenario has a supervised child request approval and the parent's header shows it before
the child pane answers; answering clears it.

**Touches.** `src/worker.ts`, `src/supervise.ts`, `src/tui.ts`/`src/tui-layout.ts` (header), `src/domain.ts`,
`src/inspect.ts`, `test/acceptance.ts`, `test/fixtures/fake-acp-agent.ts`.

## 2. Classify provider failures and auto-resume after a usage-limit reset

**Why.** Every failure reaches the parent as a bare string (`src/agents/codex.ts`, ACP `stopped: …`). The parent
cannot tell "try later" from "use another agent" from "log in again". When an account hits its usage limit, the work
simply stops, even though `src/agents/limits.ts` already knows when the window resets.

**Scope.**

- A typed failure on turn outcomes and on the child `result.json`:
  `failure: { kind: "usage_limit" | "auth" | "transient" | "other", message, resetsAt? }`. Classify for Codex,
  Claude and ACP from their error payloads and HTTP statuses; take `resetsAt` from the limits data when the error
  lacks it.
- Transient errors (overloaded, 5xx, network) retry with bounded exponential backoff before failing.
- **Auto-resume on usage limits.** When a turn fails with `usage_limit` and a reset time is known, the conversation
  (parent or child) enters a visible `waiting for usage reset · resumes 14:05` state instead of failing. At the
  reset (plus a small jitter), Pirex tells the agent it was paused by a usage limit and asks it to continue, on the
  same session. The user can cancel the wait (`/cancel`) or carry on now (`/continue`). A child waiting this way has not
  produced a result, so the parent sees it as still working, with the wait shown in its header and in `children`.
  The wait survives restarts: persist it (e.g. `usage-wait.json`) so `resume`, `attach` and a relaunched worker pick
  it up. A run with no known reset time fails with `usage_limit` as before. Add a flag to opt out
  (`--no-auto-resume`).
- The `delegate` result tells the parent model the failure kind, so it can delegate again with another `agent`.

**Done when.** The fake Responses and Messages servers in `test/fixtures` can return 429-with-reset, 401 and 529/503,
and tests show the right `kind` for each; a test with a near-future reset shows the turn resuming on the same session
without user input; the wait is restored after a restart.

**Touches.** `src/agents/{codex,claude,acp,types,limits}.ts`, `src/conversation.ts`, `src/worker.ts`,
`src/parent.ts`, `src/domain.ts`, `src/tui.ts` (status line), `test/fixtures/fake-*-server.ts`, `test/agents.test.ts`.

## 3. Limit how many children a run can start

**Why.** `delegate` has no cap. A looping parent can open dozens of Rex panes, each consuming the user's quota and
editing the same workspace.

**Scope.** `--max-children N` (total per run, default 8) and `--max-concurrent-children N` (default 4), stored in
`run.json` (nullable/optional, so existing runs still load). Past either limit, `delegate` refuses with a clear,
model-readable reason and records `delegation_refused`. `pirex inspect` and `/status` show the limits and usage.

**Done when.** Tests cover refusal at each limit and that finishing a child frees a concurrent slot; the reference
documents both options.

**Touches.** `src/cli.ts`, `src/children.ts`, `src/mcp.ts`, `src/domain.ts`, `src/inspect.ts`, tests.

## 4. `pirex doctor`

**Why.** Every requirement is only discovered at run time: the runtime version and FFI, a reachable Rex server,
supported `codex` / `claude` versions, logins, and whether registered ACP agents start.

**Scope.** `pirex doctor [--json]` checks, each with ✓ / ⚠ / ✗ and a one-line fix:

- runtime version and that OpenTUI's native library loads
- `rex` on `PATH` (or `PIREX_REX_BIN`) and the server reachable
- Codex and Claude Code: installed, version against a tested range (constants in one place), signed in — without
  sending a prompt (e.g. `codex login status`, Claude SDK account info)
- each registered ACP agent completes `initialize` within a timeout
- the image protocol Pirex would use, and whether `.pirex/` is excluded from git

Exit 0 when nothing fails, 1 otherwise. `pirex agents` may reuse the same probes.

**Done when.** CLI tests cover a missing `rex`, an unreachable server, and a broken ACP agent (`test/cli.test.ts`).

**Touches.** new `src/doctor.ts`, `src/cli.ts`, `src/agents/registry.ts`, `test/cli.test.ts`, docs.

## 5. Versioned on-disk records with migrations

**Why.** `RunManifestSchema` pins `version: lit(2)`. The first schema change after users have saved runs breaks
`attach`, `resume` and `list` on all of them.

**Scope.** One `readVersioned()` path for `run.json`, `child.json`, `session.json` and `result.json`: read the
version, apply ordered upgrade functions, validate, and rewrite the upgraded file atomically under the conversation's
lock (never upgrade a file another process holds). A record newer than this Pirex is refused with "this run was
written by a newer Pirex". Commit real v2 run directories as fixtures in `test/fixtures/runs/`.

**Done when.** A test adds a hypothetical v3 field with an upgrader and the v2 fixtures still pass `inspect`, `list`,
and `resume`; a v99 record is refused with the message above.

**Touches.** `src/domain.ts`, `src/inspect.ts`, `src/parent.ts`, `src/worker.ts`, new `src/migrate.ts`,
`test/fixtures/runs/`, new test file.

## 6. Migrate from npm/Node to Bun and ship a single binary with `bun build --compile`

**Why.** Pirex runs on Node 26.4+ only to get experimental FFI for OpenTUI, which is Bun-native. Installing means a
clone, `npm install` and `npm link`; `package.json` is `private`, has no `files` list and no LICENSE file, and nothing
runs the tests in CI.

**Scope.**

- Bun as package manager and runtime: `bun.lock` replaces `package-lock.json`; scripts use `bun`. Drop the
  `--experimental-ffi` re-exec in `bin/pirex.ts` and `NODE_FLAGS` in `src/pane.ts`.
- Replace Node-only APIs Bun lacks or handles differently. Known: `node:sqlite` in `src/lock.ts` (the exclusive lock
  must still be released by the kernel on process death — verify with a SIGKILL test), `node:test` in tests (move to
  `bun:test`). Check the Claude Agent SDK, MCP SDK, and ACP SDK under Bun.
- `bun build --compile` produces `pirex` (per-platform targets: darwin-arm64, darwin-x64, linux-x64, linux-arm64).
  The binary must embed OpenTUI's native library and run with nothing else installed except Rex and the agent CLIs.
  Child panes must launch the same binary (`process.execPath`), not `node dist/bin/pirex.js`. Claude: the SDK's
  bundled CLI cannot be found inside a compiled binary — use `claude` on `PATH` / `PIREX_CLAUDE_BIN`, and say so in
  `pirex doctor` and the docs. The fake ACP agent and other fixtures must still run in tests.
- Release: a LICENSE file matching `package.json`, a GitHub Actions workflow that typechecks and runs the unit tests
  on Bun (Codex and Claude tests run against the local fake APIs; skip cleanly when a CLI is absent), and builds the
  binaries as release artifacts on tags. Acceptance tests need Rex: make them a separate, manually triggered job.
- Update README "Get started" and the reference (requirements, setup, scripts table).

**Done when.** `bun install && bun test` passes; `bun run acceptance` passes locally; the compiled binary, copied
alone to a temp dir, runs `pirex agents`, an interactive parent, and a delegated child pane.

**Touches.** `package.json`, lockfiles, `tsconfig.json`, `bin/pirex.ts`, `src/pane.ts`, `src/lock.ts`, all
`test/*.ts`, `.github/workflows/`, `LICENSE`, `README.md`, `docs/reference.md`. Merge this task **last** or rebase
the others onto it: it changes how every other task runs its tests.

## 7. Run-state hygiene

**Why.** Attachment copies (up to 20 MiB each) accumulate per run forever. `.pirex/` stays out of version control
only if the user remembers. `worker.log` and transcripts grow without bound.

**Scope.**

- On first run in a git workspace, add `.pirex/` (or the configured state dir, when inside the repo) to
  `.git/info/exclude` if not already ignored. Never edit the user's `.gitignore`.
- `pirex prune [--older-than 30d] [--dry-run] [--json]` deletes finished runs (result recorded, all children
  delivered) older than the cutoff. Never touch a run whose parent or worker lock is held.
- Rotate `worker.log` past 5 MiB (keep one previous file).

**Done when.** Tests show `prune` skipping a locked run and an unfinished run, `--dry-run` deleting nothing, and a
fresh git workspace getting the exclude entry exactly once.

**Touches.** new `src/prune.ts`, `src/cli.ts`, `src/parent.ts` (first-run exclude), `src/worker.ts` (log rotation),
`src/lock.ts` (a non-blocking "is held" probe if needed), tests, docs.

## 8. Fuzzy autocomplete for slash commands

**Why.** The composer has many commands (`/model`, `/tools`, `/changes`, `/diff`, `/find`, `/attach`, `/detach`,
`/fold`, `/unfold`, `/status`, `/usage`, `/cancel`, `/exit`, `/help`, …) and their arguments, and none are discoverable
without `/help`.

**Scope.**

- Typing `/` at the start of the composer opens a suggestion list above it, filtered by fuzzy match (subsequence with
  scoring for prefix, word-start and contiguous matches; e.g. `/chg` → `/changes`, `/uf` → `/unfold`). Each row shows
  the command, its argument hint and a one-line description, matched characters highlighted.
- ↑/↓ or Ctrl-P/Ctrl-N move, Tab completes, Enter runs the highlighted command (or completes it if it needs an
  argument), Esc closes. The list must not steal ↑/↓ prompt-history recall when it is closed, nor interfere with the
  `/model` picker, approvals or image selection.
- Complete arguments where the set is known: `/tools collapse|list|expand`, `/fold all`, `/diff --staged`,
  `/model <provider>` (from the registry, no harness start), and file paths for `/attach`.
- One command table drives `/help`, the parser and the suggestions, so they cannot drift.

**Done when.** `test/tui.test.ts` covers fuzzy ranking, keyboard navigation, Tab/Enter behaviour, Esc, and that
history recall still works with the list closed; a unit test covers the scorer.

**Touches.** new `src/tui-commands.ts` (table + scorer), `src/tui.ts`, `src/tui-style.ts`, `test/tui.test.ts`,
README command table.

## 9. Hand off context when switching provider

**Why.** `/model` can move a conversation from Codex to Claude Code (or any ACP agent), but `src/models.ts` only
starts a fresh native session or resumes that provider's earlier one. The README says so: "switching leaves the
transcript visible without forwarding earlier messages". The new agent starts blind, so a mid-task switch (for
example, when one account hits its usage limit) loses all the work so far.

**Prior art: T3 Code** (`pingdotgg/t3code`, `apps/server/src/orchestration-v2/` and
`packages/provider-core/src/server/handoffBudget.ts`). Follow its design, adapted to Pirex:

- A switch never happens mid-turn. A switch requested while busy applies at the next turn
  (`CommandPolicy.providerSwitchWaitsForTurn`).
- A transition policy decides between reusing the session, switching the model in-session (same provider), resuming,
  or creating a new session with a handoff (`ProviderSessionTransitionPolicy`). Different provider → handoff.
- The handoff is **deterministic and budgeted, not an LLM summary** (`ContextHandoffService.prepareProviderHandoff`,
  `renderHistory`). Strategies: `full_thread_summary` for a provider that has never seen the conversation, and
  `delta_since_target_last_seen` when switching back to a provider whose session already holds the earlier part.
- Included: user and assistant text, tool calls with their command, exit code and output (output capped at 2,000
  characters, tail kept, prefixed `[truncated]`), file changes as paths only, errors, interruptions. Excluded:
  reasoning, native tool state. Attachments are not re-sent, only listed.
- Budget: default 16,000 tokens (env override, clamped 1,024–64,000), bytes ≤ min(64,000, tokens × 4). Selection
  priority: last user message, last assistant message, first user message, latest tool item, then the rest of the
  conversation newest-first. Omitted items are named so the agent knows the history is partial.
- Framing: each item labelled (`[Historical user; message; …]`) and a preamble saying historical material is context,
  not a new request or higher-priority instructions.
- Delivered natively if the harness can inject history, otherwise inline before the first user message:
  `${context}\n\nUser message:\n${text}`. Delivery is recorded (pending → injected), so a crash cannot inject twice
  or silently skip it.

**Scope for Pirex.**

- Build the handoff from Pirex's own `transcript.jsonl`, which is already harness-neutral. Record per provider
  session the last transcript entry it has seen (in `session.json`), to compute deltas when switching back.
- Implement in a new `src/handoff.ts` (selection, budget, rendering) used by `src/models.ts` / `src/conversation.ts`
  on a cross-provider switch, for the parent and for children alike. Delivery is inline with the next prompt for
  Codex, Claude and ACP, unless a harness offers a clean native injection.
- Show it in the transcript: a system line such as `handed off from codex · 23 items · 2 omitted` that expands (like
  a tool group) to the exact text sent. Add a `/handoff` command to preview what would be sent, and a way to switch
  without handoff (e.g. `/model claude --fresh`).
- A switch while busy, or with delegated tasks outstanding, is queued for the next turn instead of refused. Update
  the README's `/model` section and the reference.

**Done when.** Unit tests cover selection order, the budget and byte caps, output truncation, omitted-item naming,
and the delta strategy on switch-back; an agents test switches a conversation from the fake ACP agent to Codex or
Claude (against the local fake APIs) and shows the handoff text arriving upstream exactly once, including after a
restart between the switch and the next prompt; an acceptance step switches provider in a pane and sees the handoff
line.

**Touches.** new `src/handoff.ts`, `src/models.ts`, `src/conversation.ts`, `src/domain.ts` (session record),
`src/tui.ts` / `src/tui-groups.ts`, `src/tui-models.ts`, tests, README, `docs/reference.md`. Overlaps task 8 on
`/model` argument completion (small) and task 2 on `src/conversation.ts`.

## Order and merging

Tasks 1–5 and 7–9 can run in parallel. Task 2 and task 1 both touch the worker and the parent header; whoever merges
second rebases. Task 6 changes the toolchain under everyone: run it in parallel, but merge it last and rebase it onto
the others.

Not in this list, planned for after the first release: opt-in git worktrees per child, so parallel children do not
share a workspace.
