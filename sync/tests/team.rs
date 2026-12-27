//! A team at work: desktop apps with the real engine, a browser, and a real server over TLS with its
//! certificate pinned. `docs/architecture/SYNC.md` says what has to come out.

mod support;

use std::time::{Duration, Instant};

use openboard_core::TaskStatus;
use openboard_sync::{Client, Phase, Replica, ServerAddress, SignedIn};
use serde_json::{Value, json};

use support::*;

const SECOND: Duration = Duration::from_secs(1);

/// A project with work items `one`, `two` and `three`, and the ids of the project and those.
fn project(browser: &Browser, name: &str) -> (String, Vec<String>) {
    let project = browser.call("create_project", json!({ "name": name }));
    let lanes = browser.call("lanes", json!({ "project_id": project["id"] }));
    let made = ["one", "two", "three"].map(|title| {
        let task = browser.call("create_task", json!({ "lane_id": lanes[1]["id"], "title": title, "at_top": false }));
        text(&task["id"]).to_string()
    });
    (text(&project["id"]).into(), made.to_vec())
}

#[test]
fn an_edit_reaches_everybody_within_a_second() {
    let server = TestServer::start("live");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    ana.bring("bo", "member");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let pc = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "bo", "pc");
    assert_same(&server, &ana, &mac, &[]);
    // The sockets connect with the first sync; give them a moment, as people do.
    std::thread::sleep(Duration::from_millis(500));

    let mut slowest = [Duration::ZERO; 3];
    for round in 0..8 {
        let title = format!("From the desktop {round}");
        mac.edit(&tasks[0], |task| task.title.clone_from(&title));
        let start = Instant::now();
        within(SECOND, "desktop to browser", || (ana.task(&tasks[0])["title"] == title.as_str()).then_some(()));
        slowest[0] = slowest[0].max(start.elapsed());
        within(SECOND, "desktop to desktop", || pc.task(&tasks[0]).filter(|task| task.title == title));
        slowest[1] = slowest[1].max(start.elapsed());

        let title = format!("From the browser {round}");
        ana.edit(&tasks[1], "title", json!(title)).unwrap();
        let start = Instant::now();
        for desktop in [&mac, &pc] {
            within(SECOND, "browser to desktop", || desktop.task(&tasks[1]).filter(|task| task.title == title));
        }
        slowest[2] = slowest[2].max(start.elapsed());
    }
    println!(
        "slowest of 8: desktop to browser {:?}, to desktop {:?}, browser to desktops {:?}",
        slowest[0], slowest[1], slowest[2]
    );
    for desktop in [&mac, &pc] {
        desktop.settled();
        assert_same(&server, &ana, desktop, &[]);
        assert_eq!(desktop.shell.lines.lock().unwrap().join("\n"), "");
    }
    let last = ana.call("task_history", json!({ "task_id": tasks[0] }));
    assert_eq!(last[0]["actor"], "ana");
}

#[test]
fn a_day_offline_ends_with_the_same_data_and_history_everywhere() {
    let server = TestServer::start("offline");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    ana.bring("bo", "member");
    let network = Network::to(&server);
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let pc = Desktop::joined(&server.folder, &server.at(network.address), &ana.workspace, "bo", "pc");
    let review = ana.call("create_lane", json!({ "project_id": website, "name": "Review", "status": "doing" }));
    mac.settled();
    pc.settled();

    network.down();
    pc.reaches(Phase::Offline);
    // The same field, everywhere; the last one made wins, whenever it arrives.
    let pause = || std::thread::sleep(Duration::from_millis(5));
    ana.edit(&tasks[0], "title", json!("Browser")).unwrap();
    pause();
    mac.edit(&tasks[0], |task| task.title = "Mac".into());
    pause();
    pc.edit(&tasks[0], |task| task.title = "Offline".into());
    pause();
    // Different fields of one item all stay.
    ana.edit(&tasks[1], "priority", json!("high")).unwrap();
    mac.edit(&tasks[1], |task| task.notes = "Notes from the Mac".into());
    pc.edit(&tasks[1], |task| task.due_date = Some("2027-01-02".into()));
    // The same number.
    let (at_mac, at_pc) = (add(&mac.store(), &website, "Fourth, Mac"), add(&pc.store(), &website, "Fourth, offline"));
    assert_eq!(at_mac.number, at_pc.number);
    // Deleted there, changed here afterwards.
    ana.call("delete_task", json!({ "id": tasks[2] }));
    pc.edit(&tasks[2], |task| task.title = "Changed after it was deleted".into());
    // A lane that goes while a card is moved there, and one that moves.
    pc.store().move_task(tasks[1].clone(), text(&review["id"]).into(), 0).unwrap();
    let done = lane(&pc.store(), &website, TaskStatus::Done);
    ana.call("delete_lane", json!({ "id": review["id"], "move_tasks_to": done }));
    mac.store().move_lane(done, 0).unwrap();
    pc.store().rename_project(website.clone(), "Website, renamed".into()).unwrap();
    mac.settled();
    // The state follows the store a moment later.
    within(SECOND, "unsent edits", || (pc.state().pending > 0).then_some(()));
    assert_eq!(pc.task(&tasks[0]).unwrap().title, "Offline");

    network.up();
    pc.ok("sync_now", json!({}));
    within(Duration::from_secs(10), "everything sent", || (pc.state().pending == 0).then_some(()));
    pc.settled();
    mac.settled();
    assert_same(&server, &ana, &mac, &[]);
    assert_same(&server, &ana, &pc, &[]);
    let first = ana.task(&tasks[0]);
    assert_eq!(first["title"], "Offline");
    let second = ana.task(&tasks[1]);
    assert_eq!((&second["priority"], &second["notes"]), (&json!("high"), &json!("Notes from the Mac")));
    assert_eq!(second["due_date"], "2027-01-02");
    let numbers = [&at_mac.id, &at_pc.id].map(|id| ana.task(id)["number"].as_i64().unwrap());
    assert_eq!(numbers, [at_mac.number, at_mac.number + 1]);
    assert_eq!(ana.task(&tasks[2]), Value::Null);
    let refused = pc.ok("refused", json!({}));
    assert!(
        refused.as_array().unwrap().iter().any(|change| change["value"] == "Changed after it was deleted"),
        "{refused}"
    );
}

