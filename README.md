# Pirex

Pirex coordinates coding work through independently persisted [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) agents.

- A **parent agent** runs in the `pirex` process on its own Pi Durable Harness and SQLite store. Its one tool, `delegate`, hands a self-contained task to a child.
- Each **child agent** runs in a separate **worker process** that Pirex launches in a Rex tab, with its own Harness and its own SQLite store. The child's tool is `codex`, which runs the Codex CLI in the shared workspace through `codex exec --json`.
- **Rex** hosts the workers. Their tabs stay open after they exit, so you can read what they did. Machine-readable state is kept in the stores and JSON files, never in terminal scrollback.

```text
pirex run ──► parent Harness (parent.sqlite)
                 │ delegate(task, model?)
                 ├──► rex run -s <session> --focus=false ──► pirex worker ──► child Harness (child.sqlite)
                 │                                                             │ codex(prompt)
                 │                                                             └──► codex exec --json -C <workspace> -
                 └──◄ children/<id>/result.json (written atomically by the worker)
```

## Requirements

- Node.js 22.19 or later. Tested with Node 26.14. Pirex uses `node:sqlite`.
- A running Rex server. Tested with Rex 1.0.1. The `rex` CLI must be on `PATH`, or set in `PIREX_REX_BIN`.
- The Codex CLI for real coding work. Tested with `codex-cli 0.175.0`. You don't need it for the fixture examples.

## Setup

```sh
git clone https://github.com/dingyuchen/pirex.git
cd pirex
npm install            # dependencies are pinned in package.json
npm test               # adapter tests (fixture CLI + the installed Codex against a local fake upstream)
npm run acceptance     # offline end-to-end scenario with real Rex processes (~15 s)
npm link               # optional: puts `pirex` on PATH; otherwise use `node bin/pirex.mjs`
```

## Examples

The examples below run offline and need no credentials. They use the deterministic `pirex-offline` provider and the fixture Codex CLI from `test/fixtures/fake-codex.mjs`. Run them from the repository root.

### Launch

```sh
mkdir -p /tmp/pirex-demo
node bin/pirex.mjs run \
  --workspace /tmp/pirex-demo \
  --model pirex-offline/planner \
  --child-model coder-small \
  --codex-bin "$PWD/test/fixtures/fake-codex.mjs" \
  $'Set up greetings\ndelegate: create hello.txt\ndelegate[model=pirex-offline/coder-large]: create bye.txt'
```

When you don't pass `--rex-session`, Pirex creates a Rex session named `pirex <runId>` and puts one unfocused tab per worker in it. The `rex new` command doesn't switch any Rex app to the new session, so your current view and focus stay where they are. To place workers in an existing session, pass `--rex-session <session ID, label, or a block ID in it>`. Pirex resolves the value to a full session ID once, saves it in `run.json`, and passes it with `-s` on every later Rex call.

`pirex run` prints the run directory to stderr and the parent's answer to stdout. Pass `--json` to print the whole result instead.

```text
pirex: run /tmp/pirex-demo/.pirex/runs/r20261211071251-pe8i
Delegation summary (2 delegated):
1. Child c-d9895e9022 (pirex-offline/coder-small) finished: [pirex-offline/coder-small] codex completed: Wrote pirex-fixture/create-hello-txt.txt
...
2. Child c-aa8919c1e1 (pirex-offline/coder-large) finished: ...
```

#### The offline planner

The `pirex-offline/planner` model reads the task line by line:

- Each `delegate: …` line becomes one `delegate` call.
- `delegate[model=provider/id]: …` also passes a model override for that delegation.
- A task with no `delegate:` lines is delegated whole.

#### Use the installed Codex

Leave out `--codex-bin` to use the installed `codex`. Use `--codex-arg` to pass any arguments that `codex exec` accepts, for example `--codex-arg=--sandbox=workspace-write` or `--codex-arg=--profile=ci`.

### Inspect

```sh
node bin/pirex.mjs inspect /tmp/pirex-demo/.pirex/runs/<runId>          # human summary
node bin/pirex.mjs inspect <runId> --workspace /tmp/pirex-demo --json    # everything, machine-readable
```

`inspect` shows the following for the run, the parent, and each child:

- **Run:** the manifest (workspace, Rex session, agent identities, task, and models) and `events.jsonl`.
- **Parent:** whether its store's writer lock is held, its submission count, its busy state or run failure, and its result.
- **Each child:**
  - its model and request ID
  - every worker launch with its Rex block and that block's process state
  - its lock holder
  - its own store's model, input count, and transcript
  - its recorded result, including any ambiguous operations

`inspect` opens each store through a read-only Harness, so it's safe to run while workers are writing.

### Resume

```sh
node bin/pirex.mjs resume /tmp/pirex-demo/.pirex/runs/<runId>
node bin/pirex.mjs resume <runId> --workspace /tmp/pirex-demo --continue
```

`resume` reopens the parent store and submits the task again under the run's request ID. The Harness finds the original submission instead of creating another, then carries on with whatever was interrupted, including model requests and `delegate` calls.

- **Finished run:** `resume` prints the stored answer. It sends no model request and launches no worker.
- **Run that ended unanswered:** `resume` reports the reason, such as a model error. With `--continue`, it starts a continue run instead.

### Cancel

```sh
node bin/pirex.mjs cancel <run> [--child <childId>]
```

`cancel` writes `cancel.json` for each child that has no result yet. When a worker sees that file, it aborts its child conversation, which kills Codex's process group. The worker then records `status: "cancelled"`, and the parent receives that as the child's result.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Answered |
| 1 | Error |
| 2 | Usage or invalid model |
| 3 | The store is locked by another writer |
| 4 | The run ended unanswered |

## Models

Write a model reference as `provider/modelId`. The model ID may itself contain `/`; when you pass `--provider`, `--model` is taken verbatim. Each child's model is chosen in this order:

1. The `model` argument of that `delegate` call. A bare ID there means the provider of the default child model.
2. `--child-model` on the run.
3. The parent's model.

Pirex validates every model before it's used: the parent's and the default child model's when the run is created, each delegation's before Pirex records a child or launches a worker, and again in the worker. Validation checks that pi-ai's catalog contains the model and that its provider has credentials configured.

If a delegation names an invalid model, the call ends with an error result such as `Delegation refused: Unknown model …. No worker was launched.` The parent model sees that error and can respond to it. The refusal is also logged in `events.jsonl`.

### Live providers (credentials required)

Every pi-ai built-in provider is available. Each reads its credentials from the environment, for example `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`; see the pi-ai README for the full list.

```sh
export ANTHROPIC_API_KEY=...        # in your login shell profile, so Rex worker tabs inherit it too
node bin/pirex.mjs run --workspace ~/src/app \
  --model anthropic/claude-sonnet-5-5 --child-model anthropic/claude-haiku-5-5 \
  "Add input validation to the signup form and cover it with tests"
```

Behaviour that depends on credentials, and that the offline acceptance does not exercise:

- **Credential check.** Validation only confirms that the provider has credentials configured (`Models.checkAuth`). An expired or wrong key shows up when the first request fails. The run then ends unanswered with reason `model_error`, and `inspect` shows the error under `runFailure`. Fix the key, then run `pirex resume --continue`.
- **Where workers get credentials.** Workers run in Rex tabs through your login shell's environment. Put keys in your shell profile. Never pass them with `--codex-env` or Rex `--env`, because both are saved to disk.
- **Codex's own account.** The real Codex CLI uses its own credentials (`codex login` or `OPENAI_API_KEY`) and your `~/.codex/config.toml`. Pirex does not configure either one.
- **Retries and interrupted requests.** Provider retries, rate limits, and prompt caching follow pi-ai and Pi Durable defaults. A model request that was in flight when a process died counts as a failed attempt and is retried.

## The coding CLI adapter

`src/codex.mjs` runs `codex exec --json -C <workspace> [your --codex-arg …] -` with the prompt on stdin. It reads the JSONL event stream: `thread.started`, `turn.started`, `item.*`, `turn.completed`, `turn.failed`, and `error`.

- **Permissions are left to Codex.** Pirex adds no sandbox, approval, or model flags. Codex's own configuration (`config.toml`, profiles, trust settings) and whatever you pass with `--codex-arg` decide what Codex may do.
- **Git repository check.** Codex's repository check stays on unless you pass `--codex-arg=--skip-git-repo-check`.
- **Non-interactive.** `codex exec` rejects any approval request it receives.
- **Workspace.** The workspace is passed with `-C` and is also Codex's working directory.
- **Failures.** Each failure becomes an error result for the agent with a `kind`, plus `details` that hold the thread ID, exit code, stderr tail, and argv:

  | Kind | Cause |
  | --- | --- |
  | `protocol` | A non-JSON line on stdout, or exit 0 without `turn.completed` |
  | `turn` | Codex reported `turn.failed` |
  | `exit` | A non-zero exit or a signal |
  | `spawn` | The binary could not be started |
