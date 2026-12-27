//! One test for each rule of the contract, by its section.

use super::*;
use crate::model::{AgentSession, LinkKind, Module, PinKind};
use crate::transfer::ImportMode;

const HANDLES: [&str; 3] = ["ann", "ben", "cat"];

/// A server with one project ("Web") and a synced client for each of the roles.
fn team<const N: usize>(roles: [SyncRole; N]) -> (Server, Project, [Client; N]) {
    let server = Server::new();
    let project = server.store.create_project("Web".into()).unwrap();
    let mut index = 0;
    let clients = roles.map(|role| {
        let mut client = Client::new(User::new(HANDLES[index], role));
        client.sync(&server);
        index += 1;
        client
    });
    (server, project, clients)
}

fn hide(client: &mut Client, project: &Project) {
    client.user.grants.insert(project.id.clone(), None);
}

/// Sends everything that waits as one request and returns it with the answer, taking nothing.
fn send(client: &Client, server: &Server) -> (Outgoing, SyncAnswer) {
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    let answer = server.answer(&asked.request, &client.user).unwrap();
    (asked, answer)
}

/// What the server says to one line made up by hand.
fn say(server: &Server, client: &Client, line: &Value) -> LineResult {
    let request = SyncRequest { lines: vec![line.clone()], ..client.store.sync_request(1).unwrap().request };
    server.answer(&request, &client.user).unwrap().results.remove(0)
}

/// A line of the client's device that its store doesn't have, newer than all it knows.
fn made_up(client: &Client, seq: i64, entity: &str, id: &str, op: &str, field: &str, new: Value) -> Value {
    let device = client.store.device().unwrap();
    let clock =
        crate::clock::Clock { wall: crate::db::now_millis() + 1000, counter: seq as u32, device: device.clone() };
    json!({
        "id": format!("{device}:{seq}"), "clock": clock.to_string(), "at": 1, "device": device, "actor": "",
        "entity": entity, "entity_id": id, "project_id": "", "op": op, "field": field, "old": null, "new": new,
    })
}

fn title(store: &ProjectStore, id: &str) -> String {
    store.task(id.into()).unwrap().unwrap().title
}

fn retitle(store: &ProjectStore, id: &str, title: &str) {
    let task = store.task(id.into()).unwrap().unwrap();
    store.update_task(TaskItem { title: title.into(), ..task }).unwrap();
}

fn message<T: std::fmt::Debug>(result: Result<T, CoreError>) -> String {
    result.unwrap_err().to_string()
}

fn count(store: &ProjectStore, sql: &str) -> i64 {
    select(store, sql)[0][0].as_i64().unwrap()
}

// MARK: What the server does with a line

#[test]
fn a_line_of_another_device_or_without_a_form_is_refused_alone() {
    let (server, project, [client]) = team([SyncRole::Member]);
    let item = task(&client.store, &project, "Made here");
    let good = client.store.sync_request(MAX_LINES).unwrap().request;
    let mut other = made_up(&client, 90, "task", &item.id, "set", "title", json!("x"));
    other["device"] = json!("0123456789abcdef");
    other["clock"] = json!("1798316471199-0001-0123456789abcdef");
    let mut borrowed_id = made_up(&client, 91, "task", &item.id, "set", "title", json!("x"));
    borrowed_id["id"] = json!("0123456789abcdef:7");
    let lines = [vec![json!({"id": "nothing"}), json!(3), other, borrowed_id], good.lines.clone()].concat();
    let results = server.answer(&SyncRequest { lines, ..good }, &client.user).unwrap().results;
    assert!(results[..4].iter().all(|result| result.outcome == LineOutcome::Refused && result.reason.is_some()));
    assert!(results[4..].iter().all(|result| result.outcome == LineOutcome::Applied), "{results:?}");
    assert_eq!(title(&server.store, &item.id), "Made here");
}

#[test]
fn a_request_has_a_limit_and_a_device_id() {
    let (server, _, [client]) = team([SyncRole::Member]);
    let empty = client.store.sync_request(MAX_LINES).unwrap().request;
    let many = SyncRequest { lines: vec![json!({}); MAX_LINES + 1], ..empty.clone() };
    assert!(matches!(server.answer(&many, &client.user), Err(SyncError::Core(CoreError::InvalidInput { .. }))));
    let nobody = SyncRequest { device: "me".into(), ..empty };
    assert!(matches!(server.answer(&nobody, &client.user), Err(SyncError::Core(CoreError::InvalidInput { .. }))));
}

#[test]
fn a_line_sent_twice_is_known() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&client.store, &project, "Once");
    let (_, first) = send(&client, &server);
    assert!(first.results.iter().all(|result| result.outcome == LineOutcome::Applied));
    let feed = count(&server.store, "SELECT COUNT(*) FROM change_feed");
    // The answer was lost, so the client asks again.
    let (asked, second) = send(&client, &server);
    assert!(second.results.iter().all(|result| result.outcome == LineOutcome::Known));
    assert_eq!(count(&server.store, "SELECT COUNT(*) FROM change_feed"), feed);
    client.take(&server, &asked, &second);
    assert_eq!(client.store.sync_pending().unwrap(), 0);
    assert_eq!(title(&server.store, &item.id), "Once");
    assert_same(&server, &client, "after the second answer");
}

#[test]
fn a_restored_replica_conflicts_and_takes_a_new_device_id() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let folder = std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let copy = folder.join("copy.sqlite").to_string_lossy().into_owned();
    client.store.tests_connection().execute("VACUUM INTO ?1", [&copy]).unwrap();
    let first = task(&client.store, &project, "Before");
    client.sync(&server);

    client.store = ProjectStore::open(copy).unwrap();
    let again = task(&client.store, &project, "After");
    let before = count(&server.store, "SELECT COUNT(*) FROM change_feed");
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    assert!(matches!(server.answer(&asked.request, &client.user), Err(SyncError::DeviceConflict)));
    assert_eq!(count(&server.store, "SELECT COUNT(*) FROM change_feed"), before, "nothing was applied");

    let old = client.store.device().unwrap();
    client.store.sync_new_device().unwrap();
    let new = client.store.device().unwrap();
    assert_ne!(old, new);
    let lines = client.store.sync_request(MAX_LINES).unwrap().request.lines;
    assert_eq!(lines.len(), asked.request.lines.len());
    for line in &lines {
        assert_eq!(line["device"], json!(new));
        assert!(line["clock"].as_str().unwrap().ends_with(&new) && line["id"].as_str().unwrap().starts_with(&new));
    }
    client.sync(&server);
    assert_eq!(title(&server.store, &first.id), "Before");
    assert_eq!(title(&server.store, &again.id), "After");
    assert_same(&server, &client, "with a new device id");
    drop(client);
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn a_viewer_changes_nothing_and_reads_why() {
    let (server, project, [mut client]) = team([SyncRole::Viewer]);
    let item = task(&server.store, &project, "Theirs");
    client.sync(&server);
    retitle(&client.store, &item.id, "Mine");
    client.store.move_project(project.id.clone(), 0).unwrap();
    client.sync(&server);
    assert_eq!(title(&server.store, &item.id), "Theirs");
    assert_eq!(title(&client.store, &item.id), "Theirs");
    let refused = client.store.sync_refused().unwrap();
    assert_eq!(refused.len(), 1);
    assert_eq!(
        (refused[0].title.as_str(), refused[0].field.as_str(), refused[0].value.as_str()),
        ("Mine", "title", "Mine")
    );
    assert_eq!(refused[0].reason, "You can look at this project, but not change it.");
    assert_eq!(count(&server.store, "SELECT COUNT(*) FROM task_change WHERE new_value = 'Mine'"), 0);
    let create = made_up(&client, 90, "project", "p", "create", "", json!({"id": "p", "name": "New", "key": "NEW"}));
    assert_eq!(say(&server, &client, &create).outcome, LineOutcome::Refused);
    let order = made_up(&client, 91, "project", "", "order", "projects", json!([project.id]));
    assert_eq!(say(&server, &client, &order).outcome, LineOutcome::Refused);
    assert_same(&server, &client, "after the refusal");
}

#[test]
fn only_an_admin_deletes_a_project() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Admin, SyncRole::Member]);
    task(&server.store, &project, "Kept");
    ann.sync(&server);
    ben.sync(&server);
    ben.store.delete_project(project.id.clone()).unwrap();
    // It comes back whole, with what went with it.
    ben.sync(&server);
    assert_eq!(ben.refused(), ["Only an admin can delete a project."]);
    assert_same(&server, &ben, "after the refused delete");
    ann.store.delete_project(project.id.clone()).unwrap();
    ann.sync(&server);
    assert!(server.store.projects(true).unwrap().is_empty());
    ben.sync(&server);
    assert!(ben.store.projects(true).unwrap().is_empty());
    assert_same(&server, &ben, "after the delete");
    assert_eq!(ben.mismatches, 0);
}

