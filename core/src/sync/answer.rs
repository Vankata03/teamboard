//! The server's answer: the lines of a request merged, and then the state of whatever changed since
//! the request's cursor or was named by its lines, as far as the user may see it.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value};

use super::digest::digest;
use super::state;
use super::types::{
    Changes, Claim, Gone, HistoryKind, HistoryRow, Order, ProjectState, StateRow, SyncAnswer, SyncError, SyncProject,
    SyncRequest, SyncRole,
};
use super::{CORE_VERSION, MAX_LINES, Permits, merge, transaction};
use crate::clock::is_device_id;
use crate::db;
use crate::error::CoreError;

/// A place in the server's store. Written into the cursor, which means nothing to a replica.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Place {
    core: u32,
    /// Admins see History entries that nobody else can be shown, so a new role loads everything again.
    admin: bool,
    feed: i64,
    /// The clock and time of that feed row (`ROW_MARK`).
    clock: String,
    tasks: i64,
    items: i64,
}

/// Tells a feed row from another one with its number, after a backup replaced the store. The time too:
/// while the edit clock is ahead of it, a restored store counts its clock up just as it did before.
const ROW_MARK: &str = "clock || '.' || at";

impl Place {
    fn now(conn: &Connection, core: u32, who: &dyn Permits) -> Result<Self, CoreError> {
        let last: Option<(i64, String)> = conn
            .prepare_cached(&format!("SELECT seq, {ROW_MARK} FROM change_feed ORDER BY seq DESC LIMIT 1"))?
            .query_row([], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        let (feed, clock) = last.unwrap_or_default();
        let admin = who.role() >= SyncRole::Admin;
        let (tasks, items) = (last_number(conn, "task_change")?, last_number(conn, "entity_change")?);
        Ok(Self { core, admin, feed, clock, tasks, items })
    }

    fn parse(text: &str) -> Option<Self> {
        let mut parts = text.split(':');
        let mut next = || parts.next();
        let place = Self {
            core: next().filter(|version| *version == "1").and_then(|_| next())?.parse().ok()?,
            admin: next()? == "a",
            feed: next()?.parse().ok()?,
            clock: next()?.into(),
            tasks: next()?.parse().ok()?,
            items: next()?.parse().ok()?,
        };
        parts.next().is_none().then_some(place)
    }

    fn cursor(&self) -> String {
        let role = if self.admin { "a" } else { "m" };
        format!("1:{}:{role}:{}:{}:{}:{}", self.core, self.feed, self.clock, self.tasks, self.items)
    }

    /// Whether this place is still in the store, which it isn't once a backup replaced it.
    fn holds(&self, conn: &Connection, core: u32, who: &dyn Permits) -> Result<bool, CoreError> {
        let clock: Option<String> = conn
            .prepare_cached(&format!("SELECT {ROW_MARK} FROM change_feed WHERE seq = ?1"))?
            .query_row([self.feed], |row| row.get(0))
            .optional()?;
        Ok(self.core == core
            && self.admin == (who.role() >= SyncRole::Admin)
            && (self.feed == 0 || clock.as_deref() == Some(&self.clock))
            && self.tasks <= last_number(conn, "task_change")?
            && self.items <= last_number(conn, "entity_change")?)
    }
}

/// The highest number a table has given out, also when that row is gone again.
fn last_number(conn: &Connection, table: &str) -> Result<i64, CoreError> {
    let sql = "SELECT seq FROM sqlite_sequence WHERE name = ?1";
    Ok(conn.prepare_cached(sql)?.query_row([table], |row| row.get(0)).optional()?.unwrap_or(0))
}

/// Who changed something last, when, and in which project the feed has it.
#[derive(Clone, Default)]
struct Mark {
    project: String,
    actor: String,
    at: i64,
    /// A line of the request is about it, so the answer says what became of it in any case.
    named: bool,
}

type Item = (String, String);

/// What changed: items by kind and id, orders by container, and projects that a list of changes can't
/// bring up to date.
#[derive(Default)]
struct Touched {
    items: BTreeMap<Item, Mark>,
    orders: BTreeSet<(String, String, String)>,
    /// Items that a feed row or a line of the request deletes. If one is there now, what went with it
    /// may be back or not, and only a full load tells.
    deleted: BTreeMap<Item, Mark>,
    /// New or moved work items, whose lane's order says where they are.
    placed: BTreeSet<String>,
    reload: BTreeSet<String>,
}

impl Touched {
    fn note(
        &mut self,
        conn: &Connection,
        entity: &str,
        id: &str,
        op: &str,
        field: &str,
        mark: Mark,
    ) -> Result<(), CoreError> {
        if op == "order" {
            self.orders.insert((entity.into(), id.into(), field.into()));
            return Ok(());
        }
        let mut order = |entity: &str, id: &str, field: &str| {
            self.orders.insert((entity.into(), id.into(), field.into()));
        };
        match (entity, op, field) {
            ("project", "create", _) => {
                order("project", "", "projects");
                if !mark.named {
                    self.reload.insert(id.into());
                }
            }
            ("lane", "create", _) => order("project", &mark.project, "lanes"),
            // A pin whose delete lost is still there, in its old place.
            ("pin", "create" | "delete", _) => order("project", &mark.project, "pins"),
            ("task", "create", _) | ("task", "set", "lane_id") => {
                self.placed.insert(id.into());
            }
            // The status of its tasks follows it.
            ("lane", "set", "status") => {
                for task in db::task_ids_in_lane(conn, id)? {
                    self.items.entry(("task".into(), task)).or_insert_with(|| Mark { named: false, ..mark.clone() });
                }
            }
            (_, "delete", _) if !["pin", "link", "outside"].contains(&entity) => {
                self.deleted.insert((entity.into(), id.into()), mark.clone());
            }
            _ => {}
        }
        let known = self.items.entry((entity.into(), id.into())).or_default();
        *known = Mark { named: known.named || mark.named, ..mark };
        Ok(())
    }
}

pub(super) fn answer(conn: &Connection, request: &SyncRequest, who: &dyn Permits) -> Result<SyncAnswer, SyncError> {
    if !is_device_id(&request.device) {
        return Err(CoreError::invalid(format!("'{}' is not a device id.", request.device)).into());
    }
    if request.lines.len() > MAX_LINES {
        return Err(CoreError::invalid(format!("At most {MAX_LINES} changes fit in one request.")).into());
    }
    let actor = crate::feed::actor(conn).unwrap_or_default();
    let answered = transaction(conn, !request.lines.is_empty(), || {
        if request.device == db::device_id(conn)? {
            return Err(SyncError::DeviceConflict);
        }
        answer_in(conn, request, who)
    });
    if !request.lines.is_empty() {
        crate::feed::set_actor(conn, &actor)?;
    }
    answered
}

fn answer_in(conn: &Connection, request: &SyncRequest, who: &dyn Permits) -> Result<SyncAnswer, SyncError> {
    merge::check_ids(conn, &request.lines, &request.device)?;
    let mut results = Vec::with_capacity(request.lines.len());
    let mut lines = Vec::with_capacity(request.lines.len());
    for value in &request.lines {
        let (result, line) = merge::merge(conn, value, &request.device, who)?;
        results.push(result);
        lines.extend(line);
    }
    merge::settle(conn, &lines)?;

    let projects: Vec<SyncProject> = state::order(conn, "project", "", "projects")?
        .into_iter()
        .filter_map(|id| who.role_in(&id).map(|role| SyncProject { id, role }))
        .collect();
    let seen: BTreeSet<&str> = projects.iter().map(|project| project.id.as_str()).collect();
    let since = match request.cursor.as_deref().and_then(Place::parse) {
        Some(place) if place.holds(conn, request.core, who)? => Some(place),
        _ => None,
    };
    let mut loaded: BTreeSet<String> = match since {
        Some(_) => request.have.iter().filter(|project| seen.contains(project.as_str())).cloned().collect(),
        None => BTreeSet::new(),
    };

    let mut touched = Touched::default();
    if let Some(since) = &since {
        feed_since(conn, since.feed, &loaded, &mut touched)?;
    }
    for line in &lines {
        let mark = Mark { project: line.project_id.clone(), actor: line.actor.clone(), at: line.at, named: true };
        touched.note(conn, &line.entity, &line.entity_id, &line.op, &line.field, mark)?;
    }
    for project in &touched.reload {
        loaded.remove(project);
    }
    for (entity, id) in touched.deleted.keys() {
        for project in state::projects_of(conn, entity, id)? {
            loaded.remove(&project);
        }
    }

    let mut answer = Collector { conn, who, loaded: &loaded, changes: Changes::default(), projects: BTreeSet::new() };
    for ((entity, id), mark) in &touched.items {
        answer.item(entity, id, mark)?;
    }
    for task in &touched.placed {
        if let Ok(task) = db::task(conn, task) {
            touched.orders.insert(("lane".into(), task.lane_id, "tasks".into()));
        }
    }
    for (entity, id, field) in &touched.orders {
        answer.order(entity, id, field)?;
    }
    if let Some(since) = &since {
        answer.history(since, &touched)?;
    }
    let Collector { changes, projects: changed, .. } = answer;

    let mut digests = BTreeMap::new();
    for project in changed {
        digests.insert(project.clone(), digest(conn, &project, &|project| loaded.contains(project), &[])?);
    }
    let place = Place::now(conn, request.core, who)?;
    Ok(SyncAnswer {
        revision: 0,
        core: CORE_VERSION,
        clock: clock(conn)?,
        cursor: place.cursor(),
        results,
        missing: projects.iter().map(|project| &project.id).filter(|id| !loaded.contains(*id)).cloned().collect(),
        claims: claims(conn, who)?,
        projects,
        changes,
        digests,
    })
}

fn clock(conn: &Connection) -> Result<String, CoreError> {
    Ok(conn.prepare_cached("SELECT clock FROM device")?.query_row([], |row| row.get(0))?)
}

fn claims(conn: &Connection, who: &dyn Permits) -> Result<Vec<Claim>, CoreError> {
    let mut statement = conn.prepare_cached(
        "SELECT id, agent, agent_session, project_id FROM task 
          WHERE (agent != '' OR agent_session != '') AND agent_session IN ('working', 'blocked') ORDER BY id",
    )?;
    let held: Vec<(Claim, String)> = statement
        .query_map([], |row| Ok((Claim { task: row.get(0)?, agent: row.get(1)?, session: row.get(2)? }, row.get(3)?)))?
        .collect::<Result<_, _>>()?;
    Ok(held.into_iter().filter(|(_, project)| who.role_in(project).is_some()).map(|(claim, _)| claim).collect())
}

/// Notes what the feed has after `seq`, in projects the replica has and in the order of projects.
fn feed_since(conn: &Connection, seq: i64, loaded: &BTreeSet<String>, touched: &mut Touched) -> Result<(), CoreError> {
    let mut statement = conn.prepare_cached(
        "SELECT entity, entity_id, project_id, op, field, actor, at, seq FROM change_feed WHERE seq > ?1 ORDER BY seq",
    )?;
    let mut rows = statement.query([seq])?;
    // An item changed twice in the same way is looked at once, with its last mark.
    let mut last: HashMap<(String, String, String, String), (i64, Mark)> = HashMap::new();
    let mut order: Vec<(String, String, String, String)> = Vec::new();
    while let Some(row) = rows.next()? {
        let key: (String, String, String, String) = (row.get(0)?, row.get(1)?, row.get(3)?, row.get(4)?);
        let mark = Mark { project: row.get(2)?, actor: row.get(5)?, at: row.get(6)?, named: false };
        let elsewhere = key.0 == "link" || (key.0 == "project" && key.2 == "delete");
        // A link has the project of its source here; its target may be in one the replica has. A
        // project that was deleted is in none.
        if !elsewhere && !mark.project.is_empty() && !loaded.contains(&mark.project) {
            continue;
        }
        if last.insert(key.clone(), (row.get(7)?, mark)).is_none() {
            order.push(key);
        }
    }
    order.sort_by_key(|key| last[key].0);
    for key in order {
        let mark = last[&key].1.clone();
        touched.note(conn, &key.0, &key.1, &key.2, &key.3, mark)?;
    }
    Ok(())
}

struct Collector<'a> {
    conn: &'a Connection,
    who: &'a dyn Permits,
    /// Projects the answer brings up to date.
    loaded: &'a BTreeSet<String>,
    changes: Changes,
    /// The ones it says something about.
    projects: BTreeSet<String>,
}

