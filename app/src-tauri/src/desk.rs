//! The app's workspaces: the list of them, the one that is open, and what `openboard_sync` needs to know
//! and do about them (its [`Shell`]).
//!
//! Locks: `switching` is held while a workspace opens or goes, which may wait for the sync engine. The
//! others are held for moments only and never while calling the hub, because the engine's thread takes
//! them when it tells what's new.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openboard_core::ProjectStore;
use openboard_core::connector::Connectors;
use openboard_core::connector::app::ConnectorHub;
use openboard_sync::{Account, Error, Hub, NewPlace, Observer, Place, ServerAddress, Shell, TeamState, Tokens};
use serde::Serialize;
use serde_json::{Value, json};

use crate::workspaces::{Kind, Registry, Workspace, new_id, own_file};
use crate::{addresses, testing};

/// How long another program may keep a file that has to go.
const LET_GO: Duration = Duration::from_secs(3);
/// The log is started anew at this size; the one before is kept.
const LOG_BYTES: u64 = 512 * 1024;

type Teller = Box<dyn Fn(&str, Value) + Send + Sync>;

pub struct Desk {
    /// Where the registry and new workspace files live: the default store's folder.
    pub folder: PathBuf,
    pub default_store: PathBuf,
    /// `OPENBOARD_STORE`, when set: one workspace on that file, and this list of it in place of the
    /// registry file. For tests and trials.
    pinned: Option<Mutex<Registry>>,
    /// Held while the registry file is read, changed and written back.
    registry: Mutex<()>,
    switching: Mutex<()>,
    open: Mutex<Option<Open>>,
    /// Why no workspace opened on start; cleared once one opens.
    failure: Mutex<Option<Failure>>,
    hub: OnceLock<Weak<Hub>>,
    /// Sends an event to the page; not there in tests and before the app runs.
    teller: OnceLock<Teller>,
    /// What was last heard of the open workspace's sync, to say again when only the list changed.
    state: Mutex<Option<TeamState>>,
    /// The server in this app, once there is one.
    own: Mutex<Option<Own>>,
}

/// How to tell the server in this app from others.
#[derive(Clone)]
struct Own {
    port: u16,
    /// `sha256:<hex>` of its certificate. It stays the same when the port changes.
    cert: Option<String>,
}

/// A start that opened no workspace, for the front end to show in place of the window.
#[derive(Debug, Clone, Serialize)]
pub struct Failure {
    /// The workspace that didn't open; `None` when the registry itself can't be read.
    pub workspace: Option<Workspace>,
    /// The file that didn't open: the workspace's store, or the registry.
    pub path: PathBuf,
    pub message: String,
    /// The workspace's file is gone, rather than one that can't be read.
    pub missing: bool,
}

/// A workspace as the front end lists it.
#[derive(Serialize)]
pub struct Listed {
    #[serde(flatten)]
    pub workspace: Workspace,
    /// Its file is gone, so it can't be opened.
    pub missing: bool,
}

/// The open workspace: its store, and its connectors, which run while it is open.
#[derive(Clone)]
pub struct Open {
    pub id: String,
    pub path: PathBuf,
    pub store: Arc<ProjectStore>,
    pub connectors: Arc<ConnectorHub>,
}

/// What the front end needs to draw the workspace switcher, or setup when `workspaces` is empty.
#[derive(Serialize)]
pub struct Workspaces {
    pub workspaces: Vec<Listed>,
    pub current: Option<String>,
    /// True under `OPENBOARD_STORE`: the one workspace can't be switched or added to.
    pub pinned: bool,
    pub failure: Option<Failure>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn file_name(path: &Path) -> String {
    path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_else(|| "Workspace".into())
}

fn internal(message: String) -> Error {
    Error::new("app", message)
}

/// This app's own address of the server in it.
pub fn own_url(port: u16) -> String {
    format!("https://127.0.0.1:{port}")
}

impl Desk {
    /// The desk and the hub that syncs its open workspace. Nothing is open yet.
    pub fn new(default_store: PathBuf, pinned: Option<PathBuf>) -> (Arc<Self>, Arc<Hub>) {
        let pinned = pinned.map(|path| {
            let id = "pinned".to_string();
            let workspace = Workspace {
                id: id.clone(),
                name: file_name(&path),
                kind: Kind::Local,
                path,
                team: None,
                removing: false,
            };
            Mutex::new(Registry { workspaces: vec![workspace], current: Some(id) })
        });
        let desk = Arc::new(Self {
            folder: default_store.parent().map(Path::to_path_buf).unwrap_or_default(),
            default_store,
            pinned,
            registry: Mutex::default(),
            switching: Mutex::default(),
            open: Mutex::default(),
            failure: Mutex::default(),
            hub: OnceLock::new(),
            teller: OnceLock::new(),
            state: Mutex::default(),
            own: Mutex::default(),
        });
        let hub = Arc::new(Hub::new(desk.clone()));
        let _ = desk.hub.set(Arc::downgrade(&hub));
        (desk, hub)
    }