/// Every kind of line about something hidden answers exactly as if it had never existed.
#[test]
fn a_hidden_item_answers_like_none() {
    let (server, open, [mut client]) = team([SyncRole::Member]);
    let secret = server.store.create_project("Secret plans".into()).unwrap();
    hide(&mut client, &secret);
    client.sync(&server);
    let s = &server.store;
    let hidden = task(s, &secret, "Hidden");
    let other = task(s, &secret, "Other");
    let label = s.create_label(secret.id.clone(), "Hush".into(), "red".into()).unwrap();
    let module = s.create_module(secret.id.clone(), "Hush".into(), String::new()).unwrap();
    let link = s.create_item_link(hidden.id.clone(), LinkKind::Blocks, Some(other.id.clone()), None).unwrap();
    let pin = s.pin_item(PinKind::Task, hidden.id.clone()).unwrap();
    let outside = s.connect_task(hidden.id.clone(), "github".into(), "o/r#1".into(), String::new()).unwrap();
    let hidden_lane = lane(s, &secret, TaskStatus::Todo);
    let mine = task(s, &open, "Mine");
    client.sync(&server);

    let mut seq = 100;
    let mut ask = |entity: &str, id: &str, op: &str, field: &str, new: Value| {
        seq += 1;
        let answer = {
            let line = made_up(&client, seq, entity, id, op, field, new);
            let request = SyncRequest { lines: vec![line], ..client.store.sync_request(1).unwrap().request };
            server.answer(&request, &client.user).unwrap()
        };
        let text = serde_json::to_string(&answer).unwrap();
        let rest = text.replace(id, "ID");
        for secret in ["Secret", "Hush", "Hidden", secret.id.as_str(), hidden.id.as_str(), other.id.as_str(), "SECRE"] {
            assert!(!rest.contains(secret), "{entity} {op} {field} tells of {secret}: {rest}");
        }
        let rows: BTreeMap<_, _> =
            answer.changes.rows.iter().map(|(entity, rows)| (entity.clone(), rows.len())).collect();
        let gone: Vec<_> =
            answer.changes.gone.iter().map(|gone| (gone.entity.clone(), gone.project_id.clone())).collect();
        (answer.results[0].outcome, answer.results[0].reason.clone(), rows, gone, answer.missing)
    };
    for (entity, id) in [
        ("task", &hidden.id),
        ("project", &secret.id),
        ("lane", &hidden_lane.id),
        ("label", &label.id),
        ("module", &module.id),
        ("link", &link.id),
        ("pin", &pin.id),
        ("outside", &outside.id),
    ] {
        for (op, field, new) in [
            ("set", "name", json!("x")),
            ("delete", "", Value::Null),
            ("archive", "", Value::Null),
            ("order", "tasks", json!([])),
            ("order", "lanes", json!([])),
        ] {
            assert_eq!(ask(entity, id, op, field, new.clone()), ask(entity, "none", op, field, new), "{entity} {op}");
        }
    }
    // What a line names can be hidden as well.
    for (field, id) in
        [("module_id", json!(module.id)), ("label_ids", json!([label.id])), ("lane_id", json!(hidden_lane.id))]
    {
        let none = if field == "label_ids" { json!(["none"]) } else { json!("none") };
        assert_eq!(ask("task", &mine.id, "set", field, id), ask("task", &mine.id, "set", field, none), "{field}");
    }
    let to = |target: &str| json!({"id": "l", "source_item": mine.id, "target_item": target, "target_ref": null, "kind": "blocks", "created_at": 1});
    let refused = ask("link", "l", "create", "", to(&hidden.id));
    assert_eq!(refused.1.as_deref(), Some("That link can't be added."));
    assert_eq!(refused, ask("link", "l", "create", "", to("none")));
    let lane_in =
        |project: &str| json!({"id": "n", "project_id": project, "name": "x", "status": "todo", "sort_order": 1});
    assert_eq!(ask("lane", "n", "create", "", lane_in(&secret.id)), ask("lane", "n", "create", "", lane_in("none")));

    // An id that a hidden item has is refused without a word of why, and the item stays as it was.
    let theirs = json!({"id": hidden.id, "project_id": open.id, "lane_id": lane(s, &open, TaskStatus::Todo).id, "title": "Taken"});
    let answer = ask("task", &hidden.id, "create", "", theirs);
    assert_eq!(answer.1.as_deref(), Some("That work item can't be added."));
    assert_eq!(title(s, &hidden.id), "Hidden");
    assert!(client.store.sync_take_project(&s.sync_project(&open.id, &client.user).unwrap()).is_ok());
    assert!(matches!(s.sync_project(&secret.id, &client.user), Err(SyncError::Core(CoreError::NotFound { .. }))));
    assert!(matches!(s.sync_project("none", &client.user), Err(SyncError::Core(CoreError::NotFound { .. }))));
}

#[test]
fn an_outside_item_of_a_hidden_project_refuses_without_naming_it() {
    let (server, open, [mut client]) = team([SyncRole::Member]);
    let secret = server.store.create_project("Secret".into()).unwrap();
    hide(&mut client, &secret);
    let hidden = task(&server.store, &secret, "Hidden");
    server.store.connect_task(hidden.id, "github".into(), "o/r#1".into(), String::new()).unwrap();
    let mine = task(&server.store, &open, "Mine");
    client.sync(&server);
    client.store.connect_task(mine.id.clone(), "github".into(), "o/r#1".into(), String::new()).unwrap();
    client.sync(&server);
    assert_eq!(client.refused(), ["That link can't be added."]);
    assert_same(&server, &client, "after the refusal");
}

#[test]
fn links_history_and_orders_leave_hidden_projects_out() {
    let (server, open, [mut ann, mut ben]) = team([SyncRole::Admin, SyncRole::Member]);
    let secret = server.store.create_project("Secret".into()).unwrap();
    hide(&mut ben, &secret);
    let mine = task(&server.store, &open, "Mine");
    let hidden = task(&server.store, &secret, "Hidden");
    let link = server.store.create_item_link(mine.id.clone(), LinkKind::Blocks, Some(hidden.id.clone()), None).unwrap();
    for _ in 0..2 {
        ann.sync(&server);
        ben.sync(&server);
        let there = |client: &Client| {
            let connection = client.store.tests_connection();
            let mut found = Vec::new();
            for table in ["task_change", "entity_change", "change_feed", "item_link", "project"] {
                let mut statement = connection.prepare(&format!("SELECT * FROM {table}")).unwrap();
                let columns = statement.column_count();
                let mut rows = statement.query([]).unwrap();
                while let Some(row) = rows.next().unwrap() {
                    let text =
                        (0..columns).map(|i| format!("{:?} ", row.get::<_, Sql>(i).unwrap())).collect::<String>();
                    if [&secret.id, &hidden.id, &link.id, "SECRE-", &secret.key].iter().any(|word| text.contains(*word))
                    {
                        found.push(format!("{table}: {text}"));
                    }
                }
            }
            found
        };
        assert!(!there(&ann).is_empty());
        assert_eq!(there(&ben), Vec::<String>::new());
        assert_same(&server, &ben, "with a hidden project");
        // And the same once the link is gone.
        let _ = server.store.delete_item_link(link.id.clone());
    }
}

#[test]
fn hidden_projects_keep_their_places_in_a_new_order() {
    let (server, web, [mut client]) = team([SyncRole::Member]);
    let make = |name: &str| server.store.create_project(name.into()).unwrap();
    let (secret, api, docs) = (make("Secret"), make("Api"), make("Docs"));
    hide(&mut client, &secret);
    client.sync(&server);
    client.store.move_project(docs.id.clone(), 0).unwrap();
    client.sync(&server);
    let order: Vec<String> = server.store.projects(true).unwrap().into_iter().map(|project| project.id).collect();
    assert_eq!(order, [docs.id, secret.id, web.id, api.id]);
    assert_same(&server, &client, "with a new order");
}

#[test]
fn history_names_the_user_and_the_agent() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&client.store, &project, "Item");
    client.store.set_actor("claude");
    client.store.set_task_status(item.id.clone(), TaskStatus::Done).unwrap();
    client.store.set_actor("ann");
    retitle(&client.store, &item.id, "Renamed");
    client.sync(&server);
    for store in [&server.store, &client.store] {
        let actors: Vec<(String, String)> =
            store.task_history(item.id.clone()).unwrap().into_iter().map(|entry| (entry.field, entry.actor)).collect();
        let by = |field: &str| actors.iter().find(|(of, _)| of == field).unwrap().1.clone();
        assert_eq!((by("created"), by("status"), by("title")), ("ann".into(), "ann/claude".into(), "ann".into()));
    }
    // Nobody can sign as someone else.
    let mut line = made_up(&client, 90, "task", &item.id, "set", "title", json!("Forged"));
    line["actor"] = json!("ben");
    say(&server, &client, &line);
    let last = select(&server.store, "SELECT actor FROM change_feed ORDER BY seq DESC LIMIT 1");
    assert_eq!(last[0][0], json!("ann/ben"));
}

