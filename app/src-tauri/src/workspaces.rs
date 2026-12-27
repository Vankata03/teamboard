//! The workspaces this app knows (docs/adr/0004-workspaces-local-joined-or-hosted.md), kept in
//! `workspaces.json` beside the default store. A joined or hosted one also has what the server last said
//! about it: its id there, the user, their role. A token is never part of it; those are in the system's
//! password store.
//!
//! The first local workspace made on a machine uses the default store path, the file the
//! `openboard` command and its MCP server open without `--store`, so agents keep working with no
//! setup. A machine that already has that file (an earlier OpenBoard) gets it registered as
//! "Personal" on first start instead of the setup screen.

use std::path::{Path, PathBuf};

use openboard_sync::{Account, User};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Local,
    /// A replica synced with a team server.
    Joined,
    /// The same, with the server in this app.
    Hosted,
}

/// What a joined or hosted workspace is on its server, as last heard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Team {
    /// The server's URL.
    pub server: String,
    /// The workspace's id there.
    pub workspace_id: String,
    pub user: User,
    pub role: String,
    #[serde(default)]
    pub read_only: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// The store file. Machine-local: never synced or exported.
    pub path: PathBuf,
    /// The user had it removed, and its files are going. It is a workspace no more.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub removing: bool,
    /// None for a local one, and for one on a server that hasn't said anything yet.
    #[serde(flatten)]
    pub team: Option<Team>,
}

impl Workspace {
    /// Keeps what the server said.
    pub fn follow(&mut self, account: &Account, kind: Kind) {
        let Account { server, workspace_id, user, name, role, read_only } = account.clone();
        (self.name, self.kind) = (name, kind);
        self.team = Some(Team { server, workspace_id, user, role, read_only });
    }

    /// Makes it an ordinary local one.
    pub fn unfollow(&mut self) {
        (self.kind, self.team) = (Kind::Local, None);
    }

    pub fn account(&self) -> Option<Account> {
        let Team { server, workspace_id, user, role, read_only } = self.team.clone()?;
        Some(Account { server, workspace_id, user, name: self.name.clone(), role, read_only })
    }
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
        write_whole(&Self::file(folder), &text).map_err(|error| error.to_string())
    }

    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.iter().find(|workspace| workspace.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Workspace> {
        self.workspaces.iter_mut().find(|workspace| workspace.id == id)
    }

    /// Adds a new local workspace and returns its id. Its store is the default store while that's
    /// still free, otherwise a file in a folder of its own, `Workspaces/<id>/`: connectors and
    /// backups live beside the store, and two workspaces must not share either.
    pub fn add_local(&mut self, folder: &Path, default_store: &Path, name: &str) -> String {
        let id = new_id();
        let taken = self.workspaces.iter().any(|workspace| workspace.path == default_store);
        let path = if !taken && !default_store.exists() { default_store.to_path_buf() } else { own_file(folder, &id) };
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
        self.workspaces.push(Workspace { id, name: name.into(), kind: Kind::Local, path, removing: false, team: None });
    }
}

/// Writes a file whole or not at all, also when the computer loses power: to a temporary one beside it, which
/// is on the disk before it takes the name.
pub fn write_whole(file: &Path, text: &str) -> std::io::Result<()> {
    let temporary = file.with_extension("json.tmp");
    let mut part = std::fs::File::create(&temporary)?;
    std::io::Write::write_all(&mut part, text.as_bytes())?;
    part.sync_all()?;
    drop(part);
    std::fs::rename(temporary, file)
}

/// The store file of a workspace that has a folder of its own.
pub fn own_file(folder: &Path, id: &str) -> PathBuf {
    folder.join("Workspaces").join(id).join("OpenBoard.sqlite")
}

pub fn new_id() -> String {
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
    fn a_file_from_before_team_servers_loads() {
        let dir = folder("older");
        let text = r#"{"workspaces":[{"id":"w1","name":"Personal","kind":"local","path":"x.sqlite"}],"current":"w1"}"#;
        std::fs::write(Registry::file(&dir), text).unwrap();
        let registry = Registry::load(&dir, &dir.join("OpenBoard.sqlite")).unwrap();
        assert!(registry.workspaces[0].kind == Kind::Local && registry.workspaces[0].team.is_none());
        let written = serde_json::to_value(&registry).unwrap();
        assert_eq!(
            written,
            serde_json::from_str::<serde_json::Value>(text).unwrap(),
            "a local one is written as before"
        );
    }

    #[test]
    fn a_joined_workspace_keeps_what_its_server_said_until_it_leaves() {
        let user = User {
            id: "u1".into(),
            email: "sam@example.com".into(),
            name: "Sam".into(),
            handle: "sam".into(),
            server_admin: false,
        };
        let account = Account {
            server: "https://team.example.com".into(),
            workspace_id: "s1".into(),
            user,
            name: "Team".into(),
            role: "member".into(),
            read_only: vec!["p1".into()],
        };
        let mut registry = Registry::default();
        let id = registry.add("Mine", "x.sqlite".into());
        registry.get_mut(&id).unwrap().follow(&account, Kind::Joined);
        let written = serde_json::to_value(&registry).unwrap();
        let entry = &written["workspaces"][0];
        assert_eq!((&entry["kind"], &entry["name"]), (&"joined".into(), &"Team".into()));
        assert_eq!((&entry["server"], &entry["role"]), (&"https://team.example.com".into(), &"member".into()));
        let mut read: Registry = serde_json::from_value(written).unwrap();
        assert_eq!(read, registry);
        assert_eq!(read.workspaces[0].account(), Some(account));
        read.get_mut(&id).unwrap().unfollow();
        assert!(read.workspaces[0].kind == Kind::Local && read.workspaces[0].account().is_none());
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
