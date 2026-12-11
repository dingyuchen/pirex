# Initial Pi Durable implementation plan

This plan documents the Pi Durable release at `40ed7cc`. The current OpenTUI release drives Codex, Claude, and ACP sessions and uses version 2 run manifests. Use the original release to inspect or resume version 1 Pi Durable runs. See the [README](README.md) for the current architecture and commands.

Pirex coordinates coding work through independently persisted Pi Durable agents. Rex hosts the workers and makes them inspectable. The installed coding-agent CLI handles coding requests through its machine-readable interface.

## First working release

1. Build a local Node CLI with run, inspect and resume commands. Record the workspace, Rex session, agent identity and parent task. Use explicit Rex targets and preserve the user's terminal focus.
2. Open a real Pi Durable Harness backed by SQLite for the parent. Register a delegation tool. Accept a provider and model for the parent, an optional default child model, and a per-delegation override. Validate the selected model before launching a worker.
3. Launch each delegated worker through Rex. Open a separate Pi Durable Harness and SQLite store in that process. Persist its model, input and relationship to the parent. Give each child a stable identity and request ID, and deliver its recorded result to the parent tool. Keep machine-readable data outside terminal scrollback.
4. Provide a coding CLI adapter, initially Codex, callable by the durable agent. Preserve the workspace and the CLI's permission settings. Handle protocol errors, process exits and cancellation. The CLI is an execution tool within the durable instance.
5. Reconcile retries against saved state. Prevent concurrent writers to an agent store. Handle a missing worker or ambiguous external operation explicitly. Define and document the guarantees for interruption, result delivery and workspace sharing.

## Acceptance

Run an offline end-to-end scenario with deterministic model responses, the real Pi Durable runtime and real Rex processes. Verify separate parent and child databases, child model selection, actual result delivery and reopen without duplicate submission. Test the coding CLI adapter through its normal interface with a fixture, and document any live-provider behavior that requires credentials. Include runnable setup, launch, inspect and resume examples.

## Interactive children (requirement added after the first release)

Pirex is a coding agent in its own right. Every delegated child opens Pirex's own interactive UI in a real Rex terminal, attached to that exact child Pi Durable conversation; Codex stays a tool implementation detail, and its TUI is never opened.

1. A child pane opens with the delegated task shown and already running, and shows the child's model and live progress, tool activity included, read from the child's own store (`Conversation.watch()`).
2. The operator can watch, or type into the pane: while the child works, a line steers the same active run (`whenBusy: "steer"`), without pressing anything to start it and without a second session. The parent receives the steered run's outcome.
3. The parent receives the delegated task's result when it settles, not when the terminal exits. The child then stays at its Pirex prompt for further turns; `/exit` leaves for a real login shell in the child's workspace (not `--keep-open` on a dead process). `--close-worker-panes` closes the pane instead.
4. Worker completion is reconciled independently of the pane's liveness: the pane wrapper records how the worker process ended, and the supervisor uses the result file, the store lock, and that record. Recovery, cancellation, fencing, and result delivery keep their guarantees.
5. Plain `pirex` on a terminal is the interactive parent, with practical model selection (`--model`, `$PIREX_MODEL`, or the first default with credentials; `pirex models`). `pirex attach <run> [--child ID]` reopens a parent or child conversation.
6. An automated end-to-end regression drives real Rex panes with keystrokes: the task visible and started without input, steering while busy observed in the pane, the parent receiving the steered outcome, continued interaction after delivery, `/exit` to a usable shell (a command run in it), close-on-exit, and interactive `pirex` startup.
