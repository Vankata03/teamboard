# ADR 0004: Workspaces that are local, joined, or hosted from the app

- Status: accepted
- Date: 2026-12-16

## Context

People should be able to pick at setup whether they work alone on their machine or with a team on a server they run themselves, and the product should keep supporting both. A team without a spare server should also be able to start from one member's desktop app.

## Decision

The desktop app opens **workspaces**, and can hold several at once. Each workspace is local (a store file only), joined (a replica synced with a remote server), or hosted (served by the server built into this app). First-run setup offers the three as choices and creates the first workspace; Add workspace offers them again later.

All three kinds use the same store file and `ProjectStore`. The server crate is a library, so the desktop app embeds the same server that the Docker image runs. An embedded server serves HTTPS with a generated certificate whose fingerprint travels in the invite link, and joining clients pin it.

A local workspace can be shared to a server later through a full export and import. A hosted workspace's data folder has the same layout as the Docker server's, so it moves to a dedicated server by copying the folder.

## Alternatives considered

- **One mode per install.** Simpler settings, but switching from solo to team would need a reset or a migration, and nobody could keep a private workspace beside a team one.
- **Join only; hosting only through Docker.** Leaves out small teams who don't run servers.
- **Peer-to-peer sync without a server.** No single place for accounts and permissions, which ADR 0002 and the sync design depend on.

## Consequences

- The app gains a workspace switcher, and every view works per workspace.
- The Tauri app bundles the server library, which adds to its size.
- A hosted workspace syncs only while the host machine is awake; offline-first clients (ADR 0003) keep that from losing work.
- Reaching an embedded server from outside the local network is the user's job (tunnel, mesh VPN, or port forward). The app never opens router ports.

## Conditions for reconsideration

Embedding the server makes the desktop app too large or too complex to keep stable, measured in Phase 3.
