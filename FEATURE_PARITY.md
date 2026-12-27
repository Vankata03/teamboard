# OpenBoard — Feature Parity Matrix

Features are listed vertically, platforms horizontally: **macOS** (SwiftUI app in
`mac/Sources/OpenBoard/`), **Windows** (WinUI 3 app in `windows/src/OpenBoard.App/` +
`windows/src/OpenBoard.Core/`), **Linux** (GTK 4 app in `linux/src/`), and **Tauri** (the cross-platform app in `app/` that
replaces all three; Phase 1 of `docs/architecture/PLAN.md`, so this column is its checklist). A shared Rust
core (`core/`) sits underneath all three.

The native apps left the tree on 2026-12-25, when the Tauri column had a ✅ in every row where macOS has one.
Their columns, the paths and the bridge details below describe commit `009612f`, the last one named in
`docs/legacy/NATIVE-APPS.md`. The Tauri column was checked end to end on Windows; on macOS and Linux only that
the installed app starts and draws the store.

## How to read this matrix

- ✅ — implemented in that platform's GUI
- ◐ — implemented with a divergence or limitation (stated in the cell)
- ❌ — no GUI surface; annotated `CLI` when the core CLI/MCP binary still provides it
- Cells judge the **GUI**. "The bridge exposes it" is not counted as present — the
  shared-core analysis found several capabilities that every bridge can call but a
  given GUI never does (e.g. cycles, item links on macOS/Linux).

Method: derived from source (all Swift files in `mac/Sources/OpenBoard/`, all C# under
`windows/src/`, all Rust under `linux/src/`, plus `core/src/store.rs`, `core/src/ffi.rs`,
`core/src/agent.rs`, `core/src/connector/`), 2026-12-12, then re-audited cell by cell
against the code the same day. `windows/PARITY.md` was treated as untrusted and checked
against the code — corrections are in Appendix B. There are no TODO/stub implementations
in any app; every ❌ below is an absent feature, not a broken one.

## Summary

Counts generated mechanically from the tables below (120 feature rows; a cell's first
symbol decides it, so "❌ GUI · ✅ CLI" counts as ❌).

| Platform | ✅ Full | ◐ Partial | ❌ Missing in GUI | Rows |
|---|---|---|---|---|
| macOS | 96 | 11 | 13 | 120 |
| Windows | 77 | 25 | 18 | 120 |
| Linux | 28 | 49 | 43 | 120 |
| Tauri | 107 | 7 | 7 | 121 |

Headline gaps:

- **macOS** is the most complete native GUI (the only one of the three with connector management,
  commit details, read-only outside-link chips), but like Linux it has **no internal task links in the
  GUI** — Windows has them fully, and the core/UniFFI bridge exposes them unused.
- **Windows** matches macOS on everyday features but is capped by its bridge and wrapper:
  `core/src/ffi.rs` has no `set_project_repository` or `resolve_commit`, and no connector hub (only UniFFI and the Tauri app reach it); the
  C# wrapper (`ProjectStore.cs`) skips 10 more dispatched methods (including
  `save_project_settings`, the only FFI path that can set a repository) — so no connectors
  UI, no outside links, no commit/repository UI, no history restore in the GUI.
- **Linux** has a solid core GUI but the longest missing list (no swimlanes, connectors,
  links, commits, syntax highlighting, menu bar, settings search, edit sheet, launch
  failure screen). Its single binary delegates all arguments to the core CLI, so it is
  **CLI-complete** despite the GUI gaps.
- **Cycles are missing in all three GUIs and in the CLI/MCP**: the core store has full CRUD
  (reachable only through UniFFI/FFI, called by no GUI); cycle data round-trips through
  export/import/sync untouched. The sync feed (`changes`/`apply`/`batch`) is CLI-only on
  every platform, by design.

## 1. Window & navigation

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Single main window, custom chrome | ✅ hidden titlebar, traffic lights over sidebar | ✅ tall titlebar with menu bar and search button | ◐ hidden titlebar; only the sidebar top drags the window (own colored window-control dots, hidden with the sidebar) | ✅ macOS: overlay title bar with a hidden title and the window buttons over the sidebar (built in CI, not yet looked at on a Mac). Windows and Linux keep the OS title bar on purpose: the menu bar lives there |
| Sidebar resize by dragging its edge | ✅ 210–320pt, persisted | ✅ 210–320pt, persisted on release | ❌ fixed 240px minimum, no handle | ✅ 210–320px, kept between launches |
| Hide/show sidebar | ✅ ⌘S, animated | ✅ Ctrl+S, animated | ✅ Ctrl+S, not animated; below 1100px it also hides while a task is open | ✅ Ctrl+S (⌘S on macOS) and buttons, not animated |
| Peek sidebar from the left edge when hidden | ✅ 6pt strip, 350ms grace | ✅ 8pt strip, closes as the pointer leaves (no grace) | ❌ | ✅ 6px strip, 350ms grace, setting; stays open while a menu or form opened from it is open |
| Page frame (rounded card inset around the page) | ✅ width/corner/full-screen options | ✅ same options, Ctrl+Alt+F | ◐ fixed card (12px corners, 8px inset, none on the left beside the sidebar), always on; no options or shortcut | ✅ width 2–16, corners 0–20, keep or hide in full screen; Ctrl+Alt+F (⌥⌘F), View menu |
| Window size/position persisted | ✅ frame autosaved by name | ✅ bounds incl. maximized, 800×560 min | ❌ no persistence in code | ✅ window-state plugin (size, position, maximized); not for test windows |
| Launch failure screen + error surfacing | ✅ "Can't Open Your Data" + error alert | ✅ failure window + closable InfoBar | ◐ no failure screen: a store that won't open prints to stderr and quits; AlertDialog on failed actions | ✅ "Can't open your data" with the reason and the file, Try again, Show in folder, and the other workspaces to open; inline error banner |
| One-open-at-a-time overlay rule | ✅ 15 presentation cases, mutually exclusive | ✅ Presentation enum, mutually exclusive | ◐ modal dialogs independent; no central arbitration | ✅ all sheets, dialogs, search and lists, the work item sheet included; page menus and popovers close too |
| Project dots + number-key project switching | ✅ ⌃1–9, ⌥⌘←/→, ⌘P list | ✅ Alt+1–9, Ctrl+Alt+←/→, Ctrl+P list | ◐ Alt+1–9 and dots (all shown, no 4-dot scroll window); no prev/next shortcut, no project list | ✅ Alt+1–9 (⌃ on macOS), Ctrl+Alt+←/→, dots (four show, more scroll), Ctrl+P (⌘P) list with filter and open counts; the sidebar also keeps its project rows |
| Swipe/wheel pager between projects | ✅ trackpad swipe over the sidebar, rubber-band + overscroll "+" page | ✅ horizontal wheel over the sidebar (Shift-wheel anywhere) + overscroll "+" page | ◐ sideways scroll over the sidebar steps one project; no slide, overscroll page, or theme blend | ✅ sideways swipe or wheel (Shift+wheel too) over the sidebar: slide, theme blend, rubber-band, "+" page; setting; tested with simulated wheel events, not yet on a real touchpad |
| Mouse back/forward buttons switch project | ✅ buttons 3/4 over the sidebar, while swipe switching is on | ✅ XButton1/2 anywhere in the window, always on | ❌ | ✅ over the sidebar, same setting as the swipe |
| Drag bottom-bar dots to reorder projects | ✅ system drag; target dot shows its icon (no insertion line) | ❌ (↑↓ buttons in Manage Projects only) | ❌ (menu Move left/right only) | ✅ the dragged dot and the target show their icons |