impl Collector<'_> {
    fn sees(&self, project: &str) -> bool {
        self.who.role_in(project).is_some()
    }

    fn item(&mut self, entity: &str, id: &str, mark: &Mark) -> Result<(), CoreError> {
        let conn = self.conn;
        let projects = state::projects_of(conn, entity, id)?;
        if projects.is_empty() {
            let known = match entity {
                // The feed says where a project was, and who may know of it.
                "project" => self.sees(id),
                "link" => {
                    self.loaded.contains(&mark.project)
                        && match state::deleted_link_target(conn, id)?.as_deref() {
                            Some("") => true,
                            Some(target) => self.sees(target) && db::project_exists(conn, target)?,
                            None => self.who.role() >= SyncRole::Admin,
                        }
                }
                _ => self.loaded.contains(&mark.project),
            };
            if known || mark.named {
                self.gone(entity, id, mark);
            }
            return Ok(());
        }
        if projects.iter().any(|project| !self.sees(project)) {
            // As if it didn't exist: only a line of the request can have brought it up.
            if mark.named {
                self.gone(entity, id, mark);
            }
            return Ok(());
        }
        if projects.iter().all(|project| self.loaded.contains(project))
            && let Some(row) = state::row(conn, entity, id)?
        {
            let row = StateRow { row, actor: mark.actor.clone(), at: mark.at };
            self.changes.rows.entry(entity.into()).or_default().push(row);
            self.projects.extend(projects);
        }
        Ok(())
    }

    fn gone(&mut self, entity: &str, id: &str, mark: &Mark) {
        let gone = Gone {
            entity: entity.into(),
            id: id.into(),
            project_id: mark.project.clone(),
            actor: mark.actor.clone(),
            at: mark.at,
        };
        self.changes.gone.push(gone);
        if self.loaded.contains(&mark.project) {
            self.projects.insert(mark.project.clone());
        }
    }

    fn order(&mut self, entity: &str, id: &str, field: &str) -> Result<(), CoreError> {
        let mut ids = match (entity, field) {
            ("project", "projects" | "lanes" | "pins") | ("lane", "tasks") => {
                state::order(self.conn, entity, id, field)?
            }
            _ => return Ok(()),
        };
        if field == "projects" {
            ids.retain(|project| self.sees(project));
        } else {
            let projects = state::projects_of(self.conn, entity, id)?;
            let Some(project) = projects.into_iter().find(|project| self.loaded.contains(project)) else {
                return Ok(());
            };
            self.projects.insert(project);
        }
        self.changes.orders.push(Order { entity: entity.into(), id: id.into(), field: field.into(), ids });
        Ok(())
    }

    /// New entries, and for each work item that changed also the newest entry of before: typing makes
    /// that one longer, or takes it away.
    fn history(&mut self, since: &Place, touched: &Touched) -> Result<(), CoreError> {
        let conn = self.conn;
        let mut tasks: BTreeSet<String> =
            touched.items.keys().filter(|(entity, _)| entity == "task").map(|(_, id)| id.clone()).collect();
        let sql = "SELECT DISTINCT task_id FROM task_change WHERE seq > ?1";
        let mut statement = conn.prepare_cached(sql)?;
        for task in statement.query_map([since.tasks], |row| row.get(0))? {
            tasks.insert(task?);
        }
        let who = self.who;
        let admin = who.role() >= SyncRole::Admin;
        let existing: BTreeSet<String> = state::order(conn, "project", "", "projects")?.into_iter().collect();
        let shown = |entry: &HistoryRow| {
            shown(entry, &|project| existing.contains(project) && who.role_in(project).is_some(), admin)
        };
        let mut found = Vec::new();
        for task in tasks {
            let Some(project) = state::task_project(conn, &task)?.filter(|project| self.loaded.contains(project))
            else {
                continue;
            };
            let from: i64 = conn
                .prepare_cached("SELECT COALESCE(MAX(seq), 0) FROM task_change WHERE task_id = ?1 AND seq <= ?2")?
                .query_row(params![task, since.tasks], |row| row.get(0))?;
            found.extend(state::history(
                conn,
                HistoryKind::Task,
                "c.task_id = ?1 AND c.seq >= ?2",
                params![task, from],
            )?);
            self.changes.history_from.insert(task, from);
            self.projects.insert(project);
        }
        let items = state::history(conn, HistoryKind::Item, "seq > ?1", [since.items])?;
        found.extend(items.into_iter().filter(|entry| self.loaded.contains(&entry.project_id)));
        found.retain(shown);
        self.changes.history = found;
        Ok(())
    }
}