#[test]
fn the_newest_edit_of_a_field_wins_and_other_fields_merge() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    ann.sync(&server);
    ben.sync(&server);
    retitle(&ann.store, &item.id, "Ann's, older");
    let theirs = ben.store.task(item.id.clone()).unwrap().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    ben.store.update_task(TaskItem { title: "Ben's".into(), notes: "Notes".into(), ..theirs }).unwrap();
    ben.sync(&server);
    let (asked, answer) = send(&ann, &server);
    assert_eq!(answer.results[0].outcome, LineOutcome::Older);
    ann.take(&server, &asked, &answer);
    for store in [&server.store, &ann.store] {
        let task = store.task(item.id.clone()).unwrap().unwrap();
        assert_eq!((task.title.as_str(), task.notes.as_str()), ("Ben's", "Notes"));
        assert!(store.task_history(item.id.clone()).unwrap().iter().any(|entry| entry.new_value == "Ann's, older"));
    }
    assert_same(&server, &ann, "after the older edit");
    assert!(ann.refused().is_empty());
}

#[test]
fn a_delete_deletes_unless_the_item_was_edited_since() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
    let (first, second) = (task(&server.store, &project, "First"), task(&server.store, &project, "Second"));
    server.store.create_item_link(first.id.clone(), LinkKind::Relates, Some(second.id.clone()), None).unwrap();
    ann.sync(&server);
    ben.sync(&server);
    ann.store.delete_task(first.id.clone()).unwrap();
    ann.store.delete_task(second.id.clone()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    retitle(&ben.store, &first.id, "Still wanted");
    ben.sync(&server);
    let (_, answer) = send(&ann, &server);
    let outcomes: Vec<LineOutcome> = answer.results.iter().map(|result| result.outcome).collect();
    assert!(outcomes.contains(&LineOutcome::Older) && outcomes.contains(&LineOutcome::Applied), "{outcomes:?}");
    assert_eq!(answer.missing, std::slice::from_ref(&project.id), "what went with it comes back with the project");
    ann.sync(&server);
    ben.sync(&server);
    for store in [&server.store, &ann.store, &ben.store] {
        assert_eq!(title(store, &first.id), "Still wanted");
        assert!(store.task(second.id.clone()).unwrap().is_none());
    }
    assert_same(&server, &ann, "after the deletes");
    // Deleting what is gone already is no news.
    let line = made_up(&ann, 90, "task", &second.id, "delete", "", Value::Null);
    let feed = count(&server.store, "SELECT COUNT(*) FROM change_feed");
    assert_eq!(say(&server, &ann, &line).outcome, LineOutcome::Applied);
    assert_eq!(count(&server.store, "SELECT COUNT(*) FROM change_feed"), feed);
}

#[test]
fn a_lane_with_items_and_the_backlog_stay() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let doing = lane(&client.store, &project, TaskStatus::Doing);
    let other = lane(&client.store, &project, TaskStatus::Todo);
    let unseen = server.store.create_task(doing.id.clone(), "Unseen".into(), false).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    client.store.delete_lane(doing.id.clone(), other.id).unwrap();
    client.sync(&server);
    assert_eq!(client.refused(), ["The lane has work items that you hadn't seen."]);
    assert_eq!(client.store.task(unseen.id).unwrap().unwrap().lane_id, doing.id);
    assert_same(&server, &client, "with the lane back");
    let backlog = lane(&server.store, &project, TaskStatus::Backlog);
    let line = made_up(&client, 90, "lane", &backlog.id, "delete", "", Value::Null);
    assert_eq!(say(&server, &client, &line).reason.as_deref(), Some("The backlog can't be deleted."));
    let second = json!({"id": "b", "project_id": project.id, "name": "More", "status": "backlog", "sort_order": 9});
    let line = made_up(&client, 91, "lane", "b", "create", "", second);
    assert_eq!(say(&server, &client, &line).reason.as_deref(), Some("A project has one backlog."));
}

#[test]
fn a_taken_number_gives_the_new_item_the_next_one() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
    let (first, second) = (task(&ann.store, &project, "Ann's"), task(&ben.store, &project, "Ben's"));
    assert_eq!((first.number, second.number), (1, 1));
    // Whoever sends first has the number, not whoever made the item first.
    ben.sync(&server);
    ann.sync(&server);
    ben.sync(&server);
    for store in [&server.store, &ann.store, &ben.store] {
        assert_eq!(store.task(first.id.clone()).unwrap().unwrap().number, 2);
        assert_eq!(store.task(second.id.clone()).unwrap().unwrap().number, 1);
        assert_eq!(count(store, "SELECT next_number FROM project"), 3);
    }
    assert_same(&server, &ben, "with a new number");
}

#[test]
fn a_waiting_item_shows_the_next_free_number() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    let waiting = task(&client.store, &project, "Waiting");
    task(&server.store, &project, "Faster");
    let answer = server.answer(&asked.request, &client.user).unwrap();
    assert!(client.take(&server, &asked, &answer).pending > 0);
    assert_eq!(client.store.task(waiting.id).unwrap().unwrap().number, 2);
    client.sync(&server);
    assert_same(&server, &client, "after sending it");
}

#[test]
fn an_item_for_a_lane_that_is_gone_goes_to_the_backlog() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let old = task(&server.store, &project, "Old");
    client.sync(&server);
    let review = server.store.create_lane(project.id.clone(), "Review".into(), TaskStatus::Doing).unwrap();
    client.sync(&server);
    let new = client.store.create_task(review.id.clone(), "New".into(), false).unwrap();
    client.store.move_task(old.id.clone(), review.id.clone(), 0).unwrap();
    let todo = lane(&server.store, &project, TaskStatus::Todo);
    server.store.delete_lane(review.id, todo.id).unwrap();
    client.sync(&server);
    let backlog = lane(&server.store, &project, TaskStatus::Backlog);
    for id in [new.id, old.id] {
        let task = server.store.task(id).unwrap().unwrap();
        assert_eq!((task.lane_id, task.status), (backlog.id.clone(), TaskStatus::Backlog));
    }
    assert!(client.refused().is_empty());
    assert_same(&server, &client, "after the lane went");
}

#[test]
fn a_module_that_is_gone_is_left_off_a_new_item_and_refused_in_an_edit() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let module = server.store.create_module(project.id.clone(), "Launch".into(), String::new()).unwrap();
    let old = task(&server.store, &project, "Old");
    client.sync(&server);
    // An edit of an existing item, and one that comes inside a create.
    client
        .store
        .update_task(TaskItem {
            module_id: Some(module.id.clone()),
            ..client.store.task(old.id.clone()).unwrap().unwrap()
        })
        .unwrap();
    server.store.delete_module(module.id.clone()).unwrap();
    let row = json!({
        "id": "t", "project_id": project.id, "lane_id": lane(&server.store, &project, TaskStatus::Todo).id,
        "number": 9, "title": "New", "notes": "", "status": "todo", "priority": "none", "kind": "task",
        "created_at": 1, "sort_order": 1, "module_id": module.id,
    });
    assert_eq!(
        say(&server, &client, &made_up(&client, 90, "task", "t", "create", "", row)).outcome,
        LineOutcome::Applied
    );
    assert_eq!(server.store.task("t".into()).unwrap().unwrap().module_id, None);
    client.sync(&server);
    assert_eq!(client.refused(), ["That module isn't there any more."]);
    assert_same(&server, &client, "after the module went");
}

