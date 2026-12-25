use std::path::Path;
use std::process::ExitCode;

use openboard_server::{Config, Server, commands};

const USAGE: &str = "openboard-server: OpenBoard for a team

openboard-server [serve]                serve the web app and the API (the default)
openboard-server reset-password EMAIL   read a new password from standard input; ends the user's sessions
openboard-server backup FOLDER          copy all databases to a new folder, also while the server runs
openboard-server health                 ask the running server; exit code 0 when it's well

Settings (environment variables):
OPENBOARD_DATA         data folder (./data)
OPENBOARD_LISTEN       address to listen on (127.0.0.1:7440)
OPENBOARD_PUBLIC_URL   address people open (http://localhost:7440)
OPENBOARD_TRUST_PROXY  1 behind a reverse proxy that sets X-Forwarded-For
OPENBOARD_SETUP_CODE   a fixed setup code instead of a random one";

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let done = match arguments.as_slice() {
        [] | ["serve"] => Config::from_env().and_then(|config| serve(&config)),
        ["reset-password", email] => {
            eprintln!("New password for {email}:");
            Config::from_env()
                .and_then(|config| commands::reset_password(&config, email, std::io::stdin().lock()))
                .map(|()| println!("The password is changed, and the user is signed out everywhere."))
        }
        ["backup", folder] => Config::from_env()
            .and_then(|config| commands::backup(&config, Path::new(folder)))
            .map(|count| println!("Copied the accounts and {count} workspace(s) to {folder}.")),
        ["health"] => Config::from_env().and_then(|config| commands::health(&config)),
        ["help" | "--help" | "-h"] => {
            println!("{USAGE}");
            Ok(())
        }
        ["--version" | "-V"] => {
            println!("openboard-server {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => Err(format!("Unknown command.\n\n{USAGE}")),
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[tokio::main]
async fn serve(config: &Config) -> Result<(), String> {
    let server = Server::open(config)?;
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|error| format!("Can't listen on {}: {error}", config.listen))?;
    eprintln!("openboard-server: Listening on {}, for {}", config.listen, config.public_url);
    server.serve(listener, stop_signal()).await.map_err(|error| error.to_string())
}

/// Ctrl+C, or what `docker stop` and service managers send.
async fn stop_signal() {
    let interrupt = async {
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => drop(signal.recv().await),
            Err(_) => std::future::pending().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => {}
        () = terminate => {}
    }
}
