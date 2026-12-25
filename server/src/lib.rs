//! The OpenBoard team server: accounts, workspaces and roles over the core's stores, an HTTP API, live
//! updates, and the web app. `docs/architecture/SERVER-API.md` is its contract.
//!
//! The binary is a thin shell over this library, which the desktop app will embed to host a workspace:
//! open a [`Server`] from a [`Config`], then [`serve`](Server::serve) it on a listener.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore, watch};

use accounts::{Access, Accounts};
use error::ApiError;
use limits::Limits;
use workspace::{Held, Workspace};

mod accounts;
mod api;
mod calls;
pub mod commands;
mod config;
mod error;
mod limits;
mod live;
mod secrets;
mod serving;
mod web;
mod workspace;

pub use config::Config;

/// One line in the server's log, which is its standard error. Never give it a password, a token, or
/// what a request sent.
pub(crate) fn log(line: std::fmt::Arguments<'_>) {
    eprintln!("openboard-server: {line}");
}

/// A server with its database open, not listening yet.
pub struct Server {
    app: Arc<App>,
}

/// What every request shares.
pub(crate) struct App {
    accounts: Arc<Accounts>,
    data: PathBuf,
    /// A cell each, so the requests that wait for one to open hold up no other.
    open: Mutex<HashMap<String, Arc<OnceCell<Arc<Workspace>>>>>,
    limits: Limits,
    /// Password hashes at once; each takes 19 MiB and a processor.
    hashing: Arc<Semaphore>,
    /// Imports at once; each may hold several times its file in memory.
    importing: Arc<Semaphore>,
    bounds: Bounds,
    /// Moves when a session or membership may have ended, so sockets check theirs.
    access: watch::Sender<u64>,
    stopping: watch::Sender<bool>,
    /// SHA-256 of the setup code, while the server had no users when it started.
    setup_code: Option<String>,
    origin: String,
    secure: bool,
    content_policy: String,
    trust_proxy: bool,
}

/// How much the server takes on, and how long it waits. Fixed, but for the tests.
pub(crate) struct Bounds {
    /// Connections at once, live updates included. More wait in the system's queue until one closes.
    connections: u32,
    /// For a request's headers, also on a connection that has made requests before.
    headers: Duration,
    /// For the body of an ordinary request.
    body: Duration,
    /// For the file of an import.
    file: Duration,
    /// For a turn that others have, to hash a password or to send an import, before saying it's busy.
    turn: Duration,
}

impl Default for Bounds {
    fn default() -> Self {
        Self {
            connections: 1024,
            headers: Duration::from_secs(30),
            body: Duration::from_secs(30),
            file: Duration::from_secs(10 * 60),
            turn: Duration::from_secs(10),
        }
    }
}

impl Server {
    /// Opens the data folder, making it when it isn't there. While there are no users yet, the log
    /// gets the setup code that the first one needs.
    pub fn open(config: &Config) -> Result<Self, String> {
        let origin = config.origin()?;
        make_private_folder(&config.data)
            .map_err(|error| format!("Can't use the data folder {}: {error}", config.data.display()))?;
        let accounts = Accounts::open(&commands::accounts_file(&config.data)).map_err(|error| error.message)?;
        let mut setup_code = None;
        if accounts.setup_needed().map_err(|error| error.message)? {
            let code = match &config.setup_code {
                Some(code) => code.clone(),
                None => secrets::new_token().map_err(|error| error.message)?,
            };
            log(format_args!("No accounts yet. Open {origin} and set the server up with this code: {code}"));
            setup_code = Some(secrets::token_hash(&code));
        }
        secrets::prepare();
        let processors = std::thread::available_parallelism().map_or(1, |count| count.get());
        let app = App {
            accounts: Arc::new(accounts),
            data: config.data.clone(),
            open: Mutex::default(),
            limits: Limits::default(),
            hashing: Arc::new(Semaphore::new(processors.clamp(1, 4))),
            importing: Arc::new(Semaphore::new(1)),
            bounds: Bounds::default(),
            access: watch::Sender::new(0),
            stopping: watch::Sender::new(false),
            setup_code,
            secure: origin.starts_with("https://"),
            content_policy: web::content_policy(&origin),
            origin,
            trust_proxy: config.trust_proxy,
        };
        Ok(Self { app: Arc::new(app) })
    }

    /// The API and the web app, for a host that serves them itself. It must pass on each connection's
    /// address (`into_make_service_with_connect_info::<SocketAddr>`); the limits on attempts need it. The
    /// limits on connections, and how long they may take, are the host's then.
    pub fn router(&self) -> axum::Router {
        api::router(self.app.clone())
    }

