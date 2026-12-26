//! What the desktop shell offers the front end about team servers: the `team_call` methods of
//! `docs/architecture/SYNC.md`, but for `host_*`, which start and stop a server and are the shell's own.
//! The shell keeps the list of workspaces and opens them; [`Shell`] is how this reaches it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use openboard_core::ProjectStore;
use openboard_core::sync::{Binding, RefusedChange};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::account::{self, Account, Joining, Me, SignedIn};
use crate::address::{InviteLink, Link, ServerAddress, encode};
use crate::engine::{Engine, Observer, TeamState};
use crate::error::{Error, Result};
use crate::replica::{Replica, ServerInfo, not_bound};
use crate::tokens::Tokens;
use crate::transport::Client;

/// For signing out when the app ends. A session that stays ends by itself in 30 days.
const GOODBYE: Duration = Duration::from_secs(3);

/// A workspace on this device: its id in the shell's list and its store file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub id: String,
    pub path: PathBuf,
}

/// A place whose store isn't there yet.
pub type NewPlace = Place;

/// The workspace that is open.
#[derive(Clone)]
pub struct Open {
    pub place: Place,
    pub store: Arc<ProjectStore>,
}

/// The desktop shell, as this needs it. Its methods may call [`Hub::opened`] and [`Hub::closed`]; those of
/// [`Observer`] may not, because they run on the thread that these wait for; they may ask for
/// [`Hub::state`].
pub trait Shell: Observer {
    /// Every workspace on this device.
    fn places(&self) -> Result<Vec<Place>>;
    /// A place for a workspace that is about to be joined, not listed yet.
    fn new_place(&self) -> Result<NewPlace>;
    /// Lists the joined workspace, whose store is bound by now, and opens it. Answers it as
    /// `workspace_list` has it: `hosted` when `account.server` is the server in this app.
    fn joined(&self, place: &Place, account: &Account) -> Result<Value>;
    /// The open local workspace is on a server from now on. Answers it as above.
    fn shared(&self, id: &str, account: &Account) -> Result<Value>;
    /// The open workspace is an ordinary local one again, under the same id (`keep`), or it goes from the
    /// list with its files, and none is open until the page opens one.
    fn left(&self, id: &str, keep: bool) -> Result<()>;
    /// What `Observer::account`, `joined` or `shared` said last about a workspace.
    fn known_account(&self, id: &str) -> Option<Account>;
    /// The address teammates reach the open workspace's server at, when this app hosts it. It joined that
    /// server at a loopback address, which would mean nothing to them.
    fn hosted_address(&self) -> Option<String>;
}

/// Everything about team servers in the running app.
pub struct Hub {
    shell: Arc<dyn Shell>,
    open: Mutex<Option<Running>>,
    /// Sign-ins that no workspace uses yet.
    visits: Mutex<HashMap<String, Visit>>,
}

struct Running {
    open: Open,
    /// None for a local workspace.
    engine: Option<Engine>,
}

