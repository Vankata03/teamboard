//! Device sync (`docs/architecture/SYNC.md`): the requests under `/sync/v1`. The merging and what an
//! answer holds are the core's; this checks who asks and keeps the revision.

use std::sync::Arc;

use axum::Router;
use axum::extract::{DefaultBodyLimit, State};
use axum::response::Response;
use axum::routing::{get, post};
use openboard_core::sync::{LineOutcome, Permits, SyncError, SyncRequest, SyncRole};
use openboard_core::{AgentSession, ItemKind, ProjectStore, TaskItem};
use serde::Deserialize;
use serde_json::json;

use crate::accounts::{Access, Role};
use crate::api::{self, Caller, Path, Shared, ok};
use crate::error::ApiError;
use crate::{App, calls};

pub(crate) const ROOT: &str = "/sync/v1";
/// The first and last version of the protocol spoken here.
pub(crate) const VERSIONS: (u32, u32) = (1, 1);
const MAX_BODY: usize = 16 * 1024 * 1024;

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/workspaces/{id}", post(sync).layer(DefaultBodyLimit::max(MAX_BODY)))
        .route("/workspaces/{id}/projects/{project_id}", get(project))
        .route("/workspaces/{id}/tasks/{task_id}/claim", post(claim))
        .route("/workspaces/{id}/tasks/{task_id}/release", post(release))
        .route("/workspaces/{id}/tasks/{task_id}/session", post(set_session))
        .method_not_allowed_fallback(async || ApiError::bad_call("That request doesn't take this method."))
}

fn sync_role(role: Role) -> SyncRole {
    match role {
        Role::Viewer => SyncRole::Viewer,
        Role::Member => SyncRole::Member,
        Role::Admin => SyncRole::Admin,
        Role::Owner => SyncRole::Owner,
    }
}

impl Permits for Access {
    fn role_in(&self, project_id: &str) -> Option<SyncRole> {
        Access::role_in(self, project_id).map(sync_role)
    }

    fn role(&self) -> SyncRole {
        sync_role(self.role)
    }

    fn handle(&self) -> &str {
        &self.handle
    }
}

impl From<SyncError> for ApiError {
    fn from(error: SyncError) -> Self {
        match error {
            SyncError::DeviceConflict => Self::device_conflict(SyncError::DeviceConflict.to_string()),
            SyncError::Core(error) => error.into(),
        }
    }
}

async fn sync(
    State(app): Shared,
    Path(id): Path<String>,
    caller: Caller,
    request: axum::extract::Request,
) -> Result<Response, ApiError> {
    // Edits of a day offline over a slow line take longer than an ordinary request may.
    let bytes = api::arriving(request, app.bounds.file).await?;
    let request: SyncRequest = serde_json::from_slice(&bytes)
        .map_err(|error| ApiError::bad_call(format!("The request's body is wrong: {error}.")))?;
    drop(bytes);
    let (workspace, user) = (id.clone(), caller.user.id);
    let syncing = app.in_workspace(&caller.session, &id, move |app, held, access| {
        app.accounts.claim_replica(&workspace, &request.device, &user)?;
        // One transaction, so a refused request wrote nothing. Neither did a line that was refused or is
        // known already, as after an answer that got lost.
        let mut answer = held.store().sync_answer(&request, access)?;
        if answer.results.iter().any(|result| matches!(result.outcome, LineOutcome::Applied | LineOutcome::Older)) {
            held.bump();
        }
        answer.revision = held.revision();
        Ok(answer)
    });
    syncing.await.0.map(ok)
}

async fn project(
    State(app): Shared,
    Path((id, project_id)): Path<(String, String)>,
    caller: Caller,
) -> Result<Response, ApiError> {
    let reading = app.in_workspace(&caller.session, &id, move |_, held, access| {
        let mut state = held.store().sync_project(&project_id, access)?;
        state.revision = held.revision();
        Ok(state)
    });
    reading.await.0.map(ok)
}

impl App {
    /// Runs one of the core's claim methods on a work item for a member of its project. History names the
    /// agent with the user when the agent asks, and the user alone when they do it for one.
    async fn claiming(
        self: &Arc<Self>,
        caller: Caller,
        id: String,
        task_id: String,
        agent: Option<String>,
        change: impl FnOnce(&ProjectStore, String) -> Result<TaskItem, openboard_core::CoreError> + Send + 'static,
    ) -> Result<TaskItem, ApiError> {
        let claiming = self.in_workspace(&caller.session, &id, move |_, held, access| {
            calls::check_item(held.store(), access, ItemKind::Task, &task_id, Role::Member)?;
            let actor = match agent {
                Some(agent) => format!("{}/{}", access.handle, agent.trim().to_lowercase()),
                None => access.handle.clone(),
            };
            held.store().set_actor(actor);
            Ok(held.changing(|store| change(store, task_id))?)
        });
        claiming.await.0
    }
}

#[derive(Deserialize)]
struct ClaimBody {
    agent: String,
    claim: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn claim(
    State(app): Shared,
    Path((id, task_id)): Path<(String, String)>,
    caller: Caller,
    body: api::Body,
) -> Result<Response, ApiError> {
    let ClaimBody { agent, claim, force } = api::read(body)?;
    let claimed = app
        .claiming(caller, id, task_id, Some(agent.clone()), move |store, task| {
            store.claim_task(task, agent, claim, force)
        })
        .await?;
    Ok(ok(json!({ "claim": claimed.agent_claim })))
}

#[derive(Deserialize)]
struct ReleaseBody {
    agent: Option<String>,
    claim: Option<String>,
}

async fn release(
    State(app): Shared,
    Path((id, task_id)): Path<(String, String)>,
    caller: Caller,
    body: api::Body,
) -> Result<Response, ApiError> {
    let ReleaseBody { agent, claim } = api::read(body)?;
    // The app names the agent it shows as the holder; only the agent itself has the key.
    let actor = agent.clone().filter(|_| claim.is_some());
    app.claiming(caller, id, task_id, actor, move |store, task| store.release_task(task, agent, claim)).await?;
    Ok(ok(json!({})))
}

#[derive(Deserialize)]
struct SessionBody {
    session: AgentSession,
    agent: Option<String>,
    claim: Option<String>,
}

async fn set_session(
    State(app): Shared,
    Path((id, task_id)): Path<(String, String)>,
    caller: Caller,
    body: api::Body,
) -> Result<Response, ApiError> {
    let SessionBody { session, agent, claim } = api::read(body)?;
    let actor = agent.clone().filter(|_| claim.is_some());
    let change = move |store: &ProjectStore, task: String| store.set_agent_session(task, session, agent, claim);
    app.claiming(caller, id, task_id, actor, change).await?;
    Ok(ok(json!({})))
}
