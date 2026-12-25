//! What a server needs to check and narrow a caller's access before it runs a store method: which
//! projects an id belongs to, read from the store, and the same reads with some projects hidden.
//!
//! A project hidden from a caller is left out of lists, search, and links, and nothing that stays may
//! name what is in it. Who may see or change a project is the server's to decide; what belongs to a
//! project is a rule of the store, so it lives here.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use crate::db;
use crate::error::CoreError;
use crate::model::{ItemLink, OutsideLink, PinKind, Project, TaskChange, TaskItem};
use crate::store::ProjectStore;

/// Ids of the projects a caller must not learn about. Empty hides nothing.
pub type Hidden = HashSet<String>;

/// What an id names, for [`ProjectStore::projects_of`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Project,
    Task,
    Lane,
    Label,
    Cycle,
    Module,
    Pin,
    /// A link between two items: the projects of both.
    Link,
    /// A History entry (`t12`, `e12`): the projects that restoring it would read or write.
    Change,
}

impl From<PinKind> for ItemKind {
    fn from(kind: PinKind) -> Self {
        match kind {
            PinKind::Task => Self::Task,
            PinKind::Cycle => Self::Cycle,
            PinKind::Module => Self::Module,
        }
    }
}

impl ProjectStore {
    /// The projects the item belongs to, as the store has it: one, or two for a link across
    /// projects. Not found when there is no such item, so a caller never gets an empty list.
    pub fn projects_of(&self, kind: ItemKind, id: &str) -> Result<Vec<String>, CoreError> {
        let connection = self.connection();
        let mut projects = match kind {
            ItemKind::Link => projects_of_link(&connection, &db::item_link(&connection, id)?)?,
            ItemKind::Change => projects_of_change(&connection, id)?,
            _ => project_of(&connection, kind, id)?.into_iter().collect(),
        };
        projects.retain(|project| !project.is_empty());
        projects.sort();
        projects.dedup();
        if projects.is_empty() { Err(CoreError::not_found(id)) } else { Ok(projects) }
    }

    /// Rows this connection has written so far. It moves with every change a method makes, and stays
    /// when a method changes nothing. (`data_version` moves only for other connections' changes.)
    pub fn rows_written(&self) -> u64 {
        self.connection().total_changes()
    }

    pub fn projects_hiding(&self, include_archived: bool, hidden: &Hidden) -> Result<Vec<Project>, CoreError> {
        let mut projects = self.projects(include_archived)?;
        projects.retain(|project| !hidden.contains(&project.id));
        Ok(projects)
    }

    /// `item_links` without links that have an end in a hidden project.
    pub fn item_links_hiding(&self, task_id: Option<String>, hidden: &Hidden) -> Result<Vec<ItemLink>, CoreError> {
        let mut links = self.item_links(task_id)?;
        if !hidden.is_empty() {
            let connection = self.connection();
            let mut seen = Vec::with_capacity(links.len());
            for link in links {
                if shown(&projects_of_link(&connection, &link)?, hidden) {
                    seen.push(link);
                }
            }
            links = seen;
        }
        Ok(links)
    }

    /// `outside_links` without those of tasks in a hidden project.
    pub fn outside_links_hiding(
        &self,
        task_id: Option<String>,
        connector: Option<String>,
        hidden: &Hidden,
    ) -> Result<Vec<OutsideLink>, CoreError> {
        let mut links = self.outside_links(task_id, connector)?;
        if !hidden.is_empty() {
            let connection = self.connection();
            let mut seen = Vec::with_capacity(links.len());
            for link in links {
                let project = project_of(&connection, ItemKind::Task, &link.task_id)?;
                if project.is_some_and(|project| !hidden.contains(&project)) {
                    seen.push(link);
                }
            }
            links = seen;
        }
        Ok(links)
    }

    /// `blocked_task_ids` without tasks in a hidden project, and without those that only a hidden
    /// task blocks: a caller who can't see the blocker can't be told there is one.
    pub fn blocked_task_ids_hiding(
        &self,
        project_id: Option<String>,
        hidden: &Hidden,
    ) -> Result<Vec<String>, CoreError> {
        db::blocked_task_ids(&self.connection(), project_id.as_deref(), hidden)
    }

