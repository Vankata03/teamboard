//! Handing things to the system: a web link to the browser, a file shown in the file manager.
//!
//! Only `http`, `https` and `mailto` links open. A work item's evidence can be any text an agent
//! wrote, so a path is never opened with its default program (that could run it); it is shown in
//! its folder instead.
//!
//! `OPENBOARD_TEST_OPEN` names a file that receives one line per request (`url <link>`,
//! `reveal <path>` or `folder <path>`) in place of the browser or file manager, so end-to-end runs can check what
//! would open without a window appearing.

use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// True for the links the app hands to the browser or mail program.
pub fn is_web_link(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    ["http://", "https://", "mailto:"].iter().any(|scheme| lower.starts_with(scheme) && lower.len() > scheme.len())
}

/// Opens a web or mail link in the default program.
pub fn open_url(app: &AppHandle, url: &str) -> Result<(), String> {
    let url = url.trim();
    if !is_web_link(url) {
        return Err(format!("Only http, https and mailto links open: {url}"));
    }
    if let Some(log) = test_log() {
        return record(&log, "url", url);
    }
    app.opener().open_url(url, None::<&str>).map_err(|error| format!("Couldn't open {url}: {error}"))
}

/// Shows a file or folder selected in the system file manager.
pub fn reveal(app: &AppHandle, path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("{} doesn't exist.", path.display()));
    }
    if let Some(log) = test_log() {
        return record(&log, "reveal", &path.display().to_string());
    }
    app.opener().reveal_item_in_dir(path).map_err(|error| format!("Couldn't show {}: {error}", path.display()))
}

/// Opens a folder in the system file manager.
pub fn open_folder(app: &AppHandle, folder: &Path) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("{} isn't a folder.", folder.display()));
    }
    if let Some(log) = test_log() {
        return record(&log, "folder", &folder.display().to_string());
    }
    app.opener()
        .open_path(folder.display().to_string(), None::<&str>)
        .map_err(|error| format!("Couldn't open {}: {error}", folder.display()))
}

fn test_log() -> Option<PathBuf> {
    std::env::var_os("OPENBOARD_TEST_OPEN").filter(|value| !value.is_empty()).map(PathBuf::from)
}

fn record(log: &Path, kind: &str, target: &str) -> Result<(), String> {
    let mut file =
        std::fs::OpenOptions::new().create(true).append(true).open(log).map_err(|error| error.to_string())?;
    writeln!(file, "{kind} {target}").map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::is_web_link;

    #[test]
    fn only_web_and_mail_links_open() {
        assert!(is_web_link("https://example.com/a"));
        assert!(is_web_link("  HTTP://example.com"));
        assert!(is_web_link("mailto:someone@example.com"));
        assert!(!is_web_link("https://"));
        assert!(!is_web_link("file:///C:/Windows/system32/calc.exe"));
        assert!(!is_web_link("C:\\tools\\run.bat"));
        assert!(!is_web_link("javascript:alert(1)"));
    }
}
