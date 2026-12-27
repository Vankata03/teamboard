//! What is typed and not saved yet, on the disk. The page saves a title or notes after a pause, and the window
//! asks it before closing, but nobody asks when the user logs out, the power goes or the app crashes. So the
//! page hands over every unsaved text a moment after each key, and reads them back at the next start. The page
//! says what the text means; here it is only a file, which is gone when nothing is unsaved.

use std::path::PathBuf;
use std::sync::Mutex;

use crate::workspaces::write_whole;

pub struct Drafts {
    file: PathBuf,
    /// One at a time: they share a temporary file.
    turn: Mutex<()>,
}

impl Drafts {
    pub fn at(file: PathBuf) -> Self {
        Self { file, turn: Mutex::default() }
    }

    pub fn read(&self) -> Option<String> {
        let _turn = self.turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        std::fs::read_to_string(&self.file).ok()
    }

    /// Keeps `text` in place of what was kept before; none takes the file away.
    pub fn keep(&self, text: Option<&str>) -> std::io::Result<()> {
        let _turn = self.turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match text {
            Some(text) => write_whole(&self.file, text),
            None => match std::fs::remove_file(&self.file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_next_start_reads_what_was_kept_until_nothing_is() {
        let folder = std::env::temp_dir().join(format!("openboard-drafts-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("unsaved.json");
        let drafts = Drafts::at(file.clone());
        assert_eq!(drafts.read(), None);
        drafts.keep(None).unwrap();
        drafts.keep(Some("[1]")).unwrap();
        drafts.keep(Some("[2]")).unwrap();
        assert_eq!(Drafts::at(file).read().as_deref(), Some("[2]"));
        drafts.keep(None).unwrap();
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
    }
}