    /// `task_history` without the entries that name an item of a hidden project.
    pub fn task_history_hiding(&self, task_id: String, hidden: &Hidden) -> Result<Vec<TaskChange>, CoreError> {
        let mut history = self.task_history(task_id)?;
        retain_shown(&self.connection(), &mut history, hidden)?;
        Ok(history)
    }

    /// One project as an export file, whose History doesn't name items of a hidden project.
    pub fn export_project_json_hiding(&self, project_id: String, hidden: &Hidden) -> Result<String, CoreError> {
        crate::transfer::export_project(&self.connection(), &project_id, hidden)
    }

    /// `task`, answering `None` for one of a hidden project as for one that doesn't exist.
    pub fn task_hiding(&self, id: String, hidden: &Hidden) -> Result<Option<TaskItem>, CoreError> {
        Ok(self.task(id)?.filter(|task| !hidden.contains(&task.project_id)))
    }
}

fn shown(projects: &[String], hidden: &Hidden) -> bool {
    !projects.iter().any(|project| hidden.contains(project))
}

fn project_of(connection: &Connection, kind: ItemKind, id: &str) -> Result<Option<String>, CoreError> {
    let sql = match kind {
        ItemKind::Project => "SELECT id FROM project WHERE id = ?1",
        ItemKind::Task => "SELECT project_id FROM task WHERE id = ?1",
        ItemKind::Lane => "SELECT project_id FROM lane WHERE id = ?1",
        ItemKind::Label => "SELECT project_id FROM label WHERE id = ?1",
        ItemKind::Cycle => "SELECT project_id FROM cycle WHERE id = ?1",
        ItemKind::Module => "SELECT project_id FROM module WHERE id = ?1",
        ItemKind::Pin => "SELECT project_id FROM pin WHERE id = ?1",
        // Both have more than one project; `projects_of` handles them.
        ItemKind::Link | ItemKind::Change => return Ok(None),
    };
    Ok(connection.prepare_cached(sql)?.query_row([id], |row| row.get(0)).optional()?)
}

fn projects_of_link(connection: &Connection, link: &ItemLink) -> Result<Vec<String>, CoreError> {
    let mut projects = Vec::new();
    for task_id in std::iter::once(&link.source_item).chain(&link.target_item) {
        projects.extend(project_of(connection, ItemKind::Task, task_id)?);
    }
    Ok(projects)
}