#[test]
fn an_answer_that_gets_lost_changes_nothing_twice() {
    let server = TestServer::start("lost");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    let network = Network::to(&server);
    let mac = Desktop::joined(&server.folder, &server.at(network.address), &ana.workspace, "ana", "mac");
    // The edit needs the connection that is open: a new one gets no answer to its handshake. So the socket
    // has to be there before, or its failure is what uses it up.
    std::thread::sleep(Duration::from_millis(500));
    network.lose_answers();
    mac.edit(&tasks[0], |task| task.title = "Sent once".into());
    let made = add(&mac.store(), &website, "Made once");
    within(Duration::from_secs(10), "the change arrives", || {
        (ana.task(&made.id)["title"] == "Made once").then_some(())
    });
    mac.reaches(Phase::Offline);
    assert!(network.lost.load(std::sync::atomic::Ordering::SeqCst) > 0);
    assert!(mac.state().pending > 0);
    network.up();
    mac.settled();
    assert_same(&server, &ana, &mac, &[]);
    let history = ana.call("task_history", json!({ "task_id": tasks[0] }));
    let titles = history.as_array().unwrap().iter().filter(|entry| entry["field"] == "title").count();
    assert_eq!(titles, 1, "{history}");
    let all = ana.call("tasks", json!({ "project_id": website }));
    assert_eq!(all.as_array().unwrap().len(), 4);
    assert_eq!(mac.ok("refused", json!({})), json!([]));
}

#[test]
fn access_taken_away_while_offline() {
    let server = TestServer::start("access");
    let ana = server.owner();
    let (open, open_tasks) = project(&ana, "Open");
    let (secret, secret_tasks) = project(&ana, "Secret");
    let bo = ana.bring("bo", "member");
    let network = Network::to(&server);
    let pc = Desktop::joined(&server.folder, &server.at(network.address), &ana.workspace, "bo", "pc");
    network.down();
    pc.reaches(Phase::Offline);
    pc.edit(&secret_tasks[0], |task| task.title = "Too late".into());
    pc.edit(&open_tasks[0], |task| task.title = "Not allowed".into());
    let bo_id = &bo.me.user.id;
    for (project, role) in [(&secret, "none"), (&open, "viewer")] {
        ana.client.put::<Value>(&ana.path(&format!("/grants/{bo_id}/{project}")), &json!({ "role": role })).unwrap();
    }
    network.up();
    pc.settled();
    assert!(pc.task(&secret_tasks[0]).is_none());
    assert_eq!(pc.task(&open_tasks[0]).unwrap().title, "one");
    assert_same(&server, &ana, &pc, &[&secret]);
    let refused = pc.ok("refused", json!({}));
    let find = |value: &str| {
        let found = refused.as_array().unwrap().iter().find(|change| change["value"] == value);
        found.unwrap_or_else(|| panic!("{value} in {refused}")).clone()
    };
    assert_eq!(find("Too late")["project"], "");
    let shown = find("Not allowed");
    assert_eq!(
        (&shown["project"], &shown["item"], &shown["field"]),
        (&json!("Open"), &json!("OPE-1"), &json!("Title"))
    );
    assert_eq!(pc.state().refused, refused.as_array().unwrap().len());
    let known = pc.shell.places.lock().unwrap()[0].1.clone().unwrap();
    assert_eq!(known.read_only, [open]);

    let ids: Vec<&Value> = refused.as_array().unwrap().iter().map(|change| &change["id"]).collect();
    pc.ok("clear_refused", json!({ "ids": ids }));
    within(SECOND, "the count follows", || (pc.state().refused == 0).then_some(()));
    // And back again.
    ana.client.put::<Value>(&ana.path(&format!("/grants/{bo_id}/{secret}")), &json!({ "role": null })).unwrap();
    within(SECOND * 5, "the project is back", || pc.task(&secret_tasks[0]));
    pc.settled();
    assert_same(&server, &ana, &pc, &[]);
}

