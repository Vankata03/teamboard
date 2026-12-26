//! Desktop apps: signed in with a token in place of the cookie.

use std::time::{Duration, Instant};

use openboard_server::commands;
use serde_json::{Value, json};

use crate::live::connect;
use crate::support::{CODE, Client, Items, PASSWORD, TestServer, id, new_account};

const ANA: &str = "ana@example.com";

fn devices(client: &mut Client) -> Vec<Value> {
    client.get("/me/devices").ok().as_array().unwrap().clone()
}

#[test]
fn setup_joining_and_signing_in_answer_a_token_and_no_cookie() {
    let server = TestServer::start();
    let device = |name: &str| json!({ "name": name });
    let mut ana = server.client();
    let mut setup = json!({ "code": CODE, "email": ANA, "name": "Ana", "password": PASSWORD, "workspace": "Team" });
    for wrong in [device(" "), device("a\nb"), device(&"x".repeat(101))] {
        setup["device"] = wrong;
        ana.post("/setup", setup.clone()).refused("invalid_input");
    }
    setup["device"] = device("Ana's Mac");
    let reply = ana.post("/setup", setup);
    assert_eq!(reply.header("set-cookie"), None);
    let answer = reply.ok();
    assert_eq!(answer["workspaces"][0]["role"], "owner");
    ana.take_token(&answer);
    let me = ana.get("/me").ok();
    assert_eq!((&me["user"], &me["token"]), (&answer["user"], &Value::Null));

    let workspace = ana.workspace();
    let invite = ana.invite(&workspace, "member");
    let mut body = new_account(&invite, "bo");
    body["device"] = device("Bo's PC");
    let mut bo = server.client();
    let reply = bo.post("/invites/join", body);
    assert_eq!(reply.header("set-cookie"), None);
    let answer = reply.ok();
    assert_eq!(answer["workspace_id"], json!(workspace));
    assert_ne!(answer["token"], json!(invite));
    bo.take_token(&answer);
    assert_eq!(bo.get("/me").ok()["user"]["handle"], "bo");

    let mut second = server.client().device(ANA, "Laptop");
    let names: Vec<_> = devices(&mut second).iter().map(|device| device["name"].clone()).collect();
    assert_eq!(names, ["Ana's Mac", "Laptop"]);

    // Like the cookie, the token is only in its owner's hands.
    let token = second.token.clone().unwrap();
    let mut stored = std::fs::read(server.config.data.join("server.sqlite")).unwrap();
    stored.extend(std::fs::read(server.config.data.join("server.sqlite-wal")).unwrap_or_default());
    assert!(!stored.windows(token.len()).any(|part| part == token.as_bytes()));
}

#[test]
fn a_request_with_a_token_ignores_the_cookie() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let bo = ana.bring(&workspace, "bo", "member");
    let mut both = bo.device("bo@example.com", "PC");
    both.cookie = ana.cookie.clone();
    assert_eq!(both.get("/me").ok()["user"]["handle"], "bo");

    // A header that is no use doesn't fall back to the cookie either.
    let token = both.token.take().unwrap();
    let mut wrong: Vec<Vec<String>> =
        ["", "Bearer", "Bearer ", "Bearer nobody", "nonsense"].map(|value| vec![value.to_string()]).into();
    wrong.extend([
        vec![token.clone()],
        vec![format!("Bearer {token} {token}")],
        vec![format!("Bearer {token}"), format!("Bearer {token}")],
    ]);
    for values in wrong {
        both.extra = values.iter().map(|value| ("Authorization".to_string(), value.clone())).collect();
        both.get("/me").refused("signed_out");
        both.call(&workspace, "projects", json!({ "include_archived": false })).refused("signed_out");
        assert_eq!(connect(&server, &both, &workspace).unwrap().close_code(), 4401, "{values:?}");
        // Nor does signing out end the cookie's session, or have the browser forget it.
        assert_eq!(both.delete("/session").header("set-cookie"), None);
        both.get("/server").ok();
    }
    // A proxy's own password check goes on every request of a browser, and changes nothing.
    both.extra = vec![("Authorization".into(), "Basic YTpi".into())];
    assert_eq!(both.get("/me").ok()["user"]["handle"], "ana");
    both.extra = vec![("Authorization".into(), format!("bearer {token}"))];
    assert_eq!(both.get("/me").ok()["user"]["handle"], "bo");
}

