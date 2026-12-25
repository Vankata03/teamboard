use openboard_core::ProjectStore;
use serde_json::{Value, json};

use crate::support::{Client, Items, TestServer, id};

/// The contract's table, with arguments that name `items` for each method. `true` for those whose
/// arguments name something in a project.
fn viewer_methods(items: &Items) -> Vec<(&'static str, Value, bool)> {
    let project = json!({ "project_id": items.project["id"] });
    let task = json!({ "task_id": items.task["id"] });
    vec![
        ("projects", json!({ "include_archived": true }), false),
        ("search", json!({ "query": "first", "limit": 10 }), false),
        ("search_tasks", json!({ "query": "first", "limit": 10 }), false),
        ("task", json!({ "id": items.task["id"] }), false),
        ("labels", project.clone(), true),
        ("lanes", project.clone(), true),
        ("lane_receiving_tasks", json!({ "id": items.doing }), true),
        ("tasks", project.clone(), true),
        ("archived_tasks", project.clone(), true),
        ("task_history", task.clone(), true),
        ("item_links", task.clone(), true),
        ("blocked_task_ids", project.clone(), true),
        ("outside_links", json!({ "task_id": items.task["id"], "connector": null }), true),
        ("cycles", project.clone(), true),
        ("modules", project.clone(), true),
        ("pins", project.clone(), true),
        ("project_repository", project, true),
    ]
}

fn member_methods(items: &Items) -> Vec<(&'static str, Value, bool)> {
    let Items { project, todo, doing, done, task, other, label, module, cycle, pin, link, change } = items;
    let project_id = &project["id"];
    let mut edited = task.clone();
    edited["title"] = json!("Edited");
    let mut edited_again = edited.clone();
    edited_again["title"] = json!("Edited again");
    let draft = json!({ "name": "New", "key": "", "icon": "", "color": "", "theme_colors": [], "theme_mode": "auto",
        "theme_intensity": 50, "theme_grain": 0 });
    let settings = json!({ "project": project, "labels": [label], "new_label_name": "", "new_label_color": "",
        "repository": null });
    let swimlane = json!({ "id": task["id"], "lane_id": todo, "index": 0,
        "swimlane": { "by": "label", "from_label_id": null, "to_label_id": label["id"] } });
    let named = |mut value: Value| {
        value["name"] = json!("Renamed");
        value
    };
    // In an order in which each still finds what it names.
    vec![
        ("create_project", json!({ "name": "New" }), false),
        ("create_project_from", json!({ "draft": draft }), false),
        ("suggest_project_key", json!({ "name": "New" }), false),
        ("rename_project", json!({ "id": project_id, "name": "Renamed" }), true),
        ("update_project", json!({ "project": project }), true),
        ("save_project_settings", settings, true),
        ("set_project_archived", json!({ "id": project_id, "archived": false }), true),
        ("move_project", json!({ "id": project_id, "index": 0 }), true),
        ("create_label", json!({ "project_id": project_id, "name": "L", "color": "red" }), true),
        ("update_label", json!({ "label": named(label.clone()) }), true),
        ("set_task_labels", json!({ "task_id": task["id"], "label_ids": [label["id"]] }), true),
        ("create_lane", json!({ "project_id": project_id, "name": "Review", "status": "doing" }), true),
        ("rename_lane", json!({ "id": todo, "name": "Next" }), true),
        ("set_lane_status", json!({ "id": todo, "status": "todo" }), true),
        ("move_lane", json!({ "id": todo, "index": 0 }), true),
        ("create_task", json!({ "lane_id": todo, "title": "T", "at_top": true }), true),
        ("update_task", json!({ "task": edited }), true),
        ("update_task_from", json!({ "base": edited, "task": edited_again }), true),
        ("move_task", json!({ "id": task["id"], "lane_id": doing, "index": 0 }), true),
        ("move_task_to_swimlane", swimlane, true),
        ("set_task_status", json!({ "id": task["id"], "status": "doing" }), true),
        ("archive_task", json!({ "id": task["id"] }), true),
        ("restore_task", json!({ "id": task["id"] }), true),
        ("release_task", json!({ "id": task["id"] }), true),
        ("restore_change", json!({ "change": change }), true),
        ("delete_item_link", json!({ "id": link["id"] }), true),
        (
            "create_item_link",
            json!({ "source_item": task["id"], "kind": "relates", "target_item": other["id"], "target_ref": null }),
            true,
        ),
        (
            "create_cycle",
            json!({ "project_id": project_id, "name": "C", "start_date": "2026-01-01", "end_date": "2026-01-02" }),
            true,
        ),
        ("update_cycle", json!({ "cycle": named(cycle.clone()) }), true),
        ("create_module", json!({ "project_id": project_id, "name": "M", "description": "" }), true),
        ("update_module", json!({ "module": named(module.clone()) }), true),
        // Archiving took the task's own pin, so `pin` is replaced by the caller.
        ("move_pin", json!({ "id": pin["id"], "index": 0 }), true),
        ("pin_item", json!({ "kind": "cycle", "item_id": cycle["id"] }), true),
        ("unpin_item", json!({ "kind": "cycle", "item_id": cycle["id"] }), true),
        ("delete_cycle", json!({ "id": cycle["id"] }), true),
        ("delete_module", json!({ "id": module["id"] }), true),
        ("delete_label", json!({ "id": label["id"] }), true),
        ("delete_lane", json!({ "id": done, "move_tasks_to": todo }), true),
        ("delete_task", json!({ "id": task["id"] }), true),
    ]
}

