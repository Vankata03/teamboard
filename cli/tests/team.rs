//! The `openboard` command itself on a workspace that is on a team server.

#[path = "../../sync/tests/support/mod.rs"]
mod support;

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use serde_json::{Value, json};
use support::{Desktop, TestServer};

fn openboard(desktop: &Desktop, arguments: &[&str], input: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_openboard"))
        .args(["--store", &desktop.path()])
        .args(arguments)
        .env("OPENBOARD_SECRETS", "file")
        .env("OPENBOARD_ACTOR", "claude")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
    child.wait_with_output().unwrap()
}

fn answer(output: &Output) -> Value {
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn claims_go_through_the_server_and_other_changes_stay_local() {
    let mut server = TestServer::start("command");
    let ana = server.owner();
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    // No app is open: the command has to do it alone.
    mac.hub.closed();
    mac.store().create_project("Website".into()).unwrap();

    // Made a moment ago, so the server hears of it with the claim.
    answer(&openboard(&mac, &["add", "WEB", "Header"], ""));
    let claimed = answer(&openboard(&mac, &["claim", "WEB-1", "--agent", "claude"], ""));
    assert_eq!(claimed["id"], "WEB-1");
    let key = claimed["claim"].as_str().unwrap();
    let projects = ana.call("projects", json!({ "include_archived": true }));
    let there = ana.call("tasks", json!({ "project_id": projects[0]["id"] }));
    assert_eq!((&there[0]["title"], &there[0]["agent_session"]), (&json!("Header"), &json!("working")));

    // MCP takes the same way.
    let call = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "update_task", "arguments": {
            "id": "WEB-1", "agent": "claude", "claim": key, "agent_session": "blocked"
        } }
    });
    let said = answer(&openboard(&mac, &["mcp"], &format!("{call}\n")));
    let there = ana.call("tasks", json!({ "project_id": projects[0]["id"] }));
    assert_eq!(there[0]["agent_session"], "blocked", "{said}");

    let batch = json!({ "tool": "claim_task", "args": { "id": "WEB-1", "agent": "claude" } });
    assert!(!openboard(&mac, &["batch"], &format!("{batch}\n")).status.success());

    server.stop();
    let refused = openboard(&mac, &["release", "WEB-1", "--agent", "claude", "--claim", key], "");
    assert_eq!(refused.status.code(), Some(1));
    let error = String::from_utf8_lossy(&refused.stderr);
    assert!(error.contains("needs a connection to the team server"), "{error}");
    answer(&openboard(&mac, &["edit", "WEB-1", "--title", "Offline"], ""));
    assert_eq!(mac.store().sync_pending().unwrap(), 1);
}

#[test]
fn mcp_answers_while_the_server_does_not() {
    let folder = support::folder("command-silent");
    // It takes connections and says nothing.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let desktop = Desktop::local(&folder, "mac");
    let store = desktop.store();
    let project = store.create_project("Website".into()).unwrap();
    support::add(&store, &project.id, "Header");
    openboard_sync::Tokens::for_store(&desktop.open().place.path).set("w", "u", "a-token").unwrap();
    let server = format!("http://{}", silent.local_addr().unwrap());
    let binding = openboard_core::sync::NewBinding { server, workspace: "w".into(), user: "u".into(), pushed: 0 };
    store.sync_bind(binding).unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_openboard"))
        .args(["--store", &desktop.path(), "mcp"])
        .env("OPENBOARD_SECRETS", "file")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (heard, answers) = std::sync::mpsc::channel();
    let out = BufReader::new(child.stdout.take().unwrap());
    std::thread::spawn(move || out.lines().map_while(Result::ok).for_each(|line| drop(heard.send(line))));
    let call = |id: u32, name: &str, arguments: Value| json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": arguments } });
    let mut stdin = child.stdin.take().unwrap();
    for message in [
        call(1, "claim_task", json!({ "id": "WEB-1", "agent": "claude" })),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }),
        call(3, "update_task", json!({ "id": "WEB-1", "title": "Meanwhile" })),
    ] {
        writeln!(stdin, "{message}").unwrap();
    }
    let said: Vec<Value> = (0..2)
        .map_while(|_| answers.recv_timeout(Duration::from_secs(10)).ok())
        .map(|line| serde_json::from_str(&line).unwrap())
        .collect();
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(said.iter().map(|answer| answer["id"].clone()).collect::<Vec<_>>(), [2, 3]);
    assert_eq!(said[1]["result"]["isError"], false, "{}", said[1]);
    drop(desktop);
    let _ = std::fs::remove_dir_all(folder);
}
