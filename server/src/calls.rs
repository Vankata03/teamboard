//! Which methods of the core's JSON bridge (`core/src/ffi.rs`) a member may call, the role each needs,
//! and where its arguments name items. A method that isn't in [`ALLOWED`] can't be called.
//!
//! The project a call touches comes from the store, by the ids it names, never from a `project_id` the
//! client put in an object. Every id is checked before the method runs.

use openboard_core::{CoreError, ItemKind, PinKind, ProjectStore, ffi};
use serde_json::Value;

use crate::accounts::{Access, Role};
use crate::error::ApiError;
use crate::workspace::Held;

use ItemKind::{Change, Cycle, Label, Lane, Link, Module, Pin, Project, Task};
use Role::{Admin, Member, Viewer};
use Use::{Changed, Each, Id, Maybe, ObjectOrNull, Pinned};

pub(crate) struct Method {
    name: &'static str,
    role: Role,
    uses: &'static [Use],
}

/// Where an id is in the arguments, as a JSON pointer.
enum Use {
    /// A string that must be there.
    Id(ItemKind, &'static str),
    /// One that may be null or left out.
    Maybe(ItemKind, &'static str),
    /// In every element of the list at the first pointer, at the second one inside it.
    Each(ItemKind, &'static str, &'static str),
    /// A field of `task` that counts only when it differs from `base`: the store ignores it otherwise,
    /// and what it names may be gone by now.
    Changed(ItemKind, &'static str),
    /// `item_id`, of the kind that `kind` says.
    Pinned,
    /// Not an id: a value that must be an object, so the pointers into it find what the core reads
    /// (serde would take a list of the fields too).
    ObjectOrNull(&'static str),
}

const fn method(name: &'static str, role: Role, uses: &'static [Use]) -> Method {
    Method { name, role, uses }
}

pub(crate) const ALLOWED: &[Method] = &[
    // Lists across projects leave the hidden ones out (`ffi::call_hiding`).
    method("projects", Viewer, &[]),
    method("search", Viewer, &[]),
    method("search_tasks", Viewer, &[]),
    // Null for an item of a hidden project, as for one that doesn't exist.
    method("task", Viewer, &[]),
    method("labels", Viewer, &[Id(Project, "/project_id")]),
    method("lanes", Viewer, &[Id(Project, "/project_id")]),
    method("lane_receiving_tasks", Viewer, &[Id(Lane, "/id")]),
    method("tasks", Viewer, &[Id(Project, "/project_id")]),
    method("archived_tasks", Viewer, &[Id(Project, "/project_id")]),
    method("task_history", Viewer, &[Id(Task, "/task_id")]),
    method("item_links", Viewer, &[Maybe(Task, "/task_id")]),
    method("blocked_task_ids", Viewer, &[Maybe(Project, "/project_id")]),
    method("outside_links", Viewer, &[Maybe(Task, "/task_id")]),
    method("cycles", Viewer, &[Id(Project, "/project_id")]),
    method("modules", Viewer, &[Id(Project, "/project_id")]),
    method("pins", Viewer, &[Id(Project, "/project_id")]),
    // Always null: the workspace's store is opened as a hosted one.
    method("project_repository", Viewer, &[Id(Project, "/project_id")]),
    method("create_project", Member, &[]),
    method("create_project_from", Member, &[]),
    method("suggest_project_key", Member, &[]),
    method("rename_project", Member, &[Id(Project, "/id")]),
    method("update_project", Member, &[Id(Project, "/project/id")]),
    method("save_project_settings", Member, &[Id(Project, "/project/id"), Each(Label, "/labels", "/id")]),
    method("move_project", Member, &[Id(Project, "/id")]),
    method("set_project_archived", Member, &[Id(Project, "/id")]),
    method("delete_project", Admin, &[Id(Project, "/id")]),
    method("create_label", Member, &[Id(Project, "/project_id")]),
    method("update_label", Member, &[Id(Label, "/label/id")]),
    method("delete_label", Member, &[Id(Label, "/id")]),
    method("set_task_labels", Member, &[Id(Task, "/task_id"), Each(Label, "/label_ids", "")]),
    method("create_lane", Member, &[Id(Project, "/project_id")]),
    method("rename_lane", Member, &[Id(Lane, "/id")]),
    method("set_lane_status", Member, &[Id(Lane, "/id")]),
    method("move_lane", Member, &[Id(Lane, "/id")]),
    method("delete_lane", Member, &[Id(Lane, "/id"), Id(Lane, "/move_tasks_to")]),
    method("create_task", Member, &[Id(Lane, "/lane_id")]),
    // Its lane, labels, and project aren't saved from here; its cycle and module are.
    method(
        "update_task",
        Member,
        &[Id(Task, "/task/id"), Maybe(Cycle, "/task/cycle_id"), Maybe(Module, "/task/module_id")],
    ),
    method(
        "update_task_from",
        Member,
        &[ObjectOrNull("/base"), Id(Task, "/task/id"), Changed(Cycle, "/cycle_id"), Changed(Module, "/module_id")],
    ),
    method("move_task", Member, &[Id(Task, "/id"), Id(Lane, "/lane_id")]),
    // The label it leaves (`from_label_id`) is only taken off the task when it's there.
    method(
        "move_task_to_swimlane",
        Member,
        &[
            Id(Task, "/id"),
            Id(Lane, "/lane_id"),
            ObjectOrNull("/swimlane"),
            Maybe(Module, "/swimlane/module_id"),
            Maybe(Label, "/swimlane/to_label_id"),
        ],
    ),
    method("set_task_status", Member, &[Id(Task, "/id")]),
    method("delete_task", Member, &[Id(Task, "/id")]),
    method("archive_task", Member, &[Id(Task, "/id")]),
    method("restore_task", Member, &[Id(Task, "/id")]),
    method("release_task", Member, &[Id(Task, "/id")]),
    method("restore_change", Member, &[Id(Change, "/change")]),
    method("create_item_link", Member, &[Id(Task, "/source_item"), Maybe(Task, "/target_item")]),
    method("delete_item_link", Member, &[Id(Link, "/id")]),
    method("create_cycle", Member, &[Id(Project, "/project_id")]),
    method("update_cycle", Member, &[Id(Cycle, "/cycle/id")]),
    method("delete_cycle", Member, &[Id(Cycle, "/id")]),
    method("create_module", Member, &[Id(Project, "/project_id")]),
    method("update_module", Member, &[Id(Module, "/module/id")]),
    method("delete_module", Member, &[Id(Module, "/id")]),
    method("pin_item", Member, &[Pinned]),
    method("unpin_item", Member, &[Pinned]),
    method("move_pin", Member, &[Id(Pin, "/id")]),
];

/// Bridge methods nobody can call here, and why. Only the test reads it: a new bridge method fails the
/// test until it's in one list or the other.
#[cfg(test)]
const DENIED: &[(&str, &str)] = &[
    ("commit_details", "runs Git in a folder of the server"),
    ("claim_task", "claims by agents over the network are a later phase"),
    ("set_agent_session", "claims by agents over the network are a later phase"),
    ("connect_task", "connectors run on a desktop"),
    ("outside_link", "connectors run on a desktop"),
    ("set_outside_state", "connectors run on a desktop"),
    ("disconnect_task", "connectors run on a desktop"),
    ("connector_state", "connectors run on a desktop"),
    ("set_connector_state", "connectors run on a desktop"),
    ("data_version", "the revision and the socket take its place"),
    ("sync_refused", "a list a desktop keeps for itself"),
    ("sync_clear_refused", "a list a desktop keeps for itself"),
    ("export_json", "GET …/export"),
    ("export_project_json", "GET …/export?project="),
    ("import_json", "POST …/import"),
];

/// Runs `name` for a member: finds it on the list, checks the role and every id, sets who History
/// names, and calls the core. All of it happens while the workspace is held.
pub(crate) fn run(held: &mut Held, access: &Access, name: &str, arguments: &Value) -> Result<Value, ApiError> {
    let method = ALLOWED
        .iter()
        .find(|method| method.name == name)
        .ok_or_else(|| ApiError::bad_call(format!("Unknown store method '{name}'.")))?;
    access.require(method.role)?;
    for (kind, id) in named_items(method, arguments)? {
        check_item(held.store(), access, kind, &id, method.role)?;
    }
    if method.role > Viewer {
        held.store().set_actor(access.handle.as_str());
    }
    let mut answer = held.changing(|store| ffi::call_hiding(store, name, arguments, &access.hidden()));
    match answer.get_mut("ok") {
        Some(value) => Ok(value.take()),
        None => Err(ApiError::from_bridge(&answer["error"])),
    }
}

/// Refuses an item in a project the member may not know about, exactly as one that isn't there, and
/// one in a project where they have less than `role`.
pub(crate) fn check_item(
    store: &ProjectStore,
    access: &Access,
    kind: ItemKind,
    id: &str,
    role: Role,
) -> Result<(), ApiError> {
    let projects = store.projects_of(kind, id).map_err(|error| match error {
        CoreError::NotFound { .. } => ApiError::no_item(id),
        other => other.into(),
    })?;
    let roles: Option<Vec<Role>> = projects.iter().map(|project| access.role_in(project)).collect();
    let least = roles.and_then(|roles| roles.into_iter().min()).ok_or_else(|| ApiError::no_item(id))?;
    if least < role {
        return Err(ApiError::forbidden("You can look at this project, but not change it."));
    }
    Ok(())
}

fn named_items(method: &Method, arguments: &Value) -> Result<Vec<(ItemKind, String)>, ApiError> {
    let wrong = |pointer: &str| {
        ApiError::bad_call(format!("Argument '{}' is missing or malformed.", pointer[1..].replace('/', ".")))
    };
    let mut items = Vec::new();
    for used in method.uses {
        match used {
            Id(kind, pointer) => {
                let id = arguments.pointer(pointer).and_then(Value::as_str).ok_or_else(|| wrong(pointer))?;
                items.push((*kind, id.to_string()));
            }
            Maybe(kind, pointer) => match arguments.pointer(pointer) {
                None | Some(Value::Null) => {}
                Some(Value::String(id)) => items.push((*kind, id.clone())),
                Some(_) => return Err(wrong(pointer)),
            },
            Each(kind, list, inside) => {
                for element in arguments.pointer(list).and_then(Value::as_array).ok_or_else(|| wrong(list))? {
                    let id = element.pointer(inside).and_then(Value::as_str).ok_or_else(|| wrong(list))?;
                    items.push((*kind, id.to_string()));
                }
            }
            Changed(kind, field) => {
                let of = |object: &str| arguments.pointer(&format!("{object}{field}")).filter(|id| !id.is_null());
                let edited = of("/task");
                if edited != of("/base") {
                    match edited {
                        None => {}
                        Some(Value::String(id)) => items.push((*kind, id.clone())),
                        Some(_) => return Err(wrong(&format!("/task{field}"))),
                    }
                }
            }
            Pinned => {
                let kind = arguments.pointer("/kind").cloned().unwrap_or_default();
                let kind: PinKind = serde_json::from_value(kind).map_err(|_| wrong("/kind"))?;
                let id = arguments.pointer("/item_id").and_then(Value::as_str).ok_or_else(|| wrong("/item_id"))?;
                items.push((kind.into(), id.to_string()));
            }
            ObjectOrNull(pointer) => match arguments.pointer(pointer) {
                None | Some(Value::Null | Value::Object(_)) => {}
                Some(_) => return Err(wrong(pointer)),
            },
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

    use super::*;

    /// The method names in the bridge's `dispatch`, read from its source, since Rust can't list a match.
    fn bridge_methods() -> BTreeSet<String> {
        let source = include_str!("../../core/src/ffi.rs");
        let start = source.find("\nfn dispatch(").expect("the bridge has a dispatch");
        let end = source.find("\nfn connector_dispatch(").expect("the connector bridge follows it");
        source[start..end]
            .lines()
            .filter_map(|line| line.trim_start().strip_prefix('"')?.split_once("\" =>"))
            .map(|(name, _)| name.to_string())
            .collect()
    }

    #[test]
    fn every_bridge_method_is_allowed_or_denied_on_purpose() {
        let bridge = bridge_methods();
        assert!(bridge.len() >= 70, "found only {} methods; does the bridge look different now?", bridge.len());
        let allowed: BTreeSet<String> = ALLOWED.iter().map(|method| method.name.to_string()).collect();
        let denied: BTreeSet<String> = DENIED.iter().map(|(name, _)| name.to_string()).collect();
        assert_eq!(allowed.len(), ALLOWED.len(), "a method is on the list twice");
        assert_eq!(allowed.intersection(&denied).collect::<Vec<_>>(), Vec::<&String>::new());
        let listed: BTreeSet<String> = allowed.union(&denied).cloned().collect();
        assert_eq!(bridge.difference(&listed).collect::<Vec<_>>(), Vec::<&String>::new(), "decide who may call these");
        assert_eq!(
            listed.difference(&bridge).collect::<Vec<_>>(),
            Vec::<&String>::new(),
            "the bridge has none of these"
        );
    }

    #[test]
    fn ids_are_found_where_the_core_reads_them_and_nowhere_else() {
        let find = |name: &str, arguments: Value| {
            let method = ALLOWED.iter().find(|method| method.name == name).unwrap();
            named_items(method, &arguments).map_err(|error| error.kind)
        };
        let id = |kind, id: &str| (kind, id.to_string());
        assert_eq!(
            find(
                "update_task",
                json!({ "task": { "id": "t", "project_id": "lie", "module_id": "m", "cycle_id": null } })
            ),
            Ok(vec![id(Task, "t"), id(Module, "m")])
        );
        let base = json!({ "module_id": "gone", "cycle_id": "c" });
        let task = json!({ "id": "t", "module_id": "gone", "cycle_id": "d" });
        assert_eq!(
            find("update_task_from", json!({ "base": base, "task": task })),
            Ok(vec![id(Task, "t"), id(Cycle, "d")])
        );
        assert_eq!(find("pin_item", json!({ "kind": "cycle", "item_id": "c" })), Ok(vec![id(Cycle, "c")]));
        assert_eq!(find("set_task_labels", json!({ "task_id": "t", "label_ids": ["a"] })).unwrap().len(), 2);
        // Serde would read a struct from a list as well; the pointers wouldn't see into it.
        for (name, arguments) in [
            ("update_task", json!({ "task": ["t"] })),
            ("update_task", json!({ "task": { "id": "t", "module_id": ["m"] } })),
            ("update_task_from", json!({ "base": ["t"], "task": { "id": "t" } })),
            ("move_task_to_swimlane", json!({ "id": "t", "lane_id": "l", "swimlane": ["module", "m"] })),
            ("save_project_settings", json!({ "project": { "id": "p" }, "labels": [["l"]] })),
            ("set_task_labels", json!({ "task_id": "t", "label_ids": [7] })),
            ("pin_item", json!({ "kind": "lane", "item_id": "l" })),
            ("lanes", json!([])),
            ("lanes", Value::Null),
        ] {
            assert_eq!(find(name, arguments.clone()), Err("bad_call"), "{name} {arguments}");
        }
    }
}