- **Cancellation.** Codex runs in its own process group. An abort sends SIGTERM to the whole group, then SIGKILL after 3 s.
- **Not replay-safe.** The tool is marked `replay: "unsafe"`. See the guarantees below.

## On-disk layout

Each run gets its own directory:

```text
<state-dir>/runs/<runId>/
  run.json                 workspace, Rex session ID, agent identity, parent task, models, codex config, limits
  parent.sqlite            parent agent store (+ -wal/-shm, .lock, .owner.json)
  result.json              the parent's settled answer
  events.jsonl             run_created, child_created, worker_launched/relaunched/missing, delegation_refused,
                           child_result, result_delivered, cancel_requested, parent_settled …
  children/<childId>/
    child.json             spawn record: agentId, requestId, model, input, parent {runId, agentId, conversationId,
                           toolCallId, toolTaskId}, codex config, every launch {n, at, sessionId, windowId, blockId, ended}
    child.sqlite           child agent store; its `pirex.child` document repeats identity, model, input and parent
    result.json            the child's result: status, submissionId, answer, ambiguousOperations
    cancel.json            present once cancellation was requested
    worker.log             the worker's human-readable log, as shown in its Rex tab
```

The default `<state-dir>` is `<workspace>/.pirex`.

### Identities

| Value | Format |
| --- | --- |
| Parent agent | `pirex:<runId>:parent` |
| Parent request ID | `pirex:<runId>:task` |
| Child ID | `c-` plus a hash of the run ID and the parent's tool call ID, memoized in the tool task |
| Child agent | `pirex:<runId>:<childId>` |
| Child request ID | `pirex:<runId>:<childId>:input` |

The parent store's `pirex.parent` document lists every child and its delivery status.

## Guarantees

### One writer per store

Pi Durable's SQLite storage has no cross-process locking, so Pirex guards every store with a sidecar `<store>.lock`. The lock is a SQLite file held under `BEGIN EXCLUSIVE` for the life of the writer, which makes it an OS file lock: the kernel releases it when the writer exits or is killed. There are no stale lock files and no PID-reuse guesswork.

- A second `run`, `resume`, or `worker` on a held store exits with code 3 and names the holder.
- The holder is recorded in `<store>.owner.json`, for information only.
- Readers such as `inspect` don't take the lock.

### Interruption

What happens depends on which process is stopped:

- **Parent killed or stopped (Ctrl-C, SIGTERM, SIGKILL):**
  - Workers are separate processes and keep going.
  - Everything the parent committed survives.
  - `pirex resume` reopens the store: the task's request ID finds the original submission, a model request that was in flight is retried, and the `delegate` call that was waiting runs again.
  - `delegate` is replay-safe. On a rerun it finds the same child ID, request ID, spawn record, and worker or result before it does anything, so it doesn't create or launch the child again.
- **Worker killed or crashed:**
  - The child store keeps everything committed.
  - The parent's supervisor sees that the worker is missing: the child's lock is free, there is no result, and the worker's Rex block has exited, is gone, or never took the lock within 60 s.
  - The supervisor relaunches the worker, up to `--max-worker-launches` launches in total (default 2).
  - The new worker reopens the child store and submits under the same request ID, so it gets the original submission back, and the Harness continues the child's run.
  - After the last allowed launch, the parent's tool receives a `worker_missing` result that explains each failed launch. The store is kept, and nothing more is retried.
- **A Codex call cut off mid-run:**
  - Codex may already have changed the workspace, so recovery never runs it again.
  - The Harness records an `interrupted` error result. If the call was aborted instead, it records `aborted`.
  - The worker lists such calls in `result.json` as `ambiguousOperations`.
  - The parent's tool result carries a `WARNING: external operation codex (…) was interrupted and not retried` line, and the delegation counts as an error. Check the workspace, using Codex's thread ID in the tool result's details, before you retry.

### Result delivery

A worker writes `result.json` atomically (temp file, fsync, rename) before it releases its lock. The parent's supervisor checks for the result again after it sees the lock free, so a worker that finishes between two polls isn't mistaken for a missing one.

