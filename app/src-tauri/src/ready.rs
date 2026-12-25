//! Proof for the packaged-app check (`app/tests/smoke.mjs`) that the front end is drawn and reads
//! the store. With `OPENBOARD_TEST_READY` naming a file, every store call the page makes and gets an
//! answer to is followed, half a second later, by writing the text the page shows to that file (as
//! a JSON string). Text from the store can only be there when the page called it and drew the
//! answer. Without the variable nothing happens.

use std::path::PathBuf;
use std::time::Duration;

use tauri::WebviewWindow;

pub fn after_store_call(window: &WebviewWindow) {
    let Some(file) = std::env::var_os("OPENBOARD_TEST_READY").filter(|value| !value.is_empty()).map(PathBuf::from)
    else {
        return;
    };
    let window = window.clone();
    std::thread::spawn(move || {
        // The page draws the answer first.
        std::thread::sleep(Duration::from_millis(500));
        let written = window.eval_with_callback("document.body.innerText", move |text| {
            if let Err(error) = std::fs::write(&file, text) {
                eprintln!("{}: {error}", file.display());
            }
        });
        if let Err(error) = written {
            eprintln!("The page's text can't be read: {error}");
        }
    });
}
