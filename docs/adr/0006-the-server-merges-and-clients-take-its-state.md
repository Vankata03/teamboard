# ADR 0006: The server merges, and clients take its state

- Status: accepted
- Date: 2026-12-26
- Changes: how ADR 0003 pulls, and how ADR 0004 lets the host reach its own workspace

## Context

ADR 0003 sends change lines both ways and lets every device merge them with `apply`. Three things in the code speak against doing the merge on each device:

- `apply` doesn't give the same result everywhere. The device that deletes an item removes it, while every other device archives it. A number that two devices gave to different items is settled on each device with a change of its own. The order in which lines arrive decides whether a lane may go.
- History is written by whoever applies the line, with that device's old values and outcomes, so no two devices have the same History.
- A device that joins, regains access to a project, or takes back a refused edit needs state, not lines. The feed doesn't reach back to before it existed.

Phase 3 is done when all devices end up with the same data and the same History.

## Decision

**Push lines, pull state.** A client sends its own change lines, as ADR 0003 says, and the server merges them field by field with `apply`. The answer isn't lines. It is the current rows of everything that changed since the client last asked, what is gone, and the new History entries. The client replaces its rows with them and puts its own unsent edits back on top. Merging happens in one place, so there is one result.

**One request does both.** Push and pull are one request and one transaction on the server. Whatever a pushed line named comes back as the server has it, so a refused edit is undone without a special case.

**A project is the unit of a full load.** A project that a client lacks, or can't bring up to date, is loaded whole. Joining, a new grant, a restored server backup and repair all go this way.

**A digest checks it.** The server sends a hash of each project it touched. A client with nothing left to send compares it with its own and loads the project again when they differ.

**The host is a client too.** The desktop app that hosts a workspace runs the embedded server and syncs with it over the loopback address, like any member. It doesn't open the server's store in-process.

The contract is [SYNC.md](../architecture/SYNC.md).

## Alternatives considered

- **Lines both ways, with `apply` made deterministic.** Every rule, present and future, would have to give the same result for any order of arrival, and old clients would have to agree with new servers about it.
- **Replaying unsent edits on a second copy of the store.** Correct, but it doubles the disk space and copies the file at each sync.
- **The host opens its workspace in-process.** Saves one copy of the data. It needs a second way for the app, the command and agents to reach a store, and the host couldn't work while its server is off.

## Consequences

- A change to a merge rule needs a new server only.
- A client sends each edit as a line but receives whole rows. Rows are small, so this costs little.
- `apply` as a command (`openboard apply`) keeps its behaviour for connectors.
- The host's machine keeps two copies of a hosted workspace.
- A client that the server has never seen needs all History of its projects once, which can be large.
- Item ids that the server has given out never change. Of two items made with one number, the one that arrives later gets a new number, whichever was made first.

## Conditions for reconsideration

Projects so large that loading one whole takes minutes, or a need for clients to sync with each other without a server.
