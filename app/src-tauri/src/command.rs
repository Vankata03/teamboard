//! The `openboard` command that ships beside the app, and putting it on the user's PATH.
//!
//! An install holds two programs: the app, and `openboard` (the command and its MCP server) in the
//! same folder; `app/scripts/bundle.mjs` packs them together. The command is a program of its own
//! because a Windows app built without a console can't answer in a terminal.
//!
//! - Windows: the app's folder is added to the user's PATH in the registry (`HKCU\Environment`).
//! - macOS and Linux: `~/.local/bin/openboard` links to it. A Linux package puts it in `/usr/bin`,
//!   which is on PATH already, so there is nothing to change.
//!
//! `OPENBOARD_TEST_PATH_KEY` names another registry key under `HKCU` to use in place of
//! `Environment`, so end-to-end runs never touch the user's PATH.

use std::path::{Path, PathBuf};

use openboard_core::connector::runner::command_beside;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct CommandStatus {
    /// Where the command is, or null when this copy of the app has none that will stay in place.
    executable: Option<String>,
    /// A new terminal finds `openboard` (on macOS and Linux: it is linked in `~/.local/bin`).
    installed: bool,
    /// The app can turn `installed` on and off.
    can_change: bool,
    /// One sentence for Settings: what is on, or why it can't be changed.
    detail: String,
    /// The command line that connects Claude Code to the open workspace.
    mcp: Option<String>,
    /// The same for Claude Code inside WSL; Windows only.
    mcp_wsl: Option<String>,
}

/// The shipped command and whether terminals find it. `store` is the open workspace's file when it
/// isn't the default one, which the command opens without being told.
pub fn status(store: Option<&Path>) -> Result<CommandStatus, String> {
    let exe = match shipped() {
        Ok(exe) => exe,
        Err(detail) => {
            return Ok(CommandStatus {
                executable: None,
                installed: false,
                can_change: false,
                detail,
                mcp: None,
                mcp_wsl: None,
            });
        }
    };
    let (installed, can_change, detail) = system::state(&exe)?;
    Ok(CommandStatus {
        installed,
        can_change,
        detail,
        mcp: Some(mcp_command(&exe, store)),
        mcp_wsl: cfg!(windows).then(|| mcp_command_wsl(&exe, store)),
        executable: Some(exe.display().to_string()),
    })
}

/// Makes terminals find the command, or stops that.
pub fn set_installed(on: bool) -> Result<(), String> {
    let exe = shipped()?;
    if on { system::install(&exe) } else { system::uninstall(&exe) }
}

/// The command beside this app, or why there's none to point terminals and agents at.
fn shipped() -> Result<PathBuf, String> {
    let app = std::env::current_exe().map_err(|error| error.to_string())?;
    if let Some(reason) = temporary_place(&app, std::env::var_os("APPIMAGE").is_some()) {
        return Err(reason.into());
    }
    command_beside(&app).ok_or_else(|| "This copy of OpenBoard came without the openboard command.".into())
}

/// Why a path to `app` would stop working once the app quits, if it would.
fn temporary_place(app: &Path, app_image: bool) -> Option<&'static str> {
    if app_image {
        return Some("An AppImage can't share its openboard command. Install the .deb or .rpm package to use it.");
    }
    // macOS runs a downloaded app from a random read-only folder until it is moved.
    let moved = app.components().any(|part| part.as_os_str() == "AppTranslocation");
    if moved || (cfg!(target_os = "macos") && app.starts_with("/Volumes")) {
        return Some("Move OpenBoard to the Applications folder and open it again to use the openboard command.");
    }
    None
}

fn mcp_command(exe: &Path, store: Option<&Path>) -> String {
    let quote = if cfg!(windows) { quote_windows } else { quote_shell };
    mcp_line(&quote(&exe.display().to_string()), store.map(|path| quote(&path.display().to_string())))
}

