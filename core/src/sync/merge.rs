//! The server's side of one change line: may this user make it, what does it mean in the store as it is
//! now, and then `apply`, which merges it field by field.
//!
//! Everything here differs from `openboard apply` on purpose: what a line touches is read from the
//! store and checked against the user's role, a hidden item answers like one that doesn't exist, a
//! delete deletes, and what a line names that is gone meanwhile is replaced where that keeps the edit.

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

use super::state::{self, missing_is_none, text};
use super::types::{LineOutcome, LineResult, SyncRole};
use super::{Permits, SyncError};
use crate::apply::{self, Line, Outcome, Quiet, Shown, Summary, from_value};
use crate::clock::{Clock, MAX_AHEAD_MS};
use crate::db;
use crate::error::CoreError;
use crate::feed;
use crate::model::{
    ItemLink, OutsideLink, Pin, PinKind, TaskStatus, normalize_agent, normalized_key, normalized_theme_colors,
    required_text, validate_commit_metadata, validate_cycle_dates, validate_date,
};
use crate::scope::Hidden;

/// Title and notes edits of one device to one field within this time are one History entry, as they are
/// where they're typed.
const TEXT_EDIT_WINDOW_MS: i64 = 60_000;

const READ_ONLY: &str = "You can look at this project, but not change it.";
const NO_LINK: &str = "That link can't be added.";

pub(super) fn noun(entity: &str) -> &str {
    match entity {
        "task" => "work item",
        "outside" => "link",
        other => other,
    }
}

fn gone(entity: &str) -> CoreError {
    CoreError::invalid(format!("That {} isn't there any more.", noun(entity)))
}

/// What a line did, and whether the feed keeps it.
enum Done {
    Applied,
    Older,
    /// Nothing to do and nothing to keep.
    Nothing(LineOutcome),
}

impl From<Outcome> for Done {
    fn from(outcome: Outcome) -> Self {
        match outcome {
            Outcome::Applied => Self::Applied,
            // `apply` answers a refusal as an error from everything this module calls.
            Outcome::Older | Outcome::Refused(_) => Self::Older,
        }
    }
}

/// Refuses the whole request when the store has another change under one of its ids. The clock alone
/// doesn't tell: while everybody's runs ahead of the time, two copies of a replica count it up alike.
pub(super) fn check_ids(conn: &Connection, lines: &[Value], device: &str) -> Result<(), SyncError> {
    for line in lines {
        // One that can't be read, or has an id of another device, is refused by itself.
        let Some(line) = Line::parse(line).ok().filter(|line| number_in(&line.id, device).is_some()) else { continue };
        let known = conn
            .prepare_cached(
                "SELECT clock, at, entity, entity_id, op, field FROM change_feed WHERE origin = ?1 AND origin != ''",
            )
            .and_then(|mut statement| {
                let read = |row: &rusqlite::Row| {
                    let texts: [String; 5] = [row.get(0)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?];
                    Ok((texts, row.get::<_, i64>(1)?))
                };
                statement.query_row([&line.id], read).optional()
            })
            .map_err(CoreError::from)?;
        let at = sane_time(line.at);
        if known.is_some_and(|known| known != ([line.clock, line.entity, line.entity_id, line.op, line.field], at)) {
            return Err(SyncError::DeviceConflict);
        }
    }
    Ok(())
}

/// The number in a line's id, when the id is one of `device`.
fn number_in(id: &str, device: &str) -> Option<i64> {
    id.strip_prefix(device)?.strip_prefix(':')?.parse().ok()
}

fn is_known(conn: &Connection, id: &str) -> Result<bool, CoreError> {
    let sql = "SELECT EXISTS (SELECT 1 FROM change_feed WHERE origin = ?1 AND origin != '')";
    Ok(conn.prepare_cached(sql)?.query_row([id], |row| row.get(0))?)
}

/// A time as a device gave it, but not before 1970 or more than a day from now: past some point it
/// isn't a date any more where people read it.
fn sane_time(at: i64) -> i64 {
    at.clamp(0, db::now_millis() + MAX_AHEAD_MS)
}

const MAX_ACTOR: usize = 100;

