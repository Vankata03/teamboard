//! Keeping test runs away from the user's own data and out of their way.
//!
//! `OPENBOARD_TEST_FOLDER` stands in for the app's data folder (`workspaces.json`, stores, `Server/`), and
//! then secrets go to files in it whatever else is set. `OPENBOARD_TEST_WINDOW=secondary` opens the window
//! on another monitor without taking focus. With either of them, or `OPENBOARD_STORE`, the app doesn't look
//! for one that runs already, and with either of the first two a hosted server listens only on this
//! computer, so no firewall asks. `OPENBOARD_TEST_INSTANCE` names a run whose second start does hand its
//! link over, to the app with the same name only.

use std::ffi::OsString;
use std::path::PathBuf;

fn variable(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|value| !value.is_empty())
}

pub fn folder() -> Option<PathBuf> {
    variable("OPENBOARD_TEST_FOLDER").map(PathBuf::from)
}

pub fn window() -> bool {
    variable("OPENBOARD_TEST_WINDOW").is_some()
}

/// Whether this is a test run.
pub fn on() -> bool {
    folder().is_some() || window() || cfg!(test)
}

/// The name of the run whose starts belong together.
pub fn instance() -> Option<String> {
    variable("OPENBOARD_TEST_INSTANCE").and_then(|name| name.into_string().ok())
}

/// Whether a second start hands over to the first one.
pub fn one_instance() -> bool {
    instance().is_some() || !(on() || variable("OPENBOARD_STORE").is_some())
}

/// For tests that sign in: every one that reads this variable starts by waiting here.
#[cfg(test)]
pub fn secrets_in_files() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    // SAFETY: no other thread reads or writes the environment yet, by the rule above.
    ONCE.call_once(|| unsafe { std::env::set_var("OPENBOARD_SECRETS", "file") });
}

/// Call it first in the process, before there are other threads.
pub fn prepare() {
    if folder().is_some() {
        // SAFETY: nothing else runs yet that could read the environment.
        unsafe { std::env::set_var("OPENBOARD_SECRETS", "file") };
    }
}
