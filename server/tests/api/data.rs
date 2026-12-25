use std::time::{Duration, Instant};

use openboard_core::ProjectStore;
use openboard_server::commands;
use serde_json::{Value, json};

use crate::support::{Items, PASSWORD, TestServer, id};

fn import(client: &mut crate::support::Client, workspace: &str, mode: &str, file: &str) -> crate::support::Reply {
    let path = format!("/api/v1/workspaces/{workspace}/import{mode}");
    client.send("POST", &path, &[("Content-Type", "application/json")], file)
}

#[test]
fn a_workspace_exports_and_imports_after_a_backup() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let export = owner.get(&format!("/workspaces/{workspace}/export"));
    assert_eq!(export.header("content-disposition"), Some("attachment; filename=\"OpenBoard.json\""));
    assert_eq!(export.header("cache-control"), Some("no-store"));
    assert_eq!(export.json()["tasks"].as_array().unwrap().len(), 2);

    let second = id(&owner.post("/workspaces", json!({ "name": "Second" })).ok()).to_string();
    let kept = id(&owner.call(&second, "create_project", json!({ "name": "Kept" })).ok()).to_string();
    let merged = import(&mut owner, &second, "?mode=merge", &export.text);
    assert!(merged.header("x-openboard-revision").is_some());
    assert_eq!(merged.ok(), json!({ "projects": 1, "tasks": 2 }));
    let names = |projects: Value| -> Vec<String> {
        projects.as_array().unwrap().iter().map(|project| project["name"].as_str().unwrap().to_string()).collect()
    };
    let list = json!({ "include_archived": true });
    let mut both = names(owner.call(&second, "projects", list.clone()).ok());
    both.sort();
    assert_eq!(both, ["Kept", "Website"]);
    import(&mut owner, &second, "?mode=replace", &export.text).ok();
    assert_eq!(names(owner.call(&second, "projects", list.clone()).ok()), ["Website"]);
    let history = owner.call(&second, "task_history", json!({ "task_id": items.task["id"] })).ok();
    assert!(history.as_array().unwrap().iter().all(|change| change["actor"] == "ana"));

    // Each import left the file as it was before it.
    let folder = server.workspace_file(&second).with_file_name("Backups");
    let mut backups: Vec<_> = std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()).collect();
    backups.sort();
    assert_eq!(backups.len(), 2);
    let before = ProjectStore::open(backups[0].to_string_lossy().into_owned()).unwrap();
    assert_eq!(before.projects(true).unwrap().iter().map(|p| p.id.clone()).collect::<Vec<_>>(), [kept]);

    import(&mut owner, &second, "?mode=merge", "{}").refused("import");
    import(&mut owner, &second, "", &export.text).refused("bad_call");
    import(&mut owner, &second, "?mode=burn", &export.text).refused("bad_call");
    let mut member = owner.bring(&second, "bo", "member");
    import(&mut member, &second, "?mode=merge", &export.text).refused("forbidden");
    member.get(&format!("/workspaces/{second}/export")).refused("forbidden");
    let one = member.get(&format!("/workspaces/{second}/export?project={}", id(&items.project)));
    assert_eq!(one.header("content-disposition"), Some("attachment; filename=\"OpenBoard-WEB.json\""));
    assert_eq!(one.json()["projects"].as_array().unwrap().len(), 1);
}

#[test]
fn a_failed_import_leaves_the_backups_alone() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let export = owner.get(&format!("/workspaces/{workspace}/export")).text;
    let folder = server.workspace_file(&workspace).with_file_name("Backups");
    let backups = || {
        let mut names: Vec<_> = std::fs::read_dir(&folder).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        names.sort();
        names
    };
    for _ in 0..10 {
        import(&mut owner, &workspace, "?mode=merge", &export).ok();
    }
    let good = backups();
    assert_eq!(good.len(), 10);
    for _ in 0..3 {
        import(&mut owner, &workspace, "?mode=merge", "{}").refused("import");
    }
    assert_eq!(backups(), good);
    import(&mut owner, &workspace, "?mode=merge", &export).ok();
    assert_eq!(backups()[..9], good[1..]);
    assert_eq!(backups().len(), 10);
}

#[test]
fn refusals_carry_the_revision_for_members_only() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let projects = json!({ "include_archived": true });
    let header = "x-openboard-revision";
    let expected = owner.call(&workspace, "projects", projects).header(header).unwrap().to_string();
    let json = [("Content-Type", "application/json")];
    let call = format!("/api/v1/workspaces/{workspace}/call/projects");
    let mut member = owner.bring(&workspace, "bo", "member");
    let expected: u64 = expected.parse().unwrap();
    let mut early = vec![
        owner.send("POST", &call, &json, "{"),
        import(&mut owner, &workspace, "", "{}"),
        import(&mut owner, &workspace, "?mode=merge&mode=merge", "{}"),
        owner.send("POST", &format!("/api/v1/workspaces/{workspace}/import?mode=merge"), &json, "\u{0}"),
        import(&mut member, &workspace, "?mode=merge", "{}"),
    ];
    early.push(owner.send("POST", &call, &json, &"x".repeat(2 * 1024 * 1024 + 1)));
    for reply in early {
        assert_ne!(reply.kind(), "ok");
        let revision: u64 = reply.header(header).unwrap_or_else(|| panic!("no revision: {reply:?}")).parse().unwrap();
        assert!(revision >= expected);
    }
    let second = id(&owner.post("/workspaces", json!({ "name": "Second" })).ok()).to_string();
    let path = format!("/api/v1/workspaces/{second}/call/projects");
    for reply in [
        member.send("POST", &path, &json, "{"),
        import(&mut member, &second, "", "{}"),
        server.client().send("POST", &call, &json, "{"),
    ] {
        assert_ne!(reply.kind(), "ok");
        assert_eq!(reply.header(header), None, "{reply:?}");
    }
}

