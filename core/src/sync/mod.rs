//! Device sync with a team server, without the network: what the server does with a request and what a
//! replica does with the answer. The contract is `docs/architecture/SYNC.md`.
//!
//! A replica sends its own feed lines, the server merges them into its store (`merge`) and answers
//! with the state of whatever changed (`answer`), and the replica takes that state and puts its unsent
//! edits back on top (`replica`). Merging happens in one place, so there is one result.

mod answer;
mod digest;
mod merge;
mod replica;
mod state;
#[cfg(test)]
mod tests;
mod types;

pub use types::{
    Binding, Changes, Claim, Gone, HistoryKind, HistoryRow, LineOutcome, LineResult, MAX_LINES, NewBinding, Order,
    Outgoing, ProjectState, RefusedChange, StateRow, SyncAnswer, SyncError, SyncProject, SyncRequest, SyncRole, Taken,
};

use rusqlite::Connection;

use crate::error::CoreError;
use crate::store::ProjectStore;

/// The version of the export format, whose field names the rows of an answer have. The two sides send
/// theirs as `core`.
pub const CORE_VERSION: u32 = crate::transfer::VERSION;

/// Who asks, as the server knows them.
pub trait Permits {
    /// The role in a project, or `None` for one the user must not learn about. Also asked for projects
    /// that were made in the same request.
    fn role_in(&self, project_id: &str) -> Option<SyncRole>;
    /// The role in the workspace.
    fn role(&self) -> SyncRole;
    /// The name History shows.
    fn handle(&self) -> &str;
}

/// The server side.
impl ProjectStore {
    /// Merges the lines of a request and answers with what changed since its cursor. `revision` is 0,
    /// for the server to fill in. A request without lines writes nothing.
    pub fn sync_answer(&self, request: &SyncRequest, who: &dyn Permits) -> Result<SyncAnswer, SyncError> {
        answer::answer(&self.connection(), request, who)
    }

    /// One project whole. Not found when the user can't see it. `revision` is 0, as above.
    pub fn sync_project(&self, project_id: &str, who: &dyn Permits) -> Result<ProjectState, SyncError> {
        answer::project(&self.connection(), project_id, who)
    }
}

/// The replica's side.
impl ProjectStore {
    /// The workspace on a server that this store belongs to, or `None` for a local one.
    pub fn sync_binding(&self) -> Result<Option<Binding>, CoreError> {
        replica::binding(&self.connection())
    }

    /// Makes this store a replica. Its changes after `pushed` are sent, and the server's state replaces
    /// what it has.
    pub fn sync_bind(&self, binding: NewBinding) -> Result<(), CoreError> {
        replica::bind(&self.connection(), &binding)
    }

    /// The same server has another address or certificate now. What was synced and what waits stays as it is.
    pub fn sync_move(&self, server: &str) -> Result<(), CoreError> {
        replica::move_to(&self.connection(), server)
    }

    /// Makes this store an ordinary local one again. It keeps everything but claims.
    pub fn sync_unbind(&self) -> Result<(), CoreError> {
        replica::unbind(&self.connection())
    }

    /// For sharing this store: an export, and the feed number to bind it with (`pushed`), read together.
    pub fn sync_export(&self) -> Result<(String, i64), CoreError> {
        replica::export(&self.connection())
    }

    /// The next request, with at most `limit` pending lines, and what [`Self::sync_take`] needs for its
    /// answer.
    pub fn sync_request(&self, limit: usize) -> Result<Outgoing, CoreError> {
        replica::request(&self.connection(), limit)
    }

    /// Takes the answer to `asked`, in one transaction.
    pub fn sync_take(&self, asked: &Outgoing, answer: &SyncAnswer) -> Result<Taken, CoreError> {
        replica::take(&self.connection(), asked, answer)
    }

    /// Takes one project whole.
    pub fn sync_take_project(&self, state: &ProjectState) -> Result<Taken, CoreError> {
        replica::take_project(&self.connection(), state)
    }

    /// Gives this store a new device id, and its pending lines with it: after a device conflict, and for
    /// a copy of a workspace.
    pub fn sync_new_device(&self) -> Result<(), CoreError> {
        replica::new_device(&self.connection())
    }

    /// How many changes wait to be sent.
    pub fn sync_pending(&self) -> Result<u32, CoreError> {
        replica::pending(&self.connection())
    }

    /// Changes the server refused, newest first.
    pub fn sync_refused(&self) -> Result<Vec<RefusedChange>, CoreError> {
        replica::refused(&self.connection())
    }

    pub fn sync_clear_refused(&self, ids: &[i64]) -> Result<(), CoreError> {
        replica::clear_refused(&self.connection(), ids)
    }
}

pub(crate) fn is_bound(conn: &Connection) -> Result<bool, CoreError> {
    let sql = "SELECT EXISTS (SELECT 1 FROM sync_binding)";
    Ok(conn.prepare_cached(sql)?.query_row([], |row| row.get(0))?)
}

pub(crate) fn refuse_when_bound(conn: &Connection, why: &str) -> Result<(), CoreError> {
    if is_bound(conn)? { Err(CoreError::invalid(why)) } else { Ok(()) }
}

/// Claims on a replica are calls to the server, so nothing claims behind its back.
pub(crate) fn refuse_claims(conn: &Connection) -> Result<(), CoreError> {
    refuse_when_bound(conn, "Claiming needs a connection to the team server.")
}

/// Runs `work` in a transaction of its own. One that only reads still sees a single state throughout.
fn transaction<T, E: From<CoreError>>(
    conn: &Connection,
    writes: bool,
    work: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let run = |sql: &str| conn.execute_batch(sql).map_err(|error| E::from(CoreError::from(error)));
    run(if writes { "BEGIN IMMEDIATE" } else { "BEGIN" })?;
    match work() {
        Ok(value) => match run("COMMIT") {
            Ok(()) => Ok(value),
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        },
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}
