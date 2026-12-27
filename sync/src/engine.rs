//! Keeping one open workspace in sync: a thread of its own that syncs when something changed here or on
//! the server, says how it's going, and tries again when it can't.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openboard_core::ProjectStore;
use serde::Serialize;
use tokio::sync::watch;

use crate::account::{Account, Me};
use crate::error::{Error, Result};
use crate::replica::{Progress, Replica, ServerInfo, not_bound};
use crate::tokens::Tokens;
use crate::transport::{Client, Ended, Events, runtime};

/// How often the store is asked whether another connection changed it. That reads a few bytes of a file
/// that is in memory.
const LOOK: Duration = Duration::from_millis(100);
/// From noticing a change here to sending it, so that what is typed goes in few requests.
const GATHER: Duration = Duration::from_millis(150);
/// Without live updates, and between attempts when waiting won't help soon.
const FALLBACK: Duration = Duration::from_secs(60);
/// With them, in case one got lost.
const LIVE_FALLBACK: Duration = Duration::from_secs(10 * 60);
const FIRST_WAIT: Duration = Duration::from_secs(1);
/// The workspace's name and the user's role are read again after this long, though the revision hasn't
/// moved.
const ACCOUNT_AGE: Duration = Duration::from_secs(10 * 60);
/// They may have changed with every new revision, but while others work they aren't read more often.
const BUSY_ACCOUNT_AGE: Duration = Duration::from_secs(1);
/// Live updates that lasted this long were well, so the next attempt needn't wait.
const LASTED: Duration = Duration::from_secs(60);
/// Between two revisions that the engine hears of, whatever the server sends.
const APART: Duration = Duration::from_millis(10);
/// A tick that took this much longer than it should: the computer slept.
const SLEPT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Loading,
    Synced,
    Sending,
    Offline,
    SignedOut,
    Removed,
    Incompatible,
    Untrusted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Loaded {
    pub done: usize,
    pub of: usize,
}

/// `TeamState` of `docs/architecture/SYNC.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TeamState {
    /// The id of the open workspace on this device.
    pub workspace: String,
    pub phase: Phase,
    pub message: Option<String>,
    pub progress: Option<Loaded>,
    pub pending: u32,
    pub refused: usize,
    /// Unix milliseconds.
    pub last_sync: Option<i64>,
}

/// Who hears about it. Called from the engine's thread, so it must not wait for the engine.
pub trait Observer: Send + Sync {
    fn state(&self, state: &TeamState);
    /// The workspace's name on the server, its user and what they may do there, when any of it changed. The
    /// shell keeps it for `workspace_list` and emits `team_state`, so that the page reads the list again.
    fn account(&self, workspace: &str, account: &Account);
    /// A line for the app's log. It never holds a token or what a work item says.
    fn log(&self, line: &str);
}

/// An observer whose faults don't end the thread that tells it things. One in `account` makes the sync fail
/// that called it, so it is told again.
struct Unfailing(Arc<dyn Observer>);

impl Observer for Unfailing {
    fn state(&self, state: &TeamState) {
        let _ = catch_unwind(AssertUnwindSafe(|| self.0.state(state)));
    }

    fn account(&self, workspace: &str, account: &Account) {
        self.0.account(workspace, account);
    }

    fn log(&self, line: &str) {
        let _ = catch_unwind(AssertUnwindSafe(|| self.0.log(line)));
    }
}

enum Event {
    /// The server's revision; the first one of a connection may be lower than before, after a restore.
    Revision {
        revision: u64,
        first: bool,
    },
    Ended(Ended),
    Wake,
    Stop,
}

/// A running sync. Dropping it stops it.
pub struct Engine {
    events: Sender<Event>,
    stop: watch::Sender<bool>,
    thread: Option<JoinHandle<()>>,
    latest: Arc<std::sync::Mutex<TeamState>>,
}

