//! The OpenBoard team server: accounts, workspaces and roles over the core's stores, an HTTP API, live
//! updates, and the web app. `docs/architecture/SERVER-API.md` is its contract.
//!
//! The binary is a thin shell over this library, which the desktop app will embed to host a workspace:
//! open a [`Server`] from a [`Config`], then [`serve`](Server::serve) it on a listener.

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};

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
mod web;
mod workspace;

pub use config::Config;

/// How long open requests get to finish when the server stops.
const STOP_WITHIN: Duration = Duration::from_secs(10);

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
    open: Mutex<HashMap<String, Arc<Workspace>>>,
    limits: Limits,
    /// Password hashes at once; each takes 19 MiB and a processor.
    hashing: Semaphore,
    /// Imports at once; each may hold several times its file in memory.
    importing: Semaphore,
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
            hashing: Semaphore::new(processors.clamp(1, 4)),
            importing: Semaphore::new(1),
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
    /// address (`into_make_service_with_connect_info::<SocketAddr>`); the limits on attempts need it.
    pub fn router(&self) -> axum::Router {
        api::router(self.app.clone())
    }

    /// Serves on `listener` until `stop` is ready. Then sockets close, and requests under way get a few
    /// seconds to finish.
    pub async fn serve(self, listener: TcpListener, stop: impl Future<Output = ()> + Send) -> std::io::Result<()> {
        let service = self.router().into_make_service_with_connect_info::<SocketAddr>();
        let mut stopping = self.app.stopping.subscribe();
        let graceful = axum::serve(listener, service).with_graceful_shutdown(async move {
            let _ = stopping.wait_for(|stopping| *stopping).await;
        });
        let serving = async { graceful.await };
        tokio::pin!(serving);
        tokio::select! {
            ended = &mut serving => return ended,
            () = stop => {}
        }
        self.app.stopping.send_replace(true);
        tokio::time::timeout(STOP_WITHIN, serving).await.unwrap_or(Ok(()))
    }
}

impl App {
    /// Runs `work` on a thread that may block: everything that touches a database or hashes.
    pub async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&App) -> Result<T, ApiError> + Send + 'static,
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
    pub fn workspace(&self, id: &str) -> Result<Arc<Workspace>, ApiError> {
        let mut open = self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(workspace) = open.get(id) {
            return Ok(workspace.clone());
        }
        let workspace = Arc::new(Workspace::open(id, self.workspace_file(id), self.accounts.clone())?);
        open.insert(id.into(), workspace.clone());
        Ok(workspace)
    }

    /// Runs `work` with the workspace held and what the session's user may do in it. The access is read
    /// under the lock, so a member whose removal was answered can't have a call still to come. Also
    /// answers the revision afterwards, for everybody who may know the workspace.
    pub fn in_workspace<T>(
        &self,
        session: &str,
        id: &str,
        work: impl FnOnce(&mut Held, &Access) -> Result<T, ApiError>,
    ) -> (Result<T, ApiError>, Option<u64>) {
        let mut revision = None;
        let answer = (|| {
            self.accounts.access(session, id)?;
            let workspace = self.workspace(id)?;
            let mut held = workspace.lock()?;
            let access = self.accounts.access(session, id)?;
            let answer = work(&mut held, &access);
            revision = Some(held.revision());
            answer
        })();
        (answer, revision)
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
