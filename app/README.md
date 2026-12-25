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
