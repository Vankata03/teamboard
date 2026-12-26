//! The server database: users, workspaces, memberships, project grants, sessions, and invites.
//!
//! Every method that changes something reads what it checks (the caller's role, the last owner, an
//! invite) inside the transaction that writes, so two requests at once can't both pass.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use openboard_core::Hidden;
use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSqlOutput, ValueRef};
use rusqlite::{Connection, OptionalExtension, Row, ToSql, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::secrets::token_hash;

const DAY: i64 = 24 * 60 * 60 * 1000;
/// A session ends this long after it was last used.
pub(crate) const SESSION_DAYS: i64 = 30;
/// How often using a session moves its end: once an hour is close enough, and saves a write per request.
const SESSION_STEP: i64 = 60 * 60 * 1000;
const INVITE_DAYS: i64 = 7;
/// How many revisions a workspace sets aside at a time (see `reserve_revisions`).
pub(crate) const REVISION_BLOCK: u64 = 1_000_000;

const MIGRATIONS: &[&str] = &[
    r"
    CREATE TABLE user (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL UNIQUE,
        name          TEXT NOT NULL,
        handle        TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        server_admin  INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL
    );
    CREATE TABLE workspace (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        -- No revision this high has been given out yet.
        revision   INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE membership (
        workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
        user_id      TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
        joined_at    INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
    );
    -- Goes with the membership. The project is in the workspace's own file.
    CREATE TABLE project_grant (
        workspace_id TEXT NOT NULL,
        user_id      TEXT NOT NULL,
        project_id   TEXT NOT NULL,
        role         TEXT NOT NULL CHECK (role IN ('member', 'viewer', 'none')),
        PRIMARY KEY (workspace_id, user_id, project_id),
        FOREIGN KEY (workspace_id, user_id) REFERENCES membership(workspace_id, user_id) ON DELETE CASCADE
    );
    CREATE TABLE session (
        token_hash TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );
    CREATE INDEX session_by_user ON session (user_id);
    -- An invite that was used or revoked is deleted.
    CREATE TABLE invite (
        id           TEXT PRIMARY KEY,
        token_hash   TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
        role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
        created_by   TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL
    );
",
    // Grants stay when their member leaves, and apply when the member comes back: a spare invite must
    // not show somebody the projects that were hidden from them.
    r"
    CREATE TABLE kept_grant (
        workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
        user_id      TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        project_id   TEXT NOT NULL,
        role         TEXT NOT NULL CHECK (role IN ('member', 'viewer', 'none')),
        PRIMARY KEY (workspace_id, user_id, project_id)
    );
    INSERT INTO kept_grant SELECT workspace_id, user_id, project_id, role FROM project_grant;
    DROP TABLE project_grant;
    ALTER TABLE kept_grant RENAME TO project_grant;
",
    // A session of a desktop app has both; a browser's has neither. The id is for the user to name it by.
    r"
    ALTER TABLE session ADD COLUMN device_id TEXT;
    ALTER TABLE session ADD COLUMN device_name TEXT;
    CREATE UNIQUE INDEX session_by_device ON session (device_id);
    -- Whose a synced copy of a workspace is: the user who synced with that device id first.
    CREATE TABLE replica (
        workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
        device_id    TEXT NOT NULL,
        user_id      TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        PRIMARY KEY (workspace_id, device_id)
    );
",
];

/// A member's role. A later one may do all that an earlier one may.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Viewer,
    Member,
    Admin,
    Owner,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Member => "member",
            Self::Admin => "admin",
            Self::Owner => "owner",
        }
    }
}

/// What a grant leaves of a member's role in one project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectRole {
    Member,
    Viewer,
    None,
}

impl ProjectRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Viewer => "viewer",
            Self::None => "none",
        }
    }
}

impl ToSql for Role {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(self.as_str().into())
    }
}

impl FromSql for Role {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        let text = value.as_str()?;
        [Self::Viewer, Self::Member, Self::Admin, Self::Owner]
            .into_iter()
            .find(|role| role.as_str() == text)
            .ok_or(FromSqlError::InvalidType)
    }
}

impl ToSql for ProjectRole {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(self.as_str().into())
    }
}

impl FromSql for ProjectRole {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        let text = value.as_str()?;
        [Self::Member, Self::Viewer, Self::None]
            .into_iter()
            .find(|role| role.as_str() == text)
            .ok_or(FromSqlError::InvalidType)
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    pub handle: String,
    pub server_admin: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct WorkspaceInfo {
    pub id: String,
    pub name: String,
    pub role: Role,
}

/// A workspace as its member sees it.
#[derive(Debug, Serialize)]
pub(crate) struct MyWorkspace {
    #[serde(flatten)]
    pub info: WorkspaceInfo,
    /// Projects where a grant leaves the member only a viewer's role. Never the hidden ones.
    pub read_only: Vec<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct Me {
    pub user: User,
    pub workspaces: Vec<MyWorkspace>,
}

/// What an accepted invite answers.
#[derive(Debug, Serialize)]
pub(crate) struct Joined {
    #[serde(flatten)]
    pub me: Me,
    /// The invite's workspace, also for somebody who was in it already.
    pub workspace_id: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct Member {
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub handle: String,
    pub role: Role,
    pub joined_at: i64,
}

#[derive(Debug, Serialize)]
pub(crate) struct Invite {
    pub id: String,
    pub role: Role,
    /// The handle of who made it.
    pub created_by: String,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Serialize)]
pub(crate) struct InviteLook {
    pub workspace: String,
    pub role: Role,
    pub invited_by: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct Grant {
    pub user_id: String,
    pub project_id: String,
    pub role: ProjectRole,
}

/// A session of a desktop app, as its user sees it.
#[derive(Debug, Serialize)]
pub(crate) struct Device {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    /// To the hour, like the session's end that it comes from.
    pub last_used: i64,
    /// Whether the request came from it.
    pub current: bool,
}

/// A session to start.
pub(crate) struct NewSession {
    /// The hash of its token.
    pub hash: String,
    /// The name of the device it's for; `None` for a browser.
    pub device: Option<String>,
}

/// A new account as asked for, with its password hashed.
pub(crate) struct NewUser {
    pub email: String,
    pub name: String,
    pub handle: Option<String>,
    pub password_hash: String,
}

/// What a signed-in user may do in one workspace, read fresh for each request.
#[derive(Debug, Clone)]
pub(crate) struct Access {
    pub user_id: String,
    pub handle: String,
    pub role: Role,
    grants: HashMap<String, ProjectRole>,
}

impl Access {
    /// The role in a project, or `None` when the project is hidden. A grant only narrows, and never
    /// an admin or owner.
    pub fn role_in(&self, project_id: &str) -> Option<Role> {
        if self.role >= Role::Admin {
            return Some(self.role);
        }
        match self.grants.get(project_id) {
            Some(ProjectRole::None) => None,
            Some(ProjectRole::Viewer) => Some(Role::Viewer),
            Some(ProjectRole::Member) | None => Some(self.role),
        }
    }

