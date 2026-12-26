//! The JSON bridge the desktop app uses to reach the store: a method by name, with JSON arguments.
//! Every model already serializes with serde, so a new store method needs one line in [`dispatch`]
//! and nothing else changes shape.
//!
//! A call answers `{"ok": <value>}` or `{"error": {"kind": "...", "message": "..."}}`. Kinds are
//! `storage`, `not_found`, `invalid_input`, `import` (the [`CoreError`] cases), and `bad_call` for a
//! method or argument the bridge doesn't know.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::connector::app::ConnectorHub;
use crate::error::CoreError;
use crate::model::{
    AgentSession, Cycle, LinkKind, Module, NewProject, PinKind, Project, SwimlaneMove, TaskItem, TaskLabel, TaskStatus,
};
use crate::scope::Hidden;
use crate::store::ProjectStore;
use crate::transfer::ImportMode;

/// Runs `method` on `store` and answers as the module docs say.
pub fn call(store: &Arc<ProjectStore>, method: &str, arguments: &Value) -> Value {
    call_hiding(store, method, arguments, &Hidden::new())
}

/// Runs `method` for a caller who must not learn about the `hidden` projects: lists, search, links,
/// and History leave them out. It doesn't check the ids in the arguments; the server does that before,
/// with [`ProjectStore::projects_of`].
pub fn call_hiding(store: &ProjectStore, method: &str, arguments: &Value, hidden: &Hidden) -> Value {
    answer(dispatch(store, method, arguments, hidden))
}

/// Runs `method` on the open store's connectors, answering like [`call`]. Setting values cross as
/// JSON text (`value_json`). `check`, `options`, `run_action`, `remove` and `reset` wait for the
/// connector's program: call them off the main thread.
pub fn connector_call(hub: &ConnectorHub, method: &str, arguments: &Value) -> Value {
    answer(connector_dispatch(hub, method, arguments))
}

fn answer(result: Result<Result<Value, CoreError>, String>) -> Value {
    match result {
        Ok(Ok(value)) => json!({ "ok": value }),
        Ok(Err(error)) => {
            let kind = match &error {
                CoreError::Storage { .. } => "storage",
                CoreError::NotFound { .. } => "not_found",
                CoreError::InvalidInput { .. } => "invalid_input",
                CoreError::Import { .. } => "import",
            };
            json!({ "error": { "kind": kind, "message": error.to_string() } })
        }
        Err(message) => bad_call(&message),
    }
}

