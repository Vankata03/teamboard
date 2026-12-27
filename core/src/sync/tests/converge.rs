//! One server and three clients with different rights, driven by random edits of every kind and by
//! everything that goes wrong between them. When all has been sent, every client holds what the server
//! holds, as far as its user can see it.

use std::path::PathBuf;

use super::*;
use crate::model::{LinkKind, Module, NewProject, PinKind, Priority, SwimlaneMove, TaskKind, TaskLabel};
use crate::transfer::ImportMode;

/// SplitMix64: small, and the same on every platform.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut mixed = self.0;
        mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        mixed ^ (mixed >> 31)
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit.max(1) as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<T: Clone>(&mut self, from: &[T]) -> Option<T> {
        if from.is_empty() { None } else { Some(from[self.below(from.len())].clone()) }
    }

    fn word(&mut self) -> String {
        format!("w{}", self.below(1000))
    }
}

/// One random edit through the store's own methods. Most can fail (a key that is taken, a link that is
/// there already), which leaves nothing behind and is fine.
fn edit(store: &ProjectStore, random: &mut Random, files: &mut Vec<String>) -> &'static str {
    let projects = store.projects(true).unwrap();
    let Some(project) = random.pick(&projects) else {
        let _ = store.create_project(random.word());
        return "first project";
    };
    let id = project.id.clone();
    let lanes = store.lanes(id.clone()).unwrap();
    let mut tasks = store.tasks(id.clone()).unwrap();
    tasks.extend(store.archived_tasks(id.clone()).unwrap());
    let labels = store.labels(id.clone()).unwrap();
    let modules = store.modules(id.clone()).unwrap();
    let cycles = store.cycles(id.clone()).unwrap();
    let pins = store.pins(id.clone()).unwrap();
    let everywhere: Vec<TaskItem> = projects.iter().flat_map(|p| store.tasks(p.id.clone()).unwrap()).collect();
    let status = random.pick(&[TaskStatus::Todo, TaskStatus::Doing, TaskStatus::Done]).unwrap();
    let place = random.below(5) as u32;
    macro_rules! some {
        ($from:expr) => {
            match random.pick($from) {
                Some(found) => found,
                None => return "nothing to edit",
            }
        };
    }
    macro_rules! done {
        ($what:literal, $result:expr) => {{
            let _ = $result;
            $what
        }};
    }
    match random.below(100) {
        0 if projects.len() < 7 => done!("create project", store.create_project(random.word())),
        1 => {
            let draft = NewProject { icon: "star".into(), ..NewProject::named(random.word()) };
            if projects.len() < 7 { done!("create project from", store.create_project_from(draft)) } else { "enough" }
        }
        2 => done!("rename project", store.rename_project(id, random.word())),
        3 => {
            let key = format!("K{}", random.below(9));
            let project = Project { key, notes: random.word(), theme_grain: 7, color: "red".into(), ..project };
            done!("update project", store.update_project(project))
        }
        4 => done!("archive project", store.set_project_archived(id, !project.archived)),
        5 if random.chance(25) => done!("delete project", store.delete_project(id)),
        5 | 6 => done!("move project", store.move_project(id, place)),
        7 | 8 => done!("create lane", store.create_lane(id, random.word(), status)),
        9 => done!("rename lane", store.rename_lane(some!(&lanes).id, random.word())),
        10 | 11 => done!("retype lane", store.set_lane_status(some!(&lanes).id, status)),
        12 => done!("move lane", store.move_lane(some!(&lanes).id, place)),
        13 | 14 => done!("delete lane", store.delete_lane(some!(&lanes).id, some!(&lanes).id)),
        15 | 16 => done!("create label", store.create_label(id, random.word(), "red".into())),
        17 => done!("update label", store.update_label(TaskLabel { name: random.word(), ..some!(&labels) })),
        18 => done!("delete label", store.delete_label(some!(&labels).id)),
        19 | 20 => done!("create module", store.create_module(id, random.word(), random.word())),
        21 => done!("update module", store.update_module(Module { name: random.word(), ..some!(&modules) })),
        22 => done!("delete module", store.delete_module(some!(&modules).id)),
        23 | 24 => {
            let start = format!("2026-01-{:02}", 1 + random.below(20));
            done!("create cycle", store.create_cycle(id, random.word(), start, "2026-02-01".into()))
        }
        25 | 42 => {
            // Often one date alone, so that two devices each move another one.
            let mut cycle = some!(&cycles);
            let both = random.chance(20);
            if both || random.chance(50) {
                cycle.start_date = format!("2026-01-{:02}", 1 + random.below(28));
            }
            if both || random.chance(50) {
                cycle.end_date = format!("2026-01-{:02}", 1 + random.below(28));
            }
            done!("update cycle", store.update_cycle(cycle))
        }
        26 if random.chance(50) => done!("delete cycle", store.delete_cycle(some!(&cycles).id)),
        26..=39 => done!("create task", store.create_task(some!(&lanes).id, random.word(), random.chance(50))),
        40 | 41 | 43..=54 => {
            let saved = some!(&tasks);
            let mut task = saved.clone();
            match random.below(7) {
                0 | 1 => task.title = random.word(),
                2 => task.notes = random.word(),
                3 => task.priority = Priority::High,
                4 => task.kind = TaskKind::Bug,
                5 => task.due_date = Some("2026-05-05".into()),
                _ => {
                    task.module_id = random.pick(&modules).map(|module| module.id);
                    task.cycle_id = random.pick(&cycles).map(|cycle| cycle.id);
                }
            }
            if random.chance(20) {
                let _ = store.update_task(task);
                // Typed back.
                done!("undo a task edit", store.update_task(saved))
            } else if random.chance(20) {
                done!("append to notes", store.update_task_appending(saved, task, Some(&random.word())))
            } else {
                done!("edit task", store.update_task(task))
            }
        }
        55..=58 => {
            let ids: Vec<String> = labels.iter().filter(|_| random.chance(50)).map(|label| label.id.clone()).collect();
            if random.chance(40) {
                let (add, remove) = ids.split_at(ids.len().div_ceil(2));
                return done!("change labels", store.change_task_labels(some!(&tasks).id, add, remove));
            }
            done!("label task", store.set_task_labels(some!(&tasks).id, ids))
        }
        59..=68 => done!("move task", store.move_task(some!(&tasks).id, some!(&lanes).id, place)),
        69 | 70 => done!("set status", store.set_task_status(some!(&tasks).id, status)),
        71 => {
            let swimlane = SwimlaneMove::Module { module_id: random.pick(&modules).map(|module| module.id) };
            done!("swimlane", store.move_task_to_swimlane(some!(&tasks).id, some!(&lanes).id, place, Some(swimlane)))
        }
        72 | 73 => done!("archive task", store.archive_task(some!(&tasks).id)),
        74 => done!("restore task", store.restore_task(some!(&tasks).id)),
        75 | 76 => done!("delete task", store.delete_task(some!(&tasks).id)),
        77..=82 => {
            let kind = random.pick(&[LinkKind::Blocks, LinkKind::Relates]).unwrap();
            let (from, to) = (some!(&everywhere).id, some!(&everywhere).id);
            done!("link", store.create_item_link(from, kind, Some(to), None))
        }
        83 => {
            let evidence = Some(random.word());
            done!("evidence", store.create_item_link(some!(&tasks).id, LinkKind::Evidence, None, evidence))
        }
        84 | 85 => done!("unlink", store.delete_item_link(some!(&store.item_links(None).unwrap()).id)),
        86 | 87 => done!("pin", store.pin_item(PinKind::Task, some!(&tasks).id)),
        88 => match random.pick(&modules) {
            Some(module) => done!("pin module", store.pin_item(PinKind::Module, module.id)),
            None => done!("pin cycle", store.pin_item(PinKind::Cycle, some!(&cycles).id)),
        },
        89 => {
            let pin = some!(&pins);
            done!("unpin", store.unpin_item(pin.kind, pin.item_id))
        }
        90 => done!("move pin", store.move_pin(some!(&pins).id, place)),
        91 | 92 => {
            let outside = format!("o/r#{}", random.below(6));
            done!("connect", store.connect_task(some!(&tasks).id, "github".into(), outside, String::new()))
        }
        93 => done!("agreed", store.set_outside_state(some!(&tasks).id, "github".into(), "{\"a\":1}".into())),
        94 => done!("disconnect", store.disconnect_task(some!(&tasks).id, "github".into())),
        95..=97 => {
            let entries =
                select(store, "SELECT 't' || seq FROM task_change UNION ALL SELECT 'e' || seq FROM entity_change");
            let entry = some!(&entries)[0].as_str().unwrap().to_string();
            done!("restore change", store.restore_change(entry))
        }
        98 => {
            let file = if random.chance(70) { store.export_project_json(id) } else { store.export_json() };
            files.push(file.unwrap());
            "export"
        }
        _ => {
            // A file of any of the stores, made some time ago.
            let Some(file) = random.pick(files) else { return "no file yet" };
            done!("import", store.import_json(file, ImportMode::Merge))
        }
    }
}

