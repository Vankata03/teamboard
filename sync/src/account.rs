//! Signing a device in, and making or leaving a team workspace.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use openboard_core::ProjectStore;
use openboard_core::sync::NewBinding;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::address::{ServerAddress, encode};
use crate::engine::now_millis;
use crate::error::{Error, Result};
use crate::tokens::Tokens;
use crate::transport::Client;

/// For the server to take in a whole workspace.
const IMPORT: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    pub handle: String,
    #[serde(default)]
    pub server_admin: bool,
}

/// `WorkspaceInfo` of SERVER-API.md, with the projects the user can only read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub read_only: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Me {
    pub user: User,
    pub workspaces: Vec<Workspace>,
}

/// What a joined workspace is to its user, as last heard from the server. The shell keeps it for
/// `workspace_list`, and it has nothing secret in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    /// The server's URL.
    pub server: String,
    /// The workspace's id there.
    pub workspace_id: String,
    pub user: User,
    /// The workspace's name on the server.
    pub name: String,
    pub role: String,
    pub read_only: Vec<String>,
}

impl Account {
    pub(crate) fn of(server: &ServerAddress, me: Me, workspace: &str) -> Option<Self> {
        let found = me.workspaces.into_iter().find(|known| known.id == workspace)?;
        Some(Self {
            server: server.url(),
            workspace_id: found.id,
            user: me.user,
            name: found.name,
            role: found.role,
            read_only: found.read_only,
        })
    }
}

/// A new account's details.
#[derive(Clone, Deserialize)]
pub struct Joining {
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub handle: Option<String>,
    pub password: String,
}

/// A device's session on a server.
#[derive(Clone)]
pub struct SignedIn {
    /// Asks with the token.
    pub client: Client,
    pub(crate) token: String,
    pub me: Me,
    /// The workspace an invite led to.
    pub workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct Answer {
    token: String,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(flatten)]
    me: Me,
}

impl SignedIn {
    fn start(server: &Client, path: &str, body: &Value) -> Result<Self> {
        let Answer { token, workspace_id, me } = server.post(path, body)?;
        let client = server.signed_in(&token, &me.user.id)?;
        Ok(Self { client, token, me, workspace_id })
    }

    pub fn with_password(server: &Client, email: &str, password: &str) -> Result<Self> {
        let body = json!({ "email": email, "password": password, "device": device() });
        Self::start(server, "/api/v1/session", &body)
    }

    /// With a new account, through an invite.
    pub fn with_invite(server: &Client, invite: &str, account: &Joining) -> Result<Self> {
        let Joining { email, name, handle, password } = account;
        let body = json!({
            "token": invite, "email": email, "name": name, "handle": handle, "password": password, "device": device()
        });
        Self::start(server, "/api/v1/invites/join", &body)
    }

    /// As the first user of a fresh server, with its first workspace.
    pub fn with_setup(server: &Client, code: &str, account: &Joining, workspace: &str) -> Result<Self> {
        let Joining { email, name, handle, password } = account;
        let body = json!({
            "code": code, "email": email, "name": name, "handle": handle, "password": password,
            "workspace": workspace, "device": device()
        });
        let mut signed_in = Self::start(server, "/api/v1/setup", &body)?;
        signed_in.workspace_id = signed_in.me.workspaces.first().map(|made| made.id.clone());
        Ok(signed_in)
    }

    pub fn accept_invite(&mut self, invite: &str) -> Result<()> {
        #[derive(Deserialize)]
        struct Joined {
            workspace_id: String,
            #[serde(flatten)]
            me: Me,
        }
        let Joined { workspace_id, me } = self.client.post("/api/v1/invites/accept", &json!({ "token": invite }))?;
        (self.workspace_id, self.me) = (Some(workspace_id), me);
        Ok(())
    }

    /// Binds a new, empty store to a workspace the user is in. Its data comes with the first sync.
    pub fn join(&self, workspace: &str, store: &ProjectStore, store_path: &Path) -> Result<Account> {
        let account = Account::of(self.client.address(), self.me.clone(), workspace)
            .ok_or_else(|| Error::new("not_found", "You aren't in that workspace."))?;
        self.bind(workspace, store, store_path, 0)?;
        Ok(account)
    }

