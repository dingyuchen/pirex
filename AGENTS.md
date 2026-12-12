# Delegating work

Spawn subagents through Pirex. Give each agent an interactive Rex pane so the user can watch, steer, and continue the conversation after the task finishes.

Use Pirex’s `delegate` tool when available. Otherwise, launch interactive Pirex in a new Rex tab. For example, to use Opus 5.5 from the repository root, run

```sh
rex run -s "$session_id" -c "$PWD" --focus=false -- pirex --agent claude:claude-opus-5-5 "$task"
```

Use the requested model and keep the conversation open for follow-up. Avoid batch commands such as `claude -p` and `pirex run` for subagents. Rex’s `--keep-open` preserves output after a process exits but cannot accept further input.
