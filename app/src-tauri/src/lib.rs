//! The desktop shell: one Tauri command, `store_call`, that runs a store method by name with JSON
//! arguments. It uses the same JSON bridge as the Windows app (`openboard_core::ffi::call`), so every
//! rule stays in the core and the front end calls methods by the names the store already uses.

use std::path::PathBuf;
use std::sync::Arc;

use openboard_core::ProjectStore;
use serde_json::Value;
use tauri::State;

struct Store(Arc<ProjectStore>);

/// `{"ok": …}` or `{"error": {"kind", "message"}}`, as `ffi::call` answers.
#[tauri::command]
async fn store_call(store: State<'_, Store>, method: String, args: Value) -> Result<Value, String> {
    let store = store.0.clone();
    tauri::async_runtime::spawn_blocking(move || openboard_core::ffi::call(&store, &method, &args))
        .await
        .map_err(|error| error.to_string())
}

/// `OPENBOARD_STORE` when set (tests and trials use a copy), otherwise the same file the command uses.
fn store_path() -> PathBuf {
    std::env::var_os("OPENBOARD_STORE").map(PathBuf::from).unwrap_or_else(openboard_core::cli::default_store_path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let path = store_path();
    if let Some(folder) = path.parent() {
        let _ = std::fs::create_dir_all(folder);
    }
    let store = ProjectStore::open(path.to_string_lossy().into_owned()).expect("the store opens");
    tauri::Builder::default()
        .manage(Store(store))
        .invoke_handler(tauri::generate_handler![store_call])
        .run(tauri::generate_context!())
        .expect("the app starts");
}
