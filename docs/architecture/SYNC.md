# Device sync, version 1

The contract between `openboard-server` and the desktop app's sync client (`sync/`, crate `openboard-sync`). The reasons are in [ADR 0003](../adr/0003-local-first-sync-over-the-change-feed.md) and [ADR 0006](../adr/0006-the-server-merges-and-clients-take-its-state.md). Accounts, members and invites use the requests in [SERVER-API.md](SERVER-API.md).

## Words

- **Replica:** the store file of a joined workspace on one device. It has a device id (`device` table) and a feed, like every store.
- **Line:** one change from the feed (`feed::since`), with its id `<device>:<seq>`, clock, and raw values.
- **Pending:** a replica's own lines (`origin = ''`, its own device) after `pushed`, the highest sequence the server has answered for.
- **State:** rows as the store has them, in the export file's field names.
- **Bound:** a store that belongs to a workspace on a server.

## Signing in a device

A device uses the ordinary API with a token in place of the cookie.

- `POST /api/v1/session`, `/setup` and `/invites/join` take an optional `device: { name }`. With it, the answer is the usual one plus `token`, and no cookie is set. The token is a session: it ends 30 days after its last use, and with the same events.
- Every request may carry `Authorization: Bearer <token>`. When it does, a cookie is ignored, also when the header is of no use. The rules for `Origin`, `Content-Type` and `X-OpenBoard-User` stay.
- `GET /api/v1/server` also answers `sync: { min, max }`, the protocol versions it speaks (1 and 1 now), and `core`, the version of the export format.
- `GET /api/v1/me/devices` lists `{ id, name, created_at, last_used, current }`; `DELETE /api/v1/me/devices/{id}` ends one.

The token is kept in the system's password store, through the same vault as connector secrets. It is never written to the store, `workspaces.json`, an export or a log. The client follows no redirects, so a server can't send it elsewhere.

The `server` of a store's binding is the server's URL, with `#sha256:<hex>` behind it when its certificate is pinned.

## Sync

`POST /sync/v1/workspaces/{id}` with

```ts
interface SyncRequest {
  device: string;            // the replica's device id
  core: number;              // the client's export format version
  cursor: string | null;     // from the last answer; null at first
  have: string[];            // projects the replica has loaded whole
  lines: Line[];             // pending, oldest first, at most 500
}
interface SyncAnswer {
  revision: number;          // as in X-OpenBoard-Revision
  core: number;              // the server's export format version
  clock: string;             // the server's edit clock, past every change in the answer
  cursor: string;
  results: Result[];         // one for each line, in order
  projects: { id: string; role: "owner" | "admin" | "member" | "viewer" }[];  // all the user can see
  missing: string[];         // projects to load whole
  changes: Changes;
  claims: { task: string; agent: string; session: "working" | "blocked" }[];  // all held items the user can see
  digests: Record<string, string>;
}
interface Result { id: string; outcome: "applied" | "older" | "known" | "refused"; reason?: string }
interface Changes {
  rows: { [entity: string]: { row: object; actor: string; at: number }[] };   // project, lane, label, cycle, module, task, link, outside, pin
  gone: { entity: string; id: string; project_id: string; actor: string; at: number }[];
  orders: { entity: "project" | "lane"; id: string; field: "projects" | "lanes" | "tasks" | "pins"; ids: string[] }[];
  history_from: Record<string, number>;  // by task: its History from this number on is what `history` has
  history: HistoryRow[];     // task_change and entity_change rows with their numbers on the server
}
interface HistoryRow {
  kind: "task" | "item";     // task_change or entity_change; the two are numbered apart
  number: number;
  entity: string; entity_id: string; project_id: string;
  at: number; field: string; old_value: string; new_value: string; actor: string;
  device: string; clock: string; origin: string; outcome: string;
  old_raw: string; new_raw: string; reason: string;
  target_project: string;    // of the other item, when the entry names one
}
```

