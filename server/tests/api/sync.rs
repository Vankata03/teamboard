//! `/sync/v1` (`docs/architecture/SYNC.md`): who may ask, what moves the revision, and claims. How lines
//! merge is tested in the core.

use openboard_core::ProjectStore;
use openboard_core::sync::{NewBinding, ProjectState, SyncAnswer};
use serde_json::{Value, json};

use crate::support::{Client, Items, Reply, TestServer, id};

const DEVICE: &str = "0123456789abcdef";

fn post(client: &mut Client, path: &str, body: &Value) -> Reply {
    client.send("POST", &format!("/sync/v1{path}"), &[("Content-Type", "application/json")], &body.to_string())
}

fn request(device: &str) -> Value {
    json!({ "device": device, "core": openboard_core::sync::CORE_VERSION, "cursor": null, "have": [], "lines": [] })
}

fn revision(client: &mut Client, workspace: &str) -> u64 {
    client
        .call(workspace, "projects", json!({ "include_archived": true }))
        .header("x-openboard-revision")
        .unwrap()
        .parse()
        .unwrap()
}

/// A replica in memory that syncs through `client`.
struct Replica {
    client: Client,
    workspace: String,
    store: std::sync::Arc<ProjectStore>,
}

impl Replica {
    fn new(client: Client, workspace: &str) -> Self {
        let store = ProjectStore::open(":memory:".into()).unwrap();
        let binding =
            NewBinding { server: "https://x".into(), workspace: workspace.into(), user: "u".into(), pushed: 0 };
        store.sync_bind(binding).unwrap();
        Self { client, workspace: workspace.into(), store }
    }

    fn sync(&mut self) -> SyncAnswer {
        loop {
            let asked = self.store.sync_request(500).unwrap();
            let body = serde_json::to_value(&asked.request).unwrap();
            let answer = post(&mut self.client, &format!("/workspaces/{}", self.workspace), &body).ok();
            let answer: SyncAnswer = serde_json::from_value(answer).unwrap();
            let taken = self.store.sync_take(&asked, &answer).unwrap();
            for project in &taken.missing {
                let path = format!("/sync/v1/workspaces/{}/projects/{project}?core=14", self.workspace);
                let state: ProjectState = serde_json::from_value(self.client.send("GET", &path, &[], "").ok()).unwrap();
                assert!(self.store.sync_take_project(&state).unwrap().mismatched.is_empty());
            }
            if taken.missing.is_empty() && taken.pending == 0 {
                return answer;
            }
        }
    }
}

#[test]
fn a_replica_gets_everything_and_only_its_edits_move_the_revision() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let mut replica = Replica::new(owner.device("ana@example.com", "Mac"), &workspace);
    let before = revision(&mut owner, &workspace);
    assert_eq!(replica.sync().revision, before);
    replica.sync();
    assert_eq!(revision(&mut owner, &workspace), before);

    let mut task = replica.store.task(id(&items.task).into()).unwrap().unwrap();
    task.title = "From the device".into();
    replica.store.set_actor("claude");
    replica.store.update_task(task).unwrap();
    let answer = replica.sync();
    assert!(answer.revision > before);
    assert_eq!(revision(&mut owner, &workspace), answer.revision);
    let task = owner.call(&workspace, "task", json!({ "id": items.task["id"] })).ok();
    assert_eq!(task["title"], "From the device");
    let history = owner.call(&workspace, "task_history", json!({ "task_id": items.task["id"] })).ok();
    assert_eq!(history[0]["actor"], "ana/claude");
}

#[test]
fn sync_answers_like_the_rest_of_the_api() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let path = format!("/workspaces/{workspace}");
    let mut stranger = server.client();
    post(&mut stranger, &path, &request(DEVICE)).refused("signed_out");
    let mut mac = owner.device("ana@example.com", "Mac");
    post(&mut mac, "/workspaces/none", &request(DEVICE)).refused("not_found");
    post(&mut mac, &path, &request("nonsense")).refused("bad_call");
    post(&mut mac, &path, &json!({ "device": 7 })).refused("bad_call");
    post(&mut mac, "/nothing", &json!({})).refused("not_found");
    mac.send("GET", &format!("/sync/v1{path}"), &[], "").refused("bad_call");
    mac.send("POST", &format!("/sync/v1{path}"), &[("Content-Type", "text/plain")], "{}").refused("bad_call");
    let mut other_site = owner.clone();
    other_site.origin = Some("https://evil.example".into());
    post(&mut other_site, &path, &request(DEVICE)).refused("forbidden");
    let mut meant_for_another = mac.clone();
    meant_for_another.extra.push(("X-OpenBoard-User".into(), "somebody".into()));
    post(&mut meant_for_another, &path, &request(DEVICE)).refused("signed_out");
    let many: Vec<Value> = (0..501).map(|n| json!({ "id": format!("{DEVICE}:{n}") })).collect();
    let mut body = request(DEVICE);
    body["lines"] = json!(many);
    post(&mut mac, &path, &body).refused("invalid_input");
}