const NEVER: [&str; 13] = [
    "data_version",
    "commit_details",
    "claim_task",
    "set_agent_session",
    "connect_task",
    "outside_link",
    "set_outside_state",
    "disconnect_task",
    "connector_state",
    "set_connector_state",
    "export_json",
    "export_project_json",
    "import_json",
];

struct Team {
    server: TestServer,
    owner: Client,
    workspace: String,
}

fn team() -> Team {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    Team { server, owner, workspace }
}

impl Team {
    fn grant(&mut self, who: &mut Client, project: &Value, role: Value) {
        let path = format!("/workspaces/{}/grants/{}/{}", self.workspace, who.user_id(), id(project));
        self.owner.put(&path, json!({ "role": role })).ok();
    }
}

#[test]
fn each_role_calls_what_the_table_says() {
    let Team { mut owner, workspace, server } = team();
    for role in ["viewer", "member", "admin", "owner"] {
        let items = Items::make(&mut owner, &workspace, &format!("For {role}"));
        let mut client = if role == "owner" { owner.clone() } else { owner.bring(&workspace, role, role) };
        for (method, arguments, _) in viewer_methods(&items) {
            client.call(&workspace, method, arguments).ok();
        }
        for (method, mut arguments, _) in member_methods(&items) {
            if method == "move_pin" && role != "viewer" {
                let pin = json!({ "kind": "module", "item_id": items.module["id"] });
                arguments["id"] = client.call(&workspace, "pin_item", pin).ok()["id"].clone();
            }
            let reply = client.call(&workspace, method, arguments);
            let expected = if role == "viewer" { "forbidden" } else { "ok" };
            assert_eq!(reply.kind(), expected, "{role} {method}: {reply:?}");
        }
        let deleted = client.call(&workspace, "delete_project", json!({ "id": items.project["id"] }));
        deleted.refused(if ["viewer", "member"].contains(&role) { "forbidden" } else { "ok" });
        for method in NEVER {
            client.call(&workspace, method, json!({})).refused("bad_call");
        }
    }
    let mut stranger = server.client();
    stranger.call(&workspace, "projects", json!({ "include_archived": true })).refused("signed_out");
}

