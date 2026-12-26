use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use openboard_server::{Config, Server};
use serde_json::{Value, json};
use tokio::runtime::Runtime;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_rustls::rustls;
use tokio_rustls::rustls::pki_types::ServerName;

pub const CODE: &str = "test-setup-code";
pub const PASSWORD: &str = "a long password";

/// A server on a free port of 127.0.0.1, stopped and cleaned up when it's dropped.
pub struct TestServer {
    pub config: Config,
    /// Serves TLS, with the certificate of the data folder.
    tls: bool,
    pub fingerprint: String,
    running: Option<Running>,
}

struct Running {
    runtime: Runtime,
    stop: oneshot::Sender<()>,
    served: JoinHandle<std::io::Result<()>>,
}

impl TestServer {
    pub fn start() -> Self {
        Self::start_with(|_| {})
    }

    pub fn start_with(change: impl FnOnce(&mut Config)) -> Self {
        Self::start_as(false, change)
    }

    pub fn start_tls() -> Self {
        Self::start_as(true, |_| {})
    }

    fn start_as(tls: bool, change: impl FnOnce(&mut Config)) -> Self {
        let data = std::env::temp_dir().join(format!("openboard-server-{}", uuid::Uuid::new_v4()));
        let mut config = Config { data, setup_code: Some(CODE.into()), ..Config::default() };
        change(&mut config);
        let mut server = Self { config, tls, fingerprint: String::new(), running: None };
        server.run();
        server
    }

    /// Starts on the data folder: the first time, or again after `stop`, on another port.
    pub fn run(&mut self) {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            // Few, so a request that waits on one shows up in every test, not only under a heavy load.
            .max_blocking_threads(8)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
        self.config.listen = listener.local_addr().unwrap();
        if self.tls {
            self.config.public_url = format!("https://{}", self.config.listen);
        } else if !self.config.public_url.starts_with("https") {
            self.config.public_url = format!("http://{}", self.config.listen);
        }
        let server = Server::open(&self.config).unwrap();
        let (stop, stopped) = oneshot::channel();
        let stopped = async {
            let _ = stopped.await;
        };
        let served = if self.tls {
            let certificate = server.certificate().unwrap();
            self.fingerprint = certificate.fingerprint().to_string();
            runtime.spawn(async move { server.serve_tls(listener, &certificate, stopped).await })
        } else {
            runtime.spawn(server.serve(listener, stopped))
        };
        self.running = Some(Running { runtime, stop, served });
    }

    pub fn stop(&mut self) {
        if let Some(Running { runtime, stop, served }) = self.running.take() {
            let _ = stop.send(());
            let _ = runtime.block_on(served);
            runtime.shutdown_timeout(Duration::from_secs(5));
        }
    }

    pub fn client(&self) -> Client {
        Client {
            address: self.config.listen,
            origin: Some(self.config.public_url.clone()),
            cookie: None,
            token: None,
            tls: self.tls.then(|| pinned(&self.fingerprint)),
            extra: Vec::new(),
        }
    }

    /// Sets the server up: Ana owns its first workspace.
    pub fn owner(&self) -> Client {
        self.set_up(self.client())
    }

    /// The same from the desktop app, which sends no origin.
    pub fn owner_without_origin(&self) -> Client {
        self.set_up(Client { origin: None, ..self.client() })
    }

    fn set_up(&self, mut client: Client) -> Client {
        let body = json!({
            "code": CODE, "email": "ana@example.com", "name": "Ana", "password": PASSWORD, "workspace": "Team"
        });
        client.post("/setup", body).ok();
        client
    }

    pub fn workspace_file(&self, id: &str) -> PathBuf {
        self.config.data.join("workspaces").join(id).join("OpenBoard.sqlite")
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.stop();
        let _ = std::fs::remove_dir_all(&self.config.data);
    }
}

/// A connection to the server, plain or TLS.
pub trait Stream: Read + Write + Send {
    /// How long a read waits.
    fn wait(&self, time: Duration);
}

impl Stream for TcpStream {
    fn wait(&self, time: Duration) {
        self.set_read_timeout(Some(time)).unwrap();
    }
}

impl Stream for rustls::StreamOwned<rustls::ClientConnection, TcpStream> {
    fn wait(&self, time: Duration) {
        self.sock.wait(time);
    }
}

/// Trusts exactly the certificate with this fingerprint, as the desktop app does.
#[derive(Debug)]
struct Pin(String, rustls::crypto::CryptoProvider);

pub fn pinned(fingerprint: &str) -> Arc<rustls::ClientConfig> {
    let provider = rustls::crypto::aws_lc_rs::default_provider();
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider.clone()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pin(fingerprint.into(), provider)))
        .with_no_client_auth();
    Arc::new(config)
}