#[derive(Clone)]
struct Visit {
    signed_in: SignedIn,
    /// A workspace has the token now, so the session outlives the visit.
    used: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Hub {
    pub fn new(shell: Arc<dyn Shell>) -> Self {
        Self { shell, open: Mutex::default(), visits: Mutex::default() }
    }

    /// Call it when a workspace was opened, in place of the one before. Starts syncing when it's on a
    /// server.
    pub fn opened(&self, open: Open) -> Result<()> {
        self.closed();
        let engine = self.engine(&open)?;
        // Another thread may have opened one meanwhile. Its engine ends without the lock, as in `closed`: it
        // may be telling the shell something, and the shell may ask for the state.
        let before = lock(&self.open).replace(Running { open, engine });
        drop(before);
        Ok(())
    }

    fn engine(&self, open: &Open) -> Result<Option<Engine>> {
        if open.store.sync_binding()?.is_none() {
            return Ok(None);
        }
        let observer: Arc<dyn Observer> = Arc::new(Heard(self.shell.clone()));
        Engine::start(&open.place.path, &open.place.id, observer).map(Some)
    }

    /// Stops syncing. The workspace's file is free when this returns.
    pub fn closed(&self) {
        let before = lock(&self.open).take();
        drop(before);
    }

    fn is_open(&self, id: &str) -> bool {
        lock(&self.open).as_ref().is_some_and(|running| running.open.place.id == id)
    }

    /// For the end of the app: stops syncing, and signs out what no workspace uses. A server that doesn't
    /// answer holds it up for a few seconds only.
    pub fn stop(&self) {
        self.closed();
        let visits: Vec<Visit> = lock(&self.visits).drain().map(|(_, visit)| visit).collect();
        std::thread::scope(|scope| {
            for visit in visits.iter().filter(|visit| !visit.used) {
                scope.spawn(|| account::sign_out(&visit.signed_in.client.within(GOODBYE)));
            }
        });
    }

    /// The state of the open workspace, or none for a local one.
    pub fn state(&self) -> Option<TeamState> {
        lock(&self.open).as_ref()?.engine.as_ref().map(Engine::state)
    }

    /// Whether the open workspace is on a server.
    pub fn on_team(&self) -> bool {
        self.bound().is_ok()
    }

    fn current(&self) -> Result<Open> {
        let open = lock(&self.open).as_ref().map(|running| running.open.clone());
        open.ok_or_else(|| Error::invalid("No workspace is open."))
    }

    fn bound(&self) -> Result<(Open, Binding)> {
        let open = self.current()?;
        let binding = open.store.sync_binding()?.ok_or_else(not_bound)?;
        Ok((open, binding))
    }

    /// The server of the open workspace, asked as its user.
    fn team(&self) -> Result<Team> {
        let (open, binding) = self.bound()?;
        let replica = Replica::new(open.store.clone(), &open.place.path)?;
        Ok(Team { path: format!("/api/v1/workspaces/{}", encode(&binding.workspace)), replica, open, binding })
    }

    fn wake(&self) {
        if let Some(engine) = lock(&self.open).as_ref().and_then(|running| running.engine.as_ref()) {
            engine.wake();
        }
    }

    // Before a workspace is joined

    pub fn look(&self, link: &str) -> Result<Value> {
        let (server, token) = match Link::parse(link)? {
            Link::Server(server) => (server, None),
            Link::Invite(InviteLink { server, token }) => (server, Some(token)),
        };
        let client = Client::new(server)?;
        let info = ServerInfo::of(&client)?;
        let invite = match token {
            Some(token) => {
                let mut offer: Value = client.post("/api/v1/invites/look", &json!({ "token": token }))?;
                offer["token"] = json!(token);
                offer
            }
            None => Value::Null,
        };
        Ok(json!({
            "server": client.address().url(),
            "cert": client.address().cert().map(|cert| format!("sha256:{cert}")),
            "setup_needed": info.setup_needed,
            "invite": invite,
        }))
    }

    fn visit(&self, signed_in: SignedIn) -> Value {
        let id = uuid::Uuid::new_v4().to_string();
        let visit = Visit { signed_in, used: false };
        let answer = visit.to_json(&id);
        lock(&self.visits).insert(id, visit);
        answer
    }

    fn visited(&self, id: &str) -> Result<Visit> {
        let visit = lock(&self.visits).get(id).cloned();
        visit.ok_or_else(|| Error::new("signed_out", "That sign-in is over. Sign in to the server again."))
    }

    fn accept_invite(&self, id: &str, invite: &str) -> Result<Value> {
        let mut visit = self.visited(id)?;
        visit.signed_in.accept_invite(invite)?;
        let answer = visit.to_json(id);
        lock(&self.visits).insert(id.into(), visit);
        Ok(answer)
    }

    fn leave_visit(&self, id: &str) -> Result<()> {
        let visit = lock(&self.visits).remove(id);
        match visit {
            Some(visit) if !visit.used => account::sign_out(&visit.signed_in.client),
            _ => Ok(()),
        }
    }

    fn use_visit(&self, id: &str) {
        if let Some(visit) = lock(&self.visits).get_mut(id) {
            visit.used = true;
        }
    }

    // Joining, sharing, leaving

    fn join(&self, visit_id: &str, workspace: &str) -> Result<Value> {
        let mut signed_in = self.visited(visit_id)?.signed_in;
        // It may be a while since they signed in.
        signed_in.me = signed_in.client.get("/api/v1/me")?;
        let answer = self.join_as(&signed_in, workspace)?;
        self.use_visit(visit_id);
        Ok(answer)
    }

    /// Sets up the server that this app has just started, and joins its first workspace: `host_start`,
    /// once the server listens. `server` is its loopback address with the certificate pinned. With `share`
    /// the open local workspace moves there, in place of a new one.
    pub fn host(
        &self,
        server: ServerAddress,
        code: &str,
        account: &Joining,
        workspace: &str,
        share: bool,
    ) -> Result<Value> {
        let open = if share { Some(self.current()?) } else { None };
        if let Some(open) = &open {
            account::check_local(&open.store)?;
        }
        let signed_in = SignedIn::with_setup(&Client::new(server)?, code, account, workspace)?;
        let made = signed_in.me.workspaces.first();
        let made = made.ok_or_else(|| Error::new("internal", "The new server has no workspace."))?;
        // When it comes to nothing, nobody has the token.
        let unused = |_: &Error| drop(account::sign_out(&signed_in.client));
        match open {
            Some(open) => {
                let shared = account::share_into(&signed_in, made, &open.store, &open.place.path);
                self.now_shared(open, &shared.inspect_err(unused)?)
            }
            None => self.join_as(&signed_in, &made.id).inspect_err(unused),
        }
    }

    fn join_as(&self, signed_in: &SignedIn, workspace: &str) -> Result<Value> {
        let user = &signed_in.me.user.id;
        for place in self.shell.places()? {
            if binding_of(&place).is_some_and(|known| known.workspace == workspace && known.user == *user) {
                return Err(Error::new("conflict", "This workspace is on this computer already. Open it instead."));
            }
        }
        let place = self.shell.new_place()?;
        let store = open_store(&place.path)?;
        let joining = signed_in.join(workspace, &store, &place.path);
        // The shell opens it itself.
        drop(store);
        let joined = joining.and_then(|account| {
            self.shell
                .joined(&place, &account)
                .inspect_err(|_| drop(Tokens::for_store(&place.path).delete(workspace, user)))
        });
        if joined.is_err() {
            for end in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{end}", place.path.display()));
            }
        }
        joined
    }