#[test]
fn a_grant_of_none_hides_a_project_from_every_method() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let hidden = Items::make(&mut team.owner, &workspace, "Hidden");
    let shown = Items::make(&mut team.owner, &workspace, "Shown");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    team.grant(&mut member, &hidden.project, json!("none"));

    let missing = member.call(&workspace, "lanes", json!({ "project_id": "nope" }));
    let mut messages = Vec::new();
    for (method, arguments, names_project) in viewer_methods(&hidden).into_iter().chain(member_methods(&hidden)) {
        let reply = member.call(&workspace, method, arguments);
        if names_project {
            assert_eq!(reply.kind(), "not_found", "{method}: {reply:?}");
            messages.push(reply.text.clone());
        }
        for secret in ["Hidden", "HID"] {
            assert!(!reply.text.contains(secret), "{method}: {reply:?}");
        }
    }
    // The same words as for an id that doesn't exist, with the id the client sent.
    let asked = member.call(&workspace, "lanes", json!({ "project_id": hidden.project["id"] }));
    assert_eq!(asked.text, missing.text.replace("nope", id(&hidden.project)));
    assert_eq!(member.call(&workspace, "task", json!({ "id": hidden.task["id"] })).ok(), Value::Null);
    let asked = member.get(&format!("/workspaces/{workspace}/export?project={}", id(&hidden.project)));
    asked.refused("not_found");

    let list = member.call(&workspace, "projects", json!({ "include_archived": true })).ok();
    assert!(list.as_array().unwrap().iter().all(|project| project["id"] != hidden.project["id"]));
    let moved = member.call(&workspace, "move_project", json!({ "id": shown.project["id"], "index": 0 }));
    assert!(!moved.text.contains(id(&hidden.project)), "{moved:?}");
    let found = member.call(&workspace, "search", json!({ "query": "first", "limit": 1 })).ok();
    assert_eq!(found["tasks"][0]["id"], shown.task["id"]);
    // Removing the grant opens it again, at once.
    team.grant(&mut member, &hidden.project, Value::Null);
    member.call(&workspace, "lanes", json!({ "project_id": hidden.project["id"] })).ok();
}

#[test]
fn a_viewer_grant_leaves_reading() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let items = Items::make(&mut team.owner, &workspace, "Read");
    let open = Items::make(&mut team.owner, &workspace, "Open");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    team.grant(&mut member, &items.project, json!("viewer"));
    for (method, arguments, _) in viewer_methods(&items) {
        member.call(&workspace, method, arguments).ok();
    }
    for (method, arguments, names_project) in member_methods(&items) {
        let reply = member.call(&workspace, method, arguments);
        assert_eq!(reply.kind(), if names_project { "forbidden" } else { "ok" }, "{method}: {reply:?}");
    }
    member.call(&workspace, "create_task", json!({ "lane_id": open.todo, "title": "T", "at_top": true })).ok();

    // A grant never widens a role, and doesn't narrow an admin.
    let mut viewer = team.owner.bring(&workspace, "vi", "viewer");
    team.grant(&mut viewer, &open.project, json!("member"));
    let create = json!({ "lane_id": open.todo, "title": "T", "at_top": true });
    viewer.call(&workspace, "create_task", create.clone()).refused("forbidden");
    let mut admin = team.owner.bring(&workspace, "ad", "admin");
    team.grant(&mut admin, &open.project, json!("none"));
    admin.call(&workspace, "create_task", create).ok();
}

#[test]
fn people_learn_which_projects_a_grant_makes_read_only() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let mut project = |name: &str| team.owner.call(&workspace, "create_project", json!({ "name": name })).ok();
    let (read, hidden, open) = (project("Read"), project("Hidden"), project("Open"));
    let mut member = team.owner.bring(&workspace, "bo", "member");
    let read_only = |client: &mut Client| client.get("/me").ok()["workspaces"][0]["read_only"].clone();
    assert_eq!(read_only(&mut member), json!([]));
    team.grant(&mut member, &read, json!("viewer"));
    team.grant(&mut member, &hidden, json!("none"));
    team.grant(&mut member, &open, json!("member"));
    assert_eq!(read_only(&mut member), json!([read["id"]]));
    // Nothing in the answer tells of a hidden project, nor of other people's grants.
    assert!(!member.get("/me").text.contains(id(&hidden)));
    assert_eq!(read_only(&mut team.owner), json!([]));
    assert_eq!(read_only(&mut team.owner.bring(&workspace, "cy", "member")), json!([]));

    // Every answer with a `Me` has it, and it follows the grant and the role.
    let again = member.sign_in("bo@example.com", crate::support::PASSWORD).ok();
    assert_eq!(again["workspaces"][0]["read_only"], json!([read["id"]]));
    team.grant(&mut member, &hidden, json!("viewer"));
    assert_eq!(read_only(&mut member).as_array().unwrap().len(), 2);
    let path = format!("/workspaces/{workspace}/members/{}", member.user_id());
    team.owner.patch(&path, json!({ "role": "admin" })).ok();
    assert_eq!(read_only(&mut member), json!([]));
    team.owner.patch(&path, json!({ "role": "member" })).ok();
    team.grant(&mut member, &hidden, Value::Null);
    team.grant(&mut member, &read, Value::Null);
    assert_eq!(read_only(&mut member), json!([]));
}