#[test]
fn a_body_may_have_sixteen_mebibytes_and_no_more() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let path = format!("/workspaces/{}", owner.workspace());
    let mut body = request(DEVICE);
    body["lines"] = json!([{ "id": "x", "new": "a".repeat(15 * 1024 * 1024) }]);
    assert_eq!(post(&mut owner, &path, &body).ok()["results"][0]["outcome"], "refused");
    body["lines"] = json!([{ "id": "x", "new": "a".repeat(16 * 1024 * 1024) }]);
    let large = body.to_string();
    // Said in the head, so the server answers without reading it.
    owner
        .send("POST", &format!("/sync/v1{path}"), &[("Content-Type", "application/json")], &large)
        .refused("too_large");
}

#[test]
fn a_device_id_belongs_to_one_user_and_one_copy() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let path = format!("/workspaces/{workspace}");
    let mut bo = owner.bring(&workspace, "bo", "member");
    post(&mut owner, &path, &request(DEVICE)).ok();
    post(&mut bo, &path, &request(DEVICE)).refused("conflict");

    let mut replica = Replica::new(owner.device("ana@example.com", "Mac"), &workspace);
    replica.store.create_project("Made here".into()).unwrap();
    let mut lines = serde_json::to_value(replica.store.sync_request(500).unwrap().request).unwrap();
    replica.sync();
    let before = revision(&mut owner, &workspace);
    // Sent again, as after a lost answer.
    assert_eq!(post(&mut owner, &path, &lines).ok()["results"][0]["outcome"], "known");
    let device = lines["device"].as_str().unwrap().to_string();
    lines["lines"][0]["clock"] = json!(format!("9999999999999-0000-{device}"));
    let conflict = post(&mut owner, &path, &lines);
    assert_eq!((conflict.status, conflict.json()["error"]["kind"].as_str()), (409, Some("device_conflict")));
    assert_eq!(revision(&mut owner, &workspace), before);
}

#[test]
fn grants_decide_what_a_replica_gets() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let open = Items::make(&mut owner, &workspace, "Open");
    let secret = Items::make(&mut owner, &workspace, "Secret");
    let mut bo = owner.bring(&workspace, "bo", "member");
    let bo_id = bo.user_id();
    let mut grant = |project: &Value, role: Value| {
        let path = format!("/workspaces/{workspace}/grants/{bo_id}/{}", id(project));
        owner.put(&path, json!({ "role": role })).ok();
    };
    grant(&secret.project, json!("none"));
    grant(&open.project, json!("viewer"));
    let mut replica = Replica::new(bo.clone(), &workspace);
    let answer = replica.sync();
    assert_eq!(
        serde_json::to_value(&answer.projects).unwrap(),
        json!([{ "id": open.project["id"], "role": "viewer" }])
    );
    let hidden = format!("/sync/v1/workspaces/{workspace}/projects/{}", id(&secret.project));
    bo.send("GET", &hidden, &[], "").refused("not_found");
    let claim = |task: &Value| format!("/workspaces/{workspace}/tasks/{}/claim", id(task));
    post(&mut bo, &claim(&secret.task), &json!({ "agent": "claude" })).refused("not_found");
    post(&mut bo, &claim(&open.task), &json!({ "agent": "claude" })).refused("forbidden");

    let mut task = replica.store.task(id(&open.task).into()).unwrap().unwrap();
    task.title = "Not mine to change".into();
    replica.store.update_task(task).unwrap();
    replica.sync();
    let refused = replica.store.sync_refused().unwrap();
    assert_eq!(refused[0].reason, "You can look at this project, but not change it.");
    assert_eq!(replica.store.task(id(&open.task).into()).unwrap().unwrap().title, "Open first");
}

#[test]
fn claims_are_the_servers() {
    let server = TestServer::start();
    let mut owner = server.owner();
    let workspace = owner.workspace();
    let items = Items::make(&mut owner, &workspace, "Website");
    let mut bo = owner.bring(&workspace, "bo", "member");
    let path = |what: &str| format!("/workspaces/{workspace}/tasks/{}/{what}", id(&items.task));
    let before = revision(&mut owner, &workspace);
    let key =
        post(&mut owner, &path("claim"), &json!({ "agent": "claude" })).ok()["claim"].as_str().unwrap().to_string();
    assert!(revision(&mut owner, &workspace) > before);
    post(&mut bo, &path("claim"), &json!({ "agent": "claude" })).refused("invalid_input");
    post(&mut bo, &path("session"), &json!({ "session": "blocked", "agent": "claude", "claim": "wrong" }))
        .refused("invalid_input");
    let blocked = json!({ "session": "blocked", "agent": "claude", "claim": key });
    assert_eq!(post(&mut owner, &path("session"), &blocked).ok(), json!({}));
    let mut replica = Replica::new(bo.clone(), &workspace);
    let claims = serde_json::to_value(replica.sync().claims).unwrap();
    assert_eq!(claims, json!([{ "task": items.task["id"], "agent": "claude", "session": "blocked" }]));
    // A person may release what an agent left behind.
    assert_eq!(post(&mut bo, &path("release"), &json!({ "agent": "claude" })).ok(), json!({}));
    let history = owner.call(&workspace, "task_history", json!({ "task_id": items.task["id"] })).ok();
    let actors: Vec<&str> = history.as_array().unwrap().iter().map(|entry| entry["actor"].as_str().unwrap()).collect();
    assert_eq!(actors[..2], ["bo", "ana/claude"], "{history}");
    post(&mut bo, &path("claim"), &json!({})).refused("bad_call");
}
