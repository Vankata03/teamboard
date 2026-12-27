//! Closing the window without losing what was just typed. A title or notes are saved after a pause, so the
//! page is asked first: it saves and answers with `close_window`. The window doesn't wait long for a page
//! that hangs. When the store refuses a text, the first try leaves the window open, with the page saying
//! so. The second asks again, so that anything typed since is saved, and closes it whatever the answer.

use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, CloseRequestApi, Emitter, Manager, State, WebviewWindow};

const PATIENCE: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct Closing(Mutex<Now>);

#[derive(Default)]
struct Now {
    /// The page hears the question.
    ready: bool,
    /// The try that is being answered, counted up.
    asked: u64,
    waiting: bool,
    /// The page couldn't save everything last time.
    refused: bool,
}

impl Closing {
    /// The number of the question to ask, or none to close at once.
    fn ask(&self) -> Option<u64> {
        let mut now = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !now.ready {
            return None;
        }
        // A second click asks nothing new, and the first question's patience goes on.
        if !now.waiting {
            now.waiting = true;
            now.asked += 1;
        }
        Some(now.asked)
    }

    /// Whether to close, now that the page has answered.
    fn answer(&self, saved: bool) -> bool {
        let mut now = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let asked = std::mem::take(&mut now.waiting);
        let refused = std::mem::replace(&mut now.refused, !saved);
        asked && (saved || refused)
    }

    fn still(&self, asked: u64) -> bool {
        let now = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        now.waiting && now.asked == asked
    }
}

pub fn requested(window: &WebviewWindow, api: &CloseRequestApi) {
    let Some(asked) = window.state::<Closing>().ask() else { return };
    api.prevent_close();
    let _ = window.emit("closing", ());
    let window = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PATIENCE);
        if window.state::<Closing>().still(asked) {
            let _ = window.destroy();
        }
    });
}

/// Closes the main window as its button does. With it the app ends.
pub fn quit(app: &AppHandle) {
    match app.get_webview_window("main") {
        Some(window) => drop(window.close()),
        None => app.exit(0),
    }
}

/// The page listens for `closing` from now on.
#[tauri::command]
pub fn close_ready(closing: State<'_, Closing>) {
    closing.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).ready = true;
}

/// The page's answer to `closing`: whether everything typed is saved.
#[tauri::command]
pub fn close_window(window: WebviewWindow, closing: State<'_, Closing>, saved: bool) -> Result<(), String> {
    if closing.answer(saved) { window.destroy().map_err(|error| error.to_string()) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_window_waits_for_the_page_and_closes_on_the_second_try() {
        let closing = Closing::default();
        assert_eq!(closing.ask(), None, "a page that isn't there isn't asked");
        closing.0.lock().unwrap().ready = true;
        let first = closing.ask().unwrap();
        assert_eq!(closing.ask(), Some(first));
        assert!(closing.still(first));
        assert!(!closing.answer(false));
        assert!(!closing.still(first));
        // Asked again, because more may have been typed since.
        let second = closing.ask().unwrap();
        assert!(second > first && closing.answer(false));
        // One that was saved in between starts anew.
        closing.ask();
        closing.answer(true);
        closing.ask();
        assert!(!closing.answer(false));
    }
}