#[test]
fn ids_of_another_project_carry_nothing_past_a_grant() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let hidden = Items::make(&mut team.owner, &workspace, "Hidden");
    let open = Items::make(&mut team.owner, &workspace, "Open");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    team.grant(&mut member, &hidden.project, json!("none"));
    let with = |value: &Value, field: &str, new: &Value| {
        let mut value = value.clone();
        value[field] = new.clone();
        value
    };
    let (open_id, hidden_id) = (&open.project["id"], &hidden.project["id"]);
    let settings = |project: &Value, labels: Value| json!({ "project": project, "labels": labels, "new_label_name": "", "new_label_color": "", "repository": null });
    let swimlane =
        |swimlane: Value| json!({ "id": open.task["id"], "lane_id": open.todo, "index": 0, "swimlane": swimlane });
    let link = |source: &Value, target: &Value| json!({ "source_item": source["id"], "kind": "relates", "target_item": target["id"], "target_ref": null });
    for (method, arguments) in [
        // An object that says it's in the open project.
        ("update_task", json!({ "task": with(&hidden.task, "project_id", open_id) })),
        ("update_label", json!({ "label": with(&hidden.label, "project_id", open_id) })),
        ("update_module", json!({ "module": with(&hidden.module, "project_id", open_id) })),
        ("update_cycle", json!({ "cycle": with(&hidden.cycle, "project_id", open_id) })),
        ("update_task_from", json!({ "base": open.task, "task": with(&hidden.task, "project_id", open_id) })),
        // An open item that is given something hidden.
        ("update_task", json!({ "task": with(&open.task, "module_id", &hidden.module["id"]) })),
        ("update_task", json!({ "task": with(&open.task, "cycle_id", &hidden.cycle["id"]) })),
        ("update_task_from", json!({ "base": open.task, "task": with(&open.task, "module_id", &hidden.module["id"]) })),
        ("set_task_labels", json!({ "task_id": open.task["id"], "label_ids": [open.label["id"], hidden.label["id"]] })),
        ("save_project_settings", settings(&open.project, json!([hidden.label]))),
        ("move_task", json!({ "id": open.task["id"], "lane_id": hidden.todo, "index": 0 })),
        ("move_task", json!({ "id": hidden.task["id"], "lane_id": open.todo, "index": 0 })),
        ("move_task_to_swimlane", swimlane(json!({ "by": "module", "module_id": hidden.module["id"] }))),
        (
            "move_task_to_swimlane",
            swimlane(json!({ "by": "label", "from_label_id": null, "to_label_id": hidden.label["id"] })),
        ),
        ("delete_lane", json!({ "id": open.doing, "move_tasks_to": hidden.todo })),
        ("create_item_link", link(&open.task, &hidden.task)),
        ("create_item_link", link(&hidden.task, &open.task)),
    ] {
        let reply = member.call(&workspace, method, arguments.clone());
        assert_eq!(reply.kind(), "not_found", "{method} {arguments}: {reply:?}");
        assert!(!reply.text.contains("Hidden") && !reply.text.contains("HID"), "{reply:?}");
    }
    // A client's `project_id`, lane, and labels in a task it may edit move nothing.
    let mut sly = with(&open.task, "project_id", hidden_id);
    sly["lane_id"] = json!(hidden.todo);
    sly["label_ids"] = json!([hidden.label["id"]]);
    let saved = member.call(&workspace, "update_task", json!({ "task": sly })).ok();
    assert_eq!((&saved["project_id"], &saved["lane_id"]), (open_id, &json!(open.todo)));
    assert_eq!(saved["label_ids"], json!([]));
    // Lists in place of objects don't slip past the checks.
    member
        .call(&workspace, "update_label", json!({ "label": [hidden.label["id"], open_id, "X", "red", 0] }))
        .refused("bad_call");
    // Nothing hidden changed.
    let tasks = team.owner.call(&workspace, "tasks", json!({ "project_id": hidden_id })).ok();
    assert_eq!(tasks, json!([hidden.task, hidden.other]));
}