    fn share(&self, visit_id: &str, name: &str) -> Result<Value> {
        let visit = self.visited(visit_id)?;
        let open = self.current()?;
        let account = account::share(&visit.signed_in, name, &open.store, &open.place.path)?;
        self.use_visit(visit_id);
        self.now_shared(open, &account)
    }

    fn now_shared(&self, open: Open, account: &Account) -> Result<Value> {
        let answer = self.shell.shared(&open.place.id, account)?;
        // Unless the user went to another one meanwhile. This one starts syncing when it's opened again.
        if self.is_open(&open.place.id) {
            self.opened(open)?;
        }
        Ok(answer)
    }

    fn leave(&self, keep: bool, leave_team: bool) -> Result<()> {
        let (open, binding) = self.bound()?;
        // So that nothing else syncs meanwhile.
        let id = open.place.id.clone();
        let running = |running: &mut Running| if running.open.place.id == id { running.engine.take() } else { None };
        // Not in the condition of an `if`: the lock would last until the engine has ended.
        let engine = lock(&self.open).as_mut().and_then(running);
        drop(engine);
        let leaving = self.leave_server(&open, &binding, keep, leave_team);
        // That may have taken a minute, and the user may have opened another workspace.
        if let Err(error) = leaving {
            if self.is_open(&id) {
                self.opened(open)?;
            }
            return Err(error);
        }
        // Its files may go now, so nothing here holds the store any more.
        drop(open);
        let before = lock(&self.open).take_if(|running| running.open.place.id == id);
        drop(before);
        self.shell.left(&id, keep)
    }