/// WSL starts the Windows program through its `/mnt` path; the store stays a Windows path, since
/// the Windows program opens it.
fn mcp_command_wsl(exe: &Path, store: Option<&Path>) -> String {
    mcp_line(
        &quote_shell(&wsl_path(&exe.display().to_string())),
        store.map(|path| quote_shell(&path.display().to_string())),
    )
}

fn mcp_line(exe: &str, store: Option<String>) -> String {
    let store = store.map(|path| format!(" --store {path}")).unwrap_or_default();
    format!("claude mcp add openboard -- {exe}{store} mcp")
}

/// Double quotes work in both PowerShell and cmd, and a Windows path can't contain one.
fn quote_windows(text: &str) -> String {
    format!("\"{text}\"")
}

fn quote_shell(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// `C:\Apps\openboard.exe` as WSL sees it: `/mnt/c/Apps/openboard.exe`.
fn wsl_path(windows: &str) -> String {
    let path = windows.replace('\\', "/");
    match path.split_once(":/") {
        Some((drive, rest)) if drive.len() == 1 => format!("/mnt/{}/{rest}", drive.to_ascii_lowercase()),
        _ => path,
    }
}

/// Edits of a `;`-separated Windows PATH value. Every other entry stays exactly as it was.
#[cfg(any(windows, test))]
mod path_value {
    pub fn contains(value: &str, folder: &str) -> bool {
        value.split(';').any(|entry| same(entry, folder))
    }

    pub fn add(value: &str, folder: &str) -> String {
        if contains(value, folder) {
            return value.into();
        }
        let separator = if value.is_empty() || value.ends_with(';') { "" } else { ";" };
        format!("{value}{separator}{folder}")
    }

    pub fn remove(value: &str, folder: &str) -> String {
        value.split(';').filter(|entry| !same(entry, folder)).collect::<Vec<_>>().join(";")
    }

    fn same(entry: &str, folder: &str) -> bool {
        let clean = |text: &str| text.trim().trim_matches('"').trim_end_matches('\\').to_lowercase();
        !entry.trim().is_empty() && clean(&expand(entry)) == clean(folder)
    }

    /// Fills in `%NAME%`, for comparing only: what is written back keeps the variables.
    fn expand(entry: &str) -> String {
        let mut parts = entry.split('%');
        let mut text = parts.next().unwrap_or_default().to_string();
        while let Some(name) = parts.next() {
            match (parts.next(), std::env::var(name)) {
                (Some(rest), Ok(value)) => text.push_str(&format!("{value}{rest}")),
                (Some(rest), Err(_)) => text.push_str(&format!("%{name}%{rest}")),
                (None, _) => text.push_str(&format!("%{name}")),
            }
        }
        text
    }
}

#[cfg(windows)]
mod system {
    use std::io::ErrorKind;
    use std::path::Path;

    use winreg::enums::{HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ};
    use winreg::types::ToRegValue;
    use winreg::{RegKey, RegValue};

    use super::path_value;

    pub fn state(exe: &Path) -> Result<(bool, bool, String), String> {
        let folder = folder(exe)?;
        let installed = path_value::contains(&read()?.0, &folder);
        Ok((installed, true, format!("Adds {folder} to your PATH. Terminals opened after that find openboard.")))
    }

    pub fn install(exe: &Path) -> Result<(), String> {
        edit(&folder(exe)?, path_value::add)
    }

    pub fn uninstall(exe: &Path) -> Result<(), String> {
        edit(&folder(exe)?, path_value::remove)
    }

    fn folder(exe: &Path) -> Result<String, String> {
        exe.parent().map(|folder| folder.display().to_string()).ok_or_else(|| "The command has no folder.".into())
    }

    fn edit(folder: &str, change: fn(&str, &str) -> String) -> Result<(), String> {
        let (value, kind) = read()?;
        let changed = change(&value, folder);
        if changed == value {
            return Ok(());
        }
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key_name()).map_err(refused)?;
        let bytes = changed.to_reg_value().bytes;
        key.set_raw_value("Path", &RegValue { bytes, vtype: kind }).map_err(refused)?;
        if test_key().is_none() {
            announce();
        }
        Ok(())
    }

    /// The user's PATH as stored, with its variables unexpanded, and its registry type. Only a
    /// missing value counts as empty: any other failure stops the edit, so it can't wipe the PATH.
    fn read() -> Result<(String, winreg::enums::RegType), String> {
        let key = match RegKey::predef(HKEY_CURRENT_USER).open_subkey(key_name()) {
            Ok(key) => key,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok((String::new(), REG_EXPAND_SZ)),
            Err(error) => return Err(refused(error)),
        };
        let raw = match key.get_raw_value("Path") {
            Ok(raw) => raw,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok((String::new(), REG_EXPAND_SZ)),
            Err(error) => return Err(refused(error)),
        };
        if raw.vtype != REG_SZ && raw.vtype != REG_EXPAND_SZ {
            return Err("Your PATH isn't stored as text, so it was left alone.".into());
        }
        let value = key.get_value::<String, _>("Path").map_err(refused)?;
        Ok((value, raw.vtype))
    }

    fn refused(error: std::io::Error) -> String {
        format!("Your PATH can't be changed: {error}")
    }

    fn test_key() -> Option<String> {
        std::env::var("OPENBOARD_TEST_PATH_KEY").ok().filter(|key| !key.is_empty())
    }

    fn key_name() -> String {
        test_key().unwrap_or_else(|| "Environment".into())
    }

    /// Tells running programs the environment changed, so terminals opened from now on see it.
    fn announce() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
        };
        let name: Vec<u16> = "Environment\0".encode_utf16().collect();
        // SAFETY: `name` is a NUL-terminated string that outlives the call, which waits for answers.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                name.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                1000,
                std::ptr::null_mut(),
            );
        }
    }
}

