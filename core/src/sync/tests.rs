//! Each rule of `docs/architecture/SYNC.md`, and in `converge` all of them at once with random edits.

mod converge;
mod rules;

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use rusqlite::types::Value as Sql;
use serde_json::{Value, json};

use super::*;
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
