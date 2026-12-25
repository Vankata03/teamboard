use std::io::Cursor;

use openboard_server::commands;
use serde_json::json;

use crate::support::{CODE, PASSWORD, TestServer, new_account};

#[test]
fn setup_works_once_and_only_with_the_code() {
    let server = TestServer::start();
    let mut client = server.client();
    assert_eq!(client.get("/health").ok(), json!({ "status": "ok" }));
    assert_eq!(client.get("/server").ok()["setup_needed"], true);
    let body = |code: &str, email: &str, password: &str| json!({ "code": code, "email": email, "name": "Ana Maria", "password": password, "workspace": " Team " });
    client.post("/setup", body("wrong", "ana@example.com", PASSWORD)).refused("forbidden");
    client.post("/setup", body(CODE, "ana@example.com", "short")).refused("invalid_input");
    client.post("/setup", body(CODE, "not an email", PASSWORD)).refused("invalid_input");
    client.post("/setup", json!({ "code": CODE })).refused("bad_call");

    let me = client.post("/setup", body(CODE, "Ana@Example.com", PASSWORD)).ok();
    assert_eq!((&me["user"]["email"], &me["user"]["handle"]), (&json!("ana@example.com"), &json!("ana-maria")));
    assert_eq!(me["user"]["server_admin"], true);
    assert_eq!((&me["workspaces"][0]["name"], &me["workspaces"][0]["role"]), (&json!("Team"), &json!("owner")));
    assert_eq!(client.get("/me").ok(), me);
    assert_eq!(client.get("/server").ok()["setup_needed"], false);
    server.client().post("/setup", body(CODE, "eve@example.com", PASSWORD)).refused("conflict");
}

#[test]
fn only_one_of_many_setups_at_once_wins() {
    let server = TestServer::start();
    let kinds: Vec<String> = std::thread::scope(|scope| {
        let attempts: Vec<_> = (0..4)
            .map(|index| {
                let mut client = server.client();
                scope.spawn(move || {
                    let body = json!({ "code": CODE, "email": format!("u{index}@example.com"), "name": "U",
                        "password": PASSWORD, "workspace": "W" });
                    client.post("/setup", body).kind()
                })
            })
            .collect();
        attempts.into_iter().map(|attempt| attempt.join().unwrap()).collect()
    });
    assert_eq!(kinds.iter().filter(|kind| *kind == "ok").count(), 1, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|kind| *kind == "conflict").count(), 3, "{kinds:?}");
    // The losers' workspace files went with them.
    assert_eq!(std::fs::read_dir(server.config.data.join("workspaces")).unwrap().count(), 1);
}

#[test]
fn a_request_meant_for_another_user_does_nothing() {
    let server = TestServer::start();
    let mut ana = server.owner();
    let team = ana.workspace();
    let mut bob = ana.bring(&team, "bob", "member");
    let (ana_id, bob_id) = (ana.user_id(), bob.user_id());
    let project = ana.call(&team, "create_project", json!({ "name": "Website" })).ok();

    // A tab that Ana left open, after Bob signed in with the same browser.
    let mut tab = bob.clone();
    tab.extra = vec![("X-OpenBoard-User".into(), ana_id.clone())];
    let rename = json!({ "id": project["id"], "name": "Changed" });
    tab.call(&team, "rename_project", rename.clone()).refused("signed_out");
    tab.patch("/me", json!({ "name": "Changed" })).refused("signed_out");
    tab.get("/me").refused("signed_out");
    tab.delete("/session").refused("signed_out");
    assert_eq!(ana.call(&team, "projects", json!({ "include_archived": false })).ok()[0]["name"], "Website");
    assert_eq!(bob.get("/me").ok()["user"]["name"], "bob", "Bob is still signed in, with his name");

    // For the session's own user it's as if it weren't there, and signing in needs no user yet.
    tab.extra = vec![("X-OpenBoard-User".into(), bob_id)];
    tab.call(&team, "rename_project", rename).ok();
    let mut fresh = server.client();
    fresh.extra = vec![("X-OpenBoard-User".into(), ana_id)];
    fresh.get("/me").refused("signed_out");
    fresh.sign_in("ana@example.com", PASSWORD).ok();
    fresh.get("/me").ok();
}

