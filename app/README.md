# OpenBoard app

The Tauri 2 desktop app, and the same screens in a browser on a team server. A React and TypeScript front end (`src/`) sits over the Rust core. On the desktop it reaches the core through one Tauri command, `store_call` (`src-tauri/src/lib.rs`). See `docs/architecture/PLAN.md` for where it's going.

```
pnpm install
pnpm tauri dev                          # run with hot reload
pnpm tauri build --debug --no-bundle    # build target/debug/openboard-desktop
```

The app opens the same store as the `openboard` command. Set `OPENBOARD_STORE` to a copy in a temporary folder when trying things out, so your real data stays untouched.

## In a browser

`pnpm build` makes one `dist/` for both. `src/host.ts` looks once, at the start, whether the page runs in the Tauri shell, and picks the desktop's parts or the browser's; the screens ask what is there (`desktop`, `server`) and never which platform it is. In a browser, data goes to `openboard-server` over [its HTTP API](../docs/architecture/SERVER-API.md) (`src/backend/http.ts`), and a WebSocket says when somebody changed something (`src/backend/live.ts`).

To work on it with hot reload, start `openboard-server` (it listens on `http://localhost:7440`), then:

```
pnpm dev                                # http://localhost:1420
```

The dev server passes `/api` on to `http://localhost:7440`, the WebSocket included. Set `OPENBOARD_SERVER` to use a server at another address. Invite links point at the address the page was opened with, so they work through the dev server too.

A few files are about the browser only. `src/session.ts` keeps who is signed in, the screens before the app (`src/setup/`) and what happens when somebody's access changes. `src/permissions.ts` answers what the user may do, so that a control they can't use doesn't show; the server checks every call itself.

## Team servers

The desktop app can join a team server or host one itself; [Working with a team](../docs/TEAMS.md) is the guide for users. The Rust side is in `src-tauri/src/`: `desk.rs` keeps the workspaces and the open store and answers what `openboard-sync` asks of the shell, `hosting.rs` runs the embedded server, `links.rs` takes `teamboard://` links, and `closing.rs` lets the page save before the window goes away. The calls between the page and the shell are in [SYNC.md](../docs/architecture/SYNC.md).

To try it without touching your own workspaces, sign-ins or running app, give each app a data folder of its own:

```
OPENBOARD_TEST_FOLDER=/tmp/one pnpm tauri dev
```

In such a run, sign-ins are kept in files in that folder, a hosted server listens on this computer only, and links aren't handed to an app that already runs. `src-tauri/src/testing.rs` describes the variables.

## End-to-end checks

```
pnpm e2e                                # the desktop app, on Windows
pnpm e2e:team                           # two desktop apps, a server and a browser at work together, on Windows
pnpm e2e:web                            # the browser client on a real server, on any platform
pnpm e2e:team-screens                   # the desktop app's team screens on a stand-in for its shell, on any platform
```

Build what they start first; `AGENTS.md` at the root has the commands. Each takes an output folder, prints `PASS` and `FAIL` lines, and saves screenshots with a text summary of each screen. `pnpm e2e:web` signs two people in from two separate browser contexts and measures how long a change by one takes to show for the other. It uses an installed Chromium of Playwright, Edge or Chrome, whichever it finds first. To choose, set `OPENBOARD_E2E_BROWSER` to `chromium`, `msedge`, `chrome` or the path of a program.