    /// Serves on `listener` until `stop` is ready. Then sockets close, and requests under way get a few
    /// seconds to finish.
    pub async fn serve(self, listener: TcpListener, stop: impl Future<Output = ()> + Send) -> std::io::Result<()> {
        serving::serve(&self.app, listener, stop).await;
        Ok(())
    }
}

/// Waits for one of `slots`. The permit is owned so that it can go into the blocking work it stands for:
/// that goes on when the client hangs up, and the slot must stay taken until it ends.
pub(crate) async fn slot(slots: &Arc<Semaphore>, wait: Duration) -> Result<OwnedSemaphorePermit, ApiError> {
    match tokio::time::timeout(wait, slots.clone().acquire_owned()).await {
        Ok(permit) => permit.map_err(ApiError::internal),
        Err(_) => Err(ApiError::busy()),
    }
}

impl App {
    /// Runs `work` on a thread that may block: everything that touches a database or hashes. There is a
    /// limited number of these threads for the whole server, so nothing waits its turn on one. `work`
    /// runs to its end also when the client hangs up, so what must follow a change belongs in it.
    pub async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Arc<App>) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let app = self.clone();
        match tokio::task::spawn_blocking(move || work(&app)).await {
            Ok(answer) => answer,
            Err(error) => Err(ApiError::internal(error)),
        }
    }

    fn workspace_file(&self, id: &str) -> PathBuf {
        commands::workspace_file(&self.data, id)
    }

    /// The open workspace. Check that the user is in it first: the id becomes part of a path.
    pub async fn workspace(self: &Arc<Self>, id: &str) -> Result<Arc<Workspace>, ApiError> {
        let cell = {
            let mut open = self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            open.entry(id.into()).or_default().clone()
        };
        let id = id.to_string();
        let opening = async || {
            self.blocking(move |app| Workspace::open(&id, app.workspace_file(&id), app.accounts.clone()).map(Arc::new))
                .await
        };
        cell.get_or_try_init(opening).await.cloned()
    }

    /// The open workspace, for a session whose user is in it.
    async fn members_workspace(self: &Arc<Self>, session: &str, id: &str) -> Result<Arc<Workspace>, ApiError> {
        let (session, checked) = (session.to_string(), id.to_string());
        self.blocking(move |app| app.accounts.access(&session, &checked)).await?;
        self.workspace(id).await
    }

    /// The revision a workspace is at, for somebody who is in it.
    pub async fn revision(self: &Arc<Self>, session: &str, id: &str) -> Option<u64> {
        Some(self.members_workspace(session, id).await.ok()?.revision())
    }

    /// Runs `work` with the workspace held and what the session's user may do in it. The access is read
    /// under the lock, so a member whose removal was answered can't have a call still to come. Also
    /// answers the revision afterwards, for everybody who may know the workspace.
    pub async fn in_workspace<T: Send + 'static>(
        self: &Arc<Self>,
        session: &str,
        id: &str,
        work: impl FnOnce(&App, &mut Held, &Access) -> Result<T, ApiError> + Send + 'static,
    ) -> (Result<T, ApiError>, Option<u64>) {
        let workspace = match self.members_workspace(session, id).await {
            Ok(workspace) => workspace,
            Err(error) => return (Err(error), None),
        };
        let turn = match workspace.turn().await {
            Ok(turn) => turn,
            Err(error) => return (Err(error), Some(workspace.revision())),
        };
        let (session, id) = (session.to_string(), id.to_string());
        let done = self.blocking(move |app| {
            let mut held = workspace.lock(turn)?;
            let access = app.accounts.access(&session, &id)?;
            let answer = work(app, &mut held, &access);
            Ok((answer, Some(held.revision())))
        });
        done.await.unwrap_or_else(|error| (Err(error), None))
    }

    /// Tells everybody who follows the workspace that somebody joined it, when it's free. Call it from
    /// `blocking`, right after the change.
    pub fn joined(self: &Arc<Self>, id: &str) {
        let (app, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            // What went wrong is in the log, and the member is in already.
            if let Ok(workspace) = app.workspace(&id).await {
                workspace.announce().await;
            }
        });
    }

    /// Tells the sockets to check whether they may stay.
    pub fn access_changed(&self) {
        self.access.send_modify(|count| *count += 1);
    }
}

/// Makes the folder, for the owner's eyes only where the system has such permissions: it holds
/// password hashes. One that's there keeps the permissions it has.
fn make_private_folder(path: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

#[cfg(test)]
mod tests;
