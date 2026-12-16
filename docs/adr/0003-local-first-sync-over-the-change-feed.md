# ADR 0003: Local-first desktop, synced over the change feed

- Status: accepted
- Date: 2026-12-16

## Context

The desktop app must keep working without a connection and sync with the team server later. The core already records every write in a change feed (`feed.rs`), orders edits with a hybrid logical clock (`clock.rs`), and merges incoming changes field by field with the newest clock winning (`apply.rs`). It also settles task numbers made on two devices at once and can take back unsent local changes (`discard.rs`).

## Decision

The desktop app always reads and writes its local store. A background sync loop pushes the store's own change lines to the server and pulls the lines other devices made, using the existing feed format and `apply`. The server checks each pushed line against the user's permissions, stamps it with the authenticated user as `actor`, and applies it to the workspace store. Refused lines go back to the client, which takes them back with `discard`. Agent claims become online calls to the server on a synced store.

The browser client is online only and talks to the server directly.

## Alternatives considered

- **Online-only desktop.** Simpler, but loses offline work, which the owner wants.
- **A CRDT library (Automerge, Yjs).** Merges text inside a field, but replaces a merge model the core already has and tests, and makes the store's rules harder to enforce.
- **Server state snapshots instead of change lines.** Loses per-field merging and History of losing edits.

## Consequences

- Most of the merge logic already exists and has tests.
- Two edits to the same field (a task's notes, say) keep the newer one; the older stays in History and can be restored, but isn't merged.
- The core needs a "forget project" operation for lost access, and the server needs feed compaction eventually.
- Claims don't work offline on a synced store.