#[test]
fn signing_in_and_out() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let mut client = server.client();
    client.get("/me").refused("signed_out");
    let wrong = client.sign_in("ana@example.com", "another password");
    let unknown = client.sign_in("nobody@example.com", PASSWORD);
    wrong.refused("invalid_input");
    assert_eq!((wrong.status, wrong.text), (unknown.status, unknown.text));

    let reply = client.sign_in(" ANA@example.com ", PASSWORD);
    let cookie = reply.header("set-cookie").unwrap().to_string();
    for part in ["openboard_session=", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"] {
        assert!(cookie.contains(part), "{cookie}");
    }
    assert!(!cookie.contains("Secure"));
    assert_eq!(reply.header("cache-control"), Some("no-store"));
    let old = client.clone();
    // Signing in again ends the browser's session before.
    client.sign_in("ana@example.com", PASSWORD).ok();
    old.clone().get("/me").refused("signed_out");

    let used = client.clone();
    assert_eq!(client.delete("/session").ok(), json!(null));
    assert_eq!(client.cookie, None);
    used.clone().get("/me").refused("signed_out");
    client.delete("/session").ok();
    owner.get("/me").ok();

    // Nothing in the database signs anybody in.
    let token = owner.cookie.as_ref().unwrap().split_once('=').unwrap().1.to_string();
    let mut stored = std::fs::read(server.config.data.join("server.sqlite")).unwrap();
    stored.extend(std::fs::read(server.config.data.join("server.sqlite-wal")).unwrap_or_default());
    let holds = |text: &str| stored.windows(text.len()).any(|part| part == text.as_bytes());
    assert!(holds("ana@example.com") && !holds(&token) && !holds(PASSWORD));
}

#[test]
fn cookies_are_secure_behind_https() {
    let server = TestServer::start_with(|config| config.public_url = "https://board.example.com".into());
    let mut owner = server.owner();
    let reply = owner.sign_in("ana@example.com", PASSWORD);
    assert!(reply.header("set-cookie").unwrap().ends_with("; Secure"));
    assert!(reply.header("content-security-policy").unwrap().contains("wss://board.example.com"));
}

#[test]
fn a_new_password_ends_the_other_sessions() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let mut other = server.client();
    other.sign_in("ana@example.com", PASSWORD).ok();
    let change = |current: &str, new: &str| json!({ "current": current, "password": new });
    owner.post("/me/password", change("wrong password", "the new password")).refused("invalid_input");
    owner.post("/me/password", change(PASSWORD, "short")).refused("invalid_input");
    other.get("/me").ok();
    owner.post("/me/password", change(PASSWORD, "the new password")).ok();
    owner.get("/me").ok();
    other.get("/me").refused("signed_out");
    other.sign_in("ana@example.com", PASSWORD).refused("invalid_input");
    other.sign_in("ana@example.com", "the new password").ok();

    // The command does it from another process, while the server runs.
    let reset = |email: &str, password: &str| commands::reset_password(&server.config, email, Cursor::new(password));
    assert!(reset("nobody@example.com", "the third password\n").is_err());
    assert!(reset("ana@example.com", "short\n").is_err());
    owner.get("/me").ok();
    reset("Ana@example.com", "the third password\r\n").unwrap();
    owner.get("/me").refused("signed_out");
    owner.sign_in("ana@example.com", "the third password").ok();
}

#[test]
fn people_change_their_name_but_not_their_handle() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let me = owner.patch("/me", json!({ "name": " Ana B. ", "handle": "eve" })).ok();
    assert_eq!((&me["user"]["name"], &me["user"]["handle"]), (&json!("Ana B."), &json!("ana")));
    owner.patch("/me", json!({ "name": "" })).refused("invalid_input");
}

