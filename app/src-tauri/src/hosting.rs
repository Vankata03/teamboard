//! The team server inside this app (docs/architecture/SYNC.md, "Embedded server"): `host_start`,
//! `host_status` and `host_set`. Its data is in `Server/` beside `workspaces.json`, laid out as the Docker
//! image's, and how it runs in `hosting.json`. It serves TLS only, with a certificate of its own, while the
//! app is open. This app's workspaces on it are replicas like everybody else's, over the loopback address.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use openboard_server::{Config, Server};
use openboard_sync::{Error, Hub, Joining, Observer, ServerAddress, team_call};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::async_runtime::JoinHandle;
use tokio::sync::oneshot;

use crate::awake::Awake;
use crate::desk::{Desk, addresses_of, own_url};
use crate::testing;
use crate::workspaces::write_whole;

const DEFAULT_PORT: u16 = 7443;
/// The server gives requests 10 seconds to finish, and then lets its folder go.
const STOP_WITHIN: Duration = Duration::from_secs(12);
/// On app start, how long to wait before each try: another copy of the app may still be closing.
const TRIES: [Duration; 6] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(30),
];

/// `hosting.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Settings {
    port: u16,
    /// Runs while the app is open.
    on: bool,
    #[serde(default)]
    keep_awake: bool,
    /// `sha256:<hex>` of its certificate, which isn't secret.
    #[serde(default)]
    cert: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { port: DEFAULT_PORT, on: false, keep_awake: false, cert: None }
    }
}

pub struct Hosting {
    desk: Arc<Desk>,
    hub: Arc<Hub>,
    /// Held while the server is made, started or stopped.
    changing: Mutex<()>,
    now: Mutex<Now>,
}

#[derive(Default)]
struct Now {
    settings: Settings,
    running: Option<Running>,
    /// Why it isn't running, or what about it doesn't work.
    error: Option<String>,
    awake: Option<Awake>,
    /// The app is ending: nothing starts any more.
    ended: bool,
}

struct Running {
    stop: oneshot::Sender<()>,
    served: JoinHandle<()>,
}

/// `Host` of the contract.
#[derive(Serialize)]
struct Status {
    made: bool,
    running: bool,
    port: u16,
    addresses: Vec<String>,
    error: Option<String>,
    keep_awake: bool,
    server: String,
    cert: Option<String>,
}

#[derive(Deserialize)]
struct Start {
    workspace: String,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    share: bool,
}

#[derive(Deserialize)]
struct Change {
    #[serde(default)]
    running: Option<bool>,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    keep_awake: Option<bool>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn broken(message: impl Into<String>) -> Error {
    Error::new("app", message.into())
}

fn arguments<T: serde::de::DeserializeOwned>(args: &Value) -> openboard_sync::Result<T> {
    // serde's own words would repeat a password that has the wrong type.
    serde_json::from_value(args.clone()).map_err(|_| Error::new("bad_call", "An argument is missing or malformed."))
}

fn checked_port(port: u16) -> openboard_sync::Result<u16> {
    if port < 1024 {
        return Err(Error::invalid("The port is a number from 1024 to 65535."));
    }
    Ok(port)
}

impl Hosting {
    pub fn new(desk: Arc<Desk>, hub: Arc<Hub>) -> Self {
        let hosting = Self { desk, hub, changing: Mutex::default(), now: Mutex::default() };
        if !hosting.desk.is_pinned() {
            hosting.read();
        }
        hosting
    }

    fn data(&self) -> PathBuf {
        self.desk.folder.join("Server")
    }

    fn settings_file(&self) -> PathBuf {
        self.desk.folder.join("hosting.json")
    }

    /// In the data folder while its first workspace isn't there yet. A folder with it holds nothing that
    /// anybody could have used.
    fn unfinished(&self) -> PathBuf {
        self.data().join("unfinished")
    }

    /// There is a server on this computer. Also one whose folder was put here from another computer.
    fn made(&self) -> bool {
        !self.desk.is_pinned() && self.data().join("server.sqlite").exists() && !self.unfinished().exists()
    }

