use std::time::{Duration, Instant};

use openboard_core::ProjectStore;
use openboard_server::commands;
use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::{Message, WebSocket};

use crate::support::{Client, Items, Stream, TestServer, id};

pub struct Socket(WebSocket<Box<dyn Stream>>);

pub fn connect(server: &TestServer, client: &Client, workspace: &str) -> Result<Socket, u16> {
    let address = server.config.listen;
    let mut request = format!("ws://{address}/api/v1/workspaces/{workspace}/events").into_client_request().unwrap();
    if let Some(cookie) = &client.cookie {
        request.headers_mut().insert("Cookie", cookie.parse().unwrap());
    }
    if let Some(token) = &client.token {
        request.headers_mut().insert("Authorization", format!("Bearer {token}").parse().unwrap());
    }
    if let Some(origin) = &client.origin {
        request.headers_mut().insert("Origin", origin.parse().unwrap());
    }
    for (name, value) in &client.extra {
        let name: tungstenite::http::HeaderName = name.parse().unwrap();
        request.headers_mut().append(name, value.parse().unwrap());
    }
    let stream = client.connect().unwrap();
    stream.wait(Duration::from_secs(10));
    match tungstenite::client(request, stream) {
        Ok((socket, _)) => Ok(Socket(socket)),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(answer))) => Err(answer.status().as_u16()),
        Err(error) => panic!("{error}"),
    }
}

impl Socket {
    pub fn revision(&mut self) -> u64 {
        match self.0.read().unwrap() {
            Message::Text(text) => serde_json::from_str::<Value>(&text).unwrap()["revision"].as_u64().unwrap(),
            other => panic!("not a revision: {other:?}"),
        }
    }

    /// Reads until a revision above `after`: several changes may come as one message or as more.
    pub fn revision_after(&mut self, after: u64) -> u64 {
        loop {
            let revision = self.revision();
            assert!(revision >= after, "a revision went back");
            if revision > after {
                return revision;
            }
        }
    }

    pub fn close_code(mut self) -> u16 {
        loop {
            if let Message::Close(frame) = self.0.read().unwrap() {
                return frame.unwrap().code.into();
            }
        }
    }

    fn quiet_for(&mut self, time: Duration) {
        self.0.get_ref().wait(time);
        assert!(self.0.read().is_err(), "a message came without a change");
        self.0.get_ref().wait(Duration::from_secs(10));
    }
}

#[test]
fn a_change_reaches_the_other_person_within_a_second() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let items = Items::make(&mut ana, &workspace, "Website");
    let mut bo = ana.bring(&workspace, "bo", "member");
    let mut socket = connect(&server, &bo, &workspace).unwrap();
    let first = socket.revision();

    let start = Instant::now();
    let args = json!({ "id": items.task["id"], "lane_id": items.doing, "index": 0 });
    let moved = ana.call(&workspace, "move_task", args);
    let told = socket.revision_after(first);
    let seen = bo.call(&workspace, "task", json!({ "id": items.task["id"] })).ok();
    let took = start.elapsed();
    assert!(took < Duration::from_secs(1), "{took:?}");
    assert_eq!(seen["lane_id"], json!(items.doing));
    assert_eq!(moved.header("x-openboard-revision").unwrap().parse::<u64>().unwrap(), told);
    // Reading and refused calls tell nobody.
    ana.call(&workspace, "tasks", json!({ "project_id": items.project["id"] })).ok();
    ana.call(&workspace, "rename_project", json!({ "id": items.project["id"], "name": " " })).refused("invalid_input");
    socket.quiet_for(Duration::from_millis(1200));
}