/// The outer `Result` is a bad call (unknown method, missing or malformed argument); the inner one is
/// the store's own answer.
fn dispatch(
    store: &ProjectStore,
    method: &str,
    args: &Value,
    hidden: &Hidden,
) -> Result<Result<Value, CoreError>, String> {
    let a = Args(args);
    Ok(match method {
        "projects" => to_json(store.projects_hiding(a.get("include_archived")?, hidden)),
        "create_project" => to_json(store.create_project(a.get("name")?)),
        "create_project_from" => to_json(store.create_project_from(a.get::<NewProject>("draft")?)),
        "suggest_project_key" => to_json(store.suggest_project_key(a.get("name")?)),
        "rename_project" => to_json(store.rename_project(a.get("id")?, a.get("name")?)),
        "update_project" => to_json(store.update_project(a.get::<Project>("project")?)),
        "save_project_settings" => to_json(store.save_project_settings(
            a.get::<Project>("project")?,
            a.get::<Vec<TaskLabel>>("labels")?,
            a.get("new_label_name")?,
            a.get("new_label_color")?,
            a.get("repository")?,
        )),
        "project_repository" => to_json(store.project_repository(a.get("project_id")?)),
        "commit_details" => to_json(store.commit_details(a.get("project_id")?, a.get("id")?)),
        "move_project" => to_json(store.move_project_hiding(a.get("id")?, a.get("index")?, hidden)),
        "set_project_archived" => to_json(store.set_project_archived(a.get("id")?, a.get("archived")?)),
        "delete_project" => to_json(store.delete_project(a.get("id")?)),

        "labels" => to_json(store.labels(a.get("project_id")?)),
        "create_label" => to_json(store.create_label(a.get("project_id")?, a.get("name")?, a.get("color")?)),
        "update_label" => to_json(store.update_label(a.get::<TaskLabel>("label")?)),
        "delete_label" => to_json(store.delete_label(a.get("id")?)),
        "set_task_labels" => to_json(store.set_task_labels(a.get("task_id")?, a.get("label_ids")?)),

        "lanes" => to_json(store.lanes(a.get("project_id")?)),
        "create_lane" => {
            to_json(store.create_lane(a.get("project_id")?, a.get("name")?, a.get::<TaskStatus>("status")?))
        }
        "rename_lane" => to_json(store.rename_lane(a.get("id")?, a.get("name")?)),
        "set_lane_status" => to_json(store.set_lane_status(a.get("id")?, a.get::<TaskStatus>("status")?)),
        "move_lane" => to_json(store.move_lane(a.get("id")?, a.get("index")?)),
        "lane_receiving_tasks" => to_json(store.lane_receiving_tasks(a.get("id")?)),
        "delete_lane" => to_json(store.delete_lane(a.get("id")?, a.get("move_tasks_to")?)),

        "tasks" => to_json(store.tasks(a.get("project_id")?)),
        "task" => to_json(store.task_hiding(a.get("id")?, hidden)),
        "create_task" => to_json(store.create_task(a.get("lane_id")?, a.get("title")?, a.get("at_top")?)),
        "update_task" => {
            // A caller may leave the commit fields out.
            // Omission preserves the stored reference; explicit null still unlinks it.
            let update_commit = args.get("task").and_then(|task| task.get("commit_id")).is_some();
            to_json(store.update_task_fields(a.get::<TaskItem>("task")?, update_commit))
        }
        "update_task_from" => to_json(store.update_task_from(a.get::<TaskItem>("base")?, a.get::<TaskItem>("task")?)),
        "move_task" => to_json(store.move_task(a.get("id")?, a.get("lane_id")?, a.get("index")?)),
        "move_task_to_swimlane" => to_json(store.move_task_to_swimlane(
            a.get("id")?,
            a.get("lane_id")?,
            a.get("index")?,
            a.optional::<SwimlaneMove>("swimlane")?,
        )),
        "set_task_status" => to_json(store.set_task_status(a.get("id")?, a.get::<TaskStatus>("status")?)),
        "delete_task" => to_json(store.delete_task(a.get("id")?)),
        "archive_task" => to_json(store.archive_task(a.get("id")?)),
        "restore_task" => to_json(store.restore_task(a.get("id")?)),
        "claim_task" => to_json(store.claim_task(
            a.get("id")?,
            a.get("agent")?,
            a.optional("claim")?,
            a.optional("force")?.unwrap_or(false),
        )),
        "release_task" => to_json(store.release_task(a.get("id")?, a.optional("agent")?, a.optional("claim")?)),
        "set_agent_session" => to_json(store.set_agent_session(
            a.get("id")?,
            a.get::<AgentSession>("session")?,
            a.optional("agent")?,
            a.optional("claim")?,
        )),
        "archived_tasks" => to_json(store.archived_tasks(a.get("project_id")?)),
        "task_history" => to_json(store.task_history_hiding(a.get("task_id")?, hidden)),
        "restore_change" => to_json(store.restore_change_hiding(a.get("change")?, hidden)),

        "item_links" => to_json(store.item_links_hiding(a.get("task_id")?, hidden)),
        "create_item_link" => to_json(store.create_item_link_hiding(
            a.get("source_item")?,
            a.get::<LinkKind>("kind")?,
            a.get("target_item")?,
            a.get("target_ref")?,
            hidden,
        )),
        "delete_item_link" => to_json(store.delete_item_link(a.get("id")?)),
        "blocked_task_ids" => to_json(store.blocked_task_ids_hiding(a.get("project_id")?, hidden)),
        "outside_links" => to_json(store.outside_links_hiding(a.get("task_id")?, a.get("connector")?, hidden)),
        "outside_link" => to_json(store.outside_link(a.get("connector")?, a.get("outside_id")?)),
        "connect_task" => to_json(store.connect_task(
            a.get("task_id")?,
            a.get("connector")?,
            a.get("outside_id")?,
            a.optional::<String>("url")?.unwrap_or_default(),
        )),
        "set_outside_state" => {
            to_json(store.set_outside_state(a.get("task_id")?, a.get("connector")?, a.get("agreed")?))
        }
        "disconnect_task" => to_json(store.disconnect_task(a.get("task_id")?, a.get("connector")?)),
        "connector_state" => to_json(store.connector_state(a.get("connector")?)),
        "set_connector_state" => to_json(store.set_connector_state(
            a.get("connector")?,
            a.optional("set")?.unwrap_or_default(),
            a.optional("unset")?.unwrap_or_default(),
            a.optional("clear")?.unwrap_or_default(),
        )),

        "search" => to_json(store.search_hiding(a.get("query")?, a.get("limit")?, hidden)),
        "search_tasks" => {
            to_json(store.search_hiding(a.get("query")?, a.get("limit")?, hidden).map(|found| found.tasks))
        }

        "cycles" => to_json(store.cycles(a.get("project_id")?)),
        "create_cycle" => {
            to_json(store.create_cycle(a.get("project_id")?, a.get("name")?, a.get("start_date")?, a.get("end_date")?))
        }
        "update_cycle" => to_json(store.update_cycle(a.get::<Cycle>("cycle")?)),
        "delete_cycle" => to_json(store.delete_cycle(a.get("id")?)),

        "modules" => to_json(store.modules(a.get("project_id")?)),
        "create_module" => to_json(store.create_module(a.get("project_id")?, a.get("name")?, a.get("description")?)),
        "update_module" => to_json(store.update_module(a.get::<Module>("module")?)),
        "delete_module" => to_json(store.delete_module(a.get("id")?)),

        "pins" => to_json(store.pins(a.get("project_id")?)),
        "pin_item" => to_json(store.pin_item(a.get::<PinKind>("kind")?, a.get("item_id")?)),
        "unpin_item" => to_json(store.unpin_item(a.get::<PinKind>("kind")?, a.get("item_id")?)),
        "move_pin" => to_json(store.move_pin(a.get("id")?, a.get("index")?)),

        "data_version" => to_json(store.data_version()),
        "export_json" => to_json(store.export_json()),
        "export_project_json" => to_json(store.export_project_json_hiding(a.get("project_id")?, hidden)),
        "sync_refused" => to_json(store.sync_refused()),
        "sync_clear_refused" => to_json(store.sync_clear_refused(&a.get::<Vec<i64>>("ids")?)),
        "import_json" => to_json(store.import_json(a.get("json")?, a.get::<ImportMode>("mode")?)),
        _ => return Err(format!("Unknown store method '{method}'.")),
    })
}