    fn leave_server(&self, open: &Open, binding: &Binding, keep: bool, leave_team: bool) -> Result<()> {
        let replica = Replica::new(open.store.clone(), &open.place.path);
        if let Ok(replica) = &replica {
            // If it can. What it can't send stays in the local workspace.
            let _ = replica.sync(&mut |_| {});
        }
        if leave_team {
            let member = format!("/api/v1/workspaces/{}/members/{}", encode(&binding.workspace), encode(&binding.user));
            let client = replica.as_ref().map_err(Clone::clone)?.client();
            match client.delete::<Value>(&member) {
                Ok(_) => {}
                Err(error) if error.is("not_found") => {}
                Err(error) => return Err(error),
            }
        }
        if keep {
            open.store.sync_unbind()?;
        }
        let tokens = Tokens::for_store(&open.place.path);
        let token = tokens.get(&binding.workspace, &binding.user).unwrap_or_default();
        // One that stays behind is of no use to anybody: the session ends here, or in 30 days.
        let _ = tokens.delete(&binding.workspace, &binding.user);
        if let (Ok(replica), Some(token)) = (replica, token)
            && !self.uses(&token, &open.place.id)
        {
            let _ = account::sign_out(replica.client());
            // The sign-in that led to the workspace is over with it.
            lock(&self.visits).retain(|_, visit| visit.signed_in.token != token);
        }
        Ok(())
    }

    /// Whether another workspace on this device has this token, or a visit that led to none yet.
    fn uses(&self, token: &str, but: &str) -> bool {
        let visits = lock(&self.visits).values().any(|visit| !visit.used && visit.signed_in.token == token);
        let places = self.shell.places().unwrap_or_default();
        visits
            || places.iter().filter(|place| place.id != but).any(|place| {
                binding_of(place).is_some_and(|binding| {
                    let known = Tokens::for_store(&place.path).get(&binding.workspace, &binding.user);
                    known.is_ok_and(|known| known.as_deref() == Some(token))
                })
            })
    }

    fn sign_in_again(&self, password: &str) -> Result<()> {
        let (open, binding) = self.bound()?;
        let known = self.shell.known_account(&open.place.id);
        let email = known
            .map(|account| account.user.email)
            .ok_or_else(|| Error::invalid("This workspace doesn't know your email yet. Leave it and join it again."))?;
        let server = Client::new(ServerAddress::from_binding(&binding.server)?)?;
        let signed_in = SignedIn::with_password(&server, &email, password)?;
        if signed_in.me.user.id != binding.user {
            let _ = account::sign_out(&signed_in.client);
            return Err(Error::new("forbidden", "Only the account that joined this workspace can sign in to it here."));
        }
        Tokens::for_store(&open.place.path).set(&binding.workspace, &binding.user, &signed_in.token)?;
        self.wake();
        // The user's other workspaces on this server lost the same session.
        for place in self.shell.places()?.iter().filter(|place| place.id != open.place.id) {
            if let Some(other) = binding_of(place)
                && (&other.server, &other.user) == (&binding.server, &binding.user)
            {
                Tokens::for_store(&place.path).set(&other.workspace, &other.user, &signed_in.token)?;
            }
        }
        Ok(())
    }

    // The open workspace

    /// The user's account, once the shell knows what is new in it about the open workspace.
    fn me(&self, team: &Team, me: Value) -> Result<Value> {
        let known: Me = serde_json::from_value(me.clone())
            .map_err(|_| Error::offline("The server's answer isn't one of this version."))?;
        if known.user.id != team.binding.user {
            return Err(Error::signed_out());
        }
        let account = Account::of(team.client().address(), known, &team.binding.workspace);
        let account = account.ok_or_else(|| Error::new("not_found", "You aren't in this workspace any more."))?;
        if self.shell.known_account(&team.open.place.id).as_ref() != Some(&account) {
            self.shell.account(&team.open.place.id, &account);
        }
        Ok(me)
    }

