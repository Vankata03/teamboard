# ADR 0002: Self-hosted server first, ready for tenants

- Status: accepted
- Date: 2026-12-16

## Context

The fork must let a team share boards, as with Jira. There are two hosting models. A self-hosted server is run by each team for itself. A multi-tenant managed service is one server run by us for many teams. The managed service additionally needs tenant isolation, sign-up, billing, single sign-on, sandboxed connectors and round-the-clock operations. The owner hasn't chosen between them yet.

## Decision

Build the self-hosted server first, shaped so that a managed service needs no rewrite:

- **One SQLite store file per workspace,** opened through the same `ProjectStore` the desktop uses, plus one server database for accounts and memberships. Workspaces are isolated by file, which a managed service can keep as one file per tenant.
- **Permissions checked on the server** for every API call and every synced change.
- **A versioned sync protocol** (`/sync/v1`) from the first release.
- **Server connectors kept behind a process boundary,** so they can move to a sandbox later.

## Alternatives considered

- **Managed service first.** Brings revenue sooner, but adds months of tenancy, billing and operations work before any team can use the product, and makes running untrusted connectors a security problem from day one.
- **A `workspace_id` column on every table in one database.** Works, but one missed filter leaks data between workspaces, and every core query would change.
- **Postgres from the start.** Needed only for one shared database. It can come later behind a storage trait.

## Consequences

- Every core rule, migration, export and import works on the server unchanged.
- Queries across workspaces (admin reports, global search) have to open several files.
- The hosting model stays open. Reconsider when Phase 5 of the plan is done.
