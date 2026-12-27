<p align="center">
  <img src="site/shared/icons/columns-light.png" alt="" width="96" height="96">
</p>

<h1 align="center">OpenBoard</h1>

<p align="center"><b>Plan. Organize. Execute.</b><br>
A small, local project manager for Mac, Windows and Linux, with room for your AI agents.</p>

<p align="center">
  <a href="#install">Download</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="https://igorsyrbu.github.io/openboard/">Website</a>
</p>

<p align="center"><img src="site/shared/shots/readme-board.webp" alt="OpenBoard: a project's board in Kanban, with its modules and labels in the sidebar on a lavender theme." width="900"></p>

No accounts, no cloud, no seats. Your data stays in one file on your computer, and you can export it as
JSON whenever you like.

This is a fork of [igorsyrbu/openboard](https://github.com/igorsyrbu/openboard), which has native apps for
each platform. Here one [Tauri](https://tauri.app) app runs on all three, on the same Rust
core and the same data file. A team can also host a server of its own and use the same app in the
browser, with accounts, roles and live updates: [Running a team server](docs/SELF-HOSTING.md) is the
guide. The desktop app can join such a server or be one itself, and keeps working offline:
[Working with a team](docs/TEAMS.md).

## Features

- **Kanban or List.** Backlog as the first column, your own lanes after it. Drag a card and the
  lane makes room; ⌘] and ⌘[ move it a lane, ⌘↩ marks it done.
- **Work items** with ids like `WEB-12`, four types, five priorities, colored labels, due dates,
  modules, and notes. Click a title to rename it in place (⇧⌘R).
- **Task panel** beside the board with Details and **History**: every change to a work item, one
  entry per change, what it was and what it became, with the time.
- **Projects as spaces.** The sidebar shows one project at a time: Overview, Work items, Modules,
  and Labels, then pins and folding sections. Swipe two fingers, or press the mouse's back and
  forward buttons, to change project (⌥⌘→, ⌃1–⌃9) and the window takes its colors.
- **A theme per project**: up to three colors, a light or dark sidebar, transparency, and grain,
  with an SF Symbol or any emoji as its icon (⇧⌘T, ⌃⌘I).
- **Home** (⌘0): what's overdue, due this week, and in progress across every project. Each
  project's Overview, Modules, and Labels show how much is done.
- **⌘K** searches every project (titles, ids, notes, labels, modules; words in any order, any
  language), finds settings, and runs commands.
- **Window**: ⌘S hides the sidebar and the window buttons with it, and it peeks in from the left
  edge; the sidebar resizes by its edge; the page sits in a frame on the theme (⌥⌘F). Liquid Glass
  on macOS 26, or solid: one setting for the interface, one for cards.
- **Git commits**: link a local working tree in Project Settings, then enter a commit ID on a
  task. Git supplies its full hash and exact committer timestamp, including timezone. The UI
  shows seven characters; Copy Full Commit ID (⌥⌘C) copies the full hash. The timestamp is
  read-only and right-aligned. The card shows Completed, Committed, and Commit ID with
  matching property-row separators; dates use `dd MMM yyyy HH:mm` in the local timezone.
  Click the ID to copy the full hash; right-click to change it.
  Hide the commit date with ⌥⌘D. Settings > General > Open commits in selects OpenBoard,
  GitHub, or GitNav (requires its commit-link handler). Creation and update timestamps
  remain in History. Agents use
  `openboard repository WEB /path/to/repo` and `--commit-id abc1234` (`--no-commit-id` unlinks).
  Export format 10 retains resolved commits; repository paths stay local to this machine.
- **Archive** work items: off the board and out of search, history kept, back in a click.
- **Your data**: one SQLite file, export everything or one project as JSON (⇧⌘E, ⌥⌘E), import
  merged or replacing (⇧⌘I), and a daily JSON backup.
- **Settings**: light, dark, or system; accent color; card density and what cards show; ten app
  icons in black and white.
- **Agents**: the `openboard` command and its MCP server let Claude, Codex, or any agent list,
  add, edit, move, and archive work items, and claim one so two agents never take the same item;
  cards show which agent holds it. The app shows each change within a second. See
  [AGENTS.md](AGENTS.md).
- **Keyboard first**: every action has a menu item and a shortcut.

Try it with test data: File › Import… and pick `samples/sample-data.json`.

## Install

Each download has the app and the `openboard` command for agents.

| | Download | Needs |
| --- | --- | --- |
| macOS | [OpenBoard.dmg](../../releases/latest/download/OpenBoard.dmg) | Apple silicon, macOS 15 or later |
| Windows | [OpenBoard-windows-x64-setup.exe](../../releases/latest/download/OpenBoard-windows-x64-setup.exe), or [for ARM](../../releases/latest/download/OpenBoard-windows-arm64-setup.exe) | Windows 10 or later |
| Debian, Ubuntu | [OpenBoard-linux-amd64.deb](../../releases/latest/download/OpenBoard-linux-amd64.deb) | Ubuntu 22.04 or Debian 12, or later |
| Fedora, openSUSE | [OpenBoard-linux-x86_64.rpm](../../releases/latest/download/OpenBoard-linux-x86_64.rpm) | WebKitGTK 4.1 |

**macOS:** open the DMG and drag OpenBoard into Applications. The app isn't notarized, so the first
time you open it macOS says it can't check the developer: open System Settings › Privacy & Security,
scroll down, and click **Open Anyway**. You only do this once.

**Windows:** the installer isn't signed, so SmartScreen may stop it: click **More info**, then **Run
anyway**. It installs for your user only, in `%LOCALAPPDATA%\OpenBoard`.

**Linux:** `sudo apt install ./OpenBoard-linux-amd64.deb`, or `sudo dnf install` with the rpm.

To update, install the new version over the old one. Your data stays where it is:

| | Data file |
| --- | --- |
| macOS | `~/Library/Application Support/OpenBoard/OpenBoard.sqlite` |
| Windows | `%APPDATA%\OpenBoard\OpenBoard.sqlite` |
| Linux | `~/.local/share/OpenBoard/OpenBoard.sqlite` |

The app keeps a daily JSON backup in `Backups` beside it. The native apps used the same file, so the
desktop app opens what they saved. Settings › Agents puts the `openboard` command on your PATH.

### WSL

From WSL, run the Windows `openboard.exe` directly through WSL interop rather than installing
the Linux `openboard` binary:

```bash
claude mcp add openboard -- /mnt/c/Users/you/AppData/Local/OpenBoard/openboard.exe mcp
```

Installing the Linux binary inside WSL quietly uses its own store under `~/.local/share/OpenBoard/`,
so edits never appear in the Windows app. Pointing the Linux binary at `/mnt/c/...` with `--store`
is also unsafe because SQLite WAL mode is not safe across the WSL filesystem bridge. Running the
Windows `.exe` from WSL avoids both issues and talks directly to the Windows app's store.

## Build from source

You need [Rust](https://rustup.rs) 1.91 or later, [Node.js](https://nodejs.org) 24, [pnpm](https://pnpm.io)
12, and [Tauri's prerequisites](https://v2.tauri.app/start/prerequisites/) for your system: the Xcode
Command Line Tools on macOS, the Visual Studio C++ build tools on Windows, WebKitGTK 4.1 and the
build tools on Linux.

```bash
git clone <this repository>
cd <its folder>/app
pnpm install
pnpm tauri dev      # run it, reloading as you edit
pnpm bundle         # build the installers, with the openboard command inside
```

The installers go to `target/release/bundle/` at the repository root. The app you build opens your
real data; set `OPENBOARD_STORE` to another file to try things out. [app/README.md](app/README.md) has
more.

## Agents

```bash
openboard help                                  # the guide, for people and agents
openboard add WEB "Fix the footer links" --label Bug
openboard claim WEB-12 --agent claude              # no other agent can take it now
claude mcp add openboard -- openboard mcp       # or any MCP client
```

Agents use the same names and rules as the app, and archive instead of delete. The full guide is
[AGENTS.md](AGENTS.md).

## How it's built

```text
Desktop app (app/): React and TypeScript in a Tauri window
   |  JSON calls (core/src/ffi.rs)
Rust core (core/): models, rules, SQLite, export and import, the agent command
```

The website is in [site/](site/README.md). The second half of [AGENTS.md](AGENTS.md) is the map of the code and its
rules, for people and agents changing it.

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Repo activity

![OpenBoard Repo Activity](https://repobeats.axiom.co/api/embed/c986704891da7946e12423e900b9b187aec0a350.svg "Repobeats analytics image")

## The people behind OpenBoard

<a href="https://github.com/igorsyrbu/openboard/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=igorsyrbu/openboard" alt="OpenBoard contributors">
</a>

## License

[MIT](LICENSE). Copyright igorsyrbu and OpenBoard contributors; the native Mac, Windows and Linux
apps this fork started from are in its history (see [docs/legacy](docs/legacy/NATIVE-APPS.md)).
