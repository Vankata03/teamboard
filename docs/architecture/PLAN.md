# Architecture plan: cross-platform app and team server

Status: proposed on 2026-12-16; Phases 1 and 2 were reached on 2026-12-25. Decisions behind it: [ADR 0001](../adr/0001-one-tauri-app-replaces-native-apps.md), [ADR 0002](../adr/0002-self-hosted-first-tenancy-ready.md), [ADR 0003](../adr/0003-local-first-sync-over-the-change-feed.md), [ADR 0004](../adr/0004-workspaces-local-joined-or-hosted.md), [ADR 0005](../adr/0005-server-calls-core-methods-under-an-allow-list.md), [ADR 0006](../adr/0006-the-server-merges-and-clients-take-its-state.md).

This fork turns OpenBoard from a single-person app with three native front ends into one cross-platform app that a team can share through a server it hosts itself. The desktop app keeps working offline. The server is built so that a managed, multi-tenant service can come later without a rewrite.

## Goals

- One user interface for macOS, Windows, Linux and the browser.
- A first-run setup that asks how to work: local only, join a team server, or host one from this app. All three stay supported, side by side, in one app.
- A server that a team runs itself, with accounts, roles and live updates.
- Desktop clients that work offline and sync when they reconnect.
- AI agents (MCP and the command) working against both a local store and the server.
- A path to a managed service later, without choosing it now.

## Non-goals for now

