//! What a host like the desktop app relies on: TLS with the server's own certificate, stopping and
//! starting in one process, and a data folder that only one server has.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use openboard_server::{Config, Server, commands};
use serde_json::json;
use tokio::sync::oneshot;

use crate::live::connect;
use crate::support::{PASSWORD, TestServer, pinned};

#[test]
fn the_same_api_over_tls_with_a_pinned_certificate() {
    let mut server = TestServer::start_tls();
    let mut ana = server.owner();
    assert!(ana.cookie.is_some());
    let reply = ana.sign_in("ana@example.com", PASSWORD);
    assert!(reply.header("set-cookie").unwrap().ends_with("; Secure"));
    let workspace = ana.workspace();
    let mut mac = ana.device("ana@example.com", "Mac");
    let mut socket = connect(&server, &mac, &workspace).unwrap();
    let first = socket.revision();
    mac.call(&workspace, "create_project", json!({ "name": "Website" })).ok();
    socket.revision_after(first);

    let fingerprint = server.fingerprint.clone();
    assert!(fingerprint.len() == 64 && fingerprint.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    let mut wary = mac.clone();
    wary.tls = Some(pinned(&"0".repeat(64)));
    assert!(wary.connect().is_err(), "another certificate was accepted");
    // Nobody is answered without TLS.
    let mut plain = TcpStream::connect(server.config.listen).unwrap();
    plain.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    plain.write_all(b"GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let mut answer = Vec::new();
    let _ = plain.read_to_end(&mut answer);
    assert!(!String::from_utf8_lossy(&answer).contains("HTTP/1.1"), "{answer:?}");

    // Stopping tells the sockets, and the certificate outlives it.
    let start = Instant::now();
    let closing = std::thread::spawn(move || socket.close_code());
    server.stop();
    assert_eq!(closing.join().unwrap(), 1001);
    assert!(start.elapsed() < Duration::from_secs(8), "{:?}", start.elapsed());
    server.run();
    assert_eq!(server.fingerprint, fingerprint);
    let mut again = server.client();
    again.token = mac.token.clone();
    again.get("/me").ok();
}

#[test]
fn a_slow_handshake_holds_up_nobody() {
    let mut server = TestServer::start_tls();
    // More than the server has threads for.
    let mut slow: Vec<_> = (0..50).map(|_| TcpStream::connect(server.config.listen).unwrap()).collect();
    for stream in slow.iter_mut().take(25) {
        // The start of a handshake record.
        stream.write_all(&[22, 3, 1, 2, 0, 1]).unwrap();
    }
    let start = Instant::now();
    server.client().get("/health").ok();
    assert!(start.elapsed() < Duration::from_secs(2), "{:?}", start.elapsed());
    let start = Instant::now();
    server.stop();
    assert!(start.elapsed() < Duration::from_secs(3), "{:?}", start.elapsed());
}

#[test]
fn the_certificate_is_the_folders_own_and_never_replaced() {
    let server = TestServer::start_tls();
    server.owner();
    let data = &server.config.data;
    let key = data.join("key.pem");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for file in [&data.join("certificate.pem"), &key] {
            assert_eq!(std::fs::metadata(file).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
    // A backup is a whole data folder: clients go on trusting a server that starts from it.
    let backup = data.with_extension("backup");
    commands::backup(&server.config, &backup).unwrap();
    let open = || Server::open(&Config { data: backup.clone(), ..Config::default() }).unwrap();
    assert_eq!(open().certificate().unwrap().fingerprint(), server.fingerprint);

    // One that can't be used is a fault to notice.
    std::fs::remove_file(backup.join("key.pem")).unwrap();
    assert!(open().certificate().err().unwrap().contains("key.pem"));
    let other = TestServer::start_tls();
    std::fs::copy(other.config.data.join("key.pem"), backup.join("key.pem")).unwrap();
    assert!(open().certificate().is_err(), "the key of another certificate");
    std::fs::copy(&key, backup.join("key.pem")).unwrap();
    std::fs::write(backup.join("certificate.pem"), "").unwrap();
    assert!(open().certificate().is_err(), "an empty certificate");
    std::fs::remove_file(backup.join("certificate.pem")).unwrap();
    let fresh = open().certificate().unwrap().fingerprint().to_string();
    assert!(fresh != server.fingerprint && fresh != other.fingerprint);
    std::fs::remove_dir_all(backup).unwrap();
}

/// Another process on the data folder, killed when it's dropped.
struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn process(data: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_openboard-server"));
    command.env("OPENBOARD_DATA", data).env("OPENBOARD_LISTEN", "127.0.0.1:0").stdin(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
    command
}

#[test]
fn a_data_folder_has_one_server_at_a_time() {
    let mut server = TestServer::start();
    server.owner();
    let data = server.config.data.clone();
    let refused = Server::open(&server.config).err().unwrap();
    assert!(refused.contains("Another OpenBoard server"), "{refused}");
    let other = process(&data).output().unwrap();
    assert!(!other.status.success());
    assert!(String::from_utf8_lossy(&other.stderr).contains("Another OpenBoard server"), "{other:?}");
    server.stop();

    // The other way around, and the folder is free again when that process dies.
    let mut running = Process(process(&data).stderr(Stdio::piped()).spawn().unwrap());
    let mut log = BufReader::new(running.0.stderr.take().unwrap()).lines();
    assert!(log.any(|line| line.unwrap().contains("Listening on")), "the other process didn't start");
    assert!(Server::open(&server.config).is_err());
    // The commands work beside it.
    commands::reset_password(&server.config, "ana@example.com", "the new password\n".as_bytes()).unwrap();
    let backup = data.with_extension("backup");
    assert_eq!(commands::backup(&server.config, &backup).unwrap(), 1);
    std::fs::remove_dir_all(backup).unwrap();
    drop(running);
    server.run();
    server.client().sign_in("ana@example.com", "the new password").ok();
}

#[test]
fn a_host_starts_and_stops_a_server_as_it_likes() {
    static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());
    assert!(openboard_server::log_to(|line| LOG.lock().unwrap().push(line.to_string())));
    let mut held = TestServer::start_tls();
    held.stop();
    let config = held.config.clone();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let mut token = None;
    for round in 0..4 {
        let server = Server::open(&config).unwrap_or_else(|error| panic!("round {round}: {error}"));
        let certificate = server.certificate().unwrap();
        assert_eq!(certificate.fingerprint(), held.fingerprint);
        let listener = runtime.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
        held.config.listen = listener.local_addr().unwrap();
        let (stop, stopped) = oneshot::channel::<()>();
        let served = runtime.spawn(async move {
            let stopped = async { drop(stopped.await) };
            server.serve_tls(listener, &certificate, stopped).await
        });
        // No origin, like the desktop app: it reaches the server at another address than the public one.
        let mut client = held.client();
        client.origin = None;
        if round == 0 {
            client = held.owner_without_origin();
            token = client.device("ana@example.com", "Host").token;
        }
        client.cookie = None;
        client.token = token.clone();
        let workspace = client.workspace();
        // With somebody following, whose socket the stop has to end.
        let mut socket = connect(&held, &client, &workspace).unwrap();
        socket.revision();
        client.call(&workspace, "create_project", json!({ "name": format!("Round {round}") })).ok();
        stop.send(()).unwrap();
        runtime.block_on(served).unwrap().unwrap();
    }
    // Nothing in the folder is open any more, though the process and its runtime live on.
    std::fs::remove_dir_all(&config.data).unwrap();
    let log = LOG.lock().unwrap().join("\n");
    assert!(log.contains("No accounts yet"), "{log}");
    assert!(!log.contains(crate::support::CODE), "the host's setup code is in the log");
}