The parent returns the recorded result as the `delegate` tool result, then marks the child `delivered` in its store. The delivery is at-least-once: a parent crash after reading the result but before the tool result commits replays the call, which reads the same file again. The child itself runs at most once for its request ID.

If the parent is gone when a child finishes, the result waits on disk until `pirex resume`.

### Workspace sharing

All children of a run share one workspace directory, which is also Codex's `-C` directory. Pirex does not isolate, lock, or merge their edits:

- The parent's tool calls in one model turn run in parallel, so parallel children can edit the same files at the same time. The parent agent's instructions ask it not to delegate conflicting edits at once.
- Pirex's own state lives under `<workspace>/.pirex` unless you set `--state-dir`. Codex can see that directory.
- To isolate children from each other, use separate runs with separate workspaces, or pass Codex's own `--worktree` through `--codex-arg`.

## Testing

| What | Command |
| --- | --- |
| Adapter tests | `npm test` |
| Acceptance | `npm run acceptance` (add `-- --keep` to keep its Rex session and temp dir) |

### Adapter tests

`test/codex-adapter.test.mjs` drives the adapter through real child processes.

The fixture `test/fixtures/fake-codex.mjs` speaks Codex's JSONL protocol and covers:

- success, including the events, final message, file changes, and usage
- arguments passing through unchanged, so Pirex adds no permission flags
- both protocol errors
- `turn.failed`
- a non-zero exit
- a missing binary
- cancellation that kills the process group

A last test runs the installed `codex exec --json` fully offline against `test/fixtures/fake-responses-server.mjs`, a local stand-in for the Responses API, with a throwaway `CODEX_HOME`.

### Acceptance

`test/acceptance.mjs` creates its own Rex session, passes it explicitly to every run, and kills it at the end. It runs five scenarios with the real Pi Durable runtime, SQLite stores, and Rex worker processes:

1. **Two delegations and one invalid model.** The children run the real Codex CLI against the offline fake upstream, or the fixture when `codex` isn't installed. Checks:
   - the parent and each child have their own SQLite file
   - the default child model and the per-delegation override, both as stored and as reported by the provider in each child's transcript
   - the invalid model is refused without a launch
   - each child's identity and parent link are stored in its own store
   - the parent's tool received exactly each child's recorded result
   - the workers ran as Rex blocks in that session, and its active tab didn't change
   - `resume` of the finished run adds no inputs, answers, launches, or Codex calls
2. **Parent SIGKILL mid-delegation.** The OS releases the lock, the worker finishes alone, and `resume` delivers the result with one launch, one child input, and one Codex call.
3. **Worker SIGKILL mid-Codex.** A concurrent `resume` and a second `worker` both exit with code 3. The parent relaunches the worker, which finds the same submission. Codex isn't run again, and the call is reported as `interrupted` in `ambiguousOperations`.
4. **Launch limit.** With `--max-worker-launches 1`, the parent receives an explicit `worker_missing` result.
5. **`pirex cancel`.** The child ends `cancelled`, the Codex process is gone, and the parent receives the result.

The last run printed `17/17 checks passed`.

## Limitations

- **Single host.** Workers must run on the machine that holds the run directory. Locks and liveness checks are local, and Pirex doesn't use `rex -S`.
- **Worker panes accumulate.** Pirex keeps each worker's tab open for inspection and doesn't clean them up. Pass `--close-worker-panes` to close each tab when its worker exits. Remove the run's session with `rex kill <session>` when you no longer need it.
- **Polling.** The parent waits for children by polling the file system every 300 ms. While it waits, the delegation holds the parent process. It doesn't use Pi Durable's parking, because the worker can't signal into the parent's store while the parent holds it open.
- **Worker failures.** A worker that throws before writing a result counts as missing and is relaunched within the launch limit. For a failure that repeats every time, such as a corrupt store, the relaunch fails the same way, and the parent ends up with `worker_missing`.
- **Codex compatibility.** The adapter targets the `codex exec --json` event schema of Codex 0.175. It ignores unknown event types and counts them.
- **Experimental dependency.** Pi Durable's API is marked experimental, and Pirex pins version 1.9.1.
- **Plain JavaScript.** Pirex is written as ESM JavaScript without a build step. The installed `.d.ts` files were used as the API reference, but nothing is type-checked.