#[test]
fn the_rules_for_requests_hold_with_a_token() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let ana_id = ana.user_id();
    let bo = ana.bring(&workspace, "bo", "member");
    let mut device = bo.device("bo@example.com", "PC");
    let bo_id = device.user_id();
    let rename = json!({ "name": "Bo" });

    device.origin = Some("http://evil.example".into());
    device.patch("/me", rename.clone()).refused("forbidden");
    assert_eq!(connect(&server, &device, &workspace).err(), Some(403));
    device.origin = Some(server.config.public_url.clone());
    device.patch("/me", rename.clone()).ok();
    device.origin = None;
    device.send("PATCH", "/api/v1/me", &[("Content-Type", "text/plain")], "{}").refused("bad_call");
    device.extra = vec![("X-OpenBoard-User".into(), ana_id)];
    device.patch("/me", rename.clone()).refused("signed_out");
    device.extra = vec![("X-OpenBoard-User".into(), bo_id)];
    device.patch("/me", rename).ok();
}

#[test]
fn signing_in_again_replaces_only_the_session_of_the_same_kind() {
    let server = TestServer::start();
    let mut browser = server.owner();
    let sign_in = |device: Option<&str>| {
        let device = device.map(|name| json!({ "name": name }));
        json!({ "email": ANA, "password": PASSWORD, "device": device })
    };
    // From a browser: the page keeps its own session.
    let reply = browser.post("/session", sign_in(Some("Mac")));
    assert_eq!(reply.header("set-cookie"), None);
    let mut device = server.client();
    device.take_token(&reply.ok());
    browser.get("/me").ok();

    // A token without a name for the device would leave the new session in nobody's hands.
    device.post("/session", sign_in(None)).refused("bad_call");
    let mut old = device.clone();
    let answer = device.post("/session", sign_in(Some("Mac again"))).ok();
    device.take_token(&answer);
    old.get("/me").refused("signed_out");
    browser.get("/me").ok();
    let list = devices(&mut device);
    assert_eq!((list.len(), &list[0]["name"], &list[0]["current"]), (1, &json!("Mac again"), &json!(true)));
    // One that has ended doesn't stand in the way of a new one.
    old.post("/session", sign_in(Some("Old Mac"))).ok();
    assert_eq!(browser.post("/session", sign_in(None)).kind(), "ok");
}

#[test]
fn people_see_and_end_only_their_own_devices() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let mut bo = ana.bring(&workspace, "bo", "admin");
    let (mut mac, mut phone) = (ana.device(ANA, "Mac"), ana.device(ANA, "Phone"));
    let mut pc = bo.device("bo@example.com", "PC");
    server.client().get("/me/devices").refused("signed_out");

    let seen = devices(&mut ana);
    assert_eq!(seen.len(), 2, "browsers aren't in the list");
    assert!(seen.iter().all(|device| device["current"] == false));
    let mine = devices(&mut mac);
    assert_eq!((&mine[0]["current"], &mine[1]["current"]), (&json!(true), &json!(false)));
    assert!(mine[0]["last_used"].as_i64() >= mine[0]["created_at"].as_i64());
    assert_eq!(devices(&mut bo).len(), 1);

    // An id is no token, nor the hash the database keeps of one.
    let database = rusqlite::Connection::open(server.config.data.join("server.sqlite")).unwrap();
    let hashes: i64 = database
        .query_row("SELECT COUNT(*) FROM session WHERE token_hash = ?1", [id(&mine[0])], |row| row.get(0))
        .unwrap();
    assert_eq!(hashes, 0);
    let mut thief = mac.clone();
    thief.token = Some(id(&mine[0]).into());
    thief.get("/me").refused("signed_out");

    let path = |device: &Value| format!("/me/devices/{}", id(device));
    bo.delete(&path(&mine[1])).refused("not_found");
    phone.get("/me").ok();
    let socket = connect(&server, &phone, &workspace).unwrap();
    ana.delete(&path(&mine[1])).ok();
    assert_eq!(socket.close_code(), 4401);
    phone.get("/me").refused("signed_out");
    ana.delete(&path(&mine[1])).refused("not_found");
    // Its own is signing out.
    mac.delete(&path(&mine[0])).ok();
    mac.get("/me").refused("signed_out");
    pc.delete("/session").ok();
    pc.get("/me").refused("signed_out");
    ana.get("/me").ok();
    bo.get("/me").ok();
}