## 2. Projects

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Create project | ✅ draft page slid in past last project | ✅ draft page slid in past last project | ◐ modal form | ✅ sidebar page past the last project: name, key, icon, theme |
| Suggested/derived project key while typing | ✅ live suggestion + "Tasks show as KEY-1" preview | ◐ suggestion placeholder + live hint; key box takes 10 chars, core refuses over 5 on Create | ◐ no live suggestion; empty key derived by core at create; field capped at 5 chars | ✅ live suggestion from the core (`suggest_project_key`) as the key's placeholder, editable key, "Work items show as KEY-1" hint |
| Rename project inline | ✅ double-click title, ⌃⌘R, menu | ◐ sidebar header only (not page header) | ◐ project form only | ✅ double-click the page title, Ctrl+Alt+R (⌃⌘R on macOS), menu; another project than the open one is renamed in a dialog; checked end to end |
| One project menu everywhere | ◐ identical from title, sidebar, dots, list, menu bar; Home tiles have none | ✅ same from sidebar header, dots, Home tiles, list (page header has none) | ◐ shorter menu (no Rename, New Module, Manage Projects; adds Move left/right); page-header ⋯ and dot right-click only; Home tiles have none | ✅ same items (`projectMenuItems`) from the page header ⋯, sidebar row and Home tile right-click, Change Icon and Edit Theme included |
| Manage projects (list, reorder, archive/restore, delete) | ✅ sheet, drag reorder | ◐ ↑↓ reorder, no drag | ◐ no manage page; restore only inside Settings | ✅ drag or ↑↓, open, archive, restore, delete |
| Archive / restore project | ✅ | ✅ | ◐ restore via Settings list only | ✅ archive with confirmation; restore in Manage projects |
| Delete project with confirmation | ✅ cascading-delete warning | ✅ | ✅ | ✅ |
| Project Settings | ◐ name/key/notes/repo/icon/label renames/new label atomic on Save; label color and delete write immediately | ◐ labels write immediately; refused key does not roll them back | ◐ name/key/icon/theme only; no notes, repo, or label editing | ◐ name, key, icon, color, notes, repository, label names and colors, and a new label typed there save together or not at all; the label Add button and label delete (asks first) write at once |
| Git repository linking in GUI | ✅ path field + folder chooser | ❌ CLI (`repository` command); FFI could set it via `save_project_settings`, unwrapped in C# | ❌ CLI | ✅ path field + folder chooser in Project Settings |
| Project color as its own picker | ❌ color token assigned by rotation at creation, never editable; theme colors are separate | ◐ theme's first color becomes the project color | ❌ color token assigned by rotation at creation, never editable; theme colors are separate | ✅ eight colors in Project Settings |
| Project icon picker (emoji + symbols + clear) | ◐ search in emoji tab only; 111 SF Symbols (mostly filled) | ◐ search in emoji tab only; 19 symbols drawn from vector paths, rest mapped to Segoe glyphs (some shared) | ◐ search in emoji tab only; 111 symbols redrawn from Phosphor paths | ✅ emoji by category and the same 111 symbols drawn from Phosphor paths, each with a search by name; No icon; in Change Icon and Project Settings (Windows has no country flags in its emoji font, so they show as letters there) |
| Tabs Overview/Board/Modules/Labels with shortcuts | ✅ ⌘1–4 | ✅ Ctrl+1–4 | ◐ tabs exist, no shortcuts | ✅ Ctrl+1–4 (⌘ on macOS); List is a Board layout in the Display menu |