    fn read(&self) {
        let mut now = lock(&self.now);
        match std::fs::read_to_string(self.settings_file()) {
            Ok(text) => match serde_json::from_str(&text) {
                Ok(settings) => now.settings = settings,
                Err(error) => now.error = Some(format!("hosting.json can't be read: {error}")),
            },
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => now.error = Some(format!("hosting.json can't be read: {error}")),
        }
        // The app ended after the workspace was there and before that was noted.
        let address = |settings: &Settings| pinned(settings.port, settings.cert.as_deref()?).ok();
        if self.unfinished().exists() && address(&now.settings).is_some_and(|address| self.desk.uses(&address)) {
            let _ = std::fs::remove_file(self.unfinished());
        }
        if self.made() {
            self.desk.set_own(now.settings.port, now.settings.cert.clone());
        }
    }

    /// The server's own store of a workspace: whether that is on this server.
    fn has(&self, workspace: &str) -> bool {
        self.data().join("workspaces").join(workspace).join("OpenBoard.sqlite").is_file()
    }

    /// Brings this app's workspaces to where the server is now. It serves teammates also when one can't follow.
    fn bring(&self, address: &ServerAddress) {
        if let Err(error) = self.desk.follow_server(address, |workspace| self.has(workspace)) {
            self.desk.log(&format!("host: a workspace didn't follow the server: {error}"));
            lock(&self.now).error = Some(format!(
                "The server runs, but a workspace on this computer can't reach it. Turn the server off and on \
                 to try again. {error}"
            ));
        }
    }

    fn save(&self, settings: &Settings) -> openboard_sync::Result<()> {
        let failed = |error: std::io::Error| broken(format!("Can't write hosting.json: {error}"));
        let text = serde_json::to_string_pretty(settings).map_err(|error| broken(error.to_string()))?;
        write_whole(&self.settings_file(), &text).map_err(failed)?;
        lock(&self.now).settings = settings.clone();
        Ok(())
    }

    /// The `host_*` methods of `team_call`, answered as the others are. Blocks.
    pub fn call(&self, method: &str, args: &Value) -> Value {
        let answer = match method {
            _ if self.desk.is_pinned() => {
                Err(Error::invalid("This window is pinned to one store (OPENBOARD_STORE), so it can't host."))
            }
            "host_start" => self.make(args),
            "host_status" => Ok(json!(self.status())),
            "host_set" => arguments(args).and_then(|change| self.set(&change)),
            _ => Err(Error::new("bad_call", format!("Unknown team method '{method}'."))),
        };
        match answer {
            Ok(value) => json!({ "ok": value }),
            Err(error) => error.to_json(),
        }
    }

    fn status(&self) -> Status {
        let made = self.made();
        let now = lock(&self.now);
        let Settings { port, keep_awake, ref cert, .. } = now.settings;
        Status {
            made,
            running: made && now.running.is_some(),
            port,
            addresses: if made { addresses_of(port) } else { Vec::new() },
            error: now.error.clone(),
            keep_awake,
            server: if made { own_url(port) } else { String::new() },
            cert: cert.clone().filter(|_| made),
        }
    }

    // MARK: Making it

    /// `host_start`: a new server with its owner and first workspace. When any of it fails, there is no
    /// server again, and the user can try again.
    fn make(&self, args: &Value) -> openboard_sync::Result<Value> {
        let owner: Joining = arguments(args)?;
        let Start { workspace, port, share } = arguments(args)?;
        let port = checked_port(port.unwrap_or(DEFAULT_PORT))?;
        let _turn = lock(&self.changing);
        if self.made() {
            return Err(Error::new("conflict", "This app hosts a server already."));
        }
        let data = self.data();
        self.clear_unfinished().map_err(|error| broken(format!("Can't use the folder {}: {error}", data.display())))?;
        private_folder(&data)
            .and_then(|()| std::fs::write(self.unfinished(), "This server was never finished.\n"))
            .map_err(|error| broken(format!("Can't use the folder {}: {error}", data.display())))?;
        // Known only here, for the request below: nobody else on the network can set the server up.
        let code = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let launched = self.launch(port, Some(code.clone()));
        let address = launched.as_ref().ok().cloned();
        let made = launched.and_then(|address| {
            // Before the workspace is on the list, which says by this that it's hosted here.
            let cert = cert_of(&address);
            self.desk.set_own(port, cert.clone());
            self.save(&Settings { port, on: true, keep_awake: false, cert })?;
            self.hub.host(address, &code, &owner, &workspace, share)
        });
        // Once a workspace here is on this server, it has to stay, whatever else went wrong.
        if made.is_err() && !address.is_some_and(|address| self.desk.uses(&address)) {
            self.halt();
            self.desk.forget_own();
            let _ = std::fs::remove_file(self.settings_file());
            lock(&self.now).settings = Settings::default();
            if let Err(error) = self.clear_unfinished() {
                self.desk.log(&format!("host: the unfinished server stays until the next try: {error}"));
            }
            return made;
        }
        let _ = std::fs::remove_file(self.unfinished());
        made
    }

