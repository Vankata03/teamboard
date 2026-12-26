//! A hash of one project's state, computed the same way on both sides, to notice when they differ.
//! It covers what `Changes` carries but History: rows without claims and without the `sort_order` of
//! things that have an order of their own, and those orders.

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::state;
use crate::db;
use crate::error::CoreError;
use crate::model::{ItemLink, Priority, TaskItem, TaskKind, TaskStatus};

/// The digest of `project_id`, with the links that touch it and whose ends are both in projects that
/// `sees` holds for. `extra` are links the caller couldn't store.
pub(super) fn digest(
    conn: &Connection,
    project_id: &str,
    sees: &dyn Fn(&str) -> bool,
    extra: &[ItemLink],
) -> Result<String, CoreError> {
    let mut out = Hash::default();
    out.rows("project", vec![db::project(conn, project_id)?], |row| &row.id)?;
    let lanes = db::lanes(conn, project_id)?;
    let lane_ids: Vec<String> = lanes.iter().map(|lane| lane.id.clone()).collect();
    out.rows("lane", lanes, |row| &row.id)?;
    out.rows("label", db::labels(conn, project_id)?, |row| &row.id)?;
    out.rows("cycle", db::cycles(conn, Some(project_id))?, |row| &row.id)?;
    out.rows("module", db::modules(conn, Some(project_id))?, |row| &row.id)?;
    out.tasks(db::all_tasks_of(conn, project_id)?);
    let mut links = state::links_of(conn, project_id, sees)?;
    links.extend(extra.iter().cloned());
    out.rows("link", links, |row| &row.id)?;
    out.rows("outside", state::outside_links_of(conn, project_id)?, |row| &row.id)?;
    let pins = db::pins(conn, Some(project_id))?;
    let pin_ids: Vec<String> = pins.iter().map(|pin| pin.id.clone()).collect();
    out.rows("pin", pins, |row| &row.id)?;

    out.value(&serde_json::json!({ "lanes": lane_ids, "pins": pin_ids }));
    let mut sorted = lane_ids;
    sorted.sort();
    for lane in sorted {
        out.value(&serde_json::json!({ "lane": lane, "tasks": db::task_ids_in_lane(conn, &lane)? }));
    }
    Ok(out.finish())
}

#[derive(Default)]
struct Hash {
    hasher: Sha256,
    /// Canonical JSON not hashed yet; hashing in larger pieces is quicker.
    text: Vec<u8>,
}

impl Hash {
    fn rows<T: Serialize>(
        &mut self,
        entity: &str,
        mut rows: Vec<T>,
        id: impl Fn(&T) -> &String,
    ) -> Result<(), CoreError> {
        rows.sort_by(|a, b| id(a).cmp(id(b)));
        self.value(&Value::String(entity.into()));
        for row in &rows {
            self.value(&Value::Object(state::synced_fields(entity, row, false)?));
        }
        Ok(())
    }

    /// What `rows` does, without a map for each row: a project has thousands, and this runs for
    /// every edit.
    fn tasks(&mut self, mut rows: Vec<TaskItem>) {
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        self.value(&Value::String("task".into()));
        for row in &rows {
            // Writing a row to memory can't fail.
            let _ = serde_json::to_writer(&mut self.text, &TaskRow::from(row));
            self.end_line();
        }
    }

    fn value(&mut self, value: &Value) {
        canonical(value, &mut self.text);
        self.end_line();
    }

    fn end_line(&mut self) {
        self.text.push(b'\n');
        if self.text.len() > 64 * 1024 {
            self.hasher.update(&self.text);
            self.text.clear();
        }
    }

    fn finish(mut self) -> String {
        self.hasher.update(&self.text);
        self.hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

/// A work item's synced fields, by name, as `state::synced_fields` has them.
#[derive(Serialize)]
struct TaskRow<'a> {
    archived_at: Option<i64>,
    commit_date: Option<&'a str>,
    commit_id: Option<&'a str>,
    completed_at: Option<i64>,
    created_at: i64,
    cycle_id: Option<&'a str>,
    due_date: Option<&'a str>,
    id: &'a str,
    kind: TaskKind,
    label_ids: &'a [String],
    lane_id: &'a str,
    module_id: Option<&'a str>,
    notes: &'a str,
    number: i64,
    priority: Priority,
    project_id: &'a str,
    status: TaskStatus,
    title: &'a str,
}

impl<'a> From<&'a TaskItem> for TaskRow<'a> {
    fn from(task: &'a TaskItem) -> Self {
        // Every field by name, so a new one has to be put in or left out here.
        let TaskItem {
            id,
            project_id,
            lane_id,
            number,
            title,
            notes,
            status,
            priority,
            due_date,
            sort_order: _,
            created_at,
            completed_at,
            commit_id,
            commit_date,
            label_ids,
            kind,
            cycle_id,
            module_id,
            archived_at,
            agent: _,
            agent_session: _,
            agent_claim: _,
        } = task;
        Self {
            archived_at: *archived_at,
            commit_date: commit_date.as_deref(),
            commit_id: commit_id.as_deref(),
            completed_at: *completed_at,
            created_at: *created_at,
            cycle_id: cycle_id.as_deref(),
            due_date: due_date.as_deref(),
            id,
            kind: *kind,
            label_ids,
            lane_id,
            module_id: module_id.as_deref(),
            notes,
            number: *number,
            priority: *priority,
            project_id,
            status: *status,
            title,
        }
    }
}

/// JSON with sorted keys and no spaces. `serde_json` may keep keys as they came, when another crate
/// in the build asks it to.
fn canonical(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push(b'{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                text(key, out);
                out.push(b':');
                canonical(&map[key], out);
            }
            out.push(b'}');
        }
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                canonical(item, out);
            }
            out.push(b']');
        }
        Value::String(value) => text(value, out),
        other => out.extend_from_slice(other.to_string().as_bytes()),
    }
}

fn text(value: &str, out: &mut Vec<u8>) {
    // Writing a string to memory can't fail.
    let _ = serde_json::to_writer(out, value);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_row_is_what_the_other_rows_are() {
        let bare = serde_json::json!({
            "id": "t", "project_id": "p", "lane_id": "l", "number": 3, "title": "Tab\tand \"é\"", "status": "doing",
            "priority": "high", "sort_order": 4, "created_at": 5,
        });
        let mut full = bare.clone();
        for (field, value) in [
            ("notes", "Line\nLine"),
            ("due_date", "2026-01-01"),
            ("commit_id", "abc"),
            ("commit_date", "d"),
            ("kind", "bug"),
            ("cycle_id", "c"),
            ("module_id", "m"),
            ("agent", "claude"),
            ("agent_session", "working"),
        ] {
            full[field] = value.into();
        }
        full["label_ids"] = serde_json::json!(["a", "b"]);
        full["completed_at"] = 6.into();
        full["archived_at"] = 7.into();
        for task in [bare, full] {
            let task: TaskItem = serde_json::from_value(task).unwrap();
            let mut plain = Vec::new();
            canonical(&Value::Object(state::synced_fields("task", &task, false).unwrap()), &mut plain);
            assert_eq!(serde_json::to_string(&TaskRow::from(&task)).unwrap(), String::from_utf8(plain).unwrap());
        }
    }

    #[test]
    fn canonical_json_sorts_keys_at_every_depth() {
        let mut out = Vec::new();
        canonical(&serde_json::json!({ "b": [1, { "z": null, "a": "é\"" }], "a": true }), &mut out);
        assert_eq!(String::from_utf8(out).unwrap(), r#"{"a":true,"b":[1,{"a":"é\"","z":null}]}"#);
    }
}
