# Pirex

Pirex coordinates coding work through independently persisted [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) agents.

- A **parent agent** runs in the `pirex` process on its own Pi Durable Harness and SQLite store. Its one tool, `delegate`, hands a self-contained task to a child.
- Each **child agent** runs in a separate **worker process** that Pirex launches in its own Rex pane, with its own Harness and its own SQLite store. The pane is Pirex's interactive UI for that exact child conversation: it shows the delegated task, the model, and the work as it happens, and whatever you type there steers it. The child's tool is `codex`, which runs the Codex CLI in the shared workspace through `codex exec --json`. Codex is an implementation detail of that tool; the pane never opens Codex's own UI.
- **Rex** hosts the workers. When you leave a child's conversation (`/exit`), its pane becomes a normal shell in the workspace. Machine-readable state is kept in the stores and JSON files, never in terminal scrollback.
- **Plain `pirex`** on a terminal is the same UI for the parent: you talk to the coordinator, and each delegation opens a child pane beside you.

```text
pirex / pirex run ──► parent Harness (parent.sqlite)
                 │ delegate(task, model?)
                 ├──► rex run -s <session> --focus=false ──► sh pane wrapper
                 │                                             ├─► pirex worker (interactive UI) ──► child Harness (child.sqlite)
                 │                                             │      ▲ keyboard: steer / next turn      │ codex(prompt)
                 │                                             │      │                                  └──► codex exec --json -C <workspace> -
                 │                                             ├─► launch-<n>.exit.json (how the worker ended)
                 │                                             └─► exec $SHELL -l in the workspace (unless --close-worker-panes)
                 └──◄ children/<id>/result.json (written atomically when the delegated task settles)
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
npm test               # adapter, worker and CLI tests (fixture CLI + the installed Codex against a local fake upstream)
npm run acceptance     # offline end-to-end scenarios with real Rex processes and keystrokes (~60 s)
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
- `[model-error-unless:PATH]` makes the planner's request fail while `PATH` doesn't exist, for testing `resume --continue`.

`pirex-offline-keyed` serves the same models, but like a real provider it needs a credential, `PIREX_OFFLINE_API_KEY`. The tests use it to remove credentials after answers are recorded.

#### Use the installed Codex

Leave out `--codex-bin` to use the installed `codex`. Use `--codex-arg` to pass any arguments that `codex exec` accepts, for example `--codex-arg=--sandbox=workspace-write` or `--codex-arg=--profile=ci`.

### Child panes: watch, steer, keep talking

Every delegated child opens in a new, unfocused Rex tab labelled `pirex <childId>`. The pane runs the child's own Pirex conversation, and the delegated task starts at once; nobody needs to press anything. The pane shows:

- a header with the child ID, its **model**, its parent agent and run, the workspace, and the **task**
- the transcript as it is committed: the task (`task (from parent) ▸ …`), the agent's answers (`●`), each tool call (`⚙ codex …`) with Codex's **live progress** under it (`│ …`), and each tool result (`✓`/`✗`)

You can just watch. To intervene, switch to the tab and type:

| Input | Effect |
| --- | --- |
| a line, while it works (prompt `steer›`) | **Steers** the running work: Pi Durable places it after the current tool round, in the same run, and the agent acts on it. The parent receives that run's outcome, steer included. |
| a line, while idle (prompt `›`) | Starts the next turn of the same conversation. |
| `/queue TEXT` | Queues `TEXT` as the next turn, after the current run answers. |
| `/cancel` | Aborts the current run. On the delegated task, this is `pirex cancel` for this child: the parent receives `cancelled`. |
| `/status` | Shows the child, its store, and whether the parent is still waiting. |
| `/exit`, or Ctrl-D on an empty line | Leaves the conversation. The pane then runs your login shell in the workspace. Refused while the parent is still waiting for the delegated task: steer it, wait, or `/cancel` first. |
| Ctrl-C | Clears the line. |

The parent receives the delegated task's result as soon as that run settles, not when you leave the pane. The child then stays at its prompt for more turns; those are yours and don't change what the parent received. From the shell, or any terminal, re-enter the conversation with `pirex attach <run> --child <childId>` (the exact command is printed when you leave).

With `--close-worker-panes`, leaving closes the pane instead of opening a shell.

### Interactive `pirex`

On a terminal, plain `pirex` (no command) opens the parent conversation in that terminal:

```sh
cd ~/src/app
pirex                                   # model: --model, $PIREX_MODEL, or the first default with credentials
pirex --child-model anthropic/claude-haiku-5-5 "Add input validation to the signup form"   # prefilled task, starts at once
```

The first message, given on the command line or typed, becomes the run's task under its stable request ID, and its answer goes to `result.json` as with `pirex run`. Later lines are further turns, or steer the parent while it works. Inside Rex, children open as tabs in the session that holds your pane; Pirex resolves `$REX_BLOCK` to that session's full ID once and passes it explicitly afterwards. Outside Rex, a new session is created as for `pirex run`. `/exit` leaves; children keep running in their panes, and `pirex attach <run>` reopens the parent.

Offline, to try it:

```sh
node bin/pirex.mjs --workspace /tmp/pirex-demo --model pirex-offline/planner --child-model coder-small \
  --codex-bin "$PWD/test/fixtures/fake-codex.mjs"
