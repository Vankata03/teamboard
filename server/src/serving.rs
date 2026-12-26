//! The listener's side of the server: how many connections it takes, how long they may keep it waiting,
//! and how it stops.

use std::future::Future;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::extract::ConnectInfo;
use hyper::Request;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_rustls::server::TlsStream;
use tokio_rustls::{Accept, TlsAcceptor};

use crate::{App, api};

/// How long open requests get to finish when the server stops.
const STOP_WITHIN: Duration = Duration::from_secs(10);

/// One of the server's connections. It counts until every copy is dropped; a request carries one, for
/// a WebSocket to keep after HTTP is done with the connection.
#[derive(Clone)]
pub(crate) struct Connection {
    _permit: Arc<OwnedSemaphorePermit>,
}

pub(crate) async fn serve(
    app: &Arc<App>,
    listener: TcpListener,
    tls: Option<&TlsAcceptor>,
    stop: impl Future<Output = ()> + Send,
) {
    let router = TowerToHyperService::new(api::router(app.clone()));
    let connections = Arc::new(Semaphore::new(app.bounds.connections as usize));
    let mut open = JoinSet::new();
    let mut stop = pin!(stop);
    loop {
        tokio::select! {
            () = &mut stop => break,
            Some(_) = open.join_next() => {}
            (stream, peer, permit) = accept(&listener, &connections) => {
                let connection = Connection { _permit: Arc::new(permit) };
                let (app, router) = (app.clone(), router.clone());
                match tls {
                    None => drop(open.spawn(converse(app, router, stream, peer, connection))),
                    Some(tls) => {
                        let handshake = tls.accept(stream);
                        open.spawn(async move {
                            if let Some(stream) = shake_hands(&app, handshake).await {
                                converse(app, router, stream, peer, connection).await;
                            }
                        });
                    }
                }
            }
        }
    }
    // No new connections from here on.
    drop(listener);
    app.stopping.send_replace(true);
    // Sockets are tasks of their own; they too have ended when every permit is back.
    let deadline = Instant::now() + STOP_WITHIN;
    let _ = tokio::time::timeout_at(deadline, connections.acquire_many(app.bounds.connections)).await;
    open.shutdown().await;
    drop(router);
    app.leave_folder(deadline).await;
}

/// Finishes a TLS handshake. `None` when it fails, takes too long, or the server stops meanwhile.
async fn shake_hands(app: &App, handshake: Accept<TcpStream>) -> Option<TlsStream<TcpStream>> {
    let mut stopping = app.stopping.subscribe();
    tokio::select! {
        // One that failed is the client's affair, like a connection that broke.
        done = tokio::time::timeout(app.bounds.handshake, handshake) => done.ok()?.ok(),
        _ = async { stopping.wait_for(|stopping| *stopping).await.map(drop) } => None,
    }
}

async fn accept(listener: &TcpListener, connections: &Arc<Semaphore>) -> (TcpStream, SocketAddr, OwnedSemaphorePermit) {
    loop {
        let Ok(permit) = connections.clone().acquire_owned().await else { return std::future::pending().await };
        match listener.accept().await {
            Ok((stream, peer)) => return (stream, peer, permit),
            // The client left before its turn.
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::ConnectionRefused | ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset
                ) => {}
            // Likely out of file handles, which come back as connections close.
            Err(error) => {
                crate::log(format_args!("can't take a connection: {error}"));
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

/// Answers the requests of one connection.
async fn converse(
    app: Arc<App>,
    router: TowerToHyperService<axum::Router>,
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    peer: SocketAddr,
    connection: Connection,
) {
    let asked = Arc::new(AtomicBool::new(false));
    let service = {
        let asked = asked.clone();
        service_fn(move |mut request: Request<Incoming>| {
            asked.store(true, Ordering::Relaxed);
            request.extensions_mut().insert(ConnectInfo(peer));
            request.extensions_mut().insert(connection.clone());
            router.call(request)
        })
    };
    let mut talking = pin!(
        http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(app.bounds.headers)
            .serve_connection(TokioIo::new(stream), service)
            .with_upgrades()
    );
    let mut stopping = app.stopping.subscribe();
    tokio::select! {
        // A connection that broke is the client's affair.
        _ = &mut talking => return,
        _ = async { stopping.wait_for(|stopping| *stopping).await.map(drop) } => {}
    }
    // Browsers open connections ahead of need. One that has asked for nothing has nothing to finish,
    // but hyper would wait for its first request.
    if asked.load(Ordering::Relaxed) {
        talking.as_mut().graceful_shutdown();
        let _ = talking.await;
    }
}
