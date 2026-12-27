//! Reading items the way sync sends them: rows as maps in the export file's field names, orders, and
//! which projects an item touches.

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value};

use super::types::{HistoryKind, HistoryRow, Order, StateRow};
use crate::apply::to_map;
use crate::db;
use crate::error::CoreError;
use crate::model::{ItemLink, OutsideLink};

/// Kinds of items, each after the ones its rows name.
pub(super) const ENTITIES: [&str; 9] =
    ["project", "lane", "label", "cycle", "module", "task", "link", "outside", "pin"];

/// Whether items of this kind have an order that is sent as a list of ids. Of the others, `sort_order`
/// is a field like any.
pub(super) fn has_order(entity: &str) -> bool {
    matches!(entity, "project" | "lane" | "task" | "pin")
}

/// The fields of a row that sync carries: no claim, and `sort_order` only where `keep_order` says so or
/// the kind has no order of its own.
pub(super) fn synced_fields<T: Serialize>(
    entity: &str,
    row: &T,
    keep_order: bool,
) -> Result<Map<String, Value>, CoreError> {
    let mut map = to_map(row);
    if entity == "task" {
        for field in ["agent", "agent_session", "agent_claim"] {
            map.remove(field);
        }
    }
    if !keep_order && has_order(entity) {
        map.remove("sort_order");
    }
    Ok(map)
}

