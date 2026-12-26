//! What the server does with connections that hang, which the tests over the public interface would have
//! to wait for: here the bounds are short.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::mpsc;
use std::time::Instant;

use serde_json::{Value, json};
use tokio::runtime::Runtime;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::*;

const SHORT: Duration = Duration::from_millis(300);

struct Running {
    runtime: Option<Runtime>,
    app: Arc<App>,
    address: SocketAddr,
    stop: Option<oneshot::Sender<()>>,
    served: JoinHandle<std::io::Result<()>>,
    /// Last, so the databases in it are closed when it goes.
    _data: Folder,
}

struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Running {
    fn start(bounds: Bounds) -> Self {
        Self::start_as(bounds, false)
    }

    fn start_as(bounds: Bounds, tls: bool) -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let address = listener.local_addr().unwrap();
        let config = Config {
            data: std::env::temp_dir().join(format!("openboard-server-{}", accounts::new_id())),
            setup_code: Some("code".into()),
            ..Config::default()
        };
        let mut server = Server::open(&config).unwrap();
        Arc::get_mut(&mut server.app).unwrap().bounds = bounds;
        let app = server.app.clone();
        let (stop, stopped) = oneshot::channel();
        let served = runtime.spawn(async move {
            let stopped = async { drop(stopped.await) };
            if tls {
                let certificate = server.certificate().unwrap();
                server.serve_tls(listener, &certificate, stopped).await
            } else {
                server.serve(listener, stopped).await
            }
        });
        Self { runtime: Some(runtime), app, address, stop: Some(stop), served, _data: Folder(config.data) }
    }

    fn connect(&self) -> TcpStream {
        let stream = TcpStream::connect(self.address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        stream
    }

    /// Sends a request whose body is said to have `length` bytes, and leaves the connection open.
    fn send(&self, line: &str, cookie: &str, length: usize, body: &str) -> TcpStream {
        let mut stream = self.connect();
        let head = format!(
            "{line} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: {cookie}\r\nContent-Type: application/json\r\nContent-Length: {length}\r\n\r\n{body}"
        );
        stream.write_all(head.as_bytes()).unwrap();
        stream
    }

    fn post(&self, path: &str, cookie: &str, body: &Value) -> String {
        let body = body.to_string();
        rest(self.send(&format!("POST /api/v1{path}"), cookie, body.len(), &body))
    }

    /// Sets the server up. Answers the owner's cookie.
    fn owner(&self) -> String {
        let account =
            json!({ "code": "code", "email": "a@x", "name": "Ana", "password": "a long password", "workspace": "A" });
        let answer = self.post("/setup", "", &account);
        let (_, cookie) = answer.split_once("set-cookie: ").unwrap_or_else(|| panic!("{answer}"));
        cookie.split(';').next().unwrap().to_string()
    }

    fn stop(&mut self) {
        let _ = self.stop.take().unwrap().send(());
        self.runtime.as_ref().unwrap().block_on(&mut self.served).unwrap().unwrap();
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.runtime.take().unwrap().shutdown_timeout(Duration::from_secs(5));
    }
}

fn rest(mut stream: TcpStream) -> String {
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
}

