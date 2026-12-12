# Plan: chat layout "E · edge bars" for Pirex's terminal UI

This plan is complete on its own. It assumes the code at `6ca80ad` ("Preview and send image attachments in Pirex
conversations"). Read `src/tui.ts`, `src/images.ts`, `src/conversation.ts`, `src/domain.ts` (the transcript schema) and
`test/tui.test.ts` before starting. Design reference (optional, not needed to implement):
https://claude.ai/artifact/5bkHYyxjryz3V7PCkjKFLR#artboard-Edges

## Goal

Turn the transcript into a messaging-app layout that still looks like a terminal:

- **Your messages are on the right**, right-aligned, with a thin magenta bar on the right edge and a small gap on the
  left (the *gutter*). **Agents are on the left**, with a thin coloured bar on the left edge and the same gap on the
  right.
- Consecutive entries from the same speaker form one **group** with one header line (`claude 15:02`, `15:02 you`).
- **Images stay inline** in the group that sent them, and each one **folds** to a one-line chip and back (click, a key,
  or a command). Every attachment gets a **number** (`#1`, `#2`, …) in its pane.
- The **tray above the input** holds only the attachments waiting to be sent with your next message. Each has a small
  thumbnail with a `×` on its top-right cell that removes it.
- No boxes around messages, no filled bubbles, one font size: everything is drawn with text cells.

## Target screen

At 100 columns (`▕` and `▏` are the bars; `▀▄` stands for a half-block picture):

```text
pirex  claude · opus-5-5  ~/src/app                                       ◐ 1 working ✓ 1 done
────────────────────────────────────────────────────────────────────────────────────────────────────
                                                                                         15:02 you ▕
                            Make the signup form match this mockup. Keep the existing validation. ▕
                                               ▣ #1 signup-v2.png  ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄ ▕
                                       1280×800 · 212 KB · pasted  ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄ ▕
                                                [a]ttach  [z] fold  ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄ ▕

▏ claude 15:02
▏ Checking the running form first.
▏ ⚙ browser.screenshot localhost:3000/signup
▏   [▣ #2 screenshot.png · 1440×900 ▸]
▏ The button is half-width and the fields sit 8px left of the card. Handing the restyle to Codex.
▏ ⚙ delegate {"task":"Restyle SignupForm to match the mockup"}
▏ ✓ delegate started c1

▏ c1 codex · 15:06
▏ finished · task: Restyle SignupForm to match the mockup
▏ Done. Matches the mockup within 2px. Hover state untouched.
▏ ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄  ▣ #3 after.png
▏ ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄  1440×900 · 98 KB · from c1
▏ ▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄▀▄  [a]ttach  [z] fold

attached  ▀▄▀▄▀▄▀▄▀×  #4 hover.png                                    Ctrl-V paste · /attach #N
          ▀▄▀▄▀▄▀▄▀▄  pasted · 1440×900                              ⌫ or click × removes
◇ idle  Enter send · Alt-↑ select an image · /help                                    img: blocks
╭─ message ──────────────────────────────────────────────────────────────────────────────────────────╮
│ › yes, and match the hover state▌                                                                │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
```

## Decisions already made (do not revisit)

1. Edge bars, not boxes or bubbles. No background fills except the `×` cell and the selected-image highlight.
2. One message *group* per run of consecutive entries from the same speaker. A blank row separates groups.
3. Images are inline and foldable. The tray holds pending attachments only.
4. Fold state is not persisted. On every open (and on replay) the defaults below apply.
5. Attachment numbers are shown in the UI only. They are not sent to agents.
6. The header becomes one line plus a rule. The details it showed move to `/status` (they are already there or are
   added there).

## Speakers, sides and colours

Use the existing `COLORS` in `src/tui.ts`. Change `COLORS.dim` from `#737aa2` to `#8a92bd` so dim text passes 4.5:1
contrast on the terminal background `#1a1b26`, and add `COLORS.bg = "#1a1b26"` for the `×` cell and selection.

| Speaker | Entries | Side | Bar colour | Header |
| --- | --- | --- | --- | --- |
| `you` | `user`; `task` in the **parent** pane; `steer` | right | magenta | `HH:MM you`. A steer group's header is `HH:MM you · steer`, with `· steer` in yellow |
| `parent` | `task` in a **child** pane (`ChatOptions.taskLabel` is set) | left | blue | `parent HH:MM` |
| `child` (one per child id) | `pirex` entries that are child deliveries (see "Child deliveries") | left | green | `<childId> <agent> · HH:MM` |
| `pirex` | other `pirex` entries (restart and continuation prompts) | left | blue | `pirex HH:MM` |
| `agent` | `message`, `reasoning`, `tool`, `tool-done`, tool output, `media`, approval questions | left | cyan | `<agent label> HH:MM` |
| system (no group) | `notice`, a failed `idle`, `ui.note()`, `ui.line()`, the `── reopened ──` separator | full width | none | none |

- `HH:MM` is the entry's `at` in local time, 24-hour, zero-padded. For live tool output (which has no entry), use the
  group's existing header.
- The agent label is `conversation.session.agent` up to its first `:` (`claude:claude-haiku-5-5` → `claude`).
- A group starts when the speaker differs from the current group's speaker, after any system line, and after the
  `── reopened ──` separator. Otherwise the entry joins the current group, and its header is not repeated.
- `busy` entries and `idle` entries with status `completed` (or no status) draw nothing. The status line shows
  working or idle. Remove today's `◇ idle` transcript line.
- A failed `idle` (any other status) is a system line: `✗ work <status>: <text>` in red, as today.

## Geometry

- **Gutter**: `gutter(width) = width >= 100 ? 12 : width >= 60 ? 6 : 2`, where `width` is the transcript's inner width
  (renderer width minus the scroll box padding). Recompute on resize and apply it to every group (store groups in a
  list and set `marginLeft`/`marginRight` again).
- **Agent-side group**: a `BoxRenderable` with `flexDirection: "column"`, `border: ["left"]`,
  `customBorderChars` whose `vertical` is `▏` (U+258F), `borderColor` = the speaker colour, `paddingLeft: 1`,
  `marginRight: gutter`, `marginTop: 1` (not for the first group in the log). Text children use `wrapMode: "word"`.
- **Your group**: the same, but `border: ["right"]` with `vertical` `▕` (U+2595), `paddingRight: 1`,
  `marginLeft: gutter`, `alignItems: "flex-end"`, and every `TextRenderable` inside with `textAlign: "right"`.
  Wrapped lines are right-aligned (ragged left).
- `BorderCharacters` needs every key. Fill the unused keys with the same glyph. Check in a test that the bar glyph is
  drawn on every row of a group and that nothing is drawn on the other sides.
- **System lines**: plain `TextRenderable`s added straight to the log, as `line()` does today, with no bar or margin.

## Entry rendering inside a group

| Entry | Line(s) |
| --- | --- |
| `task`/`user`/`steer`/`pirex` text | The text as is, one `TextRenderable`. No `you ▸` or `task ▸` label (the header says who) |
| `message` | The text, no `● ` prefix |
| `reasoning` | `∴ <text clipped to 300>` faint italic |
| `tool` | `⚙ ` yellow, the name bold, ` <detail clipped to 400>` dim |
| `tool-done` | `✓ `/`✗ ` green/red, the tool name and detail dim (as today, without the leading indent) |
| tool output | `│ <line clipped to 400>` faint, at most 12 lines then `│ …` (keep the existing counters). Add it to the group that holds the tool's `tool` line: keep a `Map<toolId, Group>` |
| `media` | No label line (drop "the agent sent:" and "the tool returned:"). Its attachments are drawn as below; with a tool id, indent the picture or chip by 2 cells |
| approval question | `? ` yellow bold, `allow <title>` yellow, `  (<detail>)` dim, in the agent group |
| attachments of any entry | One attachment view each (next section), after the entry's text |

## Attachment numbers

- Number attachments of every kind (images and files) in the order they first appear in the pane: replayed entries,
  then recorded entries, then live ones. Keep a `Map<string, number>` keyed by `sha256 + "\0" + name`. An attachment
  that appears again (for example sent again with `/attach #N`) keeps its first number.
- Pending attachments in the tray show the number they will get: the next free numbers, in tray order. Re-render the
  tray when a new transcript attachment takes a number, so the tray's numbers stay correct.
- Caption name line: `▣ #<n> <name>` for images (`▣` and `#<n>` cyan) and `▤ #<n> <name>` for files (`▤` blue).

## Inline attachment views (transcript)

Extend `AttachmentView` in `src/images.ts`, or wrap it in a new `TranscriptAttachment` renderable in a new file
`src/tui-attachments.ts` (preferred: it keeps `images.ts` about images).

**Expanded** (pictures only) is a row:

- Agent side: the picture, two spaces, then a caption column. Your side: the caption column, two spaces, then the
  picture. Align both to the bottom (`alignItems: "flex-end"`).
- Caption column, three lines:
  1. `▣ #<n> <name>`
  2. `<W>×<H> · <size> · <origin>` dim. Origin: `pasted` (source `clipboard` or `paste`), `from tool` (a `media`
     entry with an id), `from agent` (a `media` entry without one), `from <childId>` (an attachment of a child
     delivery), otherwise the file's base name from `source` (or nothing).
  3. Two clickable texts, `[a]ttach` and `[z] fold`, dim, two spaces apart. Each is its own `TextRenderable` with
     `onMouseDown`.
- Picture size: `fitCells(width, height, maxCols, maxRows, cellAspect(ctx))` with `maxRows = 8` and
  `maxCols = min(40, groupInnerWidth - 26)`. When `groupInnerWidth - 26 < 12`, put the caption under the picture
  instead (column layout) and use `maxCols = min(40, groupInnerWidth)`. Refit on resize (the existing `refit`).
- A click on the picture folds it.

**Folded** is one cyan line: `[▣ #<n> <name> · <W>×<H> ▸]`. A click on it expands it.

**Files** (kind `file`, or an image that cannot be decoded) always show as one line and cannot be folded:
`▤ #<n> <name> · <mime> · <size>`, plus `(no preview: <reason>)` faint for an undecodable image.

**Defaults** (on open and on replay): attachments of `media` entries with a tool id start folded. All others start
expanded.

Implement folding by toggling `visible` on the expanded row and the folded line, so no renderables are rebuilt. Keep
every view in the ordered list `#views` (it already exists) so commands and keys can address them by number.

## Pending tray (composer)

Replace today's bordered chips (`#renderTray`).

- The tray is one row, shown only when something is pending: the label `attached` dim, two spaces, then one item per
  pending attachment (two spaces apart), then a spacer (`flexGrow: 1`), then a dim hint of two right-aligned lines:
  `Ctrl-V paste · /attach #N` and `⌫ or click × removes`. When the items do not fit, wrap (`flexWrap: "wrap"`, as
  today).
- Image item: a thumbnail of at most 10×3 cells (set `CHIP_IMAGE` to `{ cols: 10, rows: 3 }`), then two spaces and a
  two-line caption: `#<n> <name>` (name clipped to 22 with `displaySafe`) and `<origin> · <W>×<H>` dim.
- `×` on the thumbnail: a one-cell `TextRenderable` with `position: "absolute"`, `top: 0`, `right: 0`, `zIndex: 1`,
  content `×` in red on `COLORS.bg`, inside a `BoxRenderable` (`position: "relative"`) that wraps the thumbnail.
  `onMouseDown` on it removes that attachment (`detach(index)`). With `imageProtocol()` other than `blocks`, terminal
  graphics may paint over text, so place the `×` in the cell just right of the thumbnail's top row instead (wrapper
  width = thumbnail cols + 1).
