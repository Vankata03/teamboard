# Contributing

Thanks for helping. This fork is turning OpenBoard into one cross-platform app with a server a team
can host itself; [`docs/architecture/PLAN.md`](docs/architecture/PLAN.md) says in which order. Changes
that keep it lean are the easiest to take.

## Finding something to work on

[`FEATURE_PARITY.md`](FEATURE_PARITY.md) is a good place to start. It compares the desktop
app (the Tauri column) with the native apps it replaced: ✅ done, ◐ partly done (what's missing is in
the cell), ❌ not there yet. Each ◐ or ❌ in the Tauri column is work someone can pick up;
[`docs/legacy/NATIVE-APPS.md`](docs/legacy/NATIVE-APPS.md) says how the Mac app did it. Open an issue saying which row you're
taking, so two people don't build the same thing.

## Before you start

- **Bugs:** open an issue with what you did, what you expected, and what happened. A screenshot
  helps for anything you see.
- **Features:** open an issue first, so we can agree it fits before you write it.
- **Small fixes** (typos, wording, a broken link) can go straight to a pull request.

## Making a change

1. Run it: `pnpm install && pnpm tauri dev` in `app/`, with `OPENBOARD_STORE` set to a file in a
   temporary folder (see [Build from source](README.md#build-from-source)).
2. Rules and data changes go in the Rust core (`core/`), each with a test:
   `cargo test -p openboard-core`.
3. A new stored field needs a migration appended to `MIGRATIONS` in `core/src/db.rs`, so existing
   data keeps loading.
4. UI changes: on Windows, run the end-to-end checks and look at the light and dark screenshots
   they save (the commands are under "Build and check" in `AGENTS.md`). On macOS and Linux, look at
   the app in both modes.
5. Every new action gets a menu item and a keyboard shortcut (`app/src/commands.ts`).

The second half of `AGENTS.md` (Working on OpenBoard's code) is the map of the code and its rules;
it's written for AI agents, and it's just as useful for people.

Tests use stores in a temporary folder; they never touch your real data.

## Pull requests

Small pull requests get reviewed quickly; large ones wait. Each one should be something a reviewer
can read in one sitting.

### One thing per pull request

- A pull request does one thing: one fix, one feature, or one refactor. If you notice something else
  along the way, open a separate pull request (or an issue) for it.
- A change to the core and to the app that uses it may go together.
- Branch from `main`, not from another unmerged branch. Don't stack pull requests on top of each
  other: if one depends on another, wait until the first is merged, then rebase on `main`.
- Don't mix in unrelated formatting, renames, or moved files; they hide the real change.
- Write a sentence or two on what changed and why.

### Title prefix

Start the title with the part of OpenBoard it changes, then a colon:

| Prefix     | For                                                                 |
|------------|---------------------------------------------------------------------|
| `Core:`    | the Rust core in `core/`: rules, storage, migrations, export/import |
| `App:`     | the desktop app in `app/`                                           |
| `Agents:`  | the `openboard` command and MCP server, and `AGENTS.md`             |
| `Site:`    | the website in `site/`                                              |
| `Docs:`    | the README, this guide, and other documentation                     |
| `Build:`   | `app/scripts/`, CI workflows, and packaging                         |

The release notes are made from these titles, so write them so they read well as a changelog line:
"App: Add due-date reminders", not "fix stuff". If a pull request seems to need two prefixes, it
probably should be two pull requests.

### Screenshots and recordings

If a pull request changes anything you can see, attach screenshots of before and after, in light
and dark mode. If it changes movement or interaction (dragging, animations, transitions, hover
states), also attach a screen recording if you can. Pull requests with visual changes and nothing
to look at will wait until they have one.

### Before you open it

- `cargo fmt --all --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings` and
  `cargo test --locked --workspace` pass (after `pnpm install && pnpm build` in `app/`).
- If you added or finished a feature, its row in `FEATURE_PARITY.md` says so.
- The branch is up to date with `main`.

By contributing you agree that your work is released under the [MIT license](LICENSE).