#[test]
fn removed_from_the_team_with_unsent_edits() {
    let server = TestServer::start("removed");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    let bo = ana.bring("bo", "member");
    let network = Network::to(&server);
    let pc = Desktop::joined(&server.folder, &server.at(network.address), &ana.workspace, "bo", "pc");
    network.down();
    pc.reaches(Phase::Offline);
    pc.edit(&tasks[0], |task| task.title = "Mine".into());
    ana.client.delete::<Value>(&ana.path(&format!("/members/{}", bo.me.user.id))).unwrap();
    network.up();
    pc.ok("sync_now", json!({}));
    let state = pc.reaches(Phase::Removed);
    assert!(state.pending > 0);
    pc.ok("leave", json!({ "keep": true, "leave_team": false }));
    assert!(pc.hub.state().is_none());
    assert_eq!(pc.task(&tasks[0]).unwrap().title, "Mine");
    // An ordinary local workspace, claims included.
    pc.store().claim_task(tasks[0].clone(), "claude".into(), None, false).unwrap();
    assert_eq!(ana.task(&tasks[0])["title"], "one");
}

#[test]
fn a_member_removed_while_connected_is_told_at_once() {
    let server = TestServer::start("removed-live");
    let ana = server.owner();
    project(&ana, "Website");
    let bo = ana.bring("bo", "member");
    let pc = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "bo", "pc");
    std::thread::sleep(Duration::from_millis(300));
    ana.client.delete::<Value>(&ana.path(&format!("/members/{}", bo.me.user.id))).unwrap();
    within(SECOND * 2, "removed", || (pc.state().phase == Phase::Removed).then_some(()));
    let folder = pc.open().place.path;
    pc.ok("leave", json!({ "keep": false, "leave_team": true }));
    assert!(!folder.exists());
}

#[test]
fn a_changed_password_asks_for_the_new_one() {
    let server = TestServer::start("password");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let body = json!({ "current": PASSWORD, "password": "another long password" });
    ana.client.post::<Value>("/api/v1/me/password", &body).unwrap();
    mac.reaches(Phase::SignedOut);
    mac.edit(&tasks[0], |task| task.title = "While signed out".into());
    assert_eq!(mac.kind("members", json!({})), "signed_out");
    assert_eq!(mac.kind("sign_in_again", json!({ "password": PASSWORD })), "invalid_input");
    mac.ok("sign_in_again", json!({ "password": "another long password" }));
    mac.settled();
    assert_eq!(ana.task(&tasks[0])["title"], "While signed out");
    assert_same(&server, &ana, &mac, &[]);
}

#[test]
fn a_server_that_restarts_and_one_restored_from_a_backup() {
    let mut server = TestServer::start("restore");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    ana.bring("bo", "member");
    let pc = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "bo", "pc");
    // Everybody signed in, so the backup knows their sessions.
    let backup = server.folder.join("backup");
    server.stop();
    mac.reaches(Phase::Offline);
    copy(&server.data(), &backup);
    server.run();
    mac.settled();
    pc.settled();

    mac.edit(&tasks[0], |task| task.title = "After the backup".into());
    add(&mac.store(), &website, "Made after the backup");
    mac.settled();
    pc.settled();
    assert_eq!(pc.task(&tasks[0]).unwrap().title, "After the backup");
    server.stop();
    // Made while the server is away, and still to be sent.
    pc.edit(&tasks[1], |task| task.title = "Unsent".into());
    std::fs::remove_dir_all(server.data()).unwrap();
    copy(&backup, &server.data());
    server.run();
    pc.settled();
    mac.settled();
    pc.settled();
    // The restored server is right about everything it had answered for.
    assert_eq!(ana.task(&tasks[0])["title"], "one");
    assert_eq!(ana.task(&tasks[1])["title"], "Unsent");
    assert_same(&server, &ana, &mac, &[]);
    assert_same(&server, &ana, &pc, &[]);
    mac.edit(&tasks[2], |task| task.title = "And on it goes".into());
    mac.settled();
    pc.settled();
    assert_same(&server, &ana, &pc, &[]);
}