fn connector_dispatch(hub: &ConnectorHub, method: &str, args: &Value) -> Result<Result<Value, CoreError>, String> {
    let a = Args(args);
    Ok(match method {
        // Also starts them when no other process runs them (or the one that did has ended).
        "poll" => Ok(json!({ "runs": hub.start(), "generation": hub.generation() })),
        "list" => to_json(hub.list()),
        "project" => to_json(hub.project(a.get("id")?, a.get("project_id")?)),
        "inspect" => to_json(hub.inspect(a.get("folder")?)),
        "add" => to_json(hub.add(a.get("folder")?)),
        "remove" => to_json(hub.remove(a.get("id")?)),
        "reset" => to_json(hub.reset(a.get("id")?)),
        "set_value" => {
            to_json(hub.set_value(a.get("id")?, a.get("key")?, a.optional("value_json")?, a.optional("project_id")?))
        }
        "set_enabled" => to_json(hub.set_enabled(a.get("id")?, a.get("enabled")?, a.optional("project_id")?)),
        "set_every" => to_json(hub.set_every(a.get("id")?, a.optional("every")?)),
        "run_now" => to_json(hub.run_now(a.get("id")?)),
        "stop_run" => {
            hub.stop_run(a.get("id")?);
            Ok(Value::Null)
        }
        "check" => to_json(hub.check(a.get("id")?)),
        "options" => to_json(hub.options(a.get("id")?, a.get("name")?)),
        "run_action" => to_json(hub.run_action(a.get("id")?, a.get("action")?, a.optional("input")?)),
        "log" => to_json(hub.log(a.get("id")?)),
        _ => return Err(format!("Unknown connector method '{method}'.")),
    })
}

struct Args<'a>(&'a Value);