#[test]
fn fields_that_never_change_and_wrong_forms_are_refused() {
    let (server, project, [mut client]) = team([SyncRole::Admin]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let lines = [
        ("task", &item.id, "project_id", json!("other")),
        ("task", &item.id, "created_at", json!(5)),
        ("task", &item.id, "agent", json!("claude")),
        ("task", &item.id, "agent_claim", json!("key")),
        ("task", &item.id, "commit_id", json!("--upload-pack=touch /tmp/x")),
        ("task", &item.id, "commit_date", json!("yesterday")),
        ("task", &item.id, "due_date", json!("tomorrow")),
        ("project", &project.id, "key", json!("no key")),
        ("project", &project.id, "theme_grain", json!(500)),
    ];
    for (seq, (entity, id, field, new)) in (90..).zip(lines) {
        let result = say(&server, &client, &made_up(&client, seq, entity, id, "set", field, new));
        assert_eq!(result.outcome, LineOutcome::Refused, "{field}");
        assert!(result.reason.is_some_and(|reason| reason.ends_with('.')), "{field}");
    }
    let commit = "0123456789abcdef0123456789abcdef01234567";
    let line = made_up(&client, 110, "task", &item.id, "set", "commit_id", json!(commit));
    assert_eq!(say(&server, &client, &line).outcome, LineOutcome::Applied);
}

#[test]
fn typing_is_one_history_entry() {
    let (server, project, [mut client, mut other]) = team([SyncRole::Member, SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    for text in ["R", "Re", "Rea", "Ready"] {
        retitle(&client.store, &item.id, text);
        client.sync(&server);
        other.sync(&server);
    }
    for store in [&server.store, &client.store, &other.store] {
        let entries = store.task_history(item.id.clone()).unwrap();
        let titles: Vec<_> = entries.iter().filter(|entry| entry.field == "title").collect();
        assert_eq!(titles.len(), 1);
        assert_eq!((titles[0].old_value.as_str(), titles[0].new_value.as_str()), ("Item", "Ready"));
    }
    // Typed back within the minute, it never happened.
    retitle(&client.store, &item.id, "Item");
    client.sync(&server);
    other.sync(&server);
    for store in [&server.store, &client.store, &other.store] {
        assert!(store.task_history(item.id.clone()).unwrap().iter().all(|entry| entry.field != "title"));
    }
    assert_same(&server, &other, "after typing");
}

// MARK: What comes back

#[test]
fn a_request_without_lines_writes_nothing() {
    let (server, project, [client]) = team([SyncRole::Member]);
    task(&server.store, &project, "Item");
    // `Server::answer` checks the rows written; here the file as another connection would see it.
    let before = server.store.data_version().unwrap();
    let (_, answer) = send(&client, &server);
    assert_eq!(answer.changes.rows["task"].len(), 1);
    assert_eq!(server.store.data_version().unwrap(), before);
    let empty = server
        .answer(&SyncRequest { cursor: Some(answer.cursor.clone()), ..send(&client, &server).0.request }, &client.user);
    let empty = empty.unwrap();
    assert!(empty.changes.is_empty() && empty.digests.is_empty() && empty.missing.is_empty());
    assert_eq!(empty.cursor, answer.cursor);
}

#[test]
fn a_cursor_that_does_not_hold_loads_everything() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let request = client.store.sync_request(1).unwrap().request;
    let missing = |request: SyncRequest, user: &User| server.answer(&request, user).unwrap().missing;
    let all = [project.id.clone()];
    assert_eq!(missing(request.clone(), &client.user), [""; 0]);
    let cursor = request.cursor.clone().unwrap();
    let parts: Vec<&str> = cursor.split(':').collect();
    let with = |index: usize, value: &str| {
        let mut parts = parts.clone();
        parts[index] = value;
        SyncRequest { cursor: Some(parts.join(":")), ..request.clone() }
    };
    // Another version, no such row, another clock, numbers the server never gave out.
    for (index, value) in
        [(0, "2"), (3, "99999"), (4, "1798316471199-0001-0123456789abcdef"), (5, "99999"), (6, "99999")]
    {
        assert_eq!(missing(with(index, value), &client.user), all, "{index}");
    }
    for cursor in [None, Some(String::new()), Some("nonsense".into()), Some(format!("{cursor}:1"))] {
        assert_eq!(missing(SyncRequest { cursor, ..request.clone() }, &client.user), all);
    }
    assert_eq!(missing(SyncRequest { core: 13, ..request.clone() }, &client.user), all, "another core");
    assert_eq!(missing(SyncRequest { have: vec![], ..request.clone() }, &client.user), all, "not here");
    client.user.role = SyncRole::Admin;
    assert_eq!(missing(request, &client.user), all, "an admin sees more History");
}

#[test]
fn a_server_restored_from_a_backup_wins() {
    let (mut server, project, [mut client]) = team([SyncRole::Member]);
    let kept = task(&server.store, &project, "Kept");
    let folder = std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let copy = folder.join("copy.sqlite").to_string_lossy().into_owned();
    server.store.tests_connection().execute("VACUUM INTO ?1", [&copy]).unwrap();
    let lost = task(&server.store, &project, "Lost");
    retitle(&server.store, &kept.id, "Newer");
    client.sync(&server);
    server.store = ProjectStore::open_hosted(copy).unwrap();
    // As many changes as the lost ones, so only their clocks tell them apart.
    for index in 0..9 {
        task(&server.store, &project, &format!("Other {index}"));
    }
    let waiting = task(&client.store, &project, "Waiting");
    client.sync(&server);
    assert!(client.store.task(lost.id).unwrap().is_none());
    assert_eq!(title(&client.store, &kept.id), "Kept");
    assert_eq!(title(&server.store, &waiting.id), "Waiting");
    assert_same(&server, &client, "after the restore");
    drop((server, client));
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn a_retyped_lane_brings_its_items() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    server.store.set_lane_status(item.lane_id, TaskStatus::Done).unwrap();
    client.sync(&server);
    assert_eq!(client.store.task(item.id).unwrap().unwrap().status, TaskStatus::Done);
    assert_same(&server, &client, "after the retype");
    assert_eq!(client.mismatches, 0);
}

// MARK: What the client does with an answer

#[test]
fn an_answer_is_dropped_when_another_process_synced_meanwhile() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    task(&client.store, &project, "Item");
    let (asked, answer) = send(&client, &server);
    client.sync(&server);
    let binding = client.store.sync_binding().unwrap();
    assert!(client.store.sync_take(&asked, &answer).unwrap().dropped);
    assert_eq!(client.store.sync_binding().unwrap(), binding);

    // A project loaded before a newer answer is dropped too.
    let state = server.project(&project.id, &client.user).unwrap();
    task(&server.store, &project, "Later");
    client.sync(&server);
    assert!(client.store.sync_take_project(&state).unwrap().dropped);
    assert_same(&server, &client, "after the late answers");
}

#[test]
fn a_forgotten_project_leaves_no_trace() {
    let (server, open, [mut client]) = team([SyncRole::Member]);
    let secret = server.store.create_project("Secret".into()).unwrap();
    let (mine, hidden) = (task(&server.store, &open, "Mine"), task(&server.store, &secret, "Plans"));
    server.store.create_item_link(mine.id.clone(), LinkKind::Blocks, Some(hidden.id.clone()), None).unwrap();
    client.sync(&server);
    retitle(&client.store, &hidden.id, "Unsent");
    hide(&mut client, &secret);
    let taken = client.step(&server, 1);
    assert_eq!(taken.forgotten, std::slice::from_ref(&secret.id));
    client.sync(&server);
    assert_eq!(client.refused().len(), 1);
    assert_same(&server, &client, "after losing access");
    for (table, column) in [
        ("project", "id"),
        ("task", "project_id"),
        ("entity_change", "project_id"),
        ("task_change", "target_project"),
        ("entity_change", "target_project"),
    ] {
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE {column} = '{}'", secret.id);
        assert_eq!(count(&client.store, &sql), 0, "{table}.{column}");
    }
    let clocks = format!("SELECT COUNT(*) FROM field_clock WHERE entity_id = '{}'", hidden.id);
    assert_eq!(count(&client.store, &clocks), 0);
    // One feed row tells connectors that it's gone, and nothing more.
    let feed = select(
        &client.store,
        "SELECT op, origin, entity_id, old FROM change_feed WHERE entity = 'project' AND op = 'delete'",
    );
    assert_eq!(feed.len(), 1);
    assert_eq!(feed[0][2], json!(secret.id));
    assert!(!feed[0][3].to_string().contains("Secret"));

    client.user.grants.clear();
    client.sync(&server);
    assert_eq!(title(&client.store, &hidden.id), "Plans");
    assert_same(&server, &client, "with access again");
}

#[test]
fn a_refused_line_of_a_lost_project_says_why() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    client
        .store
        .update_task(TaskItem { notes: "Hours of work".into(), ..client.store.task(item.id).unwrap().unwrap() })
        .unwrap();
    hide(&mut client, &project);
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    let refused = client.store.sync_refused().unwrap();
    assert_eq!((refused[0].title.as_str(), refused[0].value.as_str()), ("Item", "Hours of work"));
    assert_eq!(refused[0].reason, "This project was deleted, or you no longer have access to it.");
    assert_eq!(client.store.sync_pending().unwrap(), 0);
}

#[test]
fn unsent_edits_stay_on_top_without_a_second_record() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let (first, second) = (task(&server.store, &project, "First"), task(&server.store, &project, "Second"));
    client.sync(&server);
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    retitle(&client.store, &first.id, "Mine");
    client.store.delete_task(second.id.clone()).unwrap();
    retitle(&server.store, &first.id, "Theirs");
    retitle(&server.store, &second.id, "Theirs");
    let answer = server.answer(&asked.request, &client.user).unwrap();
    let ours = "SELECT COUNT(*) FROM change_feed WHERE origin = ''";
    let before = (count(&client.store, ours), client.store.sync_pending().unwrap());
    let taken = client.take(&server, &asked, &answer);
    assert_eq!(before, (count(&client.store, ours), taken.pending));
    assert_eq!(title(&client.store, &first.id), "Mine");
    assert!(client.store.task(second.id).unwrap().is_none());
    // Nothing changed for whoever reads this store, so its feed has nothing.
    let synced =
        format!("SELECT COUNT(*) FROM change_feed WHERE origin = 'sync:{}' AND entity = 'task'", answer.cursor);
    assert_eq!(count(&client.store, &synced), 0);
    client.sync(&server);
    assert_same(&server, &client, "after sending them");
}

