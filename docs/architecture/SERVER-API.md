# Server HTTP API, version 1

The contract between `openboard-server` (`server/`) and the browser client (`HttpBackend` in `app/`). The reasons behind it are in [ADR 0005](../adr/0005-server-calls-core-methods-under-an-allow-list.md); the plan is in [PLAN.md](PLAN.md). Device sync will get its own protocol, `/sync/v1`, in Phase 3.

## Conventions

- Everything is under `/api/v1`. Bodies are JSON in UTF-8, field names in snake_case, times in Unix milliseconds.
- A success answers with status 200 and `{"ok": <value>}`. A failure answers with `{"error": {"kind", "message"}}`, where `message` is a sentence that can be shown to the user.
- A request that changes something must send `Content-Type: application/json`, with `{}` when there is nothing to say. When it carries an `Origin` header, that origin must be the server's own.
- Sign-in sets the cookie `openboard_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when the public URL is https). There are no other credentials yet.

| Kind | Status | Meaning |
| --- | --- | --- |
| `bad_call` | 400 | An unknown method, or a missing or malformed argument |
| `invalid_input`, `import` | 422 | A rule refused it |
| `signed_out` | 401 | No session, or one that ended |
| `forbidden` | 403 | The role does not allow it, or the origin is wrong |
| `not_found` | 404 | It does not exist, or the user may not know that it does |
| `conflict` | 409 | Taken or used up: an email, a handle, setup that is already done |
| `too_large` | 413 | The body is over the limit |
| `rate_limited` | 429 | Too many attempts; `Retry-After` says how long to wait |
| `storage`, `internal` | 500 | The server failed; details go to its log only |

## Shapes

```ts
type Role = "owner" | "admin" | "member" | "viewer";
type ProjectRole = "member" | "viewer" | "none";

interface User { id: string; email: string; name: string; handle: string; server_admin: boolean }
interface WorkspaceInfo { id: string; name: string; role: Role }
interface Me { user: User; workspaces: WorkspaceInfo[] }
interface Member { user_id: string; email: string; name: string; handle: string; role: Role; joined_at: number }
interface Invite { id: string; role: Role; created_by: string; created_at: number; expires_at: number }
interface Grant { user_id: string; project_id: string; role: ProjectRole }
```

`handle` is the short name History shows as the actor: lowercase letters, digits, `.`, `-` and `_`, unique on the server, and never changed after it is set, because History keeps it as text. When none is given, the server derives a free one from the name.

## Server and account

| Request | Body | Answer |
| --- | --- | --- |
| `GET /health` | | `{ status: "ok" }`; also used by Docker |
| `GET /server` | | `{ version, setup_needed: boolean }`, without a session |
| `POST /setup` | `{ code, email, name, handle?, password, workspace }` | `Me`, signed in. Works once, while there are no users |
| `POST /session` | `{ email, password }` | `Me`, signed in |
| `DELETE /session` | `{}` | `null`, signed out |
| `GET /me` | | `Me` |
| `PATCH /me` | `{ name }` | `Me` |
| `POST /me/password` | `{ current, password }` | `null`; ends the user's other sessions |

The setup code is printed in the server's log on each start while there are no users. It keeps a stranger who finds a fresh server from becoming its owner. The first user is the server's administrator and the owner of the first workspace.

Passwords have at least 10 characters. A wrong email and a wrong password get the same answer.

## Workspaces, members and invites

`W` is `/workspaces/{workspace_id}`. A workspace the user is not a member of answers `not_found`.

| Request | Body | Who | Answer |
| --- | --- | --- | --- |
| `POST /workspaces` | `{ name }` | server administrator | `WorkspaceInfo` |
| `PATCH W` | `{ name }` | admin | `WorkspaceInfo` |
| `GET W/members` | | everyone | `Member[]` |
| `PATCH W/members/{user_id}` | `{ role }` | admin | `Member` |
| `DELETE W/members/{user_id}` | `{}` | admin, or the member | `null` |
| `GET W/grants` | | admin | `Grant[]` |
| `PUT W/grants/{user_id}/{project_id}` | `{ role: ProjectRole \| null }` | admin | `null`; a null role removes the grant |
| `GET W/invites` | | admin | `Invite[]`, only those that still work |
| `POST W/invites` | `{ role, days? }` | admin | `{ invite: Invite, token }`; the token is shown this once |
| `DELETE W/invites/{id}` | `{}` | admin | `null` |
| `POST /invites/look` | `{ token }` | anyone | `{ workspace, role, invited_by }`, with names |
| `POST /invites/accept` | `{ token }` | signed in | `Me` |
| `POST /invites/join` | `{ token, email, name, handle?, password }` | anyone | `Me`, signed in to a new account |

- An invite works once and expires after 7 days unless `days` (1 to 30) says otherwise. The link is `<server>/#/join/<token>`; the part after `#` is never sent to a server, so tokens stay out of access logs.
- Only an owner can make, change or remove an owner or an admin. A workspace always keeps at least one owner.
- Accepting an invite never changes the role of somebody who is a member already.

