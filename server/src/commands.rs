//! What the binary does besides serving. These work on the data folder, also while a server runs on it.

use std::io::{BufRead, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::accounts::{Accounts, normalized_email, now_millis};
use crate::config::Config;
use crate::folder::{make_private_folder, write_private_file};
use crate::tls::{CERTIFICATE_FILE, KEY_FILE};
use crate::{api, secrets};

const STORE_FILE: &str = "OpenBoard.sqlite";

pub(crate) fn accounts_file(data: &Path) -> PathBuf {
    data.join("server.sqlite")
}

pub(crate) fn workspace_file(data: &Path, id: &str) -> PathBuf {
    data.join("workspaces").join(id).join(STORE_FILE)
}

/// Opens the accounts of a server that has run already; a wrong folder isn't filled with a new one.
fn existing_accounts(data: &Path) -> Result<Accounts, String> {
    let file = accounts_file(data);
    if !file.is_file() {
        return Err(format!("There is no server in {}. Set OPENBOARD_DATA to its data folder.", data.display()));
    }
    Accounts::open(&file).map_err(|error| error.message)
}

/// Sets the password on the first line of `input` for the account and ends its sessions.
pub fn reset_password(config: &Config, email: &str, input: impl BufRead) -> Result<(), String> {
    let accounts = existing_accounts(&config.data)?;
    let email = normalized_email(email);
    let (user_id, _) = accounts
        .password_of(&email)
        .map_err(|error| error.message)?
        .ok_or_else(|| format!("There is no account with the email {email}."))?;
    let mut password = String::new();
    // Bounded, in case the input is something endless.
    input.take(64 * 1024).read_line(&mut password).map_err(|error| format!("Can't read the password: {error}"))?;
    let password = password.trim_end_matches(['\r', '\n']);
    secrets::check_new_password(password).map_err(|error| error.message)?;
    let hash = secrets::hash_password(password).map_err(|error| error.message)?;
    accounts.set_password(&user_id, None, &hash, None).map_err(|error| error.message)?;
    Ok(())
}

/// Copies every database into `folder`, laid out like the data folder, so the copy is one. Each file is
/// as of one moment; a workspace added after the copy started isn't in it. A certificate the server made
/// is, or clients that trust it would refuse the restored server. Answers how many workspaces.
pub fn backup(config: &Config, folder: &Path) -> Result<usize, String> {
    existing_accounts(&config.data)?;
    let failed = |error: std::io::Error| format!("Can't write to {}: {error}", folder.display());
    if folder.exists() && std::fs::read_dir(folder).map_err(failed)?.next().is_some() {
        return Err(format!("{} isn't empty. Give a new folder, so no older backup is lost.", folder.display()));
    }
    make_private_folder(folder).map_err(failed)?;
    let copy = |from: &Path, to: &Path| {
        copy_database(from, to).map_err(|error| format!("Can't copy {}: {error}", from.display()))
    };
    let accounts_copy = accounts_file(folder);
    copy(&accounts_file(&config.data), &accounts_copy)?;
    // From the copy: these are the workspaces its accounts know.
    let ids = Accounts::open(&accounts_copy).and_then(|copy| copy.workspace_ids()).map_err(|error| error.message)?;
    for id in &ids {
        copy(&workspace_file(&config.data, id), &workspace_file(folder, id))?;
    }
    for name in [CERTIFICATE_FILE, KEY_FILE] {
        match std::fs::read(config.data.join(name)) {
            Ok(content) => write_private_file(&folder.join(name), &content).map_err(failed)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Can't copy {name}: {error}")),
        }
    }
    Ok(ids.len())
}

/// Copies a database as SQLite sees it, with what is still in its write-ahead log. Copying the file
/// while it's in use could miss that or catch half a write.
pub(crate) fn copy_database(from: &Path, to: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = Connection::open_with_flags(from, flags)?;
    connection.busy_timeout(Duration::from_secs(10))?;
    connection.execute("VACUUM INTO ?1", [to.to_str().ok_or("the path isn't UTF-8")?])?;
    Ok(())
}

/// Moves a deleted workspace's folder out of `workspaces`, into `deleted`. Answers where it is now.
pub(crate) fn set_aside(data: &Path, id: &str) -> std::io::Result<PathBuf> {
    let from = data.join("workspaces").join(id);
    let trash = data.join("deleted");
    make_private_folder(&trash)?;
    let to = trash.join(format!("{}-{id}", now_millis()));
    // On Windows a virus scanner or the `openboard` command may have a file open for a moment.
    let mut tries = 0;
    loop {
        match std::fs::rename(&from, &to) {
            Err(error) if tries < 20 && error.kind() != std::io::ErrorKind::NotFound => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            moved => return moved.map(|()| to),
        }
    }
}

/// Asks the server that listens where `config` says whether it's well.
pub fn health(config: &Config) -> Result<(), String> {
    let mut address: SocketAddr = config.listen;
    match address.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => address.set_ip(Ipv4Addr::LOCALHOST.into()),
        IpAddr::V6(ip) if ip.is_unspecified() => address.set_ip(Ipv6Addr::LOCALHOST.into()),
        _ => {}
    }
    let limit = Duration::from_secs(3);
    let ask = || -> std::io::Result<String> {
        let mut stream = TcpStream::connect_timeout(&address, limit)?;
        stream.set_read_timeout(Some(limit))?;
        stream.set_write_timeout(Some(limit))?;
        write!(stream, "GET {}/health HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n", api::ROOT)?;
        let mut status = String::new();
        std::io::BufReader::new(stream.take(1024)).read_line(&mut status)?;
        Ok(status)
    };
    match ask() {
        Ok(status) if status.starts_with("HTTP/1.1 200") => Ok(()),
        Ok(status) => Err(format!("The server at {address} answered '{}'.", status.trim())),
        Err(error) => Err(format!("No answer from {address}: {error}")),
    }
}