- File item (or undecodable image): `▤ #<n> <name> ×` on one line, where the `×` is the clickable cell.
- Keep the existing ways to remove: `/detach [N|all]`, Backspace on an empty input, and now a click on `×`. Clicking
  elsewhere on an item does nothing.
- Remove the `+ N attachments (⌫ removes)` suffix from the input box title. The tray already shows this.

## Header and status line

- **Header**: replace the bordered multi-line header with one line and a rule under it.
  - Change `ChatOptions.header` to `header: { left: readonly Span[]; right?: () => readonly Span[] }`, and add
    `details?: readonly (readonly Span[])[]`.
  - Left: `pirex` bold blue, two spaces, `<agent label> · <model>` (no ` · <model>` when unknown), two spaces, the
    workspace dim with the home directory shown as `~`. Right: `right()`, re-evaluated in `refresh()` and every 2
    seconds (a `setInterval`, `unref()`ed, cleared in `close()`). Lay out as a row Box with a `flexGrow: 1` spacer.
    When the line is too long, clip the left part (`wrapMode: "none"`).
  - Under it, a full-width row of `─` in faint.
  - `/status` first prints the `details` lines, then what it prints today.
- **Call sites**:
  - `src/parent.ts`: left as above. Right: from `listChildren(runDir)`, `◐ <n> working` yellow if any child has no
    result, `✓ <n> done` green, `✗ <n> failed` red. Omit zero counts and show nothing when there are no children.
    Details: today's header lines (run id, agent and children agent and access, workspace, rex session).
  - `src/worker.ts`: left as above, with the child's agent. Right: `child <childId> · launch <n>` dim. Details:
    today's header lines (child, agent, parent run, workspace, task).
