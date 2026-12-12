# Pirex

Pirex is a coding agent that delegates to other coding agents, each in its own live, steerable terminal pane.

Like [T3 Code](https://github.com/pingdotgg/t3code), Pirex doesn't run a model loop or hold API keys. It drives the coding agents you're already signed in to:

- **Codex**, through `codex app-server`, the JSON-RPC interface Codex's own rich clients use. Your `codex login` and `~/.codex/config.toml` apply.
- **Claude**, through the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview), running your installed `claude`. Your Claude Code login, settings and `CLAUDE.md` files apply.
- **Any [Agent Client Protocol](https://agentclientprotocol.com) agent** you register, such as Gemini CLI or the Claude Code and Codex ACP adapters. Each signs in however it already does.

How a run works:

- **The parent** is the agent you talk to. Pirex starts it with an MCP server that gives it a `delegate` tool. `delegate` returns at once.
- **Each child** opens in its own Rex pane. The pane runs Pirex's OpenTUI interface for that child's conversation: it shows the task and the work as it happens, and whatever you type steers it.
- **Results come back as messages.** When a child's work ends, Pirex sends its result into the parent's conversation. If the parent is busy, the result steers it. The parent can delegate several tasks at once, keep talking to you, or end its turn while children work.
- **Rex** hosts the panes. Pirex keeps machine-readable state in JSON files, never in terminal scrollback.

```text
pirex / pirex run ──► parent agent session (codex app-server | Claude Agent SDK | ACP agent)
                 │      └─ MCP server `pirex mcp`: delegate(task, agent?) ─► children/<id>/child.json
                 │
                 ├─ supervisor: sees child.json ─► rex run (unfocused tab) ─► sh pane wrapper
                 │                                    ├─► pirex worker (OpenTUI) ──► child agent session
                 │                                    │      ▲ keyboard: steer / next turn
                 │                                    ├─► launch-<n>.exit.json
                 │                                    └─► exec $SHELL -l in the workspace
                 └─◄ children/<id>/result.json ── delivered to the parent as a "[Pirex] Child …" message
```

## Requirements

- Node.js 26.4 or later (tested with 26.14). The OpenTUI interface uses Node's FFI. The `pirex` command turns on `--experimental-ffi` itself.
- A running Rex server (tested with Rex 1.0.1). The `rex` CLI must be on `PATH`, or set in `PIREX_REX_BIN`.
- At least one signed-in agent:
  - Codex CLI (tested with `codex-cli 0.175.0`). Sign in with `codex login`.
  - Claude Code (tested with 2.1.341). Sign in with `claude`, then `/login`. Without a `claude` on `PATH`, the SDK uses the Claude Code it bundles.
  - Any ACP agent you register (see [Agents](#agents)).

Nothing else needs configuring. If `codex` and `claude` work in your terminal, Pirex works.

## Setup

```sh
git clone https://github.com/dingyuchen/pirex.git
cd pirex
npm install            # also builds dist/ (the `prepare` script)
npm test               # agent adapters (fake ACP agent; the real Codex and Claude Code against local fake APIs), attachments, UI, CLI
npm run acceptance     # offline end-to-end runs in real Rex panes (~90 s)
npm link               # optional: puts `pirex` on PATH; otherwise use `npm start --` or `node dist/bin/pirex.js`
```

Pirex is written in strict TypeScript and compiled ahead of time to `dist/`. After editing a source file, run `npm run build` before running `pirex` again.

| Script | What it does |
| --- | --- |
| `npm run build` | Cleans `dist/`, compiles `bin/`, `src/` and `test/` with `tsc` |
| `npm run typecheck` | Type-checks without emitting |
| `npm start -- [options] [task]` | Builds, then runs `pirex` |
| `npm test` | Unit tests. With `PIREX_LIVE=1`, also a live Claude test that uses your login |
| `npm run acceptance [-- --keep]` | End-to-end scenarios in their own Rex session, killed at the end unless `--keep` |

## Use it

On a terminal, plain `pirex` opens the parent conversation:

```sh
cd ~/src/app
pirex                                          # parent: Codex if installed, else Claude
pirex --agent claude                           # Claude as the parent
pirex --agent claude:claude-opus-5-5 --child-agent codex "Add input validation to the signup form"
```

Inside Rex, children open as tabs in the session that holds your pane. Outside Rex, Pirex creates a session named `pirex <runId>`. Pirex never takes focus: new tabs open unfocused, so your view stays where it is.

The first message, given on the command line or typed, is the run's task. Later lines are further turns, or steer the parent while it works. `/exit` leaves. Children keep working, and `pirex attach <run>` reopens the parent and delivers whatever finished meanwhile.

### Without a UI

```sh
pirex run --workspace ~/src/app --agent claude "Add input validation to the signup form and cover it with tests"
pirex run --json --task-file task.md
```

`pirex run` prints the run directory to stderr and the parent's answer to stdout once two things are true: the parent is idle, and every child's result has been delivered. `--json` prints the whole result instead.

### Options

| Option | Meaning |
| --- | --- |
| `--agent AGENT` | Parent agent: `codex`, `claude`, or a registered ACP agent, optionally `:MODEL`. Default: `$PIREX_AGENT`, else `codex` when installed, else `claude` |
| `--child-agent AGENT` | Default agent for children (default: the parent's). The parent may pick another agent per delegation |
| `--access full\|supervised` | `full` (default): agents act without asking. `supervised`: anything an agent's own policy would ask about is put to you in its pane, and you answer `y` or `n` |
| `--workspace DIR` | Workspace shared by all agents (default: the current directory) |
| `--rex-session S` | Open child panes in this Rex session (ID, label, or a block ID in it) |
| `--state-dir DIR` | Where runs live (default: `<workspace>/.pirex`) |
| `--max-worker-launches N` | Launches per child before it is reported missing (default 2) |
| `--close-worker-panes` | Close a child's pane when its worker exits, instead of leaving a shell |
| `--attach FILE` | Attach a file or image to the task (repeatable). Interactive: it waits in the composer until you send the first message. See [Attachments and images](#attachments-and-images) |

What `--access` maps to:

| | `full` | `supervised` |
| --- | --- | --- |
| Codex | `approvalPolicy: never`, `sandbox: danger-full-access` | `approvalPolicy: on-request`, `sandbox: workspace-write` |
| Claude | `permissionMode: bypassPermissions` | `permissionMode: default`; Pirex answers `canUseTool` |
| ACP | Every `session/request_permission` is allowed | Each request is put to you |

Pirex's own MCP tools never need approval.

## Child panes: watch, steer, keep talking

Every child opens in a new, unfocused Rex tab labelled `pirex <childId>`. The delegated task starts at once. The pane shows:

- a header: the child ID, its agent and model, its run, the workspace and the task
- the transcript: the task (`task (from parent) ▸`), the agent's messages (`●`), each tool call (`⚙`) with its output as it streams (`│`), each result (`✓`/`✗`), and pictures (the task's attachments, and images the agent or its tools send back)
- a status line (working or idle), the attachments waiting to be sent, and the input box

| Input | Effect |
| --- | --- |
| a line, while it works (box title `steer`) | **Steers** the running work. Codex gets it through `turn/steer`; Claude Code takes it after the current tool round. ACP has no steering, so the box says `queued` and the line runs as the next prompt of the same piece of work. Either way, the parent receives the outcome with the steer included. |
| a line, while idle | Starts the next turn of the same conversation |
| `y` / `n` | Answers an approval question (`--access supervised`) |
| `/cancel` | Stops the work. On the delegated task, the parent receives `cancelled` |
| `/status` | Shows the child, its agent session, and whether the parent is still waiting |
| `/exit`, or Ctrl-D on an empty line | Leaves; the pane becomes your login shell in the workspace. Refused while the parent is still waiting for the task |
| `/attach PATH…`, a pasted or dragged-in path | Attaches files or images to the next line (see [Attachments and images](#attachments-and-images)) |
| Ctrl-V, `/paste` | Attaches the screenshot on the clipboard |
| `/detach [N]`, Backspace on an empty line, a click on a chip | Removes an attachment before it is sent |
| PageUp / PageDown, mouse wheel | Scrolls the transcript |
| Ctrl-C | Clears the line |

The parent receives the task's result as soon as the work ends, not when you leave the pane. After that, the child stays at its prompt. Further turns are yours and don't change what the parent received. `pirex attach <run> --child <childId>` reopens a child's conversation from any terminal.

## Attachments and images

Any Pirex conversation, the parent's or a child's, takes files and images with a message, shows pictures in its transcript, and shows them again when it reopens.

### Attaching

| How | What |
| --- | --- |
| `/attach PATH…` | Files or images, relative to the workspace. Quote paths with spaces, or escape the spaces |
| Paste or drag in file paths | A paste made only of paths to existing files (as terminals paste dragged files, quoted or with escaped spaces, or `file://` URLs) attaches them. Any other paste is typed as text |
| Ctrl-V, `/paste` | The screenshot on the system clipboard |
| `--attach FILE` | On `pirex run`, attaches to the task. On plain `pirex`, puts the file in the composer |
| `delegate`'s `attachments` | The parent passes files to a child. Pirex tells the parent where it saved each of the user's attachments, so the parent can pass those paths on. Under `--access supervised`, only files in the workspace or the run's own directory can be passed (`delegate` never asks for approval) |

Attachments wait in the composer's tray above the input box. Each one is a numbered chip: a preview of the picture (or the file's type) and its name, size and dimensions. A click on a chip, `/detach N`, or Backspace on an empty line removes one; `/detach` alone removes all. Enter sends them with the line, or on their own. Sent while the agent works, they go with the steer (Codex `turn/steer`, Claude mid-turn input) or with the queued prompt (ACP).

Images come back too. Pirex keeps and shows them:

- ACP image blocks, in the agent's messages and in tool call content
- Claude image blocks, in Claude's replies and in tool results (for example, the Read tool on a PNG)
- Codex `imageView` items (an image the agent looked at) and `imageGeneration` items

A child's result carries the images its agent sent back while it worked on the task (up to 4) to the parent. They arrive attached to the result's message.

### What each agent receives

Every message with attachments also lists them in its text: kind, name, type, size, and the path of Pirex's copy. So an agent that cannot take an attachment's type can still open the file.

| Attachment | Codex (`codex app-server`) | Claude (Agent SDK) | ACP agent |
| --- | --- | --- | --- |
| PNG, JPEG, GIF, WebP | `localImage` input item (Pirex's copy) | `image` block, base64, up to 5 MB (larger: the path only) | `image` block if the agent's `promptCapabilities.image`, else `resource_link` |
| Text file up to 256 KiB | text input item with the content | `document` block, text source | embedded `resource` (text) if `embeddedContext`, else `resource_link` |
| PDF | the path only | `document` block, base64, up to 32 MB | embedded `resource` (blob) up to 5 MB if `embeddedContext`, else `resource_link` |
| Anything else | the path only | the path only | embedded `resource` (blob) up to 5 MB if `embeddedContext`, else `resource_link` |

Steering uses the same forms. Codex's `turn/steer` takes the same items, Claude's mid-turn input the same blocks, and ACP's queued prompt the same blocks.

### How pictures are drawn

Pirex decodes images with OpenTUI's native decoder: PNG, JPEG, GIF (first frame) and WebP. It draws them as truecolor half-block cells (`▄`): each cell shows two pixels, the upper one as the background and the lower one as the foreground. This works in any truecolor terminal, Rex included. Pictures scroll and clip like text.

- **Aspect-correct.** A picture keeps its shape. Pirex uses the cell's height-to-width ratio from the terminal's reported pixel size, or 2 when the terminal reports none.
- **Size.** At most 64×16 cells in the transcript and 18×4 in a composer chip. Never larger than the picture's natural size (one pixel per half-cell). Pictures are sized again when the terminal is resized.
- **Inline graphics.** `PIREX_IMAGE_PROTOCOL=auto` lets OpenTUI use the kitty graphics protocol or sixel where the terminal supports them; `kitty`, `sixel` and `blocks` force one. The default is `blocks`. Inline graphics are not tested in Rex.
- **Fallbacks.** HEIC, TIFF, BMP, SVG and other image types attach as files, without a preview. An image that fails to decode shows `(no preview: …)` and is still sent. Pictures need a truecolor terminal to look right.

### Limits and safety

| Limit | Value |
| --- | --- |
| Size of one attachment | 20 MiB, checked on the opened file before it is read |
| Attachments per message (or per `delegate`) | 10 |
| Pixels of an image Pirex treats as an image and decodes | 50 million, by its header. Larger ones attach as files and are never decoded |
| Text sent inline | 256 KiB per file |
| Decoded thumbnails | at most 128 px on the longer side (512 px with kitty or sixel); at most 64 kept, shared by every view of the same content |
| Images a child's result carries to the parent | 4 |

- **Only regular files.** Symlinks are followed. Directories, devices, FIFOs and sockets are refused, without blocking on them.
- **Types are sniffed from the content** (magic numbers, UTF-8 validity), never taken from the file name.
- **Pirex keeps its own copy** of every attachment before using it: in the conversation's `attachments/` directory (mode 0700, files 0600), named by content hash. What was recorded is what was sent, and reopening shows it even if the original is gone. Attaching the same content twice stores it once. These copies stay with the run; deleting the run deletes them.
- **Names are reduced** to a base name without control or bidi characters before they are stored or shown, so a file name cannot move the cursor or recolor the terminal.
- **Images from agents** are size-checked before their base64 is decoded. Oversized ones are dropped with a warning.

### Clipboard

Ctrl-V reads the system clipboard through OpenTUI's native host clipboard (the macOS pasteboard; Wayland or X11 on Linux). It reads PNG, JPEG, GIF or WebP, up to the limits above. Pirex's tests inject the clipboard's content (the `clipboardImage` test hook); the native read itself is OpenTUI's, and only its "no image on the clipboard" answer was checked on macOS.

- **A terminal's own paste** (Cmd-V) carries only text. When the clipboard holds just an image, many terminals paste nothing; Pirex then reads the clipboard itself, as for Ctrl-V.
- **Over SSH**, or on a system without a readable clipboard, Pirex says so. Use `/attach PATH` instead.

## Agents

```sh
pirex agents                                              # what Pirex can run, and whether each is installed
pirex agents add gemini -- gemini --experimental-acp      # register an ACP agent
pirex agents add claude-acp -- npx -y @zed-industries/claude-code-acp
pirex agents add mine --env MY_FLAG=1 -- /path/to/agent --acp
pirex agents remove gemini
```

Registered agents are kept in `$PIREX_AGENTS_FILE`, else `$XDG_CONFIG_HOME/pirex/agents.json`, else `~/.config/pirex/agents.json`. `--env` values are stored in that file, so never put secrets there.

An agent reference is `NAME` or `NAME:MODEL`. For Codex and Claude the model goes to the runtime: `codex:gpt-5.5`, `claude:claude-haiku-5-5`. For an ACP agent, Pirex sets the model with `session/set_model`, an unstable part of ACP; agents that lack it refuse it.

How each runtime is driven:

| | Codex | Claude | ACP |
| --- | --- | --- | --- |
| Process | `codex app-server` (`$PIREX_CODEX_BIN`) | Claude Agent SDK `query()`, streaming input, running `claude` on `PATH` (`$PIREX_CLAUDE_BIN`) | The registered command |
| Conversation | A Codex thread (`thread/start`, `thread/resume`) | A Claude Code session (`sessionId`, `resume`) | `session/new`, `session/load` when the agent supports it |
| Pirex's MCP server | `mcp_servers` in `thread/start`'s config | `mcpServers` | `mcpServers` in `session/new` |
| Instructions | `developerInstructions` | appended to Claude Code's system prompt | prepended to the first prompt |
| Steering | `turn/steer` | input with `priority: "next"` | queued as the next prompt |
| Stop | `turn/interrupt` | `interrupt()` | `session/cancel` |

## Inspect, resume, cancel

```sh
pirex inspect <run> [--json]     # the run, the parent, each child: agent session, launches, panes, results, deliveries
pirex resume <run>               # drive the run again, without a UI
pirex attach <run> [--child ID]  # reopen the parent (or a child) in this terminal
pirex cancel <run> [--child ID]  # ask unfinished children to stop
```

`<run>` is a run directory, or a run ID under `<state-dir>/runs`.

- `resume` on a finished run, with every child delivered, prints the recorded answer and starts nothing.
- Otherwise `resume` reopens the parent's agent session and delivers any child results that are waiting. If the parent was cut off mid-turn, Pirex tells it so and asks it to carry on. `--continue` asks a run that ended `failed` to carry on.
- `cancel` writes `cancel.json` for each unfinished child. Its worker stops the agent, records `cancelled`, and the parent receives that. A child cancelled before it starts records `cancelled_before_start` and runs nothing.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Answered |
| 1 | Error |
| 2 | Usage error, or an unknown agent |
| 3 | Locked by another Pirex process |
| 4 | The run ended without an answer (`failed` or `interrupted`) |
| 5 | (`pirex worker` only) The parent gave up on or replaced this launch, so the worker ran nothing |

## On-disk layout

```text
<state-dir>/runs/<runId>/
  run.json                 workspace, Rex session, parent and child agents, access, task (and its attachments), limits
  session.json             the parent agent's own session ID (and model), for resume and attach
  transcript.jsonl         the parent conversation as Pirex saw it; panes replay it when they reopen. Entries carry
                           their attachments; `media` entries are images an agent or a tool sent back
  attachments/             Pirex's copies of the parent conversation's attachments, named <sha256 prefix>-<name>
  parent.lock              held by the process driving the parent (+ parent.owner.json)
  result.json              the parent's last answer once it is idle and every child is delivered
  events.jsonl             run_created, parent_opened, child_created, worker_launched/relaunched/adopted/missing/
                           refused/started, child_result, result_delivered, delegation_refused, cancel_requested,
                           parent_settled
  children/<childId>/
    child.json             agent, task (and its attachments), every launch {n, at, label, placement, windowId, blockId, ended}
    session.json           the child agent's session ID, reopened by a relaunched worker or `attach`
    transcript.jsonl       the child conversation as Pirex saw it
    attachments/           Pirex's copies of the child conversation's attachments (the task's, and images sent back)
    started.json           present once a worker sent the task to the agent
    worker.lock            held by the child's worker (+ worker.owner.json)
    result.json            status (done | failed | cancelled), answer, reason, interrupted, images sent back
    delivered.json         present once the parent was sent the result
    cancel.json            present once cancellation was requested
    worker.log             the worker's diagnostic log
    launch-<n>.exit.json   how launch n's worker process ended, written by its pane wrapper
```

The default `<state-dir>` is `<workspace>/.pirex`. Each agent runtime also keeps its own copy of the conversation: Codex under `~/.codex`, Claude Code under `~/.claude`, and an ACP agent wherever it keeps sessions.

## Guarantees

### One driver per conversation

Each conversation has one driving process at a time, guarded by a lock file: `parent.lock`, or a child's `worker.lock`. The lock is a SQLite file held under `BEGIN EXCLUSIVE` for as long as the holder lives, so the kernel releases it when the process exits or is killed. A second `run`, `resume`, `attach` or `worker` on a held lock exits with code 3 and names the holder.

### Worker launches

The supervisor runs in the process driving the parent. It records every launch in `child.json` before asking Rex to place it, and changes the launch history only while holding the child's lock.

- **Placement.** A launch is recorded as `pending`, with its label (`pirex <childId>` or `pirex <childId> #<n>`), before `rex run`. If the parent dies before saving the block ID, the next supervisor finds the block by its label and adopts it. If no such block exists, the launch is ended as `unconfirmed`.
- **Liveness.** A pane outlives its worker as a shell, so the supervisor doesn't judge a worker by its pane. It uses the child's `result.json`, the worker lock, and the exit record the pane wrapper writes when the worker process ends, however it ended. It looks at the pane's own state only to notice a closed pane, or one that never started its worker within 60 s.
- **Fencing.** Each worker is started with `--launch <n>`. Once it holds the lock, it checks `child.json` and exits with code 5 if its launch was ended or superseded.

### Interruption

- **Parent stopped** (Ctrl-C, SIGTERM, SIGKILL):
  - Children keep working in their panes and record their results.
  - `pirex resume` or `pirex attach` reopens the parent's agent session and delivers what's waiting.
  - A parent cut off mid-turn is told it was restarted and continues.
- **Worker killed, or its pane closed:**
  - The agent process ends with it.
  - The supervisor sees that the worker is missing and relaunches it, up to `--max-worker-launches` launches.
  - The new worker reopens the same agent session (Codex `thread/resume`, Claude `resume`, ACP `session/load`).
  - Its pane shows the history so far.
  - If the earlier worker had sent the task but the work never ended, the new worker tells the agent it was restarted mid-task, asks it to check the workspace, and has it finish the task. The result is then marked `interrupted: true`, and the parent's message warns that changes may be partial.
  - If the work had already ended (the transcript has its outcome), that outcome is recorded and nothing runs again.
  - After the last allowed launch, the parent is told the child's worker is missing.
- **Steering and typed lines** reach only the child's own conversation, never the parent's. The parent sees only the result.

### Result delivery

A worker writes `result.json` atomically (temp file, fsync, rename) as soon as the delegated task's work ends. The supervisor sends the result to the parent, then writes `delivered.json`. Delivery is at least once: a parent that dies between the two sends the same result again when it resumes.

### Workspace sharing

All agents of a run share one workspace directory. Pirex doesn't isolate, lock or merge their edits, and the parent's instructions ask it not to delegate conflicting edits at once. Pirex's own state lives under `<workspace>/.pirex` unless you set `--state-dir`. To isolate children, use separate runs with separate workspaces, or ask the agent to work in a git worktree.

## Testing

- `test/agents.test.ts` drives each runtime for real, and checks attachments on the wire:
  - ACP: the SDK-built fake agent (`test/fixtures/fake-acp-agent.ts`), covering a task with tool activity, input queued while busy, and interrupts. On the wire: the blocks the agent received, with full and with baseline prompt capabilities; an image queued with a steer; and images the agent sends back, stored and recorded.
  - Codex: the installed Codex app-server against a local stand-in for the Responses API (`test/fixtures/fake-responses-server.ts`), with a throwaway `CODEX_HOME`. It covers turns and reopening a thread. On the wire: the `input_image` and text Codex sent upstream, and an image sent with a steer.
  - Claude: the installed Claude Code, through the Agent SDK, against a local stand-in for the Messages API (`test/fixtures/fake-messages-server.ts`), with a throwaway `CLAUDE_CONFIG_DIR` and a dummy key. On the wire: the image and document blocks Claude Code sent upstream, and an image sent with a mid-turn steer. It also checks that the Read tool's image comes back as that tool's media.
  - Claude, live: with `PIREX_LIVE=1`, your Claude Code login, covering a turn with a steer sent mid-turn.
- `test/attachments.test.ts` covers the boundaries: type sniffing, header sizes, the stored copies, size limits, non-regular files, unsafe names, and pasted paths.
- `test/tui.test.ts` runs the interface in OpenTUI's headless renderer and checks pictures cell by cell: half-block glyphs, their truecolor, and aspect-correct sizes. It covers composer chips and their removal, Ctrl-V and pasted paths, pictures in the transcript (sent, from the agent, from a tool), reopening, and resizing.
- `test/cli.test.ts` covers the entry point: large output reaching a slow reader whole, and the `agents` command.
- `test/acceptance.ts` uses the fake ACP agent as parent and children, real Rex panes, and keystrokes typed into them:
  - two children working in parallel
  - steering a working child from its pane
  - a worker killed mid-task, relaunched, and continuing on the same session
  - `/exit` refused while the parent waits, then cancellation
  - a parent killed while a child works, then resumed
  - an unknown agent refused
  - the interactive parent in a pane
  - attachments in panes: `/attach`, Ctrl-V and Backspace in the parent's composer; the task's picture and file passed on to a child; the child's pictures delivered back. Pictures are checked as truecolor half-blocks in `rex capture --format vt`; `pirex attach` reopens with them
  - `pirex run --attach`, a refused missing attachment, and a working child steered with an attachment from its pane