#[test]
fn links_and_history_do_not_name_hidden_items() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let hidden = Items::make(&mut team.owner, &workspace, "Hidden");
    let open = Items::make(&mut team.owner, &workspace, "Open");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    let across = json!({ "source_item": open.task["id"], "kind": "relates", "target_item": hidden.task["id"], "target_ref": null });
    let across = team.owner.call(&workspace, "create_item_link", across).ok();
    let blocks = json!({ "source_item": hidden.task["id"], "kind": "blocks", "target_item": open.task["id"], "target_ref": null });
    team.owner.call(&workspace, "create_item_link", blocks).ok();
    let task = json!({ "task_id": open.task["id"] });
    assert_eq!(member.call(&workspace, "item_links", task.clone()).ok().as_array().unwrap().len(), 3);
    team.grant(&mut member, &hidden.project, json!("none"));

    let all = json!({ "project_id": null, "task_id": null, "connector": null });
    assert_eq!(member.call(&workspace, "item_links", task.clone()).ok(), json!([open.link]));
    assert_eq!(member.call(&workspace, "item_links", all.clone()).ok(), json!([open.link]));
    assert_eq!(member.call(&workspace, "blocked_task_ids", all).ok(), json!([open.other["id"]]));
    let history = member.call(&workspace, "task_history", task);
    assert!(history.text.contains("blocks OPE-2") && !history.text.contains("HID"), "{history:?}");
    let export = member.get(&format!("/workspaces/{workspace}/export?project={}", id(&open.project)));
    assert!(export.text.contains("blocks OPE-2") && !export.text.contains("HID"), "{export:?}");
    member.call(&workspace, "delete_item_link", json!({ "id": across["id"] })).refused("not_found");

    // The entry that a deleted link left would bring it back.
    team.owner.call(&workspace, "delete_item_link", json!({ "id": across["id"] })).ok();
    for entry in 1..40 {
        let reply = member.call(&workspace, "restore_change", json!({ "change": format!("e{entry}") }));
        assert!(!reply.text.contains("Hidden") && !reply.text.contains("HID"), "{reply:?}");
    }
    let links = team.owner.call(&workspace, "item_links", json!({ "task_id": open.task["id"] })).ok();
    assert_eq!(links.as_array().unwrap().len(), 2, "{links}");
}

#[test]
fn a_blocking_loop_through_a_hidden_item_is_not_named() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let hidden = Items::make(&mut team.owner, &workspace, "Hidden");
    let open = Items::make(&mut team.owner, &workspace, "Open");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    team.grant(&mut member, &hidden.project, json!("none"));
    let blocks = |source: &Value, target: &Value| json!({ "source_item": source["id"], "kind": "blocks", "target_item": target["id"], "target_ref": null });
    let seen = member.call(&workspace, "create_item_link", blocks(&open.other, &open.task));
    assert!(seen.text.contains("blocking cycle"), "{seen:?}");
    team.owner.call(&workspace, "delete_item_link", json!({ "id": open.link["id"] })).ok();
    team.owner.call(&workspace, "create_item_link", blocks(&open.task, &hidden.task)).ok();
    team.owner.call(&workspace, "create_item_link", blocks(&hidden.task, &open.other)).ok();
    let refused = member.call(&workspace, "create_item_link", blocks(&open.other, &open.task));
    refused.refused("invalid_input");
    assert!(!refused.text.contains("cycle"), "{refused:?}");
}

