//! The desktop shell. The front end reaches the open workspace's store through one command,
//! `store_call`, which runs a store method by name with JSON arguments over the core's
//! JSON bridge (`openboard_core::ffi::call`), so every rule stays in the core. The
//! `workspace_*` commands list, create, and open workspaces (`desk.rs`, and `workspaces.rs` for the
//! list's file); `team_call`, `team_state` and `team_link_take` are about team servers: the hub of
//! `openboard_sync` answers them, `hosting.rs` the `host_*` methods, and `links.rs` keeps invite links; `export_file` and
//! `import_file` move data through files the user picks (`files.rs`); `open_url`, `reveal_path`,
//! `show_data_file` and `show_backups` hand links and files to the system (`open.rs`); `set_menu`
//! draws the menu bar the front end describes (`menu.rs`); `command_status` and
//! `command_set_installed` find the `openboard` command shipped with the app and put it on the
//! user's PATH (`command.rs`); `app_icon` and `set_app_icon` keep and show the icon picked in
//! Settings (`icon.rs`); `closing.rs` lets the page save what was typed before the window goes; `connector_call` lists, sets up and runs the workspace's connectors
//! through the core's `ffi::connector_call`. `ready.rs` tells the packaged-app
//! check what the page shows.

mod addresses;
mod awake;
mod closing;
mod command;
mod desk;
mod files;
mod hosting;
mod icon;
mod links;
mod menu;
mod open;
mod ready;
mod testing;
mod workspaces;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use openboard_sync::{Hub, Phase, TeamState, team_call as call_team};
use serde_json::{Value, json};
use tauri::{Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use desk::{Desk, Workspaces};
use hosting::Hosting;
use links::Links;
use workspaces::Workspace;

/// How long the end of the app may wait for the network and for the server in it.
const END_WITHIN: Duration = Duration::from_secs(3);
/// Of that, for edits that are on their way. What doesn't get out is sent on the next start.
const LAST_EDITS: Duration = Duration::from_millis(700);

struct App {
    desk: Arc<Desk>,
    hub: Arc<Hub>,
    hosting: Arc<Hosting>,
}

impl App {
    fn new(default_store: PathBuf, pinned: Option<PathBuf>) -> Self {
        let (desk, hub) = Desk::new(default_store, pinned);
        let hosting = Arc::new(Hosting::new(desk.clone(), hub.clone()));
        Self { desk, hub, hosting }
    }

    /// Ends what runs. Everything typed is in the store by now, and stays pending there until it's sent.
    fn end(&self) {
        let (hub, hosting) = (self.hub.clone(), self.hosting.clone());
        let store = self.desk.current().ok().map(|open| open.store.clone());
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let start = Instant::now();
            // The store's own count: the engine looks only now and then, and hasn't seen the last edit yet.
            let pending = || store.as_ref().is_some_and(|store| store.sync_pending().is_ok_and(|count| count > 0));
            let online = |state: TeamState| matches!(state.phase, Phase::Synced | Phase::Sending);
            while start.elapsed() < LAST_EDITS && hub.state().is_some_and(online) && pending() {
                std::thread::sleep(Duration::from_millis(20));
            }
            hub.stop();
            hosting.end();
            let _ = done.send(());
        });
        // Connectors run only while the app does.
        if let Ok(open) = self.desk.current() {
            open.connectors.stop();
        }
        let _ = ended.recv_timeout(END_WITHIN);
    }
}

/// Runs what may wait for a file, the network or the sync engine, off the window's thread.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|error| error.to_string())
}

#[tauri::command]
async fn workspace_list(app: State<'_, App>) -> Result<Workspaces, String> {
    let desk = app.desk.clone();
    blocking(move || desk.list()).await?
}

/// Tries again to open the workspace used last, after a start that opened none.
#[tauri::command]
async fn workspace_retry(app: State<'_, App>) -> Result<(), String> {
    let desk = app.desk.clone();
    blocking(move || desk.open_last()).await
}

#[tauri::command]
async fn workspace_create_local(app: State<'_, App>, name: String) -> Result<Workspace, String> {
    let desk = app.desk.clone();
    blocking(move || desk.create_local(&name)).await?
}

#[tauri::command]
async fn workspace_open(app: State<'_, App>, id: String) -> Result<Workspace, String> {
    let desk = app.desk.clone();
    blocking(move || desk.switch_to(&id)).await?
}

/// `{"ok": …}` or `{"error": {"kind", "message"}}`, as `ffi::call` answers.
#[tauri::command]
async fn store_call(
    window: tauri::WebviewWindow,
    app: State<'_, App>,
    method: String,
    args: Value,
) -> Result<Value, String> {
    let store = app.desk.current()?.store;
    let hub = app.hub.clone();
    let answer = blocking(move || {
        // A team server decides who holds an item; the store of its replica refuses this.
        if method == "release_task" && hub.on_team() {
            return call_team(&hub, &method, &args);
        }
        openboard_core::ffi::call(&store, &method, &args)
    })
    .await?;
    if answer.get("ok").is_some() {
        ready::after_store_call(&window);
    }
    Ok(answer)
}

