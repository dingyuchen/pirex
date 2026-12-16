# Pirex

**Run Codex, Claude Code, OpenCode and ACP agents side by side in your terminal.** Give one agent a task, watch it delegate work into live Rex panes, and steer any conversation while it runs. Answers and screenshots come back to the parent automatically.

```sh
pirex --agent claude:claude-opus-5-5 --child-agent codex --attach signup.png \
  "Match this mockup. Delegate the browser tests to Codex while you edit the form."
```

```text
pirex  claude · claude-opus-5-5  ~/app                   ✓ 1 done  5h 16%  7d 72%
─────────────────────────────────────────────────────────────────────────────────
                                                                     09:41 you ▕
                                     Keep the focus ring visible on dark mode. ▕
                                         ▣ #1 signup.png  ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄ ▕
                          1280×800 · 212 KB · signup.png  ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ▕
                                      [a]ttach  [z] fold  ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ▕

 ▏ claude 09:41
 ▏ I’ll check the form in both themes while Codex runs the keyboard tests.
 ▏ ▸ ✓ 7 tool calls

 ▏ c-3a891d7b21 codex · 09:43
 ▏ ▾ ✓ finished · Check tab order and keyboard submission · 1 line · ▣ 1
 ▏   task: Check tab order and keyboard submission
 ▏   All six browser tests passed. Here’s the focus state on the submit button.
 ▏   [▣ #2 focus.png · 1280×800 ▸]

 ◇ idle  Enter send · Alt-n/p select · /help                          img: kitty
╭─ message ─────────────────────────────────────────────────────────────────────╮
│ /attach #2                                                                    │
╰───────────────────────────────────────────────────────────────────────────────╯
```