fn copy(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy(&entry.path(), &target)
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn a_local_workspace_is_shared_with_its_history_and_left_again() {
    let server = TestServer::start("share");
    let ana = server.owner();
    let mac = Desktop::local(&server.folder, "mac");
    let store = mac.store();
    let project = store.create_project("Private".into()).unwrap();
    let task = add(&store, &project.id, "Old title");
    mac.edit(&task.id, |task| task.title = "New title".into());
    store.archive_task(add(&store, &project.id, "Archived").id).unwrap();
    assert!(mac.hub.state().is_none());
    assert_eq!(mac.kind("members", json!({})), "invalid_input");

    let visit = mac.sign_in(&server.address(), "ana");
    mac.ok("share", json!({ "visit": visit, "name": "Shared" }));
    mac.ok("leave_visit", json!({ "visit": visit }));
    mac.settled();
    let shared = Browser {
        workspace: mac.store().sync_binding().unwrap().unwrap().workspace,
        client: ana.client.clone(),
        me: ana.me.clone(),
    };
    assert_same(&server, &shared, &mac, &[]);
    let history = shared.call("task_history", json!({ "task_id": task.id }));
    let titles: Vec<&str> =
        history.as_array().unwrap().iter().filter(|e| e["field"] == "title").map(|e| text(&e["old_value"])).collect();
    assert_eq!(titles, ["Old title"]);
    assert_eq!(mac.kind("share", json!({ "visit": visit, "name": "Again" })), "signed_out");

    // A second computer, then edits from both.
    let pc = Desktop::joined(&server.folder, &server.address(), &shared.workspace, "ana", "pc");
    pc.edit(&task.id, |task| task.notes = "From the PC".into());
    pc.settled();
    mac.settled();
    assert_eq!(mac.task(&task.id).unwrap().notes, "From the PC");

    // Leaving sends what is pending, and what comes after stays here.
    mac.store().rename_project(project.id.clone(), "Sent on leaving".into()).unwrap();
    mac.ok("leave", json!({ "keep": true, "leave_team": false }));
    assert_eq!(shared.call("projects", json!({ "include_archived": true }))[0]["name"], "Sent on leaving");
    mac.edit(&task.id, |task| task.title = "Local again".into());
    assert_eq!(shared.task(&task.id)["title"], "New title");
    // The session went with it; the PC's stays.
    let devices = pc.ok("devices", json!({}));
    assert_eq!(devices.as_array().unwrap().iter().filter(|device| device["current"] == true).count(), 1);
    assert_eq!(devices.as_array().unwrap().len(), 2, "{devices}");
}

#[test]
fn a_local_workspace_moves_to_the_server_in_the_app() {
    let server = TestServer::start("host-share");
    let mac = Desktop::local(&server.folder, "mac");
    let project = mac.store().create_project("Private".into()).unwrap();
    let task = add(&mac.store(), &project.id, "Mine");
    let place = mac.open().place;
    mac.hub.host(server.address(), CODE, &account("ana"), "Studio", true).unwrap();
    mac.settled();
    assert_eq!(mac.open().place.id, place.id);
    let visit = mac.ok("sign_in", json!({
        "server": server.address().url(), "cert": server.address().cert(), "email": "ana@example.com", "password": PASSWORD
    }));
    let there = visit["workspaces"].as_array().unwrap();
    assert_eq!((there.len(), &there[0]["name"]), (1, &json!("Studio")));
    let known = mac.shell.places.lock().unwrap()[0].1.clone().unwrap();
    assert_eq!((json!(known.workspace_id), known.name.as_str()), (there[0]["id"].clone(), "Studio"));
    let pc = Desktop::joined(&server.folder, &server.address(), &known.workspace_id, "ana", "pc");
    assert_eq!(pc.task(&task.id).unwrap().title, "Mine");
}

#[test]
fn a_new_workspace_on_the_server_in_the_app() {
    let server = TestServer::start("host-new");
    let mac = Desktop::new(&server.folder, "mac");
    mac.hub.host(server.address(), CODE, &account("ana"), "Studio", false).unwrap();
    mac.settled();
    mac.store().create_project("First".into()).unwrap();
    mac.settled();
    assert_eq!(mac.ok("me", json!({}))["workspaces"][0]["name"], "Studio");
}

#[test]
fn a_role_that_changes_shows_without_an_edit() {
    let server = TestServer::start("role");
    let ana = server.owner();
    let (website, _) = project(&ana, "Website");
    let bo = ana.bring("bo", "member");
    let pc = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "bo", "pc");
    let path = ana.path(&format!("/grants/{}/{website}", bo.me.user.id));
    ana.client.put::<Value>(&path, &json!({ "role": "viewer" })).unwrap();
    within(SECOND * 3, "read-only", || {
        let known = pc.shell.places.lock().unwrap()[0].1.clone()?;
        (known.read_only == [website.clone()]).then_some(())
    });
}