    /// The token first: a bound store without one would only ask for a password.
    fn bind(&self, workspace: &str, store: &ProjectStore, store_path: &Path, pushed: i64) -> Result<()> {
        let tokens = Tokens::for_store(store_path);
        tokens.set(workspace, &self.me.user.id, &self.token)?;
        let bound = store.sync_bind(NewBinding {
            server: self.client.address().to_binding(),
            workspace: workspace.into(),
            user: self.me.user.id.clone(),
            pushed,
        });
        if bound.is_err() {
            let _ = tokens.delete(workspace, &self.me.user.id);
        }
        Ok(bound?)
    }
}

/// Makes a local workspace one of the server's: a new workspace there takes a full export, and the store
/// is bound to it. When anything fails before that, the store is as it was, and the workspace on the
/// server is deleted again. An export leaves out some of the History, so a copy of the store stays in
/// `Backups` beside it.
pub fn share(signed_in: &SignedIn, name: &str, store: &Arc<ProjectStore>, store_path: &Path) -> Result<Account> {
    check_local(store)?;
    let client = &signed_in.client;
    let made: Workspace = client.post("/api/v1/workspaces", &json!({ "name": name }))?;
    share_into(signed_in, &made, store, store_path).map_err(|error| {
        match client.delete::<Value>(&format!("/api/v1/workspaces/{}", encode(&made.id))) {
            Ok(_) => error,
            Err(_) => Error {
                message: format!(
                    "{} The workspace \"{}\" is on the server, perhaps with a part of the data; delete it there.",
                    error.message, made.name
                ),
                ..error
            },
        }
    })
}

/// The same into an empty workspace that is there already: the first one of a server set up just now.
pub fn share_into(
    signed_in: &SignedIn,
    workspace: &Workspace,
    store: &Arc<ProjectStore>,
    store_path: &Path,
) -> Result<Account> {
    check_local(store)?;
    // Read together, so an edit made while the server imports is after `pushed` and gets sent.
    let (export, pushed) = store.sync_export()?;
    let path = format!("/api/v1/workspaces/{}/import?mode=merge", encode(&workspace.id));
    signed_in.client.post_file::<Value>(&path, export, IMPORT)?;
    // What the server has replaces what is here, from the first sync on.
    let copy = store_path.with_file_name("Backups").join(format!("before-sharing-{}.sqlite", now_millis()));
    let bound = store.copy_to(&copy).map_err(Error::from);
    if let Err(error) = bound.and_then(|()| signed_in.bind(&workspace.id, store, store_path, pushed)) {
        let _ = std::fs::remove_file(copy);
        return Err(error);
    }
    Ok(Account {
        server: signed_in.client.address().url(),
        workspace_id: workspace.id.clone(),
        user: signed_in.me.user.clone(),
        name: workspace.name.clone(),
        role: workspace.role.clone(),
        read_only: Vec::new(),
    })
}

pub(crate) fn check_local(store: &ProjectStore) -> Result<()> {
    if store.sync_binding()?.is_some() {
        return Err(Error::invalid("This workspace is on a team server already."));
    }
    Ok(())
}

/// Ends the client's session on the server. One that is over already is fine.
pub fn sign_out(client: &Client) -> Result<()> {
    match client.delete::<Value>("/api/v1/session") {
        Ok(_) => Ok(()),
        Err(error) if error.is("signed_out") => Ok(()),
        Err(error) => Err(error),
    }
}

/// What the user's list of devices calls this one.
fn device() -> Value {
    let name = ["COMPUTERNAME", "HOSTNAME"].iter().find_map(|name| std::env::var(name).ok());
    let name = name.or_else(|| std::fs::read_to_string("/etc/hostname").ok()).or_else(mac_name);
    let name: String = name.unwrap_or_default().trim().chars().filter(|c| !c.is_control()).take(80).collect();
    let system = match std::env::consts::OS {
        "macos" => "Mac",
        "windows" => "Windows computer",
        "linux" => "Linux computer",
        _ => "Computer",
    };
    json!({ "name": if name.is_empty() { system.to_string() } else { name } })
}

/// A Mac's name is in no file, and an app started from the Dock has no variable with it.
fn mac_name() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let answer = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output().ok()?;
    answer.status.success().then(|| String::from_utf8_lossy(&answer.stdout).into_owned())
}