# then type:  delegate: build the parser [slow:8000]
# and in the child's tab, while Codex works:  also write the lexer
```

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
  - every worker launch with its Rex pane, how its worker process exited (`launch-<n>.exit.json`), and the pane's process state
  - its lock holder; an interactive worker holds the lock until its operator leaves
  - its own store's model, input and steer counts, and transcript
  - its recorded result, including any ambiguous operations

`inspect` opens each store through a read-only Harness, so it's safe to run while workers are writing.

### Resume

```sh
node bin/pirex.mjs resume /tmp/pirex-demo/.pirex/runs/<runId>
node bin/pirex.mjs resume <runId> --workspace /tmp/pirex-demo --continue
```

`resume` reopens the parent store and looks up the run's submissions by their request IDs: the task under `pirex:<runId>:task`, then each `--continue` under `pirex:<runId>:continue:<k>`. The latest of them is the run's outcome. Nothing is submitted twice.

- **Finished run:** `resume` prints the stored answer. It sends no model request and launches no worker. It doesn't need the parent's credentials either, so a removed or expired key can't hide a recorded answer.
- **Interrupted run:** `resume` validates the parent model, then carries on with whatever was interrupted, including model requests and `delegate` calls.
- **Run that ended unanswered:** `resume` reports the reason, such as a model error. With `--continue`, it submits the next continue under its own request ID.
- **After a successful `--continue`:** the continuation's answer is the run's outcome. Plain `resume` prints it, and another `--continue` does nothing.

### Cancel

```sh
node bin/pirex.mjs cancel <run> [--child <childId>]
```

`cancel` writes `cancel.json` for each child that has no result yet. When a worker sees that file, it aborts its child conversation, which ends Codex's whole process group. The worker then records `status: "cancelled"`, and the parent receives that as the child's result.

A worker checks for `cancel.json` before it submits anything. If cancellation was requested before the worker started, it records `cancelled` with reason `cancelled_before_start`, and neither the model nor Codex runs.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Answered |
| 1 | Error |
| 2 | Usage or invalid model |
| 3 | The store is locked by another writer |
| 4 | The run ended unanswered |
| 5 | (`pirex worker` only) The parent gave up on or replaced this launch, so the worker ran nothing |

## Models

Write a model reference as `provider/modelId`. `pirex models` lists the models whose provider has credentials (`--all` lists every provider).

The parent model is `--model`. Without it, Pirex uses `$PIREX_MODEL`, else the first of `anthropic/claude-sonnet-5-5`, `openai/gpt-5.5`, and `google/gemini-pro-latest` whose provider has credentials, else the first model of any provider with credentials. If there is none, it stops with exit code 2 and says how to choose one. The model ID may itself contain `/`; when you pass `--provider`, `--model` is taken verbatim. Each child's model is chosen in this order:

1. The `model` argument of that `delegate` call. A bare ID there means the provider of the default child model.
2. `--child-model` on the run.
3. The parent's model.

Pirex validates every model before it starts work with it: the parent's and the default child model's when the run is created, the parent's again whenever `resume` has work to continue, each delegation's before Pirex records a child or launches a worker, and the child's again in the worker before it runs anything. Validation checks that pi-ai's catalog contains the model and that its provider has credentials configured.

Recorded results never need credentials. `resume` of a settled run, a replayed `delegate` call whose child already exists, and a worker that finds its child's submission already settled all deliver what was recorded without validating the model.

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
- **Where workers get credentials.** Workers run in Rex panes through your login shell's environment. Put keys in your shell profile. Never pass them with `--codex-env` or Rex `--env`, because both are saved to disk.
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
- **Process group.** Each call runs under `src/codex-reaper.mjs`, a small process that leads a new process group and starts Codex inside it. The worker reads Codex's stdin, stdout and stderr directly. The reaper is tied to the worker by a control socket.
  - A call settles only once the whole group is gone, Codex's descendants included. This holds even for a descendant that ignores SIGTERM and has closed its inherited pipes, and on success as well as on failure.
  - If the worker dies, the reaper sees the control socket close and ends the group: SIGTERM, then SIGKILL after 3 s.
  - Before Codex starts, the worker records the group in `codex.json` with a random token that appears on the reaper's command line. Recovery kills a recorded group only if the group's leader carries that token.
- **Cancellation.** An abort sends SIGTERM to the whole group, then SIGKILL after 3 s.
- **Not replay-safe.** The tool is marked `replay: "unsafe"`. See the guarantees below.

## On-disk layout

Each run gets its own directory:

```text
<state-dir>/runs/<runId>/
  run.json                 workspace, Rex session ID, agent identity, parent task, models, codex config, limits
  parent.sqlite            parent agent store (+ -wal/-shm, .lock, .owner.json)
  result.json              the parent's settled answer
  events.jsonl             run_created, child_created, worker_launched/relaunched/adopted/missing/refused,
                           codex_group_recovered, delegation_refused, child_result, result_delivered,
                           cancel_requested, parent_settled …
  children/<childId>/
    child.json             spawn record: agentId, requestId, model, input, parent {runId, agentId, conversationId,
                           toolCallId, toolTaskId}, codex config, every launch {n, at, sessionId, label, placement,
                           windowId, blockId, ended}
    child.sqlite           child agent store; its `pirex.child` document repeats identity, model, input and parent
    result.json            the child's result: status, submissionId, answer, ambiguousOperations
    cancel.json            present once cancellation was requested
    codex.json             process group of the Codex call in progress; left behind only by a worker that died
    worker.log             the worker's human-readable log (the pane shows the conversation itself)
    launch-<n>.exit.json   how launch n's worker process ended {code, at, pid}, written by its pane wrapper