    /// From now on the page hears events.
    pub fn tell(&self, teller: impl Fn(&str, Value) + Send + Sync + 'static) {
        let _ = self.teller.set(Box::new(teller));
    }

    pub fn is_pinned(&self) -> bool {
        self.pinned.is_some()
    }

    pub fn set_own(&self, port: u16, cert: Option<String>) {
        *lock(&self.own) = Some(Own { port, cert });
    }

    pub fn forget_own(&self) {
        *lock(&self.own) = None;
    }

    fn hub(&self) -> Arc<Hub> {
        self.hub.get().and_then(Weak::upgrade).expect("the hub lives as long as the app")
    }

    // MARK: The list

    pub fn registry(&self) -> Result<Registry, String> {
        let _held = lock(&self.registry);
        self.read_registry()
    }

    fn read_registry(&self) -> Result<Registry, String> {
        match &self.pinned {
            Some(registry) => Ok(lock(registry).clone()),
            None => Registry::load(&self.folder, &self.default_store),
        }
    }

    /// Changes the list and writes it.
    fn change<T>(&self, change: impl FnOnce(&mut Registry) -> Result<T, String>) -> Result<T, String> {
        let _held = lock(&self.registry);
        let before = self.read_registry()?;
        let mut registry = before.clone();
        let answer = change(&mut registry)?;
        match &self.pinned {
            Some(pinned) => *lock(pinned) = registry,
            None if registry != before => registry.save(&self.folder)?,
            None => {}
        }
        Ok(answer)
    }

    pub fn list(&self) -> Result<Workspaces, String> {
        let failure = lock(&self.failure).clone();
        let registry = match self.registry() {
            // A registry that can't be read is what `failure` reports.
            Err(_) if failure.is_some() => Registry::default(),
            registry => registry?,
        };
        let current = lock(&self.open).as_ref().map(|open| open.id.clone());
        let there = registry.workspaces.into_iter().filter(|each| !each.removing);
        let workspaces = there.map(|each| Listed { missing: self.is_gone(&each), workspace: each }).collect();
        Ok(Workspaces { workspaces, current, pinned: self.is_pinned(), failure })
    }

    // MARK: Opening

    /// Opens the workspace used last, on start and on Try Again. What went wrong is kept in
    /// `failure`; a fresh machine has nothing to open, which is no failure.
    pub fn open_last(&self) {
        self.finish_removing();
        let failure = match self.registry() {
            Err(message) => {
                Some(Failure { workspace: None, path: Registry::file(&self.folder), message, missing: false })
            }
            Ok(registry) => {
                // An earlier OpenBoard's store has just been given its place and id: they have to stay.
                if !self.is_pinned() && !registry.workspaces.is_empty() && !Registry::file(&self.folder).exists() {
                    let _ = registry.save(&self.folder);
                }
                registry.current.as_deref().and_then(|id| registry.get(id)).cloned().and_then(|workspace| {
                    let message = self.reopen(&workspace).err()?;
                    let missing = self.is_gone(&workspace);
                    Some(Failure { path: workspace.path.clone(), workspace: Some(workspace), message, missing })
                })
            }
        };
        *lock(&self.failure) = failure;
    }

    pub fn create_local(&self, name: &str) -> Result<Workspace, String> {
        if self.is_pinned() {
            return Err("This window is pinned to one store (OPENBOARD_STORE).".into());
        }
        let mut registry = self.registry()?;
        let id = registry.add_local(&self.folder, &self.default_store, name);
        let workspace = registry.get(&id).cloned().expect("just added");
        self.add(&workspace)?;
        Ok(workspace)
    }

    /// Lists a new workspace and opens it; it isn't listed when that fails. Listed first, because the
    /// engine says at once what it hears about it, and because a default store without a list would be
    /// taken for an earlier OpenBoard's.
    fn add(&self, workspace: &Workspace) -> Result<(), String> {
        let before = self.change(|registry| {
            registry.workspaces.push(workspace.clone());
            Ok(registry.current.replace(workspace.id.clone()))
        })?;
        self.open(workspace).inspect_err(|_| {
            let _ = self.change(|registry| {
                registry.workspaces.retain(|each| each.id != workspace.id);
                registry.current = before;
                Ok(())
            });
        })
    }

    /// Opens a workspace on the list, and remembers it as the one used last.
    pub fn switch_to(&self, id: &str) -> Result<Workspace, String> {
        let workspace = self.registry()?.get(id).filter(|each| !each.removing).cloned();
        let workspace = workspace.ok_or_else(|| format!("No workspace {id}."))?;
        self.reopen(&workspace)?;
        self.change(|registry| {
            registry.current = Some(id.into());
            // What its store and its server said meanwhile.
            registry.get(id).cloned().ok_or_else(|| format!("No workspace {id}."))
        })
    }