impl Engine {
    /// Starts syncing the store at `store_path`, which must be bound. The engine has a connection of its
    /// own to it, so it notices what the app writes through another one, and neither waits for the other.
    pub fn start(store_path: &Path, workspace: &str, observer: Arc<dyn Observer>) -> Result<Self> {
        let path = store_path.to_str().ok_or_else(|| Error::invalid("The workspace's path isn't UTF-8."))?;
        let store = ProjectStore::open(path.to_string())?;
        let binding = store.sync_binding()?.ok_or_else(not_bound)?;
        let state = TeamState {
            workspace: workspace.into(),
            // Nobody has asked the server yet.
            phase: if binding.cursor.is_none() { Phase::Loading } else { Phase::Sending },
            message: None,
            progress: None,
            pending: store.sync_pending()?,
            refused: store.sync_refused()?.len(),
            last_sync: None,
        };
        let latest = Arc::new(std::sync::Mutex::new(state.clone()));
        let (events, received) = channel();
        let (stop, stopped) = watch::channel(false);
        let running = Running {
            seen: store.data_version()?,
            store,
            path: store_path.to_path_buf(),
            server_workspace: binding.workspace,
            user: binding.user,
            revision: binding.revision,
            observer: Arc::new(Unfailing(observer)),
            state,
            latest: latest.clone(),
            events: events.clone(),
            stopped,
            replica: None,
            token: None,
            compatible: false,
            live: false,
            socket: None,
            account: None,
            account_moved: false,
            due: Instant::now(),
            held_until: None,
            failures: 0,
        };
        let thread = std::thread::Builder::new()
            .name("openboard-replica".into())
            .spawn(move || running.run(&received))
            .map_err(|error| Error::new("internal", format!("Syncing can't start: {error}.")))?;
        Ok(Self { events, stop, thread: Some(thread), latest })
    }

    pub fn state(&self) -> TeamState {
        lock(&self.latest).clone()
    }

    /// Syncs now, whatever it was waiting for. Also after signing in again.
    pub fn wake(&self) {
        let _ = self.events.send(Event::Wake);
    }

    /// Ends it, and with it a request under way. Returns when the store is let go.
    pub fn stop(mut self) {
        self.end();
    }

    fn end(&mut self) {
        self.stop.send_replace(true);
        let _ = self.events.send(Event::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.end();
    }
}

fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn now_millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or_default()
}

struct Running {
    store: Arc<ProjectStore>,
    path: PathBuf,
    server_workspace: String,
    user: String,
    observer: Arc<dyn Observer>,
    state: TeamState,
    latest: Arc<std::sync::Mutex<TeamState>>,
    events: Sender<Event>,
    stopped: watch::Receiver<bool>,
    replica: Option<Replica>,
    /// The one `replica` uses.
    token: Option<String>,
    /// The server has said that it speaks this protocol, since the last failure.
    compatible: bool,
    /// The socket is connected.
    live: bool,
    socket: Option<tokio::task::JoinHandle<()>>,
    account: Option<(Account, Instant)>,
    /// The revision has moved since `account` was read.
    account_moved: bool,
    /// The store's `data_version` at the last look.
    seen: i64,
    /// The server's revision in the last answer.
    revision: u64,
    due: Instant,
    /// After a failure, nothing goes out before this, however much is typed.
    held_until: Option<Instant>,
    failures: u32,
}

impl Running {
    fn run(mut self, events: &Receiver<Event>) {
        self.observer.state(&self.state);
        let mut tick = SystemTime::now();
        loop {
            let mut event = match events.recv_timeout(self.until_next()) {
                Ok(event) => Some(event),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => break,
            };
            if tick.elapsed().is_ok_and(|time| time > SLEPT) {
                self.wake();
            }
            let mut stop = false;
            while let Some(next) = event {
                stop |= matches!(next, Event::Stop);
                self.on_event(next);
                event = events.try_recv().ok();
            }
            if stop || *self.stopped.borrow() {
                break;
            }
            self.look();
            if Instant::now() >= self.due && self.held_until.is_none_or(|until| Instant::now() >= until) {
                self.sync();
            }
            tick = SystemTime::now();
        }
        self.end_socket();
    }

    /// How long to wait for news: until the next look at the store, or less when a sync is due before.
    fn until_next(&self) -> Duration {
        let next = self.held_until.map_or(self.due, |held| held.max(self.due));
        LOOK.min(next.saturating_duration_since(Instant::now()))
    }

    fn on_event(&mut self, event: Event) {
        match event {
            Event::Revision { revision, first } => {
                self.live = true;
                let new = if first { revision != self.revision } else { revision > self.revision };
                let back = first && self.state.phase == Phase::Offline;
                if back {
                    // It answers again, so there's nothing to wait for. Others' edits say nothing about
                    // why a sync failed.
                    self.held_until = None;
                }
                if new || back {
                    self.due = Instant::now();
                }
            }
            Event::Ended(ended) => {
                self.live = false;
                // Only a request says why in words, and whether the server is there at all.
                self.due = Instant::now();
                if ended != Ended::Broken {
                    self.end_socket();
                    self.held_until = None;
                }
            }
            Event::Wake => self.wake(),
            Event::Stop => {}
        }
    }

    /// Starts afresh, with the token that is saved now and new connections: those from before the computer
    /// slept are dead, and only silence would say so.
    fn wake(&mut self) {
        (self.due, self.held_until, self.failures) = (Instant::now(), None, 0);
        self.replica = None;
    }

