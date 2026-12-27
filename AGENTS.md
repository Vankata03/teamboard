# Working with OpenBoard tasks

OpenBoard is a local project manager. You can read and change its work items with the `openboard`
command, or with its MCP server (`openboard mcp`). Both use the same rules as the app, every change
shows in the app within a second, and each edit is kept in the task's History.

## Names

- Projects have a key: `WEB`. Use it wherever a project is asked for (the name works too).
- Tasks have an id: `WEB-12` (project key, dash, number). Ids never change.
- Status is a lane. Use the lane name ("In Progress", "Review") or a status word:
  `backlog`, `todo`, `doing`, `done`. A project may have several lanes of one status.
- Labels and modules are named per project. Unknown names are refused with the list of real ones;
  run `openboard projects` to see them, or create them with `label-add` / `module-add` (`create_label` / `create_module`).
- Priority: `none`, `low`, `medium`, `high`, `urgent`. Type: `task`, `bug`, `feature`, `improvement`.
- Due dates are `YYYY-MM-DD`.

## Command

Every command prints JSON. Errors go to stderr with exit code 1 and say what to fix.

```
openboard projects                                  projects, keys, lanes, labels, modules
openboard repository WEB /absolute/path/to/repo     link local working tree (empty path unlinks)
openboard tasks WEB [--status doing] [--label Bug] [--module Launch] [--blocked] [--all] [--archived]
              [--agent claude] [--session working]
                                                    open work items in board order (--blocked shows only blocked items,
                                                    --all adds done, --archived lists the archived ones instead)
openboard show WEB-12                               one item with notes and change history (each entry includes `actor`)
openboard search "header bug" [--limit 20]          search every project
openboard add WEB "Title" [--notes …] [--status todo] [--priority high] [--type bug]
              [--commit-id abc1234]
              [--due 2026-12-01] [--label Bug] [--label Design] [--module Launch] [--top]
openboard label-add WEB "Perf" [--color orange]     create a label in a project
openboard module-add WEB "Checkout" [--description …] create a module in a project
openboard label-edit WEB Bug [--name …] [--color …] rename or recolor a label
openboard module-edit WEB Launch [--name …] [--description …]
openboard project-add "Mobile App" [--key APP] [--icon …] [--color teal]
openboard project-edit WEB [--name …] [--key …] [--icon …] [--color …] [--notes …]
openboard lane-add WEB Review --status doing [--index N]
                                                    a board lane (todo, doing, done); N counts from
                                                    0 after the backlog
openboard lane-edit WEB Review [--name …] [--status …] [--index N]
                                                    tasks in it follow a new status
openboard edit WEB-12 [--title …] [--notes …] [--append-notes …] [--status doing]
              [--priority …] [--type …] [--due 2026-12-01 | --no-due]
              [--commit-id abc1234 | --no-commit-id]
              [--label …]… [--add-label …] [--remove-label …] [--module … | --no-module]
              [--agent-session blocked | working --agent claude --claim KEY]
openboard claim WEB-12 --agent claude [--force]     take it before you start: moves it to In Progress;
                                                    prints the claim KEY, yours alone
openboard release WEB-12 [--agent claude --claim KEY]
                                                    hand it back unfinished, for another agent
openboard move WEB-12 "In Progress"                 same as edit --status
openboard done WEB-12                               move to the Done lane
openboard archive WEB-12                            hide it from the board; kept, with its history
openboard restore WEB-12                            bring an archived item back to its lane
openboard history WEB-12 [--actor codex]            the item's History; each entry has a `change` id
openboard history WEB [--actor codex]               History of the project, its lanes, labels, modules
openboard restore-change t12                        set back the value that History entry set, as a
                                                    new edit (brings back an item deleted elsewhere)
openboard link WEB-12 blocks WEB-15                 link items (`blocks`, `relates`) or add `evidence` (<url-or-path>)
openboard unlink WEB-12 <link-id>                   remove a link by its id from `show`
openboard connect WEB-12 github "o/r#24" [--url …]  for connectors (command only): tie an item to one
                                                    outside item per connector (again moves it)
openboard connections [WEB-12] [--connector github] [--outside-id "o/r#24"]
                                                    outside links; with --outside-id, the item it's tied to
openboard connect-state WEB-12 github '{"title":"…"}'
                                                    what both sides last agreed on ('' clears)
openboard disconnect WEB-12 github                  untie it; nothing changes over there
openboard delete WEB-12 --yes                       delete for good (no undo); prefer archive
openboard export [FILE] [--project WEB]             all data, or one project, as an export file
                                                    (printed when there is no FILE)
openboard import FILE [--replace --yes]             add an export file's items (same ids are
                                                    overwritten); --replace deletes everything first
openboard changes [--since SEQ] [--follow] [--skip-device ID] [--connector NAME]
                                                    every change after SEQ, one JSON line each
                                                    (--follow keeps printing new ones; leave out
                                                    what device ID made), for sync and connectors;
                                                    --connector starts at its saved position and
                                                    leaves out its own writes (OPENBOARD_ACTOR=NAME)
openboard connector-state github [--position SEQ] [--set KEY=VALUE]… [--unset KEY]… [--clear]
                                                    what a connector keeps on this device: its place
                                                    in the feed and small values (not synced or
                                                    exported); in a batch it saves with the writes
openboard apply < CHANGES                           apply change lines from another device: per
                                                    field the newest edit wins, older ones are kept
                                                    in History
openboard discard-changes --after SEQ               take back this device's own changes after SEQ
                                                    that were never sent (for sync connectors)
openboard batch < CALLS                             many calls, one transaction: JSON lines like
                                                    {"tool": "update_task", "args": {"id": "WEB-12", …}};
                                                    "$1.id" is call 1's answer's id; the first failure
                                                    saves nothing (no delete, export, or import)
openboard connector list | show ID                  installed connectors, their settings and last run
openboard connector add FOLDER [--yes]              shows what it asks for; --yes adds it (an update
                                                    keeps its settings and secrets)
openboard connector set ID KEY [VALUE] [--project P] [--unset]
                                                    a setting; a secret is read from stdin
openboard connector enable|disable ID [--project P] turn it, or its work for a project, on or off
openboard connector every ID 10m|"0 9 * * 1-5"|default
                                                    run a scheduled connector less often, or at the
                                                    times of a cron line (local time)
openboard connector run ID [--check | --options NAME | --action ID [--input PATH]]
openboard connector log ID | remove ID --yes
openboard connector reset ID --yes                  back to just added: settings, secrets, schedule,
                                                    and what it keeps (`connector-state`) go; it's off
openboard connector serve                           run turned-on connectors by their mode until stopped
                                                    (when the app isn't open; one of the two at a time)
openboard mcp                                       run as an MCP server on stdin and stdout
```