/// The harness gives the server 8 threads for blocking work.
#[test]
fn a_busy_workspace_does_not_hold_up_another() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let busy = owner.workspace();
    let free = id(&owner.post("/workspaces", json!({ "name": "Free" })).ok()).to_string();
    let list = json!({ "include_archived": true });
    for workspace in [&busy, &free] {
        owner.call(workspace, "projects", list.clone()).ok();
    }
    // A write waits up to 5 seconds for this lock, and has the workspace meanwhile.
    let file = rusqlite::Connection::open(server.workspace_file(&busy)).unwrap();
    file.execute_batch("BEGIN IMMEDIATE").unwrap();
    std::thread::scope(|scope| {
        let mut writer = owner.clone();
        let writing = {
            let busy = busy.clone();
            scope.spawn(move || writer.call(&busy, "create_project", json!({ "name": "Late" })))
        };
        std::thread::sleep(Duration::from_millis(300));
        let waiting: Vec<_> = (0..40)
            .map(|_| {
                let (mut reader, busy, list) = (owner.clone(), busy.clone(), list.clone());
                scope.spawn(move || reader.call(&busy, "projects", list))
            })
            .collect();
        std::thread::sleep(Duration::from_millis(300));
        assert!(!writing.is_finished(), "the workspace isn't busy");
        let start = Instant::now();
        owner.call(&free, "projects", list.clone()).ok();
        owner.get("/me").ok();
        assert!(start.elapsed() < Duration::from_secs(1), "{:?}", start.elapsed());
        file.execute_batch("ROLLBACK").unwrap();
        writing.join().unwrap().ok();
        for reader in waiting {
            assert_eq!(reader.join().unwrap().ok().as_array().unwrap().len(), 1);
        }
    });
}

#[test]
fn an_import_may_be_larger_than_other_requests() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let mut file = owner.get(&format!("/workspaces/{workspace}/export")).json();
    file["projects"][0]["notes"] = json!("x".repeat(3 * 1024 * 1024));
    import(&mut owner, &workspace, "?mode=merge", &file.to_string()).ok();
    let projects = owner.call(&workspace, "projects", json!({ "include_archived": true })).ok();
    assert_eq!((id(&projects[0]), projects[0]["notes"].as_str().unwrap().len()), (id(&items.project), 3 * 1024 * 1024));
}

#[test]
fn everything_is_there_after_a_restart_and_revisions_go_on() {
    let mut server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let revision = |client: &mut crate::support::Client| -> u64 {
        let reply = client.call(&workspace, "tasks", json!({ "project_id": items.project["id"] }));
        let revision = reply.header("x-openboard-revision").unwrap().parse().unwrap();
        assert_eq!(reply.ok().as_array().unwrap().len(), 2);
        revision
    };
    let before = revision(&mut owner);
    assert_eq!(revision(&mut owner), before, "reading changes nothing");
    server.stop();
    server.run();
    let mut again = server.client();
    again.cookie = owner.cookie.clone();
    let after = revision(&mut again);
    assert!(after > before && after < 1 << 53, "{before} {after}");
    assert_eq!(again.get("/server").ok()["setup_needed"], false);
}

#[test]
fn a_backup_of_a_running_server_is_a_data_folder() {
    let mut server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let folder = server.config.data.with_extension("backup");
    assert_eq!(commands::backup(&server.config, &folder).unwrap(), 1);
    assert!(commands::backup(&server.config, &folder).unwrap_err().contains("isn't empty"));
    assert!(commands::health(&server.config).is_ok());

    let restored = TestServer::start_with(|config| config.data = folder);
    let mut client = restored.client();
    client.sign_in("ana@example.com", PASSWORD).ok();
    let task = client.call(&workspace, "task", json!({ "id": items.task["id"] })).ok();
    assert_eq!(task["title"], "Website first");
    server.stop();
    assert!(commands::health(&server.config).is_err());
    let nowhere = openboard_server::Config { data: "no-such-folder".into(), ..server.config.clone() };
    assert!(commands::backup(&nowhere, &server.config.data.join("x")).is_err());
    assert!(!nowhere.data.exists());
}

#[test]
fn a_lost_workspace_file_is_a_fault_not_an_empty_workspace() {
    let mut server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    server.stop();
    std::fs::remove_file(server.workspace_file(&workspace)).unwrap();
    server.run();
    let mut again = server.client();
    again.cookie = owner.cookie.clone();
    let reply = again.call(&workspace, "projects", json!({ "include_archived": true }));
    reply.refused("storage");
    assert!(!reply.text.contains("OpenBoard.sqlite"), "{reply:?}");
}
