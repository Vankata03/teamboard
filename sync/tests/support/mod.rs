//! A team in a temporary folder: a real server over TLS, desktop apps with an engine each, and browsers.

// Not every test file uses all of it.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock, Weak};
use std::time::{Duration, Instant};

use openboard_core::{ProjectStore, TaskItem, TaskStatus};
use openboard_server::{Config, Server};
use openboard_sync::{
    Account, Client, Engine, Error, Hub, Joining, NewPlace, Observer, Open, Phase, Place, ServerAddress, Shell,
    SignedIn, TeamState, team_call,
};
use rusqlite::Connection;
use rusqlite::types::Value as Sql;
use serde_json::{Value, json};
use tokio::sync::oneshot;

pub const PASSWORD: &str = "a long password";
pub const CODE: &str = "test-setup-code";

/// Every test calls this first, before anything reads the environment.
pub fn folder(name: &str) -> PathBuf {
    static SECRETS: Once = Once::new();
    // SAFETY: no other thread reads or writes the environment yet: each test starts by waiting here.
    SECRETS.call_once(|| unsafe { std::env::set_var("OPENBOARD_SECRETS", "file") });
    let folder = std::env::temp_dir().join(format!("openboard-sync-{name}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&folder).unwrap();
    folder
}

/// Waits until `check` answers something, and says how long that took.
#[track_caller]
pub fn within<T>(limit: Duration, what: &str, mut check: impl FnMut() -> Option<T>) -> (T, Duration) {
    let start = Instant::now();
    loop {
        if let Some(found) = check() {
            return (found, start.elapsed());
        }
        assert!(start.elapsed() < limit, "{what}: not within {limit:?}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

const SOON: Duration = Duration::from_secs(20);

pub struct TestServer {
    pub folder: PathBuf,
    address: SocketAddr,
    pub fingerprint: String,
    running: Option<(tokio::runtime::Runtime, oneshot::Sender<()>, tokio::task::JoinHandle<std::io::Result<()>>)>,
}

impl TestServer {
    pub fn start(name: &str) -> Self {
        let folder = folder(name);
        let address = "127.0.0.1:0".parse().unwrap();
        let mut server = Self { folder, address, fingerprint: String::new(), running: None };
        server.run();
        server
    }

    pub fn data(&self) -> PathBuf {
        self.folder.join("server")
    }

    /// Again on the same port after `stop`.
    pub fn run(&mut self) {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(8)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime.block_on(tokio::net::TcpListener::bind(self.address)).unwrap();
        self.address = listener.local_addr().unwrap();
        let config = Config {
            data: self.data(),
            listen: self.address,
            public_url: format!("https://{}", self.address),
            setup_code: Some(CODE.into()),
            ..Config::default()
        };
        let server = Server::open(&config).unwrap();
        let certificate = server.certificate().unwrap();
        self.fingerprint = certificate.fingerprint().to_string();
        let (stop, stopped) = oneshot::channel::<()>();
        let served =
            runtime.spawn(async move { server.serve_tls(listener, &certificate, async { drop(stopped.await) }).await });
        self.running = Some((runtime, stop, served));
    }

    pub fn stop(&mut self) {
        if let Some((runtime, stop, served)) = self.running.take() {
            let _ = stop.send(());
            runtime.block_on(served).unwrap().unwrap();
            runtime.shutdown_timeout(Duration::from_secs(5));
        }
    }

    pub fn at(&self, address: SocketAddr) -> ServerAddress {
        ServerAddress::parse(&format!("https://{address}")).unwrap().pinned(Some(&self.fingerprint)).unwrap()
    }

    pub fn address(&self) -> ServerAddress {
        self.at(self.address)
    }

    /// Ana, who owns the first workspace, in a browser.
    pub fn owner(&self) -> Browser {
        let account = account("ana");
        let signed_in = SignedIn::with_setup(&Client::new(self.address()).unwrap(), CODE, &account, "Team").unwrap();
        Browser { workspace: signed_in.workspace_id.clone().unwrap(), client: signed_in.client, me: signed_in.me }
    }

    pub fn store_file(&self, workspace: &str) -> PathBuf {
        self.data().join("workspaces").join(workspace).join("OpenBoard.sqlite")
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.stop();
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

pub fn account(name: &str) -> Joining {
    Joining {
        email: format!("{name}@example.com"),
        name: name.into(),
        handle: Some(name.into()),
        password: PASSWORD.into(),
    }
}

/// Somebody who works through `W/call`, as the web app does.
pub struct Browser {
    pub client: Client,
    pub workspace: String,
    pub me: openboard_sync::Me,
}

impl Browser {
    pub fn path(&self, rest: &str) -> String {
        format!("/api/v1/workspaces/{}{rest}", self.workspace)
    }

    #[track_caller]
    pub fn call(&self, method: &str, arguments: Value) -> Value {
        self.try_call(method, arguments).unwrap()
    }

    pub fn try_call(&self, method: &str, arguments: Value) -> Result<Value, Error> {
        self.client.post(&self.path(&format!("/call/{method}")), &arguments)
    }

    pub fn invite(&self, role: &str) -> String {
        let made: Value = self.client.post(&self.path("/invites"), &json!({ "role": role })).unwrap();
        made["token"].as_str().unwrap().into()
    }

    /// Somebody new in the workspace.
    pub fn bring(&self, name: &str, role: &str) -> Browser {
        let server = Client::new(self.client.address().clone()).unwrap();
        let joined = SignedIn::with_invite(&server, &self.invite(role), &account(name)).unwrap();
        Browser { client: joined.client, workspace: self.workspace.clone(), me: joined.me }
    }

    /// Changes one field of a work item, as the panel does.
    pub fn edit(&self, task: &str, field: &str, value: Value) -> Result<Value, Error> {
        let base = self.call("task", json!({ "id": task }));
        let mut edited = base.clone();
        edited[field] = value;
        self.try_call("update_task_from", json!({ "base": base, "task": edited }))
    }

    pub fn task(&self, id: &str) -> Value {
        self.call("task", json!({ "id": id }))
    }
}

/// A desktop app: the hub over a list of workspaces in a folder.
pub struct Desktop {
    pub hub: Arc<Hub>,
    pub shell: Arc<TestShell>,
}

pub struct TestShell {
    folder: PathBuf,
    pub places: Mutex<Vec<(Place, Option<Account>)>>,
    pub open: Mutex<Option<Open>>,
    hub: OnceLock<Weak<Hub>>,
    pub states: Mutex<Vec<TeamState>>,
    pub lines: Mutex<Vec<String>>,
    /// Asks the hub at each state, after a while.
    pub asks: AtomicBool,
}

impl Observer for TestShell {
    fn state(&self, state: &TeamState) {
        if self.asks.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(300));
            let _ = self.hub.get().and_then(Weak::upgrade).map(|hub| (hub.state(), hub.on_team()));
        }
        self.states.lock().unwrap().push(state.clone());
    }

    fn account(&self, workspace: &str, account: &Account) {
        let mut places = self.places.lock().unwrap();
        if let Some(place) = places.iter_mut().find(|(place, _)| place.id == workspace) {
            place.1 = Some(account.clone());
        }
    }

    fn log(&self, line: &str) {
        self.lines.lock().unwrap().push(line.into());
    }
}

impl TestShell {
    fn show(&self, place: &Place) -> openboard_sync::Result<Value> {
        let store = ProjectStore::open(place.path.to_string_lossy().into_owned())?;
        let open = Open { place: place.clone(), store };
        *self.open.lock().unwrap() = Some(open.clone());
        self.hub.get().unwrap().upgrade().unwrap().opened(open)?;
        Ok(json!({ "id": place.id }))
    }
}

impl Shell for TestShell {
    fn places(&self) -> openboard_sync::Result<Vec<Place>> {
        Ok(self.places.lock().unwrap().iter().map(|(place, _)| place.clone()).collect())
    }

    fn new_place(&self) -> openboard_sync::Result<NewPlace> {
        let id = uuid::Uuid::new_v4().simple().to_string();
        Ok(Place { path: self.folder.join(&id).join("OpenBoard.sqlite"), id })
    }

    fn joined(&self, place: &Place, account: &Account) -> openboard_sync::Result<Value> {
        self.places.lock().unwrap().push((place.clone(), Some(account.clone())));
        self.show(place)
    }

    fn shared(&self, id: &str, account: &Account) -> openboard_sync::Result<Value> {
        self.account(id, account);
        Ok(json!({ "id": id }))
    }

    fn left(&self, id: &str, keep: bool) -> openboard_sync::Result<()> {
        let found = self.places()?.into_iter().find(|place| place.id == id).unwrap();
        // Another may have been opened meanwhile.
        let shown = self.open.lock().unwrap().as_ref().is_none_or(|open| open.place.id == id);
        if keep {
            return if shown { self.show(&found).map(drop) } else { Ok(()) };
        }
        self.hub.get().unwrap().upgrade().unwrap().closed();
        *self.open.lock().unwrap() = None;
        self.places.lock().unwrap().retain(|(place, _)| place.id != id);
        std::fs::remove_dir_all(found.path.parent().unwrap()).unwrap();
        Ok(())
    }

    fn known_account(&self, id: &str) -> Option<Account> {
        self.places.lock().unwrap().iter().find(|(place, _)| place.id == id)?.1.clone()
    }

    fn hosted_address(&self) -> Option<String> {
        None
    }
}

impl Desktop {
    pub fn new(folder: &Path, name: &str) -> Self {
        let shell = Arc::new(TestShell {
            folder: folder.join(name),
            places: Mutex::default(),
            open: Mutex::default(),
            hub: OnceLock::new(),
            states: Mutex::default(),
            lines: Mutex::default(),
            asks: AtomicBool::new(false),
        });
        let hub = Arc::new(Hub::new(shell.clone()));
        shell.hub.set(Arc::downgrade(&hub)).unwrap();
        Self { hub, shell }
    }

    /// The app of somebody who has joined, with everything loaded.
    pub fn joined(folder: &Path, server: &ServerAddress, workspace: &str, person: &str, name: &str) -> Self {
        let desktop = Self::new(folder, name);
        let visit = desktop.sign_in(server, person);
        desktop.ok("join", json!({ "visit": visit, "workspace_id": workspace }));
        desktop.settled();
        desktop
    }

    pub fn sign_in(&self, server: &ServerAddress, person: &str) -> String {
        let visit = self.ok(
            "sign_in",
            json!({ "server": server.url(), "cert": server.cert(), "email": format!("{person}@example.com"), "password": PASSWORD }),
        );
        visit["visit"].as_str().unwrap().into()
    }

    /// A local workspace, open.
    pub fn local(folder: &Path, name: &str) -> Self {
        let desktop = Self::new(folder, name);
        let place = desktop.shell.new_place().unwrap();
        desktop.shell.places.lock().unwrap().push((place.clone(), None));
        desktop.shell.show(&place).unwrap();
        desktop
    }

    pub fn call(&self, method: &str, arguments: Value) -> Value {
        team_call(&self.hub, method, &arguments)
    }

    #[track_caller]
    pub fn ok(&self, method: &str, arguments: Value) -> Value {
        let mut answer = self.call(method, arguments);
        assert!(answer.get("ok").is_some(), "{method}: {answer}");
        answer["ok"].take()
    }

    pub fn kind(&self, method: &str, arguments: Value) -> String {
        self.call(method, arguments)["error"]["kind"].as_str().unwrap_or("ok").into()
    }

    pub fn open(&self) -> Open {
        self.shell.open.lock().unwrap().clone().unwrap()
    }

    pub fn store(&self) -> Arc<ProjectStore> {
        self.open().store
    }

    pub fn path(&self) -> String {
        self.open().place.path.to_string_lossy().into_owned()
    }

    pub fn state(&self) -> TeamState {
        self.hub.state().unwrap()
    }

    #[track_caller]
    pub fn reaches(&self, phase: Phase) -> TeamState {
        let what = format!("{phase:?}");
        within(SOON, &what, || Some(self.state()).filter(|state| state.phase == phase)).0
    }

    /// Everything sent and taken at least once since now.
    #[track_caller]
    pub fn settled(&self) {
        let before = self.state().last_sync;
        self.ok("sync_now", json!({}));
        within(SOON, "a sync", || {
            let state = self.state();
            (state.phase == Phase::Synced && state.pending == 0 && state.last_sync > before).then_some(())
        });
    }

    #[track_caller]
    pub fn edit(&self, id: &str, change: impl FnOnce(&mut TaskItem)) {
        let store = self.store();
        let base = store.task(id.into()).unwrap().unwrap();
        let mut task = base.clone();
        change(&mut task);
        // As the app does it: a sync in between may have brought other fields.
        store.update_task_from(base, task).unwrap();
    }

    pub fn task(&self, id: &str) -> Option<TaskItem> {
        self.store().task(id.into()).unwrap()
    }
}

/// A sync engine alone on a store file, as a second process has one.
pub fn second_engine(desktop: &Desktop) -> Engine {
    Engine::start(&desktop.open().place.path, "second", desktop.shell.clone()).unwrap()
}

/// A network that can fail, between a desktop and the server.
pub struct Network {
    pub address: SocketAddr,
    mode: Arc<AtomicU8>,
    pub lost: Arc<AtomicUsize>,
}

const UP: u8 = 0;
const DOWN: u8 = 1;
const LOSES_ANSWERS: u8 = 2;

impl Network {
    pub fn to(server: &TestServer) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (mode, lost) = (Arc::new(AtomicU8::new(UP)), Arc::new(AtomicUsize::new(0)));
        let (target, seen, count) = (server.address, mode.clone(), lost.clone());
        std::thread::spawn(move || {
            for client in listener.incoming().flatten() {
                if seen.load(Ordering::SeqCst) == DOWN {
                    continue;
                }
                let Ok(server) = TcpStream::connect(target) else { continue };
                for (from, to, answers) in [(&client, &server, false), (&server, &client, true)] {
                    let (from, to) = (from.try_clone().unwrap(), to.try_clone().unwrap());
                    let (seen, count) = (seen.clone(), count.clone());
                    std::thread::spawn(move || carry(from, to, answers, &seen, &count));
                }
            }
        });
        Self { address, mode, lost }
    }

    pub fn up(&self) {
        self.mode.store(UP, Ordering::SeqCst);
    }

    /// Open connections break too.
    pub fn down(&self) {
        self.mode.store(DOWN, Ordering::SeqCst);
    }

    /// What is sent arrives, and the answer doesn't.
    pub fn lose_answers(&self) {
        self.lost.store(0, Ordering::SeqCst);
        self.mode.store(LOSES_ANSWERS, Ordering::SeqCst);
    }
}

fn carry(mut from: TcpStream, mut to: TcpStream, answers: bool, mode: &AtomicU8, lost: &AtomicUsize) {
    let _ = from.set_read_timeout(Some(Duration::from_millis(20)));
    let mut bytes = [0; 16 * 1024];
    loop {
        let read = from.read(&mut bytes);
        match mode.load(Ordering::SeqCst) {
            DOWN => break,
            LOSES_ANSWERS if answers && matches!(read, Ok(1..)) => {
                lost.fetch_add(1, Ordering::SeqCst);
                break;
            }
            _ => {}
        }
        match read {
            Ok(0) => break,
            Ok(count) => {
                if to.write_all(&bytes[..count]).is_err() {
                    break;
                }
            }
            Err(error) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => break,
        }
    }
    let _ = from.shutdown(std::net::Shutdown::Both);
    let _ = to.shutdown(std::net::Shutdown::Both);
}

fn select(connection: &Connection, sql: &str) -> Vec<Vec<Value>> {
    let mut statement = connection.prepare(sql).unwrap();
    let columns = statement.column_count();
    let read = |row: &rusqlite::Row| {
        let value = |index| {
            Ok(match row.get::<_, Sql>(index)? {
                Sql::Integer(number) => json!(number),
                Sql::Text(text) => json!(text),
                Sql::Null => Value::Null,
                other => json!(format!("{other:?}")),
            })
        };
        (0..columns).map(value).collect()
    };
    statement.query_map([], read).unwrap().collect::<Result<_, _>>().unwrap()
}

/// Everything in a store but the projects `hidden`, read straight from its tables: a line of text for
/// each row, order and History entry. `number` is the column with an entry's number on the server.
pub fn view(file: &Path, number: &str, hidden: &[&str]) -> BTreeSet<String> {
    let connection = Connection::open(file).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    let sees = |project: &Value| project.as_str().is_none_or(|project| !hidden.contains(&project));
    let mut lines = BTreeSet::new();
    for (what, sql) in [
        ("project", "SELECT id, NULL, name, notes, archived, created_at, key, icon, color FROM project"),
        ("lane", "SELECT project_id, NULL, id, name, status FROM lane"),
        ("label", "SELECT project_id, NULL, id, name, color FROM label"),
        ("cycle", "SELECT project_id, NULL, id, name, start_date, end_date FROM cycle"),
        ("module", "SELECT project_id, NULL, id, name, description FROM module"),
        (
            "task",
            "SELECT project_id, NULL, id, lane_id, number, title, notes, status, priority, due_date, created_at,
                  completed_at, kind, cycle_id, module_id, archived_at, commit_id, commit_date FROM task",
        ),
        ("task label", "SELECT project_id, NULL, task_id, label_id FROM task_label JOIN task ON task.id = task_id"),
        (
            "claim",
            "SELECT project_id, NULL, id, agent, agent_session FROM task WHERE agent_session IN ('working', 'blocked')",
        ),
        ("pin", "SELECT project_id, NULL, id, task_id, cycle_id, module_id FROM pin"),
        (
            "link",
            "SELECT a.project_id, b.project_id, l.* FROM item_link l JOIN task a ON a.id = source_item
                  LEFT JOIN task b ON b.id = target_item",
        ),
    ] {
        let rows = select(&connection, sql).into_iter().filter(|row| sees(&row[0]) && sees(&row[1]));
        lines.extend(rows.map(|row| format!("{what} {row:?}")));
    }
    for (what, sql) in [
        ("projects", "SELECT id, NULL, id FROM project ORDER BY sort_order, created_at"),
        ("lanes", "SELECT project_id, project_id, id FROM lane ORDER BY project_id, sort_order"),
        ("tasks", "SELECT project_id, lane_id, id FROM task ORDER BY lane_id, sort_order, rowid"),
        ("pins", "SELECT project_id, project_id, id FROM pin ORDER BY project_id, sort_order, id"),
    ] {
        let mut orders: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for row in select(&connection, sql).into_iter().filter(|row| sees(&row[0])) {
            orders.entry(row[1].to_string()).or_default().push(row[2].clone());
        }
        lines.extend(orders.into_iter().map(|(container, ids)| format!("order of {what} in {container}: {ids:?}")));
    }
    let columns = "at, field, old_value, new_value, actor, device, clock, origin, outcome, old_raw, new_raw, reason";
    let tasks = format!(
        "SELECT project_id, target_project, c.{number}, task_id, {columns} FROM task_change c JOIN task ON task.id = task_id"
    );
    let items = format!("SELECT project_id, target_project, {number}, entity, entity_id, {columns} FROM entity_change");
    for (what, sql) in [("history", tasks), ("item history", items)] {
        let rows = select(&connection, &sql).into_iter().filter(|row| sees(&row[0]) && sees(&row[1]));
        lines.extend(rows.map(|row| format!("{what} {row:?}")));
    }
    lines
}

/// The desktop has what the server has, History included.
#[track_caller]
pub fn assert_same(server: &TestServer, browser: &Browser, desktop: &Desktop, hidden: &[&str]) {
    let theirs = view(&server.store_file(&browser.workspace), "seq", hidden);
    let ours = view(&desktop.open().place.path, "number", hidden);
    let only =
        |a: &BTreeSet<String>, b: &BTreeSet<String>| a.difference(b).take(10).cloned().collect::<Vec<_>>().join("\n  ");
    assert!(theirs == ours, "only on the server:\n  {}\nonly here:\n  {}", only(&theirs, &ours), only(&ours, &theirs));
}

pub fn lane(store: &ProjectStore, project: &str, status: TaskStatus) -> String {
    store.lanes(project.into()).unwrap().into_iter().find(|lane| lane.status == status).unwrap().id
}

pub fn add(store: &ProjectStore, project: &str, title: &str) -> TaskItem {
    store.create_task(lane(store, project, TaskStatus::Todo), title.into(), false).unwrap()
}

pub fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_else(|| panic!("not text: {value}"))
}