impl rustls::client::danger::ServerCertVerifier for Pin {
    fn verify_server_cert(
        &self,
        certificate: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        use sha2::Digest;
        let seen: String = sha2::Sha256::digest(certificate).iter().map(|byte| format!("{byte:02x}")).collect();
        if seen == self.0 {
            return Ok(rustls::client::danger::ServerCertVerified::assertion());
        }
        Err(rustls::Error::General("another certificate".into()))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &rustls::pki_types::CertificateDer<'_>,
        signed: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, certificate, signed, &self.1.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &rustls::pki_types::CertificateDer<'_>,
        signed: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, certificate, signed, &self.1.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.1.signature_verification_algorithms.supported_schemes()
    }
}

/// One browser, which keeps its cookie and sends the page's origin; or a device, which has a token.
#[derive(Clone)]
pub struct Client {
    address: SocketAddr,
    pub origin: Option<String>,
    pub cookie: Option<String>,
    pub token: Option<String>,
    pub tls: Option<Arc<rustls::ClientConfig>>,
    pub extra: Vec<(String, String)>,
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub text: String,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    pub fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or_else(|_| panic!("not JSON: {self:?}"))
    }

    #[track_caller]
    pub fn ok(self) -> Value {
        assert_eq!(self.status, 200, "{self:?}");
        self.json().as_object_mut().unwrap().remove("ok").unwrap_or_else(|| panic!("no ok: {self:?}"))
    }

    /// The kind of a refusal, or `ok`, after checking that its status fits.
    #[track_caller]
    pub fn kind(&self) -> String {
        let body = self.json();
        let Some(kind) = body["error"]["kind"].as_str() else {
            assert_eq!(self.status, 200, "{self:?}");
            return "ok".into();
        };
        let status = match kind {
            "bad_call" => 400,
            "invalid_input" | "import" => 422,
            "signed_out" => 401,
            "forbidden" => 403,
            "not_found" => 404,
            "conflict" | "device_conflict" => 409,
            "too_large" => 413,
            "rate_limited" => 429,
            _ => 500,
        };
        assert_eq!(self.status, status, "{self:?}");
        kind.into()
    }

    #[track_caller]
    pub fn refused(&self, kind: &str) {
        assert_eq!(self.kind(), kind, "{self:?}");
    }
}

impl Client {
    pub fn get(&mut self, path: &str) -> Reply {
        self.api("GET", path, None)
    }

    pub fn post(&mut self, path: &str, body: Value) -> Reply {
        self.api("POST", path, Some(body))
    }

    pub fn patch(&mut self, path: &str, body: Value) -> Reply {
        self.api("PATCH", path, Some(body))
    }

    pub fn put(&mut self, path: &str, body: Value) -> Reply {
        self.api("PUT", path, Some(body))
    }

    pub fn delete(&mut self, path: &str) -> Reply {
        self.api("DELETE", path, Some(json!({})))
    }

    fn api(&mut self, method: &str, path: &str, body: Option<Value>) -> Reply {
        let headers: &[(&str, &str)] =
            if body.is_some() { &[("Content-Type", "application/json; charset=utf-8")] } else { &[] };
        self.send(method, &format!("/api/v1{path}"), headers, &body.map(|body| body.to_string()).unwrap_or_default())
    }

    /// A new connection, with the TLS handshake done.
    pub fn connect(&self) -> std::io::Result<Box<dyn Stream>> {
        let mut stream = TcpStream::connect(self.address)?;
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        let Some(config) = &self.tls else { return Ok(Box::new(stream)) };
        let name = ServerName::from(self.address.ip());
        let mut connection = rustls::ClientConnection::new(config.clone(), name).unwrap();
        while connection.is_handshaking() {
            connection.complete_io(&mut stream)?;
        }
        Ok(Box::new(rustls::StreamOwned::new(connection, stream)))
    }

    /// One request on a connection of its own.
    pub fn send(&mut self, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> Reply {
        let mut stream = self.connect().unwrap();
        let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n", self.address);
        let origin = self.origin.iter().map(|value| ("Origin", value.as_str()));
        let cookie = self.cookie.iter().map(|value| ("Cookie", value.as_str()));
        let token = self.token.as_ref().map(|token| format!("Bearer {token}"));
        let token = token.iter().map(|value| ("Authorization", value.as_str()));
        let extra = self.extra.iter().map(|(name, value)| (name.as_str(), value.as_str()));
        for (name, value) in origin.chain(cookie).chain(token).chain(extra).chain(headers.iter().copied()) {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        stream.write_all(head.as_bytes()).unwrap();
        // The server may answer and stop reading before a body that's too large has arrived.
        let _ = stream.write_all(body.as_bytes());
        let _ = stream.flush();
        let mut answer = Vec::new();
        let _ = stream.read_to_end(&mut answer);
        let answer = String::from_utf8_lossy(&answer);
        let (head, text) = answer.split_once("\r\n\r\n").unwrap_or_else(|| panic!("no answer to {method} {path}"));
        let mut lines = head.lines();
        let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
        let headers: Vec<(String, String)> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_string()))
            .collect();
        for (_, value) in headers.iter().filter(|(name, _)| name == "set-cookie") {
            let pair = value.split(';').next().unwrap();
            self.cookie = (!value.contains("Max-Age=0")).then(|| pair.to_string());
        }
        Reply { status, headers, text: text.to_string() }
    }