#[test]
fn a_project_deleted_here_stays_deleted_until_the_server_answers() {
    let (server, project, [mut client]) = team([SyncRole::Admin]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    client.store.delete_project(project.id.clone()).unwrap();
    retitle(&server.store, &item.id, "Edited");
    server.store.rename_project(project.id.clone(), "Renamed".into()).unwrap();
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    assert!(client.store.projects(true).unwrap().is_empty());
    client.sync(&server);
    assert_same(&server, &client, "after the delete was sent");
}

#[test]
fn the_feed_has_the_net_difference_with_the_servers_actor() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let from = count(&client.store, "SELECT MAX(seq) FROM change_feed");
    retitle(&server.store, &item.id, "Between");
    retitle(&server.store, &item.id, "After");
    client.sync(&server);
    let rows = select(
        &client.store,
        &format!("SELECT op, field, old, new, actor, origin FROM change_feed WHERE seq > {from}"),
    );
    assert_eq!(rows.len(), 1, "{rows:?}");
    let cursor = client.store.sync_binding().unwrap().unwrap().cursor.unwrap();
    assert_eq!(
        rows[0],
        [
            json!("set"),
            json!("title"),
            json!("\"Item\""),
            json!("\"After\""),
            json!("browser"),
            json!(format!("sync:{cursor}"))
        ]
    );
    // Never sent back, and nothing new when nothing is.
    assert_eq!(client.store.sync_pending().unwrap(), 0);
    let last = count(&client.store, "SELECT MAX(seq) FROM change_feed");
    let state = server.project(&project.id, &client.user).unwrap();
    client.store.sync_take_project(&state).unwrap();
    client.sync(&server);
    assert_eq!(count(&client.store, "SELECT MAX(seq) FROM change_feed"), last);
}

#[test]
fn an_edit_after_a_fast_clock_wins() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    ann.sync(&server);
    let ahead = crate::clock::Clock {
        wall: crate::db::now_millis() + 3_600_000,
        counter: 0,
        device: ann.store.device().unwrap(),
    };
    ann.store.tests_connection().execute("UPDATE device SET clock = ?1", [ahead.to_string()]).unwrap();
    retitle(&ann.store, &item.id, "From the future");
    ann.sync(&server);
    ben.sync(&server);
    retitle(&ben.store, &item.id, "Seen and changed");
    ben.sync(&server);
    assert_eq!(title(&server.store, &item.id), "Seen and changed");
    // In the browser too.
    retitle(&server.store, &item.id, "Browser");
    ann.sync(&server);
    assert_eq!(title(&ann.store, &item.id), "Browser");
}

#[test]
fn a_different_digest_loads_the_project_again() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    // Something this code never does.
    client.store.tests_connection().execute("UPDATE task SET notes = 'damaged'", []).unwrap();
    task(&server.store, &project, "Other");
    let taken = client.step(&server, MAX_LINES);
    assert_eq!(taken.mismatched, std::slice::from_ref(&project.id));
    assert_eq!(client.store.sync_binding().unwrap().unwrap().have, [""; 0]);
    assert_eq!(client.step(&server, MAX_LINES).missing, [project.id]);
    assert_eq!(client.store.task(item.id).unwrap().unwrap().notes, "");
    assert_same(&server, &client, "after the repair");
}

// MARK: Claims

#[test]
fn claims_are_the_servers() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    let done = task(&server.store, &project, "Done here");
    client.sync(&server);
    let sentence = "Claiming needs a connection to the team server.";
    assert_eq!(message(client.store.claim_task(item.id.clone(), "claude".into(), None, false)), sentence);
    assert_eq!(message(client.store.release_task(item.id.clone(), None, None)), sentence);
    assert_eq!(message(client.store.set_agent_session(item.id.clone(), AgentSession::Working, None, None)), sentence);

    let key = server.store.claim_task(item.id.clone(), "claude".into(), None, false).unwrap().agent_claim;
    server.store.claim_task(done.id.clone(), "claude".into(), None, false).unwrap();
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    client.store.set_task_status(done.id.clone(), TaskStatus::Done).unwrap();
    let answer = server.answer(&asked.request, &client.user).unwrap();
    assert!(!key.is_empty() && !serde_json::to_string(&answer).unwrap().contains(&key), "the key is the agent's own");
    client.take(&server, &asked, &answer);
    let session = |id: &str| client.store.task(id.into()).unwrap().unwrap().agent_session;
    assert_eq!(session(&item.id), AgentSession::Working);
    assert!(!session(&done.id).holds(), "finished here, so nobody works on it");
    client.sync(&server);
    assert_same(&server, &client, "with a claim");

    // Finishing it here ends the claim here and there.
    client.store.set_task_status(item.id.clone(), TaskStatus::Done).unwrap();
    assert!(!client.store.task(item.id.clone()).unwrap().unwrap().agent_session.holds());
    client.sync(&server);
    assert!(!server.store.task(item.id).unwrap().unwrap().agent_session.holds());
    assert_same(&server, &client, "with the claim over");
}

// MARK: Binding, sharing, leaving

#[test]
fn a_shared_workspace_arrives_whole_and_loses_nothing_made_meanwhile() {
    let local = ProjectStore::open(IN_MEMORY.into()).unwrap();
    let project = local.create_project("Mine".into()).unwrap();
    let item = task(&local, &project, "Item");
    local.pin_item(PinKind::Task, item.id.clone()).unwrap();
    local.create_label(project.id.clone(), "Bug".into(), "red".into()).unwrap();
    retitle(&local, &item.id, "Renamed");
    let (file, pushed) = local.sync_export().unwrap();
    let meanwhile = task(&local, &project, "Meanwhile");
    let server = Server::new();
    server.store.import_json(file, ImportMode::Merge).unwrap();
    let user = User::new("ann", SyncRole::Owner);
    local.sync_bind(NewBinding { pushed, ..binding_for(&user) }).unwrap();
    assert!(message(local.sync_bind(binding_for(&user))).contains("already"));
    let mut client = Client { store: local, user, mismatches: 0, conflicts: 0 };
    client.sync(&server);
    assert_eq!(title(&server.store, &meanwhile.id), "Meanwhile");
    assert_eq!(client.refused(), [""; 0]);
    assert_same(&server, &client, "after sharing");

    // Leaving keeps everything but claims.
    server.store.claim_task(item.id.clone(), "claude".into(), None, false).unwrap();
    client.sync(&server);
    let entries = client.store.task_history(item.id.clone()).unwrap().len();
    client.store.sync_unbind().unwrap();
    assert_eq!(client.store.sync_binding().unwrap(), None);
    assert_eq!(client.store.sync_pending().unwrap(), 0);
    assert_eq!(client.store.task_history(item.id.clone()).unwrap().len(), entries);
    assert!(!client.store.task(item.id.clone()).unwrap().unwrap().agent_session.holds());
    client.store.claim_task(item.id, "claude".into(), None, false).unwrap();
    assert!(message(client.store.sync_request(1)).contains("doesn't sync"));
}

#[test]
fn a_server_that_moved_is_followed_without_losing_the_place() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    retitle(&client.store, &item.id, "Not sent yet");
    let before = client.store.sync_binding().unwrap().unwrap();
    client.store.sync_move("https://127.0.0.1:7444#sha256:ab").unwrap();
    let after = client.store.sync_binding().unwrap().unwrap();
    assert_eq!(after.server, "https://127.0.0.1:7444#sha256:ab");
    assert_eq!((after.cursor, after.pushed, after.have), (before.cursor, before.pushed, before.have));
    assert_eq!(client.store.sync_pending().unwrap(), 1);
    client.sync(&server);
    assert_eq!(title(&server.store, &item.id), "Not sent yet");
    assert_same(&server, &client, "after the move");
    client.store.sync_unbind().unwrap();
    assert!(message(client.store.sync_move("https://127.0.0.1:7443")).contains("doesn't sync"));
}

#[test]
fn a_bound_store_refuses_what_goes_around_the_server() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    task(&server.store, &project, "Item");
    client.sync(&server);
    let file = client.store.export_json().unwrap();
    let before = view(&client.store, &client.user, "number");
    assert!(message(client.store.import_json(file.clone(), ImportMode::Replace)).contains("Merge the file instead"));
    let connection = client.store.tests_connection();
    assert!(message(crate::discard::discard(&connection, 0)).contains("team server"));
    assert!(message(crate::apply::apply(&connection, &[])).contains("team server"));
    drop(connection);
    assert_eq!(view(&client.store, &client.user, "number"), before);
    client.store.import_json(file, ImportMode::Merge).unwrap();
    client.sync(&server);
    assert_same(&server, &client, "after merging a file");
}

#[test]
fn an_import_sends_its_orders() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let (first, second) = (task(&server.store, &project, "First"), task(&server.store, &project, "Second"));
    client.sync(&server);
    let file = client.store.export_json().unwrap();
    client.store.move_task(second.id.clone(), first.lane_id.clone(), 0).unwrap();
    client.sync(&server);
    client.store.import_json(file, ImportMode::Merge).unwrap();
    client.sync(&server);
    let order: Vec<String> = server.store.tasks(project.id).unwrap().into_iter().map(|task| task.id).collect();
    assert_eq!(order, [first.id, second.id]);
    assert_same(&server, &client, "after the import");
}