#[test]
fn a_hidden_project_stays_hidden_from_somebody_who_leaves_and_returns() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let hidden = Items::make(&mut team.owner, &workspace, "Hidden");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    team.grant(&mut member, &hidden.project, json!("none"));
    let grants = format!("/workspaces/{workspace}/grants");
    let before = team.owner.get(&grants).ok();
    let spare = team.owner.invite(&workspace, "member");
    let user = member.user_id();
    member.delete(&format!("/workspaces/{workspace}/members/{user}")).ok();
    assert_eq!(team.owner.get(&grants).ok(), json!([]));
    member.post("/invites/accept", json!({ "token": spare })).ok();
    assert_eq!(member.call(&workspace, "projects", json!({ "include_archived": true })).ok(), json!([]));
    member.call(&workspace, "task", json!({ "id": hidden.task["id"] })).ok().as_null().unwrap();
    assert_eq!(team.owner.get(&grants).ok(), before);
}

#[test]
fn history_names_the_handle_and_no_client_can_change_that() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let items = Items::make(&mut team.owner, &workspace, "Website");
    let mut member = team.owner.bring(&workspace, "bo", "member");
    let mut task = items.task.clone();
    task["title"] = json!("Bo was here");
    member.call(&workspace, "update_task", json!({ "task": task, "actor": "ana" })).ok();
    let history = team.owner.call(&workspace, "task_history", json!({ "task_id": items.task["id"] })).ok();
    let title = history.as_array().unwrap().iter().find(|change| change["field"] == "title").unwrap();
    assert_eq!(title["actor"], "bo");
}

#[test]
fn grants_are_listed_for_projects_that_exist() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let project = team.owner.call(&workspace, "create_project", json!({ "name": "One" })).ok();
    let mut member = team.owner.bring(&workspace, "bo", "member");
    let user = member.user_id();
    let grants = format!("/workspaces/{workspace}/grants");
    let path = |user: &str, project: &str| format!("{grants}/{user}/{project}");
    team.grant(&mut member, &project, json!("viewer"));
    let grant = json!({ "user_id": user, "project_id": project["id"], "role": "viewer" });
    assert_eq!(team.owner.get(&grants).ok(), json!([grant]));
    team.owner.put(&path(&user, "nope"), json!({ "role": "none" })).refused("not_found");
    team.owner.put(&path("nobody", id(&project)), json!({ "role": "none" })).refused("not_found");
    team.owner.put(&path(&user, id(&project)), json!({ "role": "owner" })).refused("bad_call");
    team.owner.put(&path(&user, id(&project)), json!({})).refused("bad_call");
    member.put(&path(&user, id(&project)), json!({ "role": null })).refused("forbidden");
    team.owner.call(&workspace, "delete_project", json!({ "id": project["id"] })).ok();
    assert_eq!(team.owner.get(&grants).ok(), json!([]));
}

#[test]
fn nobody_makes_the_server_open_a_repository() {
    let mut team = team();
    let workspace = team.workspace.clone();
    let items = Items::make(&mut team.owner, &workspace, "Website");
    // The `openboard` command on the server linked one: this repository.
    let store = ProjectStore::open(team.server.workspace_file(&workspace).to_string_lossy().into_owned()).unwrap();
    let here = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_string_lossy().into_owned();
    store.set_project_repository(id(&items.project).into(), Some(here.clone())).unwrap();

    let project = json!({ "project_id": items.project["id"] });
    assert_eq!(team.owner.call(&workspace, "project_repository", project).ok(), Value::Null);
    let settings = json!({ "project": items.project, "labels": [], "new_label_name": "", "new_label_color": "",
        "repository": here });
    team.owner.call(&workspace, "save_project_settings", settings).refused("invalid_input");
    let mut task = items.task.clone();
    task["commit_id"] = json!("HEAD");
    team.owner.call(&workspace, "update_task", json!({ "task": task })).refused("invalid_input");
    team.owner
        .call(&workspace, "update_task_from", json!({ "base": items.task, "task": task }))
        .refused("invalid_input");
    // Evidence is text: a path in it is never opened.
    let evidence = json!({ "source_item": items.task["id"], "kind": "evidence", "target_item": null, "target_ref": "/etc/passwd" });
    assert_eq!(team.owner.call(&workspace, "create_item_link", evidence).ok()["target_ref"], "/etc/passwd");
}