fn claim(store: &ProjectStore, random: &mut Random) {
    let projects = store.projects(false).unwrap();
    let tasks: Vec<TaskItem> = projects.iter().flat_map(|p| store.tasks(p.id.clone()).unwrap()).collect();
    if let Some(task) = random.pick(&tasks) {
        let _ = match random.below(3) {
            0 => store.release_task(task.id, None, None),
            _ => store.claim_task(task.id, "claude".into(), None, false),
        };
    }
}

/// What the user typed and nobody else has yet is what they see, whatever the server said.
fn assert_unsent_edits_show(client: &Client, when: &str) {
    let texts = ["title", "notes", "name", "description", "color", "priority", "kind", "due_date"];
    let lines = client.store.sync_request(MAX_LINES).unwrap().request.lines;
    let mut newest: BTreeMap<(String, String, String), Value> = BTreeMap::new();
    for line in &lines {
        let of = |key: &str| line[key].as_str().unwrap().to_string();
        let (entity, id) = (of("entity"), of("entity_id"));
        if of("op") == "set" && texts.contains(&of("field").as_str()) {
            newest.insert((entity, id, of("field")), line.clone());
        } else if of("op") == "create" {
            // From a file, after a delete: what was typed before went with the old one. If the server has
            // the item, its row shows until the server has compared the two, field by field.
            newest.retain(|key, _| (&key.0, &key.1) != (&entity, &id));
        }
    }
    for line in newest.values() {
        let of = |key: &str| line[key].as_str().unwrap();
        // Not there any more when the server or a later edit deleted it.
        if let Some(row) = state::row(&client.store.tests_connection(), of("entity"), of("entity_id")).unwrap() {
            assert_eq!(row[of("field")], line["new"], "{when}: an unsent edit is gone: {line}");
        }
    }
}