```

The default `<state-dir>` is `<workspace>/.pirex`.

### Identities

| Value | Format |
| --- | --- |
| Parent agent | `pirex:<runId>:parent` |
| Parent request ID | `pirex:<runId>:task` |
| Parent continue request IDs | `pirex:<runId>:continue:<k>`, for the k-th `resume --continue` |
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
- The parent's supervisor takes a child's lock briefly whenever it changes that child's launch history. A starting worker waits up to 30 s for the supervisor, but only 5 s for another worker.

### Worker launches

Every launch is recorded in `child.json` before Rex is asked to place it, and every change to the launch history is made while the supervisor holds the child store's lock:

- **Placement.** A launch is recorded with `placement: "pending"` and its label, `pirex <childId>` or `pirex <childId> #<n>`, before `rex run`. The block ID is saved afterwards (`placed`). If the parent dies in between, `resume` finds the block by its label in the run's session and adopts it (`adopted`), so no second block is launched. If no such block exists, the launch is ended as `unconfirmed`. Only launches Rex is known to have placed count toward `--max-worker-launches`.
- **Liveness, independent of the pane.** The pane outlives its worker as a shell, so its process state says nothing about the worker. The pane's `sh` wrapper records how the worker process ended in `launch-<n>.exit.json`, whatever the cause (a normal exit, a crash, or SIGKILL). The supervisor judges a launch by the child's `result.json`, the child store's writer lock, and that exit record. It uses the pane's own state only to notice a pane that was closed, or one that never started its worker within the startup timeout.
- **Fencing.** Each worker is started with `--launch <n>`. After it takes the child store's lock, it checks `child.json`: if its launch was ended or a newer launch exists, it exits with code 5 without opening the store. The supervisor ends a launch only under the same lock, so a worker that starts after the parent gave up on it, for example after the 60 s startup timeout, can't run Codex or write a result.