/// Merges one line. Also returns it as it was read, when it could be, for the answer to name its item.
pub(super) fn merge(
    conn: &Connection,
    value: &Value,
    device: &str,
    who: &dyn Permits,
) -> Result<(LineResult, Option<Line>), CoreError> {
    let result = |id: &str, outcome, reason: Option<String>| LineResult { id: id.into(), outcome, reason };
    let mut line = match Line::parse(value) {
        Ok(line) => line,
        Err(reason) => {
            let id = value.get("id").and_then(Value::as_str).unwrap_or_default();
            return Ok((result(id, LineOutcome::Refused, Some(reason)), None));
        }
    };
    // The number counts too: an id of another device would later stand in for that device's own change.
    if line.device != device || number_in(&line.id, device).is_none() {
        let reason = "This change was made on another device.".to_string();
        return Ok((result(&line.id, LineOutcome::Refused, Some(reason)), None));
    }
    let handle = who.handle();
    let actor: String = line.actor.chars().filter(|c| !c.is_control()).take(MAX_ACTOR).collect();
    let actor = actor.trim();
    line.actor = if actor.is_empty() || actor == handle { handle.to_string() } else { format!("{handle}/{actor}") };
    line.at = sane_time(line.at);
    if is_known(conn, &line.id)? {
        return Ok((result(&line.id, LineOutcome::Known, None), Some(line)));
    }
    feed::set_actor(conn, &line.actor)?;
    conn.execute_batch("SAVEPOINT sync_line")?;
    let done = merge_line(conn, &mut line, who).and_then(|done| {
        if matches!(done, Done::Applied | Done::Older) {
            feed::insert_line(conn, &line)?;
        }
        Ok(done)
    });
    let refused = match done {
        Ok(done) => {
            conn.execute_batch("RELEASE sync_line")?;
            let outcome = match done {
                Done::Applied => LineOutcome::Applied,
                Done::Older => LineOutcome::Older,
                Done::Nothing(outcome) => outcome,
            };
            return Ok((result(&line.id, outcome, None), Some(line)));
        }
        Err(CoreError::InvalidInput { message } | CoreError::Import { message }) => message,
        Err(CoreError::NotFound { .. }) => gone(&line.entity).to_string(),
        // A line that breaks a constraint would otherwise stop the replica from ever syncing again.
        Err(CoreError::Storage { message }) if message.contains("constraint failed") => {
            "This change doesn't fit what the workspace has now.".to_string()
        }
        Err(error) => {
            conn.execute_batch("ROLLBACK TO sync_line; RELEASE sync_line")?;
            return Err(error);
        }
    };
    conn.execute_batch("ROLLBACK TO sync_line; RELEASE sync_line")?;
    Ok((result(&line.id, LineOutcome::Refused, Some(refused)), Some(line)))
}

fn merge_line(conn: &Connection, line: &mut Line, who: &dyn Permits) -> Result<Done, CoreError> {
    if Clock::parse(&line.clock).is_some_and(|clock| clock.wall - db::now_millis() > MAX_AHEAD_MS) {
        // One of the two clocks is wrong, and the edit is no less an edit: it counts as made now.
        // Followed, it would take everybody's clock along.
        let now = db::next_clock(conn)?;
        line.clock =
            Clock::parse(&now).map(|now| Clock { device: line.device.clone(), ..now }.to_string()).unwrap_or(now);
    }
    if line.op == "order" {
        return order(conn, line, who);
    }
    if line.op == "create" {
        return create(conn, line, who);
    }
    let projects = state::projects_of(conn, &line.entity, &line.entity_id)?;
    if projects.is_empty() || projects.iter().any(|project| who.role_in(project).is_none()) {
        // Deleted here too, or as good as: a hidden item must answer like one that doesn't exist.
        return if line.op == "delete" { Ok(Done::Nothing(LineOutcome::Applied)) } else { Err(gone(&line.entity)) };
    }
    for project in &projects {
        need(who, project, SyncRole::Member)?;
    }
    line.project_id = projects[0].clone();
    match line.op.as_str() {
        "delete" => delete(conn, line, who),
        "set" => set(conn, line, who),
        _ => merge_with_apply(conn, line),
    }
}

fn merge_with_apply(conn: &Connection, line: &Line) -> Result<Done, CoreError> {
    Ok(apply::apply_line(conn, line, &mut Summary::default())?.into())
}

fn need(who: &dyn Permits, project_id: &str, role: SyncRole) -> Result<(), CoreError> {
    match who.role_in(project_id) {
        None => Err(gone("project")),
        Some(has) if has >= role => Ok(()),
        Some(has) if has >= SyncRole::Member => Err(CoreError::invalid("Only an admin can delete a project.")),
        Some(_) => Err(CoreError::invalid(READ_ONLY)),
    }
}

// MARK: Order

