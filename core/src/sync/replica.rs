//! The replica's side: what waits to be sent, and taking the server's answer. The server's rows
//! replace the ones here, and edits that weren't sent yet go back on top of them.
//!
//! A replica may hold less than the server for as long as it has unsent deletes: rows that name
//! something deleted here are fitted or left out. Once the delete is sent, either the server did the
//! same, or it names the project in `missing` and everything comes back.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

use super::digest::digest;
use super::merge::{fit_task, lane_or_backlog, noun, number_is_taken, pinned_entity};
use super::state::{self, ENTITIES, text};
use super::types::{
    Binding, Changes, Claim, HistoryKind, HistoryRow, LineOutcome, MAX_LINES, NewBinding, Order, Outgoing,
    ProjectState, RefusedChange, SyncAnswer, SyncRequest, Taken,
};
use super::{CORE_VERSION, refuse_when_bound, transaction};
use crate::apply::{self, Line, Quiet, Summary, from_value};
use crate::clock::Clock;
use crate::db;
use crate::error::CoreError;
use crate::feed::{self, Stamp, Target};
use crate::model::{
    AgentSession, Cycle, ItemLink, Lane, Module, OutsideLink, Pin, Project, TaskItem, TaskLabel, TaskStatus,
};

/// A request stays under the server's 16 MiB with room to spare. One line may be larger; it goes alone.
const MAX_BYTES: usize = 8 * 1024 * 1024;

const NO_ACCESS: &str = "This project was deleted, or you no longer have access to it.";

// MARK: Binding

pub(super) fn binding(conn: &Connection) -> Result<Option<Binding>, CoreError> {
    let found = conn
        .prepare_cached("SELECT server, workspace, user, cursor, pushed, revision FROM sync_binding")?
        .query_row([], |row| {
            Ok(Binding {
                server: row.get(0)?,
                workspace: row.get(1)?,
                user: row.get(2)?,
                cursor: row.get(3)?,
                pushed: row.get(4)?,
                revision: row.get::<_, i64>(5)? as u64,
                have: Vec::new(),
            })
        })
        .optional()?;
    let Some(binding) = found else { return Ok(None) };
    let have = db::ids(conn, "SELECT project_id FROM sync_have WHERE ?1 = ?1 ORDER BY project_id", "")?;
    Ok(Some(Binding { have, ..binding }))
}

fn bound(conn: &Connection) -> Result<Binding, CoreError> {
    binding(conn)?.ok_or_else(|| CoreError::invalid("This workspace doesn't sync with a team server."))
}

pub(super) fn bind(conn: &Connection, new: &NewBinding) -> Result<(), CoreError> {
    transaction(conn, true, || {
        refuse_when_bound(conn, "This workspace syncs with a team server already.")?;
        conn.execute(
            "INSERT INTO sync_binding (one, server, workspace, user, pushed) VALUES (1, ?1, ?2, ?3, ?4)",
            params![new.server, new.workspace, new.user, new.pushed],
        )?;
        Ok(())
    })
}

/// In one statement, so that a crash leaves the store bound to the one address or the other.
pub(super) fn move_to(conn: &Connection, server: &str) -> Result<(), CoreError> {
    match conn.execute("UPDATE sync_binding SET server = ?1", [server])? {
        0 => Err(CoreError::invalid("This workspace doesn't sync with a team server.")),
        _ => Ok(()),
    }
}

pub(super) fn unbind(conn: &Connection) -> Result<(), CoreError> {
    transaction(conn, true, || {
        // Entries are this store's own from now on, and a claim here would hold nothing.
        conn.execute_batch(
            "DELETE FROM sync_binding; DELETE FROM sync_have;
             UPDATE task_change SET number = 0 WHERE number != 0;
             UPDATE entity_change SET number = 0 WHERE number != 0;",
        )?;
        set_claims(conn, &[])
    })
}

pub(super) fn export(conn: &Connection) -> Result<(String, i64), CoreError> {
    transaction(conn, false, || {
        let last = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM change_feed", [], |row| row.get(0))?;
        Ok((crate::transfer::export(conn)?, last))
    })
}

pub(super) fn new_device(conn: &Connection) -> Result<(), CoreError> {
    transaction(conn, true, || {
        let old = db::device_id(conn)?;
        let new: String = conn.query_row("SELECT lower(hex(randomblob(8)))", [], |row| row.get(0))?;
        conn.execute("UPDATE device SET id = ?1, clock = replace(clock, ?2, ?1)", [&new, &old])?;
        if let Some(binding) = binding(conn)? {
            conn.execute(
                "UPDATE change_feed SET device = ?1, clock = replace(clock, ?2, ?1)
                  WHERE seq > ?3 AND origin = '' AND device = ?2",
                params![new, old, binding.pushed],
            )?;
        }
        Ok(())
    })
}

// MARK: Sending

/// A line that waits to be sent, without its values: those can be large, and few of them are needed.
struct Unsent {
    seq: i64,
    clock: String,
    entity: String,
    entity_id: String,
    project_id: String,
    op: String,
    field: String,
}

