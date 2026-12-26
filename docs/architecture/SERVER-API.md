# Server HTTP API, version 1

The contract between `openboard-server` (`server/`) and its clients: the browser (`HttpBackend` in `app/`) and, for accounts and workspaces, the desktop app. The reasons behind it are in [ADR 0005](../adr/0005-server-calls-core-methods-under-an-allow-list.md); the plan is in [PLAN.md](PLAN.md). Device sync has its own protocol, `/sync/v1`, in [SYNC.md](SYNC.md), with the conventions, errors and limits of this page.

## Conventions

- Everything is under `/api/v1`. Bodies are JSON in UTF-8, field names in snake_case, times in Unix milliseconds.
- A success answers with status 200 and `{"ok": <value>}`. A failure answers with `{"error": {"kind", "message"}}`, where `message` is a sentence that can be shown to the user.
- A request that changes something must send `Content-Type: application/json`, with `{}` when there is nothing to say. When it carries an `Origin` header, that origin must be the server's own.
- Sign-in sets the cookie `openboard_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when the public URL is https).
- A desktop app signs in with a token in place of the cookie: `Authorization: Bearer <token>`, on every request and on the upgrade to the events WebSocket. A request with an `Authorization` header is judged by that header alone. Its cookie is ignored, and the answer never sets one. A header the server can't use (another scheme, no token, two headers, a token that ended) counts as no session, so what needs one answers `signed_out`. Only `Basic` is passed over as if it weren't there, because a proxy in front may ask browsers for a password of its own. The rules for `Origin`, `Content-Type` and `X-OpenBoard-User` are the same as for a browser.
- A request may carry `X-OpenBoard-User`, the id of the user it is meant for. When the session belongs to somebody else, the server answers `signed_out` and does nothing. All tabs of a browser share one cookie, so without it a tab left open would write as whoever signed in last in another tab.

| Kind | Status | Meaning |
| --- | --- | --- |
| `bad_call` | 400 | An unknown method, or a missing or malformed argument |
| `invalid_input`, `import` | 422 | A rule refused it, or an email or password is wrong |
| `signed_out` | 401 | No session, one that ended, or not the one of the user in `X-OpenBoard-User` |
| `forbidden` | 403 | The role does not allow it, the origin is wrong, or the setup code is |
| `not_found` | 404 | It does not exist, or the user may not know that it does |
| `conflict` | 409 | Taken or used up: an email, a handle, setup that is already done |
| `device_conflict` | 409 | Only from `/sync/v1`: another copy of the store has used this device id |
| `too_large` | 413 | The body is over the limit |
| `rate_limited` | 429 | Too many attempts, or the server is busy with others' requests; `Retry-After` says how long to wait |
| `storage`, `internal` | 500 | The server failed; details go to its log only |

## Shapes

```ts
type Role = "owner" | "admin" | "member" | "viewer";
type ProjectRole = "member" | "viewer" | "none";