#[test]
fn an_invite_works_once() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let token = owner.invite(&workspace, "member");
    let mut guest = server.client();
    assert_eq!(
        guest.post("/invites/look", json!({ "token": token })).ok(),
        json!({ "workspace": "Team", "role": "member", "invited_by": "Ana" })
    );
    // A refused account doesn't use it up.
    guest.post("/invites/join", new_account(&token, "ana")).refused("conflict");
    let mut taken = new_account(&token, "bo");
    taken["handle"] = json!("ana");
    guest.post("/invites/join", taken.clone()).refused("conflict");
    taken["handle"] = json!("Bo!");
    guest.post("/invites/join", taken).refused("invalid_input");

    let kinds: Vec<String> = std::thread::scope(|scope| {
        let attempts: Vec<_> = ["bo", "cy", "di"]
            .map(|name| {
                let (mut client, body) = (server.client(), new_account(&token, name));
                scope.spawn(move || client.post("/invites/join", body).kind())
            })
            .into_iter()
            .collect();
        attempts.into_iter().map(|attempt| attempt.join().unwrap()).collect()
    });
    assert_eq!(kinds.iter().filter(|kind| *kind == "ok").count(), 1, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|kind| *kind == "not_found").count(), 2, "{kinds:?}");
    assert_eq!(owner.get(&format!("/workspaces/{workspace}/members")).ok().as_array().unwrap().len(), 2);
    guest.post("/invites/look", json!({ "token": token })).refused("not_found");
}

#[test]
fn invites_are_listed_revoked_and_accepted_by_people_with_an_account() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let first = owner.workspace();
    let second = owner.post("/workspaces", json!({ "name": "Second" })).ok();
    let second = second["id"].as_str().unwrap().to_string();
    let mut bo = owner.bring(&first, "bo", "viewer");
    bo.post("/workspaces", json!({ "name": "Mine" })).refused("forbidden");

    let invites = format!("/workspaces/{second}/invites");
    let made = owner.post(&invites, json!({ "role": "member", "days": 1 })).ok();
    let invite = &made["invite"];
    assert_eq!(invite["expires_at"].as_i64().unwrap() - invite["created_at"].as_i64().unwrap(), 24 * 60 * 60 * 1000);
    assert_eq!(invite["created_by"], "ana");
    assert_eq!(owner.get(&invites).ok(), json!([invite]));
    assert!(!owner.get(&invites).text.contains(made["token"].as_str().unwrap()));
    for days in [0, 31] {
        owner.post(&invites, json!({ "role": "member", "days": days })).refused("invalid_input");
    }
    owner.delete(&format!("{invites}/{}", invite["id"].as_str().unwrap())).ok();
    owner.delete(&format!("{invites}/{}", invite["id"].as_str().unwrap())).refused("not_found");
    let accept = |token: &str| json!({ "token": token });
    bo.post("/invites/accept", accept(made["token"].as_str().unwrap())).refused("not_found");

    let token = owner.invite(&second, "member");
    server.client().post("/invites/accept", accept(&token)).refused("signed_out");
    let me = bo.post("/invites/accept", accept(&token)).ok();
    assert_eq!(me["workspaces"].as_array().unwrap().len(), 2);
    assert_eq!(me["workspace_id"], json!(second));
    // Somebody who is in already keeps their role, and the invite stays for whom it was meant.
    let token = owner.invite(&second, "owner");
    let me = bo.post("/invites/accept", accept(&token)).ok();
    assert_eq!(me["workspaces"][1]["role"], "member");
    assert_eq!(me["workspace_id"], json!(second));
    server.client().post("/invites/look", accept(&token)).ok();
    // A new account learns it too.
    let joined = server.client().post("/invites/join", new_account(&token, "cy")).ok();
    assert_eq!((&joined["workspace_id"], &joined["user"]["handle"]), (&json!(second), &json!("cy")));
}