- **Status line** (`refresh()`): `● working` yellow or `◇ idle` faint, two spaces, then a dim hint:
  - normal: `Enter send · Alt-↑ select an image · /help`
  - while busy and native steering: `Enter steers · Alt-↑ select an image · /help`
  - in image-select mode: `#<n> selected · ↑↓ move · z fold · a attach · Esc back`

  On the right: `img: <imageProtocol()>` dim. Keep the input box title logic (approve, steer or queued, message)
  except for the attachment suffix.

## Keyboard, mouse and commands

- **Image-select mode**: Alt-↑ (`key.meta && key.name === "up"`) in the input enters it when the transcript holds at
  least one attachment view, and selects the newest. In this mode, handle keys before the input does
  (`preventDefault`):
  - ↑ and ↓ move to the previous and next view (clamped). After each move, `scrollChildIntoView` the selection.
  - `z` or Space toggles fold. `a` adds the selection to the tray, as `/attach #N` does.
  - Esc or Enter leaves the mode. Any other printable key leaves the mode and is typed into the input as usual.

  Show the selection by drawing the caption's name line (or the folded line) as blue background with `COLORS.bg`
  text. Leaving the mode clears it.
- **Mouse**: a click on a picture or `[z] fold` folds it. A click on a folded line expands it. `[a]ttach` adds it to
  the tray. A click on a tray `×` removes it.