#[test]
fn connections_that_send_nothing_or_half_a_request_are_closed() {
    let server = Running::start(Bounds { headers: SHORT, body: SHORT, ..Bounds::default() });
    let start = Instant::now();
    let idle = server.connect();
    let mut half = server.connect();
    half.write_all(b"GET /api/v1/health HTTP/1.1\r\nHost: x\r\n").unwrap();
    let mut used = server.connect();
    used.write_all(b"GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let body = server.send("POST /api/v1/session", "", 100, "{");
    rest(idle);
    rest(half);
    assert!(rest(used).contains(r#"{"ok":{"status":"ok"}}"#));
    let refused = rest(body);
    assert!(refused.starts_with("HTTP/1.1 400") && refused.contains("bad_call"), "{refused}");
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
}

#[test]
fn connections_over_the_cap_wait_until_one_closes() {
    let server = Running::start(Bounds { connections: 2, ..Bounds::default() });
    let open = [server.connect(), server.connect()];
    std::thread::sleep(SHORT);
    let mut waiting = server.send("GET /api/v1/health", "", 0, "");
    waiting.set_read_timeout(Some(SHORT)).unwrap();
    assert!(waiting.read(&mut [0]).is_err(), "a third connection was answered");
    drop(open);
    waiting.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    assert!(rest(waiting).starts_with("HTTP/1.1 200"));
}

#[test]
fn handshakes_count_as_connections_and_end_in_time() {
    let server = Running::start_as(Bounds { connections: 2, handshake: SHORT * 3, ..Bounds::default() }, true);
    let start = Instant::now();
    let silent = [server.connect(), server.connect()];
    std::thread::sleep(SHORT);
    // Not TLS, so its answer is an alert, once it gets a turn.
    let mut waiting = server.send("GET /api/v1/health", "", 0, "");
    waiting.set_read_timeout(Some(SHORT)).unwrap();
    assert!(waiting.read(&mut [0]).is_err(), "a third connection was answered");
    for stream in silent {
        assert_eq!(rest(stream), "");
    }
    waiting.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    assert!(!rest(waiting).contains("HTTP/1.1"));
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
}

#[test]
fn a_folder_stays_taken_while_work_on_it_goes_on() {
    let mut server = Running::start(Bounds::default());
    let (started, starts) = mpsc::channel();
    let (finish, finishes) = mpsc::channel::<()>();
    let app = server.app.clone();
    let config = Config { data: app.data.clone(), ..Config::default() };
    let work = app.clone();
    server.runtime.as_ref().unwrap().spawn(async move {
        let long = move |_: &Arc<App>| {
            started.send(()).unwrap();
            let _ = finishes.recv();
            Ok(())
        };
        work.blocking(long).await
    });
    starts.recv().unwrap();
    std::thread::spawn(move || {
        std::thread::sleep(SHORT);
        assert!(Server::open(&config).is_err());
        finish.send(()).unwrap();
    });
    let start = Instant::now();
    server.stop();
    assert!(start.elapsed() >= SHORT, "it didn't wait for the work");
    // Nothing starts on the folder after that, whoever still has the app.
    let after = server.runtime.as_ref().unwrap().block_on(app.blocking(|_| Ok(())));
    assert_eq!(after.unwrap_err().kind, "rate_limited");
    drop(Server::open(&Config { data: app.data.clone(), ..Config::default() }).unwrap());
}

#[test]
fn stopping_does_not_wait_for_idle_connections() {
    let mut server = Running::start(Bounds::default());
    let idle: Vec<_> = (0..20).map(|_| server.connect()).collect();
    let mut used = server.connect();
    used.write_all(b"GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let mut first = [0; 12];
    used.read_exact(&mut first).unwrap();
    assert_eq!(&first, b"HTTP/1.1 200");
    let start = Instant::now();
    server.stop();
    assert!(start.elapsed() < Duration::from_secs(3), "{:?}", start.elapsed());
    drop(idle);
}

#[test]
fn a_hash_keeps_its_turn_when_the_client_hangs_up() {
    let server = Running::start(Bounds::default());
    let app = server.app.clone();
    let turns = app.hashing.available_permits();
    let (started, starts) = mpsc::channel();
    let (finish, finishes) = mpsc::channel::<()>();
    let runtime = server.runtime.as_ref().unwrap();
    let hashing = {
        let app = app.clone();
        runtime.spawn(async move {
            let work = move || {
                started.send(()).unwrap();
                let _ = finishes.recv();
                Ok(())
            };
            app.hashing(work).await
        })
    };
    starts.recv().unwrap();
    hashing.abort();
    assert!(runtime.block_on(hashing).unwrap_err().is_cancelled());
    assert_eq!(app.hashing.available_permits(), turns - 1);
    finish.send(()).unwrap();
    let back = async { app.hashing.acquire_many(turns as u32).await.map(drop) };
    runtime.block_on(async { tokio::time::timeout(Duration::from_secs(5), back).await }).unwrap().unwrap();
}

#[test]
fn an_upload_that_stalls_holds_up_only_its_own_workspace() {
    let server = Running::start(Bounds { turn: SHORT, ..Bounds::default() });
    let owner = server.owner();
    let mut ids = server.app.accounts.workspace_ids().unwrap();
    let made = server.post("/workspaces", &owner, &json!({ "name": "B" }));
    assert!(made.starts_with("HTTP/1.1 200"), "{made}");
    ids.extend(server.app.accounts.workspace_ids().unwrap().into_iter().filter(|id| *id != ids[0]).collect::<Vec<_>>());
    let import = |index: usize| format!("/workspaces/{}/import?mode=merge", ids[index]);
    let stalled = server.send(&format!("POST /api/v1{}", import(0)), &owner, 1000, "{");
    std::thread::sleep(SHORT);
    let file = json!({ "format": "openboard", "version": 1, "exported_at": 0, "projects": [], "tasks": [] });
    let other = server.post(&import(1), &owner, &file);
    assert!(other.starts_with("HTTP/1.1 200"), "{other}");
    let same = server.post(&import(0), &owner, &file);
    assert!(same.starts_with("HTTP/1.1 429") && same.contains("x-openboard-revision"), "{same}");
    drop(stalled);
}

#[test]
fn a_workspace_takes_only_so_many_waiting_calls() {
    let server = Running::start(Bounds::default());
    server.owner();
    let id = server.app.accounts.workspace_ids().unwrap().remove(0);
    let runtime = server.runtime.as_ref().unwrap();
    let workspace = runtime.block_on(server.app.workspace(&id)).unwrap();
    let first = runtime.block_on(workspace.turn()).unwrap();
    let waiting: Vec<_> = (0..workspace::MAX_WAITING)
        .map(|_| {
            let workspace = workspace.clone();
            runtime.spawn(async move { workspace.turn().await.map(drop) })
        })
        .collect();
    std::thread::sleep(SHORT);
    assert_eq!(runtime.block_on(workspace.turn()).unwrap_err().kind, "rate_limited");
    drop(first);
    for turn in waiting {
        runtime.block_on(turn).unwrap().unwrap();
    }
    drop(runtime.block_on(workspace.turn()).unwrap());
}

#[test]
fn one_members_devices_leave_room_for_the_others() {
    let server = Running::start(Bounds::default());
    let owner = server.owner();
    let id = server.app.accounts.workspace_ids().unwrap().remove(0);
    let invite = server.post(&format!("/workspaces/{id}/invites"), &owner, &json!({ "role": "member" }));
    let token = invite.split("\"token\":\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap();
    let account = json!({ "token": token, "email": "b@x", "name": "Bo", "password": "a long password" });
    let answer = server.post("/invites/join", "", &account);
    let bo = answer.split_once("set-cookie: ").unwrap().1.split(';').next().unwrap().to_string();

    let line = format!("POST /sync/v1/workspaces/{id}");
    let body =
        json!({ "device": "0123456789abcdef", "core": openboard_core::sync::CORE_VERSION, "lines": [] }).to_string();
    let sync = |cookie: &str| rest(server.send(&line, cookie, body.len(), &body));
    // Each may bring 16 MiB, and has ten minutes for it.
    let stalled: Vec<_> = (0..sync::MAX_OF_ONE_USER).map(|_| server.send(&line, &bo, 1000, "{")).collect();
    std::thread::sleep(SHORT);
    let refused = sync(&bo);
    assert!(refused.starts_with("HTTP/1.1 429") && refused.contains("retry-after"), "{refused}");
    let taken = sync(&owner);
    assert!(taken.starts_with("HTTP/1.1 200"), "{taken}");
    drop(stalled);
    std::thread::sleep(SHORT);
    let conflict = sync(&bo);
    assert!(conflict.starts_with("HTTP/1.1 409"), "{conflict}");
    assert!(server.app.devices.lock().unwrap().is_empty());
}