    pub fn hidden(&self) -> Hidden {
        self.grants.keys().filter(|project| self.role_in(project).is_none()).cloned().collect()
    }

    pub fn require(&self, role: Role) -> Result<(), ApiError> {
        if self.role >= role {
            return Ok(());
        }
        Err(ApiError::forbidden(match role {
            Role::Owner => "Only an owner of this workspace can do that.",
            Role::Admin => "Only an admin of this workspace can do that.",
            _ => "You can look at this workspace, but not change it.",
        }))
    }
}

pub(crate) struct Accounts {
    connection: Mutex<Connection>,
}

pub(crate) fn now_millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or_default()
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

impl Accounts {
    pub fn open(path: &Path) -> Result<Self, ApiError> {
        Self::prepare(Connection::open(path)?)
    }

    fn prepare(mut connection: Connection) -> Result<Self, ApiError> {
        connection.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;",
        )?;
        // Every transaction takes the write lock before it reads: `reset-password` is another process.
        connection.set_transaction_behavior(TransactionBehavior::Immediate);
        let transaction = connection.transaction()?;
        let applied: i64 = transaction.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let applied = usize::try_from(applied).unwrap_or(usize::MAX);
        if applied > MIGRATIONS.len() {
            return Err(ApiError::storage(format!("server.sqlite is from a newer server (schema {applied})")));
        }
        for migration in &MIGRATIONS[applied..] {
            transaction.execute_batch(migration)?;
        }
        transaction.pragma_update(None, "user_version", MIGRATIONS.len() as i64)?;
        let now = now_millis();
        transaction.execute("DELETE FROM session WHERE expires_at <= ?1", [now])?;
        transaction.execute("DELETE FROM invite WHERE expires_at <= ?1", [now])?;
        transaction.commit()?;
        Ok(Self { connection: Mutex::new(connection) })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.connection.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn setup_needed(&self) -> Result<bool, ApiError> {
        Ok(user_count(&self.lock())? == 0)
    }

    /// The first account: the server's administrator, and owner of its first workspace. Once only.
    pub fn set_up(
        &self,
        user: &NewUser,
        workspace_id: &str,
        workspace: &str,
        session: &NewSession,
    ) -> Result<Me, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        if user_count(&transaction)? > 0 {
            return Err(setup_done());
        }
        let user_id = insert_user(&transaction, user, true)?;
        insert_workspace(&transaction, workspace_id, workspace, &user_id)?;
        insert_session(&transaction, session, &user_id)?;
        let me = me(&transaction, &user_id)?;
        transaction.commit()?;
        Ok(me)
    }

    /// The account behind an email: its id and password hash.
    pub fn password_of(&self, email: &str) -> Result<Option<(String, String)>, ApiError> {
        let sql = "SELECT id, password_hash FROM user WHERE email = ?1";
        Ok(self.lock().query_row(sql, [email], |row| Ok((row.get(0)?, row.get(1)?))).optional()?)
    }

    /// Starts a session for a user whose password was just checked against `password_hash`. `None` when
    /// the password has changed since. `replaces` is the session of the same browser or device until now, which ends.
    pub fn sign_in(
        &self,
        user_id: &str,
        password_hash: &str,
        session: &NewSession,
        replaces: Option<&str>,
    ) -> Result<Option<Me>, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let current: Option<String> = transaction
            .query_row("SELECT password_hash FROM user WHERE id = ?1", [user_id], |row| row.get(0))
            .optional()?;
        if current.as_deref() != Some(password_hash) {
            return Ok(None);
        }
        transaction.execute("DELETE FROM session WHERE token_hash = ?1", [replaces])?;
        insert_session(&transaction, session, user_id)?;
        let me = me(&transaction, user_id)?;
        transaction.commit()?;
        Ok(Some(me))
    }

    pub fn sign_out(&self, session: &str) -> Result<(), ApiError> {
        self.lock().execute("DELETE FROM session WHERE token_hash = ?1", [session])?;
        Ok(())
    }