#[test]
fn a_share_that_fails_leaves_the_workspace_as_it_was() {
    let server = TestServer::start("share-fails");
    let ana = server.owner();
    ana.bring("bo", "member");
    let pc = Desktop::local(&server.folder, "pc");
    pc.store().create_project("Private".into()).unwrap();
    let visit = pc.sign_in(&server.address(), "bo");
    assert_eq!(pc.kind("share", json!({ "visit": visit, "name": "Shared" })), "forbidden");
    assert!(pc.store().sync_binding().unwrap().is_none());
    pc.store().create_project("Another".into()).unwrap();
}

#[test]
fn claims_from_two_devices() {
    let server = TestServer::start("claims");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    ana.bring("bo", "member");
    let network = Network::to(&server);
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let pc = Desktop::joined(&server.folder, &server.at(network.address), &ana.workspace, "bo", "pc");
    let tool = |desktop: &Desktop, tool: &str, args: Value| {
        openboard_sync::claims::call_tool(&desktop.store(), &desktop.path(), tool, &args)
    };
    for round in 1..=3 {
        let id = format!("WEB-{round}");
        let claim = |desktop: &Desktop| tool(desktop, "claim_task", json!({ "id": id, "agent": "claude" }));
        let (first, second) = std::thread::scope(|scope| {
            let other = scope.spawn(|| claim(&pc));
            (claim(&mac), other.join().unwrap())
        });
        assert!(first.is_ok() != second.is_ok(), "{first:?} {second:?}");
        let (won, holder) = if let Ok(won) = &first { (won, &mac) } else { (second.as_ref().unwrap(), &pc) };
        assert_eq!((&won["status"], &won["agent_session"]), (&json!("doing"), &json!("working")));
        for desktop in [&mac, &pc] {
            within(SECOND * 2, "the claim shows", || {
                desktop.task(&tasks[round - 1]).filter(|task| task.agent == "claude" && task.agent_session.holds())
            });
        }
        let release = json!({ "id": id, "agent": "claude", "claim": won["claim"] });
        let session = json!({ "id": id, "agent_session": "blocked", "agent": "claude", "claim": won["claim"], "append_notes": "Stuck" });
        assert_eq!(tool(holder, "update_task", session).unwrap()["agent_session"], "blocked");
        tool(holder, "release_task", release).unwrap();
    }
    // Nothing claims behind the server's back, and nothing claims without it.
    assert!(mac.store().claim_task(tasks[0].clone(), "claude".into(), None, false).is_err());
    network.down();
    let refused = tool(&pc, "claim_task", json!({ "id": "WEB-1", "agent": "claude" })).unwrap_err().to_string();
    assert!(refused.starts_with("Claiming needs a connection to the team server."), "{refused}");
    // The app hands back what an agent left.
    let claimed = tool(&mac, "claim_task", json!({ "id": "WEB-1", "agent": "claude" })).unwrap();
    assert!(!text(&claimed["claim"]).is_empty());
    let released = mac.ok("release_task", json!({ "id": tasks[0], "agent": "claude" }));
    assert_eq!((&released["agent"], &released["agent_session"]), (&json!(""), &json!("")));
    assert_eq!(ana.task(&tasks[0])["agent_session"], "idle");
    assert_eq!(ana.call("task_history", json!({ "task_id": tasks[0] }))[0]["actor"], "ana");
}

#[test]
fn a_lost_claim_answer_still_gives_the_key() {
    let server = TestServer::start("lost-claim");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let (store, path) = (mac.store(), mac.path());
    let claim = |claim: Option<&str>| {
        let args = json!({ "id": "WEB-1", "agent": "claude", "claim": claim });
        openboard_sync::claims::call_tool(&store, &path, "claim_task", &args)
    };
    // The key is the client's own, so asking twice is one claim.
    let first = claim(None).unwrap();
    let again = claim(first["claim"].as_str()).unwrap();
    assert_eq!(first["claim"], again["claim"]);
    assert!(claim(None).is_err());
    let history = ana.call("task_history", json!({ "task_id": tasks[0] }));
    assert_eq!(history.as_array().unwrap().iter().filter(|entry| entry["field"] == "agent").count(), 1, "{history}");
}

