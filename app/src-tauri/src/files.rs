//! Export and import through files the user picks. The dialogs and file access stay in the shell;
//! the export format and the import rules are the core's (`export_json`, `import_json`).
//!
//! `OPENBOARD_TEST_FILE` replaces every file dialog with that path, so end-to-end runs can export
//! and import without a dialog nobody can click.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use openboard_core::ProjectStore;
use serde_json::{Value, json};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// The path the user chose to save to, or `None` when they cancelled.
pub fn save_path(app: &AppHandle, suggested: &str) -> Option<PathBuf> {
    if let Some(path) = test_file() {
        return Some(path);
    }
    app.dialog()
        .file()
        .set_file_name(suggested)
        .add_filter("OpenBoard export", &["json"])
        .blocking_save_file()
        .and_then(|path| path.into_path().ok())
}

/// The export file the user chose to open, or `None` when they cancelled.
pub fn open_path(app: &AppHandle) -> Option<PathBuf> {
    if let Some(path) = test_file() {
        return Some(path);
    }
    app.dialog()
        .file()
        .add_filter("OpenBoard export", &["json"])
        .blocking_pick_file()
        .and_then(|path| path.into_path().ok())
}

/// The file or folder the user chose, or `None` when they cancelled; the dialog opens at `current`.
/// `OPENBOARD_TEST_PICK` names a text file holding the path to answer instead.
pub fn pick_path(app: &AppHandle, folder: bool, current: Option<&Path>) -> Option<PathBuf> {
    if let Some(answer) = std::env::var_os("OPENBOARD_TEST_PICK").filter(|value| !value.is_empty()) {
        return std::fs::read_to_string(answer).ok().map(|path| PathBuf::from(path.trim()));
    }
    let mut dialog = app.dialog().file();
    let start = current.and_then(|path| if folder { Some(path) } else { path.parent() });
    if let Some(start) = start.filter(|path| path.is_dir()) {
        dialog = dialog.set_directory(start);
    }
    let picked = if folder { dialog.blocking_pick_folder() } else { dialog.blocking_pick_file() };
    picked.and_then(|path| path.into_path().ok())
}

fn test_file() -> Option<PathBuf> {
    std::env::var_os("OPENBOARD_TEST_FILE").filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Writes all data, or one project, to `path` in the export format.
pub fn export(store: &Arc<ProjectStore>, project_id: Option<String>, path: &Path) -> Result<(), String> {
    let json = match project_id {
        Some(id) => store.export_project_json(id),
        None => store.export_json(),
    }
    .map_err(|error| error.to_string())?;
    std::fs::write(path, json).map_err(|error| format!("Couldn't write {}: {error}", path.display()))
}

/// Imports the file at `path`. Before `replace` deletes everything, the current data is saved to
/// `Backups/` beside the store, so a wrong file can be undone by importing the backup.
pub fn import(store: &Arc<ProjectStore>, store_path: &Path, path: &Path, mode: &str) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|error| format!("Couldn't read {}: {error}", path.display()))?;
    let backup = if mode == "replace" { Some(backup(store, store_path)?) } else { None };
    let answer = openboard_core::ffi::call(store, "import_json", &json!({ "json": text, "mode": mode }));
    if let Some(error) = answer.get("error") {
        return Err(error["message"].as_str().unwrap_or("The import failed.").to_string());
    }
    let mut summary = answer["ok"].clone();
    summary["backup"] = json!(backup.map(|path| path.display().to_string()));
    Ok(summary)
}

/// How many automatic backups are kept; older ones are deleted. Import backups don't count.
pub const KEPT: usize = 14;
const DAY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

pub fn backups_folder(store_path: &Path) -> PathBuf {
    store_path.parent().unwrap_or(Path::new(".")).join("Backups")
}

/// Exports everything to `Backups/OpenBoard <time>.json` beside the store and keeps the newest
/// `KEPT` of those files.
pub fn back_up(store: &Arc<ProjectStore>, store_path: &Path) -> Result<PathBuf, String> {
    let folder = backups_folder(store_path);
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let stamp = time_stamp();
    let path = folder.join(format!("OpenBoard {stamp}.json"));
    // Written whole, then renamed: a crash mid-write leaves no half file among the backups.
    let partial = folder.join(format!("OpenBoard {stamp}.json.partial"));
    export(store, None, &partial)?;
    std::fs::rename(&partial, &path).map_err(|error| error.to_string())?;
    prune(&folder);
    Ok(path)
}