interface User { id: string; email: string; name: string; handle: string; server_admin: boolean }
interface WorkspaceInfo { id: string; name: string; role: Role }
interface MyWorkspace extends WorkspaceInfo { read_only: string[] }
interface Me { user: User; workspaces: MyWorkspace[] }
interface Joined extends Me { workspace_id: string }
interface Member { user_id: string; email: string; name: string; handle: string; role: Role; joined_at: number }
interface Invite { id: string; role: Role; created_by: string; created_at: number; expires_at: number }
interface Device { id: string; name: string; created_at: number; last_used: number; current: boolean }
interface Grant { user_id: string; project_id: string; role: ProjectRole }
```

`read_only` has the ids of the projects that a grant makes read-only for this user, so that a client can leave out what they can't do there. It is empty for everybody but members: a viewer reads everywhere, and owners and admins are not narrowed. It never names a project that is hidden from the user. The id of a project that was deleted may stay in it. Every change to a grant or a role moves the workspace's revision, so a client that reads `GET /me` again at each new revision is up to date.

An invite's `created_by` is the handle of who made it.

`handle` is the short name History shows as the actor: lowercase letters, digits, `.`, `-` and `_`, unique on the server, and never changed after it is set, because History keeps it as text. When none is given, the server derives a free one from the name.

## Server and account

| Request | Body | Answer |
| --- | --- | --- |
| `GET /health` | | `{ status: "ok" }`; also used by Docker |
| `GET /server` | | `{ version, setup_needed: boolean, sync: { min, max }, core }`, without a session. `sync` has the versions of the device sync protocol the server speaks, 1 and 1 now; `core` is the version of its export format |
| `POST /setup` | `{ code, email, name, handle?, password, workspace, device? }` | `Me`, signed in. Works once, while there are no users |
| `POST /session` | `{ email, password, device? }` | `Me`, signed in |
| `DELETE /session` | `{}` | `null`, signed out |
| `GET /me` | | `Me` |
| `PATCH /me` | `{ name }` | `Me` |
| `POST /me/password` | `{ current, password }` | `null`; ends the user's other sessions, on devices too |
| `GET /me/devices` | | `Device[]`, the desktop apps the user is signed in on |
| `DELETE /me/devices/{id}` | `{}` | `null`; signs that device out. Only the user's own: any other id answers `not_found` |

`device` is `{ name }`, one line of at most 100 characters. With it, `POST /setup`, `/session` and `/invites/join` start a session for a desktop app: the answer is the usual one plus `token`, which is shown this once, and no cookie is set. A device that sends its old token with `POST /session` ends that session; a browser that signs a device in keeps its own. A request with an `Authorization` header must name a `device`, or it answers `bad_call`, because it gets no cookie.

A device's session is like a browser's: it ends 30 days after it was last used, and with a new password, `reset-password`, or `DELETE /session`. Removing a member closes the workspace to their devices, as it does to their browsers. `last_used` is right to the hour. A device's `id` is good for ending it and nothing else.

The setup code is printed in the server's log on each start while there are no users, unless `OPENBOARD_SETUP_CODE` sets it. It keeps a stranger who finds a fresh server from becoming its owner. The first user is the server's administrator and the owner of the first workspace.

Passwords have at least 10 characters. A wrong email and a wrong password get the same answer, `invalid_input`; `signed_out` always means that there is no session for the user who asks. A session ends 30 days after it was last used.

## Workspaces, members and invites

`W` is `/workspaces/{workspace_id}`. A workspace the user is not a member of answers `not_found`.

| Request | Body | Who | Answer |
| --- | --- | --- | --- |
| `POST /workspaces` | `{ name }` | server administrator | `WorkspaceInfo` |
| `PATCH W` | `{ name }` | admin | `WorkspaceInfo` |
| `DELETE W` | `{}` | owner | `null`; see below |
| `GET W/members` | | everyone | `Member[]` |
| `PATCH W/members/{user_id}` | `{ role }` | admin | `Member` |
| `DELETE W/members/{user_id}` | `{}` | admin, or the member | `null` |
| `GET W/grants` | | admin | `Grant[]` |
| `PUT W/grants/{user_id}/{project_id}` | `{ role: ProjectRole \| null }` | admin | `null`; a null role removes the grant |
| `GET W/invites` | | admin | `Invite[]`, only those that still work |
| `POST W/invites` | `{ role, days? }` | admin | `{ invite: Invite, token }`; the token is shown this once |
| `DELETE W/invites/{id}` | `{}` | admin | `null` |
| `POST /invites/look` | `{ token }` | anyone | `{ workspace, role, invited_by }`, with names |
| `POST /invites/accept` | `{ token }` | signed in | `Joined` |
| `POST /invites/join` | `{ token, email, name, handle?, password, device? }` | anyone | `Joined`, signed in to a new account |

- An invite works once and expires after 7 days unless `days` (1 to 30) says otherwise. The link is `<server>/#/join/<token>`; the part after `#` is never sent to a server, so tokens stay out of access logs.
- Only an owner can make, change or remove an owner or an admin. A workspace always keeps at least one owner.
- Accepting an invite never changes the role of somebody who is a member already. The invite isn't used up then.
- `workspace_id` in `Joined` is the workspace the invite leads to, also for somebody who was in it already.
- When a member is removed or gets a lower role, the invites they made that they could no longer make stop working.
- `DELETE W` ends the workspace for everybody at once, with its members, grants and invites: requests answer `not_found`, and events close with 4403. It waits for the calls under way. No request brings the workspace back, but nothing is erased either: its folder, imports' backups included, moves to `deleted/<time>-<id>` in the data folder, for the server's operator to restore or remove. The last workspace of a user may go too.
- `GET W/grants` leaves out grants for projects that were deleted, and those of people who left. They are kept, so a project that an import brings back is still narrowed, and so is a member who returns through another invite.