[Get started](#get-started) · [Harnesses](#one-interface-official-harnesses) · [Inline images](#attachments-and-images) · [OSC 7577](#resume-with-osc-7577) · [Reference](docs/reference.md)

## Get started

You need a running Rex server and one signed-in coding agent. See [Dependencies](#dependencies). Without an explicit agent or saved model, Pirex picks the first CLI it finds in this order — `codex`, `claude`, `agy`, `opencode`. Pirex uses the credentials and settings of each harness.

Download `pirex` for macOS or Linux (arm64 or x64) from the [releases](https://github.com/dingyuchen/pirex/releases). It is a single binary with nothing else to install:

```sh
tar -xzf pirex-darwin-arm64.tar.gz
mv pirex-darwin-arm64/pirex ~/.local/bin/
pirex doctor
```

The binary runs Claude Code through the `claude` on your path (or `PIREX_CLAUDE_BIN`). To run from source instead, use [Bun](https://bun.sh) 1.4.5+:

```sh
git clone https://github.com/dingyuchen/pirex.git
cd pirex
bun install
bun link
pirex doctor
```

`pirex doctor` checks the runtime, the Rex server, your Codex and Claude Code versions and sign-ins, and every registered ACP agent, and prints a one-line fix for anything missing.

From the project you want to edit, run `pirex --access supervised`. Answer approval requests with **y** or **n** in the pane that asked. When a child asks, the parent's header shows `⚠ <child> needs approval` and Rex marks the child's tab. Plain `pirex` defaults to **full access**, which lets agents act without asking. All panes in a run share the workspace, so give parallel workers separate files or tasks.

## One interface, official harnesses

The same composer, tool output, approval prompts, attachments and keyboard controls work across agents. Choose a harness with `--agent` and a default for delegated tasks with `--child-agent`. Append `:MODEL` to either name to select a model.

| Harness | What Pirex runs |
| --- | --- |
| Codex | The official `codex app-server` over JSON-RPC |
| Claude Code | The [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview) with your Claude Code login |
| OpenCode | The [OpenCode v2 client](https://opencode.ai/docs/build/client) with a shared Pirex service and a session per pane |
| [Agent Client Protocol](https://agentclientprotocol.com) | A registered ACP command |

Across all harnesses, **Enter** sends when idle. While the agent works, **Enter** queues your message and attachments above the composer. Each time the agent finishes a turn, Pirex sends the oldest queued message. **Ctrl+Enter** interrupts the active turn and sends all queued messages in order, followed by your current draft, as one prompt. This works even with an empty composer.

Press **Backspace** with an empty composer and tray to pull the newest queued message back for editing. **`/cancel`** clears the queue and stops the work.

```sh
pirex --agent codex --child-agent claude
pirex --agent opencode --child-agent codex
pirex agents add gemini -- gemini --experimental-acp
pirex --agent gemini
```

Each pane gets [Code Mode](docs/reference.md#code-mode) through Codex’s native `exec` tool or `pirex_execute` on other adapters. An agent can delegate several tasks in one program and pass `worktree: true` to isolate each child on a dedicated branch. Each child opens in an unfocused Rex tab running `pirex worker` directly, so you can keep typing in the parent. Jump into a child pane to correct an assumption or send another screenshot. Once the parent receives a result, the child's original pane closes when idle. Unsent drafts, open pickers and pending messages delay closure. Reopen a saved conversation with `/lineage` or `pirex attach`. Reopened panes and panes where you start a follow-up stay open for further conversation.

### Switch models from the conversation

Type **`/model`** and press Enter, or type `/mo` and press Tab to open the model list directly. Models appear under provider headings. Search by model or provider (for example, `agy opus`), move with ↑ / ↓ or Ctrl-P / Ctrl-N, and adjust effort with ← / → or Ctrl-B / Ctrl-F when available. In the search field, Ctrl-K deletes to the end of the line. Press Enter or click a row to select it. Esc cancels.

New runs remember the last model and effort you selected in a parent pane. `--agent` and `PIREX_AGENT` take precedence.

```text
Switch Model  2/4
  Search: ▏
          ────────────────────
Claude Code
  Default (recommended)    (current)
> Opus 5.5
  Sonnet 5.5
Antigravity (agy)
  Claude Opus 5.5

  Effort  ◀     ●───────────●──────────●──────────○    ▶
             default      low      medium      high

Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Close
```

Use `/model codex` to go straight to a provider or `/model claude:opus` to pick a specific model. The selection persists when you reopen the pane. Models from the same provider share a session.

To start over in the same pane, type **`/new`** or **`/clear`** with no arguments. Wait until the pane and its delegated tasks are idle. In a parent pane, Pirex starts a fresh run with the current provider, model and effort in the live Rex session while preserving the previous run in `/resume`. In a child pane, it opens a fresh session in place without a handoff and preserves the saved transcript. When it succeeds, a divider marks the new context and the attachment tray empties.

**Switching provider hands off the conversation**, so a mid-task switch, for example when one account hits its usage limit, keeps the work so far. Each provider keeps its own native session. A provider that has never seen the conversation gets its history with your next message. A provider you switch back to resumes its session and gets only what it missed. The history comes from Pirex's own transcript. It includes messages, tool calls with their results and output tail, file changes as paths, and errors. Reasoning is left out, attachments are listed rather than re-sent, and the handoff fits a 16,000-token budget. The transcript shows `⇄ handed off from codex · 23 items · 2 omitted`. Click it to see the exact text that was sent.

- `/model claude --fresh` switches without a handoff.
- A switch never interrupts a turn. If you choose one while the pane is working, it applies when the turn ends. In an idle parent with outstanding delegated tasks, it applies before the next message, which may be a child result.

## Review work as it happens

Pirex uses your **terminal theme**, including the default foreground, background and ANSI palette. Your messages sit on the right. Agents, parent instructions and child results have distinct bars on the left. Consecutive messages share a timestamped header. The transcript scrolls without a visible scrollbar.

**Seven tool calls take one line.** Click `▸ ✓ 7 tool calls` to see all seven rows. Click any call to inspect its arguments, live output and result. Click the count on the left to fold the group again. Running and failed calls are counted in the summary. A message or inline display starts a fresh section.

**Child results arrive folded too.** Each takes one row under the child's header, such as `▸ ✓ finished · fix the signup test · 12 lines · ▣ 1`, with a warning mark (`⚠`) when the worker was interrupted and a count of the images it sent back. Click a row, or select it from the composer with Alt-p / Alt-n and press **z** or Space, to read the task, full status, warning, final message and pictures; do it again to fold it. Each result keeps the state you chose while new messages, tool calls, `/tools` and resizes come and go. `/unfold N` on one of its pictures opens it too. Folding only changes the view: the parent model and the saved transcript get the whole result, and `/find` searches it.

Replies and child reports render **Markdown** in your terminal colours. Headings, lists, quotes, tables, links and code blocks keep their structure. Local Markdown images (`![alt](path)` or `file://`) inside the workspace render inline as ephemeral previews (up to 8 per message, use the link below to open or **z** to fold; remote, missing or rejected references fall back to `[image: alt]`), without persisting copies or adding attachments. Use **Alt-n** and **Alt-p** to focus links and inline images in transcript order. The full destination appears only while a link has focus. Press **Enter** to open the selected link, image, or Mermaid diagram or **Esc** to return to the composer. Your prompts and command output stay literal.

The header shows child progress and the percentage used in each account window when the harness reports it. Run `/usage` for a fresh check of remaining quota and reset times across Codex, Claude Code and Antigravity. These are the latest provider reports, so they can include work outside Pirex. When an account hits its usage limit, the agent waits for the reset (`◷ waiting for usage reset · resumes 14:05`) and then carries on by itself, even across restarts; temporary provider errors are retried. Use `/continue` to retry now or `/model` to continue immediately on another model. See [failures and usage limits](docs/reference.md#failures-and-usage-limits).

| In any pane | What you get |
| --- | --- |
| `/` | Suggestions above the composer, fuzzy-matched as you type (`/chg` finds `/changes`). ↑ / ↓ or Ctrl-p / Ctrl-n move, Tab completes, Enter runs the highlighted command, Esc closes. Arguments complete too: `/tools` levels, `/diff --staged`, attachment numbers and `/attach` file paths |
| `@` | Picker above the composer for project files and available delegate providers/models (including `/effort` thinking levels when a model supports them), fuzzy-matched as you type anywhere in a prompt. ↑ / ↓ move, Tab or Enter inserts `@path`, `@provider:model` or `@provider:model/effort`, Esc closes |
| `/model` | Search models across providers. Add `--fresh` to switch provider without a handoff |
| `/new` or `/clear` | Start a fresh session and clear scrollback |
| `/resume [SEARCH]` | Pick a saved thread of this workspace, most recent first, and continue it in this pane. Type to search, ↑ / ↓ to move, Enter to open, Esc to stay |
| `/lineage` | Open a filetree picker of this run's parent and all current and previously opened subagents (current instance selected). ↑ / ↓ move, ← / → fold, Enter jumps focus to a live Rex pane or reopens a closed instance, Esc closes |
| `/tools` | Toggle all details. Use `/tools collapse` for summaries, `/tools list` for individual calls or `/tools expand` for full details |
| `/changes` | Current Git branch, changed paths and untracked files |
| `/diff [--staged]` or `/hunk [--staged]` | Open [Hunk](https://github.com/modem-dev/hunk) in a focused Rex split or, when space is tight, a floating pane (press **Ctrl+Enter** in Hunk to send saved review comments to this pane; falls back to colour-coded Git diff, up to 200 lines, when unavailable) |
| `/pick` or Ctrl-X p | Search transcript items as you type. Use ↑ / ↓ to preview each match and → / ← to expand or collapse Tools. Enter keeps the selection and Esc returns to where you started. |
| `/find TEXT` | The latest 20 matches across messages, tool names and attachment names |
| ↑ / ↓ | Recall your previous prompts, including after reopening a run |
| PageUp / PageDown or mouse wheel | Scroll back through the transcript |
| `/usage` | Query remaining account quotas and reset times across providers |
| `/status` | Run, workspace, session and child details: children started and working against the run’s limits, and approvals children wait on |
| `/cancel` | During a usage wait, disable auto-resume. Repeat to stop the task and close its child pane. Otherwise clear queued steers and interrupt work. |
| `/continue` | Carry on now instead of waiting for a usage reset or a retry. |
| Ctrl-X | Show available shortcuts after 350 ms. Type **m** for models, **l** for lineage, **p** to pick a transcript item, **t n** for a new thread or **t r** to resume. Use ↑ / ↓ and Enter to select, or Esc / Ctrl-G to cancel. |
| Ctrl-C | Clear the input |
| `/exit` (or `/quit`), or Ctrl-D on empty input | Leave the conversation and stop this instance's subagents (closing their Pirex worker panes while preserving unrelated shells). In a child pane, finish or cancel a pending delegated task first |
| `/help` | See the commands and shortcuts |

`/changes`, `/find` and the Git fallback for `/diff` run locally and stay out of the model conversation. When `/diff` opens Hunk, pressing **Ctrl+Enter** in Hunk routes a prompt to the pane that opened it so the agent replies inline to your comments (queued until idle if busy).

## Attachments and images

> Run the browser tests and show me a screenshot of the first failure with a short explanation.

The agent can put the screenshot and a Markdown caption directly in the conversation with the **`display` tool**. The image appears directly below the caption without a filename or attachment controls, stays visible when you collapse tool calls and comes back when you reopen the pane. Parent and child agents both have this tool. [See how display works](docs/reference.md#inline-display).

Paste a screenshot with **Ctrl-V** or `/paste`, drag in files, or type `/attach "design draft.png" notes.md`. The tray shows thumbnails and names before you send. Attached images appear as atomic pills in the composer (Left/Right skip over a pill; Backspace/Delete removes the pill and detaches the image). For file chips, click **×** or press Backspace on empty input; `/detach 2`, `/detach #2`, and `/detach all` work for any attachment.

Press Enter to send with or without a message. **Pictures appear inline** beside their dimensions, size and origin. Tool images start folded. Images you send and pictures delivered by agents start expanded.

| Action | Mouse | Keyboard or command |
| --- | --- | --- |
| Select a link, picture, file or child result | | Alt-p selects the newest item and Alt-n the oldest. Repeating either shortcut wraps around at the ends. j / k (or ↓ / ↑) then step through them; Esc returns to the composer. Pictures in a folded child result are skipped until you open it |
| Open a picture or Mermaid diagram | Click **↗ Open full resolution** below the image | **Enter** on the selected image |
| Fold or expand | Click **[z] fold** or the folded line | **z** or Space, `/fold 2`, `/unfold 2` |
| Reuse an attachment | Click **[a]ttach** | **a** or `/attach #2` |
| Fold or expand everything | | `/fold all` or `/unfold all` |
| Return to typing | | Esc, Enter or start typing |

On Rex mobile, tap **↗ Open full resolution** to open the image on your device. The terminal link points to the local image file or a temporary full-resolution PNG for a Mermaid diagram.

Numbers stay stable within a pane. Reattaching uses the saved copy even after the original file changes. Reopening restores the pictures and resets folds to their defaults. The numbers are local controls and never become part of the agent prompt.

**Kitty graphics** draw the thumbnail strip and inline images in Rex. The status line shows the active protocol. Other terminals use automatic detection, with a half-block fallback. Override the choice with `PIREX_IMAGE_PROTOCOL=kitty`, `sixel`, `auto` or `blocks`. See [formats, limits and clipboard support](docs/reference.md#attachments-and-images).

## Resume with OSC 7577

Interactive parent and child panes publish a signed [OSC 7577 program resume report](https://control-codes.page/proposals/osc-7577/) when the terminal supplies a token. Each pane reports its conversation on open and on terminal focus. A committed `/resume` switch replaces the target immediately. Terminal loss preserves the report for restart. Leaving normally with `/exit` or Ctrl-D clears it.

**Automatic launch in Rex requires a matching trust rule.** Rex 1.0.1 and 1.0.2-preview.2 both ship without a Pirex rule. Inspect the pane from another terminal with `rex block call -s SESSION -b BLOCK program_resume_records`. Look for `chosen: true` and `trusted: true`. If you see `no_rule`, you can opt in for a trusted workspace in Rex’s `init.lua` with a rule like this one.

```lua
rex.set("resume.trust.pirex", {
  dir = "/absolute/workspace",
  command = { "/absolute/path/to/pirex", "attach", rex.match.under("/absolute/workspace/.pirex/runs") },
})
```

Use the exact command prefix through `"attach"` from the pane’s record. The example shows a compiled binary. For a source install, include the absolute Bun path, Bun flags and `bin/pirex.ts` path exactly as reported. Set `dir` to the reported `cwd` and the matcher to the trusted runs directory (`<state-dir>/runs` with `--state-dir`). A child needs a separate rule with `"--child"` and its exact child ID after the matcher. Only trust commands and run files you control. Run `rex config check`, then `rex config reload` and verify the record again.

You can also pick up a conversation by hand. Use a run ID from `pirex list` or the path to a run directory.

```sh
pirex list signup
pirex inspect "$run" --json
pirex attach "$run"
pirex attach "$run" --child "$child"
```

Children can finish while the parent is closed. Reattaching delivers pending results. If a worker dies mid-task, the parent can relaunch it and flag partial edits for review. Run history, attachments and results live under `.pirex/` by default. In a git repository, the first run adds that directory to `.git/info/exclude` unless git already ignores it; Pirex never edits your `.gitignore`. Old runs stay until you prune them:

```sh
pirex prune --dry-run            # what would go: finished runs last active over 30 days ago
pirex prune --older-than 7d      # delete finished runs idle for a week, with their attachments and logs
```

`prune` deletes only runs whose parent recorded a result and whose children were all delivered, and never a run another Pirex process has open.

## Use Pirex in scripts

```sh
pirex run --agent codex --attach failure.png "Fix the failing browser test"
printf 'Review the staged changes for regressions.' | pirex run --task-file - --json
pirex resume "$run" --json
pirex cancel "$run" --child "$child"
```

Batch runs send progress to stderr and the final answer or JSON result to stdout. The parent waits for delegated results before returning.

See the [reference](docs/reference.md) for access policies, agent configuration, recovery guarantees, exit codes and the test suite. To check a checkout, run `bun run typecheck`, `bun run test` and `bun run acceptance`.

## Dependencies

- **Rex** needs to be running, with the `rex` CLI on your path.
- **Bun 1.4.5 or later** is required when running Pirex from source. [Bun](https://bun.sh)
- **At least one signed-in coding agent harness** is required. Install the CLI for each harness you plan to use.
  - **Codex** panes [share one app-server automatically](docs/reference.md#sharing-a-codex-server). Put `codex` on your path or set `PIREX_CODEX_BIN`.
  - **Claude Code** uses `claude` on your path or the executable set by `PIREX_CLAUDE_BIN`.
  - **OpenCode** uses `opencode` v2.5.1 on your path or `PIREX_OPENCODE_BIN`. Run `opencode models` to find a model ID, then use `pirex --agent opencode:provider/model` or choose one with `/model opencode`.
  - **Antigravity (AGY)** uses ACP. Install `agy`, put it on your path, and sign in. Pirex automatically discovers it and launches `agy acp` when Antigravity is selected.
  - **Other ACP agents** need a registered launch command. See [Harnesses](#one-interface-official-harnesses).

## Acknowledgments

Thanks to the teams behind [T3 Code](https://github.com/pingdotgg/t3code), [OpenTUI](https://github.com/anomalyco/opentui), and [Pi Durable](https://github.com/earendil-works/website/blob/main/posts/pi-durable.md).
