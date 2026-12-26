//! Servers that fail, lie or keep others waiting, and an app that does several things at once.

mod support;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use openboard_core::ProjectStore;
use openboard_core::sync::{NewBinding, Permits, SyncRole};
use openboard_sync::{Account, Engine, Hub, Observer, Open, Phase, Place, TeamState, Tokens};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite;

use support::*;

const SECOND: Duration = Duration::from_secs(1);

/// A server on plain HTTP that answers as the test says, over the core's own side of sync.
struct Fake {
    address: SocketAddr,
    /// The first lines of the requests so far.
    asked: Arc<Mutex<Vec<String>>>,
}

/// The method and path, and the body. `None` answers nothing and keeps the connection open.
type Answering = dyn Fn(&str, &[u8]) -> Option<(u16, String, String)> + Send + Sync;
type Following = dyn Fn(&mut tungstenite::WebSocket<TcpStream>) + Send + Sync;

impl Fake {
    fn start(answer: Arc<Answering>, follow: Arc<Following>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (answer, follow, log) = (answer.clone(), follow.clone(), log.clone());
                std::thread::spawn(move || converse(stream, &*answer, &*follow, &log));
            }
        });
        Self { address, asked }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }

    fn count(&self, start: &str) -> usize {
        self.asked.lock().unwrap().iter().filter(|line| line.starts_with(start)).count()
    }
}

fn converse(mut stream: TcpStream, answer: &Answering, follow: &Following, log: &Mutex<Vec<String>>) {
    loop {
        let mut head = [0; 4096];
        let Ok(seen @ 1..) = stream.peek(&mut head) else { return };
        let line = String::from_utf8_lossy(&head[..seen]).lines().next().unwrap_or_default().to_string();
        let line = line.trim_end_matches(" HTTP/1.1").to_string();
        log.lock().unwrap().push(line.clone());
        if line.ends_with("/events") {
            if let Ok(mut socket) = tungstenite::accept(stream) {
                follow(&mut socket);
            }
            return;
        }
        let mut bytes = Vec::new();
        let end = loop {
            if let Some(end) = bytes.windows(4).position(|four| four == b"\r\n\r\n") {
                break end + 4;
            }
            let mut piece = [0; 16 * 1024];
            let Ok(read @ 1..) = stream.read(&mut piece) else { return };
            bytes.extend_from_slice(&piece[..read]);
        };
        let text = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
        let length = text.split("content-length: ").nth(1).and_then(|rest| rest.lines().next()?.parse().ok());
        let mut body = bytes.split_off(end);
        let have = body.len();
        body.resize(length.unwrap_or(0), 0);
        if stream.read_exact(&mut body[have..]).is_err() {
            return;
        }
        match answer(&line, &body) {
            Some((status, headers, body)) => {
                let head = format!("HTTP/1.1 {status} X\r\n{headers}Content-Length: {}\r\n\r\n", body.len());
                if stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body.as_bytes())).is_err() {
                    return;
                }
            }
            None => std::thread::sleep(SECOND * 120),
        }
    }
}

struct Owner;

impl Permits for Owner {
    fn role_in(&self, _: &str) -> Option<SyncRole> {
        Some(SyncRole::Owner)
    }
    fn role(&self) -> SyncRole {
        SyncRole::Owner
    }
    fn handle(&self) -> &str {
        "ana"
    }
}

fn success(value: Value) -> Option<(u16, String, String)> {
    Some((200, String::new(), json!({ "ok": value }).to_string()))
}

fn me(user: &str) -> Value {
    json!({
        "user": { "id": user, "email": "ana@example.com", "name": "Ana", "handle": "ana" },
        "workspaces": [{ "id": "w", "name": "Team", "role": "owner" }]
    })
}