#[test]
fn a_copied_store_takes_a_device_id_of_its_own() {
    let server = TestServer::start("copy");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let path = mac.open().place.path;
    let folder = path.parent().unwrap().to_path_buf();
    // As a backup tool does it, with nothing open.
    mac.hub.closed();
    *mac.shell.open.lock().unwrap() = None;
    let copied = server.folder.join("copied");
    copy(&folder, &copied);

    let open =
        |path: &std::path::Path| openboard_core::ProjectStore::open(path.to_string_lossy().into_owned()).unwrap();
    let (one, two) = (open(&path), open(&copied.join("OpenBoard.sqlite")));
    let device = one.device().unwrap();
    assert_eq!(two.device().unwrap(), device);
    add(&one, &website, "From the original");
    add(&two, &website, "From the copy");
    let mut replicas = Vec::new();
    for (store, path) in [(&one, path.clone()), (&two, copied.join("OpenBoard.sqlite"))] {
        let replica = Replica::new(store.clone(), &path).unwrap();
        replica.sync(&mut |_| {}).unwrap();
        replicas.push(replica);
    }
    replicas[0].sync(&mut |_| {}).unwrap();
    assert_eq!(one.device().unwrap(), device);
    assert_ne!(two.device().unwrap(), device);
    let titles: Vec<String> = one.tasks(website).unwrap().into_iter().map(|task| task.title).collect();
    assert!(titles.contains(&"From the copy".into()) && titles.contains(&"From the original".into()), "{titles:?}");
    assert_eq!(titles.len(), tasks.len() + 2);
}

#[test]
fn two_processes_sync_one_store() {
    let server = TestServer::start("two");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let other = second_engine(&mac);
    for round in 0..30 {
        mac.edit(&tasks[round % 3], |task| task.title = format!("Round {round}"));
        ana.edit(&tasks[(round + 1) % 3], "notes", json!(format!("Note {round}"))).unwrap();
        if round % 10 == 0 {
            add(&mac.store(), &website, &format!("Made in {round}"));
        }
        other.wake();
        std::thread::sleep(Duration::from_millis(20));
    }
    mac.settled();
    other.stop();
    mac.settled();
    assert_same(&server, &ana, &mac, &[]);
    assert_eq!(mac.ok("refused", json!({})), json!([]));
    assert_eq!(ana.call("tasks", json!({ "project_id": website })).as_array().unwrap().len(), 6);
}

#[test]
fn a_long_absence_goes_out_in_parts() {
    let server = TestServer::start("large");
    let ana = server.owner();
    let (website, _) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    mac.hub.closed();
    let store = mac.store();
    for number in 0..700 {
        add(&store, &website, &format!("Item {number}"));
    }
    mac.hub.opened(mac.open()).unwrap();
    within(SECOND * 60, "all of it sent", || {
        (mac.state().phase == Phase::Synced && mac.state().pending == 0).then_some(())
    });
    assert_eq!(ana.call("tasks", json!({ "project_id": website })).as_array().unwrap().len(), 703);
    assert_eq!(mac.ok("refused", json!({})), json!([]));
    assert_same(&server, &ana, &mac, &[]);
}

#[test]
fn a_change_too_large_for_the_server_is_refused_and_the_rest_goes_out() {
    let server = TestServer::start("giant");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    mac.hub.closed();
    mac.edit(&tasks[0], |task| task.notes = "long ".repeat(1024 * 1024));
    mac.edit(&tasks[2], |task| task.notes = "x".repeat(17 * 1024 * 1024));
    mac.edit(&tasks[2], |task| task.title = "After the giant".into());
    mac.hub.opened(mac.open()).unwrap();
    within(SECOND * 60, "all of it sent", || {
        (mac.state().phase == Phase::Synced && mac.state().pending == 0).then_some(())
    });
    let third = ana.task(&tasks[2]);
    assert_eq!((&third["title"], &third["notes"]), (&json!("After the giant"), &json!("")));
    assert_eq!(mac.task(&tasks[2]).unwrap().notes, "");
    let refused = mac.ok("refused", json!({}));
    assert_eq!(refused[0]["reason"], "This change is too large for the team server.");
    assert_same(&server, &ana, &mac, &[]);
}