    /// Deletes what a try that failed left. Anything without its mark stays.
    fn clear_unfinished(&self) -> std::io::Result<()> {
        let start = Instant::now();
        while self.unfinished().exists() {
            // All but the mark, which has to outlast the rest.
            let rest = std::fs::read_dir(self.data())?.flatten().filter(|entry| entry.file_name() != "unfinished");
            let gone = rest.map(|entry| entry.path()).try_for_each(|path| {
                if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) }
            });
            match gone.and_then(|()| std::fs::remove_file(self.unfinished())) {
                Ok(()) => {}
                Err(error) if start.elapsed() > Duration::from_secs(3) => return Err(error),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        Ok(())
    }

    // MARK: Running

    /// Listens and serves. Answers the address this app reaches it at, with its certificate pinned.
    fn launch(&self, port: u16, setup_code: Option<String>) -> openboard_sync::Result<ServerAddress> {
        let listener = listen(port)?;
        // Also one that was copied here, or made by an earlier version.
        private_folder(&self.data()).map_err(|error| broken(format!("Can't use the server's folder: {error}")))?;
        let config = Config { data: self.data(), public_url: own_url(port), setup_code, ..Config::default() };
        let server = Server::open(&config).map_err(broken)?;
        let certificate = server.certificate().map_err(broken)?;
        let address = pinned(port, certificate.fingerprint())?;
        let (stop, stopped) = oneshot::channel::<()>();
        // Within the runtime: the listener belongs to it.
        let listener = tauri::async_runtime::block_on(async { tokio::net::TcpListener::from_std(listener) })
            .map_err(|error| broken(format!("The server can't listen: {error}")))?;
        let served = tauri::async_runtime::spawn(async move {
            let _ = server.serve_tls(listener, &certificate, async { drop(stopped.await) }).await;
        });
        let mut now = lock(&self.now);
        if now.ended {
            return Err(broken("The app is closing."));
        }
        now.running = Some(Running { stop, served });
        now.error = None;
        drop(now);
        self.hold_awake();
        Ok(address)
    }

    /// Stops it and waits until its folder and port are free.
    fn halt(&self) {
        let running = lock(&self.now).running.take();
        self.hold_awake();
        if let Some(Running { stop, served }) = running {
            let _ = stop.send(());
            let _ = tauri::async_runtime::block_on(async { tokio::time::timeout(STOP_WITHIN, served).await });
        }
    }

    /// Starts a server that is made, and brings this app's workspaces to its port.
    fn start(&self) -> openboard_sync::Result<()> {
        let settings = lock(&self.now).settings.clone();
        let address = self.launch(settings.port, None).inspect_err(|error| {
            lock(&self.now).error = Some(error.message.clone());
        })?;
        let cert = cert_of(&address);
        self.desk.set_own(settings.port, cert.clone());
        // It runs, so what goes wrong from here on doesn't count as a start that failed.
        if cert != settings.cert
            && let Err(error) = self.save(&Settings { cert, ..settings })
        {
            self.desk.log(&format!("host: {}", error.message));
        }
        self.bring(&address);
        // The open workspace may be waiting for its server.
        team_call(&self.hub, "sync_now", &Value::Null);
        Ok(())
    }

    /// Awake while it runs and the user wants that.
    fn hold_awake(&self) {
        let mut now = lock(&self.now);
        let wanted = now.running.is_some() && now.settings.keep_awake;
        if !wanted {
            now.awake = None;
        } else if now.awake.is_none() {
            match Awake::start() {
                Ok(awake) => now.awake = Some(awake),
                Err(error) => now.error = Some(error),
            }
        }
    }