/// What a well server answers.
fn well(core: &ProjectStore, line: &str, body: &[u8]) -> Option<(u16, String, String)> {
    match line {
        "GET /api/v1/server" => {
            success(json!({ "version": "1", "setup_needed": false, "sync": { "min": 1, "max": 1 }, "core": 14 }))
        }
        "GET /api/v1/me" => success(me("u")),
        "POST /sync/v1/workspaces/w" => {
            let request = serde_json::from_slice(body).unwrap();
            let mut answer = core.sync_answer(&request, &Owner).unwrap();
            answer.revision = 7;
            success(serde_json::to_value(answer).unwrap())
        }
        _ => {
            let project = line.strip_prefix("GET /sync/v1/workspaces/w/projects/").unwrap_or_else(|| panic!("{line}"));
            let state = core.sync_project(project.split('?').next().unwrap(), &Owner).unwrap();
            success(serde_json::to_value(state).unwrap())
        }
    }
}

fn memory() -> Arc<ProjectStore> {
    ProjectStore::open(":memory:".into()).unwrap()
}

fn quiet() -> Arc<Following> {
    Arc::new(|socket| while socket.read().is_ok() {})
}

/// A store bound to workspace `w` of the server.
fn bound(folder: &Path, name: &str, server: &str) -> Open {
    let path = folder.join(name).join("OpenBoard.sqlite");
    let store = ProjectStore::open(path.to_string_lossy().into_owned()).unwrap();
    Tokens::for_store(&path).set("w", "u", "a-token").unwrap();
    let binding = NewBinding { server: server.into(), workspace: "w".into(), user: "u".into(), pushed: 0 };
    store.sync_bind(binding).unwrap();
    Open { place: Place { id: name.into(), path }, store }
}

#[derive(Default)]
struct Watcher {
    states: Mutex<Vec<TeamState>>,
    accounts: Mutex<Vec<Account>>,
    panics: AtomicBool,
}

impl Observer for Watcher {
    fn state(&self, state: &TeamState) {
        self.states.lock().unwrap().push(state.clone());
    }
    fn account(&self, _: &str, account: &Account) {
        if self.panics.swap(false, Ordering::SeqCst) {
            panic!("a bug in the shell (this test makes it)");
        }
        self.accounts.lock().unwrap().push(account.clone());
    }
    fn log(&self, _: &str) {}
}

fn engine(open: &Open, watcher: &Arc<Watcher>) -> Engine {
    Engine::start(&open.place.path, &open.place.id, watcher.clone()).unwrap()
}

const SYNC: &str = "POST /sync/v1/workspaces/w";

#[test]
fn a_busy_server_that_names_no_time_is_not_asked_without_a_pause() {
    let folder = folder("busy");
    let core = memory();
    let busy = |headers: &str| {
        let error = json!({ "error": { "kind": "rate_limited", "message": "Busy." } });
        Some((429, headers.to_string(), error.to_string()))
    };
    let answer = move |line: &str, body: &[u8]| {
        if line == SYNC { busy("Retry-After: 0\r\n") } else { well(&core, line, body) }
    };
    let fake = Fake::start(Arc::new(answer), quiet());
    let engine = engine(&bound(&folder, "a", &fake.url()), &Arc::default());
    std::thread::sleep(SECOND * 3);
    let asked = fake.count(SYNC);
    engine.stop();
    assert!((1..=4).contains(&asked), "asked {asked} times in 3 seconds");
}