`GET /sync/v1/workspaces/{id}/projects/{project_id}?core=14` answers one project whole: `{ revision, core, clock, project_id, changes, digest }`. `changes` has every row, order and History entry of it, its links in both directions, the History entries of other projects' items that name one of its items, and the order of projects. A project the user can't see is `not_found`.

The server holds the workspace for the whole request, so an answer is one consistent state. The body may be 16 MiB. A client sends fewer lines when they would be larger. One user has at most 16 requests under `/sync/v1` under way at once, on all devices together, from the body's first byte to the answer's last; the next answers `rate_limited`. One line that is too large by itself goes to `sync_refused` without its values being sent: the client sends a line with its id that can't be applied in its place.

Only a line that is `applied` or `older` moves the revision, so a request that is sent again wakes nobody.

### What the server does with a line

In order, each on a savepoint of its own:

1. A line whose `device` is not the request's is refused, and so is one whose id isn't `<device>:<number>` or that can't be read. The others go on. A device id belongs to the user who first synced with it in that workspace; for anybody else the whole request answers `conflict`.
2. A line whose id the server has already is `known` when it is the same edit: the same clock, time, item, kind of change and field. Otherwise the replica is a copy or was restored from a backup, and the whole request answers `device_conflict` (409) with nothing applied. The client then takes a new device id (see below) and tries again.
3. The projects the line touches are read from the store, never from the line: the item's, the lane's, both ends of a link, and for a create also the ones its row names. The user needs `member` in each, and `admin` to delete a project. A line that touches something hidden is refused as if the item didn't exist. The order of projects needs `member` in the workspace, and hidden projects keep their places. A new project needs `member` in the workspace and goes last.
4. `actor` becomes the user's handle, or `<handle>/<actor>` when the line has one (`sam/claude`), of at most 100 characters and without control characters. `at` is kept between 1970 and a day from now. A line whose clock is more than a day ahead of the server's counts as made now: it gets the server's next clock, so a device with a wrong date neither loses its edits nor wins every later one.
5. `apply` merges it, with these differences from `openboard apply`:
   - A delete deletes, as it does in the browser, when nothing newer was written to the item. Otherwise it is `older` and the item stays. For an item that is gone or hidden it is `applied` and does nothing.
   - A lane that has work items isn't deleted, because the replica hadn't seen them. The backlog isn't either, and a project has one.
   - Values keep the rules of the store's own methods. A new item's id has 1 to 64 letters, digits, `-` or `_`, `sort_order` is 0 to 1,000,000,000, and dates, colors, a theme, a connector's name and what it last agreed on have their form.
   - The backlog stays the first lane, whatever an order says.
   - An item created with a number that is taken, or that a deleted item had, gets the next free one. The item the server had keeps its number, whichever was made first. A `set` of a number is `older`.
   - An item created in, or moved to, a lane that is gone goes to the project's backlog.
   - A module, cycle or label that is gone is left off a new item. A `set` that names one is refused.
   - Something that somebody else made meanwhile is `older`: the same link, a pin of the same item. So is a create of an item that was deleted later, an order of a container that is gone or hidden, and a `status` that isn't its lane's. These leave nothing in the feed or in History.
   - History reads as if the edit was made in the browser. An order leaves no entry, title and notes edits of one person on one device within a minute are one entry, and a link or an outside link is in its item's History.

When all lines are merged, the server puts right what belongs together but came as two edits, in feed rows of its own with the clock of the later edit, so that the other half of that edit still wins when it comes in the next request:

- A cycle that would end before it starts keeps the date that was set last, and its other date moves to the same day. Every store stays valid, and a file exported from it can be imported.
- A commit without its time, or a time without its commit, is unlinked. A client sends the two in one request.

A refused line changes nothing and its reason is a sentence for the user. It isn't kept in the server's History. A link refused because of a hidden item says only "That link can't be added."

`commit_id` and `commit_date` are taken as text after a check of their form. The server never starts Git. Claim fields are never in a line.