/// The team servers of `docs/architecture/SYNC.md`, "Desktop shell commands", answering as `store_call`.
#[tauri::command]
async fn team_call(app: State<'_, App>, method: String, args: Value) -> Result<Value, String> {
    let (hub, hosting) = (app.hub.clone(), app.hosting.clone());
    blocking(
        move || {
            if method.starts_with("host_") { hosting.call(&method, &args) } else { call_team(&hub, &method, &args) }
        },
    )
    .await
}

/// How the open workspace's sync goes; null for a local one.
#[tauri::command]
async fn team_state(app: State<'_, App>) -> Result<Value, String> {
    let hub = app.hub.clone();
    blocking(move || json!(hub.state())).await
}

/// The invite link the app was opened with, once. The page hears later ones as `team_link`.
#[tauri::command]
fn team_link_take(links: State<'_, Links>) -> Option<String> {
    links.take()
}

/// The open workspace's connectors: `ffi::connector_call`, answering as `store_call` does.
#[tauri::command]
async fn connector_call(app: State<'_, App>, method: String, args: Value) -> Result<Value, String> {
    let connectors = app.desk.current()?.connectors;
    blocking(move || openboard_core::ffi::connector_call(&connectors, &method, &args)).await
}

/// Asks for a file or folder (a connector's setting, a project's repository), starting near `current`. `None` when cancelled.
#[tauri::command]
async fn pick_path(handle: tauri::AppHandle, folder: bool, current: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        files::pick_path(&handle, folder, current.as_deref().map(Path::new)).map(|path| path.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())
}

/// Asks where to save, then writes all data or one project there. `None` when the user cancelled.
#[tauri::command]
async fn export_file(
    handle: tauri::AppHandle,
    app: State<'_, App>,
    project_id: Option<String>,
    suggested: String,
) -> Result<Option<String>, String> {
    let store = app.desk.current()?.store;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = files::save_path(&handle, &suggested) else { return Ok(None) };
        files::export(&store, project_id, &path)?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Asks for an export file to import. `None` when the user cancelled.
#[tauri::command]
async fn pick_import_file(handle: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || files::open_path(&handle).map(|path| path.display().to_string()))
        .await
        .map_err(|error| error.to_string())
}

/// Imports the file in `mode` (`merge` or `replace`); the answer counts what came in and names the
/// backup a replace made.
#[tauri::command]
async fn import_file(app: State<'_, App>, path: String, mode: String) -> Result<Value, String> {
    let desk::Open { path: file, store, .. } = app.desk.current()?;
    tauri::async_runtime::spawn_blocking(move || files::import(&store, &file, Path::new(&path), &mode))
        .await
        .map_err(|error| error.to_string())?
}

/// Backs up the open workspace now (`Backups/` beside its file) and answers the file's path.
#[tauri::command]
async fn backup_now(app: State<'_, App>) -> Result<String, String> {
    let desk::Open { path: file, store, .. } = app.desk.current()?;
    tauri::async_runtime::spawn_blocking(move || files::back_up(&store, &file).map(|p| p.display().to_string()))
        .await
        .map_err(|error| error.to_string())?
}