## Store calls

`POST W/call/{method}` runs one method of the core's JSON bridge (`core/src/ffi.rs`). The body is its arguments, the answer is the bridge's own.

Every method the server answers is on an allow-list that names the role it needs. A method that is not on it answers `bad_call`, so a new bridge method stays unreachable until somebody decides who may call it.

| Needs | Methods |
| --- | --- |
| viewer | `projects`, `labels`, `lanes`, `lane_receiving_tasks`, `tasks`, `task`, `archived_tasks`, `task_history`, `item_links`, `blocked_task_ids`, `outside_links`, `search`, `search_tasks`, `cycles`, `modules`, `pins`, `project_repository` (always null) |
| member | `create_project`, `create_project_from`, `suggest_project_key`, `rename_project`, `update_project`, `save_project_settings`, `set_project_archived`, `move_project`, and every method that writes labels, lanes, tasks, links, cycles, modules or pins, `release_task` and `restore_change` included |
| admin | `delete_project` |
| never | `data_version` (see below), `commit_details`, `claim_task`, `set_agent_session`, `connect_task` and the other connector methods, `export_json`, `export_project_json` and `import_json` (they have requests of their own) |

`save_project_settings` with a `repository` is refused, and so is a new `commit_id` in `update_task`, `update_task_from` or a restored History entry: a path on the server must never be set or read by a client, and a client must never start Git there. A `commit_id` that is unchanged, or null, is fine.

**Project grants.** A grant narrows a member's or viewer's role in one project; it never widens it. Owners and admins are not narrowed. `none` hides the project and everything in it: lists and search leave it out, and naming anything in it answers `not_found`. The project is always looked up in the store from the id, never taken from what the client sent, and every id in a call is checked (a link has two items; a move has a lane and an item). A call needs its role in every project it names, so linking two items takes `member` in both.

Hidden projects also show in none of these ways:

- `task` answers null for a hidden item, as it does for one that doesn't exist. Every other method that names an item answers `not_found` for both, including `lanes`, `tasks` and other lists of a project, which the bridge alone would answer with an empty list.
- `item_links` leaves out links with a hidden end, and `blocked_task_ids` leaves out items that only a hidden item blocks.
- `task_history` and a project's export leave out entries about links to a hidden item. An entry from before the store kept the linked item's project can't be told apart, so a user who has hidden projects sees none of those.
- `move_project` counts its `index` among the projects the user sees.

Two things do show:

- Project keys are unique in a workspace, so somebody who tries to use a hidden project's key learns that it is taken.
- A link that would close a loop of `blocks` links through a hidden item is refused, by `create_item_link` and by `restore_change`. The message is only "That link can't be added." and names nothing, but whoever gets it can work out that there is something they don't see.

The History actor is the user's handle. The server sets it; a client cannot.

## Data files

| Request | Who | Answer |
| --- | --- | --- |
| `GET W/export` | admin | The whole workspace as an export file, as an attachment |
| `GET W/export?project={id}` | anyone who can read the project | One project as an export file |
| `POST W/import?mode=merge\|replace` | admin | Takes an export file as the body, answers `ImportSummary`. The server backs up the workspace file first, into `Backups` beside it, and keeps the copies from before the last 10 imports that worked |