#[test]
fn the_bridge_reads_and_clears_the_refused_list() {
    let (server, project, [mut client]) = team([SyncRole::Viewer]);
    for name in ["One", "Two"] {
        client.store.create_module(project.id.clone(), name.into(), String::new()).unwrap();
    }
    client.sync(&server);
    let list = crate::ffi::call(&client.store, "sync_refused", &json!({}))["ok"].clone();
    assert_eq!((list[0]["title"].clone(), list[1]["title"].clone()), (json!("Two"), json!("One")), "newest first");
    let cleared = crate::ffi::call(&client.store, "sync_clear_refused", &json!({"ids": [list[0]["id"]]}));
    assert!(cleared.get("ok").is_some(), "{cleared}");
    assert_eq!(client.store.sync_refused().unwrap().len(), 1);
}

/// The app, the command and agents have connections of their own to one file.
#[test]
fn other_connections_can_edit_while_one_syncs() {
    let folder = std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("replica.sqlite").to_string_lossy().into_owned();
    let (server, project, []) = team([]);
    let user = User::new("ann", SyncRole::Member);
    let open = || {
        let store = ProjectStore::open(path.clone()).unwrap();
        store.tests_connection().execute_batch("PRAGMA synchronous = OFF").unwrap();
        store
    };
    let mut client = Client { store: open(), user: user.clone(), mismatches: 0, conflicts: 0 };
    client.store.sync_bind(binding_for(&user)).unwrap();
    client.sync(&server);
    let mut second = Client { store: open(), user, mismatches: 0, conflicts: 0 };
    std::thread::scope(|scope| {
        for name in ["app", "agent"] {
            let (store, project) = (open(), &project);
            scope.spawn(move || {
                for index in 0..25 {
                    task(&store, project, &format!("{name} {index}"));
                }
            });
        }
        // Two processes sync as well; one's answer is dropped whenever the other was faster.
        for _ in 0..15 {
            client.step(&server, 7);
            let asked = second.store.sync_request(5).unwrap();
            client.step(&server, 7);
            let answer = server.answer(&asked.request, &second.user).unwrap();
            second.take(&server, &asked, &answer);
        }
    });
    client.sync(&server);
    assert_eq!(server.store.tasks(project.id.clone()).unwrap().len(), 50);
    assert_eq!((client.mismatches, second.mismatches), (0, 0));
    assert_same(&server, &client, "after all of them");
    drop((client, second));
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn a_renamed_module_is_one_row() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let module = client.store.create_module(project.id, "Launch".into(), String::new()).unwrap();
    client.sync(&server);
    server.store.update_module(Module { name: "Start".into(), ..module }).unwrap();
    let (_, answer) = send(&client, &server);
    assert_eq!(answer.changes.rows.values().map(Vec::len).sum::<usize>(), 1);
    client.sync(&server);
    assert_same(&server, &client, "after the rename");
}

// MARK: Lines nobody's own store would make

/// What a store makes of a server's export; an error when it can't be brought in again.
fn import_again(server: &Server) -> Result<crate::transfer::ImportSummary, CoreError> {
    ProjectStore::open(IN_MEMORY.into()).unwrap().import_json(server.store.export_json().unwrap(), ImportMode::Replace)
}

#[test]
fn a_line_meets_the_rules_of_the_stores_own_methods() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let s = &server.store;
    let item = task(s, &project, "Item");
    let label = s.create_label(project.id.clone(), "Bug".into(), "red".into()).unwrap();
    let cycle = s.create_cycle(project.id.clone(), "One".into(), "2026-01-01".into(), "2026-01-31".into()).unwrap();
    s.connect_task(item.id.clone(), "github".into(), "o/r#1".into(), String::new()).unwrap();
    let outside = s.outside_links(None, None).unwrap().remove(0);
    client.sync(&server);
    let before = view(s, &client.user, "seq");
    let (p, todo) = (&project.id, lane(s, &project, TaskStatus::Todo).id);
    let max = i64::MAX;
    let lines = [
        ("cycle", cycle.id.as_str(), "set", "name", json!(" ")),
        (
            "cycle",
            "c",
            "create",
            "",
            json!({"id": "c", "project_id": p, "name": "", "start_date": "2026-01-01", "end_date": "2026-01-02", "sort_order": 1}),
        ),
        (
            "cycle",
            "c",
            "create",
            "",
            json!({"id": "c", "project_id": p, "name": "x", "start_date": "2026-01-03", "end_date": "2026-01-02", "sort_order": 1}),
        ),
        ("label", label.id.as_str(), "set", "sort_order", json!(max)),
        (
            "label",
            "l",
            "create",
            "",
            json!({"id": "l", "project_id": p, "name": "x", "color": "red", "sort_order": max}),
        ),
        (
            "lane",
            "n",
            "create",
            "",
            json!({"id": "n", "project_id": p, "name": "x", "status": "todo", "sort_order": -5}),
        ),
        (
            "pin",
            "i",
            "create",
            "",
            json!({"id": "i", "project_id": p, "kind": "task", "item_id": item.id, "sort_order": max}),
        ),
        (
            "task",
            "t",
            "create",
            "",
            json!({"id": "t", "project_id": p, "lane_id": todo, "title": "x", "status": "todo", "priority": "none", "sort_order": max, "created_at": 1}),
        ),
        // A comma would split it in two wherever a task's labels are read.
        (
            "label",
            "a,b",
            "create",
            "",
            json!({"id": "a,b", "project_id": p, "name": "x", "color": "red", "sort_order": 1}),
        ),
        (
            "label",
            "a\nb",
            "create",
            "",
            json!({"id": "a\nb", "project_id": p, "name": "x", "color": "red", "sort_order": 1}),
        ),
        (
            "project",
            "q",
            "create",
            "",
            json!({"id": "q", "name": "No key", "color": "red", "sort_order": 1, "created_at": 1}),
        ),
        ("project", p.as_str(), "set", "color", json!("")),
        ("project", p.as_str(), "set", "theme_colors", json!([" #aabbcc"])),
        ("outside", outside.id.as_str(), "set", "agreed", json!("not an object")),
        ("outside", outside.id.as_str(), "set", "outside_id", json!(" ")),
    ];
    for (seq, (entity, id, op, field, new)) in (200..).zip(lines) {
        let result = say(&server, &client, &made_up(&client, seq, entity, id, op, field, new.clone()));
        assert_eq!(result.outcome, LineOutcome::Refused, "{entity} {op} {field} {new}");
        assert!(result.reason.is_some_and(|reason| reason.ends_with('.')), "{entity} {op} {field}");
    }
    assert_eq!(view(s, &client.user, "seq"), before);
    s.create_label(project.id.clone(), "Next".into(), "red".into()).unwrap();
    import_again(&server).unwrap();
}

#[test]
fn times_and_the_agents_name_are_kept_within_reason() {
    let (server, project, [client]) = team([SyncRole::Member]);
    let todo = lane(&server.store, &project, TaskStatus::Todo).id;
    let row = json!({"id": "t", "project_id": project.id, "lane_id": todo, "title": "x", "status": "todo",
        "priority": "none", "sort_order": 1, "created_at": i64::MAX, "agent": "codex", "agent_session": "working"});
    let mut create = made_up(&client, 300, "task", "t", "create", "", row);
    create["at"] = json!(i64::MIN);
    create["actor"] = json!(format!(" cla\u{0}ude{}", "e".repeat(5000)));
    let mut edit = made_up(&client, 301, "task", "t", "set", "title", json!("y"));
    edit["at"] = json!(i64::MAX);
    let mut again = made_up(&client, 302, "task", "t", "set", "title", json!("z"));
    again["at"] = json!(i64::MIN);
    for line in [create, edit, again] {
        assert_eq!(say(&server, &client, &line).outcome, LineOutcome::Applied);
    }
    let limit = crate::db::now_millis() + 2 * 86_400_000;
    let made = server.store.task("t".into()).unwrap().unwrap();
    assert!((0..limit).contains(&made.created_at));
    for change in server.store.task_history("t".into()).unwrap() {
        assert!((0..limit).contains(&change.at), "{change:?}");
        assert!(change.actor.len() < 200 && !change.actor.contains('\0'), "{change:?}");
    }
    let claims = "SELECT COUNT(*) FROM change_feed WHERE new LIKE '%agent%'";
    assert_eq!(count(&server.store, claims), 0, "a claim is never in a line");
}

#[test]
fn the_backlog_stays_first() {
    let (server, project, [client]) = team([SyncRole::Member]);
    let mut lanes: Vec<String> =
        server.store.lanes(project.id.clone()).unwrap().into_iter().map(|lane| lane.id).collect();
    lanes.reverse();
    let line = made_up(&client, 300, "project", &project.id, "order", "lanes", json!(lanes));
    assert_eq!(say(&server, &client, &line).outcome, LineOutcome::Applied);
    let statuses: Vec<_> = server.store.lanes(project.id).unwrap().into_iter().map(|lane| lane.status).collect();
    assert_eq!(statuses, [TaskStatus::Backlog, TaskStatus::Done, TaskStatus::Doing, TaskStatus::Todo]);
}