#[test]
fn a_change_made_in_the_file_reaches_browsers_too() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let items = Items::make(&mut ana, &workspace, "Website");
    let mut socket = connect(&server, &ana, &workspace).unwrap();
    let first = socket.revision();
    // As the `openboard` command does on the server's machine.
    let file = ProjectStore::open(server.workspace_file(&workspace).to_string_lossy().into_owned()).unwrap();
    let start = Instant::now();
    file.create_task(items.todo.clone(), "From the command".into(), true).unwrap();
    let second = socket.revision_after(first);
    assert!(start.elapsed() < Duration::from_secs(2), "{:?}", start.elapsed());
    drop(socket);
    // With nobody following, the next answer notices.
    std::thread::sleep(Duration::from_millis(700));
    file.create_task(items.todo.clone(), "Another".into(), true).unwrap();
    let reply = ana.call(&workspace, "tasks", json!({ "project_id": items.project["id"] }));
    assert!(reply.header("x-openboard-revision").unwrap().parse::<u64>().unwrap() > second);
    // Following again works after the check for changes stopped.
    let mut socket = connect(&server, &ana, &workspace).unwrap();
    let third = socket.revision();
    file.create_task(items.todo, "A third".into(), true).unwrap();
    socket.revision_after(third);
}

#[test]
fn a_socket_closes_when_its_user_may_not_stay() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let mut bo = ana.bring(&workspace, "bo", "member");
    let bo_id = bo.user_id();
    let open = |client: &Client| {
        let mut socket = connect(&server, client, &workspace).unwrap();
        socket.revision();
        socket
    };
    let (staying, removed) = (open(&ana), open(&bo));
    ana.delete(&format!("/workspaces/{workspace}/members/{bo_id}")).ok();
    assert_eq!(removed.close_code(), 4403);
    assert_eq!(connect(&server, &bo, &workspace).unwrap().close_code(), 4403);

    let mut second = server.client();
    second.sign_in("ana@example.com", crate::support::PASSWORD).ok();
    let signed_out = open(&second);
    let before = second.clone();
    second.delete("/session").ok();
    assert_eq!(signed_out.close_code(), 4401);
    assert_eq!(connect(&server, &before, &workspace).unwrap().close_code(), 4401);
    assert_eq!(connect(&server, &server.client(), &workspace).unwrap().close_code(), 4401);

    // Another process ends the session; the socket finds out by itself.
    commands::reset_password(&server.config, "ana@example.com", "the new password\n".as_bytes()).unwrap();
    assert_eq!(staying.close_code(), 4401);
}

#[test]
fn a_socket_opens_only_from_the_servers_own_page() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let mut page = ana.clone();
    page.origin = Some("http://evil.example".into());
    assert_eq!(connect(&server, &page, &workspace).err(), Some(403));
    page.origin = None;
    assert!(connect(&server, &page, &workspace).is_ok());
}

#[test]
fn a_new_grant_has_clients_read_again() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let project = ana.call(&workspace, "create_project", json!({ "name": "Secret" })).ok();
    let mut bo = ana.bring(&workspace, "bo", "member");
    let mut socket = connect(&server, &bo, &workspace).unwrap();
    let first = socket.revision();
    let path = format!("/workspaces/{workspace}/grants/{}/{}", bo.user_id(), id(&project));
    ana.put(&path, json!({ "role": "none" })).ok();
    socket.revision_after(first);
}

#[test]
fn somebody_who_joins_shows_up_at_once() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let second = id(&ana.post("/workspaces", json!({ "name": "Second" })).ok()).to_string();
    let mut socket = connect(&server, &ana, &workspace).unwrap();
    let first = socket.revision();
    let mut bo = ana.bring(&workspace, "bo", "member");
    socket.revision_after(first);

    let mut socket = connect(&server, &ana, &second).unwrap();
    let first = socket.revision();
    let token = ana.invite(&second, "member");
    bo.post("/invites/accept", json!({ "token": token })).ok();
    let joined = socket.revision_after(first);
    // Who is in already changes nothing.
    let token = ana.invite(&second, "member");
    bo.post("/invites/accept", json!({ "token": token })).ok();
    let reply = ana.call(&second, "projects", json!({ "include_archived": true }));
    assert_eq!(reply.header("x-openboard-revision").unwrap().parse::<u64>().unwrap(), joined);
}

#[test]
fn stopping_the_server_closes_its_sockets() {
    let mut server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let mut socket = connect(&server, &ana, &workspace).unwrap();
    socket.revision();
    let start = Instant::now();
    let closing = std::thread::spawn(move || socket.close_code());
    server.stop();
    assert_eq!(closing.join().unwrap(), 1001);
    assert!(start.elapsed() < Duration::from_secs(8), "{:?}", start.elapsed());
}