## Store calls

`POST W/call/{method}` runs one method of the core's JSON bridge (`core/src/ffi.rs`). The body is its arguments, the answer is the bridge's own.

Every method the server answers is on an allow-list that names the role it needs. A method that is not on it answers `bad_call`, so a new bridge method stays unreachable until somebody decides who may call it.

| Needs | Methods |
| --- | --- |
| viewer | `projects`, `labels`, `lanes`, `lane_receiving_tasks`, `tasks`, `task`, `archived_tasks`, `task_history`, `item_links`, `blocked_task_ids`, `outside_links`, `search`, `search_tasks`, `cycles`, `modules`, `pins`, `project_repository` (always null) |
| member | `create_project`, `create_project_from`, `suggest_project_key`, `rename_project`, `update_project`, `save_project_settings`, `set_project_archived`, `move_project`, and every method that writes labels, lanes, tasks, links, cycles, modules or pins, `release_task` and `restore_change` included |
| admin | `delete_project` |
| never | `data_version` (see below), `commit_details`, `claim_task`, `set_agent_session`, `connect_task` and the other connector methods, `export_json`, `export_project_json` and `import_json` (they have requests of their own) |

`save_project_settings` with a `repository` is refused: a path on the server must never be set or read by a client.

**Project grants.** A grant narrows a member's or viewer's role in one project; it never widens it. Owners and admins are not narrowed. `none` hides the project and everything in it: lists and search leave it out, and naming anything in it answers `not_found`. The project is always looked up in the store from the id, never taken from what the client sent, and every id in a call is checked (a link has two items; a move has a lane and an item).

The History actor is the user's handle. The server sets it; a client cannot.

## Data files

| Request | Who | Answer |
| --- | --- | --- |
| `GET W/export` | admin | The whole workspace as an export file, as an attachment |
| `GET W/export?project={id}` | anyone who can read the project | One project as an export file |
| `POST W/import?mode=merge\|replace` | admin | Takes an export file as the body, answers `ImportSummary`. The server backs up the workspace file first |

## Live updates

`GET W/events` upgrades to a WebSocket. The server sends `{"revision": <number>}` once on connection and again after every change to the workspace, whoever made it, including a change made directly in the workspace file with the `openboard` command. Revisions only grow, also across restarts of the server. Several quick changes may arrive as one message. The message says only that something changed; clients read again what they show.

Every answer to `W/call/…` and `W/import` carries the header `X-OpenBoard-Revision`.

The client sends nothing. The server pings every 30 seconds. It checks the `Origin` header on the upgrade, and closes the socket with code 4401 when the session ends and 4403 when the user is no longer a member; the client does not reconnect after either.

## Limits

2 MiB per request body, 256 MiB for an import. Sign-in, setup and invite tokens are limited per address and per account.

## Server settings

| Variable | Default | |
| --- | --- | --- |
| `OPENBOARD_DATA` | `./data` (`/data` in Docker) | Folder with `server.sqlite` and `workspaces/<id>/OpenBoard.sqlite` |
| `OPENBOARD_LISTEN` | `127.0.0.1:7440` (`0.0.0.0:7440` in Docker) | Address to listen on |
| `OPENBOARD_PUBLIC_URL` | `http://localhost:7440` | The address people open. Decides the allowed origin and whether cookies are `Secure` |
| `OPENBOARD_TRUST_PROXY` | off | `1` reads the client's address from `X-Forwarded-For`; only behind a reverse proxy |
| `OPENBOARD_SETUP_CODE` | random | A fixed setup code, for scripted installs and tests |

`openboard-server` with no arguments serves. `openboard-server reset-password EMAIL` reads a new password from standard input and ends that user's sessions. `openboard-server backup FOLDER` copies all databases safely while the server runs. `openboard-server health` asks the running server and exits with 0 or 1.
