//! Where the app keeps its data on this platform.

use std::path::PathBuf;

/// The store the app and the command share when no other path is given.
pub fn default_store() -> String {
    default_store_path().to_string_lossy().into_owned()
}

/// Where the app keeps its data on this platform, and so where the command looks by default:
/// `~/Library/Application Support/OpenBoard` on macOS, `%APPDATA%\OpenBoard` on Windows, and the XDG
/// data folder elsewhere.
pub fn default_store_path() -> PathBuf {
    data_folder().join("OpenBoard").join("OpenBoard.sqlite")
}

fn data_folder() -> PathBuf {
    let variable = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    if cfg!(target_os = "macos") {
        variable("HOME").unwrap_or_default().join("Library/Application Support")
    } else if cfg!(windows) {
        variable("APPDATA")
            .or_else(|| variable("USERPROFILE").map(|home| home.join("AppData").join("Roaming")))
            .unwrap_or_default()
    } else {
        variable("XDG_DATA_HOME")
            .filter(|path| path.is_absolute())
            .or_else(|| variable("HOME").map(|home| home.join(".local").join("share")))
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_default_store_is_in_the_platform_data_folder() {
        let path = super::default_store_path();
        assert!(path.ends_with("OpenBoard/OpenBoard.sqlite"), "{}", path.display());
        if cfg!(windows) {
            assert!(path.to_string_lossy().contains("AppData") || std::env::var_os("APPDATA").is_some());
        }
    }
}