- **New commands** (add to `HELP`):
  - `/fold [N|all]` folds attachment N, or all of them (no argument: all). `/unfold [N|all]` expands, the same way.
    Unknown N: `no attachment #N` in yellow.
  - `/attach #N` adds attachment N from the transcript to the tray. It reuses the stored `Attachment` record (no
    re-import) and goes through `#addPending`, so the duplicate and limit checks apply. `/attach` keeps taking paths.
    An argument starting with `#` followed by digits is a number, and anything else is a path.
- Ctrl-V, paste, `/paste`, `/detach` and Backspace keep working as today.

## Child deliveries

A child's result reaches the parent as a `pirex` entry whose text is built by `deliveryText()` in `src/parent.ts`
(`[Pirex] Child <id> (<agent>), task: <summary>` then status lines, then `Its final message:` and the answer).

1. Add optional `from: opt(str())` and `agent: opt(str())` to `TranscriptEntrySchema` in `src/domain.ts` (the schema
   is open, so older readers keep working). Let `Conversation.send(text, kind, attachments, meta?: { from?: string;
   agent?: string })` record them. In `ChildSupervisor.#supervise` pass `{ from: childId, agent }`.
2. Add and export `parseDelivery(text): { childId; agent; summary; status; answer } | undefined` in `src/parent.ts`,
   which reverses `deliveryText()`. Use it in the UI for `pirex` entries. With `from` set, or when the text parses, the
   speaker is that child. Group body:
   - a dim line `<status> · task: <summary>`, where status is `finished`, `ended <status> (<reason>)` or
     `worker missing: <reason>`, plus the interrupted warning in yellow when present
   - the answer as plain text (or `(no final message)` faint)
   - the attachments, with origin `from <childId>`

   Older transcripts without `from` therefore still show as the child.