/// What holds in every store at any time, also between two halves of what somebody did.
fn assert_sound(store: &ProjectStore, when: &str) {
    for (what, sql) in [
        (
            "an item without its lane's status",
            "SELECT t.id FROM task t JOIN lane l ON l.id = t.lane_id WHERE l.status != t.status",
        ),
        (
            "an item in a lane of another project",
            "SELECT t.id FROM task t JOIN lane l ON l.id = t.lane_id WHERE l.project_id != t.project_id",
        ),
        ("a cycle that ends before it starts", "SELECT id FROM cycle WHERE start_date > end_date"),
        (
            "a number given twice",
            "SELECT project_id, number, group_concat(id) FROM task GROUP BY 1, 2 HAVING count(*) > 1",
        ),
        ("a key given twice", "SELECT key FROM project GROUP BY 1 HAVING count(*) > 1"),
    ] {
        assert_eq!(select(store, sql), Vec::<Vec<Value>>::new(), "{when}: {what}");
    }
}

/// Whatever people did, the file they get can be read again.
fn assert_file_loads(store: &ProjectStore, when: &str) {
    let fresh = ProjectStore::open(crate::store::IN_MEMORY.into()).unwrap();
    if let Err(error) = fresh.import_json(store.export_json().unwrap(), ImportMode::Merge) {
        panic!("{when}: the export file can't be imported: {error}");
    }
}

/// A copy of the store as it is now, with its device id, the way a backup of the file has it.
fn backup(store: &ProjectStore, folder: &std::path::Path) -> PathBuf {
    let path = folder.join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    store.tests_connection().execute("VACUUM INTO ?1", [path.to_str().unwrap()]).unwrap();
    path
}

/// Opens a copy. It needn't survive a power cut, so it doesn't wait for the disk.
fn reopen(path: &std::path::Path, hosted: bool) -> Arc<ProjectStore> {
    let path = path.to_string_lossy().into_owned();
    let store = if hosted { ProjectStore::open_hosted(path) } else { ProjectStore::open(path) }.unwrap();
    store.tests_connection().execute_batch("PRAGMA synchronous = OFF").unwrap();
    store
}

struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What a run went through, so that a change to the generator can't quietly stop testing something.
#[derive(Default, Debug)]
struct Went {
    refused: usize,
    conflicts: usize,
    server_restores: usize,
    renumbered: usize,
}