### Interruption

What happens depends on which process is stopped:

- **Parent killed or stopped (Ctrl-C, SIGTERM, SIGKILL):**
  - Workers are separate processes and keep going.
  - Everything the parent committed survives.
  - `pirex resume` reopens the store: the task's request ID finds the original submission, a model request that was in flight is retried, and the `delegate` call that was waiting runs again.
  - `delegate` is replay-safe. On a rerun it finds the same child ID, request ID, spawn record, and worker or result before it does anything, so it doesn't create or launch the child again.
- **Worker killed or crashed:**
  - The child store keeps everything committed.
  - The Codex call it was running doesn't outlive it: the reaper ends the call's process group within 3 s.
  - The parent's supervisor sees that the worker is missing: the child's lock is free, there is no result, and the worker's exit record exists, its pane is gone, or it never took the lock within 60 s.
  - The pane is left as a shell, and the relaunch opens a new pane whose conversation shows the history so far and continues the run.
  - Before the supervisor ends the launch, and again before a new worker opens the store, any Codex group recorded in `codex.json` must be gone. A group whose leader still carries the record's token is killed at once. So recovery never reports a call as interrupted while it can still change the workspace.
  - The supervisor relaunches the worker, up to `--max-worker-launches` launches in total (default 2).
  - The new worker reopens the child store and submits under the same request ID, so it gets the original submission back, and the Harness continues the child's run.
  - After the last allowed launch, the parent's tool receives a `worker_missing` result that explains each failed launch. The store is kept, and nothing more is retried.
- **A Codex call cut off mid-run:**
  - Codex may already have changed the workspace, so recovery never runs it again.
  - The Harness records an `interrupted` error result. If the call was aborted instead, it records `aborted`.
  - The worker lists such calls in `result.json` as `ambiguousOperations`.
  - The parent's tool result carries a `WARNING: external operation codex (…) was interrupted and not retried` line, and the delegation counts as an error. Check the workspace, using Codex's thread ID in the tool result's details, before you retry.

- **Operator leaves or closes a pane:** `/exit` is refused while the parent still waits for the delegated task. Closing the pane anyway (SIGHUP) closes the store cleanly; the parent sees a missing worker and relaunches it, and the new pane continues the same conversation.

### Steering

A line typed into a child's pane while it works is submitted to the child's conversation with `whenBusy: "steer"` and shown as a `pirex.steer` entry. Pi Durable places it after the current tool round, so a Codex call already running finishes first. The run continues with the steer in context, and the delegated submission settles with that run's answer, which is what the parent receives. A steer is not a new submission of the task. A typed line never reaches the parent store, and its input never runs twice: it is committed in the child store before it can be acted on.

### Result delivery