/// Orders keep no History: every new item and every move sends one, and a browser keeps none for them.
fn order(conn: &Connection, line: &mut Line, who: &dyn Permits) -> Result<Done, CoreError> {
    if line.entity == "project" && line.field == "projects" {
        if who.role() < SyncRole::Member {
            return Err(CoreError::invalid("You can look at this workspace, but not change it."));
        }
        line.entity_id = String::new();
        line.project_id = String::new();
        line.new = json!(order_around_hidden(conn, from_value(line.new.clone(), "order")?, who)?);
    } else {
        let projects = state::projects_of(conn, &line.entity, &line.entity_id)?;
        let Some(project) = projects.into_iter().find(|project| who.role_in(project).is_some()) else {
            // The container is gone, and the order with it. The items it lists have lines of their own.
            return Ok(Done::Nothing(LineOutcome::Older));
        };
        need(who, &project, SyncRole::Member)?;
        if line.field == "lanes" {
            line.new = json!(backlog_first(conn, from_value(line.new.clone(), "order")?, &project)?);
        }
        line.project_id = project;
    }
    let _quiet = Quiet::start();
    merge_with_apply(conn, line)
}

fn backlog_first(conn: &Connection, wanted: Vec<String>, project: &str) -> Result<Vec<String>, CoreError> {
    let Some(backlog) = db::first_lane_with_status(conn, project, TaskStatus::Backlog)? else { return Ok(wanted) };
    let others = wanted.into_iter().filter(|lane| *lane != backlog.id);
    Ok(std::iter::once(backlog.id.clone()).chain(others).collect())
}

/// The order of all projects when the ones the user sees go in the order they want and the hidden ones
/// keep their places.
fn order_around_hidden(conn: &Connection, wanted: Vec<String>, who: &dyn Permits) -> Result<Vec<String>, CoreError> {
    let now = state::order(conn, "project", "", "projects")?;
    let seen: HashSet<&String> = now.iter().filter(|project| who.role_in(project).is_some()).collect();
    let mut left = seen.clone();
    let ordered: Vec<&String> = wanted.iter().chain(&now).filter(|project| left.remove(project)).collect();
    let mut next = ordered.into_iter();
    Ok(now
        .iter()
        .map(|project| if seen.contains(project) { next.next().unwrap_or(project) } else { project }.clone())
        .collect())
}

// MARK: Create

fn create(conn: &Connection, line: &mut Line, who: &dyn Permits) -> Result<Done, CoreError> {
    let Value::Object(mut row) = line.new.clone() else { return Err(CoreError::invalid("The change has no item.")) };
    let link = line.entity == "link";
    let here = state::projects_of(conn, &line.entity, &line.entity_id)?;
    if !here.is_empty() {
        if here.iter().any(|project| who.role_in(project).is_none()) {
            return Err(if link {
                CoreError::invalid(NO_LINK)
            } else {
                CoreError::invalid(format!("That {} can't be added.", noun(&line.entity)))
            });
        }
        for project in &here {
            need(who, project, SyncRole::Member)?;
        }
        line.project_id = here[0].clone();
        return create_again(conn, line, row);
    }
    if feed::current_clock(conn, &line.entity, &line.entity_id, "")? >= line.clock {
        // Deleted here since.
        return Ok(Done::Nothing(LineOutcome::Older));
    }
    check_id(&line.entity_id)?;
    fit_form(&line.entity, &mut row)?;
    for field in ["agent", "agent_session", "agent_claim"] {
        row.remove(field);
    }
    if line.entity == "cycle" {
        validate_cycle_dates(text(&row, "start_date"), text(&row, "end_date"))?;
    }
    if line.entity == "project" {
        for (field, what) in [("key", "a key"), ("color", "a color")] {
            if text(&row, field).is_empty() {
                return Err(CoreError::invalid(format!("A project needs {what}.")));
            }
        }
        if who.role() < SyncRole::Member {
            return Err(CoreError::invalid("You can look at this workspace, but not change it."));
        }
        // The replica can't know how many projects there are.
        row.insert("sort_order".into(), json!(db::next_project_order(conn)?));
        line.project_id = line.entity_id.clone();
        line.new = Value::Object(row);
        return merge_with_apply(conn, line);
    }
    if link {
        return create_link(conn, line, row, who);
    }
    if line.entity == "outside" {
        return create_outside(conn, line, row, who);
    }
    let project = text(&row, "project_id").to_string();
    if !db::project_exists(conn, &project)? {
        return Err(gone("project"));
    }
    need(who, &project, SyncRole::Member)?;
    line.project_id = project.clone();
    match line.entity.as_str() {
        "lane" if text(&row, "status") == TaskStatus::Backlog.as_str() => {
            if db::first_lane_with_status(conn, &project, TaskStatus::Backlog)?.is_some() {
                return Err(CoreError::invalid("A project has one backlog."));
            }
        }
        "task" => {
            let number = row.get("number").and_then(Value::as_i64).unwrap_or_default();
            if was_deleted(conn, &project, number, &line.entity_id)? {
                row.remove("number");
            }
            fit_task(conn, &mut row)?;
        }
        "pin" => {
            let pin: Pin = from_value(Value::Object(row.clone()), "pin")?;
            let entity = pinned_entity(pin.kind);
            if state::projects_of(conn, entity, &pin.item_id)? != [project] {
                return Err(gone(entity));
            }
            if db::pin_for_item(conn, pin.kind, &pin.item_id)?.is_some() {
                // Somebody else pinned it: it is pinned, which is what the user wanted.
                return Ok(Done::Nothing(LineOutcome::Older));
            }
        }
        _ => {}
    }
    line.new = Value::Object(row);
    merge_with_apply(conn, line)
}

