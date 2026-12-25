# ADR 0005: The server exposes core methods under an allow-list

- Status: accepted
- Date: 2026-12-25

## Context

The browser client needs everything the screens do in the desktop app. Those screens already call the core through one JSON bridge (`core/src/ffi.rs`), a method name with JSON arguments. The server needs an HTTP API, a permission check on every call, and a name to write into History.

## Decision

- **The API is the bridge.** `POST /api/v1/workspaces/{id}/call/{method}` runs a bridge method, so `HttpBackend` and `TauriBackend` send the same calls. Accounts, members and invites are ordinary REST requests beside it. The full contract is [SERVER-API.md](../architecture/SERVER-API.md).
- **An allow-list decides.** Each method is listed with the role it needs and how to find the projects it touches. A method that isn't listed can't be called. The lookup, the check and the call happen under one lock per workspace.
- **History names a handle.** Each user has a unique, permanent handle, and the server writes it as the actor.
- **Cookies, not tokens, for browsers.** Sessions are random tokens in an `HttpOnly` cookie, stored hashed, so signing out or removing a user takes effect at once.
- **Live updates carry only a revision.** The WebSocket says that the workspace changed; the client reads again. No data goes through it, so it needs no filtering by permission.
- **A setup code protects a fresh server.** The first account needs a code from the server's log.

## Alternatives considered

- **A REST resource per entity.** More familiar to outside callers, but a second API surface over the same 60 methods, to write, test and keep in step. Phase 5 gives outside callers MCP and tokens.
- **The change feed over the WebSocket.** Phase 3 needs it for sync. For an online-only browser it would add filtering and merging in TypeScript for no gain.
- **JSON Web Tokens.** Can't be revoked without the server state they are meant to avoid.
- **User ids as actors.** Stay right after a rename, but make History unreadable in exports and in the `openboard` command.

## Consequences

- A new bridge method needs a line in the server's list before browsers can use it.
- Each change makes every connected browser read its screen again. This is fine for a team; a large workspace may need finer messages later.
- One lock per workspace means calls to one workspace run one after another, which SQLite does for writes anyway.
- Git commits can't be resolved on the server, because repository paths belong to one machine.