    fn end_socket(&mut self) {
        self.live = false;
        if let Some(socket) = self.socket.take() {
            socket.abort();
        }
    }

    /// Notices what another connection wrote: an edit to send, or a sync by another process.
    fn look(&mut self) {
        let Ok(version) = self.store.data_version() else { return };
        if version == self.seen {
            return;
        }
        self.seen = version;
        self.count();
        if self.state.pending > 0 && self.state.phase == Phase::Synced {
            self.state.phase = Phase::Sending;
        }
        self.publish();
        // Also when another process has sent it all: this one still says that it's sending.
        if self.state.pending > 0 || self.state.phase == Phase::Sending {
            self.due = self.due.min(Instant::now() + GATHER);
        }
    }

    fn count(&mut self) {
        if let Ok(pending) = self.store.sync_pending() {
            self.state.pending = pending;
        }
        if let Ok(refused) = self.store.sync_refused() {
            self.state.refused = refused.len();
        }
    }

    fn publish(&self) {
        let mut latest = lock(&self.latest);
        if *latest != self.state {
            *latest = self.state.clone();
            drop(latest);
            self.observer.state(&self.state);
        }
    }

    fn sync(&mut self) {
        // A fault in the core, the shell or here must not end syncing without a word.
        let attempt = catch_unwind(AssertUnwindSafe(|| self.attempt()));
        let result = attempt.unwrap_or_else(|_| {
            self.replica = None;
            Err(Error::new("internal", "Something went wrong while syncing. It will be tried again."))
        });
        if *self.stopped.borrow() {
            return;
        }
        self.state.progress = None;
        self.count();
        match result {
            Ok(()) => {
                (self.failures, self.held_until) = (0, None);
                // An edit made meanwhile still waits; `look` has it sent.
                self.state.phase = if self.state.pending == 0 { Phase::Synced } else { Phase::Sending };
                self.state.message = None;
                self.state.last_sync = Some(now_millis());
                self.due = Instant::now() + if self.live { LIVE_FALLBACK } else { FALLBACK };
                if let (true, Some((_, read))) = (self.account_moved, &self.account) {
                    self.due = self.due.min(*read + BUSY_ACCOUNT_AGE);
                }
                if self.state.pending > 0 {
                    self.due = self.due.min(Instant::now() + GATHER);
                }
            }
            Err(error) => self.failed(&error),
        }
        self.publish();
    }

    fn failed(&mut self, error: &Error) {
        self.compatible = false;
        self.failures += 1;
        let growing = FIRST_WAIT.saturating_mul(1 << (self.failures - 1).min(6)).min(FALLBACK);
        // Everybody's app loses a server at the same moment, and shouldn't come back at the same one.
        let spread = growing.mul_f64(f64::from(self.failures.wrapping_mul(7919) ^ std::process::id()) % 100.0 / 400.0);
        let (phase, wait) = match error.kind.as_ref() {
            "signed_out" => (Phase::SignedOut, FALLBACK),
            "not_found" => (Phase::Removed, FALLBACK),
            "incompatible" => (Phase::Incompatible, FALLBACK),
            "untrusted" => (Phase::Untrusted, FALLBACK),
            // Said to be busy: that isn't being offline, and there is nothing to tell.
            "rate_limited" => {
                let phase = if self.state.phase == Phase::Synced { Phase::Sending } else { self.state.phase };
                (phase, error.retry_after.unwrap_or_default().max(growing))
            }
            "offline" => (Phase::Offline, growing + spread),
            _ => (Phase::Failed, growing + spread),
        };
        if matches!(phase, Phase::SignedOut | Phase::Removed | Phase::Incompatible | Phase::Untrusted) {
            self.end_socket();
        }
        let says = matches!(phase, Phase::Incompatible | Phase::Untrusted | Phase::Failed);
        self.state.message = says.then(|| error.message.clone());
        if phase != self.state.phase {
            self.observer.log(&format!("sync: {}: {}", error.kind, error.message));
        }
        self.state.phase = phase;
        let next = Instant::now() + wait;
        (self.due, self.held_until) = (next, Some(next));
    }

    fn attempt(&mut self) -> Result<()> {
        self.connect()?;
        let Some(replica) = self.replica.take() else { return Err(Error::signed_out()) };
        let result = self.sync_with(&replica);
        self.replica = Some(replica);
        result
    }