    fn create_invite(&self, body: &Value) -> Result<Value> {
        let team = self.team()?;
        #[derive(Deserialize)]
        struct Made {
            invite: Value,
            token: String,
        }
        let Made { invite, token } = team.client().post(&format!("{}/invites", team.path), body)?;
        let mut server = team.client().address().clone();
        if let Some(reachable) = self.shell.hosted_address() {
            server = ServerAddress::parse(&reachable)?.pinned(server.cert())?;
        }
        Ok(json!({ "invite": invite, "link": InviteLink { server, token }.link() }))
    }

    /// Hands an item back from the agent shown as holding it, which the store of a team workspace can't do
    /// by itself: the shell answers `store_call` of `release_task` with this when
    /// [`on_team`](Self::on_team). Answers the item.
    pub fn release_task(&self, id: &str, agent: Option<&str>) -> Result<Value> {
        let team = self.team()?;
        team.client().post::<Value>(&team.replica.task_path(id, "release"), &json!({ "agent": agent }))?;
        team.replica.sync(&mut |_| {})?;
        let task = team.open.store.task(id.into())?;
        serde_json::to_value(task).map_err(|error| Error::new("internal", error.to_string()))
    }
}

struct Team {
    open: Open,
    binding: Binding,
    replica: Replica,
    /// Of requests about the workspace.
    path: String,
}

impl Team {
    fn client(&self) -> &Client {
        self.replica.client()
    }
}

impl Visit {
    fn to_json(&self, id: &str) -> Value {
        let me = &self.signed_in.me;
        json!({
            "visit": id,
            "server": self.signed_in.client.address().url(),
            "user": me.user,
            "workspaces": me.workspaces,
            "can_create": me.user.server_admin,
            "workspace_id": self.signed_in.workspace_id,
        })
    }
}

/// The shell as the engine sees it.
struct Heard(Arc<dyn Shell>);

impl Observer for Heard {
    fn state(&self, state: &TeamState) {
        self.0.state(state);
    }

    fn account(&self, workspace: &str, account: &Account) {
        self.0.account(workspace, account);
    }

    fn log(&self, line: &str) {
        self.0.log(line);
    }
}

fn open_store(path: &Path) -> Result<Arc<ProjectStore>> {
    let path = path.to_str().ok_or_else(|| Error::invalid("The workspace's path isn't UTF-8."))?;
    Ok(ProjectStore::open(path.to_string())?)
}

/// Where a workspace on this device belongs. None for a local one, and for one that can't be opened.
fn binding_of(place: &Place) -> Option<Binding> {
    if !place.path.is_file() {
        return None;
    }
    open_store(&place.path).ok()?.sync_binding().ok()?
}

/// Refused changes in words: the project's and the item's names, and what was set as the app shows it.
fn refused(store: &ProjectStore) -> Result<Value> {
    let projects = store.projects(true)?;
    let describe = |change: RefusedChange| -> Result<Value> {
        let project = projects.iter().find(|project| project.id == change.project_id);
        let task = if change.entity == "task" { store.task(change.entity_id.clone())? } else { None };
        let item = match (project, task) {
            (Some(project), Some(task)) => format!("{}-{}", project.key, task.number),
            _ => match change.entity.as_str() {
                "task" => "Work item",
                "project" => "Project",
                "lane" => "Lane",
                "label" => "Label",
                "cycle" => "Cycle",
                "module" => "Module",
                "pin" => "Pin",
                _ => "Link",
            }
            .to_string(),
        };
        let field = match (change.op.as_str(), change.field.as_str()) {
            ("create", _) => "Created".to_string(),
            ("delete", _) => "Deleted".to_string(),
            ("archive", _) => "Archived".to_string(),
            ("restore", _) => "Restored".to_string(),
            ("order", _) => "Order".to_string(),
            (_, field) => {
                let words = field.trim_end_matches("_ids").trim_end_matches("_id").replace('_', " ");
                let mut letters = words.chars();
                letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
            }
        };
        let value = match change.op.as_str() {
            "set" => named(store, &change)?,
            // The row or the order as data says nothing to a person; the title does.
            _ => String::new(),
        };
        Ok(json!({
            "id": change.id, "at": change.at, "reason": change.reason,
            "project": project.map(|project| project.name.as_str()).unwrap_or_default(),
            "item": item, "title": change.title, "field": field, "value": value,
        }))
    };
    let described: Result<Vec<Value>> = store.sync_refused()?.into_iter().map(describe).collect();
    described.map(Value::Array)
}