impl Args<'_> {
    fn get<T: DeserializeOwned>(&self, name: &str) -> Result<T, String> {
        let value = self.0.get(name).ok_or_else(|| format!("Missing argument '{name}'."))?;
        serde_json::from_value(value.clone()).map_err(|error| format!("Argument '{name}': {error}"))
    }

    /// An argument that may be left out or null.
    fn optional<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>, String> {
        match self.0.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(_) => self.get(name).map(Some),
        }
    }
}

fn to_json<T: serde::Serialize>(result: Result<T, CoreError>) -> Result<Value, CoreError> {
    result.and_then(|value| {
        serde_json::to_value(value).map_err(|error| CoreError::Storage { message: error.to_string() })
    })
}

fn bad_call(message: &str) -> Value {
    json!({ "error": { "kind": "bad_call", "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::IN_MEMORY;

    fn store() -> Arc<ProjectStore> {
        ProjectStore::open(IN_MEMORY.to_string()).unwrap()
    }

    fn ok(answer: Value) -> Value {
        assert!(answer.get("error").is_none(), "unexpected error: {answer}");
        answer["ok"].clone()
    }

    #[test]
    fn connectors_are_added_set_up_and_run_with_json() {
        let dir = std::env::temp_dir().join(format!("openboard-bridge-{}", uuid::Uuid::new_v4()));
        let source = dir.join("source");
        std::fs::create_dir_all(&source).unwrap();
        // A program per platform: it says how it was called, and `action wait` runs until stopped.
        let manifest = json!({
            "id": "echo", "name": "Echo", "version": "1.0.0",
            "run": { "macos": "run.sh", "linux": "run.sh", "windows": "run.cmd" },
            "mode": "manual", "permissions": ["read"], "check": true, "contract": 1,
            "settings": [{ "key": "size", "label": "Size", "type": "number", "required": true, "max": 9 }],
            "project_settings": [{ "key": "lane", "label": "Lane", "type": "lane" }]
        });
        std::fs::write(source.join("connector.json"), manifest.to_string()).unwrap();
        std::fs::write(
            source.join("run.cmd"),
            "@echo off\r\nif %1==check (echo {\"ok\": true, \"message\": \"Hello\"}& exit /b 0)\r\necho {\"status\": \"Ran\"}\r\n",
        )
        .unwrap();
        let script = source.join("run.sh");
        std::fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\ncase $1 in check) echo '{\"ok\": true, \"message\": \"Hello\"}' ;; *) echo '{\"status\": \"Ran\"}' ;; esac\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

        let path = dir.join("store.sqlite").to_string_lossy().into_owned();
        let store = ProjectStore::open(path.clone()).unwrap();
        let project = store.create_project("Web".into()).unwrap();
        let hub = ConnectorHub::new(store, path);
        let ask = |method: &str, args: Value| connector_call(&hub, method, &args);

        assert_eq!(ok(ask("list", Value::Null)), json!([]));
        let found = ok(ask("inspect", json!({ "folder": source })));
        assert_eq!((&found["name"], &found["installed_version"]), (&json!("Echo"), &Value::Null));
        assert_eq!(ok(ask("add", json!({ "folder": source })))["missing"], json!(["Size"]));
        assert_eq!(ask("run_now", json!({ "id": "echo" }))["error"]["kind"], "invalid_input");
        let size = |text: &str| ask("set_value", json!({ "id": "echo", "key": "size", "value_json": text }));
        assert_eq!(size("12")["error"]["kind"], "invalid_input");
        ok(size("3"));
        ok(ask("set_enabled", json!({ "id": "echo", "enabled": true, "project_id": project.id })));
        assert_eq!(ok(ask("project", json!({ "id": "echo", "project_id": project.id })))["enabled"], true);
        assert_eq!(ok(ask("check", json!({ "id": "echo" }))), json!({ "ok": true, "message": "Hello", "setting": "" }));

        let before = ok(ask("poll", Value::Null));
        assert_eq!(before["runs"], true);
        ok(ask("run_now", json!({ "id": "echo" })));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let ran = loop {
            let info = ok(ask("list", Value::Null))[0].clone();
            if info["last_run"]["status"] == "Ran" && info["running"] == false {
                break info;
            }
            assert!(std::time::Instant::now() < deadline, "the run never ended: {info}");
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert_eq!(ran["values"][0]["value_json"], "3.0");
        assert!(ok(ask("poll", Value::Null))["generation"].as_u64() > before["generation"].as_u64());
        assert!(ok(ask("log", json!({ "id": "echo" }))).as_str().unwrap().contains("--- exit 0 ---"));
        assert_eq!(ok(ask("remove", json!({ "id": "echo" }))), "");
        assert_eq!(ok(ask("list", Value::Null)), json!([]));
        assert_eq!(ask("nope", Value::Null)["error"]["kind"], "bad_call");
        hub.stop();
        drop(hub);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn move_task_to_swimlane_takes_the_swimlane_as_json() {
        let store = store();
        let project = store.create_project("Lanes".into()).unwrap();
        let lane = store.lanes(project.id.clone()).unwrap().remove(1);
        let task = store.create_task(lane.id.clone(), "Drop me".into(), false).unwrap();
        let module = store.create_module(project.id.clone(), "Checkout".into(), String::new()).unwrap();
        let label = store.create_label(project.id, "Bug".into(), "red".into()).unwrap();

        let by_module = json!({ "id": task.id, "lane_id": lane.id, "index": 0, "swimlane": { "by": "module", "module_id": module.id } });
        assert_eq!(ok(call(&store, "move_task_to_swimlane", &by_module))["module_id"], json!(module.id));
        let by_priority = json!({ "id": task.id, "lane_id": lane.id, "index": 0, "swimlane": { "by": "priority", "priority": "high" } });
        assert_eq!(ok(call(&store, "move_task_to_swimlane", &by_priority))["priority"], "high");
        let by_label = json!({ "id": task.id, "lane_id": lane.id, "index": 0,
            "swimlane": { "by": "label", "from_label_id": null, "to_label_id": label.id } });
        assert_eq!(ok(call(&store, "move_task_to_swimlane", &by_label))["label_ids"], json!([label.id]));
        let plain = json!({ "id": task.id, "lane_id": lane.id, "index": 0 });
        assert_eq!(ok(call(&store, "move_task_to_swimlane", &plain))["priority"], "high");
    }

    #[test]
    fn lane_receiving_tasks_names_the_lane_before_a_deleted_one() {
        let store = store();
        let project = store.create_project("Lanes".into()).unwrap();
        let lanes = store.lanes(project.id).unwrap();
        assert_eq!(ok(call(&store, "lane_receiving_tasks", &json!({ "id": lanes[2].id })))["id"], json!(lanes[1].id));
        let backlog = call(&store, "lane_receiving_tasks", &json!({ "id": lanes[0].id }));
        assert_eq!(backlog["error"]["kind"], "invalid_input");
    }

    #[test]
    fn task_reads_one_item_by_id_in_any_project() {
        let store = store();
        let project = store.create_project("Lookup".into()).unwrap();
        let lane = store.lanes(project.id).unwrap().remove(1);
        let task = store.create_task(lane.id, "Find me".into(), false).unwrap();
        assert_eq!(ok(call(&store, "task", &json!({ "id": task.id })))["title"], "Find me");
        store.archive_task(task.id.clone()).unwrap();
        assert_eq!(ok(call(&store, "task", &json!({ "id": task.id })))["title"], "Find me");
        assert_eq!(ok(call(&store, "task", &json!({ "id": "missing" }))), Value::Null);
    }

    #[test]
    fn project_repository_reads_the_linked_working_tree() {
        let store = store();
        let project = store.create_project("Repo".into()).unwrap();
        assert_eq!(ok(call(&store, "project_repository", &json!({ "project_id": project.id }))), Value::Null);
        let (path, _) = crate::git::test_repository();
        store.set_project_repository(project.id.clone(), Some(path.clone())).unwrap();
        let linked = ok(call(&store, "project_repository", &json!({ "project_id": project.id })));
        std::fs::remove_dir_all(&path).unwrap();
        assert!(linked.as_str().is_some_and(|linked| !linked.is_empty()));
    }

    #[test]
    fn commit_details_reads_a_commit_of_the_linked_working_tree() {
        let store = store();
        let project = store.create_project("Repo".into()).unwrap();
        let (path, id) = crate::git::test_repository();
        let args = json!({ "project_id": project.id, "id": &id[..7] });
        assert_eq!(call(&store, "commit_details", &args)["error"]["kind"], "invalid_input");
        store.set_project_repository(project.id.clone(), Some(path.clone())).unwrap();
        let shown = ok(call(&store, "commit_details", &args));
        std::fs::remove_dir_all(&path).unwrap();
        assert_eq!(shown["id"], json!(id));
        assert!(shown["text"].as_str().is_some_and(|text| text.contains("Fixture")));
        assert!(shown["repository"].as_str().is_some_and(|repository| !repository.is_empty()));
        assert_eq!(shown["github_url"], Value::Null);
    }

    #[test]
    fn task_updates_without_commit_fields_preserve_commit_metadata_but_explicit_null_clears_it() {
        let store = ProjectStore::open(":memory:".into()).unwrap();
        let project = store.create_project("Git bridge".into()).unwrap();
        let lane = store.lanes(project.id.clone()).unwrap().remove(0);
        let (path, id) = crate::git::test_repository();
        store.set_project_repository(project.id.clone(), Some(path.clone())).unwrap();
        let mut task = store.create_task(lane.id, "Before".into(), false).unwrap();
        task.commit_id = Some(id);
        let saved = store.update_task(task).unwrap();
        store.set_project_repository(project.id, None).unwrap();
        std::fs::remove_dir_all(path).unwrap();
        let mut partial = json!(saved);
        partial.as_object_mut().unwrap().remove("commit_id");
        partial.as_object_mut().unwrap().remove("commit_date");
        partial["title"] = json!("Edited");
        let updated = ok(call(&store, "update_task", &json!({"task": partial})));
        assert_eq!(updated["title"], "Edited");
        assert_eq!(updated["commit_id"], json!(saved.commit_id));
        assert_eq!(updated["commit_date"], json!(saved.commit_date));
        partial["commit_id"] = Value::Null;
        let cleared = ok(call(&store, "update_task", &json!({"task": partial})));
        assert!(cleared["commit_id"].is_null());
        assert!(cleared["commit_date"].is_null());
    }

    #[test]
    fn runs_store_methods_with_json_arguments() {
        let store = store();
        let project = ok(call(&store, "create_project", &json!({ "name": "Personal Website" })));
        assert_eq!(project["key"], "PW");
        let project_id = project["id"].as_str().unwrap();

        let lanes = ok(call(&store, "lanes", &json!({ "project_id": project_id })));
        let statuses: Vec<_> = lanes.as_array().unwrap().iter().map(|lane| lane["status"].clone()).collect();
        assert_eq!(statuses, [json!("backlog"), json!("todo"), json!("doing"), json!("done")]);

        let todo = lanes[1]["id"].as_str().unwrap();
        let mut task = ok(call(&store, "create_task", &json!({ "lane_id": todo, "title": "Write", "at_top": false })));
        assert_eq!(task["priority"], "none");
        task["priority"] = json!("high");
        task["due_date"] = json!("2026-12-01");
        let saved = ok(call(&store, "update_task", &json!({ "task": task })));
        assert_eq!(saved["priority"], "high");
        assert_eq!(saved["due_date"], "2026-12-01");
        let mut stale = task.clone();
        stale["priority"] = json!("none");
        let mut renamed = stale.clone();
        renamed["title"] = json!("Write more");
        let patched = ok(call(&store, "update_task_from", &json!({ "base": stale, "task": renamed })));
        assert_eq!((&patched["title"], &patched["priority"]), (&json!("Write more"), &json!("high")));

        let found = ok(call(&store, "search", &json!({ "query": "write", "limit": 10 })));
        assert_eq!(found["tasks"].as_array().unwrap().len(), 1);

        let history = ok(call(&store, "task_history", &json!({ "task_id": saved["id"] })));
        assert!(history.as_array().unwrap().iter().any(|change| change["field"] == "priority"));
        // Each entry carries its number; restoring the title entry sets that title again.
        let seq = history.as_array().unwrap().iter().find(|change| change["field"] == "title").unwrap()["seq"].clone();
        assert!(ok(call(&store, "restore_change", &json!({ "change": format!("t{seq}") }))).is_null());
        assert!(call(&store, "restore_change", &json!({ "change": "t0" })).get("error").is_some());

        let exported = ok(call(&store, "export_json", &Value::Null));
        let fresh = self::store();
        let summary = ok(call(&fresh, "import_json", &json!({ "json": exported, "mode": "replace" })));
        assert_eq!(summary, json!({ "projects": 1, "tasks": 1 }));
    }

    #[test]
    fn links_items_to_each_other_and_to_outside_items() {
        let store = store();
        let project = ok(call(&store, "create_project", &json!({ "name": "Website" })));
        let lanes = ok(call(&store, "lanes", &json!({ "project_id": project["id"] })));
        let todo = lanes[1]["id"].as_str().unwrap();
        let a = ok(call(&store, "create_task", &json!({ "lane_id": todo, "title": "A", "at_top": false })));
        let b = ok(call(&store, "create_task", &json!({ "lane_id": todo, "title": "B", "at_top": false })));

        let blocks = json!({ "source_item": a["id"], "kind": "blocks", "target_item": b["id"], "target_ref": null });
        let link = ok(call(&store, "create_item_link", &blocks));
        assert_eq!(call(&store, "create_item_link", &blocks)["error"]["kind"], "invalid_input");
        assert_eq!(ok(call(&store, "item_links", &json!({ "task_id": b["id"] }))).as_array().unwrap().len(), 1);
        assert_eq!(ok(call(&store, "blocked_task_ids", &json!({ "project_id": null }))), json!([b["id"]]));
        assert!(ok(call(&store, "delete_item_link", &json!({ "id": link["id"] }))).is_null());
        assert_eq!(ok(call(&store, "item_links", &json!({ "task_id": null }))), json!([]));

        let connect = json!({ "task_id": a["id"], "connector": "github", "outside_id": "o/r#24", "url": "https://x" });
        let outside = ok(call(&store, "connect_task", &connect));
        assert_eq!((&outside["connector"], &outside["outside_id"]), (&json!("github"), &json!("o/r#24")));
        let taken = json!({ "task_id": b["id"], "connector": "github", "outside_id": "o/r#24" });
        assert_eq!(call(&store, "connect_task", &taken)["error"]["kind"], "invalid_input");
        let found = ok(call(&store, "outside_link", &json!({ "connector": "github", "outside_id": "o/r#24" })));
        assert_eq!(found["task_id"], a["id"]);
        let state = json!({ "task_id": a["id"], "connector": "github", "agreed": "{\"title\":\"A\"}" });
        assert_eq!(ok(call(&store, "set_outside_state", &state))["agreed"], "{\"title\":\"A\"}");
        let all = ok(call(&store, "outside_links", &json!({ "task_id": null, "connector": "github" })));
        assert_eq!(all.as_array().unwrap().len(), 1);
        let gone = json!({ "task_id": a["id"], "connector": "github" });
        assert!(ok(call(&store, "disconnect_task", &gone)).is_null());
        assert!(ok(call(&store, "outside_link", &json!({ "connector": "github", "outside_id": "o/r#24" }))).is_null());

        let saved = json!({ "connector": "github", "set": { "position": "12", "cursor": "\"abc\"" } });
        assert_eq!(ok(call(&store, "set_connector_state", &saved))["position"], "12");
        let state = ok(call(&store, "connector_state", &json!({ "connector": "GitHub" })));
        assert_eq!(state, json!({ "position": "12", "cursor": "\"abc\"" }));
        let cleared = json!({ "connector": "github", "clear": true });
        assert_eq!(ok(call(&store, "set_connector_state", &cleared)), json!({}));
    }

    #[test]
    fn claims_and_releases_tasks_for_agents() {
        let store = store();
        let project = ok(call(&store, "create_project", &json!({ "name": "Website" })));
        let lanes = ok(call(&store, "lanes", &json!({ "project_id": project["id"] })));
        let task =
            ok(call(&store, "create_task", &json!({ "lane_id": lanes[1]["id"], "title": "Ship", "at_top": false })));

        let claimed = ok(call(&store, "claim_task", &json!({ "id": task["id"], "agent": "Claude" })));
        assert_eq!((claimed["agent"].clone(), claimed["agent_session"].clone()), (json!("claude"), json!("working")));
        assert_eq!(claimed["status"], "doing");
        let refused = call(&store, "claim_task", &json!({ "id": task["id"], "agent": "codex" }));
        assert_eq!(refused["error"]["kind"], "invalid_input");

        let blocked = ok(call(&store, "set_agent_session", &json!({ "id": task["id"], "session": "blocked" })));
        assert_eq!(blocked["agent_session"], "blocked");
        let released = ok(call(&store, "release_task", &json!({ "id": task["id"], "agent": null })));
        assert_eq!((released["agent"].clone(), released["agent_session"].clone()), (json!("claude"), json!("idle")));
        let taken = ok(call(&store, "claim_task", &json!({ "id": task["id"], "agent": "codex", "force": false })));
        assert_eq!(taken["agent"], "codex");
    }

    #[test]
    fn creates_a_project_from_a_draft() {
        let store = store();
        let draft = json!({
            "name": "Apartment Move", "key": "", "icon": "house.fill", "color": "",
            "theme_colors": ["#f2a65a"], "theme_mode": "dark", "theme_intensity": 60, "theme_grain": 10
        });
        let project = ok(call(&store, "create_project_from", &json!({ "draft": draft })));
        assert_eq!(project["key"], "AM");
        assert_eq!(project["theme_colors"], json!(["#F2A65A"]));
        assert_eq!(project["theme_mode"], "dark");
    }

    #[test]
    fn suggests_a_free_key_and_reorders_projects() {
        let store = store();
        let first = ok(call(&store, "create_project", &json!({ "name": "Website" })));
        assert_eq!(first["key"], "WEB");
        assert_eq!(ok(call(&store, "suggest_project_key", &json!({ "name": "Website" }))), "WEB2");
        let second = ok(call(&store, "create_project", &json!({ "name": "Mobile App" })));
        let moved = ok(call(&store, "move_project", &json!({ "id": second["id"], "index": 0 })));
        let names: Vec<&str> = moved.as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Mobile App", "Website"]);
    }

    #[test]
    fn saves_a_project_theme() {
        let store = store();
        let mut project = ok(call(&store, "create_project", &json!({ "name": "Website" })));
        project["theme_colors"] = json!(["#0090ff", " #8e4ec6 "]);
        project["theme_mode"] = json!("light");
        project["theme_intensity"] = json!(130);
        project["theme_grain"] = json!(25);
        let saved = ok(call(&store, "update_project", &json!({ "project": project })));
        assert_eq!(saved["theme_colors"], json!(["#0090FF", "#8E4EC6"]));
        assert_eq!(
            (saved["theme_mode"].clone(), saved["theme_intensity"].clone(), saved["theme_grain"].clone()),
            (json!("light"), json!(100), json!(25))
        );
        let listed = ok(call(&store, "projects", &json!({ "include_archived": false })));
        assert_eq!(listed[0]["theme_colors"], saved["theme_colors"]);

        project["theme_colors"] = json!(["#000000", "#111111", "#222222", "#333333"]);
        let refused = call(&store, "update_project", &json!({ "project": project }));
        assert!(refused["error"]["message"].as_str().is_some_and(|m| m.contains("at most 3 colors")), "{refused}");
    }

    #[test]
    fn reports_store_errors_by_kind() {
        let store = store();
        let answer = call(&store, "delete_task", &json!({ "id": "missing" }));
        assert_eq!(answer["error"]["kind"], "not_found");
        let answer = call(&store, "create_project", &json!({ "name": "  " }));
        assert_eq!(answer["error"]["kind"], "invalid_input");
    }

    #[test]
    fn refuses_unknown_methods_and_bad_arguments() {
        let store = store();
        assert_eq!(call(&store, "drop_everything", &Value::Null)["error"]["kind"], "bad_call");
        assert_eq!(call(&store, "lanes", &json!({}))["error"]["kind"], "bad_call");
        assert_eq!(
            call(&store, "move_task", &json!({ "id": "x", "lane_id": "y", "index": -1 }))["error"]["kind"],
            "bad_call"
        );
    }

    #[test]
    fn saves_project_settings_in_one_call() {
        let store = store();
        let project = ok(call(&store, "create_project", &json!({ "name": "Website" })));
        let mut label =
            ok(call(&store, "create_label", &json!({ "project_id": project["id"], "name": "Bug", "color": "red" })));
        label["name"] = json!("Defect");
        let args = json!({ "project": project, "labels": [label], "new_label_name": "Design", "new_label_color": "pink", "repository": null });
        ok(call(&store, "save_project_settings", &args));
        let labels = ok(call(&store, "labels", &json!({ "project_id": project["id"] })));
        let names: Vec<_> = labels.as_array().unwrap().iter().map(|label| label["name"].clone()).collect();
        assert_eq!(names, [json!("Defect"), json!("Design")]);
    }
}