A worker writes `result.json` atomically (temp file, fsync, rename) as soon as the delegated submission settles, while it still holds its lock. An interactive worker then keeps the store open for its operator; the parent doesn't wait for that. A worker that finds its child's submission already settled, because an earlier worker died before writing the file, records that outcome without running anything. The parent's supervisor checks for the result again after it sees the lock free, so a worker that finishes between two polls isn't mistaken for a missing one.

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
| Unit tests | `npm test` |
| Acceptance | `npm run acceptance` (add `-- --keep` to keep its Rex session and temp dir) |

### Unit tests

`test/codex-adapter.test.mjs` drives the adapter through real child processes.

The fixture `test/fixtures/fake-codex.mjs` speaks Codex's JSONL protocol and covers:

- success, including the events, final message, file changes, and usage
- arguments passing through unchanged, so Pirex adds no permission flags
- both protocol errors
- `turn.failed`
- a non-zero exit
- a missing binary
- cancellation that kills the process group
- cancellation and success both waiting for a same-group descendant that ignores SIGTERM and has its own stdio
- the group dying with its owner: a SIGKILLed owner's Codex never makes the write it was waiting to make
- recovery killing a recorded group, and leaving alone a group whose leader doesn't carry the record's token

A last test runs the installed `codex exec --json` fully offline against `test/fixtures/fake-responses-server.mjs`, a local stand-in for the Responses API, with a throwaway `CODEX_HOME`.

`test/worker.test.mjs` runs `pirex worker` on hand-made child records, without Rex or a parent. It covers cancellation requested before the worker starts, launches that were ended or superseded (exit 5), and recording an already-settled submission after the credentials are gone.

`test/tui.test.mjs` covers the interactive UI on in-memory streams: line editing and Enter (also pasted CRLF), Ctrl-C and Ctrl-D, output printed while a line is half typed (the prompt and the line are redrawn below it), and the transcript renderer (each entry once, running tool output line by line, steers, busy transitions, and a run that ended without an answer).

`test/cli.test.mjs` pipes a multi-megabyte `inspect --json` to a slow reader and checks that the JSON arrives whole. The entry point waits for stdout and stderr to drain before it exits.

### Acceptance

`test/acceptance.mjs` creates its own Rex session, passes it explicitly to every run, and kills it at the end. It runs thirteen scenarios with the real Pi Durable runtime, SQLite stores, and Rex worker processes. Every child pane is a real interactive terminal, and scenarios 11 to 13 drive panes with real keystrokes (`rex send`, `rex send-key`) and read them back with `rex capture`:

1. **Two delegations and one invalid model.** The children run the real Codex CLI against the offline fake upstream, or the fixture when `codex` isn't installed. Checks:
   - the parent and each child have their own SQLite file
   - the default child model and the per-delegation override, both as stored and as reported by the provider in each child's transcript
   - the invalid model is refused without a launch
   - each child's identity and parent link are stored in its own store
   - the parent's tool received exactly each child's recorded result
   - the workers run as Rex panes in that session, and its active tab didn't change; after the parent answered, each child is still at its prompt, holding its store, with no worker exit recorded
   - `resume` of the finished run adds no inputs, answers, launches, or Codex calls
2. **Parent SIGKILL mid-delegation.** The OS releases the lock, the worker finishes alone, and `resume` delivers the result with one launch, one child input, and one Codex call.
3. **Worker SIGKILL mid-Codex.** A concurrent `resume` and a second `worker` both exit with code 3. Only the worker is killed: its Codex process group is gone by the time the parent settles, and the write Codex was waiting to make never happens. The parent relaunches the worker, which finds the same submission. Codex isn't run again, and the call is reported as `interrupted` in `ambiguousOperations`.
4. **Launch limit.** With `--max-worker-launches 1`, the parent receives an explicit `worker_missing` result, and no Codex is left running.
5. **`pirex cancel`.** The child ends `cancelled`, the Codex process and its SIGTERM-ignoring descendant are gone, and the parent receives the result.
6. **`resume --continue`.** The first model request fails. `--continue` answers the run, and later plain and `--continue` resumes return that answer with no further model calls, launches, or Codex calls.
7. **Late worker.** A worker held back past a 2 s startup timeout, with `--max-worker-launches 1`: the parent reports `worker_missing`, and the late worker exits 5 (from its exit record, since its pane stays a live shell) with zero Codex calls and no child result.
8. **Parent killed after placement.** The parent dies after Rex places the worker and before it records the block. `resume` adopts that block: one block, one launch, one Codex call.
9. **Cancel before start.** `cancel.json` exists before the worker starts: the child ends `cancelled_before_start` with nothing submitted and zero Codex calls.
10. **Lost credentials.** A settled parent on `pirex-offline-keyed` resumes without its key, and a finished child on `pirex-offline-keyed` is delivered by a parent resumed without the key, both without model calls. Starting new work without the key is still refused.