#[test]
fn a_hidden_outside_item_isnt_named_in_any_spelling() {
    let (server, open, [mut client]) = team([SyncRole::Member]);
    let secret = server.store.create_project("Secret".into()).unwrap();
    hide(&mut client, &secret);
    let hidden = task(&server.store, &secret, "Hidden");
    server.store.connect_task(hidden.id, "github".into(), "o/r#1".into(), String::new()).unwrap();
    let mine = task(&server.store, &open, "Mine");
    client.sync(&server);
    let row = json!({"id": "x", "task_id": mine.id, "connector": "GitHub", "outside_id": "o/r#1", "created_at": 1});
    let result = say(&server, &client, &made_up(&client, 300, "outside", "x", "create", "", row));
    assert_eq!(result.reason.as_deref(), Some("That link can't be added."));
}

#[test]
fn another_devices_line_id_is_refused_alone() {
    let (server, project, [mut ann, ben]) = team([SyncRole::Member, SyncRole::Member]);
    let item = task(&ann.store, &project, "Item");
    ann.sync(&server);
    let theirs = select(&server.store, "SELECT origin FROM change_feed WHERE origin != '' LIMIT 1")[0][0].clone();
    let mut line = made_up(&ben, 300, "task", &item.id, "set", "title", json!("x"));
    line["id"] = theirs;
    assert_eq!(say(&server, &ben, &line).outcome, LineOutcome::Refused);
}

// MARK: Dates and commits, which come in two lines

fn set_dates(store: &ProjectStore, id: &str, start: &str, end: &str) {
    let cycle = crate::db::cycle(&store.tests_connection(), id).unwrap();
    store.update_cycle(crate::model::Cycle { start_date: start.into(), end_date: end.into(), ..cycle }).unwrap();
}

fn dates(store: &ProjectStore, id: &str) -> (String, String) {
    let cycle = crate::db::cycle(&store.tests_connection(), id).unwrap();
    (cycle.start_date, cycle.end_date)
}

#[test]
fn a_cycle_never_ends_before_it_starts() {
    for ann_first in [true, false] {
        let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
        let cycle = server
            .store
            .create_cycle(project.id.clone(), "One".into(), "2026-01-10".into(), "2026-01-20".into())
            .unwrap();
        ann.sync(&server);
        ben.sync(&server);
        set_dates(&ann.store, &cycle.id, "2026-01-10", "2026-01-12");
        std::thread::sleep(std::time::Duration::from_millis(3));
        // The later edit stays as it was made; the other date moves to it.
        set_dates(&ben.store, &cycle.id, "2026-01-15", "2026-01-20");
        let both = if ann_first { [&mut ann, &mut ben] } else { [&mut ben, &mut ann] };
        for client in both {
            client.sync(&server);
        }
        ann.sync(&server);
        ben.sync(&server);
        for store in [&server.store, &ann.store, &ben.store] {
            assert_eq!(dates(store, &cycle.id), ("2026-01-15".into(), "2026-01-15".into()), "{ann_first}");
        }
        assert_same(&server, &ann, "after both edits");
        assert_same(&server, &ben, "after both edits");
        assert_eq!(ann.mismatches + ben.mismatches, 0);
        import_again(&server).unwrap();
    }
}

#[test]
fn dates_sent_in_two_requests_arrive_as_they_were_set() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let cycle =
        server.store.create_cycle(project.id.clone(), "One".into(), "2026-01-10".into(), "2026-01-20".into()).unwrap();
    client.sync(&server);
    for (start, end) in [("2026-01-01", "2026-01-05"), ("2026-03-01", "2026-03-05"), ("2026-02-01", "2026-02-05")] {
        set_dates(&client.store, &cycle.id, start, end);
        client.step(&server, 1);
        let (first, last) = dates(&server.store, &cycle.id);
        assert!(first <= last, "{first} to {last} between the requests");
        assert_eq!(dates(&client.store, &cycle.id), (start.into(), end.into()), "what the user set shows");
        client.sync(&server);
        assert_eq!(dates(&server.store, &cycle.id), (start.into(), end.into()));
        assert_same(&server, &client, "after the second request");
    }
}

#[test]
fn an_unsent_date_and_the_servers_other_one_fit_here_too() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let cycle =
        server.store.create_cycle(project.id.clone(), "One".into(), "2026-01-10".into(), "2026-01-20".into()).unwrap();
    client.sync(&server);
    let asked = client.store.sync_request(MAX_LINES).unwrap();
    set_dates(&client.store, &cycle.id, "2026-01-10", "2026-01-12");
    set_dates(&server.store, &cycle.id, "2026-01-15", "2026-01-20");
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    assert_eq!(dates(&client.store, &cycle.id), ("2026-01-12".into(), "2026-01-12".into()));
}

#[test]
fn a_commit_has_its_time_or_isnt_linked() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let id = "0123456789abcdef0123456789abcdef01234567";
    let line = made_up(&client, 300, "task", &item.id, "set", "commit_id", json!(id));
    say(&server, &client, &line);
    import_again(&server).unwrap();
    client.sync(&server);

    // The store's own client never sends one without the other.
    let link = |commit: Option<&str>| {
        let connection = client.store.tests_connection();
        let task = crate::db::task(&connection, &item.id).unwrap();
        let date = commit.map(|_| "2026-12-06T12:34:56+05:30".to_string());
        let task = TaskItem { commit_id: commit.map(str::to_string), commit_date: date, ..task };
        crate::db::upsert_task(&connection, &task).unwrap();
    };
    retitle(&client.store, &item.id, "Before");
    link(Some(id));
    for limit in [2, 1] {
        let asked = client.store.sync_request(limit).unwrap();
        let answer = server.answer(&asked.request, &client.user).unwrap();
        client.store.sync_take(&asked, &answer).unwrap();
        import_again(&server).unwrap();
    }
    assert_eq!(client.store.sync_pending().unwrap(), 0);
    assert_eq!(server.store.task(item.id.clone()).unwrap().unwrap().commit_id.as_deref(), Some(id));
    assert_same(&server, &client, "with a commit");
}

// MARK: Copies, clocks and late answers

/// Sets a store's edit clock as far ahead as it would be after an edit by a device that is.
fn put_ahead(store: &ProjectStore, by: i64) {
    let device = store.device().unwrap();
    let clock = crate::clock::Clock { wall: crate::db::now_millis() + by, counter: 0, device };
    store.tests_connection().execute("UPDATE device SET clock = ?1", [clock.to_string()]).unwrap();
}

/// A copy of a store, with its device id and clock, and the folder it is in.
fn copy_of(store: &ProjectStore, hosted: bool) -> (Arc<ProjectStore>, std::path::PathBuf) {
    let folder = std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("copy.sqlite").to_string_lossy().into_owned();
    store.tests_connection().execute("VACUUM INTO ?1", [&path]).unwrap();
    let copy = if hosted { ProjectStore::open_hosted(path) } else { ProjectStore::open(path) }.unwrap();
    (copy, folder)
}

#[test]
fn a_copy_with_the_same_clock_loses_no_edit() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    // Someone's clock runs ahead, so everybody's edit clocks only count up until time gets there.
    put_ahead(&client.store, 600_000);
    let (copy, folder) = copy_of(&client.store, false);
    retitle(&client.store, &item.id, "On the first");
    client.sync(&server);
    std::thread::sleep(std::time::Duration::from_millis(3));
    let mut second = Client { store: copy, user: client.user.clone(), mismatches: 0, conflicts: 0 };
    retitle(&second.store, &item.id, "On the copy");
    let of = |client: &Client| client.store.sync_request(1).unwrap().request;
    assert_eq!(
        of(&second).lines[0]["clock"],
        select(&server.store, "SELECT clock FROM change_feed ORDER BY seq DESC LIMIT 1")[0][0]
    );
    second.sync(&server);
    assert_eq!(second.conflicts, 1);
    client.sync(&server);
    assert_eq!(title(&second.store, &item.id), title(&server.store, &item.id));
    let kept = "SELECT COUNT(*) FROM task_change WHERE new_value = 'On the copy'";
    assert_eq!(count(&server.store, kept), 1, "the copy's edit is nowhere");
    drop(second);
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn a_restored_server_is_noticed_when_clocks_only_count() {
    let (mut server, project, [mut client]) = team([SyncRole::Member]);
    let (one, two) = (task(&server.store, &project, "One"), task(&server.store, &project, "Two"));
    put_ahead(&server.store, 600_000);
    let (copy, folder) = copy_of(&server.store, true);
    retitle(&server.store, &one.id, "Lost");
    client.sync(&server);
    std::thread::sleep(std::time::Duration::from_millis(3));
    server.store = copy;
    retitle(&server.store, &two.id, "New");
    client.sync(&server);
    assert_same(&server, &client, "after the restore");
    drop(server);
    let _ = std::fs::remove_dir_all(folder);
}