## 3. Board, list & lanes

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Kanban board with backlog-first column toggle | ✅ lanes 240–300pt, shrink to 240 before scrolling | ✅ width clamped 240–380 | ✅ 304px columns | ✅ backlog first; Display menu shows or hides it |
| Board cards: type/id/title/property chips | ✅ priority, ≤2 labels or "N labels", module, due, agent | ✅ same (priority as an icon in the ID row) + blocked chip (board only) | ◐ every label as its own chip (no ≤2 / "N labels" cap); labels and module only on the current project's board; no blocked chip | ✅ type, priority, ≤2 labels or "N labels", module, due (overdue in red), agent, blocked chip |
| Card density Comfortable/Compact | ✅ | ✅ | ✅ | ✅ Display menu |
| Click card selects; click title again renames inline | ✅ board; in List, double-click the title renames | ◐ board only; in List, double-click opens the edit sheet | ◐ click selects; no inline rename (panel title only) | ✅ board; in List, double-click the title renames; Enter or leaving saves, Esc cancels; checked end to end |
| Drag card between lanes / reorder in lane | ✅ live lifted overlay, glides into slot | ✅ ghost card, 185ms landing glide | ◐ GTK system drag, snapshot icon, hovered column tinted; no insertion indicator or reflow | ✅ dnd-kit; checked by the end-to-end run (`app/tests/e2e.mjs`) |
| Swimlanes None/Module/Priority/Label, collapsible | ✅ (collapse state session-only) | ✅ (collapse state in-memory) | ❌ no swimlanes | ✅ Display menu; collapse state session-only; label swimlanes use the first label |
| Swimlane drag reassigns module/priority/label | ✅ | ◐ reassigns; dropping into another cell of the same lane doesn't reorder | ❌ | ✅ one store call moves, reorders, and reassigns |
| Inline new-task field per lane | ◐ top/bottom position setting, stays open after each task; header "+" opens the New Work Item sheet when swimlanes are on | ◐ position setting, stays open after each task; no field with swimlanes on (header "+" does nothing there) | ◐ field always at the column bottom; header "+" only switches insert to top; closes after each task; no setting | ◐ top/bottom position setting (Settings › General, also for the sheet), stays open after each task; header "+" opens the New Work Item sheet when swimlanes are on; checked end to end |
| Add lane | ✅ starts In Progress | ✅ starts In Progress | ◐ only from a lane's "…" menu (backlog's included); starts To Do, change via its "Type: …" items | ✅ project menu or lane menu |
| Lane rename / retype (Counts As) / move / delete | ✅ "…" and right-click menus; delete sends tasks to the previous board lane, else next, else Backlog | ✅ same | ◐ "…" menu only (no right-click); delete sends tasks to Backlog | ✅ "…" and right-click menus; delete sends tasks to the previous board lane, else next, else Backlog, and says which |
| Empty-lane hints | ✅ "Drop tasks here" / "No matching tasks"; "Empty" in swimlane cells | ◐ plain lanes only; swimlane cells are an empty bordered box | ❌ no empty-lane hint (cards + New task row only) | ✅ "Drop work items here" / "No matching work items", in plain lanes and swimlane cells |
| List layout grouped by lane | ◐ no drag; always shows backlog, ignores swimlanes | ◐ no drag; always shows backlog, ignores swimlanes; all labels shown | ◐ no drag; always shows backlog; opening a row clears active filters | ◐ rows show id, title and the Display menu's chips; no drag; always shows backlog, ignores swimlanes; "+" per lane, ↑/↓ between rows |
| Task context menu (card and row) | ✅ rename, pin, status/priority/type/labels, copy ID, release, archive, delete | ✅ same + Open…, Add Link… | ◐ Move to lane (lands at its end), pin, release, archive, delete; no rename, copy ID, or field pickers | ✅ open, rename, edit…, copy ID, move to lane, mark done, priority, type, labels, pin, release, archive, delete |
| Delete key deletes selected task, Esc deselects | ✅ ⌫ on board and List (honours confirm setting); Esc on board and in panel | ◐ board: Delete (honours confirm setting) and Esc; no Esc in List or panel | ◐ Esc closes the panel; no Delete key | ✅ Delete or Backspace on board and List, honours the confirm setting; Esc on board and in the panel, its fields included |
| Keyboard move to prev/next lane, mark done | ✅ `[` `]` and ⌘↩ | ✅ Ctrl+`[`/`]` and Ctrl+Enter | ◐ Ctrl+`[`/`]` puts the task at the end of the lane (top on macOS/Windows); Ctrl+Enter | ✅ Ctrl+`[`/`]` (⌘ on macOS) to the top of the next lane, Ctrl+Enter to Done |
| Done lanes time window (7d/30d/all) | ✅ | ✅ | ✅ | ✅ Display menu |
| Done lanes collapse/hide (Expanded / Collapsed rail / Hidden) | ❌ | ✅ per-project setting, animated rail & List drawer, drag-to-Done drop target, Ctrl+Shift+D | ❌ | ❌ |

## 4. Task detail & creation

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Inspector panel with Details/History tabs | ✅ 330pt right-side panel, Board tab (Kanban or List) | ✅ 356px column, Board tab (Kanban or List) | ✅ 360px column beside the page | ✅ Details and History tabs beside the page |
| Expand panel to full edit sheet (⌘O) | ✅ | ✅ Ctrl+O | ❌ no expand sheet anywhere | ✅ Expand button, Ctrl+O |
| Title/notes autosave with dirty indicator | ✅ 2s pause, Return, blur, or ✓ | ✅ 2s pause, ✓ buttons, Return, blur | ◐ Return or focus-leave only (title, notes, due); no ✓, no timer | ✅ 2 s pause, Return, leaving the field, or ✓; saves only the fields that changed |
| Status/Type/Priority/Module editing in panel | ✅ status moves task to top of lane | ✅ status moves task to top of lane | ✅ status moves task to end of lane | ✅ status moves task to top of lane |
| Labels editor in panel | ✅ chips + "+" toggle menu | ✅ chips + toggle menu | ✅ checkboxes, saved when popover closes | ✅ chips + "+" menu with search; creates a label |
| Due date editing | ✅ calendar picker with Today / No Due Date in panel; quick presets in sheet | ◐ calendar + clear (✕) in panel, no Today shortcut there; presets in sheet | ◐ free-text YYYY-MM-DD entry, no calendar | ✅ calendar with Today and No due date in panel and sheet; quick presets in the sheet |
| Created/Completed timestamps in panel | ◐ Completed and Committed rows; Created only in History | ✅ Created, Updated, Completed | ◐ Created only | ◐ Created, Completed and Committed; no Updated |
| New/Edit work-item sheet | ✅ 820pt; due date presets only (no calendar) | ◐ 820–900pt; due date presets only; no commit field | ◐ 520px create-only dialog (no edit mode); no labels or commit fields; free-text due; create-then-update in two steps, always at the lane end | ✅ one sheet for create and edit, every field incl. commit; due date presets and a date field |
| "Create more" (keep entering tasks) | ✅ | ✅ | ❌ | ✅ |
| Copy task ID | ✅ panel, menus (⌥⌘C for full commit hash) | ✅ panel and card menu | ❌ no clipboard code in the GUI | ✅ panel and right-click menu |
| Delete task with optional confirmation | ✅ setting "Ask before deleting" | ✅ same setting | ◐ always confirms; no setting | ✅ setting "Ask before deleting a work item" |

