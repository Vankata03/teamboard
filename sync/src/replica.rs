//! Bringing one replica up to date: what `docs/architecture/SYNC.md` says a client does, once, on the
//! caller's thread. Any number of processes may do it with one store at the same time; the core drops
//! an answer that another process was quicker with.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use openboard_core::ProjectStore;
use openboard_core::sync::{Binding, LineOutcome, MAX_LINES, Outgoing, ProjectState, SyncAnswer};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::address::{ServerAddress, encode};
use crate::error::{Error, Result};
use crate::tokens::Tokens;
use crate::transport::Client;

/// The version of the protocol spoken here.
const VERSION: u32 = 1;
/// Rounds that may bring nothing forward before giving up for now.
const PATIENCE: u32 = 20;

/// `GET /api/v1/server`.
#[derive(Debug, Clone, Deserialize)]
pub struct ServerInfo {
    pub version: String,
    pub setup_needed: bool,
    /// Missing from a server that is older than sync.
    #[serde(default)]
    pub sync: Option<Versions>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Versions {
    pub min: u32,
    pub max: u32,
}

impl ServerInfo {
    /// Asks the server what it speaks; refused when that has nothing in common with this app.
    pub fn of(client: &Client) -> Result<Self> {
        let info: Self = client.get("/api/v1/server")?;
        match info.sync {
            Some(Versions { min, max }) if (min..=max).contains(&VERSION) => Ok(info),
            Some(Versions { min, .. }) if min > VERSION => {
                Err(Error::incompatible("This app is too old for the team server. Update the app to go on syncing."))
            }
            _ => Err(Error::incompatible("The team server is too old for this app. Its operator has to update it.")),
        }
    }
}

/// What a sync is busy with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    Sending { pending: u32 },
    Loading { done: usize, of: usize },
}

/// A bound store with a connection to its server.
pub struct Replica {
    store: Arc<ProjectStore>,
    client: Client,
    workspace: String,
}

impl Replica {
    /// With the token from the password store; `signed_out` when there is none.
    pub fn new(store: Arc<ProjectStore>, store_path: &Path) -> Result<Self> {
        let binding = store.sync_binding()?.ok_or_else(not_bound)?;
        let token = Tokens::for_store(store_path).get(&binding.workspace, &binding.user)?;
        Self::with_token(store, &binding, &token.ok_or_else(Error::signed_out)?)
    }

    pub fn with_token(store: Arc<ProjectStore>, binding: &Binding, token: &str) -> Result<Self> {
        let client = Client::new(ServerAddress::from_binding(&binding.server)?)?.signed_in(token, &binding.user)?;
        Ok(Self { store, client, workspace: binding.workspace.clone() })
    }

    pub(crate) fn until(self, stopped: tokio::sync::watch::Receiver<bool>) -> Self {
        Self { client: self.client.until(stopped), ..self }
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub fn workspace(&self) -> &str {
        &self.workspace
    }

    fn path(&self, rest: &str) -> String {
        format!("/sync/v1/workspaces/{}{rest}", encode(&self.workspace))
    }

    /// The path of a request about one work item.
    pub(crate) fn task_path(&self, task_id: &str, what: &str) -> String {
        self.path(&format!("/tasks/{}/{what}", encode(task_id)))
    }

    /// Sends what is pending and takes what is new, until neither side has anything left. Answers whether
    /// anything came from the server.
    pub fn sync(&self, tell: &mut dyn FnMut(Progress)) -> Result<Synced> {
        let mut synced = Synced::default();
        let (mut limit, mut idle, mut conflicts) = (MAX_LINES, 0, 0);
        loop {
            let asked = self.store.sync_request(limit)?;
            if !asked.request.lines.is_empty() {
                tell(Progress::Sending { pending: self.store.sync_pending()? });
            }
            let answer: SyncAnswer = match self.client.post(&self.path(""), &asked.request) {
                Ok(answer) => answer,
                Err(error) if error.is("device_conflict") && conflicts < 3 => {
                    conflicts += 1;
                    // Unless another process has done it already.
                    if self.store.device()? == asked.request.device {
                        self.store.sync_new_device()?;
                    }
                    continue;
                }
                Err(error) if error.is("too_large") && asked.request.lines.len() > 1 => {
                    limit = asked.request.lines.len() / 2;
                    continue;
                }
                Err(error) if error.is("too_large") && !asked.request.lines.is_empty() => self.give_up_line(&asked)?,
                Err(error) => return Err(error),
            };
            let taken = self.store.sync_take(&asked, &answer)?;
            if taken.dropped {
                idle += 1;
                patient(idle)?;
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            synced.revision = answer.revision;
            synced.changed |= !answer.changes.is_empty() || !taken.missing.is_empty();
            synced.access |= taken.refused > 0 || !taken.forgotten.is_empty();
            synced.mismatched.extend(taken.mismatched.iter().cloned());
            let loaded = self.load(&taken.missing, tell)?;
            let more = asked.more || taken.pending > 0 || !taken.missing.is_empty() || !taken.mismatched.is_empty();
            if !more {
                return Ok(synced);
            }
            idle = if loaded > 0 || !asked.request.lines.is_empty() { 0 } else { idle + 1 };
            patient(idle)?;
        }
    }

    fn load(&self, missing: &[String], tell: &mut dyn FnMut(Progress)) -> Result<usize> {
        let mut loaded = 0;
        for (done, project) in missing.iter().enumerate() {
            tell(Progress::Loading { done, of: missing.len() });
            let path = self.path(&format!("/projects/{}?core={}", encode(project), openboard_core::sync::CORE_VERSION));
            let state: ProjectState = match self.client.get(&path) {
                Ok(state) => state,
                // Deleted or hidden since the answer; the next one says so.
                Err(error) if error.is("not_found") => continue,
                Err(error) => return Err(error),
            };
            if !self.store.sync_take_project(&state)?.dropped {
                loaded += 1;
            }
        }
        Ok(loaded)
    }

    /// The server takes no request as large as this one change. It goes to the refused list, as any
    /// other that the server doesn't take, and the ones after it can go on: a stand-in with its id and
    /// item, which the server can't apply, takes its place.
    fn give_up_line(&self, asked: &Outgoing) -> Result<SyncAnswer> {
        let mut request = asked.request.clone();
        for line in &mut request.lines {
            for (key, value) in
                [("op", json!("set")), ("field", json!("too_large")), ("old", Value::Null), ("new", Value::Null)]
            {
                line[key] = value;
            }
        }
        let mut answer: SyncAnswer = self.client.post(&self.path(""), &request)?;
        for result in &mut answer.results {
            if result.outcome == LineOutcome::Refused {
                result.reason = Some("This change is too large for the team server.".into());
            }
        }
        Ok(answer)
    }
}

/// What came of a sync.
#[derive(Debug, Default)]
pub struct Synced {
    pub revision: u64,
    /// The server had something new.
    pub changed: bool,
    /// A change was refused or a project is gone: what the user may do is perhaps not what it was.
    pub access: bool,
    /// Projects whose copy differed from the server's and was loaded again, for a log.
    pub mismatched: Vec<String>,
}

fn patient(idle: u32) -> Result<()> {
    if idle < PATIENCE {
        return Ok(());
    }
    Err(Error::new("internal", "Syncing doesn't come to an end. It will be tried again."))
}

pub(crate) fn not_bound() -> Error {
    Error::invalid("This workspace isn't on a team server.")
}
