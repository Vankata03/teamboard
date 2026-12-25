//! The desktop shell. The front end reaches the open workspace's store through one command,
//! `store_call`, which runs a store method by name with JSON arguments over the same JSON bridge
//! the Windows app uses (`openboard_core::ffi::call`), so every rule stays in the core. The
//! `workspace_*` commands list, create, and open workspaces (`workspaces.rs`); `export_file` and
//! `import_file` move data through files the user picks (`files.rs`); `open_url`, `reveal_path`,
//! `show_data_file` and `show_backups` hand links and files to the system (`open.rs`); `set_menu`
//! draws the menu bar the front end describes (`menu.rs`); `command_status` and
//! `command_set_installed` find the `openboard` command shipped with the app and put it on the
//! user's PATH (`command.rs`); `app_icon` and `set_app_icon` keep and show the icon picked in
//! Settings (`icon.rs`); `connector_call` lists, sets up and runs the workspace's connectors
//! through the core's `ffi::connector_call`. `ready.rs` tells the packaged-app
//! check what the page shows.

mod command;
mod files;
mod icon;
mod menu;
mod open;
mod ready;
mod workspaces;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use openboard_core::ProjectStore;
use openboard_core::connector::app::ConnectorHub;
use serde::Serialize;
use serde_json::Value;
use tauri::{Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use workspaces::{Registry, Workspace};

struct App {
    /// Where the registry and new workspace files live: the default store's folder.
    folder: PathBuf,
    default_store: PathBuf,
    /// `OPENBOARD_STORE`, when set: one workspace on that file, no registry. For tests and trials.
    pinned: Option<PathBuf>,
    open: Mutex<Option<Open>>,
    /// Why no workspace opened on start; cleared once one opens.
    failure: Mutex<Option<Failure>>,
}

/// A start that opened no workspace, for the front end to show in place of the window.
#[derive(Debug, Clone, Serialize)]
struct Failure {
    /// The workspace that didn't open; `None` when the registry itself can't be read.
    workspace: Option<Workspace>,
    /// The file that didn't open: the workspace's store, or the registry.
    path: PathBuf,
    message: String,
}

/// The open workspace: its store, and its connectors, which run while it is open.
#[derive(Clone)]
struct Open {
    workspace: Workspace,
    store: Arc<ProjectStore>,
    connectors: Arc<ConnectorHub>,
}

impl App {
    fn registry(&self) -> Result<Registry, String> {
        match &self.pinned {
            Some(path) => {
                let workspace = Workspace {
                    id: "pinned".into(),
                    name: file_name(path),
                    kind: workspaces::Kind::Local,
                    path: path.clone(),
                };
                Ok(Registry { current: Some(workspace.id.clone()), workspaces: vec![workspace] })
            }
            None => Registry::load(&self.folder, &self.default_store),
        }
    }

    /// Opens the workspace used last, on start and on Try Again. What went wrong is kept in
    /// `failure`; a fresh machine has nothing to open, which is no failure.
    fn open_last(&self) -> Result<(), String> {
        let failure = match self.registry() {
            Err(message) => Some(Failure { workspace: None, path: Registry::file(&self.folder), message }),
            Ok(registry) => {
                registry.current.as_deref().and_then(|id| registry.get(id)).cloned().and_then(|workspace| {
                    let message = self.open(workspace.clone()).err()?;
                    Some(Failure { path: workspace.path.clone(), workspace: Some(workspace), message })
                })
            }
        };
        *self.failure.lock().map_err(|_| "the app's state is broken")? = failure;
        Ok(())
    }

    fn open(&self, workspace: Workspace) -> Result<(), String> {
        if let Some(folder) = workspace.path.parent() {
            std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
        }
        let path = workspace.path.to_string_lossy().into_owned();
        let store = ProjectStore::open(path.clone()).map_err(|error| error.to_string())?;
        // They start with the front end's first `connector_call` of `poll`.
        let connectors = ConnectorHub::new(Arc::clone(&store), path);
        let opened = Open { workspace, store, connectors };
        let before = self.open.lock().map_err(|_| "the app's state is broken")?.replace(opened);
        *self.failure.lock().map_err(|_| "the app's state is broken")? = None;
        if let Some(before) = before {
            // Waits for running connectors to end, so not on this thread.
            std::thread::spawn(move || before.connectors.stop());
        }
        Ok(())
    }

    fn store(&self) -> Result<Arc<ProjectStore>, String> {
        Ok(self.current()?.1)
    }

    fn current(&self) -> Result<(Workspace, Arc<ProjectStore>), String> {
        let open = self.open.lock().map_err(|_| "the app's state is broken")?;
        open.as_ref()
            .map(|open| (open.workspace.clone(), Arc::clone(&open.store)))
            .ok_or_else(|| "No workspace is open.".into())
    }

    fn connectors(&self) -> Result<Arc<ConnectorHub>, String> {
        let open = self.open.lock().map_err(|_| "the app's state is broken")?;
        open.as_ref().map(|open| Arc::clone(&open.connectors)).ok_or_else(|| "No workspace is open.".into())
    }
}

fn file_name(path: &Path) -> String {
    path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_else(|| "Workspace".into())
}

/// What the front end needs to draw the workspace switcher, or setup when `workspaces` is empty.
#[derive(Serialize)]
struct Workspaces {
    workspaces: Vec<Workspace>,
    current: Option<String>,
    /// True under `OPENBOARD_STORE`: the one workspace can't be switched or added to.
    pinned: bool,
    failure: Option<Failure>,
}

#[tauri::command]
fn workspace_list(app: State<'_, App>) -> Result<Workspaces, String> {
    let failure = app.failure.lock().map_err(|_| "the app's state is broken")?.clone();
    let registry = match app.registry() {
        // A registry that can't be read is what `failure` reports.
        Err(_) if failure.is_some() => Registry::default(),
        registry => registry?,
    };
    let current =
        app.open.lock().map_err(|_| "the app's state is broken")?.as_ref().map(|open| open.workspace.id.clone());
    Ok(Workspaces { workspaces: registry.workspaces, current, pinned: app.pinned.is_some(), failure })
}

/// Tries again to open the workspace used last, after a start that opened none.
#[tauri::command]
fn workspace_retry(app: State<'_, App>) -> Result<(), String> {
    app.open_last()
}

#[tauri::command]
fn workspace_create_local(app: State<'_, App>, name: String) -> Result<Workspace, String> {
    if app.pinned.is_some() {
        return Err("This window is pinned to one store (OPENBOARD_STORE).".into());
    }
    let mut registry = app.registry()?;
    let id = registry.add_local(&app.folder, &app.default_store, &name);
    registry.current = Some(id.clone());
    let workspace = registry.get(&id).cloned().expect("just added");
    app.open(workspace.clone())?;
    registry.save(&app.folder)?;
    Ok(workspace)
}

#[tauri::command]
fn workspace_open(app: State<'_, App>, id: String) -> Result<Workspace, String> {
    let mut registry = app.registry()?;
    let workspace = registry.get(&id).cloned().ok_or_else(|| format!("No workspace {id}."))?;
    app.open(workspace.clone())?;
    if app.pinned.is_none() {
        registry.current = Some(id);
        registry.save(&app.folder)?;
    }
    Ok(workspace)
}

/// `{"ok": …}` or `{"error": {"kind", "message"}}`, as `ffi::call` answers.
#[tauri::command]
async fn store_call(
    window: tauri::WebviewWindow,
    app: State<'_, App>,
    method: String,
    args: Value,
) -> Result<Value, String> {
    let store = app.store()?;
    let answer = tauri::async_runtime::spawn_blocking(move || openboard_core::ffi::call(&store, &method, &args))
        .await
        .map_err(|error| error.to_string())?;
    if answer.get("ok").is_some() {
        ready::after_store_call(&window);
    }
    Ok(answer)
}

/// The open workspace's connectors: `ffi::connector_call`, answering as `store_call` does.
#[tauri::command]
async fn connector_call(app: State<'_, App>, method: String, args: Value) -> Result<Value, String> {
    let connectors = app.connectors()?;
    tauri::async_runtime::spawn_blocking(move || openboard_core::ffi::connector_call(&connectors, &method, &args))
        .await
        .map_err(|error| error.to_string())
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
    let store = app.store()?;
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
    let (workspace, store) = app.current()?;
    tauri::async_runtime::spawn_blocking(move || files::import(&store, &workspace.path, Path::new(&path), &mode))
        .await
        .map_err(|error| error.to_string())?
}

/// Backs up the open workspace now (`Backups/` beside its file) and answers the file's path.
#[tauri::command]
async fn backup_now(app: State<'_, App>) -> Result<String, String> {
    let (workspace, store) = app.current()?;
    tauri::async_runtime::spawn_blocking(move || {
        files::back_up(&store, &workspace.path).map(|p| p.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Backs up when the last automatic backup is a day old; the new file's path, or null.
#[tauri::command]
async fn backup_if_due(app: State<'_, App>) -> Result<Option<String>, String> {
    let (workspace, store) = app.current()?;
    tauri::async_runtime::spawn_blocking(move || {
        files::back_up_if_due(&store, &workspace.path).map(|p| p.map(|p| p.display().to_string()))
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
    let (workspace, _) = app.current()?;
    open::reveal(&handle, &workspace.path)
}

/// Opens the open workspace's `Backups` folder, making it when no backup has been made yet.
#[tauri::command]
async fn show_backups(handle: tauri::AppHandle, app: State<'_, App>) -> Result<(), String> {
    let (workspace, _) = app.current()?;
    let folder = files::backups_folder(&workspace.path);
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    open::open_folder(&handle, &folder)
}

/// The `openboard` command shipped with the app, and the lines that connect an MCP client to the
/// open workspace.
#[tauri::command]
async fn command_status(app: State<'_, App>) -> Result<command::CommandStatus, String> {
    let store = app.current().ok().map(|(workspace, _)| workspace.path).filter(|path| *path != app.default_store);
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
    let default_store = openboard_core::cli::default_store_path();
    let app = App {
        folder: default_store.parent().map(Path::to_path_buf).unwrap_or_default(),
        default_store,
        pinned: std::env::var_os("OPENBOARD_STORE").filter(|value| !value.is_empty()).map(PathBuf::from),
        open: Mutex::new(None),
        failure: Mutex::new(None),
    };
    // A failure leaves no workspace open, and the front end shows why.
    let _ = app.open_last();
    let testing = std::env::var_os("OPENBOARD_TEST_WINDOW").is_some();
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init()).plugin(tauri_plugin_opener::init());
    // The window comes back at the size and place it was closed in; test windows are placed by
    // `open_window` instead, and don't touch what the user's window remembers.
    if !testing {
        builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());
    }
    builder
        .setup(|app| {
            open_window(app)?;
            Ok(())
        })
        .manage(app)
        .manage(menu::MenuState::default())
        // Another screen can need the icon at another size.
        .on_window_event(|window, event| {
            if let WindowEvent::ScaleFactorChanged { .. } = event
                && let Some(window) = window.get_webview_window(window.label())
            {
                icon::restore(&window);
            }
        })
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            store_call,
            connector_call,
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
            icon::app_icon,
            icon::set_app_icon,
            menu::set_menu,
            menu::menu_items,
            menu::menu_click
        ])
        .build(tauri::generate_context!())
        .expect("the app starts")
        .run(|handle, event| {
            // Connectors run only while the app does.
            if let RunEvent::Exit = event
                && let Ok(connectors) = handle.state::<App>().connectors()
            {
                connectors.stop();
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn app(name: &str) -> App {
        let folder = std::env::temp_dir().join(format!("openboard-app-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&folder).unwrap();
        App {
            default_store: folder.join("OpenBoard.sqlite"),
            folder,
            pinned: None,
            open: Mutex::new(None),
            failure: Mutex::new(None),
        }
    }

    fn failure(app: &App) -> Option<Failure> {
        app.failure.lock().unwrap().clone()
    }

    #[test]
    fn a_fresh_machine_is_no_failure() {
        let app = app("fresh");
        app.open_last().unwrap();
        assert!(failure(&app).is_none());
        assert!(app.current().is_err());
    }

    #[test]
    fn a_store_that_does_not_open_is_named_and_left_alone_and_opens_once_it_can() {
        let app = app("broken-store");
        let junk = b"not a database, but somebody's file all the same".repeat(40);
        std::fs::write(&app.default_store, &junk).unwrap();
        app.open_last().unwrap();
        let failed = failure(&app).unwrap();
        assert_eq!(failed.path, app.default_store);
        assert_eq!(failed.workspace.unwrap().name, "Personal");
        assert!(!failed.message.is_empty());
        assert!(app.current().is_err());
        assert_eq!(std::fs::read(&app.default_store).unwrap(), junk);

        std::fs::remove_file(&app.default_store).unwrap();
        ProjectStore::open(app.default_store.display().to_string()).unwrap();
        app.open_last().unwrap();
        assert!(failure(&app).is_none());
        assert!(app.current().is_ok());
    }

    #[test]
    fn a_registry_that_cannot_be_read_is_a_failure_without_a_workspace() {
        let app = app("broken-registry");
        std::fs::write(Registry::file(&app.folder), "{ half").unwrap();
        app.open_last().unwrap();
        let failed = failure(&app).unwrap();
        assert!(failed.workspace.is_none());
        assert_eq!(failed.path, Registry::file(&app.folder));
    }

    #[test]
    fn opening_another_workspace_ends_the_failure() {
        let app = app("other");
        std::fs::write(&app.default_store, b"junk".repeat(400)).unwrap();
        app.open_last().unwrap();
        assert!(failure(&app).is_some());
        let mut registry = app.registry().unwrap();
        let id = registry.add_local(&app.folder, &app.default_store, "Other");
        app.open(registry.get(&id).unwrap().clone()).unwrap();
        assert!(failure(&app).is_none());
    }
}