    /// The user of a session that still runs, and whether its end just moved (the cookie's moves too).
    pub fn use_session(&self, session: &str) -> Result<Option<(User, bool)>, ApiError> {
        let connection = self.lock();
        let now = now_millis();
        let found = connection
            .prepare_cached(
                "SELECT user.id, email, name, handle, server_admin, expires_at
                 FROM session JOIN user ON user.id = session.user_id WHERE token_hash = ?1 AND expires_at > ?2",
            )?
            .query_row(params![session, now], |row| Ok((user_from_row(row)?, row.get::<_, i64>(5)?)))
            .optional()?;
        let Some((user, expires_at)) = found else { return Ok(None) };
        let end = now + SESSION_DAYS * DAY;
        let moved = end - expires_at >= SESSION_STEP;
        if moved {
            connection.execute("UPDATE session SET expires_at = ?2 WHERE token_hash = ?1", params![session, end])?;
        }
        Ok(Some((user, moved)))
    }

    /// The desktop apps the session's user is signed in on.
    pub fn devices(&self, session: &str) -> Result<Vec<Device>, ApiError> {
        let connection = self.lock();
        let user = session_user(&connection, session)?;
        let mut statement = connection.prepare_cached(
            "SELECT device_id, device_name, created_at, expires_at - ?3, token_hash = ?2 FROM session
             WHERE user_id = ?1 AND device_id IS NOT NULL AND expires_at > ?4 ORDER BY created_at, device_id",
        )?;
        let devices = statement
            .query_map(params![user.id, session, SESSION_DAYS * DAY, now_millis()], |row| {
                Ok(Device {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                    last_used: row.get(3)?,
                    current: row.get(4)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(devices)
    }

    /// Signs one of the user's own devices out. Somebody else's isn't found.
    pub fn end_device(&self, session: &str, id: &str) -> Result<(), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let user = session_user(&transaction, session)?;
        let ended =
            transaction.execute("DELETE FROM session WHERE device_id = ?1 AND user_id = ?2", params![id, user.id])?;
        if ended == 0 {
            return Err(ApiError::no_item(id));
        }
        transaction.commit()?;
        Ok(())
    }

    /// Gives the device id of a synced copy to the user who asks for it first in the workspace.
    /// `conflict` for anybody else: two people's copies under one id would mix up their changes. The
    /// caller has checked that the user is in the workspace.
    #[cfg_attr(not(test), expect(dead_code, reason = "for `/sync/v1`, which comes next"))]
    pub fn claim_replica(&self, workspace_id: &str, device_id: &str, user_id: &str) -> Result<(), ApiError> {
        // As the core makes them (`clock.rs`).
        if device_id.len() != 16 || !device_id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(ApiError::bad_call("A device id is 16 lowercase hexadecimal digits."));
        }
        let connection = self.lock();
        let owner = || {
            connection
                .prepare_cached("SELECT user_id FROM replica WHERE workspace_id = ?1 AND device_id = ?2")?
                .query_row([workspace_id, device_id], |row| row.get::<_, String>(0))
                .optional()
        };
        let mut found = owner()?;
        // Only the first sync writes.
        if found.is_none() {
            connection.execute(
                "INSERT INTO replica (workspace_id, device_id, user_id) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING",
                [workspace_id, device_id, user_id],
            )?;
            found = owner()?;
        }
        if found.as_deref() == Some(user_id) {
            return Ok(());
        }
        Err(ApiError::conflict("This copy of the workspace belongs to somebody else's account."))
    }

    pub fn me(&self, user_id: &str) -> Result<Me, ApiError> {
        me(&self.lock(), user_id)
    }

    pub fn rename_user(&self, user_id: &str, name: &str) -> Result<Me, ApiError> {
        let name = required_name(name, "Your name")?;
        let connection = self.lock();
        connection.execute("UPDATE user SET name = ?2 WHERE id = ?1", params![user_id, name])?;
        me(&connection, user_id)
    }

    /// Sets a new password and ends the user's sessions, but for `keep`. With `from`, only when that is
    /// still the password hash; answers whether it was.
    pub fn set_password(
        &self,
        user_id: &str,
        from: Option<&str>,
        password_hash: &str,
        keep: Option<&str>,
    ) -> Result<bool, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let changed = transaction.execute(
            "UPDATE user SET password_hash = ?2 WHERE id = ?1 AND (?3 IS NULL OR password_hash = ?3)",
            params![user_id, password_hash, from],
        )?;
        if changed == 0 {
            return Ok(false);
        }
        transaction
            .execute("DELETE FROM session WHERE user_id = ?1 AND token_hash IS NOT ?2", params![user_id, keep])?;
        transaction.commit()?;
        Ok(true)
    }

    /// What the session's user may do in the workspace. A workspace they aren't in isn't found.
    pub fn access(&self, session: &str, workspace_id: &str) -> Result<Access, ApiError> {
        access(&self.lock(), session, workspace_id)
    }

    pub fn create_workspace(&self, session: &str, id: &str, name: &str) -> Result<WorkspaceInfo, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let user = session_user(&transaction, session)?;
        if !user.server_admin {
            return Err(ApiError::forbidden("Only the server's administrator can add a workspace."));
        }
        insert_workspace(&transaction, id, name, &user.id)?;
        transaction.commit()?;
        Ok(WorkspaceInfo { id: id.into(), name: name.into(), role: Role::Owner })
    }

    pub fn rename_workspace(&self, session: &str, id: &str, name: &str) -> Result<WorkspaceInfo, ApiError> {
        let name = required_name(name, "The workspace's name")?;
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let access = admin(&transaction, session, id)?;
        transaction.execute("UPDATE workspace SET name = ?2 WHERE id = ?1", params![id, name])?;
        transaction.commit()?;
        Ok(WorkspaceInfo { id: id.into(), name, role: access.role })
    }

    /// Takes the workspace and all that hangs on it out of the accounts. Its files are the caller's.
    pub fn delete_workspace(&self, session: &str, id: &str) -> Result<(), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        access(&transaction, session, id)?.require(Role::Owner)?;
        transaction.execute("DELETE FROM workspace WHERE id = ?1", [id])?;
        transaction.commit()?;
        Ok(())
    }

