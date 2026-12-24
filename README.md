# Pirex

Pirex is an agent orchestrator built on Rex. It gives you one terminal interface for official coding CLIs like Codex, Claude Code, OpenCode and Antigravity. Each harness uses its own sign-in and settings.

Ask Claude Code to implement a feature while Codex writes the tests. Each agent works in a live Rex pane. You can step into either conversation, switch providers without summarizing the work yourself, and review the diff with the agent that wrote it.

[Get started](#get-started) · [Delegate work](#delegate-work-in-rex) · [Switch models](#switch-models-across-providers) · [Math and images](#attachments-and-images) · [Hunk](#review-diffs-with-hunk) · [OSC 7577](#resume-with-osc-7577) · [Reference](docs/reference.md)

## Get started

### Dependencies

- **Rex** — start the server and put `rex` on your `PATH`.
- **One signed-in coding CLI** — install `codex`, `claude`, `agy` or `opencode` v2, or [register an ACP agent](docs/reference.md#agents). Install each CLI you want to switch between.
- **[Bun](https://bun.sh) 1.4.5 or later** — only to build and run Pirex from source.
- **For interactive diff review:** install [Hunk](https://github.com/modem-dev/hunk). Without it, `/diff` shows the Git diff.

### Install with Homebrew

On macOS or Linux, install the prebuilt binary:

```sh
brew install --cask rex-app   # Rex (macOS 15 or later)
brew install hunk             # optional, for /diff review
brew tap dingyuchen/pirex https://github.com/dingyuchen/pirex
brew install dingyuchen/pirex/pirex
pirex doctor
```

`brew upgrade pirex` picks up new releases.

### Install on Windows

Pirex runs natively on Windows x64, in panes of a Rex server on the same computer. Install [Git for Windows](https://git-scm.com/download/win) and [Bun](https://bun.sh), then in PowerShell:

```powershell
git clone https://github.com/dingyuchen/pirex.git
cd pirex
bun install
bun run link:windows
pirex doctor
```

`bun run link:windows` writes `pirex.cmd` to Bun's `bin` directory, because the launcher `bun link` makes doesn't work for Pirex on Windows. Run it again if you move Bun or the checkout. `bun run build` compiles a standalone `dist\pirex.exe` you can put on your `PATH` instead.

### Install from source

On macOS or Linux:


```sh
git clone https://github.com/dingyuchen/pirex.git
cd pirex
bun install
bun link
pirex doctor
```

`pirex doctor` checks the Rex connection and your agent setup. From your project directory, start a conversation:

```sh
pirex
```

Pirex defaults to **full access**. To approve actions as you go, run `pirex --access supervised` and answer **y** or **n** in the pane that asks. If you haven’t selected a model, Pirex tries `codex`, `claude`, `agy`, then `opencode`.

## Delegate work in Rex

```sh
pirex --agent claude:claude-opus-5-5 --child-agent codex --attach signup.png \
  "Match this mockup. Delegate the browser tests to Codex while you edit the form."
```

Each delegated task opens in its own Rex tab without taking focus. Agents share your workspace by default. For parallel edits to the same files, ask the lead agent to give each worker a separate [Git worktree](docs/reference.md#code-mode).

- **Steer a worker.** Open its pane and send a correction or screenshot. **Enter** queues a message while the agent works. **Ctrl+Enter** interrupts and sends the queue with your draft.
- **Inspect the result.** Replies and screenshots return to the lead agent automatically. Expand a result to read it, or click a tool group to inspect individual calls and their output.
- **Return to a conversation.** Idle worker panes close after delivery. Use `/lineage` to jump to a live pane or reopen a finished task.

## Switch models across providers

Open `/model` to search across configured providers and adjust reasoning effort. Or type `/model codex` to switch directly. If an agent is working, the change takes effect when its turn ends.

**Pirex hands off the transcript without a model-generated summary.** Switch from Claude Code to Codex and Codex gets the conversation history with your next message. Switch back and Claude Code resumes its own session with just the entries it missed.

Click the handoff in the transcript to see exactly what was sent. The [handoff](docs/reference.md#provider-handoff) includes messages, tool calls, output excerpts, changed paths and errors. It lists attachments and excludes private reasoning. Long histories can omit entries to fit the default 16,000-token budget. Use `/model claude --fresh` to skip the handoff.

## Attachments and images

**Read equations alongside the explanation.** Pirex renders inline math and display equations in Rex. Click a display equation to toggle between the rendered expression and its LaTeX source.

![Toggling the Bellman optimality equation between rendered math and LaTeX in Pirex](docs/media/equations.gif)

**See local images in the conversation.** Ask an agent to show a screenshot from a failing browser test, a plot it just generated, or a photo. Agents can embed workspace images in Markdown or use the [display tool](docs/reference.md#inline-display) to return an image with a caption.

![Pirex displaying a local photo of an orange cat beneath the tool calls, with a link to open it at full resolution](docs/media/inline-image.png)

Paste a screenshot with **Ctrl+V**, drag in a file, or type `/attach design.png`. Use **Alt+P** and **Alt+N** to select an image, **Enter** to open it at full resolution, **z** to fold it, or **a** to reuse an attachment. [Image formats and controls](docs/reference.md#attachments-and-images)

## Review diffs with Hunk

Run `/diff` in the conversation you want to review, or `/diff --staged` for staged changes. [Hunk](https://github.com/modem-dev/hunk) opens beside the agent in a Rex split, or in a floating pane on smaller screens.

Press **c** to comment on a change, **Ctrl+S** to save, then **Ctrl+Enter** to send your comments to the agent that opened the review. Leave Hunk open to read the agent’s replies inline. [Review controls](docs/reference.md#interactive-diff-review-with-hunk)

## Resume with OSC 7577

If your terminal closes unexpectedly, Rex can reopen each pane at the conversation you left. Pirex uses [OSC 7577](https://control-codes.page/proposals/osc-7577/) to report a signed resume command for each parent and worker pane. Switching threads with `/resume` updates the command. Exiting normally with `/exit` or **Ctrl+D** clears it.

<details>
<summary>Configure Rex to trust the resume command</summary>

**Automatic launch in Rex requires a matching trust rule.** Rex 1.0.1 and 1.0.2-preview.2 both ship without a Pirex rule. Inspect the pane from another terminal with `rex block call -s SESSION -b BLOCK program_resume_records`. Look for `chosen: true` and `trusted: true`. If you see `no_rule`, you can opt in for a trusted workspace in Rex’s `init.lua` with a rule like this one.

```lua
rex.set("resume.trust.pirex", {
  dir = "/absolute/workspace",
  command = { "/absolute/path/to/pirex", "attach", rex.match.under("/absolute/workspace/.pirex/runs") },
})
```

Use the exact command prefix through `"attach"` from the pane’s record. Pirex reports the absolute path of the `pirex` on your `PATH` when it is the running installation, such as `~/.bun/bin/pirex` expanded. Otherwise it reports the full command. For a source install, that is the absolute Bun path, Bun flags and `bin/pirex.ts` path. On Windows, a source install always reports the full command. Set `dir` to the reported `cwd` and the matcher to the trusted runs directory (`<state-dir>/runs` with `--state-dir`). A child needs a separate rule with `"--child"` and its exact child ID after the matcher. Only trust commands and run files you control. Run `rex config check`, then `rex config reload` and verify the record again.

</details>

Use `/resume` to browse saved threads in the current workspace, or attach from the shell:

```sh
pirex list signup
pirex inspect "$run" --json
pirex attach "$run"
pirex attach "$run" --child "$child"
```

Children can finish while the parent is closed. Reattaching delivers pending results. Pirex keeps transcripts, attachments and results in `.pirex/` by default. Run `pirex prune --dry-run` to preview which finished runs are eligible for removal.

## Command reference

<details>
<summary>Commands and keyboard shortcuts</summary>

| In any pane | What you get |
| --- | --- |
| `/` | Suggestions above the composer, fuzzy-matched as you type (`/chg` finds `/changes`). ↑ / ↓ or Ctrl-p / Ctrl-n move, Tab completes, Enter runs the highlighted command, Esc closes. Arguments complete too: `/diff --staged`, attachment numbers and `/attach` file paths |
| `@` | Picker above the composer for project files and available delegate providers/models (including `/effort` thinking levels when a model supports them), fuzzy-matched as you type anywhere in a prompt. [fff](https://github.com/dmtrKovalenko/fff) ranks the files and tolerates typos. ↑ / ↓ move, Tab or Enter inserts `@path`, `@provider:model` or `@provider:model/effort`, Esc closes |
| `/model` | Search models across providers. Add `--fresh` to switch provider without a handoff |
| `/new` or `/clear` | Start a fresh session and clear scrollback |
| `/resume [SEARCH]` | Pick a saved thread of this workspace, most recent first, and continue it in this pane. Type to search, ↑ / ↓ to move, Enter to open, Esc to stay |
| `/lineage` | Open a filetree picker of this run's parent and all current and previously opened subagents (current instance selected). ↑ / ↓ move, ← / → fold, Enter jumps focus to a live Rex pane or reopens a closed instance, Esc closes |
| `/fold [all\|attachments\|tools\|work]` | Collapse everything by default. `/fold work` also closes nested tools. `/fold tools` leaves work logs open. |
| `/unfold [all\|attachments\|tools\|work]` | Expand everything by default. `/unfold tools` also opens work logs. `/unfold work` leaves tool details as they are. |
| `/changes` | Current Git branch, changed paths and untracked files |
| `/diff [--staged]` or `/hunk [--staged]` | Open [Hunk](https://github.com/modem-dev/hunk) in a focused Rex split or, when space is tight, a floating pane (press **Ctrl+Enter** in Hunk to send saved review comments to this pane; falls back to colour-coded Git diff, up to 200 lines, when unavailable) |
| `/pick` or Ctrl-X p | Search the transcript. Use ↑ / ↓ to preview matches and → / ← to expand or collapse Tools. Press Enter to select an item, then **z** to fold or unfold it. Esc cancels the search. |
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

</details>

## Use Pirex in scripts

```sh
pirex run --agent codex --attach failure.png "Fix the failing browser test"
printf 'Review the staged changes for regressions.' | pirex run --task-file - --json
pirex resume "$run" --json
pirex cancel "$run" --child "$child"
```

Batch runs send progress to stderr and the final answer or JSON result to stdout. The parent waits for delegated results before returning.

See the [reference](docs/reference.md) for access policies, agent configuration, recovery guarantees, exit codes and the test suite. To check a checkout, run `bun run typecheck`, `bun run test` and `bun run acceptance`.

## Acknowledgments

Thanks to the teams behind [T3 Code](https://github.com/pingdotgg/t3code), [OpenTUI](https://github.com/anomalyco/opentui), and [fff](https://github.com/dmtrKovalenko/fff).