/// The value of a change, with names in place of ids. What is gone has none.
fn named(store: &ProjectStore, change: &RefusedChange) -> Result<String> {
    let project = || change.project_id.clone();
    let names: Vec<(String, String)> = match change.field.as_str() {
        "lane_id" => store.lanes(project())?.into_iter().map(|lane| (lane.id, lane.name)).collect(),
        "module_id" => store.modules(project())?.into_iter().map(|module| (module.id, module.name)).collect(),
        "cycle_id" => store.cycles(project())?.into_iter().map(|cycle| (cycle.id, cycle.name)).collect(),
        "label_ids" => store.labels(project())?.into_iter().map(|label| (label.id, label.name)).collect(),
        _ => return Ok(change.value.clone()),
    };
    let ids: Vec<String> = serde_json::from_str(&change.value).unwrap_or_else(|_| vec![change.value.clone()]);
    let known = |id: &String| names.iter().find(|(known, _)| known == id).map(|(_, name)| name.clone());
    Ok(ids.iter().filter_map(known).collect::<Vec<_>>().join(", "))
}

fn arguments<T: DeserializeOwned>(args: &Value) -> Result<T> {
    let args = if args.is_null() { json!({}) } else { args.clone() };
    // serde's own words would repeat a password that has the wrong type.
    serde_json::from_value(args).map_err(|_| Error::new("bad_call", "An argument is missing or malformed."))
}

/// Runs one `team_call` method. Answers `{"ok": …}` or `{"error": {"kind", "message"}}`, as the store's
/// bridge does. Blocks for as long as the server takes.
pub fn team_call(hub: &Hub, method: &str, args: &Value) -> Value {
    match dispatch(hub, method, args) {
        Ok(value) => json!({ "ok": value }),
        Err(error) => error.to_json(),
    }
}

#[derive(Deserialize)]
struct Server {
    server: String,
    #[serde(default)]
    cert: Option<String>,
}

impl Server {
    fn client(args: &Value) -> Result<Client> {
        let Self { server, cert } = arguments(args)?;
        let client = Client::new(ServerAddress::parse(&server)?.pinned(cert.as_deref())?)?;
        ServerInfo::of(&client)?;
        Ok(client)
    }
}