## Live updates

`GET W/events` upgrades to a WebSocket. The server sends `{"revision": <number>}` once on connection and again after every change to the workspace, whoever made it, including a change to its name, members (somebody who joins too) or grants, and including a change made directly in the workspace file with the `openboard` command. Revisions only grow, also across restarts of the server. Several quick changes may arrive as one message. The message says only that something changed; clients read again what they show.

Every answer to `W/call/…` and `W/import`, refusals included, carries the header `X-OpenBoard-Revision`, unless the user has no access to the workspace. It is also missing where the server refuses a request before it looks at the user or the workspace: for its origin, its content type, or a path it can't read.

The client sends nothing. The server pings every 30 seconds. It checks the `Origin` header on the upgrade, and closes the socket with code 4401 when the session ends and 4403 when the user is no longer a member; the client does not reconnect after either. An upgrade without a session, or by somebody who isn't a member, is accepted and closed at once with the same codes, because a browser can't read why an upgrade was refused. A request that isn't an upgrade at all answers `bad_call`. When the server stops, it closes with 1001, and the client reconnects.

## TLS

The binary speaks plain HTTP. A host that embeds the library can serve the same API over TLS only (1.2 and 1.3, HTTP/1.1), with a certificate the server signs itself. It's made once and kept in the data folder as `certificate.pem` and `key.pem`. Clients accept it by its fingerprint, the SHA-256 of the certificate in DER, as lowercase hex.

## Limits

2 MiB per request body, 16 MiB for a device's changes (`/sync/v1`), 256 MiB for an import. Sign-in, setup and invite tokens are limited per address and per account, counting only attempts that failed: in 15 minutes, 10 wrong passwords for one account from one address, 100 for one account from anywhere, and 50 wrong sign-ins from one address; 10 wrong setup codes per address; and 30 invite tokens that don't work per address and per account. `POST /me/password` counts a wrong `current` with the account's wrong sign-ins. An attempt that one limit refuses counts towards none.

A TLS handshake has 10 seconds. A request's headers have 30 seconds to arrive and its body another 30, or the connection closes; the body that was too slow answers `bad_call`. An import's file and a device's changes have 10 minutes. A connection without a request closes after 30 seconds. The server takes 1024 connections at once, live updates and handshakes included, and more wait.

Calls to one workspace run one at a time. When 256 wait already, the next answers `rate_limited`. So does an import while another one into the same workspace is still arriving or running, and one whose turn doesn't come within 2 minutes because other workspaces are importing. Such a request changed nothing and can be sent again. One user has at most 16 requests of `/sync/v1` under way, their uploads and answers included, and the next one gets the same answer.

## Server settings

| Variable | Default | |
| --- | --- | --- |
| `OPENBOARD_DATA` | `./data` (`/data` in Docker) | Folder with `server.sqlite` and `workspaces/<id>/OpenBoard.sqlite`. One server at a time has it: a second one stops with an error. The commands below work beside a running server |
| `OPENBOARD_LISTEN` | `127.0.0.1:7440` (`0.0.0.0:7440` in Docker) | Address to listen on |
| `OPENBOARD_PUBLIC_URL` | `http://localhost:7440` | The address people open. Decides the allowed origin and whether cookies are `Secure`. It has no path |
| `OPENBOARD_TRUST_PROXY` | off | `1` reads the client's address from the last entry of `X-Forwarded-For`; only behind a reverse proxy |
| `OPENBOARD_SETUP_CODE` | random | A fixed setup code, for scripted installs and tests |

`openboard-server` with no arguments serves. `openboard-server reset-password EMAIL` reads a new password from standard input and ends that user's sessions. `openboard-server backup FOLDER` copies all databases, and the certificate if there is one, safely while the server runs, into a folder that is new or empty. `openboard-server health` asks the running server and exits with 0 or 1.