#[test]
fn only_an_owner_deals_with_owners_and_admins() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let mut admin = owner.bring(&workspace, "admin", "admin");
    let mut other_admin = owner.bring(&workspace, "other", "admin");
    let mut member = owner.bring(&workspace, "member", "member");
    let members = format!("/workspaces/{workspace}/members");
    let path = |id: &str| format!("{members}/{id}");
    let (owner_id, admin_id, other_id, member_id) =
        (owner.user_id(), admin.user_id(), other_admin.user_id(), member.user_id());
    let role = |role: &str| json!({ "role": role });

    for (who, to) in [(&owner_id, "member"), (&other_id, "member"), (&member_id, "admin"), (&admin_id, "owner")] {
        admin.patch(&path(who), role(to)).refused("forbidden");
    }
    for who in [&owner_id, &other_id] {
        admin.delete(&path(who)).refused("forbidden");
    }
    for to in ["owner", "admin"] {
        admin.post(&format!("/workspaces/{workspace}/invites"), role(to)).refused("forbidden");
    }
    admin.patch(&path(&member_id), role("boss")).refused("bad_call");
    assert_eq!(admin.patch(&path(&member_id), role("viewer")).ok()["role"], "viewer");
    admin.patch(&path("nobody"), role("viewer")).refused("not_found");
    member.patch(&path(&member_id), role("member")).refused("forbidden");
    member.delete(&path(&admin_id)).refused("forbidden");
    for path in ["invites", "grants"] {
        member.get(&format!("/workspaces/{workspace}/{path}")).refused("forbidden");
    }
    member.patch(&format!("/workspaces/{workspace}"), json!({ "name": "Mine" })).refused("forbidden");
    let renamed = admin.patch(&format!("/workspaces/{workspace}"), json!({ "name": "Ours" })).ok();
    assert_eq!((&renamed["name"], &renamed["role"]), (&json!("Ours"), &json!("admin")));

    // Members leave by themselves, and it takes effect at once.
    assert_eq!(member.get(&members).ok().as_array().unwrap().len(), 4);
    member.delete(&path(&member_id)).ok();
    member.get(&members).refused("not_found");
    member.call(&workspace, "projects", json!({ "include_archived": true })).refused("not_found");
}

#[test]
fn a_workspace_keeps_an_owner() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let mut second = owner.bring(&workspace, "bo", "owner");
    let path = |id: &str| format!("/workspaces/{workspace}/members/{id}");
    let (first_id, second_id) = (owner.user_id(), second.user_id());
    // Both step down at once: one has to stay.
    let kinds = std::thread::scope(|scope| {
        let first = scope.spawn(|| owner.patch(&path(&first_id), json!({ "role": "member" })).kind());
        let other = scope.spawn(|| second.delete(&path(&second_id)).kind());
        [first.join().unwrap(), other.join().unwrap()]
    });
    assert_eq!(kinds.iter().filter(|kind| *kind == "ok").count(), 1, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|kind| *kind == "invalid_input").count(), 1, "{kinds:?}");
}

#[test]
fn changes_come_from_the_servers_own_page_as_json() {
    let server = TestServer::start();
    let mut owner = server.owner();
    for origin in ["http://evil.example", "null", "http://localhost:1"] {
        let mut page = owner.clone();
        page.origin = Some(origin.into());
        page.patch("/me", json!({ "name": "X" })).refused("forbidden");
        page.delete("/session").refused("forbidden");
        page.sign_in("ana@example.com", PASSWORD).refused("forbidden");
    }
    let mut script = owner.clone();
    script.origin = None;
    script.patch("/me", json!({ "name": "Ana" })).ok();
    for kind in ["text/plain", "application/x-www-form-urlencoded"] {
        owner.send("POST", "/api/v1/session", &[("Content-Type", kind)], "{}").refused("bad_call");
    }
    owner.send("DELETE", "/api/v1/session", &[], "").refused("bad_call");
    owner.get("/me").ok();
}

