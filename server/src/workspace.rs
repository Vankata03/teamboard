use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use openboard_core::ProjectStore;
use tokio::sync::watch;

use crate::accounts::{Accounts, REVISION_BLOCK};
use crate::error::ApiError;

/// How often a workspace that somebody follows is checked for changes made straight in its file.
const POLL: Duration = Duration::from_millis(500);

/// An open workspace. Calls to it run one at a time, under [`Workspace::lock`].
pub(crate) struct Workspace {
    id: String,
    pub path: PathBuf,
    store: Arc<ProjectStore>,
    accounts: Arc<Accounts>,
    seen: Mutex<Seen>,
    /// Moves with every change; sockets follow it.
    revision: watch::Sender<u64>,
    polling: AtomicBool,
}

struct Seen {
    /// The store's `data_version`, which moves when another process changed the file.
    data_version: i64,
    /// Revisions from here on aren't set aside yet.
    reserved_to: u64,
}

/// A workspace held for one call.
pub(crate) struct Held<'a> {
    workspace: &'a Workspace,
    seen: MutexGuard<'a, Seen>,
}

impl Workspace {
    /// Opens the file at `path`, which must be there (`create` made it): a missing one is a fault to
    /// notice, not a reason to start empty.
    pub fn open(id: &str, path: PathBuf, accounts: Arc<Accounts>) -> Result<Self, ApiError> {
        if !path.is_file() {
            return Err(ApiError::storage(format!("the workspace file {} is missing", path.display())));
        }
        let store = open_store(&path)?;
        let first = accounts.reserve_revisions(id)?;
        let seen = Seen { data_version: store.data_version()?, reserved_to: first + REVISION_BLOCK };
        Ok(Self {
            id: id.into(),
            path,
            store,
            accounts,
            seen: Mutex::new(seen),
            revision: watch::Sender::new(first),
            polling: AtomicBool::new(false),
        })
    }

    /// Makes a new, empty workspace file.
    pub fn create(path: &Path) -> Result<(), ApiError> {
        open_store(path).map(drop)
    }

    pub fn lock(&self) -> Result<Held<'_>, ApiError> {
        let seen = self.seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut held = Held { workspace: self, seen };
        held.notice_outside_changes()?;
        Ok(held)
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
        let workspace = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(POLL).await;
                if workspace.revision.receiver_count() == 0 {
                    workspace.polling.store(false, Ordering::SeqCst);
                    // Somebody may have come between the count and the flag; then they left it to us.
                    if workspace.revision.receiver_count() == 0 || workspace.polling.swap(true, Ordering::SeqCst) {
                        return;
                    }
                }
                let checked = workspace.clone();
                let _ = tokio::task::spawn_blocking(move || checked.lock().map(drop)).await;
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
        &self.workspace.store
    }

    pub fn revision(&self) -> u64 {
        *self.workspace.revision.borrow()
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
