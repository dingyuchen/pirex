# Pirex implementation plan

Pirex coordinates coding work through independently persisted Pi Durable agents. Rex hosts the workers and makes them inspectable. The installed coding-agent CLI handles coding requests through its machine-readable interface.

## First working release

1. Build a local Node CLI with run, inspect and resume commands. Record the workspace, Rex session, agent identity and parent task. Use explicit Rex targets and preserve the user's terminal focus.
2. Open a real Pi Durable Harness backed by SQLite for the parent. Register a delegation tool. Accept a provider and model for the parent, an optional default child model, and a per-delegation override. Validate the selected model before launching a worker.
3. Launch each delegated worker through Rex. Open a separate Pi Durable Harness and SQLite store in that process. Persist its model, input and relationship to the parent. Give each child a stable identity and request ID, and deliver its recorded result to the parent tool. Keep machine-readable data outside terminal scrollback.
4. Provide a coding CLI adapter, initially Codex, callable by the durable agent. Preserve the workspace and the CLI's permission settings. Handle protocol errors, process exits and cancellation. The CLI is an execution tool within the durable instance.
5. Reconcile retries against saved state. Prevent concurrent writers to an agent store. Handle a missing worker or ambiguous external operation explicitly. Define and document the guarantees for interruption, result delivery and workspace sharing.

## Acceptance

Run an offline end-to-end scenario with deterministic model responses, the real Pi Durable runtime and real Rex processes. Verify separate parent and child databases, child model selection, actual result delivery and reopen without duplicate submission. Test the coding CLI adapter through its normal interface with a fixture, and document any live-provider behavior that requires credentials. Include runnable setup, launch, inspect and resume examples.
