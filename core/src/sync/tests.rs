//! Each rule of `docs/architecture/SYNC.md`, and in `converge` all of them at once with random edits.

mod converge;
mod rules;

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use rusqlite::types::Value as Sql;
use serde_json::{Value, json};

use super::*;
use crate::db;
use crate::model::{Lane, Project, TaskItem, TaskStatus};
use crate::store::IN_MEMORY;

/// A member of the workspace with grants, as the server's `Access` decides about one.
#[derive(Clone)]
struct User {
    handle: String,
    role: SyncRole,
    grants: BTreeMap<String, Option<SyncRole>>,
}

impl User {
    fn new(handle: &str, role: SyncRole) -> Self {
        Self { handle: handle.into(), role, grants: BTreeMap::new() }
    }

    fn sees(&self, project: &str) -> bool {
        self.role_in(project).is_some()
    }
}

impl Permits for User {
    fn role_in(&self, project_id: &str) -> Option<SyncRole> {
        if self.role >= SyncRole::Admin {
            return Some(self.role);
        }
        match self.grants.get(project_id) {
            None => Some(self.role),
            Some(grant) => grant.map(|grant| grant.min(self.role)),
        }
    }

    fn role(&self) -> SyncRole {
        self.role
    }

    fn handle(&self) -> &str {
        &self.handle
    }
}

/// The server's store, with the revision the server crate would keep.
struct Server {
    store: Arc<ProjectStore>,
    revision: Cell<u64>,
}

impl Server {
    fn new() -> Self {
        let store = ProjectStore::open_hosted(IN_MEMORY.into()).unwrap();
        store.set_actor("browser");
        Self { store, revision: Cell::new(1) }
    }

    fn answer(&self, request: &SyncRequest, who: &User) -> Result<SyncAnswer, SyncError> {
        let before = self.store.rows_written();
        // As it crosses the network.
        let request = serde_json::from_str(&serde_json::to_string(request).unwrap()).unwrap();
        let mut answer = self.store.sync_answer(&request, who)?;
        assert!(!request.lines.is_empty() || self.store.rows_written() == before, "a request without lines wrote");
        self.revision.set(self.revision.get() + 1);
        answer.revision = self.revision.get();
        Ok(serde_json::from_str(&serde_json::to_string(&answer).unwrap()).unwrap())
    }

    fn project(&self, id: &str, who: &User) -> Result<ProjectState, SyncError> {
        let mut state = self.store.sync_project(id, who)?;
        state.revision = self.revision.get();
        Ok(serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap())
    }
}

struct Client {
    store: Arc<ProjectStore>,
    user: User,
    /// Digests that differed from the server's.
    mismatches: usize,
    conflicts: usize,
}

impl Client {
    fn new(user: User) -> Self {
        let store = ProjectStore::open(IN_MEMORY.into()).unwrap();
        store.sync_bind(NewBinding { pushed: 0, ..binding_for(&user) }).unwrap();
        Self { store, user, mismatches: 0, conflicts: 0 }
    }

    /// Asks once with at most `limit` lines and takes the answer, loading what is missing.
    fn step(&mut self, server: &Server, limit: usize) -> Taken {
        let asked = self.store.sync_request(limit).unwrap();
        let answer = match server.answer(&asked.request, &self.user) {
            Ok(answer) => answer,
            Err(SyncError::DeviceConflict) => {
                self.conflicts += 1;
                self.store.sync_new_device().unwrap();
                return Taken { dropped: true, ..Taken::default() };
            }
            Err(error) => panic!("{error}"),
        };
        self.take(server, &asked, &answer)
    }

    fn take(&mut self, server: &Server, asked: &Outgoing, answer: &SyncAnswer) -> Taken {
        let taken = self.store.sync_take(asked, answer).unwrap_or_else(|error| {
            let ours = view(&self.store, &self.user, "number").into_iter().collect::<Vec<_>>().join("\n");
            panic!("{error}\nasked {asked:#?}\nanswer {answer:#?}\nhere {ours}")
        });
        self.mismatches += taken.mismatched.len();
        if !taken.mismatched.is_empty() && std::env::var("SYNC_TRACE").is_ok() {
            eprintln!("{} differs in {:?}", self.user.handle, taken.mismatched);
            let (theirs, ours) = (view(&server.store, &self.user, "seq"), view(&self.store, &self.user, "number"));
            eprintln!("server only {:#?}", theirs.difference(&ours).collect::<Vec<_>>());
            eprintln!("here only {:#?}", ours.difference(&theirs).collect::<Vec<_>>());
            eprintln!("asked {:#?}\nchanges {:#?}", asked, answer.changes);
        }
        for project in &taken.missing {
            if let Ok(state) = server.project(project, &self.user) {
                self.mismatches += self.store.sync_take_project(&state).unwrap().mismatched.len();
            }
        }
        taken
    }

