# OpenBoard desktop app

The Tauri 2 desktop app: a React and TypeScript front end (`src/`) over the Rust core, reached through one Tauri command, `store_call` (`src-tauri/src/lib.rs`). See `docs/architecture/PLAN.md` for where it's going.

```
pnpm install
pnpm tauri dev                          # run with hot reload
pnpm tauri build --debug --no-bundle    # build target/debug/openboard-desktop
```

The app opens the same store as the `openboard` command. Set `OPENBOARD_STORE` to a copy in a temporary folder when trying things out, so your real data stays untouched.
