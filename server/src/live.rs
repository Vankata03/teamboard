//! Live updates: a WebSocket that says which revision the workspace is at. The client reads again.

use std::sync::Arc;
use std::time::Duration;

use axum::Extension;
use axum::body::Bytes;
use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior, interval_at, timeout};

use crate::App;
use crate::api::{Caller, Path};
use crate::error::ApiError;
use crate::serving::Connection;

const PING: Duration = Duration::from_secs(30);
/// How often a socket checks its session and membership without being told: for an expiry, and for
/// `reset-password`, which runs in another process.
const CHECK: Duration = Duration::from_secs(5);
/// A client that takes longer to receive a few bytes is gone.
const SEND: Duration = Duration::from_secs(10);
/// The client sends nothing, so nothing large is worth reading.
const MAX_MESSAGE: usize = 1024;

const SIGNED_OUT: u16 = 4401;
const NOT_A_MEMBER: u16 = 4403;
const GOING_AWAY: u16 = 1001;

/// A browser can't see why an upgrade was refused, so the socket opens and closes with the reason. The
/// origin was checked before this (`api::guard`).
pub(crate) async fn events(
    State(app): State<Arc<App>>,
    Path(workspace_id): Path<String>,
    caller: Result<Caller, ApiError>,
    connection: Option<Extension<Connection>>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let Ok(upgrade) = upgrade else {
        return ApiError::bad_call("Open this address as a WebSocket.").into_response();
    };
    upgrade.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE).on_upgrade(async move |mut socket| {
        // The socket goes on counting as one of the server's connections. That ends last, after the app
        // is let go: a server that stopped has then closed its files.
        let _connection = connection;
        let app = app;
        let code = match caller {
            Ok(caller) => follow(&app, &mut socket, caller.session, workspace_id).await,
            Err(_) => Some(SIGNED_OUT),
        };
        if let Some(code) = code {
            let frame = CloseFrame { code, reason: "".into() };
            let _ = timeout(SEND, socket.send(Message::Close(Some(frame)))).await;
        }
    })
}

async fn stopped(stopping: &mut watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stopping| *stopping).await;
}

/// Sends revisions until the client leaves (`None`) or may not stay (the code to close with).
async fn follow(app: &Arc<App>, socket: &mut WebSocket, session: String, workspace_id: String) -> Option<u16> {
    let mut access = app.access.subscribe();
    let mut stopping = app.stopping.subscribe();
    let refused = async || {
        let (session, id) = (session.clone(), workspace_id.clone());
        match app.blocking(move |app| app.accounts.access(&session, &id).map(drop)).await {
            Err(error) if error.kind == "signed_out" => Some(SIGNED_OUT),
            Err(error) if error.kind == "not_found" => Some(NOT_A_MEMBER),
            // A fault of the server ends nobody's session.
            _ => None,
        }
    };
    if let Some(code) = refused().await {
        return Some(code);
    }
    let Ok(workspace) = app.workspace(&workspace_id).await else { return Some(GOING_AWAY) };
    // Follow first, then look for changes made while nobody did: the revision sent is up to date.
    let mut revisions = workspace.follow();
    workspace.poll();
    workspace.look().await;
    revisions.mark_changed();

    let start = Instant::now();
    let mut pings = interval_at(start + PING, PING);
    let mut checks = interval_at(start + CHECK, CHECK);
    pings.set_missed_tick_behavior(MissedTickBehavior::Delay);
    checks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut unanswered = false;
    loop {
        let message = tokio::select! {
            _ = revisions.changed() => {
                let revision = *revisions.borrow_and_update();
                Message::Text(format!("{{\"revision\": {revision}}}").into())
            }
            _ = pings.tick() => {
                if unanswered {
                    return None;
                }
                unanswered = true;
                Message::Ping(Bytes::new())
            }
            _ = access.changed() => match refused().await {
                Some(code) => return Some(code),
                None => continue,
            },
            _ = checks.tick() => match refused().await {
                Some(code) => return Some(code),
                None => continue,
            },
            () = stopped(&mut stopping) => return Some(GOING_AWAY),
            received = socket.recv() => match received {
                None | Some(Err(_) | Ok(Message::Close(_))) => return None,
                Some(Ok(message)) => {
                    unanswered &= !matches!(message, Message::Pong(_));
                    continue;
                }
            },
        };
        if !matches!(timeout(SEND, socket.send(message)).await, Ok(Ok(()))) {
            return None;
        }
    }
}