A connector is a folder with `connector.json` and a program, kept beside the store (`Connectors/`).
When it runs, it gets `OPENBOARD` (this command), `OPENBOARD_STORE`, `OPENBOARD_CONNECTOR`, and
`OPENBOARD_ACTOR` set to its id, its settings as JSON on stdin, and may only make the calls its
permissions allow (`read`, `write-tasks`, `links`, `create`, `delete`, `apply`).

Notes are Markdown (headings, lists, `- [ ]` checklists, quotes, code, bold, italic, links); the app shows them formatted.

Link each project to a local Git working tree in Project Settings or with `openboard repository`. Commit IDs resolve to a full commit hash and Git's exact committer timestamp (ISO 8601 with timezone). The timestamp is read-only; only its visibility changes. The UI shows seven characters and copies the full hash; agent output and exports retain the full hash. `--no-commit-id` unlinks the commit and clears its derived timestamp. Repository paths are machine-local and excluded from exports. Existing resolved commits remain readable when the repository is offline.

`--label` repeats; on `edit` it replaces all labels, while `--add-label` and `--remove-label`
change some. `--append-notes` adds a paragraph to the notes; prefer it to rewriting `--notes`.
Each change records an `actor` in History: set `OPENBOARD_ACTOR` on the CLI (defaults to `"cli"`),
while MCP records the client's `clientInfo.name` and app edits record `""`.

## MCP