### What comes back

- **The cursor** names a place in the server's feed and in both History tables, with the clock and time of the feed row it stands on. If that row is missing or is another one, or the History tables haven't given out those numbers, the server's store was restored or replaced: every project is in `missing`. So it is when the user became an admin or stopped being one, because admins see more of History. Clients treat a cursor as opaque.
- **`changes`** holds every item that a feed row after the cursor names, every item that a pushed line names, and every item those changed with them (the tasks of a retyped lane, both items of a settled number). An item that no longer exists, or that the user can't see, is in `gone`. `orders` has the whole order of each container that changed.
- Only projects in `have` get `changes`. Projects the user can see that aren't in `have` are in `missing`. So is a project in which something exists that a line of the request or a feed row after the cursor deletes (a project, lane, label, cycle, module or task), whatever the line's outcome: the replica lost what went with it. So is one created after the cursor, and any project when `core` differs from what the cursor was made with.
- `rows`, `history` and links leave out what the user can't see, by the rules in SERVER-API.md. A History entry that names another project's item shows only while that project exists and the user sees it. One from before entries kept that project shows to admins only.
- **`history_from`** is there because typing makes the newest entry longer or takes it away. The client drops the task's entries from that number on and takes the ones in `history`.
- A request with no lines writes nothing to the workspace, so it doesn't move the revision.
- **`digests`** has an entry for each project in `have` that `changes` touches.

### What the client does with an answer

In one transaction, for the cursor and the lines it asked with. If another process has synced meanwhile (the stored cursor, `pushed` or `have` differs), it drops the answer.

1. Refused lines go to `sync_refused`, with the reason and the item's title, for the user to read and copy. A task's `status` and `completed_at` follow its lane and aren't listed, and an order is only listed when nothing else of its project was refused.
2. `pushed` moves to the last line sent. Local History entries older than the first line that is still pending are deleted in the projects that are loaded; the server's entries take their place. `have` becomes what this answer covered.
3. A project the replica has that isn't in `projects` is **forgotten**: its rows, History, feed rows and clocks are deleted, nothing is sent, and its pending lines go to `sync_refused`. What other projects' History says about it goes too. The deleted text is overwritten, and then the client writes the file and its log anew (`VACUUM`), so nothing of it stays on the disk. When another process is using the file at that moment, the last step is left out. One feed row, without a name, says that it's gone. A project whose create is still pending stays.
4. Rows are written, gone items deleted, orders set and History added, by the server's numbers so that nothing is added twice. A link whose other end isn't here is left out.
5. Pending edits are put back on top, without a feed row or History entry. An edit that no longer fits is left out; the server will decide about it. Only the pending edits of what the answer changed are looked at, and of several to one field only the last, so a take costs what the answer has and not what waits. A pending new item whose number is now taken shows the next free one. A task shows its lane's status, and a cycle whose pending date doesn't fit the server's other one shows both on the pending one's day. Rows of a project whose delete is pending are left out.
6. Claims are set to exactly `claims`, but for tasks that a pending edit finished or archived.
7. The net difference between before and after goes into the feed with an `origin` of `sync:<cursor>`, the server's actor and time, so connectors see it and it is never sent back. No difference, no row.
8. The replica's clock moves past `clock`, however far ahead that is, so an edit made after seeing the server's state wins over it.