pub(super) fn pinned_entity(kind: PinKind) -> &'static str {
    match kind {
        PinKind::Task => "task",
        PinKind::Cycle => "cycle",
        PinKind::Module => "module",
    }
}

/// A create for an item the store has: each field on its own, without what never changes this way.
fn create_again(conn: &Connection, line: &mut Line, mut row: Map<String, Value>) -> Result<Done, CoreError> {
    if ["link", "pin"].contains(&line.entity.as_str()) {
        return Ok(Done::Older);
    }
    for field in ["number", "status", "completed_at", "agent", "agent_session", "agent_claim", "label_ids"] {
        // A lane's status is its own; a task's follows its lane.
        if !(line.entity == "lane" && field == "status") {
            row.remove(field);
        }
    }
    fit_form(&line.entity, &mut row)?;
    if line.entity == "task" {
        fit_references(conn, &mut row, &line.project_id)?;
    }
    if line.entity == "outside" {
        row.retain(|field, _| ["url", "agreed", "updated_at"].contains(&field.as_str()));
    }
    let now = state::row(conn, &line.entity, &line.entity_id)?.unwrap_or_default();
    let same = row.iter().all(|(field, value)| field == "sort_order" || now.get(field) == Some(value));
    line.new = Value::Object(row);
    // Sent again under a new device id, most likely; nothing to note in History.
    if same { Ok(Done::Older) } else { merge_with_apply(conn, line) }
}

/// Makes a new work item's row fit the project as it is: a lane that is gone becomes the backlog, a
/// module or cycle that is gone is left off, and a number that is taken becomes the next free one.
/// Its labels come as a change of their own.
pub(super) fn fit_task(conn: &Connection, row: &mut Map<String, Value>) -> Result<(), CoreError> {
    row.remove("label_ids");
    let project = text(row, "project_id").to_string();
    fit_references(conn, row, &project)?;
    let number = row.get("number").and_then(Value::as_i64).unwrap_or_default();
    // Past a billion it isn't a number anybody counted up to, and the next ones would follow it.
    if !(1..1_000_000_000).contains(&number) || number_is_taken(conn, &project, number, text(row, "id"))? {
        db::sync_next_number(conn, &project)?;
        row.insert("number".into(), json!(db::take_task_number(conn, &project)?));
    }
    Ok(())
}

/// Whether another item had this number and is deleted: numbers aren't given out again. A replica that
/// came later doesn't know.
fn was_deleted(conn: &Connection, project: &str, number: i64, but: &str) -> Result<bool, CoreError> {
    // A new number needs no look into History.
    let next = "SELECT next_number FROM project WHERE id = ?1";
    if number >= conn.prepare_cached(next)?.query_row([project], |row| row.get(0))? {
        return Ok(false);
    }
    let sql = "SELECT EXISTS (SELECT 1 FROM entity_change
                               WHERE entity = 'task' AND field = 'deleted' AND project_id = ?1 AND entity_id != ?3
                                 AND json_valid(old_raw) AND json_extract(old_raw, '$.number') = ?2)";
    Ok(conn.prepare_cached(sql)?.query_row(params![project, number, but], |row| row.get(0))?)
}