- Billing, plans, and sign-up for strangers.
- Mobile apps. Tauri 2 can build for iOS and Android later from the same front end.
- Offline use in the browser. The web client is online only at first.
- A Postgres backend. See [Storage](#storage).

## What exists today

The Rust core (`core/`, about 17,000 lines) already holds every rule, and most of what sync needs:

| Piece | File | Use in this plan |
| --- | --- | --- |
| Rules, models, SQLite store | `store.rs`, `model.rs`, `db.rs` | Unchanged core of the desktop app and of each server workspace. |
| Change feed (one row per write) | `feed.rs` | The sync stream between devices and the server. |
| Hybrid logical clock | `clock.rs` | Orders edits across devices; refuses clocks more than a day ahead. |
| Apply with per-field "newest wins" | `apply.rs` | Merges incoming changes; keeps losing edits in History as `older`; renumbers `WEB-13` made on two devices. |
| Discard unsent local changes | `discard.rs` | Rolls back local edits that the server refuses. |
| Agent tools, MCP, command | `agent.rs`, `cli.rs` | Kept for local use; exposed remotely by the server later. |
| Connectors | `connector/` | Kept on the desktop; server-side use waits for a sandbox. |
| JSON bridge | `ffi.rs` | `ffi::call` and `ffi::connector_call` serve the Tauri app. The server runs the same methods for browsers, those on its allow-list. |
| Visibility | `scope.rs` | Which projects an id belongs to, and reads that leave hidden projects out, for the server's permission checks. |
| Team server | `server/` | Accounts, workspaces, roles, the HTTP API and live updates for browsers (ADR 0005). Its side of device sync is `sync.rs`. |
| Device sync | `core/src/sync/`, `sync/` | The merging on both sides, and the client: connections, the loop, joining, sharing, claims. |

The three native apps (`mac/`, `linux/`, `windows/`) left the tree on 2026-12-25, when the Tauri app reached parity with the Mac app. `docs/legacy/NATIVE-APPS.md` describes how they behaved and names the last commit that has them.

## Target layout

All of these exist. The desktop shell doesn't use `sync/` yet.

```
core/            openboard-core: rules, models, SQLite store, feed, apply (no UI, no network)
sync/            openboard-sync: the client side of a team server, with the sync loop
server/          openboard-server: axum HTTP and WebSocket server, accounts, roles, workspaces;
                 a library the desktop app embeds to host, plus a binary for Docker
app/             the one front end (React, TypeScript, Vite single-page app) in src/
  src-tauri/     the desktop shell: Tauri 2 commands over openboard-core and openboard-sync
cli/             the openboard command and local MCP server
```

### The front end

`app/` is a static single-page app with no server-side rendering, so the same build runs in two places:

- **Desktop:** inside Tauri. It calls the local store through Tauri commands, and the sync loop runs in Rust in the background.
- **Browser:** served by `openboard-server`. It calls the server's HTTP API and listens on a WebSocket for changes.

The front end reaches data through one TypeScript interface, `Backend`, with two implementations: `TauriBackend` and `HttpBackend`. Screens never know which one they have: `app/src/host.ts` picks it once, when the page starts. Both send the methods of the core's JSON bridge by name (`tasks`, `update_task_from`, …), the desktop through a Tauri command and the browser through `POST /api/v1/workspaces/{id}/call/{method}`, so the server needs no second API for the same work ([ADR 0005](../adr/0005-server-calls-core-methods-under-an-allow-list.md), [SERVER-API.md](SERVER-API.md)).

Framework: React with TypeScript, chosen on 2026-12-16 over Svelte for its ecosystem and agent support. The desktop shell reaches the store through one Tauri command, `store_call`, that runs the core's JSON bridge (`openboard_core::ffi::call`), so the front end calls store methods by their existing names.

## Workspaces and setup

A **workspace** is the unit the desktop app opens: a set of projects with one store file. The app can hold several workspaces and switches between them, as Slack switches between teams. Each workspace is one of three kinds:

| Kind | Where the data lives | Who can use it | Needs a network |
| --- | --- | --- | --- |
| **Local** | One store file on this machine | This user | No |
| **Joined** | A replica store file on this machine, synced with a server elsewhere | The server's members | Only to sync |
| **Hosted** | A workspace store file served by the server built into this app | This user and the teammates they invite | Teammates reach this machine |

All three use the same store file format and the same `ProjectStore`. A local workspace is a joined workspace with no server attached, so the kinds differ only in what's bound to the store: nothing, the sync loop, or the embedded server.

### First-run setup

The first screen asks how to start, with three choices:

1. **Just me, on this computer.** Creates a local workspace. No account, works as the app does today.
2. **Join a team server.** Takes a server address or an invite link, then sign-in. Creates a joined workspace and pulls its data.
3. **Host a team server here.** Creates the owner account and a hosted workspace, starts the embedded server, and shows an invite link to send to teammates.

Setup creates the first workspace only. **Add workspace** in the workspace switcher runs the same three choices later.

### Moving between kinds

- **Local to hosted or joined:** "Share this workspace" uploads a local workspace to a server, either the embedded one or a remote one where the user may create workspaces. The upload sends a full export (the existing export format) and the server imports it into a new workspace file; the device then binds to it at the server's current sequence. A full export, not the feed, because data from before the feed existed isn't in it.
- **Hosted to a dedicated server:** the embedded server and the Docker image use the same data folder layout (server database plus workspace files). Moving off the desktop means copying that folder to the Docker volume and pointing members at the new address.
- **Joined to local:** "Leave server" keeps the replica as a local workspace, a copy that no longer syncs.

### Hosting from the desktop app

The embedded server is the same `openboard-server` library the Docker image runs, started inside the Tauri process. What differs is the setting it runs in:

- **Availability.** Teammates sync only while the host machine is on and awake. Their apps keep working offline in the meantime (ADR 0003), so a sleeping host delays sync but loses nothing. The app warns about this and offers to keep the machine awake while hosting.
- **Reachability.** The server listens on the local network by default. Reaching it from outside needs a tunnel or a mesh VPN (Tailscale, for example) or a port forward; the app documents these and never opens router ports by itself.
- **Encryption.** The embedded server always serves HTTPS with a certificate it generates. The invite link carries the certificate's fingerprint, and joining clients pin it, so there's no certificate authority to set up and no plain HTTP on the network.
- **The host's own access.** The host's app syncs with its own server over the loopback address like any member, so the host is an ordinary owner and not a special case, and it can work while its server is off.
- **Firewall prompts.** macOS and Windows ask once whether the app may accept incoming connections. Setup explains this before it happens.

### Invite links

An invite link holds the server address, a one-time invite token, and (for an embedded server) the certificate fingerprint, for example `teamboard://join?server=https://192.168.1.20:7443&invite=…&cert=sha256:…`. Opening it starts the Join flow with everything filled in. An invite gives a role, expires, and can be revoked.

## Storage

**Desktop:** one SQLite file per workspace. A local workspace is exactly today's store.

**Server:** one SQLite file per workspace, opened through the same `ProjectStore`, plus one server database for accounts, memberships, sessions, devices and tokens.

A workspace file is exactly the store the desktop uses, so every rule, migration, export and import works on the server unchanged. Isolation between workspaces is physical: a query can't leak into another workspace because the other workspace is a different file. The same layout works for a managed service later (one file per tenant, as with Turso or LiteFS), so the tenancy seam costs nothing now.

This replaces the earlier idea of adding a `workspace_id` column to every table. If a single shared Postgres database is ever required, that becomes a storage trait between the rules and `db.rs`; nothing in this plan blocks it.

## Accounts and permissions

The server database holds, or will hold where a phase is named:

- **users:** email, display name, password hash (Argon2id), and the permanent handle that History names.
- **workspaces:** name and id, which gives the path of the store file.
- **memberships:** user, workspace, role.
- **project grants:** optional per-project role that narrows a member's or viewer's role, down to hiding the project. Owners and admins are not narrowed.
- **sessions and invites:** only the hash of each token.
- **devices:** a desktop client registered to a user, with its sync token and the core's device id (Phase 3).
- **tokens:** personal access tokens for agents and scripts, with scopes (Phase 5).

Roles: `owner`, `admin`, `member` (read and write), `viewer` (read only). Every permission check runs on the server before a change reaches the workspace store. The app hides controls a role can't use, but it never decides.

Sign-in is by email and password, with a session cookie in the browser. Sign-in through OIDC (Google, Microsoft, Authentik, Keycloak) is planned and not built; it adds an OIDC subject to users. The first account on a fresh server needs the setup code from the server's log, and becomes the owner of the first workspace and the server's administrator. Everybody else joins through an invite.

## Sync

The contract is [SYNC.md](SYNC.md). It is versioned (`/sync/v1`) from the first release, because self-hosted servers and desktop clients will run different versions.

### Push and pull

One request does both.

1. The client sends its own change lines after the last ones the server answered for.
2. The server checks each line against the user's permissions, sets `actor` to the user, and merges it with `apply`: the newest clock wins per field, and a refused line gets a reason.
3. The answer has the current rows of everything that changed since the client last asked, what is gone, and the new History entries, for the projects the user can see. The client replaces its rows and puts unsent edits back on top ([ADR 0006](../adr/0006-the-server-merges-and-clients-take-its-state.md)).
4. Projects the client doesn't have are loaded whole, and a digest shows when its copy differs from the server's.
5. A WebSocket message tells connected clients that something changed, so they ask at once instead of polling.

### Offline

- A desktop client works against its local store with no server present. Its feed collects changes until the next push.
- The hybrid clock orders edits made offline. A losing edit stays in History as `older`, so nothing is lost silently.
- Of two items made offline with one number, the one that reaches the server later gets a new number.

### Hard cases

- **Lost access.** The server leaves the project out of the answer, and the client forgets it: its rows, History and feed rows are deleted without a trace in what is sent.
- **Refused offline work.** Refused edits go to a list the user can read and copy from, and the item shows the server's state again.
- **Claims** are calls to the server on a synced store; an offline client can't claim.
- **History size.** Every device keeps full History, and the server's feed isn't compacted yet.

## Team features

These come after sync works, as ordinary core changes (migration, rules, tests first):

- **Assignee:** a user id on a task, from the workspace's members.
- **Comments:** a new synced entity (task, author, Markdown body, created and edited clocks).
- **Mentions:** `@name` in comments and notes; notifications in the app first, email later.
- **Activity:** the existing History, with actors resolved to user names.

Members, which the current design rules out ("no members"), become part of the product here. Dashboards and analytics stay out.

## Agents

- **Local:** unchanged. The command and `openboard mcp` work on the local store, and their changes sync like any other.
- **Remote:** the server serves MCP over Streamable HTTP and the same tools over its HTTP API, authorized with a personal access token. History records the actor as the user plus the agent name, for example `sam/claude`.
- **Claims:** server-wide, as described under Sync.

## Connectors

- **Desktop:** unchanged. Connectors run locally with their manifest permissions, and secrets stay in the system's password store.
- **Self-hosted server:** off at first. Later the admin installs connectors on the server; each runs as its own process per workspace, with the permissions its manifest asks for. Secrets are encrypted in the server database with a key from the server's environment.
- **Managed service:** never runs arbitrary connector programs on shared machines. Options then are a WebAssembly sandbox, a container per run, or integrations written and run by the service itself.

## Deployment

- One `openboard-server` binary that serves the web app, the API and the WebSocket, and later sync.
- A Docker image, published with each release, with one volume for the server database and the workspace files.
- Backup: `openboard-server backup` copies every database safely while the server runs. Copying the volume by hand is safe only while it is stopped.
- HTTPS through a reverse proxy; the server itself speaks plain HTTP. `deploy/` has a Compose example with Caddy, and [SELF-HOSTING.md](../SELF-HOSTING.md) is the guide.

## Phases

Each phase ends with a working product.

### Phase 0: Fork setup

- Detach the fork from the upstream network and pick a product name, so the fork isn't confused with upstream OpenBoard. Keep the MIT license and its copyright notice.
- Set up CI for the new layout: Rust format, Clippy, tests, and the front end's lint and tests.
- Done when: CI is green on the current code under the new layout.

### Phase 1: One desktop app, local only

- Tauri 2 shell over `openboard-core`; `TauriBackend`.
- Rebuild the screens: sidebar and projects, Board, List, task panel, Markdown notes editor, ⌘K search and command palette, Settings, export and import, themes, keyboard shortcuts.
- The workspace switcher and first-run setup, with **Just me** working and the two team choices shown but not yet available.
- Use `FEATURE_PARITY.md` as the checklist, with a new column for the Tauri app.
- Done when: every row the Mac app has is ✅ in the Tauri app on macOS, Windows and Linux. Then delete `mac/`, `linux/`, `windows/`, the C ABI in `ffi.rs` (keeping its JSON bridge), and UniFFI.
- Reached on 2026-12-25, with one limit: the app was used end to end on Windows only. On macOS and Linux, CI installs it and checks that it starts and draws the store; nobody has gone through its screens there yet.

### Phase 2: Server, browser only

- `openboard-server` with accounts, workspaces, roles, sessions, and the HTTP API; `HttpBackend`.
- Live updates over WebSocket.
- Docker image.
- Done when: a team can sign in from browsers, share one workspace, and see each other's changes within a second.
- Reached on 2026-12-25. `app/tests/web.mjs` is the test of it: two people sign in from two browser contexts, one through setup and one through an invite, and each sees what the other creates, edits and drags. On one computer that took about 30 ms; a network adds its own delay. CI runs it with every change.
- Limits:
  - Sign-in through OIDC isn't built, only email and password. The server sends no email, so invite links are passed on by hand and a forgotten password needs the server's operator.
  - The browser client was tested in Chromium only. Nobody has tried it in Safari or Firefox yet.
  - The server has time limits for receiving a request, but none for a client that takes its answer too slowly. Such a client keeps one of the server's 1024 connections until it hangs up. A reverse proxy in front takes most of that wait on itself.

### Phase 3: Desktop sync

Everything below is built, and connected in the desktop app. `app/tests/team.mjs` runs the scenario of "Done when" on Windows, with two real apps and a browser, once with a separate server and once with one of the apps hosting; its client is offline for seconds, not a day. Still open before the phase is reached:

- joining, hosting, invite links and the keep-awake option by hand on macOS and Linux, and between two computers on a real network with a firewall
- a client that was really away for a day

- `openboard-sync`: device sign-in, push, pull, refusal handling, the "forget project" operation, and claims as server calls.
- **Join a team server** in setup and in Add workspace; invite links; Share this workspace (local to remote server); Leave server.
- **Host a team server here:** the embedded server with generated certificate and pinning, invites, the keep-awake option.
- Done when: two desktop clients and one browser edit the same project, one client offline for a day, and all three end up with the same data and History, with tests that script this; and the same holds with one of the desktop apps hosting instead of a Docker server.

### Phase 4: Team features

- Assignees, comments, mentions, notifications.
- Done when: those work across desktop and browser, offline included.

### Phase 5: Remote agents

- Personal access tokens, remote MCP, server claims for agents.
- Done when: an agent on a machine without the desktop app claims and finishes an item through the server.

### Phase 6: Managed service (optional)

- Tenant provisioning, billing, SAML single sign-on, sandboxed connectors, monitoring, and data export and deletion on request.
- Start only after Phase 5 has real users.

## Trade-offs accepted

- **Size and memory.** The Mac app ships at 3.6 MB and idles at about 26 MB for an empty window. A Tauri app on the system web view is larger and needs more memory, on the order of 100 MB at idle. Embedding the server and the sync client grew the Windows installer from 6.2 to 7.7 MB and left idle memory at about 120 MB (private working set, web view included), also while it hosts. One code base for every platform and the browser is worth that.
- **Platform look.** The native apps follow each platform's controls (Liquid Glass, Fluent, GTK). The new app has one design of its own on every platform.
- **Web view differences.** WebKit on macOS and Linux and WebView2 on Windows differ in small ways. Linux's WebKitGTK is the weakest of the three. The UI tests run on all three.

## Open questions

- Product name for the fork.
- Whether the browser client ever needs offline use (SQLite in WebAssembly with the same sync).
- Self-hosted only, or a managed service later. ADR 0002 keeps both open. A managed service would appear in setup as a fourth choice, or as a preset server address under Join.
- Whether the embedded server should also serve the browser client to teammates on the local network, or desktop clients only.
