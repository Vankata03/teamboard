//! The workspaces this app knows (docs/adr/0004-workspaces-local-joined-or-hosted.md), kept in
//! `workspaces.json` beside the default store. Only local workspaces exist so far; joined and
//! hosted ones come with the team server.
//!
//! The first local workspace made on a machine uses the default store path, the file the
//! `openboard` command and its MCP server open without `--store`, so agents keep working with no
//! setup. A machine that already has that file (an earlier OpenBoard) gets it registered as
//! "Personal" on first start instead of the setup screen.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Local,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// The store file. Machine-local: never synced or exported.
    pub path: PathBuf,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Registry {
    pub workspaces: Vec<Workspace>,
    /// The workspace opened last, opened again on start.
    #[serde(default)]
    pub current: Option<String>,
}

impl Registry {
    pub fn file(folder: &Path) -> PathBuf {
        folder.join("workspaces.json")
    }

    /// The registry in `folder`. With no registry yet, an existing `default_store` becomes the
    /// "Personal" workspace; otherwise the list is empty and the app shows setup.
    pub fn load(folder: &Path, default_store: &Path) -> Result<Self, String> {
        match std::fs::read_to_string(Self::file(folder)) {
            Ok(text) => serde_json::from_str(&text).map_err(|error| format!("workspaces.json can't be read: {error}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let mut registry = Self::default();
                if default_store.exists() {
                    let id = registry.add("Personal", default_store.to_path_buf());
                    registry.current = Some(id);
                }
                Ok(registry)
            }
            Err(error) => Err(format!("workspaces.json can't be read: {error}")),
        }
    }

    pub fn save(&self, folder: &Path) -> Result<(), String> {
        std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
        let text = serde_json::to_string_pretty(self).map_err(|error| error.to_string())?;
        // Written whole to a temporary file and renamed, so a crash never leaves half a registry.
        let temporary = folder.join("workspaces.json.tmp");
        std::fs::write(&temporary, text).map_err(|error| error.to_string())?;
        std::fs::rename(&temporary, Self::file(folder)).map_err(|error| error.to_string())
    }

    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.iter().find(|workspace| workspace.id == id)
    }

    /// Adds a new local workspace and returns its id. Its store is the default store while that's
    /// still free, otherwise a file in a folder of its own, `Workspaces/<id>/`: connectors and
    /// backups live beside the store, and two workspaces must not share either.
    pub fn add_local(&mut self, folder: &Path, default_store: &Path, name: &str) -> String {
        let id = new_id();
        let taken = self.workspaces.iter().any(|workspace| workspace.path == default_store);
        let path = if !taken && !default_store.exists() {
            default_store.to_path_buf()
        } else {
            folder.join("Workspaces").join(&id).join("OpenBoard.sqlite")
        };
        self.push(id.clone(), name, path);
        id
    }

    /// Adds a local workspace on `path` and returns its id.
    pub fn add(&mut self, name: &str, path: PathBuf) -> String {
        let id = new_id();
        self.push(id.clone(), name, path);
        id
    }

    /// A blank name becomes "Workspace".
    fn push(&mut self, id: String, name: &str, path: PathBuf) {
        let name = if name.trim().is_empty() { "Workspace" } else { name.trim() };
        self.workspaces.push(Workspace { id, name: name.into(), kind: Kind::Local, path });
    }
}

fn new_id() -> String {
    format!("w{}", uuid::Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("openboard-workspaces-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn a_fresh_machine_starts_with_no_workspace() {
        let dir = folder("fresh");
        let registry = Registry::load(&dir, &dir.join("OpenBoard.sqlite")).unwrap();
        assert!(registry.workspaces.is_empty());
        assert_eq!(registry.current, None);
    }

    #[test]
    fn an_existing_store_becomes_the_personal_workspace() {
        let dir = folder("existing");
        let store = dir.join("OpenBoard.sqlite");
        std::fs::write(&store, b"").unwrap();
        let registry = Registry::load(&dir, &store).unwrap();
        assert_eq!(registry.workspaces.len(), 1);
        assert_eq!(registry.workspaces[0].name, "Personal");
        assert_eq!(registry.workspaces[0].path, store);
        assert_eq!(registry.current.as_deref(), Some(registry.workspaces[0].id.as_str()));
    }

    #[test]
    fn the_first_workspace_takes_the_default_store_and_later_ones_their_own_file() {
        let dir = folder("paths");
        let store = dir.join("OpenBoard.sqlite");
        let mut registry = Registry::load(&dir, &store).unwrap();
        let first = registry.add_local(&dir, &store, "Personal");
        assert_eq!(registry.get(&first).unwrap().path, store);
        let second = registry.add_local(&dir, &store, "Side");
        assert_eq!(registry.get(&second).unwrap().path, dir.join("Workspaces").join(&second).join("OpenBoard.sqlite"));
        let third = registry.add_local(&dir, &store, "Other");
        let folder = |id: &str| registry.get(id).unwrap().path.parent().unwrap().to_path_buf();
        assert_ne!(folder(&second), folder(&third), "each has its own connectors and backups");
    }

    #[test]
    fn the_registry_survives_a_save_and_load() {
        let dir = folder("roundtrip");
        let store = dir.join("OpenBoard.sqlite");
        let mut registry = Registry::default();
        let id = registry.add("  Side project ", dir.join("x.sqlite"));
        registry.add("", dir.join("y.sqlite"));
        registry.current = Some(id);
        registry.save(&dir).unwrap();
        let loaded = Registry::load(&dir, &store).unwrap();
        assert_eq!(loaded, registry);
        assert_eq!(loaded.workspaces[0].name, "Side project");
        assert_eq!(loaded.workspaces[1].name, "Workspace");
    }
}