#[test]
fn an_edit_from_a_clock_days_ahead_counts_as_made_now() {
    let (server, project, [mut ann, mut ben]) = team([SyncRole::Member, SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    ann.sync(&server);
    ben.sync(&server);
    put_ahead(&ann.store, 400 * 86_400_000);
    retitle(&ann.store, &item.id, "Next year");
    let made = task(&ann.store, &project, "Made next year");
    ann.sync(&server);
    assert_eq!(ann.refused(), [""; 0]);
    assert_eq!(title(&server.store, &item.id), "Next year");
    assert!(server.store.task(made.id).unwrap().is_some());
    // It doesn't carry the others along, and doesn't win over what they do later.
    ben.sync(&server);
    let clock = select(&ben.store, "SELECT clock FROM device")[0][0].as_str().unwrap().to_string();
    assert!(crate::clock::Clock::parse(&clock).unwrap().wall < crate::db::now_millis() + 86_400_000);
    retitle(&ben.store, &item.id, "Today");
    ben.sync(&server);
    ann.sync(&server);
    assert_eq!(title(&ann.store, &item.id), "Today");
    assert_same(&server, &ann, "with a clock ahead");
}

#[test]
fn a_server_whose_time_went_back_still_takes_edits() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    // Its edit clock knows a later time than the system has now.
    put_ahead(&server.store, 3 * 86_400_000);
    retitle(&server.store, &item.id, "Browser");
    client.sync(&server);
    retitle(&client.store, &item.id, "Desktop");
    client.sync(&server);
    assert_eq!(client.refused(), [""; 0]);
    assert_eq!(title(&server.store, &item.id), "Desktop");
    retitle(&server.store, &item.id, "Browser again");
    client.sync(&server);
    assert_eq!(title(&client.store, &item.id), "Browser again");
}

#[test]
fn an_answer_from_before_access_was_given_is_dropped() {
    let (server, _, [mut client]) = team([SyncRole::Member]);
    let secret = server.store.create_project("Secret".into()).unwrap();
    let item = task(&server.store, &secret, "Item");
    hide(&mut client, &secret);
    client.sync(&server);
    let (asked, late) = send(&client, &server);
    // Another process of the same store hears of the new access, which is no change in the feed.
    client.user.grants.clear();
    client.sync(&server);
    retitle(&client.store, &item.id, "Unsent");
    assert!(client.store.sync_take(&asked, &late).unwrap().dropped);
    assert_eq!(title(&client.store, &item.id), "Unsent");
    client.sync(&server);
    assert_eq!(title(&server.store, &item.id), "Unsent");
}

#[test]
fn a_deleted_items_number_isnt_given_again() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    task(&server.store, &project, "One");
    let two = task(&server.store, &project, "Two");
    let file = server.store.export_json().unwrap();
    server.store.delete_task(two.id.clone()).unwrap();
    client.sync(&server);
    let new = task(&client.store, &project, "New");
    client.sync(&server);
    assert_eq!(client.store.task(new.id).unwrap().unwrap().number, 3);
    // Brought back from a file, it is what it was.
    client.store.import_json(file, ImportMode::Merge).unwrap();
    client.sync(&server);
    assert_eq!(server.store.task(two.id).unwrap().unwrap().number, 2);
    assert_same(&server, &client, "with the item back");
}

#[test]
fn items_from_a_file_keep_their_numbers() {
    let (server, _, [mut client]) = team([SyncRole::Member]);
    let source = ProjectStore::open(IN_MEMORY.into()).unwrap();
    let project = source.create_project("Brought in".into()).unwrap();
    // The file has them lane by lane, not by number.
    for index in 0..6 {
        let status = if index % 2 == 0 { TaskStatus::Todo } else { TaskStatus::Doing };
        source.create_task(lane(&source, &project, status).id, format!("{}", index + 1), false).unwrap();
    }
    client.store.import_json(source.export_json().unwrap(), ImportMode::Merge).unwrap();
    client.sync(&server);
    for item in server.store.tasks(project.id).unwrap() {
        assert_eq!(item.number.to_string(), item.title);
    }
}

#[test]
fn a_forgotten_project_isnt_in_the_file() {
    let folder = std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("replica.sqlite");
    let (server, open, [mut client]) = team([SyncRole::Member]);
    client.store = ProjectStore::open(path.to_string_lossy().into_owned()).unwrap();
    client.store.sync_bind(binding_for(&client.user)).unwrap();
    let secret = server.store.create_project("Moonshot".into()).unwrap();
    for index in 0..60 {
        let item = task(&server.store, &secret, &format!("Moonshot {index}"));
        let notes = "Moonshot notes ".repeat(if index % 9 == 0 { 900 } else { 20 });
        server.store.update_task(TaskItem { notes, ..item }).unwrap();
    }
    let (mine, hidden) = (task(&server.store, &open, "Mine"), task(&server.store, &secret, "Moonshot link"));
    let link = server.store.create_item_link(mine.id, LinkKind::Relates, Some(hidden.id.clone()), None).unwrap();
    client.sync(&server);
    let found = |word: &str| {
        let holds = |name: &str| {
            let bytes = std::fs::read(folder.join(name)).unwrap_or_default();
            bytes.windows(word.len()).any(|window| window == word.as_bytes())
        };
        [holds("replica.sqlite"), holds("replica.sqlite-wal")]
    };
    assert_ne!(found("Moonshot"), [false; 2]);
    hide(&mut client, &secret);
    client.sync(&server);
    assert_eq!(found("Moonshot"), [false; 2], "its text is still in the file or its log");
    for id in [&hidden.id, &link.id] {
        let sql = format!("SELECT COUNT(*) FROM change_feed WHERE entity_id = '{id}' OR new LIKE '%{id}%'");
        assert_eq!(count(&client.store, &sql), 0, "a feed row names {id}");
    }
    drop(client);
    let _ = std::fs::remove_dir_all(folder);
}

/// A take with much waiting looks at what the server changed, not at everything that waits.
#[test]
fn a_take_leaves_alone_what_the_server_did_not_change() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let items: Vec<TaskItem> = (0..50).map(|index| task(&server.store, &project, &format!("{index}"))).collect();
    client.sync(&server);
    for item in &items {
        for round in 0..4 {
            retitle(&client.store, &item.id, &format!("Mine {round}"));
        }
    }
    retitle(&server.store, &items[0].id, "Theirs");
    let asked = client.store.sync_request(1).unwrap();
    let answer = server.answer(&asked.request, &client.user).unwrap();
    let before = client.store.rows_written();
    client.take(&server, &asked, &answer);
    let written = client.store.rows_written() - before;
    assert!(written < 30, "{written} rows written for one item");
    assert!(items.iter().all(|item| title(&client.store, &item.id) == "Mine 3"));
}

#[test]
fn a_new_item_in_a_lane_retyped_there_has_the_lanes_status() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    client.sync(&server);
    let todo = lane(&server.store, &project, TaskStatus::Todo);
    let item = task(&client.store, &project, "New here");
    server.store.set_lane_status(todo.id, TaskStatus::Doing).unwrap();
    // Sends nothing yet, so the item still waits.
    let mut asked = client.store.sync_request(1).unwrap();
    asked.request.lines.clear();
    asked.last = asked.pushed;
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    let status = client.store.task(item.id).unwrap().unwrap().status;
    assert_eq!(status, TaskStatus::Doing);
    client.sync(&server);
    assert_same(&server, &client, "at the end");
}

/// The server's row takes the place of a link made here, which waits behind the delete of that row.
#[test]
fn an_outside_link_made_anew_here_stays_when_the_server_changes_the_old_one() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    server.store.connect_task(item.id.clone(), "github".into(), "o/r#1".into(), String::new()).unwrap();
    client.sync(&server);
    client.store.disconnect_task(item.id.clone(), "github".into()).unwrap();
    client.store.connect_task(item.id.clone(), "github".into(), "o/r#2".into(), String::new()).unwrap();
    server.store.set_outside_state(item.id.clone(), "github".into(), "{\"a\":1}".into()).unwrap();
    let mut asked = client.store.sync_request(1).unwrap();
    asked.request.lines.clear();
    asked.last = asked.pushed;
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    let links = select(&client.store, "SELECT outside_id FROM outside_link");
    assert_eq!(links, [[json!("o/r#2")]]);
}

/// A file can bring an item that is here with another number.
#[test]
fn a_waiting_number_from_a_file_makes_way_for_the_servers() {
    let (server, project, [mut client]) = team([SyncRole::Member]);
    let item = task(&server.store, &project, "Item");
    client.sync(&server);
    let file = client.store.export_json().unwrap().replace("\"number\": 1,", "\"number\": 7,");
    client.store.import_json(file, crate::transfer::ImportMode::Merge).unwrap();
    assert_eq!(client.store.task(item.id.clone()).unwrap().unwrap().number, 7);
    for index in 2..=7 {
        assert_eq!(task(&server.store, &project, "Theirs").number, index);
    }
    let mut asked = client.store.sync_request(1).unwrap();
    asked.request.lines.clear();
    asked.last = asked.pushed;
    let answer = server.answer(&asked.request, &client.user).unwrap();
    client.take(&server, &asked, &answer);
    assert_eq!(count(&client.store, "SELECT count(DISTINCT number) FROM task"), 7);
    client.sync(&server);
    assert_eq!(client.store.task(item.id).unwrap().unwrap().number, 1);
    assert_same(&server, &client, "at the end");
}
