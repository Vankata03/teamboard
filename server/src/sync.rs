//! Device sync (`docs/architecture/SYNC.md`): the requests under `/sync/v1`. The merging and what an
//! answer holds are the core's; this checks who asks and keeps the revision.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::Router;
use axum::body::{Body, Bytes, HttpBody};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderValue, header};
use axum::response::Response;
use axum::routing::{get, post};
use openboard_core::sync::{LineOutcome, MAX_LINES, Permits, SyncError, SyncRequest, SyncRole};
use openboard_core::{AgentSession, ItemKind, ProjectStore, TaskItem};
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::accounts::{Access, Role};
use crate::api::{self, Caller, Path, Shared, ok};
use crate::error::ApiError;
use crate::{App, calls};

pub(crate) const ROOT: &str = "/sync/v1";
/// The first and last version of the protocol spoken here.
pub(crate) const VERSIONS: (u32, u32) = (1, 1);
const MAX_BODY: usize = 16 * 1024 * 1024;
/// Requests of one user's devices under way at once, from the first byte of the body to the last of the
/// answer. Each may hold a large body or a whole project in memory, for as long as a slow line takes.
pub(crate) const MAX_OF_ONE_USER: usize = 16;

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

/// One of a user's requests. It counts until this is dropped, with the answer's last byte.
struct Place {
    app: Arc<App>,
    user: String,
}

impl Place {
    fn take(app: &Arc<App>, user: &str) -> Result<Self, ApiError> {
        let mut devices = app.devices.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = devices.entry(user.into()).or_default();
        if *count >= MAX_OF_ONE_USER {
            return Err(ApiError::busy());
        }
        *count += 1;
        Ok(Self { app: app.clone(), user: user.into() })
    }

    /// `{"ok": value}`. Written on a thread that may block: a project with all its History takes a while,
    /// and the threads that serve everybody are few.
    async fn answer(self, value: impl Serialize + Send + 'static) -> Result<Response, ApiError> {
        #[derive(Serialize)]
        struct Success<T> {
            ok: T,
        }
        let writing = |_: &Arc<App>| serde_json::to_vec(&Success { ok: value }).map_err(ApiError::internal);
        let body = self.app.clone().blocking(writing).await?;
        let mut response = Response::new(Body::new(Leaving { body: body.into(), _place: self }));
        response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        Ok(response)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut devices = self.app.devices.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = devices.get_mut(&self.user) {
            *count -= 1;
            if *count == 0 {
                devices.remove(&self.user);
            }
        }
    }
}

/// An answer on its way out, with its request's place.
struct Leaving {
    body: Body,
    _place: Place,
}

impl HttpBody for Leaving {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, axum::Error>>> {
        Pin::new(&mut self.body).poll_frame(context)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.body.size_hint()
    }
}

/// Reads a request. A few bytes of JSON can take many more as values, so lines over the limit are only
/// counted.
fn read(bytes: &[u8]) -> Result<SyncRequest, ApiError> {
    #[derive(Deserialize)]
    struct Counted {
        #[serde(default)]
        lines: Vec<IgnoredAny>,
    }
    let wrong = |error| ApiError::bad_call(format!("The request's body is wrong: {error}."));
    let Counted { lines } = serde_json::from_slice(bytes).map_err(wrong)?;
    if lines.len() > MAX_LINES {
        return Err(ApiError::invalid(format!("At most {MAX_LINES} changes fit in one request.")));
    }
    serde_json::from_slice(bytes).map_err(wrong)
}

async fn sync(
    State(app): Shared,
    Path(id): Path<String>,
    caller: Caller,
    request: axum::extract::Request,
) -> Result<Response, ApiError> {
    let place = Place::take(&app, &caller.user.id)?;
    // Edits of a day offline over a slow line take longer than an ordinary request may.
    let bytes = api::arriving(request, app.bounds.file).await?;
    let (workspace, user) = (id.clone(), caller.user.id);
    let syncing = app.in_workspace(&caller.session, &id, move |app, held, access| {
        // Only now, so that no more than one request in a workspace takes its room as values.
        let request = read(&bytes)?;
        drop(bytes);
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
    let answer = syncing.await.0?;
    place.answer(answer).await
}

async fn project(
    State(app): Shared,
    Path((id, project_id)): Path<(String, String)>,
    caller: Caller,
) -> Result<Response, ApiError> {
    let place = Place::take(&app, &caller.user.id)?;
    let reading = app.in_workspace(&caller.session, &id, move |_, held, access| {
        let mut state = held.store().sync_project(&project_id, access)?;
        state.revision = held.revision();
        Ok(state)
    });
    let state = reading.await.0?;
    place.answer(state).await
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
        let _place = Place::take(self, &caller.user.id)?;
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