    fn set(&self, change: &Change) -> openboard_sync::Result<Value> {
        let _turn = lock(&self.changing);
        if !self.made() {
            return Err(Error::invalid("This app has no server yet."));
        }
        let (mut settings, running) = {
            let now = lock(&self.now);
            (now.settings.clone(), now.running.is_some())
        };
        if let Some(keep_awake) = change.keep_awake {
            settings.keep_awake = keep_awake;
            self.save(&settings)?;
            lock(&self.now).error = None;
            self.hold_awake();
        }
        if let Some(port) = change.port.filter(|port| *port != settings.port) {
            checked_port(port)?;
            // Looked at first, so a port that is taken doesn't cost the server that runs.
            drop(listen(port)?);
            let before = settings.port;
            settings.port = port;
            self.save(&settings)?;
            self.halt();
            if running && let Err(error) = self.start() {
                self.save(&Settings { port: before, ..settings })?;
                self.start()?;
                return Err(error);
            }
            if !running {
                self.desk.set_own(port, settings.cert.clone());
                if let Some(cert) = &settings.cert {
                    self.bring(&pinned(port, cert)?);
                }
            }
        }
        if let Some(on) = change.running {
            let settings = lock(&self.now).settings.clone();
            self.save(&Settings { on, ..settings })?;
            let running = lock(&self.now).running.is_some();
            if on && !running {
                self.start()?;
            } else if !on {
                self.halt();
                lock(&self.now).error = None;
            }
        }
        Ok(json!(self.status()))
    }

    // MARK: With the app

    /// Starts it when it ran last time. Takes as long as the port or the folder is taken, so not on the
    /// window's thread.
    pub fn resume(&self) {
        for wait in TRIES {
            std::thread::sleep(wait);
            let _turn = lock(&self.changing);
            let wanted = {
                let now = lock(&self.now);
                now.settings.on && now.running.is_none() && !now.ended
            };
            if !wanted || !self.made() {
                return;
            }
            match self.start() {
                Ok(()) => return,
                Err(error) => self.desk.log(&format!("host: {}", error.message)),
            }
        }
    }

    /// For the end of the app.
    pub fn end(&self) {
        lock(&self.now).ended = true;
        self.halt();
    }
}

/// This app's address of its server, with the certificate it must have.
fn pinned(port: u16, cert: &str) -> openboard_sync::Result<ServerAddress> {
    ServerAddress::parse(&own_url(port))?.pinned(Some(cert))
}

fn cert_of(address: &ServerAddress) -> Option<String> {
    address.cert().map(|cert| format!("sha256:{cert}"))
}

/// Makes the server's folder, for its owner's eyes only where the system has such permissions: it holds
/// password hashes, the certificate's key and everybody's work. On Windows it inherits the user's own.
fn private_folder(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

/// Takes the port, on every IPv4 network of this computer. A test's is on this computer only, so no firewall asks.
fn listen(port: u16) -> openboard_sync::Result<TcpListener> {
    let taken = |error: std::io::Error| match error.kind() {
        ErrorKind::AddrInUse => Error::new(
            "conflict",
            format!("Another program uses port {port}. Close it, or choose another port, such as {}.", other(port)),
        ),
        ErrorKind::PermissionDenied => Error::new(
            "conflict",
            format!("The system keeps port {port} for itself. Choose another one, such as {}.", other(port)),
        ),
        _ => broken(format!("The server can't listen on port {port}: {error}")),
    };
    let own = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(taken)?;
    let listener = if testing::on() {
        own
    } else {
        // Windows would give out the port on all addresses although a program has it on this one, and
        // would send this app's own requests there.
        drop(own);
        TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).map_err(taken)?
    };
    listener.set_nonblocking(true).map_err(taken)?;
    Ok(listener)
}

fn other(port: u16) -> u16 {
    if port < u16::MAX { port + 1 } else { DEFAULT_PORT }
}

#[cfg(test)]
mod tests {
    use openboard_core::ProjectStore;

    use super::*;

    struct App {
        desk: Arc<Desk>,
        hub: Arc<Hub>,
        hosting: Hosting,
    }

    impl App {
        fn at(folder: &std::path::Path) -> Self {
            testing::secrets_in_files();
            std::fs::create_dir_all(folder).unwrap();
            let (desk, hub) = Desk::new(folder.join("OpenBoard.sqlite"), None);
            let hosting = Hosting::new(desk.clone(), hub.clone());
            desk.open_last();
            Self { desk, hub, hosting }
        }

        fn new(name: &str) -> Self {
            let unique = uuid::Uuid::new_v4().simple();
            Self::at(&std::env::temp_dir().join(format!("openboard-host-{name}-{unique}")))
        }

        #[track_caller]
        fn ok(&self, method: &str, args: Value) -> Value {
            let mut answer = self.call(method, &args);
            assert!(answer.get("ok").is_some(), "{method}: {answer}");
            answer["ok"].take()
        }

