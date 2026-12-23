//! Handing things to the system: a web link to the browser, a file shown in the file manager.
//!
//! Only `http`, `https` and `mailto` links open. A work item's evidence can be any text an agent
//! wrote, so a path is never opened with its default program (that could run it); it is shown in
//! its folder instead.
//!
//! `OPENBOARD_TEST_OPEN` names a file that receives one line per request (`url <link>`,
//! `reveal <path>`, `folder <path>` or `gitnav <link>`) in place of the browser, file manager or GitNav, so
//! end-to-end runs can check what would open without a window appearing.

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

/// Opens a commit in GitNav, a Git viewer for macOS, through its `gitnav://commit` link.
pub fn open_gitnav(repository: &str, id: &str) -> Result<(), String> {
    let url = gitnav_link(repository, id)?;
    if let Some(log) = test_log() {
        return record(&log, "gitnav", &url);
    }
    #[cfg(target_os = "macos")]
    {
        // `open` fails when no app takes the link; the opener plugin wouldn't say so.
        let opened =
            std::process::Command::new("/usr/bin/open").arg(&url).output().map_err(|error| error.to_string())?;
        if opened.status.success() {
            return Ok(());
        }
        Err("Install a GitNav version with commit-link support, or choose OpenBoard in Settings.".into())
    }
    #[cfg(not(target_os = "macos"))]
    Err("GitNav runs on macOS only. Choose OpenBoard or GitHub in Settings.".into())
}

fn gitnav_link(repository: &str, id: &str) -> Result<String, String> {
    let url = tauri::Url::parse_with_params("gitnav://commit", [("repository", repository), ("id", id)])
        .map_err(|error| error.to_string())?;
    // A form writes a space as `+`, which a plain URL query reads as a plus sign.
    Ok(url.as_str().replace('+', "%20"))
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
    use super::{gitnav_link, is_web_link};

    #[test]
    fn a_gitnav_link_carries_the_repository_and_commit() {
        let link = gitnav_link("/Users/me/My code/a+b&c", "abc1234").unwrap();
        assert_eq!(link, "gitnav://commit?repository=%2FUsers%2Fme%2FMy%20code%2Fa%2Bb%26c&id=abc1234");
    }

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