/// This store's own lines after `after`.
fn unsent(conn: &Connection, after: i64) -> Result<Vec<Unsent>, CoreError> {
    let mut statement = conn.prepare_cached(
        "SELECT seq, clock, entity, entity_id, project_id, op, field FROM change_feed
          WHERE seq > ?1 AND origin = '' AND device = (SELECT id FROM device) ORDER BY seq",
    )?;
    let rows = statement.query_map([after], |row| {
        Ok(Unsent {
            seq: row.get(0)?,
            clock: row.get(1)?,
            entity: row.get(2)?,
            entity_id: row.get(3)?,
            project_id: row.get(4)?,
            op: row.get(5)?,
            field: row.get(6)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The same lines with their values.
fn whole<'a>(conn: &Connection, lines: impl IntoIterator<Item = &'a Unsent>) -> Result<Vec<Line>, CoreError> {
    let mut found = Vec::new();
    for line in lines {
        found.extend(crate::discard::lines(conn, "seq = ?1", [line.seq])?.into_iter().map(|(_, line)| line));
    }
    Ok(found)
}

pub(super) fn pending(conn: &Connection) -> Result<u32, CoreError> {
    let Some(binding) = binding(conn)? else { return Ok(0) };
    count_unsent(conn, binding.pushed)
}

fn count_unsent(conn: &Connection, after: i64) -> Result<u32, CoreError> {
    let sql = "SELECT COUNT(*) FROM change_feed WHERE seq > ?1 AND origin = '' AND device = (SELECT id FROM device)";
    Ok(conn.prepare_cached(sql)?.query_row([after], |row| row.get(0))?)
}

pub(super) fn request(conn: &Connection, limit: usize) -> Result<Outgoing, CoreError> {
    transaction(conn, false, || {
        let binding = bound(conn)?;
        let device = db::device_id(conn)?;
        let limit = limit.clamp(1, MAX_LINES);
        let next = crate::discard::lines(
            conn,
            "seq > ?1 AND origin = '' AND device = ?2 ORDER BY seq LIMIT ?3",
            params![binding.pushed, device, limit as i64 + 1],
        )?;
        let (mut lines, mut last, mut bytes) = (Vec::new(), binding.pushed, 0);
        for (seq, line) in next.iter().take(limit) {
            let line = as_json(line);
            bytes += line.to_string().len();
            if bytes > MAX_BYTES && !lines.is_empty() {
                break;
            }
            lines.push(line);
            last = *seq;
        }
        // A commit and its time go together: the server doesn't keep one without the other.
        let sent = lines.len();
        if let Some([(before, a), (after, b)]) = next.get(sent.saturating_sub(1)..sent + 1)
            && a.entity == "task"
            && a.entity_id == b.entity_id
            && [a, b].iter().all(|line| line.op == "set" && ["commit_id", "commit_date"].contains(&line.field.as_str()))
            && a.field != b.field
        {
            if sent == 1 {
                lines.push(as_json(b));
                last = *after;
            } else {
                lines.pop();
                last = before - 1;
            }
        }
        Ok(Outgoing {
            more: lines.len() < next.len(),
            pushed: binding.pushed,
            last,
            request: SyncRequest { device, core: CORE_VERSION, cursor: binding.cursor, have: binding.have, lines },
        })
    })
}

fn as_json(line: &Line) -> Value {
    json!({
        "id": line.id, "clock": line.clock, "at": line.at, "device": line.device, "actor": line.actor,
        "entity": line.entity, "entity_id": line.entity_id, "project_id": line.project_id,
        "op": line.op, "field": line.field, "old": line.old, "new": line.new,
    })
}

// MARK: Taking

pub(super) fn take(conn: &Connection, asked: &Outgoing, answer: &SyncAnswer) -> Result<Taken, CoreError> {
    let taken = take_in(conn, asked, answer)?;
    if !taken.forgotten.is_empty() {
        // `forget` has overwritten what it deleted. Older copies of the same text can be left in the unused
        // parts of other pages, and all of it is in the log beside the file: write both anew. When
        // somebody else is using the file that fails, and a later time will do.
        let _ = conn.execute_batch("VACUUM");
        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
    Ok(taken)
}

fn take_in(conn: &Connection, asked: &Outgoing, answer: &SyncAnswer) -> Result<Taken, CoreError> {
    transaction(conn, true, || {
        let binding = bound(conn)?;
        // Projects can come and go with the user's access, which moves neither of the other two.
        if binding.cursor != asked.request.cursor
            || binding.pushed != asked.pushed
            || binding.have != asked.request.have
            || db::device_id(conn)? != asked.request.device
        {
            return Ok(Taken { dropped: true, ..Taken::default() });
        }
        let mut taken = Taken::default();
        let mut unsent = unsent(conn, asked.last)?;
        let seen: BTreeSet<&str> = answer.projects.iter().map(|project| project.id.as_str()).collect();
        let mut have: BTreeSet<String> = asked.request.have.iter().cloned().collect();
        have.retain(|project| seen.contains(project.as_str()) && !answer.missing.contains(project));

        let reasons: HashMap<&str, &str> = answer
            .results
            .iter()
            .filter(|result| result.outcome == LineOutcome::Refused)
            .map(|result| (result.id.as_str(), result.reason.as_deref().unwrap_or_default()))
            .collect();
        let sent = asked.request.lines.iter().filter_map(|line| Line::parse(line).ok());
        let refused: Vec<(Line, &str)> =
            sent.filter_map(|line| reasons.get(line.id.as_str()).map(|reason| (line, *reason))).collect();
        taken.refused += refuse(conn, &refused)?;

        // A project made here that the server hasn't heard of yet stays.
        let made_here: BTreeSet<&str> = unsent
            .iter()
            .filter(|line| line.entity == "project" && line.op == "create")
            .map(|line| line.entity_id.as_str())
            .collect();
        let forgotten: Vec<String> = state::order(conn, "project", "", "projects")?
            .into_iter()
            .filter(|project| !seen.contains(project.as_str()) && !made_here.contains(project.as_str()))
            .collect();
        for project in &forgotten {
            let (lost, kept): (Vec<_>, Vec<_>) =
                unsent.into_iter().partition(|line| line.project_id == *project || line.entity_id == *project);
            unsent = kept;
            let lost: Vec<(Line, &str)> = whole(conn, &lost)?.into_iter().map(|line| (line, NO_ACCESS)).collect();
            taken.refused += refuse(conn, &lost)?;
            let gone = answer.changes.gone.iter().find(|gone| gone.entity == "project" && gone.id == *project);
            let (actor, at) = gone.map_or(("", db::now_millis()), |gone| (gone.actor.as_str(), gone.at));
            forget(conn, project, &Stamp { origin: &origin(&answer.cursor), actor, at })?;
        }

        drop_own_history(conn, &have, &unsent)?;
        write(conn, without_deleted(conn, &answer.changes, &have)?.as_ref(), &unsent, &have, &origin(&answer.cursor))?;
        set_claims(conn, &answer.claims)?;
        follow_clock(conn, &answer.clock)?;

        if unsent.is_empty() && answer.core == CORE_VERSION {
            for (project, theirs) in &answer.digests {
                if have.contains(project) && digest(conn, project, &|other| have.contains(other), &[])? != *theirs {
                    taken.mismatched.push(project.clone());
                }
            }
            have.retain(|project| !taken.mismatched.contains(project));
        }
        if binding.cursor.as_deref() != Some(&answer.cursor)
            || binding.pushed != asked.last
            || binding.revision != answer.revision
        {
            conn.execute(
                "UPDATE sync_binding SET cursor = ?1, pushed = ?2, revision = ?3",
                params![answer.cursor, asked.last, answer.revision as i64],
            )?;
        }
        if !have.iter().eq(binding.have.iter()) {
            conn.execute("DELETE FROM sync_have", [])?;
            for project in &have {
                conn.execute("INSERT INTO sync_have (project_id) VALUES (?1)", [project])?;
            }
        }
        taken.missing = answer.missing.clone();
        taken.pending = unsent.len() as u32;
        taken.forgotten = forgotten;
        Ok(taken)
    })
}

pub(super) fn take_project(conn: &Connection, state: &ProjectState) -> Result<Taken, CoreError> {
    transaction(conn, true, || {
        let binding = bound(conn)?;
        // An answer taken meanwhile is newer than this, and the next one starts after it.
        if state.revision < binding.revision {
            return Ok(Taken { dropped: true, ..Taken::default() });
        }
        let project = &state.project_id;
        let unsent = unsent(conn, binding.pushed)?;
        let origin = origin(&format!("{}:{project}", binding.cursor.as_deref().unwrap_or_default()));

        // What the state doesn't have is gone, but for what was made here and not sent yet.
        let mut stays: BTreeSet<(&str, &str)> = unsent
            .iter()
            .filter(|line| line.op == "create")
            .map(|line| (line.entity.as_str(), line.entity_id.as_str()))
            .collect();
        for (entity, rows) in &state.changes.rows {
            stays.extend(rows.iter().map(|row| (entity.as_str(), text(&row.row, "id"))));
        }
        let mut changes = state.changes.clone();
        for (entity, id) in state::ids_of(conn, project)? {
            if !stays.contains(&(entity, id.as_str())) {
                changes.gone.push(super::types::Gone {
                    entity: entity.into(),
                    id,
                    project_id: project.clone(),
                    actor: String::new(),
                    at: db::now_millis(),
                });
            }
        }

        let mut have: BTreeSet<String> = binding.have.iter().cloned().collect();
        have.insert(project.clone());
        drop_own_history(conn, &have, &unsent)?;
        conn.execute(
            "DELETE FROM task_change WHERE number != 0 AND task_id IN (SELECT id FROM task WHERE project_id = ?1)",
            [project],
        )?;
        conn.execute("DELETE FROM entity_change WHERE number != 0 AND project_id = ?1", [project])?;
        write(conn, &changes, &unsent, &have, &origin)?;
        follow_clock(conn, &state.clock)?;
        conn.execute("INSERT OR IGNORE INTO sync_have (project_id) VALUES (?1)", [project])?;

        let mut taken = Taken { pending: unsent.len() as u32, ..Taken::default() };
        if unsent.is_empty() && state.core == CORE_VERSION {
            let mut left_out = Vec::new();
            for row in state.changes.rows.get("link").into_iter().flatten() {
                if state::row(conn, "link", text(&row.row, "id"))?.is_none() {
                    left_out.push(from_value::<ItemLink>(Value::Object(row.row.clone()), "link")?);
                }
            }
            if digest(conn, project, &|_| true, &left_out)? != state.digest {
                taken.mismatched.push(project.clone());
            }
        }
        Ok(taken)
    })
}

fn origin(cursor: &str) -> String {
    format!("sync:{cursor}")
}

/// Moves this store's clock past the server's, so an edit made after seeing its state wins over it.
/// However far ahead that is: the server has judged the clocks it took.
fn follow_clock(conn: &Connection, theirs: &str) -> Result<(), CoreError> {
    let Some(theirs) = Clock::parse(theirs) else { return Ok(()) };
    let (device, ours): (String, String) =
        conn.query_row("SELECT id, clock FROM device", [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    if Clock::parse(&ours).is_none_or(|ours| (ours.wall, ours.counter) < (theirs.wall, theirs.counter)) {
        conn.execute("UPDATE device SET clock = ?1", [Clock { device, ..theirs }.to_string()])?;
    }
    Ok(())
}

// MARK: Refused changes

/// Adds lines to the refused list. A task's status and finish time follow its lane, which has a line of
/// its own, and an order is only worth a mention when nothing else of its project was refused.
fn refuse(conn: &Connection, lines: &[(Line, &str)]) -> Result<u32, CoreError> {
    let follows = |line: &Line| line.entity == "task" && ["status", "completed_at"].contains(&line.field.as_str());
    let mut added = 0;
    for (line, reason) in lines {
        let covered = line.op == "order"
            && lines.iter().any(|(other, _)| other.op != "order" && other.project_id == line.project_id);
        if follows(line) || covered {
            continue;
        }
        let value = match &line.new {
            Value::Null => String::new(),
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        conn.prepare_cached(
            "INSERT INTO sync_refused (at, project_id, entity, entity_id, title, op, field, value, reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?
        .execute(params![
            line.at,
            line.project_id,
            line.entity,
            line.entity_id,
            title(conn, line)?,
            line.op,
            line.field,
            value,
            reason
        ])?;
        added += 1;
    }
    Ok(added)
}

/// What the user knows the line's item by.
fn title(conn: &Connection, line: &Line) -> Result<String, CoreError> {
    let row = match state::row(conn, &line.entity, &line.entity_id)? {
        Some(row) => row,
        None => match &line.new {
            Value::Object(row) => row.clone(),
            _ => {
                let sql =
                    "SELECT old_value FROM entity_change WHERE entity = ?1 AND entity_id = ?2 AND field = 'deleted'
                           ORDER BY seq DESC LIMIT 1";
                let kept: Option<String> = conn
                    .prepare_cached(sql)?
                    .query_row([&line.entity, &line.entity_id], |row| row.get(0))
                    .optional()?;
                return Ok(kept.filter(|name| !name.is_empty()).unwrap_or_else(|| noun(&line.entity).to_string()));
            }
        },
    };
    // A link or a pin is known by the item it belongs to.
    let task = [text(&row, "source_item"), text(&row, "task_id"), text(&row, "item_id")];
    for id in task.into_iter().filter(|id| !id.is_empty()) {
        for entity in ["task", "cycle", "module"] {
            if let Some(item) = state::row(conn, entity, id)? {
                return Ok(name_of(&item));
            }
        }
    }
    Ok(Some(name_of(&row)).filter(|name| !name.is_empty()).unwrap_or_else(|| noun(&line.entity).to_string()))
}

fn name_of(row: &Map<String, Value>) -> String {
    [text(row, "title"), text(row, "name")].into_iter().find(|name| !name.is_empty()).unwrap_or_default().to_string()
}

pub(super) fn refused(conn: &Connection) -> Result<Vec<RefusedChange>, CoreError> {
    let mut statement = conn.prepare_cached(
        "SELECT id, at, project_id, entity, entity_id, title, op, field, value, reason FROM sync_refused ORDER BY id DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(RefusedChange {
            id: row.get(0)?,
            at: row.get(1)?,
            project_id: row.get(2)?,
            entity: row.get(3)?,
            entity_id: row.get(4)?,
            title: row.get(5)?,
            op: row.get(6)?,
            field: row.get(7)?,
            value: row.get(8)?,
            reason: row.get(9)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(super) fn clear_refused(conn: &Connection, ids: &[i64]) -> Result<(), CoreError> {
    transaction(conn, true, || {
        for id in ids {
            conn.execute("DELETE FROM sync_refused WHERE id = ?1", [id])?;
        }
        Ok(())
    })
}

// MARK: Forgetting a project

/// Removes every trace of a project: its rows, History, feed rows and clocks, and what other projects'
/// History says about its items. One feed row says that it's gone. What is deleted is overwritten too, or
/// its text would stay in the file.
fn forget(conn: &Connection, project: &str, stamp: &Stamp) -> Result<(), CoreError> {
    conn.query_row("PRAGMA secure_delete = ON", [], |_| Ok(()))?;
    let forgotten = forget_all(conn, project, stamp);
    conn.query_row("PRAGMA secure_delete = OFF", [], |_| Ok(()))?;
    forgotten
}

fn forget_all(conn: &Connection, project: &str, stamp: &Stamp) -> Result<(), CoreError> {
    let mut items: BTreeSet<(String, String)> =
        state::ids_of(conn, project)?.into_iter().map(|(entity, id)| (entity.to_string(), id)).collect();
    let mut statement = conn.prepare("SELECT DISTINCT entity, entity_id FROM change_feed WHERE project_id = ?1")?;
    for row in statement.query_map([project], |row| Ok((row.get(0)?, row.get(1)?)))? {
        items.insert(row?);
    }
    // Links of other projects' items to one of these are rows of those projects.
    let mut statement =
        conn.prepare("SELECT entity_id FROM entity_change WHERE entity = 'link' AND target_project = ?1")?;
    for row in statement.query_map([project], |row| row.get(0))? {
        items.insert(("link".into(), row?));
    }
    for (entity, id) in &items {
        conn.prepare_cached("DELETE FROM field_clock WHERE entity = ?1 AND entity_id = ?2")?.execute([entity, id])?;
    }
    for (_, link) in items.iter().filter(|(entity, _)| entity == "link") {
        conn.prepare_cached("DELETE FROM change_feed WHERE entity = 'link' AND entity_id = ?1")?.execute([link])?;
    }
    conn.execute("DELETE FROM task_change WHERE target_project = ?1", [project])?;
    conn.execute("DELETE FROM entity_change WHERE project_id = ?1 OR target_project = ?1", [project])?;
    conn.execute(
        "DELETE FROM change_feed WHERE project_id = ?1 OR (entity = 'project' AND entity_id = ?1)",
        [project],
    )?;
    conn.execute("DELETE FROM project WHERE id = ?1", [project])?;
    feed::record_synced(
        conn,
        &Target { entity: "project", id: project, project_id: project },
        Some(&Map::new()),
        None,
        stamp,
    )
}

// MARK: Writing the server's state

/// Leaves out rows of projects that were deleted here, with the delete still to be sent. Written back,
/// such a project would have some of its rows and miss the rest.
fn without_deleted<'a>(
    conn: &Connection,
    changes: &'a Changes,
    have: &BTreeSet<String>,
) -> Result<Cow<'a, Changes>, CoreError> {
    let mut deleted = BTreeSet::new();
    for project in have {
        if !db::project_exists(conn, project)? {
            deleted.insert(project.as_str());
        }
    }
    if deleted.is_empty() {
        return Ok(Cow::Borrowed(changes));
    }
    let mut changes = changes.clone();
    for (entity, rows) in &mut changes.rows {
        let project = if entity == "project" { "id" } else { "project_id" };
        rows.retain(|row| !deleted.contains(text(&row.row, project)));
    }
    Ok(Cow::Owned(changes))
}

type Key = (String, String);

/// Writes the server's rows, orders and History, puts the unsent lines back on top, and records what
/// is different afterwards in the feed.
///
/// What the server didn't change is here as it was, with the unsent lines on it, and stays out of this:
/// a take costs what the answer has, however much waits to be sent.
fn write(
    conn: &Connection,
    changes: &Changes,
    unsent: &[Unsent],
    have: &BTreeSet<String>,
    origin: &str,
) -> Result<(), CoreError> {
    if changes.is_empty() {
        return Ok(());
    }
    let mut items: BTreeSet<Key> = BTreeSet::new();
    let mut stamps: HashMap<Key, (&str, i64)> = HashMap::new();
    for (entity, rows) in &changes.rows {
        for row in rows {
            let key = (entity.clone(), text(&row.row, "id").to_string());
            stamps.insert(key.clone(), (&row.actor, row.at));
            items.insert(key);
        }
    }
    for gone in &changes.gone {
        let key = (gone.entity.clone(), gone.id.clone());
        stamps.insert(key.clone(), (&gone.actor, gone.at));
        items.insert(key);
    }
    let mut containers: BTreeSet<(String, String, String)> =
        changes.orders.iter().map(|order| (order.entity.clone(), order.id.clone(), order.field.clone())).collect();
    let mut projects: BTreeSet<String> = changes.gone.iter().map(|gone| gone.project_id.clone()).collect();
    for (entity, rows) in &changes.rows {
        let field = if entity == "project" { "id" } else { "project_id" };
        projects.extend(rows.iter().map(|row| text(&row.row, field).to_string()));
    }
    for (entity, id, _) in &containers {
        projects.extend(state::projects_of(conn, entity, id)?);
    }
    for (entity, id) in items.iter().filter(|(entity, _)| entity == "link" || entity == "outside") {
        projects.extend(state::projects_of(conn, entity, id)?);
    }
    let any_project = items.iter().any(|(entity, _)| entity == "project");
    // Of a project that changed, everything small that waits goes on top again: a pin of the server takes
    // the place of one made here, and a lane or an order says something about its tasks. An outside link
    // can push out one of any project, and a project take the key of another.
    for line in unsent {
        let near = projects.contains(&line.project_id);
        let key = (line.entity.clone(), line.entity_id.clone());
        match (line.op.as_str(), line.entity.as_str()) {
            ("order", _) if near || (any_project && line.field == "projects") => {
                containers.insert((key.0, key.1, line.field.clone()));
            }
            ("order", _) | (_, "task") => {}
            (_, "link" | "outside") => {
                items.insert(key);
            }
            (_, entity) if near || (any_project && entity == "project") => {
                items.insert(key);
            }
            _ => {}
        }
    }
    // Tasks left in a lane that goes move out of it, and those in a lane with a new status follow it.
    let mut new_status = Vec::new();
    for row in changes.rows.get("lane").into_iter().flatten() {
        let lane = text(&row.row, "id");
        let here = state::row(conn, "lane", lane)?;
        if here.is_some_and(|here| text(&here, "status") != text(&row.row, "status")) {
            new_status.push(lane);
        }
    }
    let gone = changes.gone.iter().filter(|gone| gone.entity == "lane").map(|gone| gone.id.as_str());
    for lane in gone.chain(new_status.iter().copied()) {
        items.extend(db::task_ids_in_lane(conn, lane)?.into_iter().map(|task| ("task".to_string(), task)));
    }

    let mut before = BTreeMap::new();
    for key in &items {
        before.extend(snapshot(conn, key)?.map(|row| (key.clone(), row)));
    }
    let orders = || -> Result<Vec<Vec<String>>, CoreError> {
        containers.iter().map(|(entity, id, field)| state::order(conn, entity, id, field)).collect()
    };
    let orders_before = orders()?;
    let last_entry: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM task_change", [], |row| row.get(0))?;

    // Deleted first, so that a new pin or link can take the place of an old one.
    for entity in ["pin", "link", "outside"] {
        remove(conn, changes, entity)?;
    }
    for entity in ENTITIES {
        for row in changes.rows.get(entity).into_iter().flatten() {
            write_row(conn, entity, &row.row)?;
        }
    }
    for entity in ["task", "lane", "label", "cycle", "module"] {
        remove(conn, changes, entity)?;
    }
    {
        let _quiet = Quiet::start();
        for order in &changes.orders {
            write_order(conn, order)?;
        }
        put_back(conn, &whole(conn, on_top(unsent, &items, &containers))?)?;
        // A lane's status can be the server's while a task in it came from here, or the other way round.
        for (_, id) in items.iter().filter(|(entity, _)| entity == "task") {
            let Some(task) = state::missing_is_none(db::task(conn, id))? else { continue };
            let status = db::lane(conn, &task.lane_id)?.status;
            if task.status != status {
                db::write_task(conn, &task.with_status(status))?;
            }
        }
        for task in taken_numbers(conn, changes, unsent)? {
            let key = ("task".to_string(), task);
            if !items.contains(&key) {
                before.extend(snapshot(conn, &key)?.map(|row| (key.clone(), row)));
            }
            let task = db::task(conn, &key.1)?;
            db::sync_next_number(conn, &task.project_id)?;
            let number = db::take_task_number(conn, &task.project_id)?;
            db::write_task(conn, &TaskItem { number, ..task })?;
            items.insert(key);
        }
        for (_, id) in items.iter().filter(|(entity, _)| entity == "cycle") {
            fit_dates(conn, id, unsent)?;
        }
    }
    // Moving a claimed task to Done ended its claim just now; the server says so itself.
    conn.execute("DELETE FROM task_change WHERE seq > ?1", [last_entry])?;
    write_history(conn, changes, have)?;
    let numbered: BTreeSet<&str> =
        changes.rows.get("task").into_iter().flatten().map(|row| text(&row.row, "project_id")).collect();
    for project in numbered {
        db::sync_next_number(conn, project)?;
    }

    let mut after = BTreeMap::new();
    for key in &items {
        after.extend(snapshot(conn, key)?.map(|row| (key.clone(), row)));
    }
    let orders_after = orders()?;
    record(conn, &items, &before, &after, &stamps, origin)?;
    let stamp = Stamp { origin, actor: "", at: db::now_millis() };
    for (((entity, id, field), before), after) in containers.iter().zip(&orders_before).zip(&orders_after) {
        if before != after && !after.is_empty() {
            let project = state::projects_of(conn, entity, id)?.into_iter().next().unwrap_or_default();
            let target = Target { entity, id, project_id: &project };
            feed::record_synced_order(conn, &target, field, before, after, &stamp)?;
        }
    }
    Ok(())
}

struct Row {
    fields: Map<String, Value>,
    project_id: String,
}

fn snapshot(conn: &Connection, (entity, id): &Key) -> Result<Option<Row>, CoreError> {
    let Some(fields) = state::row(conn, entity, id)? else { return Ok(None) };
    let project_id = state::projects_of(conn, entity, id)?.into_iter().next().unwrap_or_default();
    Ok(Some(Row { fields, project_id }))
}

/// The net difference, so that connectors here see it. New rows after what they name, deletes last.
fn record(
    conn: &Connection,
    items: &BTreeSet<Key>,
    before: &BTreeMap<Key, Row>,
    after: &BTreeMap<Key, Row>,
    stamps: &HashMap<Key, (&str, i64)>,
    origin: &str,
) -> Result<(), CoreError> {
    let now = db::now_millis();
    let without_order = |entity: &str, row: &Row| {
        let mut fields = row.fields.clone();
        if state::has_order(entity) {
            fields.remove("sort_order");
        }
        fields
    };
    for deletes in [false, true] {
        for entity in ENTITIES {
            for key in items.iter().filter(|key| key.0 == entity) {
                let (old, new) = (before.get(key), after.get(key));
                if new.is_none() != deletes {
                    continue;
                }
                let Some(project_id) = new.or(old).map(|row| row.project_id.as_str()) else { continue };
                let (actor, at) = stamps.get(key).copied().unwrap_or(("", now));
                let target = Target { entity, id: &key.1, project_id };
                let stamp = Stamp { origin, actor, at };
                // A new item's place is in its order, but its row says one, as every create does.
                let new = new.map(|row| if old.is_none() { row.fields.clone() } else { without_order(entity, row) });
                let old = old.map(|row| without_order(entity, row));
                feed::record_synced(conn, &target, old.as_ref(), new.as_ref(), &stamp)?;
            }
        }
    }
    Ok(())
}

fn remove(conn: &Connection, changes: &Changes, entity: &str) -> Result<(), CoreError> {
    for gone in changes.gone.iter().filter(|gone| gone.entity == entity) {
        if entity == "lane" {
            empty_lane(conn, &gone.id)?;
        }
        conn.prepare_cached(&format!("DELETE FROM {} WHERE id = ?1", apply::table(entity)?))?.execute([&gone.id])?;
    }
    Ok(())
}

/// Moves what is left in a lane to the backlog before the lane goes, or the database would delete it.
fn empty_lane(conn: &Connection, lane_id: &str) -> Result<(), CoreError> {
    let tasks = db::task_ids_in_lane(conn, lane_id)?;
    if tasks.is_empty() {
        return Ok(());
    }
    let project = db::lane(conn, lane_id)?.project_id;
    let others: Vec<Lane> = db::lanes(conn, &project)?.into_iter().filter(|lane| lane.id != lane_id).collect();
    let backlog = others.iter().find(|lane| lane.status == TaskStatus::Backlog).or(others.first());
    if let Some(backlog) = backlog {
        for task in tasks {
            let task = TaskItem { lane_id: backlog.id.clone(), ..db::task(conn, &task)? }.with_status(backlog.status);
            db::write_task(conn, &task)?;
        }
    }
    Ok(())
}

/// Writes one of the server's rows. Something with an order keeps its place here until its order comes;
/// something new goes last. A row whose project or item isn't here is left out.
fn write_row(conn: &Connection, entity: &str, row: &Map<String, Value>) -> Result<(), CoreError> {
    let mut row = row.clone();
    let id = text(&row, "id").to_string();
    let project = text(&row, "project_id").to_string();
    if state::has_order(entity) {
        let place = match entity {
            "project" => "SELECT sort_order FROM project WHERE id = ?1",
            "lane" => "SELECT sort_order FROM lane WHERE id = ?1",
            "task" => "SELECT sort_order FROM task WHERE id = ?1",
            _ => "SELECT sort_order FROM pin WHERE id = ?1",
        };
        let last = match entity {
            "project" => "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM project WHERE ?1 = ?1".to_string(),
            _ => format!("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM {entity} WHERE project_id = ?1"),
        };
        let here: Option<i64> = conn.prepare_cached(place)?.query_row([&id], |row| row.get(0)).optional()?;
        let place = match here {
            Some(place) => place,
            None => conn.prepare_cached(&last)?.query_row([&project], |row| row.get(0))?,
        };
        row.insert("sort_order".into(), json!(place));
    }
    if !["project", "link", "outside"].contains(&entity) && !db::project_exists(conn, &project)? {
        return Ok(());
    }
    match entity {
        "project" => db::write_project(conn, &from_value::<Project>(Value::Object(row), entity)?),
        "lane" => db::write_lane(conn, &from_value::<Lane>(Value::Object(row), entity)?),
        "label" => db::write_label(conn, &from_value::<TaskLabel>(Value::Object(row), entity)?),
        "cycle" => db::write_cycle(conn, &from_value::<Cycle>(Value::Object(row), entity)?),
        "module" => db::write_module(conn, &from_value::<Module>(Value::Object(row), entity)?),
        "task" => {
            let mut task: TaskItem = from_value(Value::Object(row), "work item")?;
            let here = |entity: &str, id: &str| -> Result<bool, CoreError> {
                Ok(state::projects_of(conn, entity, id)? == [project.as_str()])
            };
            if !here("lane", &task.lane_id)? {
                let lane = db::lane(conn, &lane_or_backlog(conn, &task.lane_id, &project)?)?;
                task = TaskItem { lane_id: lane.id, ..task }.with_status(lane.status);
            }
            if task.module_id.as_deref().map(|id| here("module", id)).transpose()? == Some(false) {
                task.module_id = None;
            }
            if task.cycle_id.as_deref().map(|id| here("cycle", id)).transpose()? == Some(false) {
                task.cycle_id = None;
            }
            let mut labels = Vec::new();
            for label in &task.label_ids {
                if here("label", label)? {
                    labels.push(label.clone());
                }
            }
            db::write_task(conn, &task)?;
            db::write_task_labels(conn, &task.id, &labels)
        }
        "link" => {
            let link: ItemLink = from_value(Value::Object(row), "link")?;
            for task in std::iter::once(&link.source_item).chain(&link.target_item) {
                if state::task_project(conn, task)?.is_none() {
                    return Ok(());
                }
            }
            db::write_item_link(conn, &link)
        }
        "outside" => {
            let link: OutsideLink = from_value(Value::Object(row), "link")?;
            if state::task_project(conn, &link.task_id)?.is_none() {
                return Ok(());
            }
            conn.prepare_cached(
                "DELETE FROM outside_link WHERE connector = ?1 AND (outside_id = ?2 OR task_id = ?3) AND id != ?4",
            )?
            .execute([&link.connector, &link.outside_id, &link.task_id, &link.id])?;
            db::write_outside_link(conn, &link)
        }
        "pin" => {
            let pin: Pin = from_value(Value::Object(row), "pin")?;
            if !apply::exists(conn, pinned_entity(pin.kind), &pin.item_id)? {
                return Ok(());
            }
            if let Some(other) = db::pin_for_item(conn, pin.kind, &pin.item_id)?.filter(|other| other.id != pin.id) {
                conn.execute("DELETE FROM pin WHERE id = ?1", [&other.id])?;
            }
            db::write_pin(conn, &pin)
        }
        other => Err(CoreError::invalid(format!("Unknown kind of item '{other}'."))),
    }
}

/// Things the server doesn't know yet stay after the ones it lists.
fn write_order(conn: &Connection, order: &Order) -> Result<(), CoreError> {
    let line = Line {
        id: String::new(),
        clock: String::new(),
        at: 0,
        device: String::new(),
        actor: String::new(),
        entity: order.entity.clone(),
        entity_id: order.id.clone(),
        project_id: String::new(),
        op: "order".into(),
        field: order.field.clone(),
        old: Value::Null,
        new: json!(order.ids),
    };
    apply::order(conn, &line)
}

// MARK: Unsent edits on top

/// The unsent lines about `items` and `containers` that still count: of the lines that set one field, or
/// one order, the last.
fn on_top<'a>(
    unsent: &'a [Unsent],
    items: &BTreeSet<Key>,
    containers: &BTreeSet<(String, String, String)>,
) -> Vec<&'a Unsent> {
    let (mut later, mut deleted) = (HashSet::new(), HashSet::new());
    let mut lines = Vec::new();
    for line in unsent.iter().rev() {
        let item = (line.entity.clone(), line.entity_id.clone());
        let counts = if line.op == "order" {
            containers.contains(&(item.0.clone(), item.1.clone(), line.field.clone()))
        } else {
            items.contains(&item)
        };
        if !counts {
            continue;
        }
        let kept = match line.op.as_str() {
            "create" => true,
            "delete" => {
                deleted.insert(item);
                true
            }
            op => !deleted.contains(&item) && later.insert((item, op == "order", feed::clock_key(op, &line.field))),
        };
        if kept {
            lines.push(line);
        }
    }
    lines.reverse();
    lines
}

/// Work items made or numbered here (by a file) and not sent yet, whose number the server has given to another one meanwhile, in
/// the order they were made.
fn taken_numbers(conn: &Connection, changes: &Changes, unsent: &[Unsent]) -> Result<Vec<String>, CoreError> {
    let made: Vec<&str> = unsent
        .iter()
        .filter(|line| line.entity == "task" && (line.op == "create" || line.field == "number"))
        .map(|line| line.entity_id.as_str())
        .collect();
    if made.is_empty() {
        return Ok(Vec::new());
    }
    let mut others = HashSet::new();
    let mut statement =
        conn.prepare_cached("SELECT id FROM task WHERE project_id = ?1 AND number = ?2 AND id != ?3")?;
    for row in changes.rows.get("task").into_iter().flatten() {
        let number = row.row.get("number").and_then(Value::as_i64).unwrap_or_default();
        let same = params![text(&row.row, "project_id"), number, text(&row.row, "id")];
        for id in statement.query_map(same, |row| row.get::<_, String>(0))? {
            others.insert(id?);
        }
    }
    let mut taken = Vec::new();
    for id in made {
        if others.remove(id) {
            taken.push(id.to_string());
        }
    }
    Ok(taken)
}

/// Makes the unsent changes again, in their order. One that doesn't fit any more is left out; the
/// server decides about it when it gets there.
fn put_back(conn: &Connection, lines: &[Line]) -> Result<(), CoreError> {
    for line in lines {
        conn.execute_batch("SAVEPOINT put_back")?;
        match put_back_line(conn, line) {
            Ok(()) => conn.execute_batch("RELEASE put_back")?,
            Err(CoreError::InvalidInput { .. } | CoreError::NotFound { .. } | CoreError::Import { .. }) => {
                conn.execute_batch("ROLLBACK TO put_back; RELEASE put_back")?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn put_back_line(conn: &Connection, line: &Line) -> Result<(), CoreError> {
    let entity = line.entity.as_str();
    if line.op == "order" {
        return apply::order(conn, line);
    }
    let here = apply::exists(conn, entity, &line.entity_id)?;
    match line.op.as_str() {
        "create" if here && entity == "project" => still_unique(conn, &line.entity_id),
        "create" if here => Ok(()),
        "create" => {
            let mut line = line.clone();
            if entity == "task"
                && let Value::Object(row) = &mut line.new
            {
                fit_task(conn, row)?;
            }
            apply::create(conn, &line, &mut Summary::default())
        }
        _ if !here => Ok(()),
        "set" => {
            let mut line = line.clone();
            match (entity, line.field.as_str()) {
                ("task", "status") => return Ok(()),
                ("task", "number") => {
                    let project = db::task(conn, &line.entity_id)?.project_id;
                    let number = line.new.as_i64().unwrap_or_default();
                    if number_is_taken(conn, &project, number, &line.entity_id)? {
                        return Ok(());
                    }
                }
                ("task", "lane_id") => {
                    let project = db::task(conn, &line.entity_id)?.project_id;
                    line.new = json!(lane_or_backlog(conn, line.new.as_str().unwrap_or_default(), &project)?);
                }
                _ => {}
            }
            apply::set(conn, &line, &mut Summary::default())
        }
        "archive" | "restore" => apply::archive(conn, line, line.op == "archive"),
        _ => {
            if entity == "lane" {
                empty_lane(conn, &line.entity_id)?;
            }
            conn.execute(&format!("DELETE FROM {} WHERE id = ?1", apply::table(entity)?), [&line.entity_id])?;
            Ok(())
        }
    }
}

/// One date that waits to be sent and the server's other one can be the wrong way round. The one set here
/// shows, and the other on the same day; the server decides which of the two edits is the later one.
fn fit_dates(conn: &Connection, id: &str, unsent: &[Unsent]) -> Result<(), CoreError> {
    let Some(cycle) = state::missing_is_none(db::cycle(conn, id))? else { return Ok(()) };
    if cycle.start_date <= cycle.end_date {
        return Ok(());
    }
    let start_is_ours =
        unsent.iter().any(|line| line.entity == "cycle" && line.entity_id == id && line.field == "start_date");
    let day = if start_is_ours { cycle.start_date.clone() } else { cycle.end_date.clone() };
    db::write_cycle(conn, &Cycle { start_date: day.clone(), end_date: day, ..cycle })
}

/// A new project that is still here as it was made, but whose key the server has given to another one
/// meanwhile, gets a new key.
fn still_unique(conn: &Connection, id: &str) -> Result<(), CoreError> {
    let project = db::project(conn, id)?;
    let key = db::unique_key(conn, &project.key, id)?;
    if key == project.key { Ok(()) } else { db::write_project(conn, &Project { key, ..project }) }
}

// MARK: History and claims

/// Deletes entries made here for changes that the server has by now, in the projects that are here
/// whole: its own entries for them take their place. An entry is newer than the lines it is about.
fn drop_own_history(conn: &Connection, have: &BTreeSet<String>, unsent: &[Unsent]) -> Result<(), CoreError> {
    // Found by an index that has all of this: an entry can hold two versions of long notes.
    for (table, sql) in [
        (
            "task_change",
            "SELECT c.seq, t.project_id FROM task_change c JOIN task t ON t.id = c.task_id
              WHERE c.number = 0 AND (?1 IS NULL OR c.clock < ?1)",
        ),
        ("entity_change", "SELECT seq, project_id FROM entity_change WHERE number = 0 AND (?1 IS NULL OR clock < ?1)"),
    ] {
        let next = unsent.first().map(|line| line.clock.as_str());
        let own: Vec<(i64, String)> = conn
            .prepare_cached(sql)?
            .query_map([next], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let mut delete = conn.prepare_cached(&format!("DELETE FROM {table} WHERE seq = ?1"))?;
        for (seq, project) in own {
            if project.is_empty() || have.contains(&project) {
                delete.execute([seq])?;
            }
        }
    }
    Ok(())
}

fn write_history(conn: &Connection, changes: &Changes, have: &BTreeSet<String>) -> Result<(), CoreError> {
    for (task, from) in &changes.history_from {
        conn.prepare_cached("DELETE FROM task_change WHERE task_id = ?1 AND number != 0 AND number >= ?2")?
            .execute(params![task, from])?;
    }
    for entry in &changes.history {
        write_entry(conn, entry, have)?;
    }
    Ok(())
}

fn write_entry(conn: &Connection, entry: &HistoryRow, have: &BTreeSet<String>) -> Result<(), CoreError> {
    if !have.contains(&entry.project_id) {
        return Ok(());
    }
    if entry.kind == HistoryKind::Task {
        if state::task_project(conn, &entry.entity_id)?.is_none() {
            return Ok(());
        }
        conn.prepare_cached("DELETE FROM task_change WHERE task_id = ?1 AND number = ?2 AND number != 0")?
            .execute(params![entry.entity_id, entry.number])?;
        conn.prepare_cached(
            "INSERT INTO task_change (task_id, at, field, old_value, new_value, actor, device, clock, origin, outcome,
                                      old_raw, new_raw, reason, target_project, number)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        )?
        .execute(params![
            entry.entity_id,
            entry.at,
            entry.field,
            entry.old_value,
            entry.new_value,
            entry.actor,
            entry.device,
            entry.clock,
            entry.origin,
            entry.outcome,
            entry.old_raw,
            entry.new_raw,
            entry.reason,
            entry.target_project,
            entry.number
        ])?;
        return Ok(());
    }
    conn.prepare_cached("DELETE FROM entity_change WHERE number = ?1 AND number != 0")?.execute([entry.number])?;
    conn.prepare_cached(
        "INSERT INTO entity_change (entity, entity_id, project_id, at, field, old_value, new_value, actor, device, clock,
                                    origin, outcome, old_raw, new_raw, reason, target_project, number)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
    )?
    .execute(params![
        entry.entity,
        entry.entity_id,
        entry.project_id,
        entry.at,
        entry.field,
        entry.old_value,
        entry.new_value,
        entry.actor,
        entry.device,
        entry.clock,
        entry.origin,
        entry.outcome,
        entry.old_raw,
        entry.new_raw,
        entry.reason,
        entry.target_project,
        entry.number
    ])?;
    Ok(())
}

/// Makes the claims here exactly the server's. A task that an unsent change finished here keeps none.
fn set_claims(conn: &Connection, claims: &[Claim]) -> Result<(), CoreError> {
    let here: Vec<(String, String, AgentSession)> = conn
        .prepare_cached("SELECT id, agent, agent_session FROM task WHERE agent != '' OR agent_session != ''")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    let mut wanted: BTreeMap<&str, &Claim> = claims.iter().map(|claim| (claim.task.as_str(), claim)).collect();
    for (task, agent, session) in here {
        match wanted.get(task.as_str()) {
            Some(claim) if claim.agent == agent && claim.session == session => {
                wanted.remove(task.as_str());
            }
            Some(_) => {}
            None => db::set_task_agent(conn, &task, "", AgentSession::None, "")?,
        }
    }
    for claim in wanted.values() {
        conn.prepare_cached(
            "UPDATE task SET agent = ?2, agent_session = ?3, agent_claim = ''
              WHERE id = ?1 AND status != 'done' AND archived_at IS NULL",
        )?
        .execute(params![claim.task, claim.agent, claim.session])?;
    }
    Ok(())
}