#[test]
fn the_form_before_joining() {
    let server = TestServer::start("form");
    let desktop = Desktop::new(&server.folder, "mac");
    let address = server.address();
    let args = |more: Value| {
        let mut args = json!({ "server": address.url(), "cert": format!("sha256:{}", server.fingerprint) });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        args
    };
    // Its own certificate means nothing to the system. Without a scheme it's https all the same.
    assert_eq!(desktop.kind("look", json!({ "link": address.url().replace("https://", "") })), "untrusted");
    assert_eq!(desktop.kind("look", json!({ "link": address.url() })), "untrusted");
    let set_up = args(json!({
        "code": "test-setup-code", "email": "ana@example.com", "name": "Ana", "password": PASSWORD, "workspace": "Team"
    }));
    let visit = desktop.ok("set_up", set_up);
    assert_eq!((&visit["can_create"], &visit["workspaces"][0]["name"]), (&json!(true), &json!("Team")));
    assert_eq!(visit["workspace_id"], visit["workspaces"][0]["id"]);
    assert!(!visit.to_string().contains("token"));
    let join = json!({ "visit": visit["visit"], "workspace_id": visit["workspace_id"] });
    desktop.ok("join", join.clone());
    assert_eq!(desktop.kind("join", join), "conflict");
    desktop.settled();

    let made = desktop.ok("create_invite", json!({ "role": "member", "days": 7 }));
    let link = text(&made["link"]);
    assert!(link.starts_with("teamboard://join?server=https%3A%2F%2F127.0.0.1"), "{link}");
    let other = Desktop::new(&server.folder, "pc");
    let found = other.ok("look", json!({ "link": link }));
    assert_eq!((&found["invite"]["workspace"], &found["invite"]["role"]), (&json!("Team"), &json!("member")));
    assert_eq!((&found["setup_needed"], &found["server"]), (&json!(false), &json!(address.url())));
    let sign_up = json!({
        "server": found["server"], "cert": found["cert"], "invite": found["invite"]["token"],
        "email": "bo@example.com", "name": "Bo", "password": PASSWORD
    });
    let visit = other.ok("sign_up", sign_up);
    assert_eq!(visit["can_create"], false);
    other.ok("leave_visit", json!({ "visit": visit["visit"] }));
    assert_eq!(other.kind("look", json!({ "link": link })), "not_found");

    assert_eq!(desktop.ok("members", json!({})).as_array().unwrap().len(), 2);
    assert_eq!(desktop.ok("me", json!({}))["user"]["handle"], "ana");
    desktop.ok("rename_workspace", json!({ "name": "Renamed" }));
    // The list has it by the time of the answer.
    let known = || desktop.shell.places.lock().unwrap()[0].1.clone().unwrap();
    assert_eq!(known().name, "Renamed");
    desktop.ok("rename", json!({ "name": "Ana Maria" }));
    assert_eq!(known().user.name, "Ana Maria");
    assert_eq!((&json!(known().workspace_id), known().role.as_str()), (&visit["workspace_id"], "owner"));
    assert_eq!(desktop.kind("host_status", json!({})), "bad_call");
    assert_eq!(desktop.kind("set_grant", json!({ "user_id": "u", "project_id": "p" })), "bad_call");
    assert_eq!(desktop.kind("leave", json!({})), "bad_call");
    assert_eq!(desktop.ok("team_state", json!({}))["phase"], "synced");
}

/// What answers in place of the server.
#[test]
fn only_the_pinned_certificate_gets_the_token() {
    let mut server = TestServer::start("pin");
    let ana = server.owner();
    let (_, tasks) = project(&ana, "Website");
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    server.stop();
    // The same address with a new certificate, as an impostor has it.
    for file in ["certificate.pem", "key.pem"] {
        std::fs::remove_file(server.data().join(file)).unwrap();
    }
    server.run();
    let state = mac.reaches(Phase::Untrusted);
    assert!(state.message.unwrap().contains("doesn't have the certificate"));
    mac.edit(&tasks[0], |task| task.title = "Not for an impostor".into());
    mac.ok("sync_now", json!({}));
    std::thread::sleep(Duration::from_millis(500));
    assert!(mac.state().pending > 0);
    let trusting = Client::new(server.address()).unwrap();
    let ana = SignedIn::with_password(&trusting, "ana@example.com", PASSWORD).unwrap();
    let path = format!("/api/v1/workspaces/{}/call/task", mac.store().sync_binding().unwrap().unwrap().workspace);
    assert_eq!(ana.client.post::<Value>(&path, &json!({ "id": tasks[0] })).unwrap()["title"], "one");
}

#[test]
fn what_is_no_team_server_is_said_to_be_none() {
    use std::io::{Read, Write};
    folder("nothing");
    let kind = |answer: &'static str| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = ServerAddress::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let asked = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut head = [0; 4096];
            let read = stream.read(&mut head).unwrap();
            stream.write_all(answer.as_bytes()).unwrap();
            String::from_utf8_lossy(&head[..read]).into_owned()
        });
        let client = Client::new(address).unwrap().signed_in("secret-token", "u").unwrap();
        let error = client.get::<Value>("/api/v1/me").unwrap_err();
        assert!(asked.join().unwrap().to_ascii_lowercase().contains("authorization: bearer secret-token"));
        assert!(!format!("{error:?}").contains("secret-token"));
        error.kind.into_owned()
    };
    assert_eq!(kind("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n<html>"), "offline");
    // Followed, it would hand the token to whoever is at the other end.
    assert_eq!(kind("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/\r\nContent-Length: 0\r\n\r\n"), "offline");
    assert_eq!(kind("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"), "offline");
    assert_eq!(kind("HTTP/1.1 413 Too Large\r\nContent-Length: 0\r\n\r\n"), "too_large");
    assert_eq!(kind("nonsense\r\n\r\n"), "offline");
    let error = "HTTP/1.1 409 Conflict\r\nContent-Length: 52\r\n\r\n{\"error\":{\"kind\":\"device_conflict\",\"message\":\"No.\"}}";
    assert_eq!(kind(error), "device_conflict");
}

