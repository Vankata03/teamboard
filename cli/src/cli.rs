//! What the `openboard` command does with its arguments.

use std::io::{BufRead, Write};
use std::sync::Arc;

use serde_json::Value;

use openboard_core::agent::{self, Command};
use openboard_core::place::default_store;
use openboard_core::{CoreError, ProjectStore};

/// Runs one command line (the arguments after the program name) and returns its exit status.
pub fn run(mut args: Vec<String>) -> i32 {
    let store_path = take_store_option(&mut args)
        .or_else(|| std::env::var("OPENBOARD_STORE").ok().filter(|path| !path.is_empty()))
        .unwrap_or_else(default_store);

    let command = match agent::parse_command(&args) {
        Ok(command) => command,
        Err(error) => return fail(&error.to_string()),
    };
    match command {
        Command::Help => {
            println!("{}", agent::guide());
            return 0;
        }
        Command::Refused(message) => return fail(&message),
        _ => {}
    }
    // The app creates the store; an agent pointed at a missing file is most likely a typo.
    if !std::path::Path::new(&store_path).exists() {
        return fail(&format!("No OpenBoard data at {store_path}. Open the app once, or pass --store <path>."));
    }
    let store = match ProjectStore::open(store_path.clone()) {
        Ok(store) => store,
        Err(error) => return fail(&error.to_string()),
    };
    // A connector the runner started may do only what it asked for when it was added.
    let connector = match running_connector(&store_path) {
        Ok(connector) => connector,
        Err(error) => return fail(&error.to_string()),
    };
    if let Some(manifest) = &connector
        && let Err(error) = check_command(manifest, &command)
    {
        return fail(&error.to_string());
    }
    match command {
        Command::Mcp => {
            store.set_actor("mcp");
            serve_mcp(&store, &store_path)
        }
        Command::Tool(tool, arguments) => {
            store.set_actor(cli_actor());
            match openboard_sync::claims::call_tool(&store, &store_path, tool, &arguments) {
                Ok(value) => {
                    println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
                    0
                }
                Err(error) => fail(&error.to_string()),
            }
        }
        Command::Changes { since, follow, skip_device, connector } => {
            // A connector starts where it saved its place, unless --since says otherwise.
            let since = match since {
                Some(since) => since,
                None if connector.is_empty() => 0,
                None => match store.connector_state(connector.clone()) {
                    Ok(state) => state.get("position").and_then(|value| value.parse().ok()).unwrap_or(0),
                    Err(error) => return fail(&error.to_string()),
                },
            };
            print_changes(&store, since, follow, &skip_device, &connector)
        }
        Command::Apply => {
            store.set_actor(cli_actor());
            apply_stdin(&store)
        }
        Command::Batch => {
            store.set_actor(cli_actor());
            batch_stdin(&store, connector.as_ref())
        }
        Command::Connector(words) => match openboard_core::connector::command::run(&store, &store_path, &words) {
            Ok(Value::String(text)) => {
                print!("{text}");
                0
            }
            Ok(value) => {
                println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
                0
            }
            Err(error) => fail(&error.to_string()),
        },
        Command::Help | Command::Refused(_) => 0,
    }
}

/// `openboard apply`: change lines on stdin, applied in one transaction; prints what became of them
/// and this store's device id. A line that isn't JSON is refused like any bad change.
fn apply_stdin(store: &Arc<ProjectStore>) -> i32 {
    let mut lines = Vec::new();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { return fail("Couldn't read the changes from stdin.") };
        if line.trim().is_empty() {
            continue;
        }
        lines.push(serde_json::from_str::<Value>(&line).unwrap_or(Value::String(line)));
    }
    let summary = match store.apply_changes(&lines) {
        Ok(summary) => summary,
        Err(error) => return fail(&error.to_string()),
    };
    let mut answer = serde_json::to_value(&summary).unwrap_or_default();
    answer["device"] = serde_json::json!(store.device().unwrap_or_default());
    println!("{}", serde_json::to_string_pretty(&answer).unwrap_or_default());
    0
}

/// The connector this command runs for (`OPENBOARD_CONNECTOR`, set by the runner), if any.
fn running_connector(store_path: &str) -> Result<Option<openboard_core::connector::Manifest>, CoreError> {
    let Some(id) = std::env::var("OPENBOARD_CONNECTOR").ok().filter(|id| !id.is_empty()) else { return Ok(None) };
    let installed = openboard_core::connector::Connectors::for_store(store_path).get(&id).map_err(|_| {
        CoreError::InvalidInput { message: format!("OPENBOARD_CONNECTOR names '{id}', which isn't installed.") }
    })?;
    Ok(Some(installed.manifest))
}

fn check_command(manifest: &openboard_core::connector::Manifest, command: &Command) -> Result<(), CoreError> {
    use openboard_core::connector::guard;
    match command {
        Command::Tool(tool, args) => guard::check_tool(manifest, tool, args),
        Command::Changes { connector, .. } => guard::check_changes(manifest, connector),
        Command::Apply => guard::check_apply(manifest),
        Command::Mcp => Err(guard::refuse(manifest, "serve MCP")),
        Command::Connector(_) => Err(guard::refuse(manifest, "add, change, or run connectors")),
        Command::Batch | Command::Help | Command::Refused(_) => Ok(()),
    }
}