#[cfg(not(windows))]
mod system {
    use std::path::{Path, PathBuf};

    pub fn state(exe: &Path) -> Result<(bool, bool, String), String> {
        let on_path = std::env::var_os("PATH")
            .is_some_and(|path| std::env::split_paths(&path).any(|folder| exe.parent() == Some(folder.as_path())));
        if on_path {
            return Ok((true, false, format!("Installed with the app as {}.", exe.display())));
        }
        let link = link()?;
        let detail = format!(
            "Links {} to the command in the app. If a terminal doesn't find it, add ~/.local/bin to your PATH.",
            link.display()
        );
        Ok((super::link::is_ours(&link, exe), true, detail))
    }

    pub fn install(exe: &Path) -> Result<(), String> {
        super::link::make(&link()?, exe)
    }

    pub fn uninstall(exe: &Path) -> Result<(), String> {
        super::link::remove(&link()?, exe)
    }

    fn link() -> Result<PathBuf, String> {
        std::env::var_os("HOME")
            .filter(|home| !home.is_empty())
            .map(|home| Path::new(&home).join(".local/bin/openboard"))
            .ok_or_else(|| "There's no home folder to link the command in.".into())
    }
}

#[cfg(not(windows))]
mod link {
    use std::path::Path;

    pub fn is_ours(link: &Path, exe: &Path) -> bool {
        std::fs::read_link(link).is_ok_and(|target| target == exe)
    }

    /// Replaces a link to another copy's `openboard`; anything else in the way is left alone.
    pub fn make(link: &Path, exe: &Path) -> Result<(), String> {
        if let Some(folder) = link.parent() {
            std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
        }
        if link.symlink_metadata().is_ok() {
            let replaceable =
                std::fs::read_link(link).is_ok_and(|target| target.file_name().is_some_and(|name| name == "openboard"));
            if !replaceable {
                return Err(format!(
                    "{} already exists and isn't OpenBoard's link. Move it away first.",
                    link.display()
                ));
            }
            std::fs::remove_file(link).map_err(|error| error.to_string())?;
        }
        std::os::unix::fs::symlink(exe, link).map_err(|error| format!("Couldn't link {}: {error}", link.display()))
    }