#[test]
fn a_grant_that_changes_while_others_edit_shows_soon() {
    let server = TestServer::start("role-busy");
    let ana = server.owner();
    let (website, tasks) = project(&ana, "Website");
    let bo = ana.bring("bo", "member");
    let pc = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "bo", "pc");
    std::thread::sleep(Duration::from_millis(500));
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        for task in &tasks {
            let (ana, done) = (&ana, &done);
            scope.spawn(move || {
                let mut round = 0;
                while !done.load(std::sync::atomic::Ordering::SeqCst) {
                    round += 1;
                    ana.edit(task, "title", json!(format!("Round {round}"))).unwrap();
                }
            });
        }
        let stop = Done(&done);
        let known = || pc.shell.places.lock().unwrap()[0].1.clone().unwrap();
        for (what, role) in [("read-only", json!("viewer")), ("a member again", Value::Null)] {
            std::thread::sleep(Duration::from_millis(300));
            let path = ana.path(&format!("/grants/{}/{website}", bo.me.user.id));
            ana.client.put::<Value>(&path, &json!({ "role": role })).unwrap();
            let expected: &[String] = if role.is_null() { &[] } else { std::slice::from_ref(&website) };
            let (_, took) = within(SECOND * 2, what, || (known().read_only == expected).then_some(()));
            println!("{what} after {took:?}");
        }
        ana.client.patch::<Value>(&ana.path(""), &json!({ "name": "Renamed" })).unwrap();
        within(SECOND * 2, "the new name", || (known().name == "Renamed").then_some(()));
        drop(stop);
    });
}

/// Ends the other thread also when a check fails.
struct Done<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for Done<'_> {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[test]
fn sharing_keeps_everything_a_local_workspace_has() {
    let server = TestServer::start("share-all");
    server.owner();
    let mac = Desktop::local(&server.folder, "mac");
    let sample = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../samples/sample-data.json")).unwrap();
    let store = mac.store();
    store.import_json(sample, openboard_core::ImportMode::Merge).unwrap();
    for project in store.projects(true).unwrap() {
        for task in store.tasks(project.id.clone()).unwrap().iter().take(3) {
            mac.edit(&task.id, |task| task.title = format!("{} (edited)", task.title));
        }
    }
    let project = store.projects(false).unwrap().remove(0);
    let last = store.tasks(project.id.clone()).unwrap().pop().unwrap();
    store.delete_task(last.id).unwrap();
    let path = mac.open().place.path;
    let before = view(&path, "seq", &[]);
    let visit = mac.sign_in(&server.address(), "ana");
    mac.ok("share", json!({ "visit": visit, "name": "Shared" }));
    mac.settled();
    let after = view(&path, "seq", &[]);
    let gone: Vec<&String> = before.difference(&after).filter(|line| !line.contains("history")).collect();
    assert!(gone.is_empty(), "{} lines gone, such as {:#?}", gone.len(), &gone[..gone.len().min(5)]);
    let count = |lines: &std::collections::BTreeSet<String>| lines.iter().filter(|l| l.contains("history")).count();
    // An export has no History of what isn't a work item, or is gone, so a copy keeps it.
    assert_eq!(count(&after), count(&before) - 1);
    let copies: Vec<_> = std::fs::read_dir(path.with_file_name("Backups")).unwrap().flatten().collect();
    assert_eq!(copies.len(), 1);
    assert!(view(&copies[0].path(), "seq", &[]) == before);
}

#[test]
fn a_session_ends_with_the_last_workspace_that_uses_it() {
    let server = TestServer::start("visit");
    let ana = server.owner();
    let mac = Desktop::joined(&server.folder, &server.address(), &ana.workspace, "ana", "mac");
    let count = || ana.client.get::<Value>("/api/v1/me/devices").unwrap().as_array().unwrap().len();
    // The one in the browser of this test is a device too.
    assert_eq!(count(), 2);
    // The page never said that it's done with the sign-in.
    mac.ok("leave", json!({ "keep": true, "leave_team": false }));
    mac.hub.stop();
    assert_eq!(count(), 1);
}