fn projects_of_change(connection: &Connection, change: &str) -> Result<Vec<String>, CoreError> {
    let (item_entry, seq) = crate::restore::entry_number(change)?;
    if !item_entry {
        let sql = "SELECT task.project_id FROM task_change JOIN task ON task.id = task_change.task_id WHERE seq = ?1";
        let project: Option<String> = connection.query_row(sql, [seq], |row| row.get(0)).optional()?;
        return Ok(project.into_iter().collect());
    }
    let found: Option<(String, String, String, String)> = connection
        .query_row("SELECT entity, entity_id, project_id, old_raw FROM entity_change WHERE seq = ?1", [seq], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .optional()?;
    let Some((entity, id, project_id, old_raw)) = found else { return Ok(Vec::new()) };
    let mut projects = vec![project_id];
    // Where the item is now, in case it isn't where the entry says.
    match entity.as_str() {
        "project" => projects.push(id),
        "task" => projects.extend(project_of(connection, ItemKind::Task, &id)?),
        "lane" => projects.extend(project_of(connection, ItemKind::Lane, &id)?),
        "label" => projects.extend(project_of(connection, ItemKind::Label, &id)?),
        "cycle" => projects.extend(project_of(connection, ItemKind::Cycle, &id)?),
        "module" => projects.extend(project_of(connection, ItemKind::Module, &id)?),
        _ => {}
    }
    // A deleted item comes back from the copy the entry kept, into the projects that copy names.
    let row: Value = serde_json::from_str(&old_raw).unwrap_or_default();
    if row.is_object() {
        projects.extend(row["project_id"].as_str().map(str::to_string));
        for field in ["task_id", "source_item", "target_item"] {
            if let Some(task_id) = row[field].as_str() {
                projects.extend(project_of(connection, ItemKind::Task, task_id)?);
            }
        }
        if let (Ok(kind), Some(item)) =
            (serde_json::from_value::<PinKind>(row["kind"].clone()), row["item_id"].as_str())
        {
            projects.extend(project_of(connection, kind.into(), item)?);
        }
    }
    Ok(projects)
}

/// Drops the History entries that name an item the caller must not know. Only `links` entries name an
/// item of another project, as text: `blocks WEB-12`, with that project's id beside it. The key in the
/// text decides nothing, since a visible project may have taken it over. An entry without the id, from
/// before it was kept, goes too, and so does one whose project is deleted: it may have been hidden.
pub(crate) fn retain_shown(
    connection: &Connection,
    history: &mut Vec<TaskChange>,
    hidden: &Hidden,
) -> Result<(), CoreError> {
    if hidden.is_empty() {
        return Ok(());
    }
    let visible: HashSet<String> = db::projects(connection, true)?
        .into_iter()
        .filter(|project| !hidden.contains(&project.id))
        .map(|project| project.id)
        .collect();
    let names_no_item = |text: &str| text.is_empty() || text.starts_with("evidence ");
    history.retain(|change| {
        change.field != "links"
            || visible.contains(&change.target_project)
            || (names_no_item(&change.old_value) && names_no_item(&change.new_value))
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::model::{Lane, LinkKind};
    use crate::store::IN_MEMORY;

    struct Fixture {
        store: Arc<ProjectStore>,
        open: Project,
        secret: Project,
        open_task: TaskItem,
        secret_task: TaskItem,
    }

    fn lane(store: &ProjectStore, project: &Project) -> Lane {
        store.lanes(project.id.clone()).unwrap().remove(1)
    }

    fn fixture() -> Fixture {
        let store = ProjectStore::open(IN_MEMORY.into()).unwrap();
        let open = store.create_project("Open".into()).unwrap();
        let secret = store.create_project("Secret".into()).unwrap();
        let open_task = store.create_task(lane(&store, &open).id, "Shared words".into(), false).unwrap();
        let secret_task = store.create_task(lane(&store, &secret).id, "Shared words too".into(), false).unwrap();
        Fixture { store, open, secret, open_task, secret_task }
    }

    fn hiding(project: &Project) -> Hidden {
        Hidden::from([project.id.clone()])
    }

    #[test]
    fn every_kind_of_item_answers_its_project_from_the_store() {
        let Fixture { store, open, secret, open_task, secret_task } = fixture();
        let label = store.create_label(open.id.clone(), "Bug".into(), "red".into()).unwrap();
        let module = store.create_module(open.id.clone(), "M".into(), String::new()).unwrap();
        let cycle = store.create_cycle(open.id.clone(), "C".into(), "2026-01-01".into(), "2026-01-02".into()).unwrap();
        let pin = store.pin_item(PinKind::Task, open_task.id.clone()).unwrap();
        for (kind, id) in [
            (ItemKind::Project, &open.id),
            (ItemKind::Task, &open_task.id),
            (ItemKind::Lane, &open_task.lane_id),
            (ItemKind::Label, &label.id),
            (ItemKind::Module, &module.id),
            (ItemKind::Cycle, &cycle.id),
            (ItemKind::Pin, &pin.id),
        ] {
            assert_eq!(store.projects_of(kind, id).unwrap(), std::slice::from_ref(&open.id), "{kind:?}");
            assert!(matches!(store.projects_of(kind, "missing"), Err(CoreError::NotFound { .. })), "{kind:?}");
        }
        let link = store
            .create_item_link(open_task.id.clone(), LinkKind::Relates, Some(secret_task.id.clone()), None)
            .unwrap();
        let mut both = vec![open.id.clone(), secret.id.clone()];
        both.sort();
        assert_eq!(store.projects_of(ItemKind::Link, &link.id).unwrap(), both);
        assert!(store.projects_of(ItemKind::Link, "missing").is_err());
    }

    #[test]
    fn a_history_entry_belongs_to_every_project_restoring_it_touches() {
        let Fixture { store, open, secret, open_task, secret_task } = fixture();
        let seq = store.task_history(open_task.id.clone()).unwrap()[0].seq;
        assert_eq!(store.projects_of(ItemKind::Change, &format!("t{seq}")).unwrap(), std::slice::from_ref(&open.id));

        let last_item_entry = || -> i64 {
            store.tests_connection().query_row("SELECT max(seq) FROM entity_change", [], |row| row.get(0)).unwrap()
        };
        let link = store
            .create_item_link(open_task.id.clone(), LinkKind::Relates, Some(secret_task.id.clone()), None)
            .unwrap();
        store.delete_item_link(link.id).unwrap();
        let mut both = vec![open.id.clone(), secret.id.clone()];
        both.sort();
        assert_eq!(store.projects_of(ItemKind::Change, &format!("e{}", last_item_entry())).unwrap(), both);

        store.pin_item(PinKind::Task, secret_task.id.clone()).unwrap();
        store.unpin_item(PinKind::Task, secret_task.id).unwrap();
        let entry = format!("e{}", last_item_entry());
        assert_eq!(store.projects_of(ItemKind::Change, &entry).unwrap(), std::slice::from_ref(&secret.id));

        for missing in ["t0", "e0"] {
            assert!(matches!(store.projects_of(ItemKind::Change, missing), Err(CoreError::NotFound { .. })));
        }
        for wrong in ["", "x1", "t", "é1"] {
            assert!(matches!(store.projects_of(ItemKind::Change, wrong), Err(CoreError::InvalidInput { .. })));
        }
    }

    #[test]
    fn lists_and_search_leave_a_hidden_project_out() {
        let Fixture { store, open, secret, open_task, secret_task } = fixture();
        let hidden = hiding(&secret);
        let names: Vec<String> = store.projects_hiding(true, &hidden).unwrap().into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["Open"]);
        // The hidden task is made newer (both can share a millisecond), so it would take the only place.
        store
            .tests_connection()
            .execute("UPDATE task SET created_at = created_at + 1000 WHERE id = ?1", [&secret_task.id])
            .unwrap();
        let found = store.search_hiding("shared".into(), 1, &hidden).unwrap();
        assert_eq!(found.tasks.iter().map(|task| &task.id).collect::<Vec<_>>(), [&open_task.id]);
        assert_eq!(store.search("shared".into(), 1).unwrap().tasks[0].id, secret_task.id);
        assert!(store.search_hiding("secret".into(), 10, &hidden).unwrap().projects.is_empty());
        assert_eq!(store.task_hiding(secret_task.id, &hidden).unwrap(), None);
        assert!(store.task_hiding(open_task.id, &hidden).unwrap().is_some());
        assert_eq!(store.projects_hiding(true, &Hidden::new()).unwrap().len(), 2);
        assert_eq!(open.name, "Open");
    }

    #[test]
    fn links_blocking_and_history_never_name_a_hidden_item() {
        let Fixture { store, open, secret, open_task, secret_task } = fixture();
        let hidden = hiding(&secret);
        let other = store.create_task(open_task.lane_id.clone(), "Other".into(), false).unwrap();
        let link = |source: &TaskItem, target: &TaskItem| {
            store.create_item_link(source.id.clone(), LinkKind::Blocks, Some(target.id.clone()), None).unwrap()
        };
        link(&secret_task, &open_task);
        assert_eq!(store.blocked_task_ids_hiding(None, &hidden).unwrap(), Vec::<String>::new());
        assert_eq!(store.blocked_task_ids(None).unwrap(), std::slice::from_ref(&open_task.id));
        let seen = link(&other, &open_task);
        assert_eq!(store.blocked_task_ids_hiding(None, &hidden).unwrap(), std::slice::from_ref(&open_task.id));

        store.create_item_link(other.id.clone(), LinkKind::Relates, Some(secret_task.id.clone()), None).unwrap();
        store.create_item_link(other.id.clone(), LinkKind::Evidence, None, Some("https://x".into())).unwrap();
        for task_id in [None, Some(open_task.id.clone())] {
            let links = store.item_links_hiding(task_id, &hidden).unwrap();
            assert!(
                links
                    .iter()
                    .all(|link| link.target_item.as_deref() != Some(&secret_task.id)
                        && link.source_item != secret_task.id)
            );
            assert!(links.contains(&seen));
        }

        let values = |history: Vec<TaskChange>| -> Vec<String> {
            history.into_iter().filter(|c| c.field == "links").map(|c| c.new_value).collect()
        };
        let mut shown = values(store.task_history_hiding(other.id.clone(), &hidden).unwrap());
        shown.sort();
        assert_eq!(shown, [format!("blocks {}-1", open.key), "evidence https://x".to_string()]);
        assert_eq!(values(store.task_history(other.id.clone()).unwrap()).len(), 3);
        // The hidden project gives up its key and a visible one takes it: the entry stays hidden.
        store.update_project(Project { key: "NEW".into(), ..secret.clone() }).unwrap();
        let taker = store.create_project("Taker".into()).unwrap();
        store.update_project(Project { key: secret.key.clone(), ..taker }).unwrap();
        assert_eq!(values(store.task_history_hiding(other.id.clone(), &hidden).unwrap()).len(), 2);

        let whole = store.export_project_json(open.id.clone()).unwrap();
        assert!(whole.contains(&format!("relates {}-1", secret.key)));
        let narrowed = store.export_project_json_hiding(open.id, &hidden).unwrap();
        assert!(!narrowed.contains(&format!("relates {}-1", secret.key)));
        assert!(narrowed.contains("evidence https://x"));

        // The project's id goes along in an export file.
        let copy = ProjectStore::open(IN_MEMORY.into()).unwrap();
        copy.import_json(store.export_json().unwrap(), crate::ImportMode::Merge).unwrap();
        assert_eq!(values(copy.task_history_hiding(other.id.clone(), &hidden).unwrap()).len(), 2);

        // Entries from before the id was kept show only to who sees every project.
        store.tests_connection().execute("UPDATE task_change SET target_project = ''", []).unwrap();
        assert_eq!(values(store.task_history_hiding(other.id.clone(), &hidden).unwrap()), ["evidence https://x"]);
        assert_eq!(values(store.task_history_hiding(other.id, &Hidden::new()).unwrap()).len(), 3);
    }

    #[test]
    fn a_blocking_loop_through_a_hidden_item_is_refused_without_naming_it() {
        let Fixture { store, secret, open_task, secret_task, .. } = fixture();
        let hidden = hiding(&secret);
        let other = store.create_task(open_task.lane_id.clone(), "Other".into(), false).unwrap();
        let link = |source: &TaskItem, target: &TaskItem, hidden: &Hidden| {
            store.create_item_link_hiding(source.id.clone(), LinkKind::Blocks, Some(target.id.clone()), None, hidden)
        };
        let neutral = "That link can't be added.";
        let named = "That link would create a blocking cycle.";
        let everything = Hidden::new();
        let back = link(&other, &open_task, &everything).unwrap();
        store.delete_item_link(back.id).unwrap();
        let deleted: i64 =
            store.tests_connection().query_row("SELECT max(seq) FROM entity_change", [], |row| row.get(0)).unwrap();
        link(&open_task, &secret_task, &everything).unwrap();
        link(&secret_task, &other, &everything).unwrap();
        assert_eq!(link(&other, &open_task, &hidden).unwrap_err().to_string(), neutral);
        assert_eq!(link(&other, &open_task, &everything).unwrap_err().to_string(), named);
        // Bringing a deleted link back makes the same check.
        let restored = |hidden| store.restore_change_hiding(format!("e{deleted}"), hidden).unwrap_err().to_string();
        assert_eq!(restored(&hidden), neutral);
        assert_eq!(restored(&everything), named);
        // A loop the caller can see is named, also when a hidden one is there too.
        link(&open_task, &other, &everything).unwrap();
        assert_eq!(link(&other, &open_task, &hidden).unwrap_err().to_string(), named);
    }

    #[test]
    fn outside_links_of_hidden_tasks_stay_out() {
        let Fixture { store, secret, open_task, secret_task, .. } = fixture();
        store.connect_task(open_task.id.clone(), "github".into(), "o/r#1".into(), String::new()).unwrap();
        store.connect_task(secret_task.id, "github".into(), "o/r#2".into(), String::new()).unwrap();
        let links = store.outside_links_hiding(None, None, &hiding(&secret)).unwrap();
        assert_eq!(links.into_iter().map(|link| link.task_id).collect::<Vec<_>>(), [open_task.id]);
    }

    #[test]
    fn a_project_moves_among_the_ones_the_caller_sees() {
        let store = ProjectStore::open(IN_MEMORY.into()).unwrap();
        let ids: Vec<String> =
            ["A", "Hidden", "B", "C"].iter().map(|name| store.create_project(name.to_string()).unwrap().id).collect();
        let hidden = Hidden::from([ids[1].clone()]);
        let names = |projects: Vec<Project>| projects.into_iter().map(|p| p.name).collect::<Vec<_>>();
        // Third among A, B, C is last; first is before A.
        assert_eq!(names(store.move_project_hiding(ids[0].clone(), 1, &hidden).unwrap()), ["B", "A", "C"]);
        assert_eq!(names(store.move_project_hiding(ids[0].clone(), 9, &hidden).unwrap()), ["B", "C", "A"]);
        assert_eq!(names(store.move_project_hiding(ids[0].clone(), 0, &hidden).unwrap()), ["A", "B", "C"]);
        assert_eq!(names(store.projects(false).unwrap()), ["Hidden", "A", "B", "C"]);
    }

    #[test]
    fn a_hosted_store_never_opens_a_repository() {
        let (repository, commit) = crate::git::test_repository();
        let path = std::env::temp_dir().join(format!("openboard-hosted-{}", uuid::Uuid::new_v4()));
        let file = path.join("store.sqlite").to_string_lossy().into_owned();
        // The `openboard` command linked one on the server's own machine.
        let local = ProjectStore::open(file.clone()).unwrap();
        let project = local.create_project("Repo".into()).unwrap();
        local.set_project_repository(project.id.clone(), Some(repository.clone())).unwrap();
        let task = local.create_task(lane(&local, &project).id, "Task".into(), false).unwrap();
        let linked = local.update_task(TaskItem { commit_id: Some(commit.clone()), ..task.clone() }).unwrap();
        let entry = local.task_history(task.id.clone()).unwrap().into_iter().find(|c| c.field == "commit ID").unwrap();
        local.update_task(TaskItem { commit_id: None, commit_date: None, ..linked.clone() }).unwrap();

        let store = ProjectStore::open_hosted(file).unwrap();
        let refused = |result: Result<(), CoreError>| {
            let error = result.unwrap_err();
            assert!(matches!(&error, CoreError::InvalidInput { .. }), "{error}");
        };
        assert_eq!(store.project_repository(project.id.clone()).unwrap(), None);
        refused(store.commit_details(project.id.clone(), commit.clone()).map(drop));
        refused(store.resolve_commit(project.id.clone(), commit.clone()).map(drop));
        refused(store.set_project_repository(project.id.clone(), Some(repository.clone())));
        let edited = TaskItem { commit_id: Some(commit.clone()), title: "Edited".into(), ..task.clone() };
        refused(store.update_task(edited.clone()).map(drop));
        refused(store.update_task_from(task.clone(), edited).map(drop));
        refused(store.restore_change(format!("t{}", entry.seq)));
        assert_eq!(store.task(task.id.clone()).unwrap().unwrap().title, "Task");
        let save = |repository| {
            store.save_project_settings(project.clone(), Vec::new(), String::new(), String::new(), repository)
        };
        refused(save(Some(repository.clone())).map(drop));
        save(None).unwrap();
        // Saving settings on the server leaves the machine's own link alone.
        assert!(local.project_repository(project.id.clone()).unwrap().is_some());
        // Keeping or unlinking a commit reads nothing.
        let linked = local.update_task(TaskItem { commit_date: None, ..linked }).unwrap();
        store.update_task(TaskItem { title: "Kept".into(), ..linked.clone() }).unwrap();
        store.update_task(TaskItem { commit_id: None, commit_date: None, ..linked }).unwrap();
        drop((store, local));
        let _ = std::fs::remove_dir_all(path);
        let _ = std::fs::remove_dir_all(repository);
    }

    #[test]
    fn rows_written_moves_only_with_a_change() {
        let Fixture { store, open, .. } = fixture();
        let before = store.rows_written();
        store.projects(false).unwrap();
        assert!(store.rename_project("missing".into(), "X".into()).is_err());
        assert_eq!(store.rows_written(), before);
        store.rename_project(open.id, "Renamed".into()).unwrap();
        assert!(store.rows_written() > before);
    }
}