    /// Ids of all workspaces, for `backup`.
    pub fn workspace_ids(&self) -> Result<Vec<String>, ApiError> {
        let connection = self.lock();
        let mut statement = connection.prepare("SELECT id FROM workspace ORDER BY created_at, id")?;
        Ok(statement.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?)
    }

    /// Sets the next `REVISION_BLOCK` revisions aside and answers the first. They are above every one
    /// given out before, by the stored mark, and by the clock too in case the database came from a backup.
    pub fn reserve_revisions(&self, workspace_id: &str) -> Result<u64, ApiError> {
        let next: i64 = self.lock().query_row(
            "UPDATE workspace SET revision = MAX(revision, ?2) + ?3 WHERE id = ?1 RETURNING revision",
            params![workspace_id, now_millis(), REVISION_BLOCK as i64],
            |row| row.get(0),
        )?;
        Ok(next as u64 - REVISION_BLOCK)
    }

    pub fn members(&self, session: &str, workspace_id: &str) -> Result<Vec<Member>, ApiError> {
        let connection = self.lock();
        access(&connection, session, workspace_id)?;
        let mut statement = connection.prepare_cached(&format!("{MEMBER_SQL} ORDER BY joined_at, user.id"))?;
        Ok(statement.query_map(params![workspace_id, None::<&str>], member_from_row)?.collect::<Result<_, _>>()?)
    }