#[test]
fn wrong_requests_get_an_answer_in_the_apis_shape() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    owner.get("/nothing").refused("not_found");
    owner.put("/me", json!({})).refused("bad_call");
    owner.send("GET", "/api/v2/me", &[], "").refused("not_found");
    let json = [("Content-Type", "application/json")];
    owner.send("PATCH", "/api/v1/me", &json, "{").refused("bad_call");
    let large = format!("{{\"name\": \"{}\"}}", "x".repeat(2 * 1024 * 1024));
    owner.send("PATCH", "/api/v1/me", &json, &large).refused("too_large");
    owner.get("/workspaces/nope/members").refused("not_found");
    owner.call(&workspace, "drop_everything", json!({})).refused("bad_call");
    owner.call("..%2F..%2Fx", "projects", json!({ "include_archived": true })).refused("not_found");
    // What axum itself would refuse in plain text.
    owner.get(&format!("/workspaces/{workspace}/events")).refused("bad_call");
    owner.get("/workspaces/%ff/members").refused("bad_call");
    owner.call(&workspace, "%ff", json!({})).refused("bad_call");
    owner.get(&format!("/workspaces/{workspace}/export?project=a&project=b")).refused("bad_call");
    owner.post(&format!("/workspaces/{workspace}/import?mode=merge&mode=merge"), json!({})).refused("bad_call");
}

#[test]
fn guessing_a_password_is_limited_per_account_and_address() {
    let server = TestServer::start_with(|config| config.trust_proxy = true);
    let mut owner = server.owner();
    let mut client = server.client();
    for _ in 0..10 {
        client.sign_in("ana@example.com", "wrong password").refused("invalid_input");
    }
    let refused = client.sign_in("ana@example.com", PASSWORD);
    refused.refused("rate_limited");
    let wait: u64 = refused.header("retry-after").unwrap().parse().unwrap();
    assert!((1..=900).contains(&wait));
    // Somebody signed in isn't put out, but gets no more guesses either.
    owner.get("/me").ok();
    let change = json!({ "current": "wrong password", "password": "the new password" });
    owner.post("/me/password", change).refused("rate_limited");
    // Another account still signs in from the same address.
    client.sign_in("nobody@example.com", PASSWORD).refused("invalid_input");
    // The account's owner isn't locked out by somebody who guesses elsewhere.
    client.extra = vec![("X-Forwarded-For".to_string(), "203.0.113.1".to_string())];
    client.sign_in("ana@example.com", PASSWORD).ok();
}

#[test]
fn guessing_a_password_from_many_addresses_is_limited_too() {
    let server = TestServer::start_with(|config| config.trust_proxy = true);
    let _owner = server.owner();
    let from = |address: usize| vec![("X-Forwarded-For".to_string(), format!("203.0.113.{address}"))];
    std::thread::scope(|scope| {
        for address in 0..10 {
            let mut client = server.client();
            client.extra = from(address);
            scope.spawn(move || {
                for _ in 0..10 {
                    client.sign_in("ana@example.com", "wrong password").refused("invalid_input");
                }
            });
        }
    });
    let mut client = server.client();
    client.extra = from(10);
    client.sign_in("ana@example.com", PASSWORD).refused("rate_limited");
}

#[test]
fn attempts_on_a_locked_account_do_not_use_up_the_address() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    owner.bring(&workspace, "bo", "member");
    let mut client = server.client();
    for _ in 0..10 {
        client.sign_in("ana@example.com", "wrong password").refused("invalid_input");
    }
    for _ in 0..60 {
        client.sign_in("ana@example.com", "wrong password").refused("rate_limited");
    }
    client.sign_in("bo@example.com", PASSWORD).ok();
}

#[test]
fn guessing_codes_is_limited_per_address() {
    let server = TestServer::start_with(|config| config.trust_proxy = true);
    let mut client = server.client();
    let from = |address: &str| vec![("X-Forwarded-For".to_string(), address.to_string())];
    let guess = json!({ "code": "x", "email": "a@x", "name": "A", "password": PASSWORD, "workspace": "W" });
    for index in 0..10 {
        // What the client claims comes first; the proxy adds the real one last.
        client.extra = from(&format!("198.51.100.{index}, 203.0.113.9"));
        client.post("/setup", guess.clone()).refused("forbidden");
    }
    client.post("/setup", guess.clone()).refused("rate_limited");
    client.extra = from("203.0.113.10");
    client.post("/setup", guess).refused("forbidden");
    for _ in 0..30 {
        client.post("/invites/look", json!({ "token": "x" })).refused("not_found");
    }
    client.post("/invites/look", json!({ "token": "x" })).refused("rate_limited");
}