    /// Whether the file of a workspace on the list isn't there. A window started on a store of its own makes
    /// that when it's new.
    fn is_gone(&self, workspace: &Workspace) -> bool {
        !self.is_pinned() && !workspace.path.is_file()
    }

    /// Opens a workspace that was open before, so its file has to be there: SQLite would make an empty one,
    /// and the app would show that as if everything were gone.
    fn reopen(&self, workspace: &Workspace) -> Result<(), String> {
        if self.is_gone(workspace) {
            return Err(format!(
                "The file of {} isn't there any more. Was it moved or deleted, or is it on a drive that isn't \
                 connected?",
                workspace.name
            ));
        }
        self.open(workspace)
    }

    /// Takes a workspace whose file is gone off the list, and this device's sign-in for it. What still lies
    /// beside the file, such as its backups, stays.
    pub fn forget(&self, id: &str) -> Result<(), String> {
        let _turn = lock(&self.switching);
        let workspace = self.registry()?.get(id).cloned().ok_or_else(|| format!("No workspace {id}."))?;
        if !self.is_gone(&workspace) || self.current().is_ok_and(|open| open.id == id) {
            return Err(format!("The file of {} is there, so it stays on the list.", workspace.name));
        }
        self.change(|registry| {
            registry.workspaces.retain(|each| each.id != id);
            registry.current = registry.current.take().filter(|current| current != id);
            Ok(())
        })?;
        if workspace.path != own_file(&self.folder, id) {
            self.turn_off_connectors(&workspace);
        }
        if let Some(team) = &workspace.team
            && let Err(error) = Tokens::for_store(&workspace.path).delete(&team.workspace_id, &team.user.id)
        {
            self.log(&format!("the sign-in of a forgotten workspace is still there: {}", error.message));
        }
        let mut failure = lock(&self.failure);
        if failure.as_ref().is_some_and(|failure| failure.workspace.as_ref().is_some_and(|each| each.id == id)) {
            *failure = None;
        }
        Ok(())
    }

    /// Opens a workspace in place of the one before, which stays open when this fails.
    fn open(&self, workspace: &Workspace) -> Result<(), String> {
        let _turn = lock(&self.switching);
        self.show(workspace)
    }

    fn show(&self, workspace: &Workspace) -> Result<(), String> {
        if let Some(folder) = workspace.path.parent() {
            std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
        }
        let path = workspace.path.to_string_lossy().into_owned();
        let store = ProjectStore::open(path.clone()).map_err(|error| error.to_string())?;
        let binding = store.sync_binding().map_err(|error| error.to_string())?;
        self.agree(workspace, binding.map(|binding| binding.server).as_deref());
        // They start with the front end's first `connector_call` of `poll`.
        let connectors = ConnectorHub::new(Arc::clone(&store), path);
        let opened = Open { id: workspace.id.clone(), path: workspace.path.clone(), store, connectors };
        let before = lock(&self.open).clone();
        if let Err(error) = self.hub().opened(opened.for_hub()) {
            if let Some(before) = &before {
                let _ = self.hub().opened(before.for_hub());
            }
            return Err(error.to_string());
        }
        *lock(&self.open) = Some(opened);
        *lock(&self.failure) = None;
        if let Some(before) = before {
            // Waits for running connectors to end, so not on this thread.
            std::thread::spawn(move || before.connectors.stop());
        }
        Ok(())
    }

    /// Whether a workspace is on a server is what its store says. The list follows when the app ended
    /// between the two.
    fn agree(&self, workspace: &Workspace, server: Option<&str>) {
        let kind = match server {
            Some(server) => self.kind_of(server),
            None => Kind::Local,
        };
        if kind == workspace.kind {
            return;
        }
        let changed = self.change(|registry| {
            if let Some(entry) = registry.get_mut(&workspace.id) {
                if kind == Kind::Local { entry.unfollow() } else { entry.kind = kind }
            }
            Ok(())
        });
        if let Err(error) = changed {
            self.log(&format!("the list of workspaces: {error}"));
        }
    }

    pub fn current(&self) -> Result<Open, String> {
        lock(&self.open).clone().ok_or_else(|| "No workspace is open.".into())
    }

    // MARK: The server in this app

    /// `hosted` for the server in this app, `joined` for any other, by its URL.
    fn kind_on(&self, server: &str) -> Kind {
        let own = lock(&self.own).as_ref().map(|own| own_url(own.port));
        if own.as_deref() == Some(server) { Kind::Hosted } else { Kind::Joined }
    }