Add it to Claude Code with `claude mcp add openboard -- openboard mcp`. Tools: `set_project_repository`, `list_projects`,
`list_tasks`, `get_task`, `search_tasks`, `create_task`, `create_tasks`, `create_label`, `create_module`,
`update_task`, `claim_task`, `release_task`, `archive_task`, `restore_task`, `link_task`, `unlink_task`,
`get_history`, `restore_change`. They take the same fields as the command, in snake_case (`append_notes`,
`add_labels`, `include_done`, `archived`, `agent_session`, `blocked`). There is no delete tool: archive instead, which
the user can undo in the app. Export, import, connector links (`connect` and the rest), and creating or editing
projects and lanes (and editing labels and modules) are on the command only;
`get_task` shows an item's `outside_links`.

## Claiming work

When more than one agent works on a board, claim an item before you start, so no other agent takes
it. `claim_task` with your agent name (`claude`, `codex`; letters, digits, `.`, `-`, `_`) moves the
item to In Progress and marks it `working` for you; the board shows who holds it. The answer has a
`claim` key, given only to you: keep it for as long as you hold the item, and never use a key you
didn't get from your own claim. Another session with the same agent name has its own key, so it
can't take or change your claim. If another agent or session holds the item, the claim is refused:
pick another item. Set `agent_session` to `blocked` (with your `agent` and `claim`) when you're stuck
and keep the item; claiming it again with your `claim`, or setting `working`, goes on. When you
finish, move it to `done`, which ends the claim; to stop without finishing, `release_task` it with
your `agent` and `claim`. `force` takes over an item another agent or session left behind (a lost
key included); use it only when the user asks. To see what you hold, list your items with `agent`
and `session`.

In a workspace shared through a team server, the server decides who holds an item, for everybody's
agents. The calls are the same, but claiming, releasing and `agent_session` need a connection and are
refused without one, and `openboard batch` doesn't take them. All other changes work offline and are
sent later. A change the server refuses is undone here, and the app shows the user which.

## Good habits

- Read before you write: `show` the task, or `tasks` the lane, so you don't duplicate work.
- Keep titles short and put detail in notes. Add what you did with `append_notes`.
- Claim a task (or move it to `doing`) when you start it and move it to `done` when it's finished.
- The data is the user's own. To get rid of a duplicate or dropped item, archive it; delete only
  when the user asks.

## Where the data is

`~/Library/Application Support/OpenBoard/OpenBoard.sqlite` on a Mac, `~/.local/share/OpenBoard/OpenBoard.sqlite`
on Linux, and `%APPDATA%\OpenBoard\OpenBoard.sqlite` on Windows. Pass `--store <path>` or set
`OPENBOARD_STORE` to use another file, for example a copy in `/tmp` for trying things out.

<!-- The app's built-in guide (`openboard help`, the MCP server's instructions) ends above this line. -->

# Working on OpenBoard's code

This repository is a fork of OpenBoard being reworked from a single-person app with three native front ends into one cross-platform Tauri app plus a self-hosted team server, with desktop clients that work offline and sync. Read `docs/architecture/PLAN.md` before structural work (new crates, storage, sync, accounts, permissions); the decisions behind it are in `docs/adr/`. A decision that changes the plan gets a new ADR in `docs/adr/` and an update to the plan in the same change.

## Phase

Phases 1 and 2 of the plan are built. The Tauri app has every feature the Mac app had, and the three native apps are gone from the tree; its screens still need a pass by hand on macOS and Linux. A team can host `openboard-server` and work together in browsers; the plan lists what that leaves open (sign-in through an identity provider, Safari and Firefox, a write timeout). Phase 3, sync between desktop apps and the server, is built and connected in the app; the plan lists what has to be tried on real computers before it counts as reached.

## Layout