/// Whether the user may see a History entry of a project they see. One that names an item of another
/// project (a link) shows with that project, and never once it's gone: it may have been hidden. One
/// from before entries kept that project shows to admins only, who see every project.
fn shown(entry: &HistoryRow, sees: &dyn Fn(&str) -> bool, admin: bool) -> bool {
    if !entry.target_project.is_empty() {
        return sees(&entry.target_project);
    }
    if admin {
        return true;
    }
    match entry.kind {
        HistoryKind::Task => {
            let names_no_item = |text: &str| text.is_empty() || text.starts_with("evidence ");
            entry.field != "links" || (names_no_item(&entry.old_value) && names_no_item(&entry.new_value))
        }
        HistoryKind::Item => {
            let names_no_item = |raw: &str| {
                let row: Map<String, Value> = serde_json::from_str(raw).unwrap_or_default();
                state::text(&row, "target_item").is_empty()
            };
            entry.entity != "link" || (names_no_item(&entry.old_raw) && names_no_item(&entry.new_raw))
        }
    }
}

pub(super) fn project(conn: &Connection, project_id: &str, who: &dyn Permits) -> Result<ProjectState, SyncError> {
    transaction(conn, false, || {
        if who.role_in(project_id).is_none() || !db::project_exists(conn, project_id)? {
            return Err(CoreError::not_found(project_id).into());
        }
        let sees = |project: &str| who.role_in(project).is_some();
        let mut orders = state::project_orders(conn, project_id)?;
        // Where the project goes among the others.
        let all = state::order(conn, "project", "", "projects")?;
        let existing: BTreeSet<&String> = all.iter().collect();
        let admin = who.role() >= SyncRole::Admin;
        // Its own entries, and those of other projects' items that name one of its items.
        let mut history = state::history(conn, HistoryKind::Task, "t.project_id = ?1", [project_id])?;
        history.extend(state::history(
            conn,
            HistoryKind::Task,
            "c.target_project = ?1 AND c.target_project != '' AND t.project_id != ?1",
            [project_id],
        )?);
        history.extend(state::history(
            conn,
            HistoryKind::Item,
            "project_id = ?1 OR (target_project = ?1 AND target_project != '')",
            [project_id],
        )?);
        history.retain(|entry| {
            sees(&entry.project_id)
                && existing.contains(&entry.project_id)
                && shown(entry, &|project| existing.contains(&project.to_string()) && sees(project), admin)
        });
        let ids = all.iter().filter(|project| sees(project)).cloned().collect();
        orders.push(Order { entity: "project".into(), id: String::new(), field: "projects".into(), ids });
        Ok(ProjectState {
            revision: 0,
            core: CORE_VERSION,
            clock: clock(conn)?,
            project_id: project_id.into(),
            changes: Changes {
                rows: state::project_rows(conn, project_id, &sees)?,
                gone: Vec::new(),
                orders,
                history_from: BTreeMap::new(),
                history,
            },
            digest: digest(conn, project_id, &sees, &[])?,
        })
    })
}