    /// The same for what a store is bound to. That may still be the port the server had before, when the app
    /// ended while it moved: its certificate says that it's the same one.
    fn kind_of(&self, binding: &str) -> Kind {
        let Ok(address) = ServerAddress::from_binding(binding) else { return Kind::Joined };
        let own = lock(&self.own).as_ref().and_then(|own| own.cert.clone());
        let cert = address.cert().map(|cert| format!("sha256:{cert}"));
        if address.host() == "127.0.0.1" && cert.is_some() && cert == own {
            return Kind::Hosted;
        }
        self.kind_on(&address.url())
    }

    /// Whether a workspace here is bound to exactly this server, its certificate included. The stores say so,
    /// and are ahead of the list when that couldn't be written.
    pub fn uses(&self, server: &ServerAddress) -> bool {
        let open = self.current().ok();
        let binding = |workspace: &Workspace| {
            let store = match open.as_ref().filter(|open| open.id == workspace.id) {
                Some(open) => open.store.clone(),
                None if workspace.path.is_file() => {
                    ProjectStore::open(workspace.path.to_string_lossy().into_owned()).ok()?
                }
                None => return None,
            };
            store.sync_binding().ok()?
        };
        let workspaces = self.registry().map(|registry| registry.workspaces).unwrap_or_default();
        workspaces.iter().any(|each| binding(each).is_some_and(|binding| binding.server == server.to_binding()))
    }

    /// The hosted workspaces' stores say at which port their server is. After it moved they follow, those of
    /// them that `has` knows to be on it. One that can't leaves the others alone and is tried again at the
    /// next start of the server.
    pub fn follow_server(&self, address: &ServerAddress, has: impl Fn(&str) -> bool) -> Result<(), String> {
        let _turn = lock(&self.switching);
        let hosted: Vec<Workspace> =
            self.registry()?.workspaces.into_iter().filter(|workspace| workspace.kind == Kind::Hosted).collect();
        let open = lock(&self.open).clone();
        let mut failed = None;
        for workspace in hosted.iter().filter(|workspace| workspace.path.is_file()) {
            let opened = open.as_ref().filter(|open| open.id == workspace.id);
            match self.follow(workspace, opened, address, &has) {
                Ok(false) => {}
                Ok(true) => {
                    self.change(|registry| {
                        if let Some(team) = registry.get_mut(&workspace.id).and_then(|entry| entry.team.as_mut()) {
                            team.server = address.url();
                        }
                        Ok(())
                    })?;
                }
                Err(error) => failed = Some(format!("{}: {error}", workspace.name)),
            }
        }
        failed.map_or(Ok(()), Err)
    }

    /// Whether the workspace is on the server at `address`, now that its store says so.
    fn follow(
        &self,
        workspace: &Workspace,
        opened: Option<&Open>,
        address: &ServerAddress,
        has: impl Fn(&str) -> bool,
    ) -> Result<bool, String> {
        let words = |error: openboard_core::CoreError| error.to_string();
        let store = match opened {
            Some(open) => open.store.clone(),
            None => ProjectStore::open(workspace.path.to_string_lossy().into_owned()).map_err(words)?,
        };
        let Some(binding) = store.sync_binding().map_err(words)?.filter(|binding| has(&binding.workspace)) else {
            return Ok(false);
        };
        if binding.server == address.to_binding() {
            return Ok(true);
        }
        if opened.is_some() {
            self.hub().closed();
        }
        let moved = store.sync_move(&address.to_binding()).map_err(words);
        if let Some(open) = opened {
            self.hub().opened(open.for_hub()).map_err(|error| error.to_string())?;
        }
        moved.map(|()| true)
    }

    // MARK: News

    fn emit(&self, state: Option<&TeamState>) {
        if let Some(tell) = self.teller.get() {
            tell("team_state", json!(state));
        }
    }

    /// The state heard last once more, or none for a local workspace: the page reads the list after it.
    fn tell_again(&self) {
        let state = lock(&self.state).clone();
        self.emit(state.as_ref());
    }

    fn tell_local(&self) {
        *lock(&self.state) = None;
        self.tell_again();
    }

    fn described(&self, id: &str) -> openboard_sync::Result<Value> {
        let registry = self.registry().map_err(internal)?;
        Ok(json!(registry.get(id).ok_or_else(|| internal(format!("No workspace {id}.")))?))
    }
}

impl Open {
    fn for_hub(&self) -> openboard_sync::Open {
        openboard_sync::Open {
            place: Place { id: self.id.clone(), path: self.path.clone() },
            store: Arc::clone(&self.store),
        }
    }
}

impl Observer for Desk {
    fn state(&self, state: &TeamState) {
        *lock(&self.state) = Some(state.clone());
        self.emit(Some(state));
    }

    fn account(&self, workspace: &str, account: &Account) {
        let kind = self.kind_on(&account.server);
        let changed = self.change(|registry| {
            // One that is being joined isn't listed yet; `joined` brings its account.
            if let Some(entry) = registry.get_mut(workspace) {
                entry.follow(account, kind);
            }
            Ok(())
        });
        if let Err(error) = changed {
            self.log(&format!("the list of workspaces: {error}"));
        }
        self.tell_again();
    }