/// `openboard batch`: tool calls on stdin, one JSON object per line, run in one transaction; prints
/// every call's answer in order, or the first failure with nothing saved.
fn batch_stdin(store: &Arc<ProjectStore>, connector: Option<&openboard_core::connector::Manifest>) -> i32 {
    let mut calls = Vec::new();
    for (index, line) in std::io::stdin().lock().lines().enumerate() {
        let Ok(line) = line else { return fail("Couldn't read the calls from stdin.") };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(call) => calls.push(call),
            Err(error) => return fail(&format!("Line {} isn't JSON ({error}). Nothing was saved.", index + 1)),
        }
    }
    let bound = match store.sync_binding() {
        Ok(binding) => binding.is_some(),
        Err(error) => return fail(&error.to_string()),
    };
    let check = |tool: &str, args: &Value| {
        if let Some(manifest) = connector {
            openboard_core::connector::guard::check_tool(manifest, tool, args)?;
        }
        if bound && openboard_sync::claims::needs_server(tool, args) {
            let message = "On a synced workspace the team server keeps the claims, so they can't be part of a batch. \
                           Claim or release on its own.";
            return Err(CoreError::InvalidInput { message: message.into() });
        }
        Ok(())
    };
    match agent::run_batch_checked(store, &calls, &check) {
        Ok(answers) => {
            let answer = serde_json::json!({ "calls": answers.len(), "answers": answers });
            println!("{}", serde_json::to_string_pretty(&answer).unwrap_or_default());
            0
        }
        Err(error) => fail(&error.to_string()),
    }
}

/// `openboard changes`: the change feed as JSON lines, in batches. With `follow` it waits for other
/// connections' writes (the same `PRAGMA data_version` check the app makes once a second) and goes
/// on until its output is closed.
fn print_changes(store: &Arc<ProjectStore>, mut since: i64, follow: bool, skip_device: &str, connector: &str) -> i32 {
    const BATCH: u32 = 500;
    let mut stdout = std::io::stdout();
    let mut version = store.data_version().unwrap_or_default();
    loop {
        let lines = match store.changes_for(since, BATCH, skip_device, connector) {
            Ok(lines) => lines,
            Err(error) => return fail(&error.to_string()),
        };
        for line in &lines {
            since = line["seq"].as_i64().unwrap_or(since);
            if writeln!(stdout, "{line}").is_err() {
                return 0;
            }
        }
        if stdout.flush().is_err() {
            return 0;
        }
        if lines.len() as u32 == BATCH {
            continue;
        }
        if !follow {
            return 0;
        }
        loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
            let now = store.data_version().unwrap_or_default();
            if now != version {
                version = now;
                break;
            }
        }
    }
}

fn cli_actor() -> String {
    cli_actor_from(std::env::var("OPENBOARD_ACTOR").ok())
}

fn cli_actor_from(value: Option<String>) -> String {
    value.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).unwrap_or_else(|| "cli".into())
}

/// MCP over stdio: one JSON-RPC message per line in, one per line out. Claims on a team server have a
/// thread of their own, one after the other: a server that doesn't answer keeps them waiting for a minute
/// or more, and the client's pings and other calls shouldn't wait with them. An answer names its call, so
/// it may come after a later one's.
fn serve_mcp(store: &Arc<ProjectStore>, store_path: &str) -> i32 {
    let run = |tool: &str, args: &Value| openboard_sync::claims::call_tool(store, store_path, tool, args);
    let say = |answer: Option<Value>| {
        let Some(answer) = answer else { return true };
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{answer}").and_then(|_| stdout.flush()).is_ok()
    };
    let (claims, waiting) = std::sync::mpsc::channel::<Value>();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for message in waiting {
                say(agent::handle_mcp_with(store, &message, &run));
            }
        });
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            let said = match serde_json::from_str::<Value>(&line) {
                Ok(message) if asks_server(store, &message) => claims.send(message).is_ok(),
                Ok(message) => say(agent::handle_mcp_with(store, &message, &run)),
                Err(error) => say(Some(serde_json::json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": { "code": -32700, "message": format!("Parse error: {error}") }
                }))),
            };
            if !said {
                break;
            }
        }
        // The claims under way are finished, and answered.
        drop(claims);
    });
    0
}

/// Whether a message calls a tool that waits for the team server.
fn asks_server(store: &ProjectStore, message: &Value) -> bool {
    let params = &message["params"];
    message["method"] == "tools/call"
        && openboard_sync::claims::needs_server(params["name"].as_str().unwrap_or_default(), &params["arguments"])
        && store.sync_binding().is_ok_and(|binding| binding.is_some())
}

fn take_store_option(args: &mut Vec<String>) -> Option<String> {
    let index = args.iter().position(|arg| arg == "--store")?;
    args.remove(index);
    (index < args.len()).then(|| args.remove(index))
}

fn fail(message: &str) -> i32 {
    eprintln!("openboard: {message}");
    1
}

#[cfg(test)]
mod tests {
    use super::cli_actor_from;

    #[test]
    fn the_actor_is_the_variables_or_cli() {
        assert_eq!(cli_actor_from(None), "cli");
        assert_eq!(cli_actor_from(Some("  ".into())), "cli");
        assert_eq!(cli_actor_from(Some("codex".into())), "codex");
    }
}
