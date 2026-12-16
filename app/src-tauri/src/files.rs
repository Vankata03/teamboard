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

fn backup(store: &Arc<ProjectStore>, store_path: &Path) -> Result<PathBuf, String> {
    let folder = store_path.parent().unwrap_or(Path::new(".")).join("Backups");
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