pub(super) fn number_is_taken(conn: &Connection, project: &str, number: i64, but: &str) -> Result<bool, CoreError> {
    let sql = "SELECT EXISTS (SELECT 1 FROM task WHERE project_id = ?1 AND number = ?2 AND id != ?3)";
    Ok(conn.prepare_cached(sql)?.query_row(params![project, number, but], |row| row.get(0))?)
}

fn fit_references(conn: &Connection, row: &mut Map<String, Value>, project: &str) -> Result<(), CoreError> {
    if row.contains_key("lane_id") {
        let lane = lane_or_backlog(conn, text(row, "lane_id"), project)?;
        row.insert("lane_id".into(), json!(lane));
    }
    for (field, entity) in [("module_id", "module"), ("cycle_id", "cycle")] {
        if !text(row, field).is_empty() && state::projects_of(conn, entity, text(row, field))? != [project] {
            row.insert(field.into(), Value::Null);
        }
    }
    Ok(())
}

/// The lane, when the project has it, and otherwise the project's backlog.
pub(super) fn lane_or_backlog(conn: &Connection, lane: &str, project: &str) -> Result<String, CoreError> {
    if state::projects_of(conn, "lane", lane)? == [project] {
        return Ok(lane.to_string());
    }
    let backlog = match db::first_lane_with_status(conn, project, TaskStatus::Backlog)? {
        Some(backlog) => Some(backlog),
        None => db::lanes(conn, project)?.into_iter().next(),
    };
    backlog.map(|lane| lane.id).ok_or_else(|| gone("lane"))
}

fn create_link(
    conn: &Connection,
    line: &mut Line,
    row: Map<String, Value>,
    who: &dyn Permits,
) -> Result<Done, CoreError> {
    let link: ItemLink = from_value(Value::Object(row), "link")?;
    if link.id != line.entity_id {
        return Err(CoreError::invalid("The item's id doesn't match the change."));
    }
    let mut ends = Vec::new();
    for task_id in std::iter::once(&link.source_item).chain(&link.target_item) {
        let project = state::task_project(conn, task_id)?.filter(|project| who.role_in(project).is_some());
        ends.push(project.ok_or_else(|| CoreError::invalid(NO_LINK))?);
    }
    for project in &ends {
        need(who, project, SyncRole::Member)?;
    }
    line.project_id = ends[0].clone();
    if db::item_link_exists(
        conn,
        &link.source_item,
        link.kind,
        link.target_item.as_deref(),
        link.target_ref.as_deref(),
    )? {
        // Somebody else made the same link: it is there, which is what the user wanted.
        return Ok(Done::Nothing(LineOutcome::Older));
    }
    crate::store::check_new_link(conn, &link, &hidden(conn, who)?)?;
    db::write_item_link(conn, &link)?;
    record_link(conn, line, &link, true)?;
    Ok(Done::Applied)
}

fn hidden(conn: &Connection, who: &dyn Permits) -> Result<Hidden, CoreError> {
    let all = state::order(conn, "project", "", "projects")?;
    Ok(all.into_iter().filter(|project| who.role_in(project).is_none()).collect())
}

/// A link's entry in its source's History, as it is when made in the app (`store::record_link`).
fn record_link(conn: &Connection, line: &Line, link: &ItemLink, added: bool) -> Result<(), CoreError> {
    let (name, project) = match &link.target_item {
        Some(target) => {
            let target = db::task(conn, target)?;
            let key = db::project(conn, &target.project_id)?.key;
            (format!("{key}-{}", target.number), target.project_id)
        }
        None => (link.target_ref.clone().unwrap_or_default(), String::new()),
    };
    let shown = format!("{} {name}", link.kind.as_str());
    record_on_task(conn, line, &link.source_item, "links", &shown, added)?;
    conn.prepare_cached("UPDATE task_change SET target_project = ?1 WHERE seq = last_insert_rowid()")?
        .execute([project])?;
    Ok(())
}

fn record_on_task(
    conn: &Connection,
    line: &Line,
    task_id: &str,
    field: &str,
    shown: &str,
    added: bool,
) -> Result<(), CoreError> {
    let on_task = Line { entity: "task".into(), entity_id: task_id.into(), op: String::new(), ..line.clone() };
    let shown = if added { Shown::text(field, "", shown) } else { Shown::text(field, shown, "") };
    apply::record(conn, &on_task, "applied", shown, "")
}