/// Backs up when the newest automatic backup is a day old or there is none; `None` otherwise.
pub fn back_up_if_due(store: &Arc<ProjectStore>, store_path: &Path) -> Result<Option<PathBuf>, String> {
    let newest = automatic_backups(&backups_folder(store_path)).into_iter().next();
    let due = newest
        .and_then(|path| path.metadata().and_then(|meta| meta.modified()).ok())
        .is_none_or(|modified| modified.elapsed().is_ok_and(|age| age >= DAY));
    if due { back_up(store, store_path).map(Some) } else { Ok(None) }
}

/// The automatic backups in the folder, newest first (their names sort by time).
fn automatic_backups(folder: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(folder)
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("OpenBoard ") && name.ends_with(".json"))
                })
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found.reverse();
    found
}

fn prune(folder: &Path) {
    for old in automatic_backups(folder).into_iter().skip(KEPT) {
        let _ = std::fs::remove_file(old);
    }
}

/// Local-independent and sortable: `2026-12-16T09-30-05` in UTC.
fn time_stamp() -> String {
    let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rest) = ((seconds / 86_400) as i64, seconds % 86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{:02}-{:02}-{:02}", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// Days since 1970-01-01 to a calendar date (Howard Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

fn backup(store: &Arc<ProjectStore>, store_path: &Path) -> Result<PathBuf, String> {
    let folder = backups_folder(store_path);
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let path = folder.join(format!("before-import-{stamp}.json"));
    export(store, None, &path)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("openboard-files-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn replace_import_backs_up_the_data_it_deletes() {
        let dir = folder("replace");
        let store_path = dir.join("store.sqlite");
        let store = ProjectStore::open(store_path.display().to_string()).unwrap();
        store.create_project("Before".into()).unwrap();
        let file = dir.join("other.json");
        let other = ProjectStore::open(":memory:".into()).unwrap();
        other.create_project("After".into()).unwrap();
        export(&other, None, &file).unwrap();

        let summary = import(&store, &store_path, &file, "replace").unwrap();

        let names: Vec<String> = store.projects(true).unwrap().into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["After"]);
        let backup = summary["backup"].as_str().unwrap();
        assert!(std::fs::read_to_string(backup).unwrap().contains("Before"));
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn automatic_backups_keep_the_newest_and_leave_import_backups_alone() {
        let dir = folder("backups");
        let store_path = dir.join("store.sqlite");
        let store = ProjectStore::open(store_path.display().to_string()).unwrap();
        let backups = dir.join("Backups");
        std::fs::create_dir_all(&backups).unwrap();
        for day in 1..=KEPT + 3 {
            std::fs::write(backups.join(format!("OpenBoard 2020-01-{day:02}T00-00-00.json")), "{}").unwrap();
        }
        std::fs::write(backups.join("before-import-1.json"), "{}").unwrap();

        let made = back_up(&store, &store_path).unwrap();

        let kept = automatic_backups(&backups);
        assert_eq!(kept.len(), KEPT);
        assert_eq!(kept[0], made);
        assert!(!backups.join("OpenBoard 2020-01-01T00-00-00.json").exists());
        assert!(backups.join("before-import-1.json").exists());
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_backup_is_due_only_after_a_day() {
        let dir = folder("due");
        let store_path = dir.join("store.sqlite");
        let store = ProjectStore::open(store_path.display().to_string()).unwrap();
        assert!(back_up_if_due(&store, &store_path).unwrap().is_some(), "no backup yet: due");
        assert!(back_up_if_due(&store, &store_path).unwrap().is_none(), "one just made: not due");
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn dates_from_days() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_437), (2025, 12, 15));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }

    #[test]
    fn merge_import_keeps_existing_data_and_makes_no_backup() {
        let dir = folder("merge");
        let store_path = dir.join("store.sqlite");
        let store = ProjectStore::open(store_path.display().to_string()).unwrap();
        store.create_project("Mine".into()).unwrap();
        let file = dir.join("other.json");
        let other = ProjectStore::open(":memory:".into()).unwrap();
        other.create_project("Theirs".into()).unwrap();
        export(&other, None, &file).unwrap();

        let summary = import(&store, &store_path, &file, "merge").unwrap();

        assert_eq!(store.projects(true).unwrap().len(), 2);
        assert!(summary["backup"].is_null());
        assert!(!dir.join("Backups").exists());
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
