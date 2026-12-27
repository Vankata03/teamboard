//! `teamboard://` invite links the system opens the app with (docs/architecture/SYNC.md, "Invite links").
//! They reach the page as text and fill in the Join form; nothing here acts on one.
//!
//! The installers register the scheme (`plugins.deep-link` in `tauri.conf.json`). On Windows and Linux the
//! link comes as an argument of a new process, which hands it to the app that runs already; macOS tells the
//! running app.

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};

const SCHEME: &str = "teamboard://";
/// As long as the client takes one.
const LONGEST: usize = 2048;

#[derive(Default)]
pub struct Links(Mutex<Waiting>);

#[derive(Default)]
struct Waiting {
    link: Option<String>,
    /// The page has asked, so it hears events from now on.
    listening: bool,
}

/// The invite link among a process's arguments.
pub fn among(arguments: impl IntoIterator<Item = String>) -> Option<String> {
    let link = |text: &String| {
        text.len() <= LONGEST && text.get(..SCHEME.len()).is_some_and(|start| start.eq_ignore_ascii_case(SCHEME))
    };
    arguments.into_iter().find(link)
}

impl Links {
    /// Answers the link when the page is there to be told, and keeps it otherwise. The last one counts.
    fn arrive(&self, link: String) -> Option<String> {
        let mut waiting = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if waiting.listening {
            return Some(link);
        }
        waiting.link = Some(link);
        None
    }

    /// The link that came before the page listened, once.
    pub fn take(&self) -> Option<String> {
        let mut waiting = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        waiting.listening = true;
        waiting.link.take()
    }
}

/// A link was opened: the page gets it, now or when it asks.
pub fn arrived(app: &AppHandle, link: String) {
    if let Some(link) = app.state::<Links>().arrive(link) {
        let _ = app.emit("team_link", link);
    }
}

/// Brings the window to the front, for a second start of the app.
pub fn come_forward(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let _ = window.unminimize();
    if !crate::testing::on() {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_invite_link_is_taken_from_the_arguments() {
        let found = |arguments: &[&str]| among(arguments.iter().map(|text| text.to_string()));
        assert_eq!(found(&["app.exe", "--flag", "https://example.com"]), None);
        assert_eq!(found(&["app.exe", "TeamBoard://join?server=x"]).as_deref(), Some("TeamBoard://join?server=x"));
        assert_eq!(found(&["app.exe", &format!("teamboard://{}", "x".repeat(LONGEST))]), None);
    }

    #[test]
    fn a_link_waits_for_the_page_and_is_answered_once() {
        let links = Links::default();
        assert_eq!(links.arrive("one".into()), None);
        assert_eq!(links.arrive("two".into()), None);
        assert_eq!(links.take().as_deref(), Some("two"));
        assert_eq!(links.take(), None);
        assert_eq!(links.arrive("three".into()).as_deref(), Some("three"));
    }
}