fn create_outside(
    conn: &Connection,
    line: &mut Line,
    mut row: Map<String, Value>,
    who: &dyn Permits,
) -> Result<Done, CoreError> {
    // As it is stored, or a hidden item's link would be found only after the check below.
    let connector = normalize_agent(text(&row, "connector"))?;
    row.insert("connector".into(), json!(connector));
    line.new = Value::Object(row.clone());
    let link: OutsideLink = from_value(Value::Object(row), "outside link")?;
    let project = state::task_project(conn, &link.task_id)?.filter(|project| who.role_in(project).is_some());
    let project = project.ok_or_else(|| gone("task"))?;
    need(who, &project, SyncRole::Member)?;
    line.project_id = project;
    check_outside_item(conn, &link.connector, &link.outside_id, &link.id, who)?;
    {
        let _quiet = Quiet::start();
        merge_with_apply(conn, line)?;
    }
    let shown = format!("{} {}", link.connector, link.outside_id);
    record_on_task(conn, line, &link.task_id, "outside link", &shown, true)?;
    Ok(Done::Applied)
}

/// Two items can't be tied to one outside item. When the other one is hidden, the refusal says so in
/// words that don't tell of it.
fn check_outside_item(
    conn: &Connection,
    connector: &str,
    outside_id: &str,
    id: &str,
    who: &dyn Permits,
) -> Result<(), CoreError> {
    let other = db::outside_link_by(conn, connector, Some(outside_id), None)?;
    let Some(other) = other.filter(|other| other.outside_id == outside_id && other.id != id) else { return Ok(()) };
    let seen = state::task_project(conn, &other.task_id)?.is_some_and(|project| who.role_in(&project).is_some());
    Err(if seen {
        CoreError::invalid(format!("Another item has that {connector} link already."))
    } else {
        CoreError::invalid(NO_LINK)
    })
}

// MARK: Set

fn set(conn: &Connection, line: &mut Line, who: &dyn Permits) -> Result<Done, CoreError> {
    let (entity, field) = (line.entity.clone(), line.field.clone());
    if ["id", "project_id", "created_at"].contains(&field.as_str())
        || (field == "sort_order" && state::has_order(&entity))
    {
        return Err(CoreError::invalid(format!("A {}'s {field} isn't changed this way.", noun(&entity))));
    }
    line.new = fitted(&entity, &field, line.new.take())?;
    let project = line.project_id.clone();
    match (entity.as_str(), field.as_str()) {
        // It follows the lane, whichever that is by now.
        ("task", "status") => {
            let status = db::task(conn, &line.entity_id)?.status;
            if line.new.as_str() != Some(status.as_str()) {
                return Ok(Done::Nothing(LineOutcome::Older));
            }
        }
        // Ids that were given out never change.
        ("task", "number") => return Ok(Done::Nothing(LineOutcome::Older)),
        ("task", "lane_id") => {
            line.new = json!(lane_or_backlog(conn, line.new.as_str().unwrap_or_default(), &project)?);
        }
        ("task", "module_id" | "cycle_id" | "label_ids") => {
            let named = field.trim_end_matches("_ids").trim_end_matches("_id");
            let ids = match &line.new {
                Value::Array(ids) => ids.iter().filter_map(Value::as_str).collect(),
                one => Vec::from_iter(one.as_str()),
            };
            for id in ids {
                if state::projects_of(conn, named, id)? != [project.as_str()] {
                    return Err(gone(named));
                }
            }
        }
        ("outside", "outside_id") => {
            let connector = db::outside_link(conn, &line.entity_id)?.connector;
            check_outside_item(conn, &connector, line.new.as_str().unwrap_or_default(), &line.entity_id, who)?;
        }
        _ => {}
    }
    let done = merge_with_apply(conn, line)?;
    if entity == "task" && matches!(done, Done::Applied) {
        tidy_history(conn, line)?;
    }
    Ok(done)
}

