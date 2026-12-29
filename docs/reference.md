# Pirex reference

[Back to the feature tour](../README.md)

## Requirements

- The `pirex` binary from a release, which embeds Bun and the native libraries of OpenTUI and fff. Or, to run from source, [Bun](https://bun.sh) 1.4.5 or later (tested with 1.4.5).
- A running Rex server (tested with Rex 1.0.1). The `rex` CLI must be on `PATH`, or set in `PIREX_REX_BIN`.
- At least one signed-in agent:
  - Codex CLI (tested with `codex-cli 0.177.4`). Sign in with `codex login`.
  - Claude Code (tested with 2.1.341). Sign in with `claude`, then `/login`. The `pirex` binary needs `claude` on `PATH`, or its path in `PIREX_CLAUDE_BIN`. From source, without a `claude` on `PATH`, the SDK uses the Claude Code it bundles.
  - Antigravity CLI (`agy` on `PATH`). Pirex starts `agy acp` automatically.
  - OpenCode v2 (tested with 2.5.1). Put `opencode` on `PATH` or set `PIREX_OPENCODE_BIN`. Pirex panes share an authenticated loopback service, separate from the native OpenCode TUI service. Each pane has its own session and Pirex tool context.
  - Any ACP agent you register (see [Agents](#agents)).

Pirex automatically detects `codex`, `claude`, `agy` and `opencode`. One is enough. Run `pirex doctor` to check all of this at once (see [Doctor](#doctor)).

## Setup

The release binary needs no setup: install it with Homebrew (see the [README](../README.md#install-with-homebrew)) or put it on your `PATH`. From source (on Windows, use `bun run link:windows` instead of `bun link`):

```sh
git clone https://github.com/dingyuchen/pirex.git
cd pirex
bun install
bun run test           # agent adapters (fake ACP agent; the real Codex and Claude Code against local fake APIs), attachments, UI, CLI
bun run acceptance     # offline end-to-end runs in real Rex panes (~90 s)
bun link               # optional: puts `pirex` on PATH; otherwise use `bun start` or `bun bin/pirex.ts`
```

Pirex is written in strict TypeScript, which Bun runs directly: edits take effect the next time `pirex` starts. Pirex re-launches itself for worker panes and the ACP stdio adapter: the binary runs itself (`process.execPath`), and a checkout runs `bun bin/pirex.ts`. Neither reads a `.env` or `bunfig.toml` from the workspace.

| Script | What it does |
| --- | --- |
| `bun run lint` | Checks JavaScript and TypeScript with Oxlint |
| `bun run format` | Formats source and configuration files with Oxfmt |
| `bun run format:check` | Checks formatting with Oxfmt |
| `bun run typecheck` | Type-checks with `tsc` without emitting |
| `bun start [options] [task]` | Runs `pirex` from source |
| `bun run test` | Unit tests run in isolated files in parallel. Use `bun test --timeout 120000` for a serial run. Codex and Claude tests skip when their CLI is not installed. With `PIREX_LIVE=1`, also a live Claude test that uses your login |
| `bun run acceptance [--keep]` | End-to-end scenarios in their own Rex session, killed at the end unless `--keep`. With `PIREX_ACCEPTANCE_BIN=dist/pirex`, against a compiled binary |
| `bun run build` | Compiles `dist/pirex` (`dist\pirex.exe` on Windows) for this machine with `bun build --compile` (`scripts/build.ts`) |
| `bun run link:windows` | Windows only: writes `pirex.cmd`, which runs this checkout, to Bun's `bin` directory (or `BUN_INSTALL_BIN`) |
| `bun run build:all` | Compiles `dist/pirex-<os>-<arch>` for darwin-arm64, darwin-x64, linux-x64, linux-arm64 and windows-x64 (`.exe`). Native packages for another platform are downloaded and checked against `bun.lock` |

CI (`.github/workflows/ci.yml`) checks linting, formatting and types, runs the unit tests on Linux, macOS and Windows, and builds the binary on every push and pull request. A `v*` tag also builds every target, publishes them as a GitHub release, and commits the updated Homebrew formula (`Formula/pirex.rb`, written by `scripts/homebrew-formula.ts`) to `main`. To release, bump `version` in `package.json` and `src/version.ts`, then push the matching tag: `git tag v0.2.0 && git push origin v0.2.0`. The release fails if the tag and `package.json` disagree. The acceptance tests need Rex, so `.github/workflows/acceptance.yml` runs them only when started by hand, on a runner with a Rex server.

## Run options

| Option | Meaning |
| --- | --- |
| `--agent AGENT` | Parent agent: `codex`, `claude`, `opencode`, or an ACP agent, optionally `:MODEL`. Default: `$PIREX_AGENT`, then the last parent `/model` selection, then the first installed CLI in order — `codex`, `claude`, `agy`, `opencode` — then bundled Claude Code when running from source |
| `--child-agent AGENT` | Default agent for children (default: the parent's). Any delegating pane may pick another agent per task |
| `--access full\|supervised` | `full` (default): agents act without asking. `supervised`: anything an agent's own policy would ask about is put to you in its pane, and you answer `y` or `n` |
| `--workspace DIR` | Workspace shared by all agents (default: the current directory) |
| `--rex-session S` | Open child panes in this Rex session (ID, label, or a block ID in it) |
| `--state-dir DIR` | Where runs live (default: `<workspace>/.pirex`) |
| `--max-worker-launches N` | Launches per child before it is reported missing (default 2) |
| `--close-worker-panes` | Accepted for compatibility; worker panes run `pirex worker` directly and close when the worker exits |
| `--no-auto-resume` | When an account hits its usage limit, fail the work instead of waiting for the reset. See [Failures and usage limits](#failures-and-usage-limits) |
| `--task-file FILE` | Read a task from a file. Batch runs accept `-` for standard input |
| `--json` | Print machine-readable output with `run`, `list`, `inspect`, `resume` or `prune` |
| `--attach FILE` | Attach a file or image to the task (repeatable). Interactive: it waits in the composer until you send the first message. See [Attachments and images](#attachments-and-images) |

What `--access` maps to:

| | `full` | `supervised` |
| --- | --- | --- |
| Codex | `approvalPolicy: never`, `sandbox: danger-full-access` | `approvalPolicy: on-request`, `sandbox: workspace-write` |
| Claude | `permissionMode: bypassPermissions` | `permissionMode: default`; Pirex answers `canUseTool` |
| OpenCode | Approves permission requests once | Forwards OpenCode permission requests to the pane |
| ACP | Every `session/request_permission` is allowed | Each request is put to you |

Pirex operations inside Code Mode need no separate approval. The usual workspace and child access rules still apply.

### Child counts

Pirex places no limit on the number of children a run can start or have working at once. Reopening an older run ignores both saved child limits.

The `children` tool and parent `/status` count direct children. `pirex inspect` covers the whole tree and identifies each child’s delegator. They show counts such as `12 started, 5 working`. A child stops counting as working when its worker records a result or the parent learns that the worker is missing. For compatibility, `inspect --json` keeps the counts under `childLimits`.

### Rex pane status

Interactive parent and child panes use the [Rex Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501) with `app=pirex`. A pane starts `idle` and reports `working` during a turn, including automatic retries, usage waits and waits for delegated results. A permission request takes priority with `blocked`. After a successful turn the pane reports `done` until the next turn, so you can see that an answer is ready while the chat stays open. A failed turn reports `error`, and an interrupted turn returns to `idle`. Reopening a saved transcript doesn't announce old answers.

Inspect a pane with `rex block call -s SESSION -b BLOCK program_status`.

### Approvals in child panes

Child panes open without focus, so a child that asks for approval would otherwise wait unseen. While a child's agent waits for an answer:

- Its worker writes `children/<id>/approval.json` (each pending request: summary, tool, requested at) and removes it once nothing is pending. The events log gets `approval_requested`, then `approval_answered` with `allowed`, `declined` or `cancelled`.
- The parent's header shows `⚠ <childId> needs approval`, `/status` lists each request, and the parent's pane (or `pirex run`'s stderr) gets a note naming the child's pane. Answer with `y` or `n` in that pane.
- The child's pane reports itself blocked on a permission to the terminal (OSC 7501 program status), so Rex marks its tab and session.
- `pirex inspect` lists the pending requests. A file left by a worker that is no longer running is shown as stale.

A question still unanswered when its work ends (the turn is interrupted or cancelled, or the pane closes) is withdrawn: Pirex declines it and records `cancelled`.


## Code Mode

**Codex** enables native Code Mode for the thread and registers Pirex operations as a `pirex` namespace through the experimental App Server dynamic tools API. In Codex’s `exec`, names use a double underscore. Pass `{}` to operations without arguments. For example:

```js
const result = await tools.pirex__children({})
text(result.isError ? result.content : result.structuredContent.children)
```

Codex runs the JavaScript and manages its execution limits. Pirex handles each operation in the calling pane. Resumed threads keep the tools registered when they were created, including `pirex_execute` on older threads.

**Other adapters** expose one Pirex tool, `pirex_execute`. Its `code` argument contains a JavaScript program body. The harness may prefix the name with the server name. Pirex runs each program in a fresh [Psychoscript](https://github.com/anomalyco/psychoscript) interpreter. It exposes six shared functions under `tools.pirex` and returns the program's result to the model.

In a new interactive session, the parent agent can also call `await tools.pirex.set_title({ title: "Login tests" })` once the first task is clear. Pirex replaces the default workspace title with a single line of up to 80 characters and saves it in the run's `title.json`. Only one successful call is allowed. Children, headless runs and reopened sessions cannot call this function. Reopening restores the saved title, and `/new` starts with a fresh workspace title and one rename available.

For example, a coordinator can start two independent reviews in one call.

```js
const reviews = []
for (const area of ["login", "checkout"]) {
  reviews.push(await tools.pirex.delegate({
    name: area + " review",
    task: "Review the " + area + " flow and report regressions. Do not edit files."
  }))
}
return reviews
```

Each delegation returns immediately. Child results arrive later as messages in the delegating pane. Calls that already ran still take effect if a later operation fails. Check `return await tools.pirex.children()` before retrying a partial batch.

A program can make up to 32 tool calls. Source and interpreter output each have a 32 KiB limit. The interpreter checks a 30-second timeout during execution. This is a cooperative limit, with no separate process or memory isolation. The script sees 120-character task previews in `agents().agents` and `children().children`. Use `return (await tools.pirex.children()).children.filter(c => c.working).map(c => c.child_id)` to return only active child IDs.

Claude Code uses an in-process SDK server. OpenCode and ACP agents receive a stdio MCP server with the same single tool. Psychoscript programs have no direct shell, filesystem or network API.

## Agent messages

Every conversation in a run has an address. The coordinator uses `parent`, and each child uses its ID, such as `c-1a2b3c4d5e`.

- **Send.** Every pane has `send_message {to, text, attachments?}`. A child can ask the parent a question mid-task, siblings can coordinate, and the parent can steer a working child or ask a finished child a follow-up. Optional file paths follow the same rules and limits as `delegate` attachments.
- **Delegate.** Any pane can start a child with `delegate`, supplying a short, distinct pane `name` (for example, `Login tests`), a self-contained `task` and optional `provider`, `model`, `effort` and `attachments`. Each result goes to the pane that delegated the task. A worker that ends a turn while waiting for its children can review their results before its own answer goes upstream. `delegate` no longer takes `agent`: a call with it is refused and starts nothing, so pass `provider` and `model` separately (`claudecode` means `claude` unless an ACP agent is registered under that name). A new child's `model` and `effort` are not checked at delegation: one the provider does not offer ends the child with a failed result once its worker starts the agent or runs the task.
- **Manage direct children.** Each pane can list its own children with `children`, stop one with `cancel_child`, and change a direct child’s model or effort. These controls cover one level, but cancelling a child also cancels the work it delegated, level by level. The operator’s `pirex cancel` command still covers the entire run.
- **Find peers.** The read-only `agents` tool lists other agents across the run, including their relationship and pane status. The address `parent` always refers to the run coordinator. For a nested worker, its direct parent has a child ID.
- **Switch a child's model or effort.** The delegating pane calls `delegate` with only `child_id` and `provider`, `model`, and/or `effort`, for example `{"child_id":"c-1a2b3c4d5e","provider":"codex","model":"gpt-5.5","effort":"high"}`. Supplying a task or attachments alongside `child_id` is an error. Use `send_message` for follow-ups. The child's open worker checks the target against its live `/model` catalog. Without `model`, the child keeps its current model; an effort-only switch is refused when the provider reports no current model. It reports `applied` or `queued` until current work ends. A later selection replaces the queued choice. Provider changes use the usual handoff on the next prompt. The tool sends no prompt and consumes no delegation or message quota. After result delivery the change applies to follow-ups in the open pane. A closed or unavailable worker returns an error and a later attach will not replay the request.
- **Receive.** `send_message` returns immediately with the recipient's pane status. Incoming messages are labelled by sender in the transcript and arrive as `[Pirex]` prompts. A prompt steers a busy agent or starts a turn in an idle one. A closed recipient picks up its inbox on reopen with `pirex attach` or, for the parent, `pirex resume`. Agents can keep working or end their turns while a message is pending.
- **Reply.** The final answer of the turn that receives a message is sent back automatically, with `inReplyTo` set to the original message ID. Replies and child results don't trigger automatic replies. If a process exits before it sees the turn end, its automatic reply may be lost.
- **Limit.** A run accepts up to 50 `send_message` calls in total across all panes, including across restarts. Further calls return a tool error. Automatic replies and child results are exempt.

## Inline display

Call `await tools.pirex.display({ path, markdown })` in [Code Mode](#code-mode). See [Agent messages](#agent-messages) for the other tools available in each pane.

A model can supply either field or both in one call.

```json
{
  "path": "artifacts/checkout.png",
  "markdown": "### Checkout\nThe **Pay** button clips at `320px`."
}
```

- `path` selects a local PNG, JPEG, GIF or WebP under the [attachment limits](#attachments-and-images). Relative paths start at the workspace. Supervised runs accept files inside the workspace or the run directory, including previously attached files.
- `markdown` accepts up to 256 KiB. It appears above the image or on its own. Markdown image links show their alt text and reveal the destination on focus. Pirex only loads a picture from the explicit `path` field.
- A successful call returns a short acknowledgement to the model. The pane records the content as `media`, with its own copy of the image. The preview sits directly in the reply without an attachment header. The caption stays in the originating pane. Images sent during a delegated task travel back with its result. The agent still gives a final answer separately.

## Attachments and images

[Composer and keyboard controls](../README.md#attachments-and-images)

Images come back too. Pirex keeps and shows them:

- ACP image blocks, in the agent's messages and in tool call content
- Claude image blocks, in Claude's replies and in tool results (for example, the Read tool on a PNG)
- Codex `imageView` items (an image the agent looked at) and `imageGeneration` items

A child's result carries the images its agent sent back while it worked on the task (up to 4) to the parent. They arrive attached to the result's message.

Rex shows inline math between `$` delimiters or `\(` and `\)`. For a separate equation, use `$$` delimiters, `\[` and `\]`, or a fenced `math` block. Fenced `latex` and `tex` blocks show the source. Click a display equation or select it with Alt-p / Alt-n and press **z** or Space to switch between the equation and its source. If rendering fails, the source stays visible.

Markdown image syntax (`![alt](path)` or local `file://` URLs) in agent replies and child reports also renders inline when the target resolves to a valid local PNG, JPEG, GIF or WebP inside the workspace (excluding `.pirex` run data and symlink escapes). Previews are ephemeral and view-only: up to 8 local images and load attempts per message, never persisted on transcript entries, and never shared automatically with models. Remote URLs, missing or invalid files, and images inside code spans, code blocks, links, tables or `display` captions stay inline as text or selectable `[image: alt]` links. Click **↗ Open full resolution** below the preview to open it. Select the preview with Alt-p / Alt-n and press **Enter** to open it in your browser, which stores a copy in `attachments/`, or **z** or Space to fold or expand it.

Each open conversation runs a small attachment server for **Enter**. It listens on `127.0.0.1` on a random port, behind a random token in the link, and serves only the attachments you open, from that conversation's `attachments/` directory. HTML and SVG files can't run scripts or load other content. In a Rex pane Pirex opens the link with `rex open`, which forwards the port when the Rex app is on another computer. The server stops when the conversation closes, so an open browser tab keeps its content but can't reload it.

Mermaid diagrams appear inline as images and open as SVG. The SVG is stored in the same directory as `mermaid-<hash>.svg`. The hash follows the diagram's source, so each diagram has one file per conversation, and it is written again when the terminal's theme changes.

### Folded work in agent panes

In parent and child panes, each stretch of thoughts, progress updates and tool calls shares one **Working** row. A single line previews the latest update or thought. When the agent answers or the turn ends, the preview disappears. A short rule separates the work summary from the reply. Plain replies appear directly under the agent name.

```text
▏ codex 14:32
▏ ▸ ✓ Work · 5 calls · 2 updates · 2 thoughts
▏ ────────────
▏ Fixed the retry timeout in src/retry.ts.
```

Click the row or select it from the composer with Alt-p / Alt-n and press **z** or Space to read the full work log in order. Individual tool groups and calls keep their own open or folded state. Failed calls appear in red on the summary. Questions, approval prompts and interruption notices remain visible outside the log.

- `/fold [all|attachments|tools|work]` and `/unfold [all|attachments|tools|work]` collapse or expand transcript sections. With no argument, they apply to all three categories.
- `/unfold tools` opens work logs and their tool details. `/fold work` collapses both. To see work logs without tool details, use `/unfold work` followed by `/fold tools`. New work logs and calls follow these settings. `attachments` controls pictures and inline image previews separately.
- To toggle one item, select it with `/pick` and use `z`.
- A manual choice survives updates and resizing. Reopening a pane starts with folded logs. For providers without message phases, prose stays visible until a later tool starts in the same segment. Pirex then moves it into the log as an update, both live and on replay.

### Child results in the parent pane

The parent pane folds each child result to one row under the child's header (its ID, agent and time):

```text
▏ c-1a2b3c4d5e codex · 14:05
▏ ▸ ✓ finished · fix the signup test · 12 lines · ▣ 1
```

- **Status.** `✓ finished` (green), `✗ cancelled` (yellow), or `✗ failed`, `✗ worker missing` and other endings (red). `⚠` marks a worker that stopped mid-task. The row ends with the final message's line count (or `no final message`) and `▣ N` for attached images.
- **Opening.** Click the row to show the task, the full status line with any failure detail and advice, the warning, the final message as Markdown and the images. Click again to fold it. Rows open and close independently.
- **Keyboard.** Alt-p selects the newest transcript item and Alt-n the oldest. Repeating either shortcut wraps around at the ends. Items are links, attachments, inline Markdown images, display equations, code and text blocks, quotes, work logs, tool calls and tool groups, wide Markdown tables, handoffs, and child results, in transcript order. j / k, or ↓ / ↑, then step through them. While an item is selected, Alt-a jumps to the start of the conversation and Alt-e to the end, selecting the first or last item. Selected images and Mermaid diagrams open in your browser through [the pane's attachment server](#attachments-and-images). A focused link shows its full destination. Press **Enter** to open the selected link, image, or Mermaid diagram. On a selected tool, group, handoff or child result, **z** or Space opens or closes it. On a wide table, **←** / **→** (or **Ctrl-B** / **Ctrl-F**), Home / End, horizontal scroll, or dragging its thin scrollbar pans sideways without wrapping columns. On a code or text block or a quote, **c** copies its contents to the clipboard, without the fences or `>` markers. On an attachment, **z** folds it and **a** attaches it again; on an inline Markdown image, **z** folds it. Esc returns to the composer. Enter also returns unless a link or image is selected. Other unbound keys return to the composer and are typed. Leaving the selection scrolls to the end of the conversation, except with PageUp / PageDown, which scroll from the current position. Hidden items inside a closed work log, closed tool group, collapsed tool call or closed result are skipped until you open it.
- **Your choice sticks.** A result stays as you left it through later results, messages, tool calls and resizes. Pirex never folds one you opened. Unfolding one of its images opens the result.
- **Replay.** A reopened pane shows every earlier result folded, and the open/closed state is not saved. Older transcripts whose deliveries Pirex cannot parse fold to `● report` with their first line.
- **Delivery and history.** Folding is display only. The parent agent receives the full text and images, `transcript.jsonl` stores them unchanged, and `/find` searches them.

### Steering from the composer

- **Enter** sends when idle. During work it queues a message above the composer with its files and images. Each idle turn takes the oldest message, after approvals, pickers and session changes finish. A draft in progress stays in the composer.
- **Ctrl+Enter** interrupts active work once and sends one prompt containing the queued messages in order, separated by blank lines, then the current draft. Attachments follow the same order. With an empty composer it sends just the queue. If the combined prompt exceeds the ten-attachment limit, the queue and draft stay available for editing or separate turns.
- **Backspace** on an empty composer removes a tray file first. With an empty tray it returns the newest queued message to the composer, including its image pills. Edit and resubmit it or clear the draft. ↑ and ↓ still recall sent prompts.
- Slash commands, approval replies and answers to agent questions bypass the queue. During a usage wait or retry delay, Enter sends a new message immediately. `/cancel` clears the queue and stops the work. `/new`, `/clear` and `/resume` require an empty queue. Queued drafts live only in this pane until sent.

### Interactive diff review with Hunk

`/diff` and its alias `/hunk` both accept `--staged` and open Hunk (`hunk diff --watch [--staged] --extension <path>`, using `PIREX_HUNK_BIN` or `hunk` on `PATH`) in the same Rex window. Pirex tries a right split, then a split below, allowing 80 columns and 16 rows per pane plus one cell for the divider. If neither fits, Hunk floats over 95% of the window's width and height. When Hunk or Rex is unavailable, the commands fall back to local `git diff`.

- Each launch creates a private per-launch directory under the invoking conversation's `inbox/` (passed as `PIREX_REVIEW_DIR`) containing the embedded Hunk extension (`extension.mjs`).
- Press **c** to comment and **Ctrl+S** to save. Leave the review open while the agent replies. If the terminal sends plain Enter for Ctrl+Enter, choose **Submit saved review comments to Pirex** from Hunk’s Extensions menu.
- Pressing **Ctrl+Enter** in Hunk publishes its Hunk session ID to that directory, and Pirex sends a user turn to the exact originating parent or child conversation instructing the agent to answer outstanding review comments inline via `hunk session` commands.
- If the conversation is busy, reviews queue in FIFO order until idle without disrupting the composer or pending attachments.
- Leaving the pane, switching threads with `/resume`, or a failed launch closes the review inbox and removes its private directory so stale Hunk tabs cannot route to another conversation.
- `/changes` always runs local `git status`.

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

Pirex decodes images with OpenTUI's native decoder: PNG, JPEG, GIF (first frame) and WebP. In Rex, Pirex sends the thumbnail strip and transcript previews via the Kitty graphics protocol. The remove button sits beside the thumbnail so graphics cannot cover it. Pictures scroll and clip like text.

- **Aspect-correct.** A picture keeps its shape. Pirex uses the cell's height-to-width ratio from the terminal's reported pixel size, or 2 when the terminal reports none.
- **Size.** Inline images use their original pixel dimensions when the graphics protocol and terminal geometry support pixel sizing. Wider images scale proportionally to the available transcript width. Half-block previews fit the same width using character cells. Tray previews fit within 10×3 cells. Inline images refit when the terminal is resized.
- **Protocol selection.** Direct Rex sessions default to `kitty`. Other terminals, including tmux and screen, default to `auto`. OpenTUI detects Kitty or sixel and falls back to truecolor half-blocks. Set `PIREX_IMAGE_PROTOCOL` to `auto`, `kitty`, `sixel` or `blocks` to override the default for a run and its children. The status line shows the effective protocol.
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
pirex doctor                                              # also check versions, sign-ins, and that ACP agents start
pirex agents add gemini -- gemini --experimental-acp      # register an ACP agent
pirex agents add claude-acp -- npx -y @zed-industries/claude-code-acp
pirex agents add mine --env MY_FLAG=1 -- /path/to/agent --acp
pirex agents remove gemini
```

Registered agents are kept in `$PIREX_AGENTS_FILE`, else `$XDG_CONFIG_HOME/pirex/agents.json`, else `~/.config/pirex/agents.json`. `--env` values are stored in that file, so never put secrets there.

An agent reference is `NAME` or `NAME:MODEL`. For Codex and Claude the model goes to the runtime: `codex:gpt-5.5`, `claude:claude-haiku-5-5`. The interactive `/model` menu lists models from all available providers. Headings separate providers and navigation skips them. Search by provider, model or both. Pirex detects Antigravity through `agy acp` on PATH unless already registered. An executable being present does not guarantee a login or access to every model. The picker starts provider harnesses concurrently to discover models without sending prompts. Selecting a model or cancelling closes unused previews. Use `/model PROVIDER` to query only that provider.

Use ↑/↓ or Ctrl+P/N to move through suggestions, models and prompt history. Ctrl+J also moves down in the model list. For models that offer effort, use ←/→ or Ctrl+B/F to cycle levels. In model search, Ctrl+K deletes to the end of the line. Enter applies the selection and Esc cancels.

Pirex saves the last applied parent choice in `model.json` beside the agents file. New runs use that provider, model and effort unless you specify `--agent` or `PIREX_AGENT`. Resumed sessions keep their own choices.

| Provider | Model list | Selection |
| --- | --- | --- |
| Claude Code (`claude` or `claudecode` in the picker) | SDK `supportedModels()` | SDK `setModel()` |
| Codex | App-server `model/list` and the configured current model | `model` on the next `turn/start` |
| ACP | Session model config or legacy `availableModels` | `session/set_config_option` or legacy `session/set_model` |

An ACP agent without a catalog offers its own default. Selecting a different provider opens a separate native session or resumes that provider’s previous one when supported. The workspace, visible transcript and pending attachments stay in the pane. A switch changes the parent’s default for future children unless you set `--child-agent`. Switching in a finished child only affects follow-up work.

### Account usage

Each `/usage` opens a picker and queries accounts in parallel. Use ↑/↓ to scroll and Esc or Enter to close. Closing cancels pending queries and leaves the transcript unchanged. The meters show percent **left**, local reset times and countdowns. The pane header continues to show percent **used** from the active runtime. Pirex never substitutes a previous reading for a failed query.

Pirex uses the Codex app-server account API, Claude Code’s SDK usage request and `agy usage --json`. These checks send no chat prompts. Generic ACP has no standard account quota request, so other ACP providers are marked unavailable.

### Provider handoff

Native sessions are never shared between harnesses, so a provider that takes over a pane is handed the conversation. Parent and child panes work the same way.

| Switch | Session | Handoff |
| --- | --- | --- |
| Another model of the active provider | The same session, with the model changed | None |
| A provider this pane has not used | A new session | `full_thread_summary`: the whole conversation |
| A provider this pane used before | Its earlier session, resumed | `delta_since_target_last_seen`: what happened after the pane left it. If the harness opens a new session instead, that session gets the whole conversation |
| `/model PROVIDER --fresh` | A new session | None |
| `/new` or `/clear` (no arguments) | A new session with the current provider and model in this pane | None |

Use `/new` or `/clear` when the pane is idle and has no outstanding child tasks. Pirex refuses the command while work is pending. You can draft a message during startup. Press Enter once the fresh context divider appears to send it. In a parent pane, `/new` starts a fresh run bound to the live Rex session while leaving the previous run intact for `/resume`; in a child pane, it resets the session in place while preserving the stored transcript. On success, both commands clear scrollback and pending attachments. If startup fails, the tray stays intact.

- **Timing.** A switch never happens mid-turn. A switch chosen while the pane works applies when the busy period ends. In an idle parent with outstanding delegated tasks, it applies before the next message. A child result can carry the handoff to the new provider.
- **Content.** The handoff is rendered deterministically from `transcript.jsonl`. After `/new`, Pirex only uses entries from the new context for handoffs and stops resuming previous provider sessions from before the reset. It is not an LLM summary.
  - The history includes user, steer and task messages, assistant messages, Pirex messages such as child results, tool calls with their available command, exit code and output, file-change paths, displays, warnings, errors and interrupted turns.
  - Output keeps its last 2,000 characters, prefixed `[truncated]`. Attachments are listed by name and stored path, not re-sent.
  - Excluded: reasoning, native tool state, informational notices and earlier handoffs.
- **Budget.** `PIREX_HANDOFF_TOKENS`, default 16,000, is clamped to 1,024–64,000. The text is at most min(64,000, tokens × 4) bytes, and tokens are estimated as bytes ÷ 4.
  - Items are kept in this order: last user message, last assistant message, first user message, latest tool call, then everything else, newest first.
  - If the last user message alone exceeds the budget, its tail is kept.
  - Kept items appear in their original order. Omitted items are named where they were, and the preamble gives the count.
- **Framing.** A preamble says the history is context, not a new request, and that it does not override instructions. Each item is labelled, for example `[Historical tool; shell; codex; 2026-12-12T14:03:12.000Z]`.
- **Delivery.** No harness offers a clean native history injection, so delivery is inline for Codex, Claude and ACP. The next prompt is sent as `<handoff>\n\nUser message:\n<text>`, and steers never carry the handoff.
  - `session.json` records the owed handoff as `pending` and marks it `injected` after the harness acknowledges the prompt.
  - A restart before sending preserves the pending handoff, and a restart after recording the acknowledgement preserves the injected state. If Pirex dies during delivery before it records the acknowledgement, it retains the handoff for the next prompt. The harness may already have received it.
  - The transcript records the exact text as a `handoff` entry. It appears as one line that expands on click.

For OpenCode, use `--agent opencode` for the configured default or `--agent opencode:provider/model` with an ID from `opencode models`. For delegation, pass `provider: "opencode"` and `model: "provider/model"` separately. The picker maps OpenCode variants to effort levels. OpenCode owns session history and credentials. Pirex uses the v2 client to resume by session ID, install pane instructions, send file URIs and steer or interrupt work. Each server gets its own stdio `pirex_execute` tool through inline MCP configuration. The name `opencode` is reserved; register a custom ACP command under a different name.

How the other runtimes are driven:

| | Codex | Claude | ACP |
| --- | --- | --- | --- |
| Process | `codex app-server` (`$PIREX_CODEX_BIN`) | Claude Agent SDK `query()`, streaming input, running `claude` on `PATH` (`$PIREX_CLAUDE_BIN`) | The registered command |
| Conversation | A Codex thread (`thread/start`, `thread/resume`) | A Claude Code session (`sessionId`, `resume`) | `session/new`, `session/load` when the agent supports it |
| Code Mode | `dynamicTools` on `thread/start` | In-process SDK MCP server | Stdio MCP in `session/new` and `session/load` |
| Instructions | `developerInstructions` | appended to Claude Code's system prompt | prepended to the first prompt |
| Runtime steering (agent messages and explicit replies) | `turn/steer` (Ctrl+Enter: `turn/interrupt` + new turn) | input with `priority: "next"` (Ctrl+Enter: `interrupt()` + new input) | queued as the next prompt (Ctrl+Enter: `session/cancel` + next prompt) |
| Stop | `turn/interrupt` | `interrupt()` | `session/cancel` |

### Shared provider servers

Codex and OpenCode panes coordinate directly through local file locks. Closing the last pane leaves the provider server available for reuse. Providers manage idle resource cleanup. OpenCode MCP requests require a live conversation lock matching the route’s unique claim token. Startup removes abandoned routes under the same lock. OpenCode uses its native service discovery and recovery, with separate registrations for different executables, configuration and data locations, inline configuration, and Pirex MCP commands.

Each native Codex thread or OpenCode session has one Pirex writer per machine user. Opening a second copy of a run with the same provider ID reports that it is already attached, even if the first pane has unloaded an idle thread. Close the original pane before reopening that conversation. These locks only coordinate Pirex instances.

The locks and shared server records are private to your user: `/tmp/pirex-*` with mode 0700 on macOS and Linux, and `%LOCALAPPDATA%\pirex\*` on Windows, where only your user is on the directory's access list. Pirex refuses a directory that others can open.

### Sharing a Codex server

Pirex starts one shared `codex app-server` on demand for each Codex executable and `CODEX_HOME`. Independent Pirex processes coordinate startup with a file lock. Each pane has its own Unix WebSocket connection, thread, working directory and tool handlers. Panes share the server's sign-in and the environment it inherited at startup.

Closing a pane interrupts its own turn and releases its connection. After five minutes of inactivity, a pane unloads its saved thread and reconnects on demand. New threads stay connected until their first turn because Codex hasn't saved them yet. The OS releases a killed pane's lock automatically.

If the server dies, an interrupted turn fails. The next prompt starts or joins a replacement server and resumes the saved thread. Pirex does not replay the failed turn.

To use an externally managed shared server, set `PIREX_CODEX_SOCKET` to its absolute Unix socket path. Pirex forwards this setting to workers and reopened panes. It never starts or stops that server, and reports an error if the socket is unavailable.

Windows uses a Unix socket too, inside the private directory, so other users can't connect. Rex on Windows ends every process of a pane with the pane, so Pirex starts the shared Codex and OpenCode servers outside the pane's job. They keep running when the pane closes.

## Failures and usage limits

When an agent's work fails, Pirex classifies why from what the runtime reports, and records it as `failure: { kind, message, resetsAt? }` on the turn's outcome, the child's `result.json` and the run's `result.json`:

| Kind | Meaning | Recognized from |
| --- | --- | --- |
| `usage_limit` | The account hit its usage limit. `resetsAt` says when it resets, when known | HTTP 429; Codex `usageLimitExceeded`; Claude `rate_limit`; ACP error data with status 429; Antigravity `quota reached` warning |
| `auth` | Not signed in, or the credentials were refused | HTTP 401/403; Codex `unauthorized`; Claude `authentication_failed` and similar; ACP "authentication required" (-32000) |
| `transient` | Overloaded, a 5xx, or the network | HTTP 408, 425, 5xx (529 included); Codex `serverOverloaded`, connection and stream failures; Antigravity `NOT_FOUND` warning |
| `other` | Anything else (refusal, context window, bad request, ...) | |

Antigravity (`agy`) reports provider errors as a `⚠ ...` message and ends the turn normally. Pirex treats such a warning as a failure when it ends the turn, and as ordinary text when the agent carries on after it.

Without a structured code or status, the error message decides. A usage limit's reset comes from the error when it carries one (ACP error data `resetsAt`, Claude's `usage limit reached|<epoch>` text, a rejecting Claude rate-limit event), else from the account limits the runtime last reported (`/usage`), taking the latest reset of the windows at 100%.

- **Transient failures** are retried on the same session without adding extra prompts to the transcript: Pirex continues the turn directly when the runtime supports it, else sends a minimal `Continue` cue (hidden from the transcript), or resends the original prompt if the agent never accepted it. Up to 3 retries per busy period, after 2, 4 and 8 s. Then the failure ends the work.
- **Usage limits with a known reset** don't end the work. The status line shows `◷ waiting for usage reset · resumes 14:05`. At the reset, plus up to 20 s of jitter, Pirex continues the turn on the same session (via native turn continuation when supported, else a hidden `Continue` cue). `/continue` or a new message resumes immediately. If the limit refused a prompt before the agent accepted it, that prompt is sent again, ahead of a new message. `/cancel` disables auto-resume, even across restarts. The task stays pending until you resume it or use `/cancel` again to stop it and close its child pane.
- **Handing off instead of waiting.** Switching models with `/model` during a usage wait immediately continues the unfinished task. A different provider gets the conversation handoff with the continuation, without adding an extra prompt to the transcript.
- **The wait survives restarts.** It is kept in `usage-wait.json` beside the conversation's transcript. `pirex resume`, `pirex attach` and a relaunched worker pick it up and resume at the recorded time.
- **A usage limit without a known reset**, or any limit under `--no-auto-resume`, fails the work as other failures do.
- **The parent is told the kind.** A failed child's message reads `Ended failed (usage_limit: ...)` with advice: for `usage_limit` and `auth`, delegate again with another `provider`.

Codex and Claude Code also retry some failures themselves before reporting them.

## Doctor

```text
pirex doctor [--json] [--timeout SECONDS] [--workspace DIR] [--state-dir DIR]
```

`pirex doctor` checks what Pirex needs, without starting a run or sending a prompt. Each check prints ✓ (fine), ⚠ (Pirex may still work) or ✗ (a run will fail), and every ⚠ or ✗ comes with a one-line fix. The exit code is 0 when nothing fails, 1 otherwise; warnings don't change it. `--json` prints `{ ok, checks: [{ name, status: "ok" | "warn" | "fail", detail, fix? }] }`.

| Check | How |
| --- | --- |
| `runtime`, `opentui` | Bun 1.4.5 or later, embedded in the release binary, and OpenTUI's native library loads |
| `file search` | fff's native library, which finds files for `@`, loads. Without it `@` falls back to a slower built-in search |
| `rex`, `rex server` | `$PIREX_REX_BIN` or `rex` on `PATH`; `rex server status --json` answers. The Rex version is compared with the tested range |
| `default agent` | What a run uses without `--agent`: `$PIREX_AGENT`, then the last parent `/model` selection, then the first installed CLI in order — `codex`, `claude`, `agy`, `opencode` — then bundled Claude Code when running from source |
| `opencode` | OpenCode CLI availability and version |
| `codex`, `codex login` | `codex --version` against the tested range; `codex login status` |
| `claude`, `claude login` | `claude --version` against the tested range and `claude auth status --json`. Doctor checks `PIREX_CLAUDE_BIN` or `claude` on `PATH`, with an SDK-bundled fallback when running Pirex from source. |
| `acp NAME` | Each registered ACP agent (plus auto-detected Antigravity when selected by default) is started and must answer `initialize` within the timeout (default 10 s), then is stopped. No session is opened |
| `images` | The image protocol Pirex would draw with: `$PIREX_IMAGE_PROTOCOL`, kitty graphics in Rex, else OpenTUI's detection |
| `git` | When the state directory is inside a git repository, that git ignores it (`git check-ignore`) |

A problem with Codex or Claude Code fails only when that agent is the default; otherwise it warns, since Pirex works with either alone. A registered ACP agent that does not start always fails. A version outside the tested range only warns. The tested ranges are `TESTED_VERSIONS` in `src/doctor.ts`.

## Inspect, resume, cancel

```text
pirex list [query] [--json]     # search saved runs by ID, task or agent
pirex inspect <run> [--json]     # the run, its child counts, the parent, each child: session, launches, panes, pending approvals, results, deliveries
pirex resume <run>               # drive the run again, without a UI
pirex attach <run> [--child ID]  # reopen the parent (or a child) in this terminal
pirex cancel <run> [--child ID]  # ask unfinished children to stop
pirex prune [--older-than 30d] [--dry-run] [--json]   # delete finished runs last active before the cutoff
```

`<run>` is a run directory, or a run ID under `<state-dir>/runs`.

In an interactive parent pane, `/resume [SEARCH]` does what `attach` does without leaving the pane:

- **The list.** This workspace's saved threads, most recently active first (by the transcript's last change), with when, agent and status (`open`, `done`, `failed`, `waiting` for a usage reset). Runs never given a task are left out. Typing filters by task, run ID, agent or status; `/resume login` starts filtered. ↑ / ↓ move, Enter or a click opens, Esc closes.
- **After a crash.** A thread marked `check pane` has a local interactive lock holder. Enter or a click checks whether the old pane disappeared. Pirex only stops the holder when it can verify both the missing terminal and the process holding the file. If either check is inconclusive, the thread stays locked. Opening a parent thread in Rex directs new panes to the caller's session.
- **Recovering history.** If a provider session cannot be reopened, Pirex can supply context from the saved transcript with the next prompt. If `session.json` is malformed and transcript entries survive, Pirex keeps a `session.json.damaged-*` copy before replacing it. If the metadata is lost, earlier context boundaries may also be lost.
- **What it refuses.** The pane's own thread (`this pane`) and a thread another Pirex process drives (`open elsewhere`; leave it there or wait for `pirex run` / `resume` to finish). The pane must be idle: no work in progress, usage wait or unanswered approval (`/cancel` first).
- **The switch.** The chosen thread opens beside the current one: its lock is taken and its agent session reopened, as `attach` would. If that fails, the pane stays where it was and says why. If the current thread becomes busy meanwhile (a child's result arriving, say), the opened thread is released and the pane stays. Esc while it opens stays too. Otherwise the pane leaves its thread and shows the chosen one with its transcript replayed and its usage wait, cut-off work and pending inbox messages and child results picked up.
- **Children.** Children of the thread you leave keep working in their panes; their pending messages and results are delivered when that thread is opened again (`/resume`, `attach` or `resume`).

In both parent and child panes, `/lineage` opens a filetree picker scoped to the current run (the `parent` root and all current and previously opened subagents, with the current instance selected):

- **Navigate.** ↑ / ↓ (or Ctrl-k / Ctrl-j) move through the tree, ← / → (or Ctrl-b / Ctrl-f) fold or unfold branches, and Esc closes the picker.
- **Focus or reopen.** Pressing Enter (or clicking a row) jumps focus to that instance's live Rex pane when it is open (verified against its writer lock and Rex so stale shells are never targeted and duplicates are never opened), or reopens a closed instance in a new focused tab via `pirex attach` with its transcript and session intact. Pressing Enter on the current instance simply closes the picker.
- **Explicit exit.** Leaving a pane explicitly with `/exit`, `/quit`, or Ctrl-D on an empty line stops all active and idle descendants in its branch and closes their Pirex-owned worker panes, while preserving transcripts, siblings, ancestors, and unrelated user shells (including shells left behind by workers that exited earlier). Thread switching via `/resume` and unexpected termination (SIGTERM, SIGKILL, closed terminal) do not stop subagents.
- **Automatic closure of completed subagents.** By default, an original delegated worker automatically exits and closes its Pirex-owned Rex pane once its result has been recorded (`result.json`) and delivered to the parent (`delivered.json`), leaving the saved session, transcript, attachments and result intact for reopening via `/lineage` or `pirex attach`. The pane stays open until its own children’s results have been delivered and processed. Automatic closure never closes a reopened conversation (`attach` / `/lineage`), an active or post-result operator follow-up (or `/new`), pending or unanswered inbox messages, an in-flight model switch, an unsent composer draft, queued steers, pending tray attachments, an open picker/selection/Hunk review, or an unrelated shell. Because closure waits until both `result.json` and `delivered.json` exist on disk, the supervisor has already settled and will not relaunch the worker.

- `resume` on a finished run, with every child delivered and nothing pending for the parent, prints the recorded answer and starts nothing.
- Otherwise `resume` reopens the parent's agent session and delivers pending inbox messages and child results. If the parent was cut off mid-turn, Pirex tells it so and asks it to carry on. `--continue` asks a run that ended `failed` to carry on.
- `cancel` writes `cancel.json` for each unfinished child. Its worker stops the agent, records `cancelled`, and the parent receives that. A child cancelled before it starts records `cancelled_before_start` and runs nothing.
- `prune` looks at every run under `<state-dir>/runs` (`--state-dir`, or `--workspace` for its default) and deletes each finished run whose last activity is older than `--older-than` (default `30d`; also `s`, `m`, `h`, `w`). Last activity is the newest modification time of the run's and its children's files, so a run you reattached to recently stays. A run is finished when the parent recorded a result, every child's result and all inbox messages were delivered, and the parent wasn't cut off mid-turn. A run opened but never given a task counts as finished. Any held parent or worker lock keeps the run. Pirex takes every lock of the run before it deletes it, so nothing can reopen the run during the deletion. The directory is moved to `<state-dir>/.pruning/` and then removed, so `list` never shows a half-deleted run. `--dry-run` lists what would go and changes nothing. Kept runs are reported with a reason (`recent`, `locked`, `unfinished`, `unreadable`, `failed`). Exits 1 if a deletion failed.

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
  session.json             the active model, session ID and previous provider sessions for resume and attach (with how
                           many transcript entries each had seen), and any provider handoff still owed (`pending`) or
                           already delivered (`injected`)
  transcript.jsonl         the parent conversation as Pirex saw it; panes replay it when they reopen. Entries carry
                           their attachments and inline displays in `media` entries; `tool-done` keeps the last
                           2,000 characters of the tool's output; `handoff` is the context sent after a provider switch
  display/                 pending displays for this conversation, removed after recording
  attachments/             Pirex's copies of the parent conversation's attachments, named <sha256 prefix>-<name>
  inbox/                   <id>.json records for messages, replies and child results
                           <id>.delivered once sent, <id>.answered once the reply turn is no longer pending
  messages.lock            held while checking the run's message cap and recording a send
  parent.lock              held by the process driving the parent (+ parent.owner.json)
  parent.log               the parent agent runtime's diagnostic log, rotated like worker.log
  result.json              the parent's last answer once it is idle and its pending messages and results are delivered (with `failure`)
  usage-wait.json          present while the parent waits for a usage limit to reset
  events.jsonl             run_created, parent_opened, child_created, worker_launched/relaunched/adopted/missing/
                           refused/started, child_result, result_delivered, message_sent, message_delivered, message_refused,
                           delegation_refused, cancel_requested,
                           approval_requested, approval_answered, parent_settled, usage_wait_started/ended, turn_retried (the last three with `childId`
                           when a child's)
  children/<childId>/
    child.json             parentId (defaults to parent in older runs), agent, task (and its attachments), every launch {n, at, label, placement, windowId, blockId, ended}
    session.json           the child agent's session ID, reopened by a relaunched worker or `attach`
    transcript.jsonl       the child conversation as Pirex saw it
    display/               pending displays for the child pane
    inbox/                 messages, replies and results to this child (same layout as the parent inbox)
    attachments/           Pirex's copies of the child conversation's attachments (the task's, and images sent back)
    started.json           present once a worker sent the task to the agent
    worker.lock            held by the child's worker (+ worker.owner.json)
    result.json            status (done | failed | cancelled), answer, reason, interrupted, images sent back, failure
    usage-wait.json        present while the child waits for a usage limit to reset
    delivered.json         present once the parent was sent the result
    cancel.json            present once cancellation was requested
    approval.json          present while the child's agent waits for an approval: each request's summary, tool, time
    worker.log             the worker's diagnostic log; past 5 MiB it moves to worker.log.1 (replacing the previous one)
    launch-<n>.exit.json   how launch n's worker process ended, written by its pane wrapper
```

The default `<state-dir>` is `<workspace>/.pirex`. When a run is created in a git work tree and the state directory is inside it, Pirex adds the directory, anchored at the repository root (for example `/.pirex/`), to the repository's `info/exclude`, shared by linked worktrees. It skips this when git already ignores the directory or the line is already there, and it never edits `.gitignore`. Each agent runtime also keeps its own copy of the conversation: Codex under `~/.codex`, Claude Code under `~/.claude`, and an ACP agent wherever it keeps sessions.

### Record validation

Pirex validates run, session, child, result and inbox records against the schemas in `src/domain.ts`.
Older records may include an integer `version` field. Reading a record leaves the file unchanged.

## Guarantees

### One driver per conversation

Each conversation has one driving process at a time, guarded by a lock file: `parent.lock`, or a child's `worker.lock`. The lock is a SQLite file held under `BEGIN EXCLUSIVE` for as long as the holder lives, so the kernel releases it when the process exits or is killed. A second `run`, `resume`, `attach` or `worker` on a held lock exits with code 3 and names the holder.

### Worker launches

Each pane runs a supervisor for its direct children. It records every launch in `child.json` before asking Rex to place it, and changes the launch history only while holding the child's lock.

- **Placement.** A launch is recorded as `pending`, with its label (`pirex <childId>` or `pirex <childId> #<n>`), before `rex run`. If the parent dies before saving the block ID, the next supervisor finds the block by its label and adopts it. If no such block exists, the launch is ended as `unconfirmed`.
- **Liveness.** Rex launches `pirex worker` directly (no shell wrapper), so exiting a worker closes its Rex pane cleanly and Rex attributes the pane and its OSC 0 terminal title to Pirex rather than a shell. Each worker writes `launch-<n>.exit.json` on exit; the supervisor uses `result.json`, the worker lock, `launch-<n>.exit.json`, and Rex's pane process state (for forced kills such as SIGKILL or a pane that never starts within 60 s).
- **Fencing.** Each worker is started with `--launch <n>`. Once it holds the lock, it checks `child.json` and exits with code 5 if its launch was ended or superseded.

### Interruption

- **Parent stopped** (Ctrl-C, SIGTERM, SIGKILL, or terminal closed):
  - Children keep working in their panes and record their results.
  - `pirex resume` or `pirex attach` reopens the parent's agent session and delivers what's waiting.
  - A parent cut off mid-turn is told it was restarted and continues.
  - By contrast, leaving an interactive parent explicitly (`/exit`, `/quit`, or Ctrl-D on empty input) stops active and idle subagents and closes their Pirex-owned worker panes, while preserving transcripts and unrelated shells.
- **Worker killed, or its pane closed:**
  - The agent process ends with it.
  - The supervisor sees that the worker is missing and relaunches it, up to `--max-worker-launches` launches.
  - The new worker reopens the same agent session (Codex `thread/resume`, Claude `resume`, ACP `session/load`).
  - Its pane shows the history so far.
  - If the earlier worker had sent the task but the work never ended, the new worker tells the agent it was restarted mid-task, asks it to check the workspace, and has it finish the task. The result is then marked `interrupted: true`, and the parent's message warns that changes may be partial.
  - If the work had already ended (the transcript has its outcome), that outcome is recorded and nothing runs again.
  - After the last allowed launch, the parent is told the child's worker is missing.
- **Lines typed in a child pane** stay in that conversation. Use `send_message` to send a message to another pane.

### Message and result delivery

Pirex publishes each message atomically as an immutable record. The recipient's driver reads its inbox in timestamp order and records delivery after the runtime accepts the prompt. Delivery is at least once. A crash after acceptance and before the marker is written may cause a repeat on reopen.

A worker writes `result.json` when the delegated task ends. The supervisor posts one result message per child, including when the worker is missing. The direct delegator records `delivered.json` after sending the result to its agent. A run settles when the parent is idle, all direct child results and parent inbox messages have been delivered, and open children have finished turns prompted by the parent's messages. Messages waiting in closed child panes remain queued for attach.

### Workspace sharing and Git worktrees

By default, agents of a run share one workspace directory (and nested children inherit their parent child's workspace). Pass `worktree: true` to `delegate` to create an isolated Git worktree for that child under `<runDir>/children/<childId>/worktree` on branch `pirex/<childId>` from `HEAD`, preserving any relative subdirectory inside the repository. The checkout has to finish within the 30-second limit on a `pirex_execute` program; one that does not is stopped and removed. When a worktree child finishes, its delivery message reports the worktree path, branch, base commit, commits ahead, and uncommitted-change count for review or merging. `pirex prune` removes a pruned run's child worktrees while preserving unmerged branches (`git branch -d`). Pirex's own state lives under `<workspace>/.pirex` unless you set `--state-dir`.

## Testing

- `test/tui/commands.test.ts` checks the slash-command table behind `/help`, the parser and the suggestions, the fuzzy scorer's ranking, and argument and path completion.
- `test/child-model.test.ts` checks MCP permissions, validation, queued and immediate switches, handoff and closed workers.
- `test/lineage.test.ts` checks tree navigation, focus, reopening, stale panes and shutdown races. It also verifies that switching threads leaves children running.
- `test/autoclose.test.ts` checks delivery and idle conditions, pending work and drafts, model switches, pane ownership and reopening. It verifies that the supervisor leaves a completed worker closed.
- `test/handoff.test.ts` checks the provider handoff. It covers selection order, the token and byte budgets, output truncation, naming omitted items, the transition policy and the delta strategy. It also switches a pane between two fake ACP providers: the history goes once, a switch-back carries only the delta, a switch chosen mid-turn waits for the turn to end, and `--fresh` sends nothing.
- `test/tui/layout.test.ts` checks speaker selection, child delivery parsing, palette choices and signed OSC 7577 commands.
- `test/review.test.ts` checks staged and unstaged changes in a temporary Git repository and local transcript search.
- `test/hunk/launch.test.ts` and `test/tui/diff.test.ts` check focused Rex Hunk launches (`--watch`, `--staged`, `--extension`, `PIREX_REVIEW_DIR`), Git fallback when unavailable, review prompt routing and busy queueing without disrupting the composer, cleanup on UI exit and launch failure, and `/resume` isolation.
- `test/limits.test.ts` checks the account windows reported by Claude and Codex.
- `test/agents.test.ts` drives each runtime for real, and checks attachments on the wire:
  - ACP: the SDK-built fake agent (`test/fixtures/fake-acp-agent.ts`), covering a task with tool activity, input queued while busy, and interrupts. On the wire: the blocks the agent received, with full and with baseline prompt capabilities; an image queued with a steer; and images the agent sends back, stored and recorded.
  - Codex: the installed Codex app-server against a local stand-in for the Responses API (`test/fixtures/fake-responses-server.ts`), with a throwaway `CODEX_HOME`. It covers turns and reopening a thread. On the wire: the `input_image` and text Codex sent upstream, and an image sent with a steer.
  - Claude: the installed Claude Code, through the Agent SDK, against a local stand-in for the Messages API (`test/fixtures/fake-messages-server.ts`), with a throwaway `CLAUDE_CONFIG_DIR` and a dummy key. On the wire: the image and document blocks Claude Code sent upstream, and an image sent with a mid-turn steer. It also checks that the Read tool's image comes back as that tool's media.
  - Claude, live: with `PIREX_LIVE=1`, your Claude Code login, covering a turn with a steer sent mid-turn.
  - Handoff: a pane moves from the fake ACP agent to Codex, which runs against the fake Responses API. Pirex restarts before the next prompt. The handoff reaches Codex exactly once, and the next turn does not repeat it.
- `test/attachments.test.ts` covers the boundaries: type sniffing, header sizes, the stored copies, size limits, non-regular files, unsafe names, and pasted paths.
- `test/tui/index.test.ts` runs the interface in OpenTUI's headless renderer and checks pictures cell by cell: half-block glyphs, their truecolor, and aspect-correct sizes. It covers approval questions answered or withdrawn, slash-command suggestions (ranking, highlights, keyboard navigation, Tab and Enter, Esc, and leaving history recall, the model picker and approvals alone), composer chips and their removal, Ctrl-V and pasted paths, pictures in the transcript (sent, from the agent, from a tool), reopening, and resizing.
- `test/approvals.test.ts` covers approval escalation: each question settled once (answered, or withdrawn when its work ends), `approval.json` and its events following the pending questions, stale files, the supervisor's notes, and `pirex inspect`.
- `test/cli.test.ts` covers the entry point: large output reaching a slow reader whole, and the `agents` and `list` commands. `doctor` runs against stand-in `rex`, `codex` and `claude` scripts: everything in place (with the fake ACP agent), a missing `rex`, an unreachable Rex server, ACP agents that exit, hang or are missing, and sign-in failures that fail only for the default agent.
- `test/doctor.test.ts` checks version parsing, tested ranges and the text report.
- `test/prune.test.ts` covers run-state hygiene. `prune` deletes old finished runs. It keeps recent, unfinished and cut-off runs, and runs whose parent or worker lock another process holds. `--dry-run` changes nothing. The test also covers the command line, the `info/exclude` entry (added exactly once, in subdirectories, custom state dirs and linked worktrees, skipped when already ignored or outside the repository) and log rotation.
- `test/lock.test.ts` checks the writer locks across processes: a held lock is seen and refused, survives a garbage collection in its holder, and is released by the kernel when the holder is killed with SIGKILL.
- `test/acceptance.ts` runs serially under Bun’s test runner via `bun run acceptance`. It uses the fake ACP agent as parent and children, real Rex panes, and keystrokes typed into them:
  - model selection, switching providers with the handoff line, and returning to a saved session after reattaching, which receives only the delta
  - two children working in parallel
  - steering a working child from its pane
  - a worker killed mid-task, relaunched, and continuing on the same session
  - `/exit` refused while the parent waits, then cancellation
  - a parent killed while a child works, then resumed
  - an unknown agent refused
  - the interactive parent in a pane
  - attachments in panes: `/attach`, Ctrl-V and Backspace in the parent's composer; the task's picture and file passed on to a child; the child's pictures delivered back. Pictures are checked as truecolor half-blocks in `rex capture --format vt`; `pirex attach` reopens with them
  - `pirex run --attach`, a refused missing attachment, and a working child steered with an attachment from its pane
  - under `--access supervised`, a child's approval request in the parent's header, `/status` and the child's Rex program status, cleared once the child's pane answers it