#[test]
fn others_edits_do_not_hurry_a_sync_that_fails() {
    let folder = folder("hurried");
    let core = memory();
    let answer = move |line: &str, body: &[u8]| {
        if line == SYNC {
            return Some((500, String::new(), json!({ "error": { "kind": "storage", "message": "No." } }).to_string()));
        }
        well(&core, line, body)
    };
    let follow = |socket: &mut tungstenite::WebSocket<TcpStream>| {
        for revision in 10.. {
            if socket.send(tungstenite::Message::Text(json!({ "revision": revision }).to_string().into())).is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let fake = Fake::start(Arc::new(answer), Arc::new(follow));
    let engine = engine(&bound(&folder, "a", &fake.url()), &Arc::default());
    std::thread::sleep(SECOND * 4);
    let asked = fake.count(SYNC);
    let state = engine.state();
    engine.stop();
    assert_eq!(state.phase, Phase::Failed);
    assert!((2..=4).contains(&asked), "asked {asked} times in 4 seconds");
}

#[test]
fn live_updates_that_break_off_at_once_are_opened_less_and_less() {
    let folder = folder("flapping");
    let core = memory();
    let follow = |socket: &mut tungstenite::WebSocket<TcpStream>| {
        let _ = socket.send(tungstenite::Message::Text(r#"{"revision": 7}"#.into()));
    };
    let fake = Fake::start(Arc::new(move |line, body| well(&core, line, body)), Arc::new(follow));
    let engine = engine(&bound(&folder, "a", &fake.url()), &Arc::default());
    std::thread::sleep(Duration::from_millis(6500));
    let opened = fake.count("GET /api/v1/workspaces/w/events");
    engine.stop();
    assert!((2..=4).contains(&opened), "opened {opened} times in 6.5 seconds");
}

#[test]
fn a_fault_on_the_way_does_not_end_syncing_in_silence() {
    let folder = folder("panic");
    let core = memory();
    let there = core.clone();
    let fake = Fake::start(Arc::new(move |line, body| well(&core, line, body)), quiet());
    let watcher = Arc::new(Watcher { panics: AtomicBool::new(true), ..Watcher::default() });
    let open = bound(&folder, "a", &fake.url());
    let engine = engine(&open, &watcher);
    within(SECOND * 5, "the fault", || (!watcher.panics.load(Ordering::SeqCst)).then_some(()));
    open.store.create_project("Made after it".into()).unwrap();
    within(SECOND * 10, "the edit is sent", || (!there.projects(true).unwrap().is_empty()).then_some(()));
    assert!(watcher.states.lock().unwrap().iter().any(|state| state.phase == Phase::Failed));
    engine.stop();
}

#[test]
fn nothing_is_called_synced_before_the_server_has_said_so() {
    let folder = folder("honest");
    let core = memory();
    let silent = Arc::new(AtomicBool::new(false));
    let hush = silent.clone();
    let answer = move |line: &str, body: &[u8]| {
        if hush.load(Ordering::SeqCst) { None } else { well(&core, line, body) }
    };
    let fake = Fake::start(Arc::new(answer), quiet());
    let open = bound(&folder, "a", &fake.url());
    let first = engine(&open, &Arc::default());
    within(SECOND * 5, "synced", || (first.state().phase == Phase::Synced).then_some(()));
    // The server hangs, and an edit is waiting.
    silent.store(true, Ordering::SeqCst);
    open.store.create_project("Unsent".into()).unwrap();
    within(SECOND * 2, "the edit is seen", || (first.state().pending > 0).then_some(()));
    assert_eq!(first.state().phase, Phase::Sending);
    first.stop();
    // The next start of the app.
    let watcher = Arc::<Watcher>::default();
    let second = engine(&open, &watcher);
    std::thread::sleep(Duration::from_millis(500));
    second.stop();
    let states = watcher.states.lock().unwrap();
    assert!(!states.is_empty() && states.iter().all(|state| state.phase != Phase::Synced), "{states:?}");
}

#[test]
fn an_answer_about_another_user_is_not_taken() {
    let folder = folder("other-user");
    let core = memory();
    let answer = move |line: &str, body: &[u8]| {
        if line == "GET /api/v1/me" { success(me("somebody-else")) } else { well(&core, line, body) }
    };
    let fake = Fake::start(Arc::new(answer), quiet());
    let watcher = Arc::<Watcher>::default();
    let engine = engine(&bound(&folder, "a", &fake.url()), &watcher);
    within(SECOND * 5, "signed out", || (engine.state().phase == Phase::SignedOut).then_some(()));
    engine.stop();
    assert!(watcher.accounts.lock().unwrap().is_empty());
}

#[test]
fn an_answer_without_an_end_is_not_kept() {
    let folder = folder("endless");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let sent = Arc::new(AtomicUsize::new(0));
    let count = sent.clone();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = stream.read(&mut [0; 4096]);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4000000000\r\n\r\n{\"ok\":\"");
        let piece = vec![b'x'; 1024 * 1024];
        while stream.write_all(&piece).is_ok() && count.fetch_add(1, Ordering::SeqCst) < 1000 {}
    });
    let desktop = Desktop::new(&folder, "mac");
    assert_eq!(desktop.kind("look", json!({ "link": url })), "internal");
    let sent = sent.load(Ordering::SeqCst);
    assert!(sent < 64, "took {sent} MiB from a server nobody has signed in to");
}

/// Runs `work` and fails when it takes longer, in place of hanging.
#[track_caller]
fn ends<T: Send + 'static>(limit: Duration, what: &str, work: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, ended) = std::sync::mpsc::channel();
    std::thread::spawn(move || done.send(work()));
    ended.recv_timeout(limit).unwrap_or_else(|_| panic!("{what} doesn't end"))
}

#[test]
fn leaving_waits_for_no_observer_that_asks_the_hub() {
    let folder = folder("observer");
    let core = memory();
    let fake = Fake::start(Arc::new(move |line, body| well(&core, line, body)), quiet());
    let desktop = Desktop::new(&folder, "mac");
    let open = bound(&folder, "a", &fake.url());
    desktop.shell.places.lock().unwrap().push((open.place.clone(), None));
    *desktop.shell.open.lock().unwrap() = Some(open.clone());
    desktop.hub.opened(open.clone()).unwrap();
    desktop.reaches(Phase::Synced);
    // The shell looks at the hub for each state, and takes its time.
    desktop.shell.asks.store(true, Ordering::SeqCst);
    open.store.create_project("An edit".into()).unwrap();
    std::thread::sleep(Duration::from_millis(150));
    let hub = desktop.hub.clone();
    let left = ends(SECOND * 10, "leaving", move || {
        openboard_sync::team_call(&hub, "leave", &json!({ "keep": true, "leave_team": false }))
    });
    assert_eq!(left, json!({ "ok": null }));
}

#[test]
fn a_workspace_opened_meanwhile_stays_open() {
    let folder = folder("meanwhile");
    let core = memory();
    let slow = Arc::new(AtomicBool::new(false));
    let slowly = slow.clone();
    let answer = move |line: &str, body: &[u8]| {
        if line == "DELETE /api/v1/session" {
            return success(Value::Null);
        }
        if slowly.load(Ordering::SeqCst) {
            std::thread::sleep(SECOND);
        }
        well(&core, line, body)
    };
    let fake = Fake::start(Arc::new(answer), quiet());
    let desktop = Desktop::new(&folder, "mac");
    let (first, second) = (bound(&folder, "a", &fake.url()), bound(&folder, "b", &fake.url()));
    for open in [&first, &second] {
        desktop.shell.places.lock().unwrap().push((open.place.clone(), None));
    }
    let show = |open: &Open| {
        *desktop.shell.open.lock().unwrap() = Some(open.clone());
        desktop.hub.opened(open.clone()).unwrap();
    };
    show(&first);
    desktop.reaches(Phase::Synced);
    slow.store(true, Ordering::SeqCst);
    let hub: Arc<Hub> = desktop.hub.clone();
    let leaving = std::thread::spawn(move || {
        openboard_sync::team_call(&hub, "leave", &json!({ "keep": true, "leave_team": false }))
    });
    within(SECOND * 5, "leaving has begun", || desktop.hub.state().is_none().then_some(()));
    show(&second);
    assert_eq!(leaving.join().unwrap(), json!({ "ok": null }));
    assert_eq!(desktop.hub.state().map(|state| state.workspace).as_deref(), Some("b"));
    assert!(first.store.sync_binding().unwrap().is_none());
}

#[test]
fn the_app_ends_soon_when_the_server_does_not_answer() {
    let folder = folder("exit");
    let answer = |line: &str, _: &[u8]| match line {
        "GET /api/v1/server" => well(&memory(), line, &[]),
        "POST /api/v1/session" => {
            let mut answer = me("u");
            answer["token"] = json!("a-token");
            success(answer)
        }
        _ => None,
    };
    let fake = Fake::start(Arc::new(answer), quiet());
    let desktop = Desktop::new(&folder, "mac");
    for _ in 0..2 {
        desktop.ok("sign_in", json!({ "server": fake.url(), "email": "a", "password": "b" }));
    }
    let hub = desktop.hub.clone();
    let start = Instant::now();
    ends(SECOND * 8, "the app", move || hub.stop());
    println!("stopped in {:?}", start.elapsed());
}