    /// Into `sync.log` beside the registry. A line never holds a token or what a work item says.
    fn log(&self, line: &str) {
        static WRITING: Mutex<()> = Mutex::new(());
        let _held = lock(&WRITING);
        let file = self.folder.join("sync.log");
        if std::fs::metadata(&file).is_ok_and(|about| about.len() > LOG_BYTES) {
            let _ = std::fs::rename(&file, self.folder.join("sync.old.log"));
        }
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_secs()).unwrap_or_default();
        let opened = std::fs::OpenOptions::new().create(true).append(true).open(file);
        if let Ok(mut file) = opened {
            let _ = std::io::Write::write_all(&mut file, format!("{at} {line}\n").as_bytes());
        }
    }
}

impl Shell for Desk {
    fn places(&self) -> openboard_sync::Result<Vec<Place>> {
        let registry = self.registry().map_err(internal)?;
        let there = registry.workspaces.into_iter().filter(|each| !each.removing);
        Ok(there.map(|each| Place { id: each.id, path: each.path }).collect())
    }

    fn new_place(&self) -> openboard_sync::Result<NewPlace> {
        if self.is_pinned() {
            return Err(Error::invalid("This window is pinned to one store (OPENBOARD_STORE)."));
        }
        let id = new_id();
        let path = own_file(&self.folder, &id);
        std::fs::create_dir_all(path.parent().unwrap_or(&self.folder)).map_err(|error| internal(error.to_string()))?;
        Ok(Place { id, path })
    }

    fn joined(&self, place: &Place, account: &Account) -> openboard_sync::Result<Value> {
        let mut workspace = Workspace {
            removing: false,
            id: place.id.clone(),
            name: account.name.clone(),
            kind: Kind::Joined,
            path: place.path.clone(),
            team: None,
        };
        workspace.follow(account, self.kind_on(&account.server));
        self.add(&workspace).map_err(internal)?;
        self.described(&place.id)
    }

    fn shared(&self, id: &str, account: &Account) -> openboard_sync::Result<Value> {
        // The store is bound by now, so there is no way back: a list that can't be written follows when
        // the workspace is opened next.
        self.account(id, account);
        self.described(id)
    }

    fn left(&self, id: &str, keep: bool) -> openboard_sync::Result<()> {
        let _turn = lock(&self.switching);
        let open = lock(&self.open).clone().filter(|open| open.id == id);
        if keep {
            let changed = self.change(|registry| {
                if let Some(entry) = registry.get_mut(id) {
                    entry.unfollow();
                }
                Ok(())
            });
            // The store has left already, so there is no way back: the list follows when it's opened next.
            if let Err(error) = changed {
                self.log(&format!("the list of workspaces: {error}"));
            }
            // The user may have gone to another one meanwhile, which stays as it is.
            match open {
                Some(open) => {
                    self.hub().opened(open.for_hub())?;
                    self.tell_local();
                }
                None => self.tell_again(),
            }
            return Ok(());
        }
        // Marked before the first file goes. When the app ends in between, the next start goes on, and
        // doesn't take what is left for a workspace.
        let (workspace, current) = self
            .change(|registry| {
                let current = registry.current.clone();
                let entry = registry.get_mut(id).ok_or_else(|| format!("No workspace {id}."))?;
                let workspace = entry.clone();
                entry.removing = true;
                registry.current = registry.current.take().filter(|current| current != id);
                Ok((workspace, current))
            })
            .map_err(internal)?;
        let was_open = open.is_some();
        if let Some(open) = open {
            *lock(&self.open) = None;
            open.connectors.stop();
        }
        if let Err(error) = self.remove_files(&workspace) {
            // Still on the list, and open if it was.
            let _ = self.change(|registry| {
                if let Some(entry) = registry.get_mut(id) {
                    entry.removing = false;
                }
                registry.current = current;
                Ok(())
            });
            if was_open {
                let _ = self.show(&workspace);
            }
            return Err(internal(format!(
                "{} can't be removed: {error} Close programs that use it, such as agents, and try again.",
                workspace.name
            )));
        }
        self.unlist(id);
        if was_open {
            self.tell_local()
        } else {
            self.tell_again()
        }
        Ok(())
    }

    fn known_account(&self, id: &str) -> Option<Account> {
        self.registry().ok()?.get(id)?.account()
    }

    fn hosted_address(&self) -> Option<String> {
        let id = lock(&self.open).as_ref()?.id.clone();
        let hosted = self.registry().ok()?.get(&id)?.kind == Kind::Hosted;
        let port = lock(&self.own).as_ref().filter(|_| hosted)?.port;
        addresses_of(port).into_iter().next()
    }
}

