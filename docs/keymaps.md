# Mode-based keymaps for Pirex

The keymaps borrow Emacs's major modes, minor modes and prefix maps. The current UI state already tells us which modes apply, so derive them on each event and avoid a second focus state machine.

## Who owns a key?

Today the keypress listener in [index.tsx](../src/tui/index.tsx) and its navigation helpers decide priority. Preserve that order in a pure activeMaps(context) function. Use one major mode for the focused surface and ordered minor maps for temporary interactions. A picker owns even unbound keys, including search text.

```mermaid
flowchart TD
    K[OpenTUI keypress] --> P{Picker active?}
    P -->|Yes| X[Model, thread, lineage, usage or transcript picker]
    X --> Y[Picker action or picker input fallback]
    P -->|No| S{Transcript selected?}
    S -->|Yes| T[Selected item map then transcript map]
    S -->|No| M[Suggestions → questions → transcript entry → history]
    T -->|Release selection and continue| C[Composer and shared commands]
    M -->|No match| C
    C -->|No match| O[Original event reaches OpenTUI]
```

Stop at the first handled key. Keep approval restrictions as guards on the relevant bindings. Preserve explicit fallthrough, including Enter when a suggestion declines to accept an argument. Typing with a transcript item selected clears selection and passes the original key onward once. Skip history and suggestions on this path, as today.

## One lookup for dispatch and help

- Keep both the physical stroke and the movement alias from [keys.ts](../src/tui/keys.ts). Ctrl-K can enter transcript selection where plain Up would recall history. Let bindings opt into movement aliases. Preserve the original event for native editing.
- Give commands stable IDs, concise labels and handlers. Bind a stroke to a command ID or a named prefix map. Allow pure context predicates on bindings. For example, Backspace can detach the last attachment before it can edit a queued steer. Make guards mutually exclusive or declare explicit priority.
- Resolve active maps in priority order. A higher command shadows a lower prefix and vice versa. Merge matching prefix maps in priority order. Reject ambiguous entries within a map in tests.
- Expose resolve(context, path, stroke) and continuations(context, path). Enumerate candidate strokes and resolve each through the same rules. Only dispatch executes actions or calls preventDefault. Move conditions that affect hints into pure predicates before exposing a map to help.

## Prefix behavior

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Pending: Prefix consumed
    Pending --> Pending: Nested prefix
    Pending --> Visible: Hint delay elapsed
    Visible --> Pending: Nested prefix
    Pending --> Idle: Command, cancel, invalid key or focus change
    Visible --> Idle: Command, cancel, invalid key or focus change
```

Store the path and owning mode identity. Reset on mode changes, blur, session switch or teardown. Recheck guards on every stroke. Escape or Ctrl-G cancels a pending sequence. Consume an invalid continuation and briefly show the undefined sequence. Never replay it into the draft. Clear pending state before running a command. The hint delay only controls visibility. Fast sequences work without waiting.

C-x means Ctrl-X.

```text
C-x
 ├─ m   Choose model
 ├─ l   Show lineage
 ├─ p   Pick transcript item
 └─ t   Threads
     ├─ n   New thread
     └─ r   Resume thread
```

The which-key picker renders this above the composer after 350 ms without taking focus. After C-x t it shows just n and r. Cancel stale timers when the path changes. The view needs only the path and resolved labels.

The transcript picker consumes the prefix. Press C-x p or run `/pick`, type to filter the list and use ↑ / ↓ to preview matches as the transcript updates. Enter keeps the selected item and Escape restores the previous view. The composer retains its draft.

## Implementation

[bindings.ts](../src/tui/bindings.ts) defines the active maps and commands. OpenTUI resolves strokes and enumerates continuations. [index.tsx](../src/tui/index.tsx) runs actions and owns prefix state. The model picker and which-key share [picker-list.tsx](../src/tui/picker-list.tsx).

## Picker layout

The command list before and after entering the Threads prefix looks like this.

```text
C-x                                                          4/4
  m   Choose model           Change the active model
  l   Show lineage           Browse related agents
  p   Pick transcript item   Search and preview the transcript
> t   Threads                + 2 commands

C-x t  Threads                                               1/2
> n   New thread             Start a conversation
  r   Resume thread          Open a saved conversation
```

Reuse the model picker's row rendering, selection marker, scrolling and keyboard footer by extracting a shared list component. Follow [Vertico](https://github.com/minad/vertico) with one candidate per line and a position count. Align key, command and annotation columns using terminal cell widths across the full candidate set. Hide annotations first in narrow panes.

While a prefix is pending, bound keys take priority. Otherwise Up and Down move the highlight, Enter selects and Escape cancels. Keep the draft visible and unchanged. Both direct keys and picker selection use the same resolver.

## Stacked pickers

When a popup interrupts which-key, its own picker appears above the command list. Only the top picker receives input. Dismissing it restores the prefix and highlighted command. For example, opening the model picker from a visible C-x list and pressing Escape returns to that list.

An approval starts with a blank reply, even if the draft contains `y`. Type or click `y` or `n`, then press Enter. Arrow keys cannot supply an answer. Queued approvals keep focus until the last one settles.