fn dispatch(hub: &Hub, method: &str, args: &Value) -> Result<Value> {
    let text = |key: &str| -> Result<String> {
        let found = args.get(key).and_then(Value::as_str).map(str::to_string);
        found.ok_or_else(|| Error::new("bad_call", format!("Argument '{key}' is missing or malformed.")))
    };
    let flag = |key: &str| args.get(key).and_then(Value::as_bool).unwrap_or(false);
    let done = |()| Value::Null;
    match method {
        "look" => hub.look(&text("link")?),
        "sign_in" => {
            let client = Server::client(args)?;
            SignedIn::with_password(&client, &text("email")?, &text("password")?).map(|visit| hub.visit(visit))
        }
        "sign_up" => {
            let client = Server::client(args)?;
            SignedIn::with_invite(&client, &text("invite")?, &arguments(args)?).map(|visit| hub.visit(visit))
        }
        "set_up" => {
            let client = Server::client(args)?;
            SignedIn::with_setup(&client, &text("code")?, &arguments(args)?, &text("workspace")?)
                .map(|visit| hub.visit(visit))
        }
        "accept_invite" => hub.accept_invite(&text("visit")?, &text("invite")?),
        "join" => hub.join(&text("visit")?, &text("workspace_id")?),
        "share" => hub.share(&text("visit")?, &text("name")?),
        "leave_visit" => hub.leave_visit(&text("visit")?).map(done),
        "sign_in_again" => hub.sign_in_again(&text("password")?).map(done),
        "leave" => {
            // Whether the files stay is nothing to guess.
            let keep = args.get("keep").and_then(Value::as_bool);
            let keep = keep.ok_or_else(|| Error::new("bad_call", "Argument 'keep' is missing or malformed."))?;
            hub.leave(keep, flag("leave_team")).map(done)
        }
        "sync_now" => {
            hub.bound()?;
            hub.wake();
            Ok(Value::Null)
        }
        "refused" => refused(&hub.current()?.store),
        "clear_refused" => {
            #[derive(Deserialize)]
            struct Ids {
                ids: Vec<i64>,
            }
            let Ids { ids } = arguments(args)?;
            hub.current()?.store.sync_clear_refused(&ids)?;
            Ok(Value::Null)
        }
        "release_task" => hub.release_task(&text("id")?, args.get("agent").and_then(Value::as_str)),
        "create_invite" => hub.create_invite(args),
        _ => on_server(hub, method, args, &text),
    }
}

/// The requests of SERVER-API.md about the open workspace and its user, passed on as they are.
fn on_server(hub: &Hub, method: &str, args: &Value, text: &dyn Fn(&str) -> Result<String>) -> Result<Value> {
    const KNOWN: [&str; 14] = [
        "me",
        "rename",
        "change_password",
        "devices",
        "end_device",
        "rename_workspace",
        "members",
        "set_role",
        "remove_member",
        "grants",
        "set_grant",
        "invites",
        "revoke_invite",
        "team_state",
    ];
    if !KNOWN.contains(&method) {
        return Err(Error::new("bad_call", format!("Unknown team method '{method}'.")));
    }
    if method == "team_state" {
        return Ok(json!(hub.state()));
    }
    let team = hub.team()?;
    let (client, workspace) = (team.client(), team.path.as_str());
    let part = |key: &str| text(key).map(|text| encode(&text));
    let null = |_: Value| Value::Null;
    match method {
        "me" => hub.me(&team, client.get("/api/v1/me")?),
        "rename" => hub.me(&team, client.patch("/api/v1/me", &json!({ "name": text("name")? }))?),
        "change_password" => {
            let body = json!({ "current": text("current")?, "password": text("password")? });
            client.post("/api/v1/me/password", &body)
        }
        "devices" => client.get("/api/v1/me/devices"),
        "end_device" => client.delete(&format!("/api/v1/me/devices/{}", part("id")?)),
        "rename_workspace" => {
            client.patch::<Value>(workspace, &json!({ "name": text("name")? }))?;
            hub.me(&team, client.get("/api/v1/me")?).map(null)
        }
        "members" => client.get(&format!("{workspace}/members")),
        "set_role" => {
            client.patch(&format!("{workspace}/members/{}", part("user_id")?), &json!({ "role": text("role")? }))
        }
        "remove_member" => {
            let answer = client.delete(&format!("{workspace}/members/{}", part("user_id")?));
            if text("user_id")? == team.binding.user {
                hub.wake();
            }
            answer
        }
        "grants" => client.get(&format!("{workspace}/grants")),
        "set_grant" => {
            // Not left out: a missing role would take the grant away.
            let role = args.get("role").ok_or_else(|| Error::new("bad_call", "Argument 'role' is missing."))?;
            let path = format!("{workspace}/grants/{}/{}", part("user_id")?, part("project_id")?);
            client.put(&path, &json!({ "role": role }))
        }
        "invites" => client.get(&format!("{workspace}/invites")),
        _ => client.delete(&format!("{workspace}/invites/{}", part("id")?)),
    }
}