/// Where teammates reach the server in this app. A test's listens on this computer only.
pub fn addresses_of(port: u16) -> Vec<String> {
    if testing::on() { vec![own_url(port)] } else { addresses::reachable(port) }
}

impl Desk {
    /// Goes on with what the user had removed when the app ended. What another program still holds waits for
    /// the next start.
    fn finish_removing(&self) {
        let _turn = lock(&self.switching);
        let workspaces = self.registry().map(|registry| registry.workspaces).unwrap_or_default();
        for workspace in workspaces.iter().filter(|workspace| workspace.removing) {
            // Only a synced copy is ever removed, and it stays bound to the last. One that isn't was made
            // there meanwhile, by the `openboard` command for one: it isn't what the user gave up.
            let bound = |store: Arc<ProjectStore>| store.sync_binding().is_ok_and(|binding| binding.is_some());
            let path = workspace.path.to_string_lossy().into_owned();
            if workspace.path.is_file() && !ProjectStore::open(path).is_ok_and(bound) {
                let kept = self.change(|registry| {
                    if let Some(entry) = registry.get_mut(&workspace.id) {
                        entry.removing = false;
                        entry.unfollow();
                    }
                    Ok(())
                });
                if let Err(error) = kept {
                    self.log(&format!("the list of workspaces: {error}"));
                }
                continue;
            }
            match self.remove_files(workspace) {
                Ok(()) => self.unlist(&workspace.id),
                Err(error) => self.log(&format!("a removed workspace's files are still there: {error}")),
            }
        }
    }

    /// Takes a workspace whose files are gone off the list. Until that can be written it stays marked there.
    fn unlist(&self, id: &str) {
        let changed = self.change(|registry| {
            registry.workspaces.retain(|each| each.id != id);
            Ok(())
        });
        if let Err(error) = changed {
            self.log(&format!("the list of workspaces: {error}"));
        }
    }