    pub fn set_member_role(
        &self,
        session: &str,
        workspace_id: &str,
        user_id: &str,
        role: Role,
    ) -> Result<Member, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let access = admin(&transaction, session, workspace_id)?;
        let member = member(&transaction, workspace_id, user_id)?;
        if member.role >= Role::Admin || role >= Role::Admin {
            access.require(Role::Owner)?;
        }
        if role != Role::Owner {
            keep_an_owner(&transaction, workspace_id, &member)?;
        }
        transaction.execute(
            "UPDATE membership SET role = ?3 WHERE workspace_id = ?1 AND user_id = ?2",
            params![workspace_id, user_id, role],
        )?;
        revoke_invites_beyond(&transaction, workspace_id, user_id, role)?;
        transaction.commit()?;
        Ok(Member { role, ..member })
    }

    pub fn remove_member(&self, session: &str, workspace_id: &str, user_id: &str) -> Result<(), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let access = access(&transaction, session, workspace_id)?;
        let leaving = access.user_id == user_id;
        if !leaving {
            access.require(Role::Admin)?;
        }
        let member = member(&transaction, workspace_id, user_id)?;
        if !leaving && member.role >= Role::Admin {
            access.require(Role::Owner)?;
        }
        keep_an_owner(&transaction, workspace_id, &member)?;
        transaction.execute(
            "DELETE FROM membership WHERE workspace_id = ?1 AND user_id = ?2",
            params![workspace_id, user_id],
        )?;
        revoke_invites_beyond(&transaction, workspace_id, user_id, Role::Viewer)?;
        transaction.commit()?;
        Ok(())
    }

    /// The members' grants. Those of people who left stay out of the list until they come back.
    pub fn grants(&self, session: &str, workspace_id: &str) -> Result<Vec<Grant>, ApiError> {
        let connection = self.lock();
        admin(&connection, session, workspace_id)?;
        let mut statement = connection.prepare_cached(
            "SELECT user_id, project_id, project_grant.role
             FROM project_grant JOIN membership USING (workspace_id, user_id)
             WHERE workspace_id = ?1 ORDER BY user_id, project_id",
        )?;
        let grants = statement
            .query_map([workspace_id], |row| {
                Ok(Grant { user_id: row.get(0)?, project_id: row.get(1)?, role: row.get(2)? })
            })?
            .collect::<Result<_, _>>()?;
        Ok(grants)
    }

    /// Sets or removes a grant. The caller has checked that the project exists.
    pub fn set_grant(
        &self,
        session: &str,
        workspace_id: &str,
        user_id: &str,
        project_id: &str,
        role: Option<ProjectRole>,
    ) -> Result<(), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        admin(&transaction, session, workspace_id)?;
        member(&transaction, workspace_id, user_id)?;
        match role {
            Some(role) => transaction.execute(
                "INSERT INTO project_grant (workspace_id, user_id, project_id, role) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (workspace_id, user_id, project_id) DO UPDATE SET role = excluded.role",
                params![workspace_id, user_id, project_id, role],
            )?,
            None => transaction.execute(
                "DELETE FROM project_grant WHERE workspace_id = ?1 AND user_id = ?2 AND project_id = ?3",
                params![workspace_id, user_id, project_id],
            )?,
        };
        transaction.commit()?;
        Ok(())
    }

    pub fn invites(&self, session: &str, workspace_id: &str) -> Result<Vec<Invite>, ApiError> {
        let connection = self.lock();
        admin(&connection, session, workspace_id)?;
        let mut statement = connection.prepare_cached(
            "SELECT invite.id, role, user.handle, invite.created_at, expires_at
             FROM invite JOIN user ON user.id = invite.created_by
             WHERE workspace_id = ?1 AND expires_at > ?2 ORDER BY invite.created_at, invite.id",
        )?;
        let invites = statement
            .query_map(params![workspace_id, now_millis()], |row| {
                Ok(Invite {
                    id: row.get(0)?,
                    role: row.get(1)?,
                    created_by: row.get(2)?,
                    created_at: row.get(3)?,
                    expires_at: row.get(4)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(invites)
    }

    pub fn create_invite(
        &self,
        session: &str,
        workspace_id: &str,
        role: Role,
        days: Option<i64>,
        token: &str,
    ) -> Result<Invite, ApiError> {
        let days = days.unwrap_or(INVITE_DAYS);
        if !(1..=30).contains(&days) {
            return Err(ApiError::invalid("An invite works for 1 to 30 days."));
        }
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let access = admin(&transaction, session, workspace_id)?;
        if role >= Role::Admin {
            access.require(Role::Owner)?;
        }
        let now = now_millis();
        let invite =
            Invite { id: new_id(), role, created_by: access.handle, created_at: now, expires_at: now + days * DAY };
        transaction.execute("DELETE FROM invite WHERE expires_at <= ?1", [now])?;
        transaction.execute(
            "INSERT INTO invite (id, token_hash, workspace_id, role, created_by, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![invite.id, token_hash(token), workspace_id, role, access.user_id, now, invite.expires_at],
        )?;
        transaction.commit()?;
        Ok(invite)
    }

    pub fn delete_invite(&self, session: &str, workspace_id: &str, id: &str) -> Result<(), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        admin(&transaction, session, workspace_id)?;
        let deleted =
            transaction.execute("DELETE FROM invite WHERE id = ?1 AND workspace_id = ?2", params![id, workspace_id])?;
        if deleted == 0 {
            return Err(ApiError::no_item(id));
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn look_at_invite(&self, token: &str) -> Result<InviteLook, ApiError> {
        self.lock()
            .query_row(
                "SELECT workspace.name, invite.role, user.name FROM invite
                 JOIN workspace ON workspace.id = invite.workspace_id JOIN user ON user.id = invite.created_by
                 WHERE token_hash = ?1 AND expires_at > ?2",
                params![token_hash(token), now_millis()],
                |row| Ok(InviteLook { workspace: row.get(0)?, role: row.get(1)?, invited_by: row.get(2)? }),
            )
            .optional()?
            .ok_or_else(invite_gone)
    }

    /// Joins the signed-in user to the invite's workspace. For somebody who is in it already nothing
    /// changes, and the invite stays for the person it was meant for. Also answers whether they are new.
    pub fn accept_invite(&self, session: &str, token: &str) -> Result<(Joined, bool), ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let user = session_user(&transaction, session)?;
        let (workspace_id, role) = use_invite(&transaction, token)?;
        let new = member(&transaction, &workspace_id, &user.id).is_err();
        if new {
            insert_member(&transaction, &workspace_id, &user.id, role)?;
            transaction.commit()?;
        } else {
            transaction.rollback()?;
        }
        Ok((Joined { me: me(&connection, &user.id)?, workspace_id }, new))
    }

    /// A new account through an invite. When the email or handle is taken, the invite isn't used up.
    pub fn join(&self, token: &str, user: &NewUser, session: &NewSession) -> Result<Joined, ApiError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        let (workspace_id, role) = use_invite(&transaction, token)?;
        let user_id = insert_user(&transaction, user, false)?;
        insert_member(&transaction, &workspace_id, &user_id, role)?;
        insert_session(&transaction, session, &user_id)?;
        let me = me(&transaction, &user_id)?;
        transaction.commit()?;
        Ok(Joined { me, workspace_id })
    }
}

pub(crate) fn setup_done() -> ApiError {
    ApiError::conflict("This server is set up already. Sign in instead.")
}

fn invite_gone() -> ApiError {
    ApiError::not_found("This invite doesn't work any more. Ask for a new one.")
}

fn user_count(connection: &Connection) -> Result<i64, ApiError> {
    Ok(connection.query_row("SELECT COUNT(*) FROM user", [], |row| row.get(0))?)
}

fn user_from_row(row: &Row<'_>) -> rusqlite::Result<User> {
    Ok(User { id: row.get(0)?, email: row.get(1)?, name: row.get(2)?, handle: row.get(3)?, server_admin: row.get(4)? })
}

fn session_user(connection: &Connection, session: &str) -> Result<User, ApiError> {
    connection
        .prepare_cached(
            "SELECT user.id, email, name, handle, server_admin FROM session JOIN user ON user.id = session.user_id
             WHERE token_hash = ?1 AND expires_at > ?2",
        )?
        .query_row(params![session, now_millis()], user_from_row)
        .optional()?
        .ok_or_else(ApiError::signed_out)
}

fn access(connection: &Connection, session: &str, workspace_id: &str) -> Result<Access, ApiError> {
    let user = session_user(connection, session)?;
    let role = connection
        .prepare_cached("SELECT role FROM membership WHERE workspace_id = ?1 AND user_id = ?2")?
        .query_row(params![workspace_id, user.id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| ApiError::no_item(workspace_id))?;
    let grants = connection
        .prepare_cached("SELECT project_id, role FROM project_grant WHERE workspace_id = ?1 AND user_id = ?2")?
        .query_map(params![workspace_id, user.id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    Ok(Access { user_id: user.id, handle: user.handle, role, grants })
}

fn admin(connection: &Connection, session: &str, workspace_id: &str) -> Result<Access, ApiError> {
    let access = access(connection, session, workspace_id)?;
    access.require(Role::Admin)?;
    Ok(access)
}

fn me(connection: &Connection, user_id: &str) -> Result<Me, ApiError> {
    let sql = "SELECT id, email, name, handle, server_admin FROM user WHERE id = ?1";
    let user = connection.query_row(sql, [user_id], user_from_row)?;
    let mut statement = connection.prepare_cached(
        "SELECT workspace.id, name, role FROM membership JOIN workspace ON workspace.id = membership.workspace_id
         WHERE user_id = ?1 ORDER BY workspace.created_at, workspace.id",
    )?;
    let workspaces = statement
        .query_map([user_id], |row| Ok(WorkspaceInfo { id: row.get(0)?, name: row.get(1)?, role: row.get(2)? }))?
        .map(|info| {
            let info = info?;
            Ok(MyWorkspace { read_only: read_only(connection, &info, user_id)?, info })
        })
        .collect::<Result<_, ApiError>>()?;
    Ok(Me { user, workspaces })
}

/// The projects a grant makes read-only for the user. Only a member's role has anything to lose there:
/// a viewer reads everywhere, and grants don't narrow admins.
fn read_only(connection: &Connection, workspace: &WorkspaceInfo, user_id: &str) -> Result<Vec<String>, ApiError> {
    if workspace.role != Role::Member {
        return Ok(Vec::new());
    }
    let mut statement = connection.prepare_cached(
        "SELECT project_id FROM project_grant WHERE workspace_id = ?1 AND user_id = ?2 AND role = ?3
         ORDER BY project_id",
    )?;
    let projects = statement.query_map(params![workspace.id, user_id, ProjectRole::Viewer], |row| row.get(0))?;
    Ok(projects.collect::<Result<_, _>>()?)
}

/// The members of workspace ?1, or the one who is user ?2.
const MEMBER_SQL: &str = "SELECT user.id, email, name, handle, role, joined_at
     FROM membership JOIN user ON user.id = membership.user_id
     WHERE workspace_id = ?1 AND (?2 IS NULL OR user_id = ?2)";

fn member_from_row(row: &Row<'_>) -> rusqlite::Result<Member> {
    Ok(Member {
        user_id: row.get(0)?,
        email: row.get(1)?,
        name: row.get(2)?,
        handle: row.get(3)?,
        role: row.get(4)?,
        joined_at: row.get(5)?,
    })
}

fn member(connection: &Connection, workspace_id: &str, user_id: &str) -> Result<Member, ApiError> {
    connection
        .prepare_cached(MEMBER_SQL)?
        .query_row(params![workspace_id, user_id], member_from_row)
        .optional()?
        .ok_or_else(|| ApiError::no_item(user_id))
}

/// Refuses to take the role from the workspace's only owner.
fn keep_an_owner(transaction: &Transaction<'_>, workspace_id: &str, member: &Member) -> Result<(), ApiError> {
    let owners: i64 = transaction.query_row(
        "SELECT COUNT(*) FROM membership WHERE workspace_id = ?1 AND role = 'owner'",
        [workspace_id],
        |row| row.get(0),
    )?;
    if member.role == Role::Owner && owners <= 1 {
        return Err(ApiError::invalid("A workspace keeps at least one owner. Make somebody else an owner first."));
    }
    Ok(())
}

/// Ends the invites a member made that their role no longer lets them make, so somebody who lost it
/// can't come back through a link they kept.
fn revoke_invites_beyond(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    user_id: &str,
    role: Role,
) -> Result<(), ApiError> {
    transaction.execute(
        "DELETE FROM invite WHERE workspace_id = ?1 AND created_by = ?2 AND (?3 OR (?4 AND role IN ('admin', 'owner')))",
        params![workspace_id, user_id, role < Role::Admin, role < Role::Owner],
    )?;
    Ok(())
}

/// Takes the invite out: whoever deletes the row has it, so it works once.
fn use_invite(transaction: &Transaction<'_>, token: &str) -> Result<(String, Role), ApiError> {
    transaction
        .query_row(
            "DELETE FROM invite WHERE token_hash = ?1 AND expires_at > ?2 RETURNING workspace_id, role",
            params![token_hash(token), now_millis()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(invite_gone)
}

fn insert_session(transaction: &Transaction<'_>, session: &NewSession, user_id: &str) -> Result<(), ApiError> {
    let now = now_millis();
    transaction.execute("DELETE FROM session WHERE expires_at <= ?1", [now])?;
    transaction.execute(
        "INSERT INTO session (token_hash, user_id, created_at, expires_at, device_id, device_name)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            session.hash,
            user_id,
            now,
            now + SESSION_DAYS * DAY,
            session.device.as_ref().map(|_| new_id()),
            session.device
        ],
    )?;
    Ok(())
}

fn insert_workspace(transaction: &Transaction<'_>, id: &str, name: &str, owner: &str) -> Result<(), ApiError> {
    transaction
        .execute("INSERT INTO workspace (id, name, created_at) VALUES (?1, ?2, ?3)", params![id, name, now_millis()])?;
    insert_member(transaction, id, owner, Role::Owner)
}

fn insert_member(transaction: &Transaction<'_>, workspace_id: &str, user_id: &str, role: Role) -> Result<(), ApiError> {
    transaction.execute(
        "INSERT INTO membership (workspace_id, user_id, role, joined_at) VALUES (?1, ?2, ?3, ?4)",
        params![workspace_id, user_id, role, now_millis()],
    )?;
    Ok(())
}

fn insert_user(transaction: &Transaction<'_>, user: &NewUser, server_admin: bool) -> Result<String, ApiError> {
    let taken = |column: &str, value: &str| -> Result<bool, ApiError> {
        let sql = format!("SELECT EXISTS (SELECT 1 FROM user WHERE {column} = ?1)");
        Ok(transaction.query_row(&sql, [value], |row| row.get(0))?)
    };
    if taken("email", &user.email)? {
        return Err(ApiError::conflict("There is an account with that email already. Sign in instead."));
    }
    let handle = match &user.handle {
        Some(handle) if taken("handle", handle)? => {
            return Err(ApiError::conflict(format!("Somebody else has the handle '{handle}'.")));
        }
        Some(handle) => handle.clone(),
        None => {
            let base = suggested_handle(&user.name);
            let mut handle = base.clone();
            let mut next = 2;
            while taken("handle", &handle)? {
                handle = format!("{base}{next}");
                next += 1;
            }
            handle
        }
    };
    let id = new_id();
    transaction.execute(
        "INSERT INTO user (id, email, name, handle, password_hash, server_admin, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, user.email, user.name, handle, user.password_hash, server_admin, now_millis()],
    )?;
    Ok(id)
}

const MAX_NAME: usize = 100;
const MAX_HANDLE: usize = 32;

/// A name of a person or workspace: trimmed, something in it, on one line.
pub(crate) fn required_name(name: &str, what: &str) -> Result<String, ApiError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::invalid(format!("{what} can't be empty.")));
    }
    if name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        return Err(ApiError::invalid(format!("{what} is one line of at most {MAX_NAME} characters.")));
    }
    Ok(name.to_string())
}

/// An email as it's kept and compared: trimmed and in lower case.
pub(crate) fn normalized_email(email: &str) -> String {
    email.trim().to_lowercase()
}

pub(crate) fn checked_email(email: &str) -> Result<String, ApiError> {
    let email = normalized_email(email);
    let plausible = email.len() <= 254
        && !email.chars().any(|c| c.is_whitespace() || c.is_control())
        && email
            .split_once('@')
            .is_some_and(|(name, host)| !name.is_empty() && !host.is_empty() && !host.contains('@'));
    if plausible { Ok(email) } else { Err(ApiError::invalid("That doesn't look like an email address.")) }
}

pub(crate) fn checked_handle(handle: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(handle) = handle.map(str::trim).filter(|handle| !handle.is_empty()) else { return Ok(None) };
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || ".-_".contains(c);
    if handle.len() > MAX_HANDLE || !handle.chars().all(allowed) {
        return Err(ApiError::invalid(format!(
            "A handle has at most {MAX_HANDLE} lowercase letters, digits, dots, dashes or underscores."
        )));
    }
    Ok(Some(handle.to_string()))
}

/// "Ana Maria" -> `ana-maria`; `user` when the name has no letters a handle can have.
fn suggested_handle(name: &str) -> String {
    let words: Vec<String> = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    // Leaves room for a number when it's taken.
    let handle: String = words.join("-").chars().take(MAX_HANDLE - 8).collect();
    let handle = handle.trim_end_matches('-');
    if handle.is_empty() { "user".into() } else { handle.into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accounts() -> Accounts {
        Accounts::prepare(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn user(email: &str, name: &str) -> NewUser {
        NewUser { email: email.into(), name: name.into(), handle: None, password_hash: "hash".into() }
    }

    fn browser(session: &str) -> NewSession {
        NewSession { hash: session.into(), device: None }
    }

    #[test]
    fn a_devices_session_slides_and_shows_when_it_was_used() {
        let accounts = accounts();
        accounts
            .set_up(&user("a@x", "Ana"), "w", "Team", &NewSession { hash: "d".into(), device: Some("Mac".into()) })
            .unwrap();
        let device = accounts.devices("d").unwrap().remove(0);
        assert!(device.current && device.last_used == device.created_at && device.id != "d");
        // Used ten days ago.
        let used = now_millis() - 10 * DAY;
        accounts.lock().execute("UPDATE session SET expires_at = ?1", [used + SESSION_DAYS * DAY]).unwrap();
        assert_eq!(accounts.devices("d").unwrap()[0].last_used, used);
        assert!(accounts.use_session("d").unwrap().unwrap().1);
        assert!(accounts.devices("d").unwrap()[0].last_used > now_millis() - DAY);
    }

    #[test]
    fn a_replica_belongs_to_whoever_synced_it_first() {
        let accounts = accounts();
        let ana = accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("ana")).unwrap().user.id;
        accounts.create_workspace("ana", "w2", "Second").unwrap();
        accounts.create_invite("ana", "w", Role::Member, None, "for-bo").unwrap();
        let bo = accounts.join("for-bo", &user("b@x", "Bo"), &browser("bo")).unwrap().me.user.id;
        let device = "0123456789abcdef";
        for _ in 0..2 {
            accounts.claim_replica("w", device, &ana).unwrap();
            assert_eq!(accounts.claim_replica("w", device, &bo).unwrap_err().kind, "conflict");
        }
        accounts.claim_replica("w2", device, &bo).unwrap();
        accounts.claim_replica("w", "fedcba9876543210", &bo).unwrap();
        // It outlives the membership, or somebody else could take it over meanwhile.
        accounts.remove_member("ana", "w", &bo).unwrap();
        assert_eq!(accounts.claim_replica("w", "fedcba9876543210", &ana).unwrap_err().kind, "conflict");
        for wrong in ["", "0123456789ABCDEF", "0123456789abcde"] {
            assert_eq!(accounts.claim_replica("w", wrong, &ana).unwrap_err().kind, "bad_call");
        }
        accounts.delete_workspace("ana", "w").unwrap();
        let left: i64 = accounts.lock().query_row("SELECT COUNT(*) FROM replica", [], |row| row.get(0)).unwrap();
        assert_eq!(left, 1);
    }

    #[test]
    fn a_grant_narrows_and_never_widens() {
        let access = |role, grant| Access {
            user_id: String::new(),
            handle: String::new(),
            role,
            grants: HashMap::from([("p".to_string(), grant)]),
        };
        assert_eq!(access(Role::Member, ProjectRole::Viewer).role_in("p"), Some(Role::Viewer));
        assert_eq!(access(Role::Member, ProjectRole::None).role_in("p"), None);
        assert_eq!(access(Role::Member, ProjectRole::None).role_in("other"), Some(Role::Member));
        assert_eq!(access(Role::Viewer, ProjectRole::Member).role_in("p"), Some(Role::Viewer));
        assert_eq!(access(Role::Admin, ProjectRole::None).role_in("p"), Some(Role::Admin));
        assert!(access(Role::Admin, ProjectRole::None).hidden().is_empty());
        assert_eq!(access(Role::Viewer, ProjectRole::None).hidden(), Hidden::from(["p".to_string()]));
    }

    #[test]
    fn a_session_slides_and_then_ends() {
        let accounts = accounts();
        accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("session")).unwrap();
        let set_end = |end: i64| accounts.lock().execute("UPDATE session SET expires_at = ?1", [end]).unwrap();
        assert!(!accounts.use_session("session").unwrap().unwrap().1);
        set_end(now_millis() + DAY);
        assert!(accounts.use_session("session").unwrap().unwrap().1);
        let end: i64 = accounts.lock().query_row("SELECT expires_at FROM session", [], |row| row.get(0)).unwrap();
        assert!(end > now_millis() + 29 * DAY);
        set_end(now_millis() - 1);
        assert!(accounts.use_session("session").unwrap().is_none());
        assert_eq!(accounts.access("session", "w").unwrap_err().kind, "signed_out");
    }

    #[test]
    fn grants_from_before_they_outlived_a_membership_are_kept() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(MIGRATIONS[0]).unwrap();
        connection
            .execute_batch(
                "PRAGMA user_version = 1;
                 INSERT INTO user VALUES ('u', 'a@x', 'Ana', 'ana', 'hash', 0, 1);
                 INSERT INTO workspace VALUES ('w', 'Team', 1, 0);
                 INSERT INTO membership VALUES ('w', 'u', 'member', 1);
                 INSERT INTO project_grant VALUES ('w', 'u', 'p', 'none');",
            )
            .unwrap();
        let accounts = Accounts::prepare(connection).unwrap();
        let kept = || -> i64 {
            let sql = "SELECT COUNT(*) FROM project_grant WHERE project_id = 'p' AND role = 'none'";
            accounts.lock().query_row(sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(kept(), 1);
        accounts.lock().execute("DELETE FROM membership", []).unwrap();
        assert_eq!(kept(), 1);
        accounts.lock().execute("DELETE FROM user", []).unwrap();
        assert_eq!(kept(), 0);
    }

    #[test]
    fn an_expired_invite_does_not_work() {
        let accounts = accounts();
        accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("session")).unwrap();
        accounts.create_invite("session", "w", Role::Member, Some(1), "token").unwrap();
        assert_eq!(accounts.look_at_invite("token").unwrap().invited_by, "Ana");
        accounts.lock().execute("UPDATE invite SET expires_at = ?1", [now_millis()]).unwrap();
        assert!(accounts.invites("session", "w").unwrap().is_empty());
        assert_eq!(accounts.look_at_invite("token").unwrap_err().kind, "not_found");
        assert_eq!(accounts.join("token", &user("b@x", "Bo"), &browser("s2")).unwrap_err().kind, "not_found");
        assert_eq!(accounts.accept_invite("session", "token").unwrap_err().kind, "not_found");
    }

    #[test]
    fn losing_a_role_ends_the_invites_it_allowed() {
        let accounts = accounts();
        accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("ana")).unwrap();
        accounts.create_invite("ana", "w", Role::Owner, None, "for-bo").unwrap();
        let bo = accounts.join("for-bo", &user("b@x", "Bo"), &browser("bo")).unwrap().me.user;
        let invite = |role, token| accounts.create_invite("bo", "w", role, None, token).unwrap();
        invite(Role::Owner, "owner");
        invite(Role::Member, "member");
        accounts.set_member_role("ana", "w", &bo.id, Role::Admin).unwrap();
        assert!(accounts.look_at_invite("owner").is_err());
        assert!(accounts.look_at_invite("member").is_ok());
        accounts.remove_member("ana", "w", &bo.id).unwrap();
        assert!(accounts.look_at_invite("member").is_err());
    }

    #[test]
    fn revisions_grow_past_every_reserved_block() {
        let accounts = accounts();
        accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("s")).unwrap();
        let first = accounts.reserve_revisions("w").unwrap();
        let second = accounts.reserve_revisions("w").unwrap();
        assert!(second >= first + REVISION_BLOCK);
        assert!(second < (1 << 53) / 1000, "far from the end of JavaScript's safe integers");
    }

    #[test]
    fn a_password_changed_meanwhile_starts_no_session() {
        let accounts = accounts();
        let me = accounts.set_up(&user("a@x", "Ana"), "w", "Team", &browser("s")).unwrap();
        assert!(accounts.set_password(&me.user.id, Some("hash"), "new", None).unwrap());
        assert!(!accounts.set_password(&me.user.id, Some("hash"), "newer", None).unwrap());
        assert!(accounts.sign_in(&me.user.id, "hash", &browser("s2"), None).unwrap().is_none());
        assert!(accounts.use_session("s").unwrap().is_none());
        assert!(accounts.sign_in(&me.user.id, "new", &browser("s2"), None).unwrap().is_some());
    }

    #[test]
    fn handles_come_from_names_and_stay_unique() {
        assert_eq!(suggested_handle("Ana Maria"), "ana-maria");
        assert_eq!(suggested_handle("Иван"), "user");
        assert_eq!(suggested_handle(&"long ".repeat(20)).len(), 24);
        for wrong in ["Ana", "a b", "ä", &"x".repeat(33)] {
            assert!(checked_handle(Some(wrong)).is_err(), "{wrong}");
        }
        assert_eq!(checked_handle(Some(" ")).unwrap(), None);
        assert_eq!(checked_email(" Ana@Example.COM ").unwrap(), "ana@example.com");
        for wrong in ["", "ana", "@x", "a@", "a b@x", "a@b@c"] {
            assert!(checked_email(wrong).is_err(), "{wrong}");
        }
        assert!(required_name("  ", "Name").is_err() && required_name("a\nb", "Name").is_err());
    }
}