- `Cargo.toml` the Rust workspace. `.cargo/config.toml` and `rustfmt.toml` sit beside it and apply to every member; build output goes to `target/`. A new crate joins `members`.
- `core/` Rust crate `openboard-core`: models, rules, SQLite (`rusqlite`, bundled), JSON export and import. All logic and validation live here.
  - `src/store.rs` the `ProjectStore` object; task edits record a `TaskChange` each (the task's history). `src/db.rs` schema migrations and queries. `src/transfer.rs` export and import. `src/search.rs` the ⌘K search: every word must match somewhere (title, notes, id, labels, module, cycle, project), ranked, any script.
  - `src/agent.rs` what agents use: tools (`list_projects`, `list_tasks`, `get_task`, `search_tasks`, `create_task`, `update_task`, `claim_task`, `release_task`, `archive_task`, `restore_task`, `link_task`, `unlink_task`, the connector links for the command only (`connect_task`, `list_connections`, `set_connection_state`, `disconnect_task`, kept in `outside_link`; `get_task` shows them), `get_history`, `restore_change`, plus `delete_task` for the command only: agents archive instead) that take names people see (`WEB-12`, lane names, label names), and the MCP handler. A call that claims goes through the `Claims` trait: the store itself, or the team server (`sync/`). The first part of `AGENTS.md` (above its marker line) is the guide built into the binary (`openboard help`, MCP `instructions`), so keep it in step with the tools.
- `core/src/ffi.rs` is the JSON bridge over `ProjectStore`: `call(store, method, args)` and `connector_call(hub, method, args)`. Every call takes and returns JSON (`{"ok":…}` or `{"error":{"kind","message"}}`), so the bridge is one function and the rules stay in Rust. A new store method gets a case there and a Rust test.
- `core/src/scope.rs` is what a server needs to check and narrow access: which projects an id belongs to (`projects_of`), and lists, search, links, History and project export that leave hidden projects out (`ffi::call_hiding`). `ProjectStore::open_hosted` opens a store that never runs Git or reads a path a client sent.
- `core/src/sync/` is device sync without the network; `docs/architecture/SYNC.md` is its contract, and the two change together. The server's side merges a replica's lines (`merge.rs`, over `apply.rs`, with the user's role checked through `Permits`) and answers with what changed (`answer.rs`); the replica's side takes that and puts unsent edits back on top (`replica.rs`). `digest.rs` is the hash both compare, `types.rs` what crosses between them. A new synced field needs a place in `digest.rs`, which doesn't compile without it for work items. `tests/rules.rs` has a test for each rule of the contract, and `tests/converge.rs` drives a server and three clients with random edits: a new store method that edits goes into its generator, and after a change here run hundreds of seeds in release (`SYNC_SEEDS=1000..1200 cargo test --release -p openboard-core --lib every_client`).
- `sync/` crate `openboard-sync`, the desktop side of a team server: everything between the core's sync module and the network, without Tauri. `address.rs` reads server addresses and invite links; `tls.rs` and `transport.rs` are the HTTPS and WebSocket client (a pinned certificate or the system's authorities, never none; no redirects); `tokens.rs` keeps sign-ins in the password store; `replica.rs` syncs a store once and `engine.rs` keeps the open workspace in sync on a thread of its own; `account.rs` signs in, joins, shares and leaves; `claims.rs` claims through the server; `team.rs` has `team_call`, which answers the page's calls ("Desktop shell commands" in `docs/architecture/SYNC.md`) and asks the shell for its part through the `Shell` trait. Tokens never go into a log, an error or an answer. `tests/team.rs` runs a real server over TLS with several replicas, a browser's requests, and a proxy that fails on purpose: a new way to lose data or to disagree gets a scenario there. `tests/failures.rs` runs the engine and the hub against servers that hang, lie or fail.
- `cli/` crate `openboard-cli`: the `openboard` command (`openboard mcp` serves MCP on stdio), its command-line parser in `src/cli.rs`.
- `server/` the team server, crate `openboard-server`: a library (`Server::open`, `serve`, `serve_tls`) that the desktop app embeds without the web app (`default-features = false`), and a thin binary. `docs/architecture/SERVER-API.md` is its contract; change both together. `accounts.rs` is the server database (users, workspaces, roles, grants, sessions of browsers and devices, invites, replicas) with its own numbered migrations; `calls.rs` lists the bridge methods a member may call, the role each needs, and where its arguments name items; `workspace.rs` holds an open store, the turn that calls to it take, and its revision; `live.rs` is the WebSocket; `sync.rs` the requests of device sync, whose merging is the core's; `serving.rs` takes the connections, plain or TLS, with their cap and timeouts; `tls.rs` makes and loads the server's own certificate; `folder.rs` is the lock that gives a data folder to one server at a time; `api.rs` the requests; `web.rs` the web app from `app/dist`, embedded by `build.rs` when it's there and the feature `web` is on (check a change with `--no-default-features` too). A new bridge method in `ffi.rs` fails a test in `calls.rs` until it's allowed or denied there. The tests in `server/tests/api/` run the server over real HTTP, TLS and WebSocket on a free port, with its data in a temporary folder. `server/README.md` says how to run it.
- `Dockerfile` builds the team server's image: the web app, then `openboard-server` with it embedded, on a base without a shell. It compiles the dependencies in a layer of their own with empty crates, so a new workspace member needs its `Cargo.toml` and an empty crate there. The build sees only what `.dockerignore` lets in: a new file outside the crates and `app/` that it reads needs a line in both. `deploy/` has the Compose example with Caddy, and `deploy/check.mjs`, which checks a running image or plain binary from the outside; `ci.yml` runs it on the image, and `release.yml` publishes the image to `ghcr.io/<owner>/<repository>-server` with the tag's version. `docs/SELF-HOSTING.md` is the guide for whoever runs a server; keep it in step with the settings and commands.
- `samples/sample-data.json` is an export file with test data (5 projects, cycles, modules, labels). A Rust test imports it, so keep it in step with the export format.
- `app/` the Tauri 2 desktop app: React and TypeScript in `app/src/`, the Rust shell in `app/src-tauri/` (crate `openboard-desktop`, a workspace member). Data goes through one command, `store_call`, over the core's JSON bridge (`ffi::call`); the other commands manage workspaces and move export files through file dialogs (`connector_call` reaches the connector hub (`ffi::connector_call`), which the shell runs while the app is open; `OPENBOARD_TEST_FILE` stands in for the dialogs in tests, `OPENBOARD_TEST_PICK` names a text file with the path the folder or file picker answers, `OPENBOARD_TEST_OPEN` records the links and files it would hand to the browser or file manager, and `OPENBOARD_TEST_PATH_KEY` names a registry key to edit in place of the user's PATH). The front end reaches data only through the `Backend` interface (`app/src/backend/backend.ts`), so the same screens run in the desktop app and, on the team server, in a browser (next item). Every control in Settings has an entry in `app/src/settingsCatalog.ts` and a `SettingRow` with the same id, which is how the search in Settings and Ctrl+K find it. The menu bar and the window's keyboard shortcuts come from one command table, `app/src/commands.ts`, which runs the model's actions; the shell draws the menu it describes (`app/src-tauri/src/menu.rs`) and sends clicks back as `menu` events. Keys stay with the page: on Windows the menu only shows them, so a press never runs a command twice. `pnpm bundle` (`app/scripts/bundle.mjs`) builds the installers with the `openboard` command inside, beside the app; a plain `pnpm tauri build` leaves it out. `app/src-tauri/src/command.rs` finds that command and puts it on PATH from Settings › Agents; `app/tests/package.mjs <path to openboard>` checks a packaged one, and `app/tests/smoke.mjs <path to openboard-desktop> <path to openboard>` starts a packaged app and passes when its page shows items only the store holds (`OPENBOARD_TEST_READY`, `app/src-tauri/src/ready.rs`); `desktop.yml` in CI runs both on the installed app on all three platforms when the app or the core changes on main. `release.yml` calls it with the tag's version (`OPENBOARD_VERSION` for `pnpm bundle`) and publishes what it built. The content security policy in `tauri.conf.json` allows Tauri's IPC and nothing else outside the app; the end-to-end run fails when it blocks something. Run `pnpm install` and `pnpm build` in `app/` before building the workspace: the Tauri build embeds `app/dist`. Try it with `OPENBOARD_STORE` set to a copy in a temporary folder.
- The browser client is the same build of `app/`, served by `openboard-server`:
  - `app/src/host.ts` is the only place that asks whether the page runs in Tauri or in a browser. It picks the parts: every host has `backend`, `workspaces`, `dataFiles` and `shell`; `team` (the account, members, invites and devices on a team server) is there too, for whichever workspace is open; `desktop` (backups, connectors, the command, the app icon, and `teams`: joining, hosting, sharing and leaving) is null in a browser, and `server` (the browser's session and live connection) is null in the desktop app. Screens, commands and settings name the part they need (`needs`, a `Part` in `permissions.ts`) and leave their controls out without it. Some parts come and go with the open workspace: on the desktop `"server"` is there only for a joined or hosted one.
  - `app/src/backend/` has the interfaces and their two sides: `backend.ts` the interfaces, `types.ts` the shapes, `tauri.ts` the desktop's side, `http.ts` the browser's (requests by the contract, `docs/architecture/SERVER-API.md`), and `live.ts` the WebSocket that says when to read again.
  - `app/src/session.ts` is being signed in to a browser's page: which screen stands before the app (`Gate`, drawn in `app/src/setup/`), invites, signing out, and what happens when a role, a grant or a membership changes while the app is open.
  - `app/src/permissions.ts` answers what the user may do (`may`), from their role in the open workspace and its read-only projects: from `GET /me` in a browser, from `workspace_list` on the desktop. It only decides what shows; the server decides what is allowed. A new control that changes something asks `may`, and a command or setting names its permission.
- Joined and hosted workspaces in the desktop app follow "Desktop shell commands" in `docs/architecture/SYNC.md`; change both together. `app/src/teams.ts` follows the open workspace's sync state (`team_state`) and opened invite links, `app/src/setup/` has the steps to join, host and share, `components/SyncStatus.tsx` the status line and the dialogs behind it, and `components/HostingPane.tsx` the settings of a server in the app. Edits pulled from the server reach the screens the way an agent's do, through `data_version`.
  The shell's side is in `app/src-tauri/src/`: `workspaces.rs` the list in `workspaces.json` (never a token in it), `desk.rs` the open workspace, its store and the sync client's `Shell` and `Observer`, `hosting.rs` the embedded server with its data in `Server/` beside the list, `addresses.rs` the addresses teammates reach it at, `awake.rs` the keep-awake option, `links.rs` the `teamboard://` links and the hand-over from a second start, `closing.rs` saving before the window closes, `drafts.rs` the typed text kept on disk for a log-out or a crash, `dock.rs` the same for Quit in the macOS Dock. An `Observer` callback runs on the engine's thread and must not open or close a workspace in the hub; it may ask for its state. `testing.rs` has the variables that keep a test run away from the user's data: set `OPENBOARD_TEST_FOLDER` for anything that joins or hosts. `docs/TEAMS.md` is the guide for users; keep it in step with the screens.
- `app/src/unsaved.ts` keeps what is typed into a work item's title and notes, by user, workspace, item and field, until the store has answered with exactly that text. In the desktop app it also keeps them on disk, and saves them at the next start if the app ended first. A field that edits either one goes through it, never straight to a save. Changes to work items go to the store one at a time through `inTurn` in `model.ts`, bound to the workspace they began in.
- `app/tests/` `e2e.mjs` drives the desktop app and `web.mjs` the browser client; `web-edits.mjs` checks what the browser client does with edits when a save fails or another user signs in. `screens.mjs` has the screenshots and text summaries of the first two, `team-server.mjs` the server and browser of the last two. `team.mjs` runs two real desktop apps, a real server and a browser together on Windows, and compares their whole stores and History; `team-screens.mjs` checks the desktop app's team screens in a headless browser, on the shell that `fake-shell.mjs` stands in for.
- `docs/legacy/NATIVE-APPS.md` describes how each screen of the native apps (SwiftUI, GTK 4, WinUI 3) behaved and why; read it when changing a screen. It names the last commit that had `mac/`, `linux/` and `windows/`, for reading their source with `git show`.
- `FEATURE_PARITY.md` the feature matrix of the Tauri app beside the native apps it replaced.
- `site/` the website: one landing page, plain HTML/CSS/JS with no build step.

## Rules

- Every rule lives in the core and gets a test there first. The apps and the server call the core; they never re-implement a rule.
- New fields get a migration appended to `MIGRATIONS` in `db.rs` with a default value, so existing data keeps loading. Bump the export `VERSION` in `transfer.rs` when the file shape changes, and keep importing older versions.
- Every write to synced data goes through the write helpers in `db.rs`, which record it in the change feed (`feed.rs`). Sync, connectors and History depend on the feed being complete.
- Agent claims: a task's `agent` and `agent_session` (`working`, `blocked`, `idle`, or empty) change only through `claim_task`, `release_task`, and `set_agent_session` in `store.rs`, which take an expected owner (agent name and claim key) and check it inside the transaction. The claim key (`agent_claim`, made by `claim_task` and cleared when the claim ends) tells apart two sessions with one agent name; only the `claim_task` answer shows it, and it is never exported or sent over the JSON bridge. Every agent is its own process with its own connection, so the store opens its connection with `BEGIN IMMEDIATE` as the default: a write transaction takes the file's write lock before it reads, and a store method that changes tasks, lanes, or their order reads what it changes inside its transaction. `upsert_task` leaves both columns alone on an existing row, so a save from an older copy can't undo a claim. Every path that finishes or archives a task (moves, lane retypes and deletes, archive) ends its claim through `end_claim_if_finished`. Import keeps a claim live in the store, brings a file's held claims in as `idle`, and drops invalid names. The apps show who holds an item and can release it (naming the agent they show); they never claim.
- Lanes: every project has one Backlog lane plus board lanes typed To Do, In Progress, or Done. A task's status is always its lane's type; Rust keeps them in sync.

## Build and check

From the repository root, after `pnpm install && pnpm build` in `app/`:

```
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

For a change to the desktop app, also run its end-to-end checks on Windows: `pnpm tauri build --debug --no-bundle` in `app/`, `cargo build -p openboard-cli`, then `pnpm e2e` (`app/tests/e2e.mjs`). They start the real app against stores in a temporary folder, drive it over WebView2's debugging port with Playwright, check the store with the `openboard` command, print `PASS` and `FAIL` lines, and save light and dark JPEG screenshots of every screen with a text summary of each (`<screen>.txt`, all in `screens.txt`: visible headings, controls, labels, element counts and console errors). Read the summaries first, and open a screenshot only when the layout or colour itself is in question; a failed check leaves `failed-<check>.jpg` and `.txt`. Start a new session for each new UI task, so screenshots from earlier tasks do not fill the context. The app window opens on a second monitor without taking focus, and the consoles stay hidden.

Run the browser checks after a change to the server, its contract, or anything in `app/src/` that a browser shows too, on any platform: `pnpm build` in `app/`, `cargo build -p openboard-server` (it embeds what `pnpm build` made, so in this order), then `pnpm e2e:web [output folder]` (`app/tests/web.mjs`). They start the real server on a free port with its data in the output folder and drive it headless, with two people in two browser contexts, in about half a minute. They print how long each change takes to reach the other person, which must stay under a second, and fail on any console error. The output is like that of `pnpm e2e`. They use an installed Chromium of Playwright, Edge or Chrome; `OPENBOARD_E2E_BROWSER` chooses one. Run `pnpm e2e:web-edits` (`app/tests/web-edits.mjs`) as well: it holds back and fails single requests, ends sessions and signs others in, and checks that nothing typed is lost or saved as somebody else.

After a change to the desktop app's team screens (joining, hosting, sharing, sync status, Settings › Workspace and Hosting), run `pnpm build` and `pnpm e2e:team-screens [output folder]` (`app/tests/team-screens.mjs`), on any platform. It needs no server and no Tauri: `fake-shell.mjs` answers the shell's commands by the contract in `SYNC.md`, so a change to the contract changes it too. It shows every screen and state in about a quarter of a minute, with the same output as the others. It says nothing about the real shell.

After a change to the shell's team side, `sync/`, the server's sync requests or `core/src/sync/`, also run `pnpm e2e:team [output folder]` (`app/tests/team.mjs`) on Windows, after the builds for `pnpm e2e` and `cargo build -p openboard-server`. Its two parts run side by side in about a minute, each app with a data folder of its own; `OPENBOARD_E2E_ONLY=host` or `server` runs one. It measures how long a change takes to show for the others, which must stay under a second (`OPENBOARD_E2E_BUILD=release` measures a release build).

A change is done when all three commands pass, and the end-to-end checks for what it touches. CI (`.github/workflows/ci.yml`) runs the same commands and the browser checks on Linux; `desktop.yml` runs the tests on Windows and macOS too, when the app or the core changes on main. The real store is the user's data: test against `--store` or `OPENBOARD_STORE` on a copy in a temporary folder.