3. A `pirex` entry that does not parse keeps the `pirex` speaker and shows its text as is.

## Code layout

- `src/tui-layout.ts` (new, pure, no OpenTUI imports, unit-tested): `gutter(width)`, `clock(at)` (`HH:MM` local),
  `speakerOf(entry, ctx)`, `agentLabel(ref)`, `attachmentKey(attachment)`, `originOf(attachment, entry)`, and
  `foldedByDefault(entry)`.
- `src/tui-groups.ts` (new): `MessageGroup` (the bar box, its header, `add(renderable)`, `setGutter(n)`) and
  `TranscriptView`. `TranscriptView` owns the log's groups, the current group, the number map, the views list and the
  `toolId → group` map. Its methods: `entry(entry)`, `system(spans)`, `toolOutput(id, line)`, `relayout(width)`,
  `fold(n, folded)`, `select(n)`.
- `src/tui-attachments.ts` (new): the expanded and folded transcript view, and the tray item.
- `src/tui.ts`: `ChatUI` keeps input, commands, approvals, tray and status. It delegates the transcript to
  `TranscriptView`. Remove `entryLines` once nothing uses it. Keep `span`, `styled`, `COLORS` and `attachmentCaption`
  exported if tests import them.

## Tests (`test/tui.test.ts`, headless renderer)

Keep the existing helpers (`open`, `frame`, `picture`, `cells`). Update every assertion on the old layout (`you ▸`,
`╭─ 1 ─`, `─ ✕ ─╯`, `+ 2 attachments (⌫ removes)`, `the agent sent:`, `│ the tool returned:`, the 64×16 transcript
picture and the 16×4 chip picture). Add:

1. **Sides and bars** (width 100): after a user line and an agent reply, every row of your group has `▕` in the last
   transcript column and no `▏`, and your text ends at that column minus 2. Every row of the agent group has `▏` in
   column 0 (plus the log's padding). Your text starts at or after the gutter (12), and agent text stays within width
   minus 12.
2. **Gutter by width**: the same at widths 80 (gutter 6) and 50 (gutter 2). Resizing from 100 to 50 moves the bars and
   refits the pictures.
3. **Grouping**: two agent messages in a row make one group with one `claude HH:MM` header, matching
   `/claude \d\d:\d\d/` once. A user line between them makes three groups with blank rows between them. No `◇ idle`
   line appears. A failed turn shows `✗ work failed`.
4. **Numbers and inline pictures**: `/attach shot.png` then a send shows `▣ #1 shot.png` and a picture of at most
   40×8 cells, aspect kept (`fitCells(64, 32, 40, 8)` = 16×8; add it to the `fitCells` test). An agent `media` image
   is `#2` and expanded. A tool `media` image is `#3`, folded, showing `[▣ #3 …▸]`, and no picture is drawn for it.
5. **Folding**: a `mockMouse.click` on the folded line expands it (a picture appears). A click on the picture folds
   it again. `/fold all` leaves no pictures, `/unfold 2` brings back exactly one, and `/fold 9` says
   `no attachment #9`.
6. **Tray**: `/attach a.png notes.md` shows `attached`, a thumbnail of at most 10×3 cells, `#1 a.png`, and
   `▤ #2 notes.md ×`. The `×` cell sits at the thumbnail's top-right cell, red. A click on it removes `a.png`
   (`ui.pending.length === 1`). Backspace on an empty input removes the last item. The input box title is ` message `.
7. **`/attach #N`**: after an agent sends an image (`#1`), `/attach #1` puts the same `Attachment` in the tray (same
   `path` and `sha256`, and the attachments directory gains no new file). Sending it shows `#1` again in your group,
   not a new number.
8. **Image-select mode**: Alt-↑ selects the newest view (the status line says `#<n> selected`). ↑ selects the one
   before. `z` folds it, `a` adds it to the tray, and Esc returns (the status line hint is back). Typing a letter in
   the mode leaves it and the letter is in the input.
9. **Child delivery**: in a conversation, `conversation.send(deliveryText(...), "pirex", [img], { from: "c-1", agent:
   "codex" })` shows a green-bar group headed `c-1 codex · HH:MM`, the line `finished · task: …`, and the answer. A
   legacy entry without `from` (written straight to the transcript and replayed) shows the same.
   `parseDelivery(deliveryText(x)) ` round-trips for done, failed with reason, interrupted and `worker_missing`.
10. **Header**: the first row starts with `pirex  fake` and the second row is all `─`. A `right()` that returns
    `✓ 1 done` appears at the row's end. `/status` prints the `details` lines.
11. **`tui-layout.ts` unit tests**: `gutter`, `clock` (with a fixed `at`, comparing with `new Date(at)` formatted
    locally), `agentLabel`, `speakerOf` for every kind (parent and child pane), and `foldedByDefault`.

## Acceptance (`test/acceptance.ts`)

Update the screen assertions that match the old layout:

- line 180 `task \(from parent\) ▸ create` → the child pane shows a `parent HH:MM` header and the task text `create`
- line 182 `● done: create` → `done: create` inside an agent group
- line 327 `pirex ▸ \[Pirex\] Child c-` → a `c-… <agent> · HH:MM` group header
- line 328 `● parent saw: done: create zeta` → `parent saw: done: create zeta`
- lines 422 and 423 `▣ tool-image\.png · 8×4` and `▣ agent-image\.png · 8×4` → `▣ #\d+ tool-image\.png` and
  `▣ #\d+ agent-image\.png`, with `8×4` on the next caption line (or folded: `[▣ #\d+ tool-image\.png · 8×4 ▸]`)
- line 437 `● the agent sent:` → the child's agent group header followed by an image caption
- line 464 → as for lines 422 and 423

Run `npm run acceptance` and fix any other assertion that the new layout breaks. Keep each assertion's intent.

## Docs

- `README.md`: rewrite the description of the transcript (around line 115) and the "Attachments and images" section
  for groups, sides, numbers, folding, the tray's `×`, `/fold`, `/unfold`, `/attach #N` and Alt-↑.
- `HELP` in `src/tui.ts`: add `/fold`, `/unfold`, `/attach #N` and `Alt-↑  select an image (↑↓ move, z fold, a attach,
  Esc back)`.
- Update the comment block at the top of `src/tui.ts` (layout, keyboard, attachments).

## Order of work

1. Add `tui-layout.ts` and its unit tests.
2. Change the schema (`from`, `agent`), `Conversation.send` meta, `parseDelivery` and its test, and pass the metadata
   in `ChildSupervisor`.
3. Add `MessageGroup` and `TranscriptView` and switch `ChatUI` to them, with text entries only. Update the existing
   tests' text assertions.
4. Add attachment numbers and the inline expanded and folded views, with mouse folding and `/fold` and `/unfold`.
5. Build the new tray with the `×`, add `/attach #N`, and remove the title suffix.
6. Make the header one line with `right()` and `details`, and update the call sites in `parent.ts` and `worker.ts`.
7. Add image-select mode and change the status line hints.
8. Update the acceptance assertions, the README and `HELP`.

After each step: `npm run typecheck` and `npm test`. At the end, also `npm run acceptance`.

## Done when

- `npm run typecheck`, `npm test` and `npm run acceptance` pass.
- Running `pirex --agent claude:claude-haiku-5-5` in a Rex pane shows the layout above at 100 columns and stays usable
  at 50. You can paste an image with Ctrl-V, see it in the tray with a `×`, remove it, send one, fold and unfold it
  with a click and with Alt-↑ then `z`, and re-attach an older image with `/attach #N`.
- No transcript content is lost compared with today: every entry kind still shows its text, tool output still
  streams, approvals still work, and reopening a conversation (`pirex attach`) shows the same groups, numbers and
  default folds.

## Out of scope

- Remembering fold state across reopenings.
- Sending `#N` references to agents or rewriting typed `#N` into attachments.
- Drawing the `×` over kitty or sixel graphics (it goes beside the thumbnail there).
- Changes to the agent adapters, the attachment limits, or how images are decoded.
