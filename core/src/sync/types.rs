//! What crosses between a replica and its server, as JSON, and what the replica's side answers its
//! caller with.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::CoreError;
use crate::model::AgentSession;

/// Lines in one request at most.
pub const MAX_LINES: usize = 500;

/// A role in a workspace or a project, least first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncRole {
    Viewer,
    Member,
    Admin,
    Owner,
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    /// The server has another change under an id the request uses: the replica is a copy or was
    /// restored from a backup. Nothing was applied.
    #[error("Another copy of this workspace has used this device's id.")]
    DeviceConflict,
    #[error(transparent)]
    Core(#[from] CoreError),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncRequest {
    pub device: String,
    pub core: u32,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub have: Vec<String>,
    /// Kept as JSON, so one malformed line is refused on its own.
    #[serde(default)]
    pub lines: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncAnswer {
    pub revision: u64,
    pub core: u32,
    /// The server's edit clock, past every change in the answer.
    pub clock: String,
    pub cursor: String,
    pub results: Vec<LineResult>,
    pub projects: Vec<SyncProject>,
    pub missing: Vec<String>,
    pub changes: Changes,
    pub claims: Vec<Claim>,
    pub digests: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineOutcome {
    Applied,
    Older,
    Known,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineResult {
    pub id: String,
    pub outcome: LineOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncProject {
    pub id: String,
    pub role: SyncRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claim {
    pub task: String,
    pub agent: String,
    pub session: AgentSession,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Changes {
    pub rows: BTreeMap<String, Vec<StateRow>>,
    pub gone: Vec<Gone>,
    pub orders: Vec<Order>,
    /// By work item: its History from this number on is what `history` has, and nothing else.
    #[serde(default)]
    pub history_from: BTreeMap<String, i64>,
    pub history: Vec<HistoryRow>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
            && self.gone.is_empty()
            && self.orders.is_empty()
            && self.history_from.is_empty()
            && self.history.is_empty()
    }
}

/// A row in the export file's field names, without claims, with who changed it last and when.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StateRow {
    pub row: Map<String, Value>,
    pub actor: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Gone {
    pub entity: String,
    pub id: String,
    pub project_id: String,
    pub actor: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Order {
    pub entity: String,
    pub id: String,
    pub field: String,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryKind {
    /// Of a work item (`task_change`).
    Task,
    /// Of anything else, or of an item that is gone (`entity_change`).
    Item,
}

/// One History entry, with its number on the server. The two kinds are numbered apart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryRow {
    pub kind: HistoryKind,
    pub number: i64,
    pub entity: String,
    pub entity_id: String,
    pub project_id: String,
    pub at: i64,
    pub field: String,
    pub old_value: String,
    pub new_value: String,
    pub actor: String,
    pub device: String,
    pub clock: String,
    pub origin: String,
    pub outcome: String,
    pub old_raw: String,
    pub new_raw: String,
    pub reason: String,
    pub target_project: String,
}

/// One project whole.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectState {
    pub revision: u64,
    pub core: u32,
    pub clock: String,
    pub project_id: String,
    pub changes: Changes,
    pub digest: String,
}

/// Where a replica belongs, and its place there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    pub server: String,
    pub workspace: String,
    pub user: String,
    pub cursor: Option<String>,
    /// The last feed number the server has answered for.
    pub pushed: i64,
    /// The server's revision in the last answer taken.
    pub revision: u64,
    /// Projects loaded whole.
    pub have: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewBinding {
    pub server: String,
    pub workspace: String,
    pub user: String,
    /// 0 for a new, empty store; the number from `sync_export` for a shared one.
    pub pushed: i64,
}

/// A request to send, and what taking its answer needs.
#[derive(Debug, Clone, PartialEq)]
pub struct Outgoing {
    pub request: SyncRequest,
    /// `pushed` when it was made.
    pub pushed: i64,
    /// `pushed` once it's answered.
    pub last: i64,
    /// More lines wait than fit in this request.
    pub more: bool,
}

/// What became of an answer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Taken {
    /// Another process has synced meanwhile, so the answer was dropped. Ask again.
    pub dropped: bool,
    /// Projects to load whole next.
    pub missing: Vec<String>,
    /// Lines that still wait to be sent.
    pub pending: u32,
    /// Changes added to the refused list.
    pub refused: u32,
    /// Projects that aren't here any more, because they are deleted or the user can't see them.
    pub forgotten: Vec<String>,
    /// Projects whose digest differs from the server's. After an answer they are loaded whole again
    /// (the next answer names them in `missing`); after a full load there is nothing left to do but
    /// write it to a log.
    pub mismatched: Vec<String>,
}

/// A change the server refused, for the user to read and copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefusedChange {
    pub id: i64,
    pub at: i64,
    pub project_id: String,
    pub entity: String,
    pub entity_id: String,
    /// The item's title or name, as it was here.
    pub title: String,
    pub op: String,
    pub field: String,
    /// What the change set: a text as it is, anything else as JSON.
    pub value: String,
    pub reason: String,
}