    /// Has a replica with the token that is saved now: `sign_in_again` may have brought another, and then
    /// wakes this.
    fn connect(&mut self) -> Result<()> {
        if self.replica.is_none() || self.failures > 0 || self.state.phase == Phase::SignedOut {
            let token = Tokens::for_store(&self.path).get(&self.server_workspace, &self.user)?;
            let token = token.ok_or_else(Error::signed_out)?;
            // The WebSocket goes with the connection.
            if self.replica.is_none() || self.token.as_ref() != Some(&token) {
                let binding = self.store.sync_binding()?.ok_or_else(not_bound)?;
                let replica = Replica::with_token(self.store.clone(), &binding, &token)?;
                self.replica = Some(replica.until(self.stopped.clone()));
                self.token = Some(token);
                self.end_socket();
            }
        }
        Ok(())
    }

    fn sync_with(&mut self, replica: &Replica) -> Result<()> {
        if !self.compatible {
            ServerInfo::of(replica.client())?;
            self.compatible = true;
        }
        // Before the first request, so that nothing that changes in between is missed.
        if self.socket.is_none() {
            let follow = follow(replica.client().clone(), self.server_workspace.clone(), self.events.clone());
            self.socket = Some(runtime().spawn(follow));
        }
        let before = self.revision;
        let synced = replica.sync(&mut |progress| {
            match progress {
                Progress::Sending { pending } => {
                    self.state.pending = pending;
                    if self.state.phase != Phase::Loading {
                        self.state.phase = Phase::Sending;
                    }
                }
                Progress::Loading { done, of } => {
                    self.state.phase = Phase::Loading;
                    self.state.progress = Some(Loaded { done, of });
                }
            }
            self.state.message = None;
            self.publish();
        })?;
        self.revision = synced.revision;
        for project in &synced.mismatched {
            self.observer.log(&format!("sync: project {project} differed from the server's and was loaded again"));
        }
        // A new name, role or grant moves the revision too. Nothing in the answer tells it from others' edits
        // made at the same moment, so it's read after those as well, once a second at most.
        self.account_moved |= synced.revision != before;
        let hinted = synced.access || self.failures > 0 || self.account_moved && !synced.changed;
        let age = if self.account_moved { BUSY_ACCOUNT_AGE } else { ACCOUNT_AGE };
        if hinted || self.account.as_ref().is_none_or(|(_, read)| read.elapsed() > age) {
            self.read_account(replica.client())?;
        }
        Ok(())
    }

    fn read_account(&mut self, client: &Client) -> Result<()> {
        // What changes from here on moves the revision again.
        let read = Instant::now();
        let me: Me = client.get("/api/v1/me")?;
        if me.user.id != self.user {
            return Err(Error::signed_out());
        }
        let Some(account) = Account::of(client.address(), me, &self.server_workspace) else {
            return Err(Error::new("not_found", "You aren't in this workspace any more."));
        };
        if self.account.as_ref().is_none_or(|(known, _)| *known != account) {
            self.observer.account(&self.state.workspace, &account);
        }
        self.account = Some((account, read));
        self.account_moved = false;
        Ok(())
    }
}

/// The next revision, `APART` from the last one at the earliest. It reads on meanwhile and keeps only the
/// newest: when edits come faster than that, those left unread would hold up what comes after them.
async fn newest(socket: &mut Events) -> std::result::Result<u64, Ended> {
    let pause = tokio::time::sleep(APART);
    tokio::pin!(pause);
    let mut read = None;
    loop {
        tokio::select! {
            biased;
            () = &mut pause => break,
            next = socket.next() => match next {
                Ok(revision) => read = Some(revision),
                Err(ended) => return Err(ended),
            },
        }
    }
    match read {
        Some(revision) => Ok(revision),
        None => socket.next().await,
    }
}

/// Keeps the socket open until it's aborted, or the server ended it for good.
async fn follow(client: Client, workspace: String, events: Sender<Event>) {
    let mut wait = FIRST_WAIT;
    loop {
        let mut ended = Ended::Broken;
        if let Ok(mut socket) = client.events(&workspace).await {
            let opened = Instant::now();
            let mut first = true;
            let mut next = socket.next().await;
            ended = loop {
                match next {
                    Ok(revision) => {
                        if events.send(Event::Revision { revision, first }).is_err() {
                            return;
                        }
                        first = false;
                        next = newest(&mut socket).await;
                    }
                    Err(ended) => break ended,
                }
            };
            if opened.elapsed() > LASTED {
                wait = FIRST_WAIT;
            }
        }
        // Also when it didn't open: the server may be gone, and only a request tells.
        if events.send(Event::Ended(ended)).is_err() || ended != Ended::Broken {
            return;
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(FALLBACK);
    }
}