    pub fn sign_in(&mut self, email: &str, password: &str) -> Reply {
        self.post("/session", json!({ "email": email, "password": password }))
    }

    /// The same person on a desktop app, signed in with a token.
    pub fn device(&self, email: &str, name: &str) -> Client {
        let mut device = Client { origin: None, cookie: None, token: None, ..self.clone() };
        let body = json!({ "email": email, "password": PASSWORD, "device": { "name": name } });
        device.take_token(&device.clone().post("/session", body).ok());
        device
    }

    pub fn take_token(&mut self, answer: &Value) {
        self.token = Some(answer["token"].as_str().unwrap().to_string());
    }

    /// The id of the user's first workspace.
    pub fn workspace(&mut self) -> String {
        self.get("/me").ok()["workspaces"][0]["id"].as_str().unwrap().to_string()
    }

    pub fn user_id(&mut self) -> String {
        self.get("/me").ok()["user"]["id"].as_str().unwrap().to_string()
    }

    pub fn call(&mut self, workspace: &str, method: &str, arguments: Value) -> Reply {
        self.post(&format!("/workspaces/{workspace}/call/{method}"), arguments)
    }

    pub fn invite(&mut self, workspace: &str, role: &str) -> String {
        let made = self.post(&format!("/workspaces/{workspace}/invites"), json!({ "role": role })).ok();
        made["token"].as_str().unwrap().to_string()
    }

    /// Has somebody new join the workspace through an invite of this client's user.
    pub fn bring(&mut self, workspace: &str, name: &str, role: &str) -> Client {
        let token = self.invite(workspace, role);
        let mut client = Client { cookie: None, token: None, ..self.clone() };
        client.post("/invites/join", new_account(&token, name)).ok();
        client
    }
}

pub fn new_account(token: &str, name: &str) -> Value {
    json!({ "token": token, "email": format!("{name}@example.com"), "name": name, "password": PASSWORD })
}

/// A project with one of everything in it, by id.
pub struct Items {
    pub project: Value,
    pub todo: String,
    pub doing: String,
    pub done: String,
    pub task: Value,
    pub other: Value,
    pub label: Value,
    pub module: Value,
    pub cycle: Value,
    pub pin: Value,
    pub link: Value,
    /// A History entry of `task`, like `t3`.
    pub change: String,
}

pub fn id(value: &Value) -> &str {
    value["id"].as_str().unwrap()
}

impl Items {
    pub fn make(client: &mut Client, workspace: &str, name: &str) -> Self {
        let mut call = |method: &str, arguments: Value| client.call(workspace, method, arguments).ok();
        let project = call("create_project", json!({ "name": name }));
        let lanes = call("lanes", json!({ "project_id": project["id"] }));
        let lane = |index: usize| lanes[index]["id"].as_str().unwrap().to_string();
        let (todo, doing, done) = (lane(1), lane(2), lane(3));
        let mut task = |title: &str| {
            call("create_task", json!({ "lane_id": todo, "title": format!("{name} {title}"), "at_top": false }))
        };
        let (task, other) = (task("first"), task("second"));
        let label = call("create_label", json!({ "project_id": project["id"], "name": "Bug", "color": "red" }));
        let module = call("create_module", json!({ "project_id": project["id"], "name": name, "description": "" }));
        let cycle = call(
            "create_cycle",
            json!({ "project_id": project["id"], "name": "C", "start_date": "2026-01-01", "end_date": "2026-01-02" }),
        );
        let pin = call("pin_item", json!({ "kind": "task", "item_id": task["id"] }));
        let link = call(
            "create_item_link",
            json!({ "source_item": task["id"], "kind": "blocks", "target_item": other["id"], "target_ref": null }),
        );
        let mut renamed = task.clone();
        renamed["priority"] = json!("high");
        let task = call("update_task", json!({ "task": renamed }));
        let history = call("task_history", json!({ "task_id": task["id"] }));
        let change =
            format!("t{}", history.as_array().unwrap().iter().find(|c| c["field"] == "priority").unwrap()["seq"]);
        Self { project, todo, doing, done, task, other, label, module, cycle, pin, link, change }
    }
}