    /// Syncs until nothing waits on either side.
    fn sync(&mut self, server: &Server) {
        for _ in 0..500 {
            let taken = self.step(server, MAX_LINES);
            if !taken.dropped && taken.pending == 0 && taken.missing.is_empty() && taken.mismatched.is_empty() {
                return;
            }
        }
        panic!("sync doesn't come to an end");
    }

    fn refused(&self) -> Vec<String> {
        self.store.sync_refused().unwrap().into_iter().map(|refused| refused.reason).collect()
    }
}

fn binding_for(user: &User) -> NewBinding {
    NewBinding { server: "https://example".into(), workspace: "w".into(), user: user.handle.clone(), pushed: 0 }
}

fn lane(store: &ProjectStore, project: &Project, status: TaskStatus) -> Lane {
    store.lanes(project.id.clone()).unwrap().into_iter().find(|lane| lane.status == status).unwrap()
}

fn task(store: &ProjectStore, project: &Project, title: &str) -> TaskItem {
    store.create_task(lane(store, project, TaskStatus::Todo).id, title.into(), false).unwrap()
}

fn select(store: &ProjectStore, sql: &str) -> Vec<Vec<Value>> {
    let connection = store.tests_connection();
    let mut statement = connection.prepare(sql).unwrap();
    let columns = statement.column_count();
    statement
        .query_map([], |row| {
            (0..columns)
                .map(|index| {
                    Ok(match row.get::<_, Sql>(index)? {
                        Sql::Integer(number) => json!(number),
                        Sql::Text(text) => json!(text),
                        Sql::Null => Value::Null,
                        other => json!(format!("{other:?}")),
                    })
                })
                .collect()
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// Everything a user can see in a store, read straight from its tables rather than through the code
/// under test: one line of text for each row, order and History entry. `number` is the column that has
/// an entry's number on the server.
fn view(store: &ProjectStore, user: &User, number: &str) -> BTreeSet<String> {
    let mut lines = BTreeSet::new();
    let sees = |project: &Value| project.as_str().is_some_and(|project| user.sees(project));
    let projects = select(store, "SELECT id FROM project ORDER BY sort_order, created_at");
    let projects: Vec<Value> = projects.into_iter().map(|mut row| row.remove(0)).filter(|id| sees(id)).collect();
    lines.insert(format!("order of projects {projects:?}"));

    // The first column is the project, the second a second project the row names, if any.
    for (what, sql) in [
        ("project", "SELECT id, NULL, name, notes, archived, created_at, key, icon, color, theme_colors, theme_mode, theme_intensity, theme_grain FROM project"),
        ("lane", "SELECT project_id, NULL, id, name, status FROM lane"),
        ("label", "SELECT project_id, NULL, id, name, color, sort_order FROM label"),
        ("cycle", "SELECT project_id, NULL, id, name, start_date, end_date, sort_order FROM cycle"),
        ("module", "SELECT project_id, NULL, id, name, description, sort_order FROM module"),
        ("task", "SELECT project_id, NULL, id, lane_id, number, title, notes, status, priority, due_date, created_at, completed_at,
                  kind, cycle_id, module_id, archived_at, commit_id, commit_date FROM task"),
        ("task label", "SELECT project_id, NULL, task_id, label_id FROM task_label JOIN task ON task.id = task_id"),
        ("claim", "SELECT project_id, NULL, id, agent, agent_session FROM task WHERE agent_session IN ('working', 'blocked')"),
        ("pin", "SELECT project_id, NULL, id, task_id, cycle_id, module_id FROM pin"),
        ("link", "SELECT a.project_id, b.project_id, l.* FROM item_link l JOIN task a ON a.id = source_item LEFT JOIN task b ON b.id = target_item"),
        ("outside", "SELECT project_id, NULL, o.* FROM outside_link o JOIN task ON task.id = task_id"),
    ] {
        for row in select(store, sql) {
            if sees(&row[0]) && (row[1].is_null() || sees(&row[1])) {
                lines.insert(format!("{what} {row:?}"));
            }
        }
    }
    for (what, sql) in [
        ("lanes", "SELECT project_id, project_id, id FROM lane ORDER BY project_id, sort_order"),
        ("tasks", "SELECT project_id, lane_id, id FROM task ORDER BY lane_id, sort_order, rowid"),
        ("pins", "SELECT project_id, project_id, id FROM pin ORDER BY project_id, sort_order, id"),
    ] {
        let mut orders: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for row in select(store, sql).into_iter().filter(|row| sees(&row[0])) {
            orders.entry(row[1].to_string()).or_default().push(row[2].clone());
        }
        lines.extend(orders.into_iter().map(|(container, ids)| format!("order of {what} in {container}: {ids:?}")));
    }

    let shown = |target: &Value| target == "" || projects.contains(target);
    let columns = "at, field, old_value, new_value, actor, device, clock, origin, outcome, old_raw, new_raw, reason";
    let mut place: BTreeMap<String, usize> = BTreeMap::new();
    for row in select(
        store,
        &format!(
            "SELECT project_id, target_project, c.{number}, task_id, {columns} FROM task_change c JOIN task ON task.id = task_id
             ORDER BY c.{number}"
        ),
    ) {
        if sees(&row[0]) && shown(&row[1]) {
            let place = place.entry(row[3].to_string()).or_default();
            *place += 1;
            lines.insert(format!("history {place} {row:?}"));
        }
    }
    let sql = format!("SELECT project_id, target_project, {number}, entity, entity_id, {columns} FROM entity_change");
    for row in select(store, &sql) {
        if projects.contains(&row[0]) && shown(&row[1]) {
            lines.insert(format!("item history {row:?}"));
        }
    }
    lines
}

/// The two stores hold the same, as far as the client's user can see.
fn assert_same(server: &Server, client: &Client, when: &str) {
    let theirs = view(&server.store, &client.user, "seq");
    let ours = view(&client.store, &client.user, "number");
    if theirs != ours {
        let only = |a: &BTreeSet<String>, b: &BTreeSet<String>| {
            a.difference(b).take(12).cloned().collect::<Vec<_>>().join("\n  ")
        };
        panic!(
            "{when}: {} differs from the server\n only on the server:\n  {}\n only here:\n  {}",
            client.user.handle,
            only(&theirs, &ours),
            only(&ours, &theirs)
        );
    }
    // Nothing of a project the user can't see is left here, by any name.
    let all = select(&client.store, "SELECT id FROM project");
    assert!(all.iter().all(|row| client.user.sees(row[0].as_str().unwrap())), "{when}: a hidden project is here");
}

/// How long an edit takes in a project of 5,000 items with History. Not a check, so it only runs when
/// asked: `cargo test --release -p openboard-core --lib sync::tests::speed -- --ignored --nocapture`.
#[test]
#[ignore = "measures; run it in release"]
fn speed() {
    let server = Server::new();
    let project = server.store.create_project("Big".into()).unwrap();
    let lanes = server.store.lanes(project.id.clone()).unwrap();
    let started = std::time::Instant::now();
    let tasks: Vec<TaskItem> = (0..5000)
        .map(|index| {
            let name = format!("Item {index}");
            server.store.create_task(lanes[index % lanes.len()].id.clone(), name, false).unwrap()
        })
        .collect();
    for task in &tasks {
        let edited = TaskItem {
            notes: "Some notes about what to do here. ".repeat(8),
            title: format!("{} edited", task.title),
            ..task.clone()
        };
        server.store.update_task(edited).unwrap();
    }
    eprintln!(
        "5000 items with {} History entries made in {:?}",
        select(&server.store, "SELECT COUNT(*) FROM task_change")[0][0],
        started.elapsed()
    );
    let mut client = Client::new(User::new("ann", SyncRole::Member));
    let started = std::time::Instant::now();
    client.sync(&server);
    eprintln!("first load, with JSON both ways: {:?}", started.elapsed());

    let (mut answers, mut takes) = (Vec::new(), Vec::new());
    for index in 0..41 {
        let store = if index % 2 == 0 { &server.store } else { &client.store };
        let task = store.task(tasks[index * 100].id.clone()).unwrap().unwrap();
        store.update_task(TaskItem { title: format!("Again {index}"), ..task }).unwrap();
        let asked = client.store.sync_request(MAX_LINES).unwrap();
        let started = std::time::Instant::now();
        let answer = server.store.sync_answer(&asked.request, &client.user).unwrap();
        answers.push(started.elapsed());
        let started = std::time::Instant::now();
        assert!(client.store.sync_take(&asked, &answer).unwrap().mismatched.is_empty());
        takes.push(started.elapsed());
    }
    for (what, mut times) in [("sync_answer", answers), ("sync_take", takes)] {
        times.sort();
        eprintln!(
            "{what} for one edited item: median {:?}, slowest {:?}",
            times[times.len() / 2],
            times[times.len() - 1]
        );
    }
    let started = std::time::Instant::now();
    let connection = client.store.tests_connection();
    let digest = digest::digest(&connection, &project.id, &|_| true, &[]).unwrap();
    eprintln!("of which a digest: {:?} ({} characters)", started.elapsed(), digest.len());
    drop(connection);
    assert_same(&server, &client, "at the end");
}

/// How long a take is with many edits waiting, and how that grows. Run like `speed`.
#[test]
#[ignore = "measures; run it in release"]
fn speed_with_edits_waiting() {
    for (items, waiting, big) in [(1000, 250, 0), (1000, 1000, 0), (1000, 4000, 0), (4000, 4000, 0), (1000, 1000, 2)] {
        let server = Server::new();
        let project = server.store.create_project("Big".into()).unwrap();
        let lanes = server.store.lanes(project.id.clone()).unwrap();
        let tasks: Vec<TaskItem> = (0..items)
            .map(|index| server.store.create_task(lanes[index % 4].id.clone(), format!("{index}"), false).unwrap())
            .collect();
        let mut client = Client::new(User::new("ann", SyncRole::Member));
        client.sync(&server);
        for index in 0..waiting {
            let task = client.store.task(tasks[index % items].id.clone()).unwrap().unwrap();
            client.store.update_task(TaskItem { title: format!("Edit {index}"), ..task }).unwrap();
        }
        for task in tasks.iter().take(big) {
            let task = client.store.task(task.id.clone()).unwrap().unwrap();
            client.store.update_task(TaskItem { notes: "n".repeat(10_000_000), ..task }).unwrap();
        }
        let (mut asks, mut takes) = (Vec::new(), Vec::new());
        for index in 0..5 {
            let other = &tasks[items - 1 - index];
            server.store.update_task(TaskItem { title: "There".into(), ..other.clone() }).unwrap();
            let started = std::time::Instant::now();
            let asked = client.store.sync_request(1).unwrap();
            asks.push(started.elapsed());
            let answer = server.store.sync_answer(&asked.request, &client.user).unwrap();
            let started = std::time::Instant::now();
            client.store.sync_take(&asked, &answer).unwrap();
            takes.push(started.elapsed());
        }
        asks.sort();
        takes.sort();
        eprintln!(
            "{items} items, {waiting} edits and {big} notes of 10 MB waiting: ask {:?}, take {:?}",
            asks[2], takes[2]
        );
    }
}

/// A big workspace joined project by project, a month of changes, an import and long orders. Run like
/// `speed`.
#[test]
#[ignore = "measures; run it in release"]
fn speed_of_a_big_workspace() {
    let timed = |what: &str, started: std::time::Instant| eprintln!("{what}: {:?}", started.elapsed());
    let server = Server::new();
    let source = big_store();
    let file = source.export_json().unwrap();
    let started = std::time::Instant::now();
    server.store.import_json(file.clone(), crate::transfer::ImportMode::Merge).unwrap();
    timed("20,000 items in 200 projects, imported on the server", started);
    let tasks: Vec<TaskItem> = server
        .store
        .projects(true)
        .unwrap()
        .into_iter()
        .flat_map(|project| server.store.tasks(project.id).unwrap())
        .collect();
    let edit = |round: usize| {
        for task in &tasks {
            let notes = format!("Round {round}. {}", "Some notes. ".repeat(10));
            let title = format!("{} in {round}", task.title);
            server.store.update_task(TaskItem { notes, title, ..task.clone() }).unwrap();
        }
    };
    edit(1);
    let client = Client::new(User::new("ann", SyncRole::Member));
    let asked = client.store.sync_request(1).unwrap();
    let answer = server.store.sync_answer(&asked.request, &client.user).unwrap();
    client.store.sync_take(&asked, &answer).unwrap();
    let (mut held, mut longest, mut taking) =
        (std::time::Duration::ZERO, std::time::Duration::ZERO, std::time::Duration::ZERO);
    for project in &answer.missing {
        let started = std::time::Instant::now();
        let state = server.store.sync_project(project, &client.user).unwrap();
        held += started.elapsed();
        longest = longest.max(started.elapsed());
        let started = std::time::Instant::now();
        client.store.sync_take_project(&state).unwrap();
        taking += started.elapsed();
    }
    eprintln!("joined: the server was held {held:?}, at most {longest:?} at a time; the client took {taking:?}");
    edit(2);
    let asked = client.store.sync_request(1).unwrap();
    let started = std::time::Instant::now();
    let answer = server.store.sync_answer(&asked.request, &client.user).unwrap();
    timed("the answer when every item has changed", started);
    let started = std::time::Instant::now();
    client.store.sync_take(&asked, &answer).unwrap();
    timed("taking it", started);

    let project = server.store.projects(true).unwrap().remove(0);
    let lane = lane(&server.store, &project, TaskStatus::Todo);
    let ids: Vec<String> = {
        let connection = server.store.tests_connection();
        connection.execute_batch("BEGIN").unwrap();
        let ids = (0..20_000)
            .map(|index| {
                let task = TaskItem {
                    id: format!("long-{index}"),
                    project_id: project.id.clone(),
                    lane_id: lane.id.clone(),
                    number: 1000 + index,
                    sort_order: index,
                    ..tasks[0].clone()
                };
                db::write_task(&connection, &task).unwrap();
                task.id
            })
            .collect();
        connection.execute_batch("COMMIT").unwrap();
        ids
    };
    let device = "0123456789abcdef";
    let line = |seq: i64, new: Value| {
        let clock = crate::clock::Clock { wall: db::now_millis() + 1000 * seq, counter: 0, device: device.into() };
        json!({"id": format!("{device}:{seq}"), "clock": clock.to_string(), "at": 1, "device": device, "actor": "",
            "entity": "lane", "entity_id": lane.id, "op": "order", "field": "tasks", "old": null, "new": new})
    };
    let again = vec![ids[19_999].clone(); 400_000];
    for (what, seq, order) in [("an order of 20,000 items", 1, ids), ("one id 400,000 times", 2, again)] {
        let request = SyncRequest {
            device: device.into(),
            core: CORE_VERSION,
            cursor: None,
            have: vec![],
            lines: vec![line(seq, json!(order))],
        };
        let started = std::time::Instant::now();
        server.store.sync_answer(&request, &client.user).unwrap();
        timed(what, started);
    }
}

/// A workspace of 20,000 items that joins a server, sent 500 lines at a time. Run like `speed`.
#[test]
#[ignore = "measures; run it in release"]
fn speed_of_sharing_a_big_workspace() {
    let source = big_store();
    let file = source.export_json().unwrap();
    let shared = Client::new(User::new("ben", SyncRole::Member));
    let other = Server::new();
    shared.store.import_json(file, crate::transfer::ImportMode::Merge).unwrap();
    let waiting = shared.store.sync_pending().unwrap();
    let zero = std::time::Duration::ZERO;
    let (mut asks, mut answers, mut takes, mut loads, mut loaded) = (zero, zero, zero, zero, 0);
    for _ in 0..12 {
        let at = std::time::Instant::now();
        let asked = shared.store.sync_request(MAX_LINES).unwrap();
        asks += at.elapsed();
        let at = std::time::Instant::now();
        let answer = other.store.sync_answer(&asked.request, &shared.user).unwrap();
        answers += at.elapsed();
        let at = std::time::Instant::now();
        let taken = shared.store.sync_take(&asked, &answer).unwrap();
        takes += at.elapsed();
        for project in &taken.missing {
            let state = other.store.sync_project(project, &shared.user).unwrap();
            let at = std::time::Instant::now();
            shared.store.sync_take_project(&state).unwrap();
            loads += at.elapsed();
            loaded += 1;
        }
    }
    eprintln!(
        "12 requests of {waiting} waiting lines: ask {asks:?}, answer {answers:?}, take {takes:?}, {loaded} projects {loads:?}"
    );
}

fn big_store() -> std::sync::Arc<ProjectStore> {
    let source = ProjectStore::open(IN_MEMORY.into()).unwrap();
    for index in 0..200 {
        let project = source.create_project(format!("Project {index}")).unwrap();
        let lanes = source.lanes(project.id).unwrap();
        for at in 0..100 {
            source.create_task(lanes[at % 4].id.clone(), format!("Item {at}"), false).unwrap();
        }
    }
    source
}