#[test]
fn a_new_password_and_a_removal_reach_devices_too() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let (mut mac, mut phone) = (ana.device(ANA, "Mac"), ana.device(ANA, "Phone"));
    let change = json!({ "current": PASSWORD, "password": "the new password" });
    mac.post("/me/password", change).ok();
    mac.get("/me").ok();
    phone.get("/me").refused("signed_out");
    ana.get("/me").refused("signed_out");
    commands::reset_password(&server.config, ANA, "the third password\n".as_bytes()).unwrap();
    mac.get("/me").refused("signed_out");

    ana.sign_in(ANA, "the third password").ok();
    let mut bo = ana.bring(&workspace, "bo", "member");
    let mut pc = bo.device("bo@example.com", "PC");
    let mut socket = connect(&server, &pc, &workspace).unwrap();
    socket.revision();
    ana.delete(&format!("/workspaces/{workspace}/members/{}", bo.user_id())).ok();
    assert_eq!(socket.close_code(), 4403);
    pc.call(&workspace, "projects", json!({ "include_archived": true })).refused("not_found");
    assert_eq!(pc.get("/me").ok()["workspaces"], json!([]), "still signed in, as in a browser");
}

#[test]
fn using_a_token_puts_its_end_off() {
    let server = TestServer::start();
    let ana = server.owner();
    let mut mac = ana.device(ANA, "Mac");
    let database = rusqlite::Connection::open(server.config.data.join("server.sqlite")).unwrap();
    let ends = || -> i64 {
        let sql = "SELECT expires_at FROM session WHERE device_id IS NOT NULL";
        database.query_row(sql, [], |row| row.get(0)).unwrap()
    };
    let day = 24 * 60 * 60 * 1000;
    let set = |end: i64| {
        database.execute("UPDATE session SET expires_at = ?1 WHERE device_id IS NOT NULL", [end]).unwrap();
    };
    let full = ends();
    set(full - 29 * day);
    let reply = mac.get("/me");
    assert_eq!(reply.header("set-cookie"), None);
    reply.ok();
    assert!(ends() >= full);
    set(full - 31 * day);
    mac.get("/me").refused("signed_out");
}

#[test]
fn a_device_follows_a_workspace() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = ana.workspace();
    let mac = ana.device(ANA, "Mac");
    let mut socket = connect(&server, &mac, &workspace).unwrap();
    let first = socket.revision();
    ana.call(&workspace, "create_project", json!({ "name": "Website" })).ok();
    socket.revision_after(first);
}

#[test]
fn the_server_says_what_it_speaks() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let about = server.client().get("/server").ok();
    assert_eq!(about["sync"], json!({ "min": 1, "max": 1 }));
    let workspace = ana.workspace();
    let export = ana.get(&format!("/workspaces/{workspace}/export")).json();
    assert!(about["core"].is_u64());
    assert_eq!(about["core"], export["version"]);
}

/// The folders of deleted workspaces.
fn deleted(server: &TestServer) -> Vec<std::path::PathBuf> {
    let Ok(entries) = std::fs::read_dir(server.config.data.join("deleted")) else { return Vec::new() };
    entries.map(|entry| entry.unwrap().path()).collect()
}