## 5. Markdown notes editor

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Live Preview: caret line raw, other lines formatted | ✅ all lines formatted when unfocused | ◐ rendered preview surface when unfocused; hidden-span styling in edit mode | ✅ marks hidden off the caret line | ✅ CodeMirror; caret line raw, others formatted, all formatted when unfocused; checked end to end |
| Block/inline subset (headings, lists, quotes, rules, bold, italic, strike, code, links) | ✅ | ✅ | ◐ h4–h6 render at h3 size; no nested inline marks; `__bold__` renders as italic; only `- [x]` counts as done; rules dimmed, not drawn (`***`/`___` unsupported); list markers and `[ ]` not redrawn | ✅ headings, lists, quotes, rules (`---`, `***`, `___` drawn as a hairline), bold, italic, strike, code, links |
| Clickable checklist toggle | ❌ drawn glyphs; complete by editing text | ◐ works in preview surface only | ❌ not clickable | ✅ toggles `[ ]` and `[x]`; checked end to end |
| Clickable links | ✅ in the editor (`.link` attribute, AppKit's own link click; no custom handler) | ◐ preview surface only; http/https/mailto only | ❌ underlined but not activated | ✅ a click opens a formatted http/https/mailto link; beside it, or on the caret's line, a click places the caret; Ctrl/⌘-click and Alt+Enter open too |
| Fenced code panel + language label + copy button | ✅ one rounded panel per fence | ◐ panel + copy in preview; no panel/copy in edit mode | ❌ dimmed fences, single mono style | ✅ one rounded panel per fence, language label, copy button (copies the code without its fences); fence lines show raw on the caret line; checked end to end |
| Syntax highlighting in fences | ✅ 14 grammars, 41 fence aliases | ✅ same 14 grammars, 44 fence aliases | ❌ | ✅ the same 14 grammars and 41 fence aliases, through CodeMirror language packages loaded on first use; light and dark colors; checked end to end |
| ⌘B / ⌘I wrap selection | ✅ (⌘B bold, ⌘I italic) | ✅ Ctrl+B/I | ◐ Ctrl+B/I, toggles off when the selection includes the marks; does nothing without a selection (macOS/Windows insert an empty pair) | ✅ Ctrl+B / Ctrl+I (⌘ on macOS) |
| Editor grows with text then scrolls | ✅ between min/max heights | ◐ grows in panel; capped with scroll in sheet | ◐ panel: fills the remaining height and scrolls; new-item dialog grows uncapped | ✅ 150 to 360 in the task panel, 220 to 460 in the work item sheet (the cap gives way to 55% of a short window), then scrolls; checked end to end |

## 6. Home, overview, filters, modules, labels, pins

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Home reachable from sidebar | ◐ no Home button; ⌘0, palette, or launch setting | ✅ Home nav item | ✅ Home tab | ✅ Home row and Ctrl+0 |
| Home blocks: overdue, due this week, in progress, projects grid | ◐ blocks exist; task rows and project tiles have no context menus | ✅ rows and tiles have context menus | ◐ blocks exist; rows/tiles have no context menus | ✅ blocks, with context menus on rows and tiles |
| Overview page | ✅ stat tiles (incl. Overdue), progress, due-soon and completed cards, clickable label/module cards, Edit Project… | ◐ no stat tiles (progress card with open/in-progress captions); labels card has no per-label progress | ◐ display-only: progress + lane counts, nothing clickable | ✅ stat tiles (incl. Overdue), progress bar, due-soon and completed cards, clickable label/module progress, Edit project… |
| Filters Type/Priority/Labels/Module | ✅ | ✅ | ✅ | ✅ |
| Filter state persistence | ◐ session only; cleared on project/Home change and when a task opens from Home, search, or Overview; kept across tabs | ◐ same as macOS | ◐ session only; also cleared on every tab switch and when opening a List/Home row | ◐ session only; cleared on project or Home change and when a task opens from Home, search or Overview; kept across tabs (same as macOS) |
| Active module scope chip with clear | ✅ module chip (no label chip) | ✅ module scope chip | ✅ pill with ✕ clears it (Filters button also tinted) | ✅ module chip with ✕ |
| Display menu: card fields, backlog, density, done window | ✅ | ✅ (+ swimlanes here, not in Settings) | ✅ (+ card glass/solid; no swimlanes anywhere) | ✅ |
| Board display kept per project | ❌ one set for all projects | ✅ layout, backlog, density, swimlanes, done window, card fields, and card style per project | ❌ one set for all projects | ❌ |
| Modules tab: cards, progress, editor | ✅ name + description in one sheet | ✅ name + description in one editor | ◐ create asks name only; description via separate prompt | ✅ name + description in one dialog |
| Module delete confirmation | ❌ immediate | ❌ immediate | ✅ confirms | ✅ confirms |
| Labels tab + management (add/rename/recolor/delete) | ✅ managed in Project Settings; tab is display + "View on Board" | ✅ managed in Project Settings; tab adds progress bars | ✅ managed on Labels page | ✅ managed on the Labels tab (delete confirms); View on board filters by it |
| Pin task/module to sidebar + reorder pins | ✅ drag reorder | ✅ native drag + Move up/down | ◐ Move up/down via context menu only | ✅ drag, or Move up/down in the pin's ⋯ menu; pin from the panel, card menu, or module card |
| Foldable sidebar sections (Pinned/Modules/Labels) | ✅ remembered globally by name | ✅ remembered globally by key | ❌ sections always expanded | ✅ remembered globally by section |
| Cycles tab/page/picker/pins | ❌ | ❌ | ❌ (core store CRUD exists, no CLI either; see Appendix A) | ❌ |

## 7. Search & command palette (⌘K / Ctrl+K)

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Cross-project search: projects, tasks, modules | ✅ core-ranked; 40 tasks, ≤8 projects, ≤8 modules | ✅ core-ranked; 40 tasks, ≤8 projects, ≤8 modules | ◐ core `search`; 12 tasks, ≤8 projects, ≤8 modules; list doesn't scroll | ✅ projects, work items, modules (core search) |
| Settings reachable from palette | ✅ opens pane, scrolls, highlights row | ✅ opens pane and highlights the card | ❌ settings are not searchable | ✅ opens pane, scrolls, highlights row; a connector's own setting opens the Connectors dialog at that connector, without a highlight |
| Palette command breadth | ✅ ~28 command builders (navigation, project, tab, layout, swimlanes, task actions, connectors), expanded per project/lane; no import/export | ✅ same set minus connector and Swimlanes commands (25 builders); no import/export | ◐ 9 hardcoded commands (new item/project, home, Kanban, List, sidebar, settings, export, import), matched by title substring, no keywords | ✅ every menu bar command that applies now, plus layouts, swimlanes, Switch to…, Move to lane, Set priority; includes import and export |
| Labels as search results | ❌ (label names are match fields, not results) | ❌ | ❌ | ❌ |
| Empty-query project switcher | ✅ all projects + 2 new commands | ✅ all projects + 2 new commands | ❌ only the 9 commands; results appear on typing, above the commands | ✅ empty query lists the projects |

## 8. Links, commits, history & agent claims

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Internal links blocks/relates/evidence in GUI | ✅ Add Link sheet (⌘L), Links section, badges, open target, http evidence, remove | ✅ Add Link dialog (Ctrl+L), badges, open target, launch http evidence, remove | ❌ CLI (`link`/`unlink`) | ✅ Links section in the panel: add (blocks, blocked by, relates, evidence) with targets searched in any project, remove; a click opens the item in its project, web evidence in the browser, a path in its folder; ⌘L / Ctrl+L opens Add link for the selected item |
| Blocked chip on board (unfinished blocker) | ✅ board cards only | ✅ board cards only | ❌ | ✅ board cards only |
| Outside (connector) links shown on a task | ✅ read-only chips; click opens URL (disabled without one), copy ID/URL | ❌ | ❌ CLI (`connections`) | ✅ click opens the URL (disabled without one); right-click or ⋯ copies ID or URL |
| Outside links create/disconnect in GUI | ❌ CLI/connector only | ❌ CLI only | ❌ CLI only | ❌ |
| Commit ID set/view/unlink in GUI | ✅ field with resolve, unlink, copy full hash; Show/Hide Commit Date ⌥⌘D | ❌ C# model drops the fields; stored commits silently preserved | ❌ GUI; values preserved untouched through edits / CLI | ✅ panel and sheet field resolve a prefix; chip copies the full hash; unlink; Show/Hide Commit Date ⌥⌘D / Ctrl+Alt+D, also in Settings › General |
| Commit details (full `git show`, open on GitHub/GitNav) | ✅ local sheet + external destinations (setting), Open Commit ⌥⌘O | ❌ | ❌ | ✅ local dialog; Settings › Open commits in: OpenBoard, GitHub, or GitNav (offered on macOS only, not yet run there); Open Commit ⌥⌘O / Ctrl+Alt+O, or click the commit date; checked end to end on Windows |
| History tab per task | ✅ actor + sync outcome (applied/older/refused) | ✅ actor + relative time | ◐ field, values, timestamp; no actor, no outcome | ✅ |
| Restore a single history change in GUI | ◐ task changes (`t<seq>`) only; no project-level (`e<seq>`) | ❌ no `Seq` in C# model, no wrapper, no button | ❌ CLI (`restore-change`) | ◐ task changes (`t<seq>`) only; checked end to end |
| Archive/restore task + archived-items view | ✅ sheet per project | ✅ dialog per project | ✅ page per project (rows cannot be opened) | ✅ archive from the panel, Archived work items view with Restore |
| Delete archived task for good | ✅ always confirms (ignores the delete setting) | ✅ inline confirm | ✅ confirms | ✅ confirms |
| Agent chip / held-by display | ✅ card, row, panel (blocked highlighted on card/row) | ✅ card, row, panel | ✅ card, row, panel | ✅ card, row, panel (blocked in red) |
| Release a held task from GUI | ✅ panel, menus, palette, ⌥⌘L | ✅ panel, menus, palette, Ctrl+Alt+L | ✅ panel button and card menu | ✅ panel button, right-click menu, palette command, ⌥⌘L / Ctrl+Alt+L |
| Claim a task / set yourself Working or Blocked in GUI | ❌ by design (apps never claim) | ❌ by design | ❌ by design | ❌ |

## 9. Settings, appearance, themes & app icon

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Settings window with panes + search jump-to-setting | ✅ 880×700 default (resizable, Esc clears search then closes), 7 panes, ⌘F search, ⌘K handoff, scroll + highlight | ✅ 880×700 default (resizable, Esc clears search then closes), 6 panes (no Connectors), Ctrl+F search, Ctrl+K handoff | ◐ single 440px modal, subset of controls, no search, no panes | ✅ dialog of up to 820×620, Ctrl+, (⌘, on macOS), 7 panes (General, Appearance, Icon, Board, Data, Connectors, Agents), the last one remembered; Ctrl+F search, Ctrl+K handoff, scroll + highlight, Esc clears search then closes; connectors are set up in their own dialog; checked end to end |
| Appearance system/light/dark + accent choice | ✅ follows system accent option | ✅ follows Windows accent option | ✅ follows GNOME scheme/accent when available (other desktops: light unless set); accent defaults to blue, system accent is opt-in | ✅ System/Light/Dark and 8 accents |
| Global interface style (glass vs solid everywhere) | ✅ Liquid Glass / Solid setting | ◐ experimental "tinted search and menus" toggle only | ◐ translucent CSS on board cards only | ✅ Settings › Appearance › Interface style, Glass (default) or Solid; solid whenever the system asks for less transparency |
| Card glass/solid style | ✅ own setting, real glass effect | ◐ "Acrylic" label over a translucent brush in dark mode only; light cards opaque white (no AcrylicBrush used) | ◐ Display menu picker; board cards only, Home blocks stay solid | ✅ own setting in Settings › Board › Cards, Glass (default) or Solid; a blur only on the card being dragged |
| Per-project theme editor (≤3 colors, Auto/Light/Dark, intensity, grain) | ✅ Arc-style dot field, live preview, saves on close | ✅ same editor; swatch pages unlabelled | ✅ same editor incl. live preview | ✅ same editor beside the sidebar (project menu, Project Settings, ⌘K, Ctrl+Shift+T): live preview, saves on Escape or a click outside; intensity 0 (No color) is no tint, as nothing shows through the window here; checked by the end-to-end run |
| Theme tint scope (window+sidebar / sidebar only / off) | ✅ | ✅ | ❌ no setting; theme always tints window, sidebar, and page | ✅ Settings › Appearance › Project theme; a Light or Dark theme turns the sidebar to that look (the task panel, a card here, keeps the app's) |
| App icon picker, 10 styles × light/dark look | ✅ live Dock icon; Finder icon updates at next build | ✅ runtime `.ico`, applies immediately | ◐ name-only dropdown, no thumbnails; writes hicolor PNG | ✅ Settings › Icon: the OpenBoard icon (default) plus the 10 styles × light/dark, with thumbnails; applies at once and on every start, per device; checked on Windows, only built on macOS and Linux |
| Open at launch (Home or last project) | ✅ | ✅ | ◐ last project restored; no setting | ✅ setting |
| Settings storage | ✅ UserDefaults | ✅ `settings.json` beside the store | ✅ key=value file in XDG config | ✅ the web view's local storage, per computer |

## 10. Import, export & backup

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Export all data to JSON | ✅ ⇧⌘E | ✅ Ctrl+Shift+E | ✅ Ctrl+Shift+E | ✅ Ctrl+Shift+E (⇧⌘E), Settings, palette |
| Export one project | ✅ Project menu | ✅ Project menu | ✅ Project menu | ✅ Project menu |
| Import with Merge / Replace All | ✅ mode alert, summary alert | ✅ mode dialog, summary dialog | ✅ confirm dialog (merge default); Replace writes a safety backup first; summary in a generic message dialog | ✅ Merge or Replace All dialog, summary dialog; Replace writes a backup to `Backups/` first; checked end to end |
| Import older export versions (v1–14) | ✅ same core importer | ✅ | ✅ | ✅ same core importer |
| Automatic daily backup, keep newest 14, Back Up Now | ✅ launch check + Data pane | ✅ hourly timer + Data pane button | ◐ startup/hourly check, keeps 14 (pre-import backups count, and one skips that day's automatic backup); no Back Up Now, no on/off setting | ✅ on start and hourly while open, keeps 14 (import backups don't count), on/off setting, Back up now |
| Open data file / backups folder in file manager | ✅ "Show in Finder" | ✅ Explorer select/open | ❌ store path shown, no open action | ✅ Settings and palette: Show data file, Show backups |

## 11. Connectors

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Connector management GUI (install, fields, secrets, permissions, schedule, test, actions, log, run/stop, reset) | ✅ Settings › Connectors, full manifest-field rendering | ❌ CLI (`bin\openboard.exe connector …`) | ❌ CLI (`openboard connector …`) | ✅ Connectors dialog (Settings, menu bar, ⌘K): every manifest field type, secrets, permissions, schedule, test, actions, log, run/stop, reset, remove; checked by the end-to-end run on Windows only |
| Per-project connector enable + settings | ✅ in Project Settings | ❌ CLI (`connector enable/set … --project`) | ❌ CLI (`connector enable/set … --project`) | ✅ in Project Settings, saved as you change them |
| Scheduler runs while the app is open | ✅ in-process hub, 1s generation poll | ❌ run `connector serve` separately | ❌ run `connector serve` separately | ✅ in-process hub, polled every second; it stops when the app quits or the workspace changes |
| Attention indicator outside Settings | ✅ puzzle button appears in the bottom bar while a connector needs attention | ❌ | ❌ | ✅ "Connectors need a look" button at the bottom of the sidebar (hidden with it) |
| Run All Connectors from menu/palette | ✅ ⌥⌘R | ❌ CLI (`connector run ID` each, or `connector serve`) | ❌ CLI (`connector run ID` each, or `connector serve`) | ✅ menu bar and palette, ⌥⌘R / Ctrl+Alt+Shift+R |
| Connector questions (e.g. S3 Sync's Send or Discard after rejoining) | ✅ dialog over the window with Decide Later, and on the connector's row | ❌ CLI (`connector run ID` prints it; `--action` answers) | ❌ CLI (`connector run ID` prints it; `--action` answers) | ✅ dialog over the window with Decide later, and on the connector's row |

## 12. Keyboard, menus, platform & agent entry points

| Feature | macOS | Windows | Linux | Tauri |
|---|---|---|---|---|
| Menu bar with the full command set | ✅ App/Edit/File/Project/View/Task menus | ✅ title-bar File/View/Project/Task/Help (no Swimlanes item: Display menu only) | ❌ no menu bar; popovers, context menus, tooltips only | ✅ native menu bar drawn from one command table (File/View/Project/Work Item/Window/Help; macOS adds the app menu and Edit), items enabled, checked and retitled from the app's state, All Projects, Show Page Frame, Go to Project and Swimlanes; checked on Windows only |
| Keyboard Shortcuts help | ❌ | ✅ Ctrl+/ dialog renders the command table | ❌ | ✅ Ctrl+/ (⌘/) dialog |
| Shortcut on every menu/context action | ◐ 4 menu items have none (Archived Work Items, Delete Project, Archive Task, Delete Task); context-menu actions have none | ◐ 7 menu commands have none (Exit, Archived Work Items, Delete Project, Archive Task, Delete Task, Agents guide, About); context-menu actions have none | ◐ limited global set (Ctrl+0, Ctrl+,, Ctrl+Shift+I/E, Esc, …; no tab, lane-create, or module shortcuts) | ◐ menu items and keys come from one table and all have a key; work item and project context menus show them; choices (lane, priority, type, label) and a few small menu actions have none |
| Live reload when CLI/agent writes externally | ✅ 1s `data_version` poll; skips during a drag, inline rename, or New Project form; panel merges edits | ✅ same poll, same skips; panel protects unsaved text | ◐ 1s poll, never pauses; each reload rebuilds page and sidebar, dropping half-typed inline entries, open popovers, and a drag in flight | ✅ polls `data_version` once a second |
| CLI available from shipped install | ✅ app binary itself, via `Contents/Helpers/openboard` symlink | ◐ separate `bin\openboard.exe`; GUI ignores its own argv | ✅ same binary: any argument runs the CLI | ✅ separate `openboard` beside the app, in every package `pnpm bundle` builds (in `/usr/bin` from the .deb and .rpm) |
| MCP server (`openboard mcp`) | ✅ same binary | ✅ `bin\openboard.exe mcp`; Settings buttons copy Windows + WSL commands | ✅ same binary | ✅ same command; Settings › Agents copies the Claude Code line for the open workspace, and one for WSL on Windows |
| Sync feed `changes` / `apply` / `batch` | ❌ GUI · ✅ CLI | ❌ GUI · ✅ CLI | ❌ GUI · ✅ CLI | ❌ GUI · ✅ CLI |
| Workspaces on a team server: join, share, leave, work offline | ❌ | ❌ | ❌ | ✅ checked on Windows by `app/tests/team.mjs` |
| Host a team server in the app | ❌ | ❌ | ❌ | ✅ checked on Windows by `app/tests/team.mjs` |
| Invite links (`teamboard://`) open the app | ❌ | ❌ | ❌ | ✅ checked on Windows; the packages register the scheme on all three |
| Install `openboard` on PATH from inside the app | ❌ `mac/build.sh` links `~/.local/bin/openboard` on local builds; DMG installs get none | ✅ Settings toggle edits user PATH | ❌ `install.sh` copies it to `~/.local/bin` (PATH not edited) | ✅ Settings › Agents: edits the user PATH on Windows, links `~/.local/bin/openboard` on macOS and Linux; already on PATH from a Linux package; not from an AppImage |

## Appendix A — Core capabilities with no (or CLI-only) GUI surface

These live in `core/`; except where noted they work identically through the CLI/MCP
binary on all three platforms, and the GUIs above simply don't expose them.

- **Cycles:** full CRUD on the store (`cycles`, `create_cycle`, `update_cycle`,
  `delete_cycle`), reachable through UniFFI and the FFI dispatch only — **no CLI command
  or MCP tool**, and no GUI calls them (Windows has wrappers, unused). Task `cycle_id` and
  cycle pins are stored; cycle writes enter the change feed, round-trip through
  export/import/apply, and `e<seq>` changes can be restored. Cycle names are not indexed
  by `search.rs`.
- **Sync feed:** `changes` (with `--follow`, `--connector`), `apply`, hybrid clocks and
  per-field last-writer-wins are `pub(crate)` in the core — CLI and connectors only. GUIs
  instead poll `data_version()` once a second.
- **Batch:** `openboard batch` (one transaction, `$N.field` references) — CLI/connector only.
- **Agent-only tools:** `claim_task`, `set_agent_session` (Working/Blocked). No shipped GUI
  calls them: macOS uses `claim_task` only in seed data and never calls
  `set_agent_session`; Windows uses `ClaimTask` in seed data and `SetAgentSession` in tests
  only; Linux calls neither (only `release_task`).
- **Connector permissions model:** `read/write-tasks/links/create/delete/apply` are enforced
  for running connectors by `core/src/connector/guard.rs`; the declared `network` permission
  is shown at install time but explicitly unenforced, and `set_project_repository` maps to
  no permission (connectors can never call it).
- **Store methods present on bridges but unused by GUIs** (non-test call sites):
  - all three: the cycle methods; `search_tasks` (tasks-only search); `create_project` (GUIs use
    `create_project_from`; macOS calls it only in seed data).
  - macOS: `set_outside_state`, `disconnect_task`, `outside_link`,
    `connector_state`, `set_connector_state`; `connect_task` only in connector checks.
  - Windows, not wrapped in C# (10 of the 65 FFI methods): `save_project_settings`
    (atomic; also the only FFI path that can set a repository), `update_task_from`
    (field-level merge; Windows uses full-object `update_task`), `restore_change`, and the
    seven outside-link and connector-state methods (`outside_links`, `outside_link`,
    `connect_task`, `set_outside_state`, `disconnect_task`, `connector_state`,
    `set_connector_state`). Wrapped but unused: cycles, `SearchTasks`, `CreateProject`.
  - Linux: item links (incl. `blocked_task_ids`), outside links and connector state, cycles,
    `create_project`, `update_task_from`, `restore_change`,
    `save_project_settings`, `suggest_project_key`, `rename_project`, repository and commit.
- **FFI gaps:** the dispatch lacks `set_project_repository` and `resolve_commit`, and the connector hub (`connector/app.rs`) is
  outside the C ABI (UniFFI and the Tauri app reach it). Windows could set a repository through `save_project_settings` and set or
  clear a commit id through `update_task` (C# `TaskItem` lacks the field; an omitted
  `commit_id` keeps the stored one, so Windows edits never drop a commit), but its
  wrapper has no call for the repository path or commit details, and connectors need an ABI addition.

## Appendix B — Corrections to `windows/PARITY.md` (verified against source)

`windows/PARITY.md` is materially stale. Claims found wrong in the current code:

1. Export format is **v13** (`transfer.rs`), not v9. Older versions still import.
2. Default window size is **1320×840 scaled** to the display (min 800×560); PARITY gives only the macOS 1280×800 and implies Windows matches.
3. There is **no F11/fullscreen toggle** (PARITY §2.4 Windows column); the app only reacts if the presenter is already fullscreen.
4. Store errors surface as a closable **InfoBar**, not a ContentDialog (§2.10 wrong).
5. Pinned-row reorder is native drag on `Button` rows plus Move menu items, **not a ListView**.
6. Sidebar section folding is **one global set** for all projects; PARITY §3.5's "remembered for every project" is ambiguous and reads as per project.
7. The pager commits at **>30%** progress or on flick; the 45% in PARITY §3.6 is the macOS column, so Windows' threshold is undocumented.
8. **Drag-to-reorder projects does not exist** — Manage Projects uses ↑↓ buttons; dots have no drag handlers (§3.9 wrong; §15.2's Windows column says only Ctrl+Alt+P).
9. The New Project key box allows 10 chars with casing only (core validates ≤5 alphanumerics on submit); the hint reads `KEY-12`, not `KEY-1`.
10. Theme swatch pages are **unlabelled** chevron cycles; "No color" exists only on page 3.
11. Page-header icon-click and name-double-click rename are **not wired** there; both gestures exist only on the sidebar header.
12. Overview has **no stat tiles at all** (a Progress card with open/in-progress captions; Overdue only as a heading in the Due dates card), and the Overview labels card has **no per-label progress** (progress lives on the Labels tab).
13. Lane width clamp is **240–380**, not 240–300.
14. Card titles wrap to **4 lines**, not 3; the "glass" card style is a translucent brush labelled Acrylic, translucent only in dark mode — **no `AcrylicBrush` is used anywhere**.
15. Board landing glide is **185ms** in code, not 0.17s (cosmetic).
16. List rows show **all** labels, not 2; double-click opens the edit sheet, it does not rename.
17. The panel due-date picker has **no Today shortcut** (quick dates exist only in the sheet); it does have a ✕ "No due date" clear button.
18. Checklist click-toggle and link activation work only in the **unfocused preview surface**; in edit mode they are inert, and tapping preview to edit places the caret at the end.
19. "**Every action has a menu item and a shortcut**" is false: 7 menu commands have no shortcut, and all context-menu-only actions have none (§17 wrong).
20. The store-failure text is "Your data could not be opened.", not "Can't Open Your Data" (cosmetic).
21. Undocumented but present: swimlanes board, internal item links with blocked chip (Ctrl+L), mouse XButton project switching, `APP_PICK_FILE` test hook, notes-editor undo/redo (Ctrl+Z/Y), the Help menu (Keyboard Shortcuts, Agents guide, About; §17 lists only File, View, Project, Task). (Palette Settings results and the Ctrl+Shift+P alias *are* documented, in §16.8 and §17.) Undocumented and absent: connectors UI, outside links, cycles UI, repository/commit UI, history restore, atomic project-settings save.

## Appendix C — Platform-only features (no equivalent to compare)

- **macOS:** Liquid Glass material system with macOS 15 fallback (`Theme.swift`); Dock icon
  restyled at runtime in the chosen style/look; traffic lights repositioned to toolbar
  height and hidden with the sidebar; sidebar peek with 350ms grace; AppKit menus as
  fallback when SwiftUI sidebar context menus don't appear; Show in Finder for the data
  file, backups, and connector folders.
- **Windows:** Mica backdrop with theme wash/gradient/grain layering; separate Settings
  *window* (NavigationView) instead of a pane; Keyboard Shortcuts dialog (Ctrl+/); "tinted
  search and menus" experimental overlay tinting; runtime-generated multi-size `.ico` app
  icon; Settings buttons that copy `claude mcp add` commands for Windows and WSL; PATH
  install toggle; honours the Windows Animations setting and High Contrast; notes editor
  with its own 200-step undo/redo and plain-text paste; `AutomationId`s on nearly every
  interactive element (not the Add Link dialog's fields) driving the WinApp UI tests.
- **Linux:** compact mode under 1100px (panel replaces sidebar, Home stacks) for tiling
  compositors; Cairo-drawn 16px-grid UI icons with no icon-theme dependency (project
  symbols on a 256 grid from Phosphor paths); bundled Inter font registered process-only
  via fontconfig; `GSK_RENDERER=cairo` default with measured rationale; `ob-` CSS class
  namespacing so desktop themes can't restyle the app; first-run hicolor icon installation
  and a rootless `install.sh` (binary + desktop entry).
- **All platforms (by design):** no collaborators/members, no analytics, no notifications,
  no widgets — the apps are local-first and single-user.
