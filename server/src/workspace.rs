use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use openboard_core::ProjectStore;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use crate::accounts::{Accounts, REVISION_BLOCK};
use crate::error::ApiError;
use crate::folder::DataFolder;

/// How often a workspace that somebody follows is checked for changes made straight in its file.
const POLL: Duration = Duration::from_millis(500);
/// Calls that may wait for their turn in one workspace; more are told that the server is busy. Everybody
/// reads again after a change, so a team makes many at once.
pub(crate) const MAX_WAITING: usize = 256;

/// An open workspace. Calls to it run one at a time: each takes its [`turn`](Workspace::turn), which
/// waits without a thread, and then the [`lock`](Workspace::lock).
pub(crate) struct Workspace {
    id: String,
    path: PathBuf,
    accounts: Arc<Accounts>,
    /// Only whoever has the turn takes this lock, so nobody waits for it.
    seen: Mutex<Seen>,
    /// One permit: the turn.
    turns: Arc<Semaphore>,
    waiting: Semaphore,
    /// One permit: an import into this workspace, from its upload on.
    pub importing: Arc<Semaphore>,
    /// Moves with every change; sockets follow it.
    revision: watch::Sender<u64>,
    polling: AtomicBool,
    /// Last, so the file is closed before another server may have the data folder.
    _folder: Arc<DataFolder>,
}

struct Seen {
    /// `None` once the workspace is deleted.
    store: Option<Arc<ProjectStore>>,
    /// The store's `data_version`, which moves when another process changed the file.
    data_version: i64,
    /// Revisions from here on aren't set aside yet.
    reserved_to: u64,
}

/// A workspace held for one call.
pub(crate) struct Held<'a> {
    workspace: &'a Workspace,
    store: Arc<ProjectStore>,
    seen: MutexGuard<'a, Seen>,
    _turn: OwnedSemaphorePermit,
}

impl Workspace {
    /// Opens the file at `path`, which must be there (`create` made it): a missing one is a fault to
    /// notice, not a reason to start empty.
    pub fn open(id: &str, path: PathBuf, accounts: Arc<Accounts>, folder: Arc<DataFolder>) -> Result<Self, ApiError> {
        if !path.is_file() {
            return Err(ApiError::storage(format!("the workspace file {} is missing", path.display())));
        }
        let store = open_store(&path)?;
        let first = accounts.reserve_revisions(id)?;
        let data_version = store.data_version()?;
        let seen = Seen { store: Some(store), data_version, reserved_to: first + REVISION_BLOCK };
        Ok(Self {
            id: id.into(),
            path,
            accounts,
            seen: Mutex::new(seen),
            turns: Arc::new(Semaphore::new(1)),
            waiting: Semaphore::new(MAX_WAITING),
            importing: Arc::new(Semaphore::new(1)),
            revision: watch::Sender::new(first),
            polling: AtomicBool::new(false),
            _folder: folder,
        })
    }

    /// Makes a new, empty workspace file.
    pub fn create(path: &Path) -> Result<(), ApiError> {
        open_store(path).map(drop)
    }

    /// Waits for the turn, unless too many wait already.
    pub async fn turn(&self) -> Result<OwnedSemaphorePermit, ApiError> {
        let _place = self.waiting.try_acquire().map_err(|_| ApiError::busy())?;
        self.turns.clone().acquire_owned().await.map_err(ApiError::internal)
    }

    /// Holds the workspace until the answer is dropped, with the turn, which must be this workspace's.
    /// Blocks while it reads, so call it where that is fine.
    pub fn lock(&self, turn: OwnedSemaphorePermit) -> Result<Held<'_>, ApiError> {
        let seen = self.seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let store = seen.store.clone().ok_or_else(|| ApiError::no_item(&self.id))?;
        let mut held = Held { workspace: self, store, seen, _turn: turn };
        held.notice_outside_changes()?;
        Ok(held)
    }

    pub fn revision(&self) -> u64 {
        *self.revision.borrow()
    }

    /// Looks for changes from other processes, unless a call has the workspace: that looked itself.
    pub async fn look(self: &Arc<Self>) {
        if let Ok(turn) = self.turns.clone().try_acquire_owned() {
            let workspace = self.clone();
            let _ = tokio::task::spawn_blocking(move || workspace.lock(turn).map(drop)).await;
        }
    }

    /// Moves the revision for a change outside the store, once the calls under way are done.
    pub async fn announce(self: &Arc<Self>) {
        if let Ok(turn) = self.turns.clone().acquire_owned().await {
            let workspace = self.clone();
            let _ = tokio::task::spawn_blocking(move || workspace.lock(turn).map(|mut held| held.bump())).await;
        }
    }

    pub fn follow(&self) -> watch::Receiver<u64> {
        self.revision.subscribe()
    }

    /// Checks for changes from other processes while anybody follows the workspace. Call it after
    /// `follow`; one check runs however many follow.
    pub fn poll(self: &Arc<Self>) {
        if self.polling.swap(true, Ordering::SeqCst) {
            return;
        }
        // Weak, so a workspace that everybody let go of closes its file at once.
        let workspace = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(POLL).await;
                let Some(workspace) = workspace.upgrade() else { return };
                if workspace.revision.receiver_count() == 0 {
                    workspace.polling.store(false, Ordering::SeqCst);
                    // Somebody may have come between the count and the flag; then they left it to us.
                    if workspace.revision.receiver_count() == 0 || workspace.polling.swap(true, Ordering::SeqCst) {
                        return;
                    }
                }
                workspace.look().await;
            }
        });
    }
}

fn open_store(path: &Path) -> Result<Arc<ProjectStore>, ApiError> {
    let path = path.to_str().ok_or_else(|| ApiError::storage("the data folder's path isn't UTF-8"))?;
    Ok(ProjectStore::open_hosted(path.to_string())?)
}

impl Held<'_> {
    pub fn store(&self) -> &ProjectStore {
        &self.store
    }

    /// Closes the file of a workspace that was just deleted, so it can be moved. Calls that still wait
    /// for their turn then find no workspace.
    pub fn close(mut self) {
        self.seen.store = None;
    }

    pub fn revision(&self) -> u64 {
        self.workspace.revision()
    }

    pub fn path(&self) -> &Path {
        &self.workspace.path
    }

    /// Runs `change` and moves the revision when it wrote anything, also if it failed halfway. Set the
    /// actor before: that is a write of its own, to a table of the connection.
    pub fn changing<T>(&mut self, change: impl FnOnce(&ProjectStore) -> T) -> T {
        let before = self.store().rows_written();
        let answer = change(self.store());
        if self.store().rows_written() != before {
            self.bump();
        }
        answer
    }

    /// Moves the revision and tells everybody who follows.
    pub fn bump(&mut self) {
        let mut next = self.revision() + 1;
        if next >= self.seen.reserved_to {
            // Without the database this goes on from memory; only a restart could then repeat one.
            if let Ok(first) = self.workspace.accounts.reserve_revisions(&self.workspace.id) {
                next = next.max(first);
                self.seen.reserved_to = first + REVISION_BLOCK;
            }
        }
        self.workspace.revision.send_replace(next);
    }

    /// The store's `data_version` moves for other connections' changes only, so this doesn't count
    /// the server's own twice.
    fn notice_outside_changes(&mut self) -> Result<(), ApiError> {
        let version = self.store().data_version()?;
        if version != self.seen.data_version {
            self.seen.data_version = version;
            self.bump();
        }
        Ok(())
    }
}