#[test]
fn a_device_shares_a_workspace_and_takes_it_back() {
    let mut server = TestServer::start();
    let mut ana = server.owner();
    let first = ana.workspace();
    let items = Items::make(&mut ana, &first, "Website");
    let export = ana.get(&format!("/workspaces/{first}/export")).text;
    let mut mac = ana.device(ANA, "Mac");
    let shared = id(&mac.post("/workspaces", json!({ "name": "Shared" })).ok()).to_string();
    let import = format!("/api/v1/workspaces/{shared}/import?mode=merge");
    let json = [("Content-Type", "application/json")];
    assert_eq!(mac.send("POST", &import, &json, &export).ok(), json!({ "projects": 1, "tasks": 2 }));
    assert_eq!(mac.call(&shared, "task", json!({ "id": items.task["id"] })).ok()["title"], items.task["title"]);

    let path = format!("/workspaces/{shared}");
    let mut bo = ana.bring(&shared, "bo", "admin");
    let invite = ana.invite(&shared, "member");
    bo.delete(&path).refused("forbidden");
    let mut cy = ana.bring(&first, "cy", "member");
    cy.delete(&path).refused("not_found");
    server.client().delete(&path).refused("signed_out");
    let mut socket = connect(&server, &bo, &shared).unwrap();
    socket.revision();

    let start = Instant::now();
    assert_eq!(mac.delete(&path).ok(), json!(null));
    assert!(start.elapsed() < Duration::from_secs(1), "{:?}", start.elapsed());
    assert_eq!(socket.close_code(), 4403);
    for client in [&mut mac, &mut bo] {
        client.delete(&path).refused("not_found");
        client.call(&shared, "projects", json!({ "include_archived": true })).refused("not_found");
        client.send("POST", &import, &json, &export).refused("not_found");
    }
    server.client().post("/invites/look", json!({ "token": invite })).refused("not_found");
    assert_eq!(bo.get("/me").ok()["workspaces"], json!([]));
    assert_eq!(mac.workspace(), first);

    // The files are kept, out of the server's way.
    assert!(!server.workspace_file(&shared).parent().unwrap().exists());
    let [kept] = &deleted(&server)[..] else { panic!("{:?}", deleted(&server)) };
    assert!(kept.file_name().unwrap().to_string_lossy().ends_with(&shared));
    let store = openboard_core::ProjectStore::open(kept.join("OpenBoard.sqlite").to_string_lossy().into()).unwrap();
    assert_eq!(store.projects(true).unwrap().len(), 1);
    drop(store);
    // It stays away after a restart, and the other workspace is as it was.
    server.stop();
    server.run();
    let mut again = server.client();
    again.token = mac.token.clone();
    again.call(&shared, "projects", json!({ "include_archived": true })).refused("not_found");
    assert_eq!(again.call(&first, "projects", json!({ "include_archived": true })).ok().as_array().unwrap().len(), 1);
}

#[test]
fn deleting_a_workspace_in_use_fails_nobody_with_a_fault() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let workspace = id(&ana.post("/workspaces", json!({ "name": "Busy" })).ok()).to_string();
    let kinds: Vec<String> = std::thread::scope(|scope| {
        let callers: Vec<_> = (0..6)
            .map(|index| {
                let (mut client, workspace) = (ana.clone(), workspace.clone());
                scope.spawn(move || {
                    let calls = (0..200).map(|call| {
                        let name = format!("P{index}x{call}");
                        client.call(&workspace, "create_project", json!({ "name": name })).kind()
                    });
                    calls.take_while(|kind| kind == "ok").count();
                    client.call(&workspace, "projects", json!({ "include_archived": true })).kind()
                })
            })
            .collect();
        std::thread::sleep(Duration::from_millis(200));
        ana.delete(&format!("/workspaces/{workspace}")).ok();
        callers.into_iter().map(|caller| caller.join().unwrap()).collect()
    });
    assert!(kinds.iter().all(|kind| kind == "not_found"), "{kinds:?}");
    assert_eq!(deleted(&server).len(), 1);
}