        fn call(&self, method: &str, args: &Value) -> Value {
            if method.starts_with("host_") {
                self.hosting.call(method, args)
            } else {
                team_call(&self.hub, method, args)
            }
        }

        fn store(&self) -> Arc<ProjectStore> {
            self.desk.current().unwrap().store
        }

        #[track_caller]
        fn synced(&self, what: &str, done: impl Fn(&ProjectStore) -> bool) {
            let start = Instant::now();
            loop {
                let state = self.hub.state();
                let settled = state.as_ref().is_some_and(|state| {
                    state.pending == 0 && state.phase == openboard_sync::Phase::Synced && state.last_sync.is_some()
                });
                if settled && done(&self.store()) {
                    return;
                }
                assert!(start.elapsed() < Duration::from_secs(20), "{what}: {state:?}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        fn end(&self) {
            self.hub.stop();
            self.hosting.end();
        }
    }

    fn free_port() -> u16 {
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port()
    }

    fn host(port: u16, password: &str, share: bool) -> Value {
        json!({ "email": "ana@example.com", "name": "Ana", "handle": "ana", "password": password, "workspace": "Team",
                "port": port, "share": share })
    }

    const PASSWORD: &str = "a long password";

    #[test]
    fn hosting_can_be_tried_again_after_any_failure() {
        let app = App::new("again");
        assert_eq!(app.ok("host_status", json!({}))["made"], false);
        let port = free_port();
        let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
        let refused = app.call("host_start", &host(port, PASSWORD, false));
        assert_eq!(refused["error"]["kind"], "conflict");
        assert!(refused["error"]["message"].as_str().unwrap().contains(&port.to_string()), "{refused}");
        drop(taken);
        // The server runs by the time it refuses this.
        assert!(app.call("host_start", &host(port, "short", false)).get("error").is_some());
        let status = app.ok("host_status", json!({}));
        assert_eq!((&status["made"], &status["running"]), (&json!(false), &json!(false)));
        assert!(!app.hosting.data().join("server.sqlite").exists());
        assert!(app.desk.registry().unwrap().workspaces.is_empty());

        let made = app.ok("host_start", host(port, PASSWORD, false));
        assert_eq!((&made["kind"], &made["name"], &made["role"]), (&json!("hosted"), &json!("Team"), &json!("owner")));
        assert_eq!(made["server"], own_url(port));
        app.synced("the new workspace", |_| true);
        assert_eq!(app.call("host_start", &host(port, PASSWORD, false))["error"]["kind"], "conflict");
        app.end();
        for file in ["workspaces.json", "hosting.json"] {
            let text = std::fs::read_to_string(app.desk.folder.join(file)).unwrap();
            assert!(!text.contains("token") && !text.contains(PASSWORD), "{text}");
        }
    }

    #[test]
    fn a_shared_workspace_keeps_its_data_and_survives_a_restart_and_a_new_port() {
        let app = App::new("share");
        let local = app.desk.create_local("Mine").unwrap();
        let project = app.store().create_project("Website".into()).unwrap();
        let port = free_port();
        // A failure leaves the local workspace as it was.
        assert!(app.call("host_start", &host(port, "short", true)).get("error").is_some());
        assert!(app.store().sync_binding().unwrap().is_none());
        let shared = app.ok("host_start", host(port, PASSWORD, true));
        assert_eq!((&shared["id"], &shared["kind"]), (&json!(local.id), &json!("hosted")));
        app.synced("shared", |store| store.projects(true).unwrap().iter().any(|each| each.id == project.id));

        // Somebody joins through the invite.
        let invite = app.ok("create_invite", json!({ "role": "member" }));
        let link = invite["link"].as_str().unwrap();
        assert!(link.starts_with("teamboard://join?"), "{link}");
        let mate = App::new("mate");
        let found = mate.ok("look", json!({ "link": link }));
        let visit = mate.ok(
            "sign_up",
            json!({ "server": found["server"], "cert": found["cert"], "invite": found["invite"]["token"],
                    "email": "bo@example.com", "name": "Bo", "password": PASSWORD }),
        );
        let joined = mate.ok("join", json!({ "visit": visit["visit"], "workspace_id": visit["workspace_id"] }));
        assert_eq!(joined["kind"], "joined");
        mate.synced("joined", |store| store.projects(true).unwrap().len() == 1);

        // Off, an edit, and on again at another port: the edit gets there.
        assert_eq!(app.ok("host_set", json!({ "running": false }))["running"], false);
        app.store().rename_project(project.id.clone(), "Made while it was off".into()).unwrap();
        let moved = free_port();
        assert_eq!(app.ok("host_set", json!({ "port": moved }))["port"], moved);
        let status = app.ok("host_set", json!({ "running": true, "keep_awake": true }));
        assert_eq!((&status["running"], &status["keep_awake"]), (&json!(true), &json!(true)));
        // Linux lets only somebody who sits at the computer hold it awake, and that isn't so in CI.
        assert!(status["error"].is_null() || cfg!(target_os = "linux"), "{status}");
        let renamed = |store: &ProjectStore| store.projects(true).unwrap()[0].name == "Made while it was off";
        app.synced("at the new port", renamed);
        assert_eq!(app.desk.registry().unwrap().workspaces[0].team.as_ref().unwrap().server, own_url(moved));
        // A port that is taken changes nothing.
        let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let busy = taken.local_addr().unwrap().port();
        assert_eq!(app.call("host_set", &json!({ "port": busy }))["error"]["kind"], "conflict");
        assert_eq!(app.ok("host_status", json!({}))["running"], true);
        mate.end();
        app.end();
        let folder = app.desk.folder.clone();
        drop(app);

        let again = App::at(&folder);
        assert_eq!(again.ok("host_status", json!({}))["running"], false);
        again.hosting.resume();
        assert_eq!(again.ok("host_status", json!({}))["running"], true);
        again.synced("after a restart", renamed);
        again.ok("leave", json!({ "keep": true, "leave_team": false }));
        assert_eq!(again.desk.registry().unwrap().workspaces[0].kind, crate::workspaces::Kind::Local);
        assert!(renamed(&again.store()));
        again.end();
    }

    #[test]
    fn sharing_can_be_tried_again_when_it_failed_after_the_server_was_set_up() {
        let app = App::new("half");
        let local = app.desk.create_local("Mine").unwrap();
        app.store().create_project("Website".into()).unwrap();
        let port = free_port();
        // Another program holds the store, so it can't be bound to the server that is there by then.
        let other = rusqlite::Connection::open(&local.path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let failed = app.call("host_start", &host(port, PASSWORD, true));
        assert!(failed.get("error").is_some_and(|error| error["kind"] != "conflict"), "{failed}");
        other.execute_batch("ROLLBACK").unwrap();
        assert!(app.store().sync_binding().unwrap().is_none());
        assert_eq!(app.ok("host_status", json!({}))["made"], false);

        // Also with other words: nothing of the first try is left.
        let shared = app.ok("host_start", host(port, "another long password", true));
        assert_eq!((&shared["id"], &shared["kind"]), (&json!(local.id), &json!("hosted")));
        app.synced("shared", |store| store.projects(true).unwrap().len() == 1);
        app.end();
    }

    #[test]
    fn a_server_that_was_never_finished_is_cleared_and_any_other_kept() {
        let app = App::new("folder");
        let data = app.hosting.data();
        std::fs::create_dir_all(data.join("workspaces")).unwrap();
        std::fs::write(data.join("server.sqlite"), "from another computer").unwrap();
        assert_eq!(app.ok("host_status", json!({}))["made"], true);
        assert_eq!(app.call("host_start", &host(free_port(), PASSWORD, false))["error"]["kind"], "conflict");
        std::fs::write(app.hosting.unfinished(), "").unwrap();
        assert_eq!(app.ok("host_status", json!({}))["made"], false);
        app.ok("host_start", host(free_port(), PASSWORD, false));
        assert!(!app.hosting.unfinished().exists());
        app.end();
    }

    /// As after the app ended in the middle of moving the server: the port is noted, and no store follows yet.
    #[test]
    fn a_server_whose_move_was_cut_short_is_still_the_own_one() {
        let app = App::new("moved");
        app.ok("host_start", host(free_port(), PASSWORD, false));
        app.synced("the new workspace", |_| true);
        let project = app.store().create_project("Website".into()).unwrap();
        app.synced("the project", |_| true);
        app.ok("host_set", json!({ "running": false }));
        app.store().rename_project(project.id, "Not sent yet".into()).unwrap();
        app.end();
        let moved = free_port();
        let settings = Settings { port: moved, on: true, ..lock(&app.hosting.now).settings.clone() };
        app.hosting.save(&settings).unwrap();
        let folder = app.desk.folder.clone();
        let had = app.store().sync_binding().unwrap().unwrap();
        drop(app);

        let again = App::at(&folder);
        assert_eq!(again.desk.registry().unwrap().workspaces[0].kind, crate::workspaces::Kind::Hosted);
        assert_eq!(again.store().sync_binding().unwrap().unwrap().cursor, had.cursor);
        again.hosting.resume();
        again.synced("at the new port", |store| store.projects(true).unwrap()[0].name == "Not sent yet");
        assert_eq!(again.desk.registry().unwrap().workspaces[0].team.as_ref().unwrap().server, own_url(moved));
        again.end();
    }

    /// As after the app ended once the shared store was bound, before the list and the mark said so.
    #[test]
    fn a_workspace_that_was_shared_just_before_the_app_ended_keeps_its_server() {
        let app = App::new("cut");
        app.desk.create_local("Mine").unwrap();
        app.store().create_project("Website".into()).unwrap();
        app.ok("host_start", host(free_port(), PASSWORD, true));
        app.synced("shared", |_| true);
        app.end();
        std::fs::write(app.hosting.unfinished(), "").unwrap();
        let mut registry = app.desk.registry().unwrap();
        registry.workspaces[0].unfollow();
        registry.save(&app.desk.folder).unwrap();
        let folder = app.desk.folder.clone();
        drop(app);

        let again = App::at(&folder);
        assert_eq!(again.ok("host_status", json!({}))["made"], true);
        assert_eq!(again.desk.registry().unwrap().workspaces[0].kind, crate::workspaces::Kind::Hosted);
        again.hosting.resume();
        again.synced("after the restart", |store| store.projects(true).unwrap().len() == 1);
        again.end();
    }

    /// The user moved the folder `Server` away, and hosts anew.
    #[test]
    fn a_workspace_of_a_server_that_is_gone_is_left_alone_by_the_next_one() {
        let app = App::new("anew");
        let port = free_port();
        app.ok("host_start", host(port, PASSWORD, false));
        app.synced("the first", |_| true);
        let old = app.desk.registry().unwrap().workspaces[0].clone();
        let bound = app.store().sync_binding().unwrap().unwrap().server;
        // The list goes on calling the old one hosted while another is open.
        app.desk.create_local("Other").unwrap();
        app.end();
        let folder = app.desk.folder.clone();
        drop(app);
        std::fs::rename(folder.join("Server"), folder.join("Server away")).unwrap();

        let again = App::at(&folder);
        // A try that fails leaves nothing that couldn't be tried again.
        assert!(again.call("host_start", &host(port, "short", false)).get("error").is_some());
        assert_eq!(again.ok("host_status", json!({}))["made"], false);
        again.ok("host_start", host(port, PASSWORD, false));
        again.ok("host_set", json!({ "running": false }));
        again.ok("host_set", json!({ "running": true }));
        let store = ProjectStore::open(old.path.display().to_string()).unwrap();
        assert_eq!(store.sync_binding().unwrap().unwrap().server, bound);
        again.end();
    }

    #[test]
    fn a_workspace_removed_from_here_opens_again_from_the_own_server() {
        let app = App::new("back");
        app.ok("host_start", host(free_port(), PASSWORD, false));
        app.store().create_project("Website".into()).unwrap();
        app.synced("the project", |_| true);
        app.ok("leave", json!({ "keep": false, "leave_team": false }));
        assert!(app.desk.registry().unwrap().workspaces.is_empty());
        let own = app.ok("host_status", json!({}));
        let email = host(0, PASSWORD, false)["email"].clone();
        let account = json!({ "server": own["server"], "cert": own["cert"], "email": email, "password": PASSWORD });
        let visit = app.ok("sign_in", account);
        let made = app.ok("join", json!({ "visit": visit["visit"], "workspace_id": visit["workspaces"][0]["id"] }));
        assert_eq!(made["kind"], "hosted");
        app.synced("the copy", |store| store.projects(true).unwrap().len() == 1);
        app.end();
    }

    #[cfg(unix)]
    #[test]
    fn the_servers_folder_is_for_its_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let app = App::new("private");
        app.ok("host_start", host(free_port(), PASSWORD, false));
        let mode = std::fs::metadata(app.hosting.data()).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        app.end();
    }
}