/// Typing reaches the server as many lines. A title or notes change that follows the item's latest
/// entry, by the same person and device within a minute, extends that entry (`store::record_text`), and
/// one that changes nothing leaves none.
fn tidy_history(conn: &Connection, line: &Line) -> Result<(), CoreError> {
    struct Entry {
        seq: i64,
        at: i64,
        same_edit: (String, String, String, String),
        old_raw: String,
        new_raw: String,
        origin: String,
    }
    let mut statement = conn.prepare_cached(
        "SELECT seq, at, field, actor, device, outcome, old_raw, new_raw, origin FROM task_change
         WHERE task_id = ?1 ORDER BY seq DESC LIMIT 2",
    )?;
    let entries: Vec<Entry> = statement
        .query_map([&line.entity_id], |row| {
            Ok(Entry {
                seq: row.get(0)?,
                at: row.get(1)?,
                same_edit: (row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?),
                old_raw: row.get(6)?,
                new_raw: row.get(7)?,
                origin: row.get(8)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    let Some(new) = entries.first().filter(|entry| entry.origin == line.id) else { return Ok(()) };
    if new.old_raw == new.new_raw {
        return db::delete_change(conn, new.seq);
    }
    let Some(before) = entries.get(1) else { return Ok(()) };
    if !["title", "notes"].contains(&line.field.as_str())
        || before.same_edit != new.same_edit
        || !(0..TEXT_EDIT_WINDOW_MS).contains(&(new.at - before.at))
    {
        return Ok(());
    }
    if before.old_raw == new.new_raw {
        db::delete_change(conn, before.seq)?;
    } else {
        conn.prepare_cached(
            "UPDATE task_change SET (new_value, new_raw, at, clock, origin) =
                 (SELECT new_value, new_raw, at, clock, origin FROM task_change WHERE seq = ?2) WHERE seq = ?1",
        )?
        .execute([before.seq, new.seq])?;
    }
    db::delete_change(conn, new.seq)
}

/// Ids as every store makes them, with room for others. A comma would split a label's id in two where a
/// work item's labels are read, and an id is part of an address.
fn check_id(id: &str) -> Result<(), CoreError> {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"-_".contains(&byte);
    if (1..=64).contains(&id.len()) && id.bytes().all(plain) {
        return Ok(());
    }
    Err(CoreError::invalid("An item's id is 1 to 64 letters, digits, dashes or underscores."))
}

fn fit_form(entity: &str, row: &mut Map<String, Value>) -> Result<(), CoreError> {
    for (field, value) in row.iter_mut() {
        *value = fitted(entity, field, value.take())?;
    }
    Ok(())
}

/// The value as the store may keep it: a time within reason, and otherwise as it came, when its form is
/// right.
fn fitted(entity: &str, field: &str, value: Value) -> Result<Value, CoreError> {
    check_form(entity, field, &value)?;
    let time = ["created_at", "completed_at", "archived_at", "updated_at"].contains(&field);
    Ok(value.as_i64().filter(|_| time).map(|at| json!(sane_time(at))).unwrap_or(value))
}

/// What the store's own methods check and `apply` leaves to the device that made the change. Two dates
/// of a cycle come as two lines, and so do a commit and its time: only each one's form is checked here,
/// and `settle` looks at the two together.
fn check_form(entity: &str, field: &str, value: &Value) -> Result<(), CoreError> {
    let text = value.as_str().unwrap_or_default();
    match (entity, field) {
        // Far from the largest number there is, which would leave no room for the next item.
        (_, "sort_order") if !value.as_i64().is_some_and(|place| (0..1_000_000_000).contains(&place)) => {
            Err(CoreError::invalid("An item's place is a number from 0 to a billion."))
        }
        ("cycle", "name") => required_text(text, "Cycle name").map(drop),
        ("project", "color") => required_text(text, "Project color").map(drop),
        ("outside", "outside_id") if text.trim() != text || text.is_empty() => {
            Err(CoreError::invalid("An outside id can't be empty or have spaces around it."))
        }
        ("outside", "agreed") if !text.is_empty() && !serde_json::from_str::<Map<String, Value>>(text).is_ok() => {
            Err(CoreError::invalid("The agreed values are a JSON object."))
        }
        ("project", "key") if normalized_key(text)? != text => {
            Err(CoreError::invalid("A project key is 1 to 5 capital letters or digits."))
        }
        ("project", "theme_colors") => {
            let colors: Vec<String> = from_value(value.clone(), "list of colors")?;
            if normalized_theme_colors(&colors)? == colors {
                return Ok(());
            }
            Err(CoreError::invalid("A theme's colors are written like #1A2B3C."))
        }
        ("project", "theme_intensity" | "theme_grain") if !value.as_i64().is_some_and(|n| (0..=100).contains(&n)) => {
            Err(CoreError::invalid("A theme's intensity and grain are 0 to 100."))
        }
        ("cycle", "start_date" | "end_date") => validate_date(text),
        ("task", "commit_id") if !value.is_null() => {
            validate_commit_metadata(Some(text), Some("2000-01-01T00:00:00+00:00"))
        }
        ("task", "commit_date") if !value.is_null() => validate_commit_metadata(Some(&"0".repeat(40)), Some(text)),
        _ => Ok(()),
    }
}

// MARK: Two fields that belong together

/// Puts right what two people's edits, or half of one, left of a cycle's dates and of a commit and its
/// time. Of the dates, the one that was set last stays and the other moves to the same day; a commit
/// without its time, or a time without its commit, goes.
///
/// The server does it in changes of its own, with the clock of the edit that stays: the other half of
/// that edit may still be on its way, and has to win over this.
pub(super) fn settle(conn: &Connection, lines: &[Line]) -> Result<(), CoreError> {
    let mut last: BTreeMap<(&str, &str), &Line> = BTreeMap::new();
    for line in lines {
        let dates = line.entity == "cycle" && ["start_date", "end_date", ""].contains(&line.field.as_str());
        let commit = line.entity == "task" && ["commit_id", "commit_date", ""].contains(&line.field.as_str());
        if ["create", "set"].contains(&line.op.as_str()) && (dates || commit) {
            last.insert((&line.entity, &line.entity_id), line);
        }
    }
    for ((entity, id), line) in last {
        let Some(row) = state::row(conn, entity, id)? else { continue };
        let fields = if entity == "cycle" { ["start_date", "end_date"] } else { ["commit_id", "commit_date"] };
        let [first, second] = fields.map(|field| row.get(field).unwrap_or(&Value::Null));
        let fine =
            if entity == "cycle" { first.as_str() <= second.as_str() } else { first.is_null() == second.is_null() };
        if fine {
            continue;
        }
        let first_clock = feed::current_clock(conn, entity, id, fields[0])?;
        let second_clock = feed::current_clock(conn, entity, id, fields[1])?;
        let (field, new) = match entity {
            "cycle" if first_clock > second_clock => (fields[1], first.clone()),
            "cycle" => (fields[0], second.clone()),
            _ => (if first.is_null() { fields[1] } else { fields[0] }, Value::Null),
        };
        let device = db::device_id(conn)?;
        let Some(clock) = Clock::parse(&first_clock.max(second_clock)) else { continue };
        let ours = Line {
            id: String::new(),
            clock: Clock { device: device.clone(), ..clock }.to_string(),
            device,
            project_id: state::projects_of(conn, entity, id)?.into_iter().next().unwrap_or_default(),
            op: "set".into(),
            field: field.into(),
            old: row.get(field).cloned().unwrap_or_default(),
            new,
            ..line.clone()
        };
        apply::set(conn, &ours, &mut Summary::default())?;
        feed::insert_line(conn, &ours)?;
    }
    Ok(())
}

// MARK: Delete

/// Deletes as the app does, with what the database takes along, unless the item was edited since.
fn delete(conn: &Connection, line: &Line, who: &dyn Permits) -> Result<Done, CoreError> {
    if line.entity == "project" {
        need(who, &line.entity_id, SyncRole::Admin)?;
    }
    if line.clock <= feed::current_clock(conn, &line.entity, &line.entity_id, "")? {
        apply::older(conn, line)?;
        return Ok(Done::Older);
    }
    if line.entity == "lane" {
        if db::lane(conn, &line.entity_id)?.status == TaskStatus::Backlog {
            return Err(CoreError::invalid("The backlog can't be deleted."));
        }
        if !db::task_ids_in_lane(conn, &line.entity_id)?.is_empty() {
            return Err(CoreError::invalid("The lane has work items that you hadn't seen."));
        }
    }
    db::see_clock(conn, &Clock::parse(&line.clock).ok_or_else(|| CoreError::invalid("The change has no clock."))?)?;
    db::keep_deleted(conn, &line.entity, &line.entity_id, &line.project_id)?;
    conn.prepare_cached("UPDATE entity_change SET at = ?1, origin = ?2 WHERE seq = last_insert_rowid()")?
        .execute(params![line.at, line.id])?;
    if let Some(link) = (line.entity == "link").then(|| db::item_link(conn, &line.entity_id)).transpose()? {
        record_link(conn, line, &link, false)?;
    }
    if line.entity == "outside"
        && let Some(link) = missing_is_none(db::outside_link(conn, &line.entity_id))?
    {
        let shown = format!("{} {}", link.connector, link.outside_id);
        record_on_task(conn, line, &link.task_id, "outside link", &shown, false)?;
    }
    conn.execute(&format!("DELETE FROM {} WHERE id = ?1", apply::table(&line.entity)?), [&line.entity_id])?;
    Ok(Done::Applied)
}