11. **Interactive child pane.** With nothing typed, the pane shows the child, its model, and the actual task, and Codex is already running with its live progress shown. `/exit` is refused while the parent waits. A line typed while Codex works appears as a steer, the agent runs Codex on it in the same run, and the parent's answer is that steered run's outcome, delivered while the child's conversation is still open. A further line after delivery is another turn of the same conversation and leaves the delivered result unchanged. `/exit` records exit code 0 and leaves a shell in the workspace (checked by running `pwd` in it), and `pirex attach` typed in that shell reopens the conversation without running anything.
12. **`--close-worker-panes`.** The result is delivered while the child is still interactive, and `/exit` closes the pane.
13. **Plain `pirex`.** Run in a Rex pane, it takes the first typed line as the run's task, opens its child in the session holding its own pane, records `result.json`, and `/exit` leaves.

Scenarios 7 to 10 use fault-injection hooks in `PIREX_TEST_HOOKS` (see `src/testhooks.mjs`), which the parent forwards to its workers. Never set it in normal use.

The last run printed `32/32 checks passed`.

## Limitations

- **Single host.** Workers must run on the machine that holds the run directory. Locks and liveness checks are local, and Pirex doesn't use `rex -S`.
- **Child conversations stay open.** After delivering its result, a child stays at its prompt, holding its store, until you `/exit`. After that its pane is a shell. Pirex doesn't clean these up: close the tabs, or remove the run's session with `rex kill <session>` (which closes each child's store cleanly). With `--close-worker-panes`, a pane closes when its worker exits.
- **Steering waits for the tool round.** A steer is placed after the current tool round, so a long Codex call finishes before the agent sees it. To stop a call, use `/cancel`.
- **A minimal line editor.** The pane's input line supports typing, Backspace, Ctrl-U, Ctrl-W, Ctrl-C, Ctrl-D and Enter, and ignores cursor keys. Live output shows committed progress (every 100 ms at most); a tool's last lines can be folded into its result when both land in one commit.
- **Polling.** The parent waits for children by polling the file system every 300 ms. While it waits, the delegation holds the parent process. It doesn't use Pi Durable's parking, because the worker can't signal into the parent's store while the parent holds it open.
- **Worker failures.** A worker that throws before writing a result counts as missing and is relaunched within the launch limit. For a failure that repeats every time, such as a corrupt store, the relaunch fails the same way, and the parent ends up with `worker_missing`.
- **Process-group checks.** Group cleanup relies on POSIX process groups and `ps`. If something outside Pirex kills a call's reaper while Codex keeps running, recovery can't prove the survivors belong to that call. It waits 10 s, then logs a `codex_group_recovered` event with state `unverified`, and carries on without signalling them. The worker records the group just after spawning it, so a worker killed within that instant leaves a record without a process-group ID; recovery then finds the group by the token on the reaper's command line.
- **Codex compatibility.** The adapter targets the `codex exec --json` event schema of Codex 0.175. It ignores unknown event types and counts them.
- **Experimental dependency.** Pi Durable's API is marked experimental, and Pirex pins version 1.9.1.
- **Plain JavaScript.** Pirex is written as ESM JavaScript without a build step. The installed `.d.ts` files were used as the API reference, but nothing is type-checked.
