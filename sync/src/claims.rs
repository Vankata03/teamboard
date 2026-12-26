//! Agents' tools on a store that may be bound to a team server. Claims on a bound one are calls to the
//! server, with a sync before, so that an item made a moment ago is there and another's claim is seen,
//! and one after, so that the store shows the result. Everything else stays local.

use std::path::Path;
use std::sync::Arc;

use openboard_core::agent::{self, Claims};
use openboard_core::{AgentSession, CoreError, ProjectStore, TaskItem};
use serde_json::{Value, json};

use crate::error::Error;
use crate::replica::{Replica, ServerInfo};

/// Whether a tool call claims, releases, or changes a claim.
pub fn needs_server(tool: &str, args: &Value) -> bool {
    match tool {
        "claim_task" | "release_task" => true,
        "update_task" => args.get("agent_session").is_some_and(|session| !session.is_null() && session != ""),
        _ => false,
    }
}

/// `agent::call`, for the command and its MCP server.
pub fn call_tool(store: &Arc<ProjectStore>, store_path: &str, tool: &str, args: &Value) -> Result<Value, CoreError> {
    if !needs_server(tool, args) || store.sync_binding()?.is_none() {
        return agent::call(store, tool, args);
    }
    let server = ServerClaims::connect(store, Path::new(store_path)).map_err(refused)?;
    agent::call_claiming(store, tool, args, &server)
}

/// Claims on the team server of a bound store.
pub struct ServerClaims {
    store: Arc<ProjectStore>,
    replica: Replica,
}

impl ServerClaims {
    /// Connects and syncs.
    pub fn connect(store: &Arc<ProjectStore>, store_path: &Path) -> crate::Result<Self> {
        let replica = Replica::new(store.clone(), store_path)?;
        ServerInfo::of(replica.client())?;
        replica.sync(&mut |_| {})?;
        Ok(Self { store: store.clone(), replica })
    }

    fn call(&self, task_id: &str, what: &str, body: &Value) -> Result<Value, CoreError> {
        let answer = self.replica.client().post(&self.replica.task_path(task_id, what), body).map_err(refused)?;
        // The server has decided. When this fails, the store shows it after the next sync.
        let _ = self.replica.sync(&mut |_| {});
        Ok(answer)
    }

    fn task(&self, task_id: &str) -> Result<TaskItem, CoreError> {
        self.store.task(task_id.into())?.ok_or_else(|| CoreError::NotFound { id: task_id.into() })
    }
}

/// What went wrong between here and the server, as the tools answer errors.
fn refused(error: Error) -> CoreError {
    CoreError::InvalidInput {
        message: match error.kind.as_ref() {
            "offline" => format!("Claiming needs a connection to the team server. {error}"),
            "signed_out" => "This device is signed out of the team server. Sign in again in the app to claim.".into(),
            "not_found" => "You aren't in this workspace any more, or the item is gone.".into(),
            _ => error.message,
        },
    }
}

impl Claims for ServerClaims {
    fn claim(&self, task_id: String, agent: String, claim: Option<String>, force: bool) -> Result<TaskItem, CoreError> {
        // A key of our own, so that a claim whose answer got lost can be asked for again: it then resumes.
        let key = claim.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let body = |force: bool| json!({ "agent": agent, "claim": key, "force": force });
        let path = self.replica.task_path(&task_id, "claim");
        let first = match self.replica.client().post::<Value>(&path, &body(force)) {
            // Without `force`: whoever took it since keeps it.
            Err(error) if error.is("offline") => self.replica.client().post(&path, &body(false)),
            answer => answer,
        };
        let answer = first.map_err(refused)?;
        let synced = self.replica.sync(&mut |_| {});
        let mut task = self.task(&task_id)?;
        if synced.is_err() {
            // The store doesn't show it yet, but the claim is made.
            (task.agent, task.agent_session) = (agent.trim().to_lowercase(), AgentSession::Working);
        }
        task.agent_claim = answer["claim"].as_str().unwrap_or(&key).to_string();
        Ok(task)
    }

    fn release(&self, task_id: String, agent: Option<String>, claim: Option<String>) -> Result<TaskItem, CoreError> {
        self.call(&task_id, "release", &json!({ "agent": agent, "claim": claim }))?;
        self.task(&task_id)
    }

    fn set_session(
        &self,
        task_id: String,
        session: AgentSession,
        agent: Option<String>,
        claim: Option<String>,
    ) -> Result<TaskItem, CoreError> {
        self.call(&task_id, "session", &json!({ "session": session, "agent": agent, "claim": claim }))?;
        self.task(&task_id)
    }
}
