//! The `openboard` command itself on a workspace that is on a team server.

#[allow(dead_code)]
#[path = "../../sync/tests/support/mod.rs"]
mod support;

use std::io::Write;
use std::process::{Command, Output, Stdio};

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