    /// Deletes the workspace's store, and the folder with its backups and connectors when it has one of its
    /// own. On the default store, what lies beside it stays, because that folder is the app's. Its connectors
    /// are turned off there: the next workspace on the default store would run them on its own data.
    fn remove_files(&self, workspace: &Workspace) -> std::io::Result<()> {
        let start = Instant::now();
        // The store first: while another program has it, nothing goes.
        while let Err(error) = std::fs::remove_file(&workspace.path) {
            if error.kind() == std::io::ErrorKind::NotFound {
                break;
            }
            if start.elapsed() > LET_GO {
                return Err(error);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        for end in ["-wal", "-shm"] {
            let mut path = workspace.path.clone().into_os_string();
            path.push(end);
            let _ = std::fs::remove_file(path);
        }
        if workspace.path == own_file(&self.folder, &workspace.id)
            && let Some(folder) = workspace.path.parent()
        {
            let _ = std::fs::remove_dir_all(folder);
        } else {
            self.turn_off_connectors(workspace);
        }
        Ok(())
    }

    fn turn_off_connectors(&self, workspace: &Workspace) {
        let connectors = Connectors::at(Connectors::folder_beside(&workspace.path));
        for connector in connectors.list().unwrap_or_default().iter().filter(|each| each.saved.enabled) {
            let id = &connector.manifest.id;
            if let Err(error) = connectors.set_enabled(id, false, None) {
                self.log(&format!("the connector {id} can't be turned off: {error}"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use openboard_core::sync::NewBinding;

    use super::*;

    fn desk(name: &str) -> (Arc<Desk>, Arc<Hub>) {
        let folder = std::env::temp_dir().join(format!("openboard-app-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&folder).unwrap();
        Desk::new(folder.join("OpenBoard.sqlite"), None)
    }

    fn failure(desk: &Desk) -> Option<Failure> {
        lock(&desk.failure).clone()
    }

    #[test]
    fn a_fresh_machine_is_no_failure() {
        let (desk, _hub) = desk("fresh");
        desk.open_last();
        assert!(failure(&desk).is_none());
        assert!(desk.current().is_err());
    }

    #[test]
    fn a_store_that_does_not_open_is_named_and_left_alone_and_opens_once_it_can() {
        let (desk, _hub) = desk("broken-store");
        let junk = b"not a database, but somebody's file all the same".repeat(40);
        std::fs::write(&desk.default_store, &junk).unwrap();
        desk.open_last();
        let failed = failure(&desk).unwrap();
        assert_eq!(failed.path, desk.default_store);
        assert_eq!(failed.workspace.unwrap().name, "Personal");
        assert!(!failed.message.is_empty());
        assert!(desk.current().is_err());
        assert_eq!(std::fs::read(&desk.default_store).unwrap(), junk);

        std::fs::remove_file(&desk.default_store).unwrap();
        ProjectStore::open(desk.default_store.display().to_string()).unwrap();
        desk.open_last();
        assert!(failure(&desk).is_none());
        assert!(desk.current().is_ok());
    }

    #[test]
    fn a_workspace_whose_file_is_gone_is_said_to_be_and_no_empty_one_takes_its_place() {
        testing::secrets_in_files();
        let (desk, hub) = desk("gone");
        let first = desk.create_local("First").unwrap();
        let second = desk.create_local("Second").unwrap();
        let user = openboard_sync::User {
            id: "u".into(),
            handle: "ana".into(),
            name: "Ana".into(),
            email: "a@example.com".into(),
            server_admin: false,
        };
        let account = Account {
            server: "https://127.0.0.1:9".into(),
            workspace_id: "w".into(),
            user,
            name: "Second".into(),
            role: "member".into(),
            read_only: Vec::new(),
        };
        desk.change(|registry| {
            registry.get_mut(&second.id).unwrap().follow(&account, Kind::Joined);
            Ok(())
        })
        .unwrap();
        let binding = NewBinding { server: account.server, workspace: "w".into(), user: "u".into(), pushed: 0 };
        desk.current().unwrap().store.sync_bind(binding).unwrap();
        Tokens::for_store(&second.path).set("w", "u", "token").unwrap();
        assert!(desk.forget(&second.id).is_err(), "it's open");
        hub.closed();
        *lock(&desk.open) = None;
        let away = second.path.with_extension("away");
        // Its last connection may close a moment later.
        let start = Instant::now();
        while let Err(error) = std::fs::rename(&second.path, &away) {
            assert!(start.elapsed() < Duration::from_secs(5), "{error}");
            std::thread::sleep(Duration::from_millis(20));
        }

        desk.open_last();
        let failed = failure(&desk).unwrap();
        assert!(failed.missing && failed.workspace.unwrap().id == second.id);
        assert!(!second.path.exists() && desk.current().is_err());
        assert_eq!(desk.list().unwrap().workspaces.iter().map(|each| each.missing).collect::<Vec<_>>(), [false, true]);

        // Back again, and it opens as before.
        std::fs::rename(&away, &second.path).unwrap();
        assert!(desk.forget(&second.id).is_err(), "its file is there");
        desk.open_last();
        assert_eq!(desk.current().unwrap().id, second.id);

        desk.switch_to(&first.id).unwrap();
        let start = Instant::now();
        while let Err(error) = std::fs::rename(&second.path, &away) {
            assert!(start.elapsed() < Duration::from_secs(5), "{error}");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(desk.switch_to(&second.id).unwrap_err().contains("isn't there"));
        assert_eq!(desk.current().unwrap().id, first.id);
        assert!(!second.path.exists());
        desk.forget(&second.id).unwrap();
        assert_eq!(desk.registry().unwrap().workspaces.len(), 1);
        assert_eq!(Tokens::for_store(&second.path).get("w", "u").unwrap(), None);
        assert!(away.exists(), "nothing is deleted");
        hub.stop();
    }

    #[test]
    fn a_registry_that_cannot_be_read_is_a_failure_without_a_workspace() {
        let (desk, _hub) = desk("broken-registry");
        std::fs::write(Registry::file(&desk.folder), "{ half").unwrap();
        desk.open_last();
        let failed = failure(&desk).unwrap();
        assert!(failed.workspace.is_none());
        assert_eq!(failed.path, Registry::file(&desk.folder));
    }

    #[test]
    fn opening_another_workspace_ends_the_failure() {
        let (desk, _hub) = desk("other");
        std::fs::write(&desk.default_store, b"junk".repeat(400)).unwrap();
        desk.open_last();
        assert!(failure(&desk).is_some());
        desk.create_local("Other").unwrap();
        assert!(failure(&desk).is_none());
    }

    #[test]
    fn leaving_and_sharing_one_leaves_the_other_that_was_opened_meanwhile() {
        let (desk, hub) = desk("meanwhile");
        let [first, second, third] = ["First", "Second", "Third"].map(|name| desk.create_local(name).unwrap());
        let open = || (desk.current().unwrap().id, desk.registry().unwrap().current.unwrap());
        let still = (third.id.clone(), third.id.clone());
        let account = Account {
            server: "https://127.0.0.1:9".into(),
            workspace_id: "s1".into(),
            user: serde_json::from_value(
                json!({ "id": "u1", "email": "a@example.com", "name": "A", "handle": "a", "server_admin": false }),
            )
            .unwrap(),
            name: "Team".into(),
            role: "member".into(),
            read_only: Vec::new(),
        };
        assert_eq!(desk.shared(&first.id, &account).unwrap()["kind"], "joined");
        assert_eq!(open(), still);
        desk.left(&first.id, true).unwrap();
        assert_eq!(desk.registry().unwrap().get(&first.id).unwrap().kind, Kind::Local);
        assert_eq!(open(), still);
        // One that can't be removed stays on the list, and doesn't come forward either.
        #[cfg(windows)]
        {
            let held = ProjectStore::open(second.path.display().to_string()).unwrap();
            assert!(desk.left(&second.id, false).is_err());
            assert!(desk.registry().unwrap().get(&second.id).is_some());
            assert_eq!(open(), still);
            drop(held);
        }
        desk.left(&second.id, false).unwrap();
        assert!(desk.registry().unwrap().get(&second.id).is_none() && !second.path.exists());
        assert_eq!(open(), still);
        hub.stop();
    }

    #[test]
    fn the_list_follows_a_store_that_was_bound_or_unbound_without_it() {
        let (desk, _hub) = desk("agree");
        let made = desk.create_local("Mine").unwrap();
        let store = desk.current().unwrap().store;
        store
            .sync_bind(openboard_core::sync::NewBinding {
                server: "https://127.0.0.1:9".into(),
                workspace: "s1".into(),
                user: "u1".into(),
                pushed: 0,
            })
            .unwrap();
        assert_eq!(desk.switch_to(&made.id).unwrap().kind, Kind::Joined);
        desk.set_own(9, None);
        assert_eq!(desk.switch_to(&made.id).unwrap().kind, Kind::Hosted);
        store.sync_unbind().unwrap();
        assert_eq!(desk.switch_to(&made.id).unwrap().kind, Kind::Local);
    }

    #[test]
    fn a_removed_workspace_leaves_nothing_and_another_programs_hold_keeps_all_of_it() {
        let (desk, hub) = desk("remove");
        desk.create_local("First").unwrap();
        let second = desk.create_local("Second").unwrap();
        let folder = second.path.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(folder.join("Backups")).unwrap();
        if cfg!(windows) {
            let agent = ProjectStore::open(second.path.display().to_string()).unwrap();
            hub.closed();
            assert!(desk.left(&second.id, false).unwrap_err().message.contains("Second"));
            assert_eq!(desk.current().unwrap().id, second.id);
            assert!(folder.join("Backups").exists() && desk.registry().unwrap().get(&second.id).is_some());
            drop(agent);
        }
        hub.closed();
        desk.left(&second.id, false).unwrap();
        assert!(!folder.exists());
        assert!(desk.current().is_err());
        assert_eq!(desk.registry().unwrap().workspaces.len(), 1);
    }

    #[test]
    fn a_removal_that_was_cut_short_goes_on_with_the_next_start() {
        let (desk, hub) = desk("cut-removal");
        let first = desk.create_local("First").unwrap();
        let second = desk.create_local("Second").unwrap();
        let server = "https://127.0.0.1:9".to_string();
        let binding = NewBinding { server, workspace: "w".into(), user: "u".into(), pushed: 0 };
        desk.current().unwrap().store.sync_bind(binding).unwrap();
        // Of a third one the store had gone, and another program has made a new one there.
        let third = desk.create_local("Third").unwrap();
        hub.closed();
        let mut registry = desk.registry().unwrap();
        registry.get_mut(&second.id).unwrap().removing = true;
        registry.get_mut(&third.id).unwrap().removing = true;
        registry.save(&desk.folder).unwrap();
        *lock(&desk.open) = None;

        let (again, _hub) = Desk::new(desk.default_store.clone(), None);
        assert_eq!(again.list().unwrap().workspaces.len(), 1);
        assert!(again.switch_to(&second.id).is_err() && again.places().unwrap().len() == 1);
        again.open_last();
        assert!(!second.path.parent().unwrap().exists());
        assert_eq!(again.registry().unwrap().workspaces, [first, third]);
    }

    #[test]
    fn a_new_workspace_on_the_default_store_does_not_run_the_connectors_of_the_removed_one() {
        let (desk, hub) = desk("connectors");
        let first = desk.create_local("First").unwrap();
        assert_eq!(first.path, desk.default_store);
        let source = desk.folder.join("a connector");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("keeper"), "").unwrap();
        let manifest = json!({ "id": "keeper", "name": "Keeper", "version": "1.0.0", "mode": "manual",
                               "run": { "macos": "keeper", "linux": "keeper", "windows": "keeper" },
                               "permissions": ["read"], "contract": 1 });
        std::fs::write(source.join("connector.json"), manifest.to_string()).unwrap();
        let connectors = Connectors::at(Connectors::folder_beside(&first.path));
        connectors.add(&source).unwrap();
        connectors.set_enabled("keeper", true, None).unwrap();
        hub.closed();
        desk.left(&first.id, false).unwrap();
        let next = desk.create_local("Next").unwrap();
        assert_eq!(next.path, desk.default_store);
        let left = connectors.list().unwrap();
        assert_eq!((left.len(), left[0].saved.enabled), (1, false), "it stays, turned off");
    }
}