    pub fn remove(link: &Path, exe: &Path) -> Result<(), String> {
        if is_ours(link, exe) { std::fs::remove_file(link).map_err(|error| error.to_string()) } else { Ok(()) }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn links_replace_links_and_never_files() {
            let dir = std::env::temp_dir().join(format!("openboard-link-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let (link, old, new) = (dir.join("bin/openboard"), dir.join("old/openboard"), dir.join("new/openboard"));
            make(&link, &old).unwrap();
            assert!(is_ours(&link, &old));
            // The old copy is gone; its dangling link gives way to the new one.
            make(&link, &new).unwrap();
            assert!(is_ours(&link, &new));
            // Another copy's link isn't this one's to remove.
            remove(&link, &old).unwrap();
            assert!(is_ours(&link, &new));
            remove(&link, &new).unwrap();
            assert!(link.symlink_metadata().is_err());

            std::fs::write(&link, "a program").unwrap();
            assert!(make(&link, &new).is_err());
            remove(&link, &new).unwrap();
            assert_eq!(std::fs::read_to_string(&link).unwrap(), "a program");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_edit_leaves_the_other_entries_alone() {
        let before = r"%USERPROFILE%\bin;;C:\Tools\";
        let folder = r"C:\Users\Me\AppData\Local\OpenBoard";
        let after = path_value::add(before, folder);
        assert_eq!(after, format!("{before};{folder}"));
        assert_eq!(path_value::add(&after, folder), after);
        assert_eq!(path_value::remove(&after, folder), before);
        assert_eq!(path_value::add("", folder), folder);
        assert_eq!(path_value::add(r"C:\Tools;", folder), format!(r"C:\Tools;{folder}"));
    }

    #[test]
    fn a_path_entry_matches_in_any_spelling() {
        let folder = r"C:\Apps\OpenBoard";
        assert!(path_value::contains(r"C:\Tools;c:\apps\openboard\", folder));
        assert!(path_value::contains(r#""C:\Apps\OpenBoard""#, folder));
        assert!(!path_value::contains(r"C:\Apps\OpenBoard\bin;C:\Apps", folder));
        assert!(!path_value::contains("", folder));
        // An unknown variable or a lone % is plain text.
        assert!(!path_value::contains(r"%OPENBOARD_NO_SUCH%\x;100%", folder));
        // CARGO_MANIFEST_DIR is set for every test run.
        let here = format!(r"{}\bin", std::env::var("CARGO_MANIFEST_DIR").unwrap());
        assert!(path_value::contains(r"%CARGO_MANIFEST_DIR%\bin", &here));
    }

    #[test]
    fn mcp_commands_name_the_program_and_a_store_that_isnt_the_default() {
        assert_eq!(mcp_line("openboard", None), "claude mcp add openboard -- openboard mcp");
        assert_eq!(
            mcp_command_wsl(
                Path::new(r"C:\Program Files\OpenBoard\openboard.exe"),
                Some(Path::new(r"D:\Data\w1.sqlite"))
            ),
            r"claude mcp add openboard -- '/mnt/c/Program Files/OpenBoard/openboard.exe' --store 'D:\Data\w1.sqlite' mcp"
        );
        assert_eq!(quote_windows(r"C:\My Apps\openboard.exe"), r#""C:\My Apps\openboard.exe""#);
        assert_eq!(quote_shell("/it's here"), r"'/it'\''s here'");
    }

    #[test]
    fn an_app_in_a_temporary_place_has_no_command_to_share() {
        assert!(temporary_place(Path::new("/usr/bin/openboard-desktop"), false).is_none());
        assert!(temporary_place(Path::new("/tmp/.mount_x/usr/bin/openboard-desktop"), true).is_some());
        let translocated = "/private/var/folders/x/AppTranslocation/1/d/OpenBoard.app/Contents/MacOS/openboard-desktop";
        assert!(temporary_place(Path::new(translocated), false).is_some());
    }
}