Then it loads each project in `missing` in the same way, and asks again until nothing is pending and nothing is missing. A project's state whose `revision` is lower than the last answer's is dropped; the next answer names the project again. Local fields (repository paths, agent claims' keys, connector state) stay out of all of this.

### Digest

SHA-256 in hex over the canonical JSON of a project's state: its rows by entity and id, with keys sorted, without claim fields and local fields, and without the `sort_order` of projects, lanes, tasks and pins (labels, cycles and modules keep theirs), then the orders of its lanes, tasks by lane, and pins, and links that touch it. For an answer, a link counts when both ends are in projects the replica has loaded; for a full load, when the user sees both, and the client adds the links it couldn't store. History isn't in it. Both sides compute it with one function in the core. The client compares it only when nothing is pending and both `core` versions are equal, and drops the project from `have` when it differs. If it still differs right after a full load, the client writes that to its log and leaves it.

### A new device id

Two replicas with one device id would send different edits under one line id. On `device_conflict`, and when a workspace is copied, the client makes a new device id in one transaction and gives its pending lines that id, in `device` and in their clocks. Lines before `pushed` keep the old one.

## Claims

On a bound store, claims are calls to the server:

| Request | Body | Answer |
| --- | --- | --- |
| `POST /sync/v1/workspaces/{id}/tasks/{task_id}/claim` | `{ agent, claim?, force? }` | `{ claim }` |
| `POST …/release` | `{ agent?, claim? }` | `{}` |
| `POST …/session` | `{ session, agent?, claim? }` | `{}` |

They need `member` in the project and run `claim_task`, `release_task` and `set_agent_session` with the core's own checks. The client syncs before the call, so that an item made a moment ago is there, and after it, so that the replica shows the result. Without a connection a claim is refused: "Claiming needs a connection to the team server." On a bound store the core's own claim methods refuse as well, so nothing can claim behind the server's back. `openboard batch` refuses claims there, because its calls are one transaction in the local store. `openboard mcp` makes these calls one after the other on a thread of their own, so it goes on answering other messages while the server doesn't; their answers may come after later ones.

The client makes the key and sends it as `claim`. When the answer gets lost it asks again with the same key, which goes on with the claim if it was made. History names `<handle>/<agent>` for a claim and for a request with a key, and the handle alone when the user releases an item in the app.

## Live updates

The client opens `GET /api/v1/workspaces/{id}/events` with its token and syncs when the revision differs from the last answer's. While that is down, it asks every 60 seconds and reconnects with growing waits up to 60 seconds. A local change is sent about 200 ms after it was made. The loop notices one by the store's `data_version`, whichever process made it.

A new name, role or grant moves the revision like an edit does, so the client reads `GET /api/v1/me` again after the revision moved: at once when the answer had no changes, and otherwise at most once a second, with one last read after the last change.

A sync that fails is tried again after 1 second, then 2, 4 and so on, up to about a minute, and not before the time in `Retry-After`. New revisions don't shorten that wait. Only a socket that connects again after the server couldn't be reached does, and so do `sync_now`, signing in again, and the computer waking up, which also start with new connections. Live updates that break off within a minute of connecting are opened again with growing waits too. An answer may have 512 MiB under `/sync/v1` and 16 MiB elsewhere, and is given up when it comes slower than 4 KiB a second after its first minute.

## Binding, sharing, leaving

- **Join:** a new, empty store is bound with a null cursor and an empty `have`. Everything arrives as `missing`.
- **Share a local workspace:** the client signs in to a server where the user may create workspaces, reads a full export and the last feed number in one transaction, makes the workspace, imports the export through `POST W/import?mode=merge`, and binds the store with `pushed` at that number. The server's state then replaces the local rows. An export has the History of work items only, without device and clock, so just before the bind the whole store is copied to `Backups/before-sharing-<time>.sqlite` beside it. If anything fails before the bind, the local workspace is unchanged and the new one is deleted or named in the message.
- **Leave:** the client sends what is pending if it can, unbinds, and the store is an ordinary local workspace. Claims end there. The device's membership stays unless the user also leaves the workspace.
- **Import** into a bound store can merge but not replace. The file's History is left out, because the server writes History. `openboard apply` and `discard-changes` refuse on a bound store.
- When the token ended, sync stops and asks for the password of the same user. Another user can't take over a replica.
- When the user is no longer in the workspace, sync stops and the app offers to keep the replica as a local workspace or remove it. Pending lines are kept until then.

## Embedded server

The desktop app embeds the `openboard-server` library without the web app (`default-features = false`). Its data folder is `Server/` beside `workspaces.json`, with the layout the Docker image uses.

- It serves TLS only, on `0.0.0.0:7443` unless the user picks another port, with a self-signed certificate made once and kept in the data folder (`certificate.pem`, `key.pem`, readable by the owner only). Clients that have a fingerprint accept exactly the certificate whose SHA-256 (DER) it is, and nothing else, whatever its name or dates. Clients without one use the system's authorities, and plain `http` only for a loopback address.
- The host's app signs in to it and joins its workspace at `https://127.0.0.1:<port>`, pinned like everybody else's.
- It runs while the app is open. The app can keep the computer awake meanwhile, warns that teammates sync only while it is on, and names the local addresses to use. It never opens a router's ports.

## Invite links

`teamboard://join?server=<url>&invite=<token>&cert=sha256:<hex>`, with `cert` only for a pinned server. The desktop app also takes a browser link, `https://…/#/join/<token>`. Opening a link only fills in the Join form; nothing is sent until the user confirms, and the form shows the server's address.

## Desktop shell commands

What the front end calls in the desktop app. `team_call(method, args)` is one Tauri command that answers like `store_call`: `{"ok": …}` or `{"error": {kind, message}}`, with the kinds of SERVER-API.md plus `offline` (the server can't be reached), `untrusted` (its certificate isn't the pinned one, or isn't trusted) and `incompatible` (no common protocol version). The network and the token stay in Rust; the page never sees a token or makes a request to a server.

`workspace_list` gives each workspace `kind` (`local`, `joined`, `hosted`), and for the last two `server` (its URL), `workspace_id` (its id there), `user` (`User`), `role` and `read_only`, as last heard from the server. `missing` is true when the workspace's file is gone. Such a workspace isn't opened, at the start or later, because SQLite would make an empty file in its place. The error says so instead, and the workspace opens again once the file is back. `workspace_forget({ id })` takes one off the list, and only while its file is missing. It deletes no files, but it does delete the sign-in to the server from this computer.

| Method | Arguments | Answer |
| --- | --- | --- |
| `look` | `{ link }`, an address (https when it names no scheme) or an invite link of either form | `Found`: `{ server, cert, setup_needed, invite: { token, workspace, role, invited_by } \| null }` |
| `sign_in` | `{ server, cert, email, password }` | `Visit` |
| `sign_up` | `{ server, cert, invite, email, name, handle?, password }` | `Visit`, with a new account through the invite |
| `set_up` | `{ server, cert, code, email, name, handle?, password, workspace }` | `Visit`, for a fresh server |
| `accept_invite` | `{ visit, invite }` | `Visit` |
| `join` | `{ visit, workspace_id }` | `Workspace`, made, opened and loading |
| `share` | `{ visit, name }` | `Workspace`: the open local one, now joined |
| `leave_visit` | `{ visit }` | `null`; signs out unless a workspace uses the account |
| `host_start` | `{ email, name, handle?, password, workspace, port?, share? }` | `Workspace` of kind `hosted`, opened: a new one, or with `share: true` the open local one, moved to the new server under the name `workspace` |
| `host_status` | | `Host`: `{ made, running, port, addresses: string[], error, keep_awake, server, cert }`; the last two are how this app signs in to its own server, `""` and null until it is made |
| `host_set` | `{ running?, port?, keep_awake? }` | `Host` |
| `sign_in_again` | `{ password }` | `null`, for the open workspace, as the same user |
| `leave` | `{ keep, leave_team }` | `null`; keeps the replica as a local workspace under the same id, or deletes it, and ends the membership when `leave_team`. After a delete no workspace is open until the page opens one |
| `sync_now` | | `null` |
| `refused` | | `RefusedChange[]`: `{ id, at, reason, project, item, title, field, value }`, all text for people |
| `clear_refused` | `{ ids }` | `null` |
| `me`, `rename`, `change_password`, `rename_workspace`, `members`, `set_role`, `remove_member`, `grants`, `set_grant`, `invites`, `create_invite`, `revoke_invite`, `devices`, `end_device` | as `TeamServer` in `backend.ts`, in snake_case, without the workspace id | as there; for the server of the open workspace |

A `Visit` is `{ visit, server, user, workspaces: WorkspaceInfo[], can_create, workspace_id }`: a sign-in that no workspace uses yet, held in Rust under the id `visit` until the app closes. `workspace_id` is the workspace an invite led to, or null. `create_invite` answers `{ invite, link }`, with a `teamboard://` link for an embedded server and a browser link otherwise.

`team_state` is the event the shell emits when any of this changes, and also a command that answers it:

```ts
interface TeamState {
  workspace: string;          // id of the open workspace
  phase: "loading" | "synced" | "sending" | "offline" | "signed_out" | "removed" | "incompatible" | "untrusted" | "failed";
  message: string | null;     // a sentence for the last three
  progress: { done: number; of: number } | null;   // projects, while loading
  pending: number;            // edits not sent yet
  refused: number;
  last_sync: number | null;
}
```

`synced` is only said once the server has answered and nothing waits. Until the first answer after a start, while an edit waits, and while the server says it's busy, the phase is `sending`, with `pending` 0 when there is nothing to send.

It is null for a local workspace. `team_link` is the event for an opened `teamboard://` link, with the link; `team_link_take` answers and clears one that came before the page listened. The shell also emits `team_state` when only the open workspace's entry in `workspace_list` changed (its name, role, read-only projects or user), and the page reads the list again after each event. `me` brings that entry up to date before it answers, and so do `rename` and `rename_workspace`. What changes in the store reaches the screens through `data_version`, as a change by the command does.

Closing the window is the shell's and the page's own business, without a server: once the page has called `close_ready`, the shell sends the event `closing` before the window closes. The page saves what is still being typed and answers with `close_window({ saved })`. With `saved: false` the window stays open. The next try asks again, so that what was typed since is saved, and closes the window whatever the answer. The shell waits two seconds for the answer. Before the app ends, it gives the last edits up to 700 ms to reach the server; what doesn't make it goes out at the next start. The store says whether edits wait, not the engine, which may not have seen the last one yet. Connectors, the sync engine and the hosted server are stopped at the same time, and the app ends after 3 seconds even if one of them hasn't.

The page also keeps what is typed and not saved yet on the disk, for when it never hears `closing`: Windows ends the app at log-out without asking the page, and an app can crash. `drafts_keep({ text })` writes it to `unsaved.json` beside `workspaces.json`, shortly after each key press, and null removes the file. `drafts_read` answers it at the next start, and the page then saves each text to the item it was typed in. If somebody has changed that field since, the page leaves it alone and offers the typed text in a notice. The text stays on this computer, isn't encrypted, and goes away once it is saved.

What the shell does in more than one step can be cut short by a crash, and the next start puts it right:

- **The workspace's kind.** The store's binding decides whether a workspace is local, joined or hosted, and `workspaces.json` follows it when the workspace opens. A workspace is hosted when its server is on this computer and has this app's certificate, even at a port the server had before.
- **A new port of the hosted server.** The new port is saved first, then the server starts there, and then `sync_move` changes the address in the store of each workspace that is on it. Each start of the server does the last step again for a store that isn't there yet.
- **A server that was being made.** `Server/` holds the file `unfinished` until its first workspace is there. A start that finds the file deletes nothing when a store is already bound to that server, and only takes the mark away.
- **Removing a copy.** The entry in `workspaces.json` gets `removing` before the first file goes, and leaves the list with the last one. The next start goes on with it. A store that isn't bound to a server was made there meanwhile, and is kept.

A copy with a folder of its own (`Workspaces/<id>/`) goes with that folder: its backups and its connectors. One at the default place shares the app's folder, so `Backups/` and `Connectors/` stay there and its connectors are turned off.

The hosted server listens on all IPv4 addresses of the computer, and `addresses` names only those. An opened invite link only fills in the form. While a dialog holds text that isn't saved yet, the link waits until the dialog closes.

The shell writes what the sync reports to `sync.log` beside `workspaces.json`, without tokens or the text of work items.

The store's own claim methods refuse on a bound store, so the shell answers `store_call` of `release_task` there with the server call of "Claims".

## Core interface

In `core/src/sync/`, public to the server and the sync crate:

```rust
// Server side
pub trait Permits { fn role_in(&self, project_id: &str) -> Option<SyncRole>; fn role(&self) -> SyncRole; fn handle(&self) -> &str; }
impl ProjectStore {
    pub fn sync_answer(&self, request: &SyncRequest, who: &dyn Permits) -> Result<SyncAnswer, SyncError>;   // revision left 0 for the server
    pub fn sync_project(&self, project_id: &str, who: &dyn Permits) -> Result<ProjectState, SyncError>;
}
// Client side
impl ProjectStore {
    pub fn sync_binding(&self) -> Result<Option<Binding>, CoreError>;       // server, workspace, user, cursor, pushed, ...
    pub fn sync_bind(&self, binding: NewBinding) -> Result<(), CoreError>;
    pub fn sync_move(&self, server: &str) -> Result<(), CoreError>;         // the same server at another address
    pub fn sync_unbind(&self) -> Result<(), CoreError>;
    pub fn sync_export(&self) -> Result<(String, i64), CoreError>;          // for sharing: export and feed number
    pub fn sync_request(&self, limit: usize) -> Result<Outgoing, CoreError>; // the request, and what sync_take needs
    pub fn sync_take(&self, asked: &Outgoing, answer: &SyncAnswer) -> Result<Taken, CoreError>;
    pub fn sync_take_project(&self, state: &ProjectState) -> Result<Taken, CoreError>;
    pub fn sync_new_device(&self) -> Result<(), CoreError>;
    pub fn sync_pending(&self) -> Result<u32, CoreError>;
    pub fn sync_refused(&self) -> Result<Vec<RefusedChange>, CoreError>;
    pub fn sync_clear_refused(&self, ids: &[i64]) -> Result<(), CoreError>;
}
```

- `SyncRequest.lines` is raw JSON, so one line that can't be read is refused alone. `sync_request` stops at `limit`, at 500 lines, or at 8 MiB, whichever comes first.
- `Outgoing` is `{ request, pushed, last, more }`: `pushed` before and after the answer, and whether more lines wait.
- `Taken` is `{ dropped, missing, pending, refused, forgotten, mismatched }`. After an answer the projects in `mismatched` aren't in `have` any more, so the next answer names them as missing. After a full load there is nothing left but the log.
- `Binding` is `{ server, workspace, user, cursor, pushed, revision, have }`, and `NewBinding` its first three with `pushed`.
- `sync_move` changes only the server's address. The cursor, what was sent and what is there stay, so nothing is loaded or sent twice. It is one write, so a crash leaves the old address or the new one.
- `Permits::role_in` is also asked about projects that the same request made.
- Device ids aren't tied to users here; the server crate does that before it calls `sync_answer`.
- Lines that came from the server have the id `<device>:<seq>` in `openboard changes`, like the store's own.

`SyncError` is `DeviceConflict` or a `CoreError`. The bridge gets `sync_refused` and `sync_clear_refused` only; the server denies both to browsers.

## Kept for later

- Sharing leaves the History of projects, lanes, labels, cycles, modules and deleted items in the copy of the store. Carrying it to the server needs a place for it in the export format.
- The server's feed is never compacted. A cursor from before a compaction would already be handled: every project is loaded again.
- The digest reads the whole project, so an edit in a project of 5,000 items costs both sides tens of milliseconds.
- Lines for fields that an older server doesn't know are refused, and stay in the refused list.
