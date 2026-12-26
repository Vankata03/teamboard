//! The data folder: one server at a time has it, and what is in it is for its owner's eyes only.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::Write;
use std::path::Path;

/// The right to run a server on a data folder. The system takes the lock back when the process dies,
/// however it does. The commands work on the databases beside a running server and don't ask for it.
pub(crate) struct DataFolder {
    _lock: File,
}

impl DataFolder {
    /// Makes the folder when it isn't there. Refused while another server has it, in this process too.
    pub fn take(path: &Path) -> Result<Self, String> {
        let failed = |error: std::io::Error| format!("Can't use the data folder {}: {error}", path.display());
        make_private_folder(path).map_err(failed)?;
        let file = path.join("server.lock");
        // Never deleted: a server that waits on a deleted file and one that makes it anew would both win.
        let lock = OpenOptions::new().create(true).truncate(false).write(true).open(file).map_err(failed)?;
        match lock.try_lock() {
            Ok(()) => Ok(Self { _lock: lock }),
            Err(TryLockError::WouldBlock) => {
                Err(format!("Another OpenBoard server is running on the data folder {}.", path.display()))
            }
            Err(TryLockError::Error(error)) => Err(failed(error)),
        }
    }
}

/// Makes the folder, for the owner's eyes only where the system has such permissions: it holds
/// password hashes. One that's there keeps the permissions it has.
pub(crate) fn make_private_folder(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Writes a file that only its owner may read, whole or not at all.
pub(crate) fn write_private_file(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let part = path.with_extension("part");
    // One left by a crash may have other permissions.
    match std::fs::remove_file(&part) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&part)?;
    file.write_all(content)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(part, path)
}