fn run(seed: u64, rounds: usize, went: &mut Went) {
    let trace = std::env::var("SYNC_TRACE").is_ok();
    let mut random = Random(seed);
    let folder = Folder(std::env::temp_dir().join(format!("openboard-sync-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir_all(&folder.0).unwrap();
    let mut server = Server::new();
    let mut files = Vec::new();
    for _ in 0..12 {
        edit(&server.store, &mut random, &mut files);
    }
    let mut clients = [
        Client::new(User::new("ann", SyncRole::Admin)),
        Client::new(User::new("ben", SyncRole::Member)),
        Client::new(User::new("cat", if seed.is_multiple_of(4) { SyncRole::Viewer } else { SyncRole::Member })),
    ];
    // One device's clock runs ten minutes ahead, from its first edit on, or days, which the server
    // doesn't believe.
    {
        let store = &clients[1].store;
        let device = store.device().unwrap();
        let ahead = if seed.is_multiple_of(5) { 3 * 86_400_000 } else { 600_000 };
        let ahead = crate::clock::Clock { wall: crate::db::now_millis() + ahead, counter: 0, device };
        store.tests_connection().execute("UPDATE device SET clock = ?1", [ahead.to_string()]).unwrap();
    }
    let mut backups: Vec<Option<PathBuf>> = vec![None; clients.len()];
    let mut server_backup: Option<PathBuf> = None;
    let grant = |clients: &mut [Client; 3], server: &Server, random: &mut Random| {
        let projects = server.store.projects(true).unwrap();
        let Some(project) = random.pick(&projects) else { return };
        let to = random.pick(&[None, Some(SyncRole::Viewer), Some(SyncRole::Member)]).unwrap();
        clients[1 + random.below(2)].user.grants.insert(project.id, to);
    };
    grant(&mut clients, &server, &mut random);
    grant(&mut clients, &server, &mut random);

    for round in 0..rounds {
        for _ in 0..random.below(4) {
            let what = edit(&server.store, &mut random, &mut files);
            if trace {
                eprintln!("{round} server: {what}");
                assert_sound(&server.store, &format!("{round} server: {what}"));
            }
        }
        if random.chance(20) {
            claim(&server.store, &mut random);
        }
        if random.chance(8) {
            grant(&mut clients, &server, &mut random);
        }
        if random.chance(3) {
            server_backup = Some(backup(&server.store, &folder.0));
        }
        if random.chance(2)
            && let Some(path) = server_backup.take()
        {
            server.store = reopen(&path, true);
            server.store.set_actor("browser");
            went.server_restores += 1;
            if trace {
                eprintln!("{round} server restored");
            }
        }
        for index in 0..clients.len() {
            let client = &mut clients[index];
            let name = client.user.handle.clone();
            for _ in 0..random.below(5) {
                client.store.set_actor(random.pick(&["", "", "claude"]).unwrap());
                let what = edit(&client.store, &mut random, &mut files);
                if trace {
                    eprintln!("{round} {name}: {what}");
                    assert_sound(&client.store, &format!("{round} {name}: {what}"));
                }
            }
            if random.chance(3) {
                backups[index] = Some(backup(&client.store, &folder.0));
            }
            if random.chance(3)
                && let Some(path) = backups[index].take()
            {
                client.store = reopen(&path, false);
                if trace {
                    eprintln!("{round} {name}: restored");
                }
                continue;
            }
            match random.below(10) {
                // Offline.
                0..=3 => {}
                // One small batch, with edits made while the answer was on its way.
                4 | 5 => {
                    let asked = client.store.sync_request(1 + random.below(6)).unwrap();
                    let Ok(answer) = server.answer(&asked.request, &client.user) else {
                        client.conflicts += 1;
                        client.store.sync_new_device().unwrap();
                        continue;
                    };
                    for _ in 0..random.below(3) {
                        let what = edit(&client.store, &mut random, &mut files);
                        if trace {
                            eprintln!("{round} {name}, meanwhile: {what}");
                            assert_sound(&client.store, &format!("{round} {name}, meanwhile: {what}"));
                        }
                    }
                    if random.chance(30) {
                        edit(&server.store, &mut random, &mut files);
                    }
                    client.take(&server, &asked, &answer);
                    assert_unsent_edits_show(client, &format!("seed {seed}, round {round}"));
                    assert_sound(&client.store, &format!("seed {seed}, round {round}, {name}"));
                    assert_sound(&server.store, &format!("seed {seed}, round {round}, the server"));
                }
                // Merged, and the answer lost.
                6 => {
                    let asked = client.store.sync_request(1 + random.below(20)).unwrap();
                    if server.answer(&asked.request, &client.user).is_err() {
                        client.conflicts += 1;
                        client.store.sync_new_device().unwrap();
                    }
                }
                _ => {
                    client.sync(&server);
                    if trace {
                        eprintln!("{round} {name}: synced");
                    }
                    assert_same(&server, client, &format!("seed {seed}, round {round}"));
                    assert_sound(&client.store, &format!("seed {seed}, round {round}, {name}"));
                }
            }
        }
    }
    if trace {
        let count = |table: &str| select(&server.store, &format!("SELECT count(*) FROM {table}"))[0][0].to_string();
        let tables = ["project", "task", "item_link", "change_feed", "task_change", "entity_change"];
        eprintln!("seed {seed} server: {}", tables.map(|table| format!("{} {table}", count(table))).join(", "));
    }
    for client in &mut clients {
        client.sync(&server);
    }
    assert_file_loads(&server.store, &format!("seed {seed}, the server"));
    for client in &mut clients {
        client.sync(&server);
        assert_file_loads(&client.store, &format!("seed {seed}, {}", client.user.handle));
        assert_eq!(client.store.sync_pending().unwrap(), 0);
        assert_same(&server, client, &format!("seed {seed}, at the end"));
        assert_eq!(client.mismatches, 0, "seed {seed}: a digest had to repair {}", client.user.handle);
        for project in client.store.projects(true).unwrap() {
            let theirs = server.project(&project.id, &client.user).unwrap();
            let again = client.store.sync_take_project(&theirs).unwrap();
            assert_eq!(again.mismatched, Vec::<String>::new(), "seed {seed}");
        }
        went.refused += client.store.sync_refused().unwrap().len();
        went.conflicts += client.conflicts;
        went.renumbered += select(
            &client.store,
            "SELECT 1 FROM change_feed WHERE origin LIKE 'sync:%' AND op = 'set' AND field = 'number'",
        )
        .len();
    }
}

/// `SYNC_SEEDS=first..last` runs other seeds, `SYNC_THREADS` that many at a time, and `SYNC_TRACE=1`
/// prints each edit. The seeds it runs by itself are few, to be quick, and go through everything in
/// `Went`; run hundreds of others, in release, after a change to sync.
#[test]
fn every_client_ends_with_what_the_server_has() {
    let (first, last) = std::env::var("SYNC_SEEDS")
        .ok()
        .and_then(|range| range.split_once("..").map(|(a, b)| (a.parse().unwrap(), b.parse().unwrap())))
        .unwrap_or((31, 37));
    let next = std::sync::atomic::AtomicU64::new(first);
    let threads = std::thread::available_parallelism().map_or(2, |count| count.get().min(8));
    let threads = std::env::var("SYNC_THREADS").map_or(threads, |count| count.parse().unwrap());
    let mut went: Vec<Went> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut went = Went::default();
                    loop {
                        let seed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if seed >= last {
                            return went;
                        }
                        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(seed, 40, &mut went)));
                        if let Err(error) = ran {
                            eprintln!("failed with seed {seed}");
                            std::panic::resume_unwind(error);
                        }
                    }
                })
            })
            .collect();
        workers.into_iter().map(|worker| worker.join().unwrap()).collect()
    });
    // A seed doesn't settle everything: ids are random and clocks real. Now and then the few runs miss
    // something rare, and then more follow until it has happened.
    if last - first >= 6 {
        let all: [fn(&Went) -> usize; 4] =
            [|went| went.refused, |went| went.conflicts, |went| went.server_restores, |went| went.renumbered];
        for seed in last..last + 30 {
            if all.iter().all(|of| went.iter().map(of).sum::<usize>() > 0) {
                break;
            }
            let mut more = Went::default();
            eprintln!("one more, seed {seed}");
            run(seed, 40, &mut more);
            went.push(more);
        }
    }
    let total = |of: fn(&Went) -> usize| went.iter().map(of).sum::<usize>();
    eprintln!(
        "{} refused, {} conflicts, {} server restores, {} renumbered",
        total(|went| went.refused),
        total(|went| went.conflicts),
        total(|went| went.server_restores),
        total(|went| went.renumbered)
    );
    if last - first >= 6 {
        for (what, times) in [
            ("refused changes", total(|went| went.refused)),
            ("device conflicts", total(|went| went.conflicts)),
            ("server restores", total(|went| went.server_restores)),
            ("renumbered items", total(|went| went.renumbered)),
        ] {
            assert!(times > 0, "no {what} in {} runs", last - first + 30);
        }
    }
}