pub(super) fn missing_is_none<T>(found: Result<T, CoreError>) -> Result<Option<T>, CoreError> {
    match found {
        Ok(found) => Ok(Some(found)),
        Err(CoreError::NotFound { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

/// An item's row as sync sends it, or `None` when there is no such item.
pub(super) fn row(conn: &Connection, entity: &str, id: &str) -> Result<Option<Map<String, Value>>, CoreError> {
    fn of<T: Serialize>(entity: &str, found: Result<T, CoreError>) -> Result<Option<Map<String, Value>>, CoreError> {
        missing_is_none(found)?.map(|row| synced_fields(entity, &row, true)).transpose()
    }
    match entity {
        "project" => of(entity, db::project(conn, id)),
        "lane" => of(entity, db::lane(conn, id)),
        "label" => of(entity, db::label(conn, id)),
        "cycle" => of(entity, db::cycle(conn, id)),
        "module" => of(entity, db::module(conn, id)),
        "task" => of(entity, db::task(conn, id)),
        "link" => of(entity, db::item_link(conn, id)),
        "outside" => of(entity, db::outside_link(conn, id)),
        "pin" => db::pin(conn, id)?.map(|row| synced_fields(entity, &row, true)).transpose(),
        other => Err(CoreError::invalid(format!("Unknown kind of item '{other}'."))),
    }
}

pub(super) fn text<'a>(row: &'a Map<String, Value>, field: &str) -> &'a str {
    row.get(field).and_then(Value::as_str).unwrap_or_default()
}

pub(super) fn task_project(conn: &Connection, task_id: &str) -> Result<Option<String>, CoreError> {
    let sql = "SELECT project_id FROM task WHERE id = ?1";
    Ok(conn.prepare_cached(sql)?.query_row([task_id], |row| row.get(0)).optional()?)
}

/// The projects an item touches: its own, or for a link the source's and then the target's. Empty when
/// there is no such item.
pub(super) fn projects_of(conn: &Connection, entity: &str, id: &str) -> Result<Vec<String>, CoreError> {
    let sql = match entity {
        "project" => "SELECT id FROM project WHERE id = ?1",
        "lane" => "SELECT project_id FROM lane WHERE id = ?1",
        "label" => "SELECT project_id FROM label WHERE id = ?1",
        "cycle" => "SELECT project_id FROM cycle WHERE id = ?1",
        "module" => "SELECT project_id FROM module WHERE id = ?1",
        "pin" => "SELECT project_id FROM pin WHERE id = ?1",
        "task" => return Ok(task_project(conn, id)?.into_iter().collect()),
        "link" => {
            let Some(link) = missing_is_none(db::item_link(conn, id))? else { return Ok(Vec::new()) };
            return link_projects(conn, &link);
        }
        "outside" => {
            let Some(link) = missing_is_none(db::outside_link(conn, id))? else { return Ok(Vec::new()) };
            return Ok(task_project(conn, &link.task_id)?.into_iter().collect());
        }
        other => return Err(CoreError::invalid(format!("Unknown kind of item '{other}'."))),
    };
    Ok(conn.prepare_cached(sql)?.query_row([id], |row| row.get(0)).optional()?.into_iter().collect())
}

pub(super) fn link_projects(conn: &Connection, link: &ItemLink) -> Result<Vec<String>, CoreError> {
    let mut projects = Vec::with_capacity(2);
    for task_id in std::iter::once(&link.source_item).chain(&link.target_item) {
        projects.extend(task_project(conn, task_id)?);
    }
    Ok(projects)
}

/// Links with an end in the project, whose ends are all in projects that `sees` holds for.
pub(super) fn links_of(
    conn: &Connection,
    project_id: &str,
    sees: &dyn Fn(&str) -> bool,
) -> Result<Vec<ItemLink>, CoreError> {
    let mut statement = conn.prepare_cached(
        "SELECT l.id, a.project_id, b.project_id FROM item_link l
           JOIN task a ON a.id = l.source_item LEFT JOIN task b ON b.id = l.target_item
          WHERE l.id IN (SELECT x.id FROM task t JOIN item_link x ON x.source_item = t.id WHERE t.project_id = ?1
                         UNION SELECT x.id FROM task t JOIN item_link x ON x.target_item = t.id WHERE t.project_id = ?1)",
    )?;
    let ends: Vec<(String, String, Option<String>)> = statement
        .query_map([project_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    ends.into_iter()
        .filter(|(_, source, target)| sees(source) && target.as_deref().is_none_or(sees))
        .map(|(id, _, _)| db::item_link(conn, &id))
        .collect()
}

pub(super) fn outside_links_of(conn: &Connection, project_id: &str) -> Result<Vec<OutsideLink>, CoreError> {
    let sql = "SELECT o.id FROM outside_link o JOIN task t ON t.id = o.task_id WHERE t.project_id = ?1";
    db::ids(conn, sql, project_id)?.iter().map(|id| db::outside_link(conn, id)).collect()
}

/// The ids of every item of a project, by kind, its links to other projects' items among them.
pub(super) fn ids_of(conn: &Connection, project_id: &str) -> Result<Vec<(&'static str, String)>, CoreError> {
    let mut all = Vec::new();
    for entity in ENTITIES {
        let ids = match entity {
            "project" => db::ids(conn, "SELECT id FROM project WHERE id = ?1", project_id)?,
            "link" => links_of(conn, project_id, &|_| true)?.into_iter().map(|link| link.id).collect(),
            "outside" => outside_links_of(conn, project_id)?.into_iter().map(|link| link.id).collect(),
            _ => db::ids(conn, &format!("SELECT id FROM {entity} WHERE project_id = ?1"), project_id)?,
        };
        all.extend(ids.into_iter().map(|id| (entity, id)));
    }
    Ok(all)
}

/// The order of a container as it is; empty when there is no such container.
pub(super) fn order(conn: &Connection, entity: &str, id: &str, field: &str) -> Result<Vec<String>, CoreError> {
    let sql = match (entity, field) {
        ("project", "projects") => "SELECT id FROM project WHERE ?1 = ?1 ORDER BY sort_order, created_at",
        ("project", "lanes") => "SELECT id FROM lane WHERE project_id = ?1 ORDER BY sort_order",
        ("project", "pins") => "SELECT id FROM pin WHERE project_id = ?1 ORDER BY sort_order, id",
        ("lane", "tasks") => return db::task_ids_in_lane(conn, id),
        (entity, field) => return Err(CoreError::invalid(format!("A {entity} has no order of {field}."))),
    };
    db::ids(conn, sql, id)
}

/// A project's rows, each with who changed it last, for a full load.
pub(super) fn project_rows(
    conn: &Connection,
    project_id: &str,
    sees: &dyn Fn(&str) -> bool,
) -> Result<BTreeMap<String, Vec<StateRow>>, CoreError> {
    let mut rows = BTreeMap::new();
    let mut last = conn.prepare_cached(
        "SELECT f.entity, f.entity_id, f.actor, f.at FROM change_feed f
          WHERE f.seq IN (SELECT max(seq) FROM change_feed WHERE project_id = ?1 AND op != 'order' GROUP BY entity, entity_id)",
    )?;
    let last: std::collections::HashMap<(String, String), (String, i64)> = last
        .query_map([project_id], |row| Ok(((row.get(0)?, row.get(1)?), (row.get(2)?, row.get(3)?))))?
        .collect::<Result<_, _>>()?;
    let mut put = |entity: &str, found: Vec<Map<String, Value>>| {
        let found: Vec<StateRow> = found
            .into_iter()
            .map(|row| {
                let (actor, at) =
                    last.get(&(entity.to_string(), text(&row, "id").to_string())).cloned().unwrap_or_default();
                StateRow { row, actor, at }
            })
            .collect();
        if !found.is_empty() {
            rows.insert(entity.to_string(), found);
        }
    };
    fn maps<T: Serialize>(entity: &str, found: &[T]) -> Result<Vec<Map<String, Value>>, CoreError> {
        found.iter().map(|row| synced_fields(entity, row, true)).collect()
    }
    put("project", maps("project", &[db::project(conn, project_id)?])?);
    put("lane", maps("lane", &db::lanes(conn, project_id)?)?);
    put("label", maps("label", &db::labels(conn, project_id)?)?);
    put("cycle", maps("cycle", &db::cycles(conn, Some(project_id))?)?);
    put("module", maps("module", &db::modules(conn, Some(project_id))?)?);
    put("task", maps("task", &db::all_tasks_of(conn, project_id)?)?);
    put("link", maps("link", &links_of(conn, project_id, sees)?)?);
    put("outside", maps("outside", &outside_links_of(conn, project_id)?)?);
    put("pin", maps("pin", &db::pins(conn, Some(project_id))?)?);
    Ok(rows)
}

/// The orders inside a project: its lanes, its pins, and each lane's tasks.
pub(super) fn project_orders(conn: &Connection, project_id: &str) -> Result<Vec<Order>, CoreError> {
    let of = |entity: &str, id: &str, field: &str| -> Result<Order, CoreError> {
        Ok(Order { entity: entity.into(), id: id.into(), field: field.into(), ids: order(conn, entity, id, field)? })
    };
    let lanes = of("project", project_id, "lanes")?;
    let mut orders = Vec::new();
    for lane in &lanes.ids {
        orders.push(of("lane", lane, "tasks")?);
    }
    orders.push(lanes);
    orders.push(of("project", project_id, "pins")?);
    Ok(orders)
}

const TASK_HISTORY: &str = "SELECT c.seq, 'task', c.task_id, t.project_id, c.at, c.field, c.old_value, c.new_value, c.actor, \
     c.device, c.clock, c.origin, c.outcome, c.old_raw, c.new_raw, c.reason, c.target_project \
     FROM task_change c JOIN task t ON t.id = c.task_id";
const ITEM_HISTORY: &str = "SELECT seq, entity, entity_id, project_id, at, field, old_value, new_value, actor, \
     device, clock, origin, outcome, old_raw, new_raw, reason, target_project FROM entity_change";

/// History entries of `kind` for which `filter` holds, by number.
pub(super) fn history(
    conn: &Connection,
    kind: HistoryKind,
    filter: &str,
    values: impl rusqlite::Params,
) -> Result<Vec<HistoryRow>, CoreError> {
    let (select, number) = match kind {
        HistoryKind::Task => (TASK_HISTORY, "c.seq"),
        HistoryKind::Item => (ITEM_HISTORY, "seq"),
    };
    let mut statement = conn.prepare_cached(&format!("{select} WHERE {filter} ORDER BY {number}"))?;
    let rows = statement.query_map(values, |row| {
        Ok(HistoryRow {
            kind,
            number: row.get(0)?,
            entity: row.get(1)?,
            entity_id: row.get(2)?,
            project_id: row.get(3)?,
            at: row.get(4)?,
            field: row.get(5)?,
            old_value: row.get(6)?,
            new_value: row.get(7)?,
            actor: row.get(8)?,
            device: row.get(9)?,
            clock: row.get(10)?,
            origin: row.get(11)?,
            outcome: row.get(12)?,
            old_raw: row.get(13)?,
            new_raw: row.get(14)?,
            reason: row.get(15)?,
            target_project: row.get(16)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The project of a deleted link's target, from the History entry that its delete left.
pub(super) fn deleted_link_target(conn: &Connection, id: &str) -> Result<Option<String>, CoreError> {
    let sql = "SELECT target_project FROM entity_change WHERE entity = 'link' AND entity_id = ?1 AND field = 'deleted'
               ORDER BY seq DESC LIMIT 1";
    Ok(conn.prepare_cached(sql)?.query_row(params![id], |row| row.get(0)).optional()?)
}