/// Backs up when the last automatic backup is a day old; the new file's path, or null.
#[tauri::command]
async fn backup_if_due(app: State<'_, App>) -> Result<Option<String>, String> {
    let desk::Open { path: file, store, .. } = app.desk.current()?;
    tauri::async_runtime::spawn_blocking(move || {
        files::back_up_if_due(&store, &file).map(|p| p.map(|p| p.display().to_string()))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Opens an `http`, `https` or `mailto` link in the default program; anything else is refused.
#[tauri::command]
async fn open_url(handle: tauri::AppHandle, url: String) -> Result<(), String> {
    open::open_url(&handle, &url)
}

/// Opens a commit of a local repository in GitNav (macOS).
#[tauri::command]
async fn open_gitnav(repository: String, id: String) -> Result<(), String> {
    open::open_gitnav(&repository, &id)
}

/// Shows a file or folder in the system file manager. Never opens it with a program.
#[tauri::command]
async fn reveal_path(handle: tauri::AppHandle, path: String) -> Result<(), String> {
    open::reveal(&handle, Path::new(path.trim()))
}

/// Shows the open workspace's data file in the file manager.
#[tauri::command]
async fn show_data_file(handle: tauri::AppHandle, app: State<'_, App>) -> Result<(), String> {
    let file = app.desk.current()?.path;
    open::reveal(&handle, &file)
}

/// Opens the open workspace's `Backups` folder, making it when no backup has been made yet.
#[tauri::command]
async fn show_backups(handle: tauri::AppHandle, app: State<'_, App>) -> Result<(), String> {
    let file = app.desk.current()?.path;
    let folder = files::backups_folder(&file);
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    open::open_folder(&handle, &folder)
}

/// The `openboard` command shipped with the app, and the lines that connect an MCP client to the
/// open workspace.
#[tauri::command]
async fn command_status(app: State<'_, App>) -> Result<command::CommandStatus, String> {
    let store = app.desk.current().ok().map(|open| open.path).filter(|path| *path != app.desk.default_store);
    tauri::async_runtime::spawn_blocking(move || command::status(store.as_deref()))
        .await
        .map_err(|error| error.to_string())?
}

/// Puts the shipped command on the user's PATH, or takes it off.
#[tauri::command]
async fn command_set_installed(on: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || command::set_installed(on)).await.map_err(|error| error.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    testing::prepare();
    let default_store = match testing::folder() {
        Some(folder) => folder.join("OpenBoard.sqlite"),
        None => openboard_core::place::default_store_path(),
    };
    let pinned = std::env::var_os("OPENBOARD_STORE").filter(|value| !value.is_empty()).map(PathBuf::from);
    let links = Links::default();
    let mut context = tauri::generate_context!();
    if let Some(name) = testing::instance() {
        context.config_mut().identifier = format!("dev.teamboard.test.{name}");
    }
    let mut builder = tauri::Builder::default();
    // Before everything else: a second start ends here, and has touched no file.
    if testing::one_instance() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, arguments, _| {
            links::come_forward(app);
            if let Some(link) = links::among(arguments) {
                links::arrived(app, link);
            }
        }));
    }
    builder = builder.plugin(tauri_plugin_dialog::init()).plugin(tauri_plugin_opener::init());
    // The window comes back at the size and place it was closed in; test windows are placed by
    // `open_window` instead, and don't touch what the user's window remembers.
    if !testing::window() {
        builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());
    }
    builder
        .setup(move |handle| {
            let app = App::new(default_store, pinned);
            // A failure leaves no workspace open, and the front end shows why.
            app.desk.open_last();
            let page = handle.handle().clone();
            app.desk.tell(move |event, payload| drop(page.emit(event, payload)));
            let hosting = app.hosting.clone();
            std::thread::spawn(move || hosting.resume());
            handle.manage(app);
            if let Some(link) = links::among(std::env::args()) {
                links::arrived(handle.handle(), link);
            }
            open_window(handle)?;
            Ok(())
        })
        .manage(links)
        .manage(closing::Closing::default())
        .manage(menu::MenuState::default())
        .on_window_event(|window, event| {
            let Some(window) = window.get_webview_window(window.label()) else { return };
            match event {
                // Another screen can need the icon at another size.
                WindowEvent::ScaleFactorChanged { .. } => icon::restore(&window),
                WindowEvent::CloseRequested { api, .. } => closing::requested(&window, api),
                _ => {}
            }
        })
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            store_call,
            connector_call,
            team_call,
            team_state,
            team_link_take,
            pick_path,
            workspace_list,
            workspace_create_local,
            workspace_open,
            workspace_retry,
            export_file,
            pick_import_file,
            import_file,
            backup_now,
            backup_if_due,
            open_url,
            open_gitnav,
            reveal_path,
            show_data_file,
            show_backups,
            command_status,
            command_set_installed,
            closing::close_ready,
            closing::close_window,
            icon::app_icon,
            icon::set_app_icon,
            menu::set_menu,
            menu::menu_items,
            menu::menu_click
        ])
        .build(context)
        .expect("the app starts")
        .run(|handle, event| match event {
            // macOS hands an invite link to the running app, or to the one it starts for it.
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                if let Some(link) = links::among(urls.iter().map(|url| url.to_string())) {
                    links::come_forward(handle);
                    links::arrived(handle, link);
                }
            }
            RunEvent::Exit => {
                // A start from now on is a new app, which finds the data free in a moment.
                tauri_plugin_single_instance::destroy(handle);
                if let Some(app) = handle.try_state::<App>() {
                    app.end();
                }
            }
            _ => {}
        });
}

/// The main window. With `OPENBOARD_TEST_WINDOW=secondary` (end-to-end runs) it opens on a monitor
/// other than the primary one and doesn't take focus, so a test run stays out of the way.
fn open_window(app: &tauri::App) -> tauri::Result<()> {
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("OpenBoard")
        .inner_size(1280.0, 820.0)
        .min_inner_size(800.0, 500.0);
    // The page draws the title bar on macOS: the window's buttons sit over the sidebar. Windows and
    // Linux keep the system's, because their menu bar lives in it.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    }
    if std::env::var("OPENBOARD_TEST_WINDOW").is_ok_and(|value| value == "secondary") {
        // Placed before it's shown: showing a window afterwards would bring it to the front.
        builder = builder.focused(false);
        let primary = app.primary_monitor()?.map(|monitor| *monitor.position());
        if let Some(other) = app.available_monitors()?.into_iter().find(|monitor| Some(*monitor.position()) != primary)
        {
            let scale = other.scale_factor();
            let at = other.position();
            builder = builder.position(f64::from(at.x) / scale + 40.0, f64::from(at.y) / scale + 40.0);
        }
    }
    let window = builder.build()?;
    icon::restore(&window);
    Ok(())
}
