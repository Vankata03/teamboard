//! Requests to a team server: HTTP/1.1 and a WebSocket over one TLS setting, with time limits, and the
//! server's answers as values or as an [`Error`] for the user.
//!
//! The token goes to the server's own address and nowhere else: redirects are never followed. It never
//! gets into an error or a log.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::client::conn::http1::{SendRequest, handshake};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::runtime::Runtime;
use tokio::sync::{Mutex, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, timeout};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{self, ClientConfig};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{self, Message};

use crate::address::{ServerAddress, encode};
use crate::error::{Error, Result};
use crate::tls;

const USER: HeaderName = HeaderName::from_static("x-openboard-user");
/// For the name, the connection and the TLS handshake together.
const CONNECT: Duration = Duration::from_secs(10);
/// Between the attempts at a server's several addresses.
const NEXT_ADDRESS: Duration = Duration::from_millis(250);
/// For the answer to start once the request is sent. Others may have their turn at the workspace first.
const ANSWER: Duration = Duration::from_secs(60);
/// More of that for each part of a large body, which has to get there first: a line of 256 kbit/s.
const UPLOAD_PER_SECOND: usize = 32 * 1024;
/// Between two pieces of an answer.
const PIECE: Duration = Duration::from_secs(30);
/// The server closes a connection 30 seconds after its last request.
const IDLE: Duration = Duration::from_secs(20);
/// An answer that comes slower than this on the whole, after its first minute, isn't worth waiting for.
const SLOWEST_PER_SECOND: usize = 4 * 1024;
/// The largest answer is a project with all its History.
const MAX_SYNC_ANSWER: usize = 512 * 1024 * 1024;
/// Any other. The form before joining asks servers that nobody has a reason to trust yet.
const MAX_ANSWER: usize = 16 * 1024 * 1024;
/// The server pings every 30 seconds, so a socket silent for longer is dead.
const SILENCE: Duration = Duration::from_secs(75);
const LONGEST_MESSAGE: usize = 500;

const SIGNED_OUT: u16 = 4401;
const NOT_A_MEMBER: u16 = 4403;

/// Where requests run. One for the process, made with the first.
pub(crate) fn runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("openboard-sync")
            .enable_all()
            .build()
            .expect("the system has threads left")
    })
}

/// A connection to one server for one user, or for nobody yet. Its calls block, so they belong on a
/// thread that may; they must not be made from async code.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

struct Inner {
    address: ServerAddress,
    tls: Option<Arc<ClientConfig>>,
    /// Marked sensitive, so nothing prints it.
    authorization: Option<HeaderValue>,
    user: Option<HeaderValue>,
    /// Kept open between requests, which go one at a time.
    connection: Mutex<Option<Open>>,
    /// True once nobody wants the answers any more.
    stopped: Option<watch::Receiver<bool>>,
    /// For a whole call, when that is less than its parts may take.
    limit: Option<Duration>,
}

struct Open {
    send: SendRequest<Full<Bytes>>,
    used: Instant,
}

enum Stream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

struct Reply {
    status: StatusCode,
    retry_after: Option<Duration>,
    body: Bytes,
}

impl Client {
    pub fn new(address: ServerAddress) -> Result<Self> {
        let tls = if address.is_tls() { Some(tls::config(address.cert())?) } else { None };
        let inner = Inner {
            address,
            tls,
            authorization: None,
            user: None,
            connection: Mutex::default(),
            stopped: None,
            limit: None,
        };
        Ok(Self { inner: Arc::new(inner) })
    }

    /// The same server, asked with a device's token and as one user: the server refuses a token that is
    /// somebody else's.
    pub fn signed_in(&self, token: &str, user: &str) -> Result<Self> {
        let mut authorization = HeaderValue::try_from(format!("Bearer {token}")).map_err(|_| Error::signed_out())?;
        authorization.set_sensitive(true);
        let user = HeaderValue::from_str(user).map_err(|_| Error::signed_out())?;
        Ok(self.with(|inner| {
            inner.authorization = Some(authorization);
            inner.user = Some(user);
        }))
    }

    /// One whose calls end when `stopped` turns true.
    pub(crate) fn until(&self, stopped: watch::Receiver<bool>) -> Self {
        self.with(|inner| inner.stopped = Some(stopped))
    }

    /// One whose calls take this long at most.
    pub(crate) fn within(&self, limit: Duration) -> Self {
        self.with(|inner| inner.limit = Some(limit))
    }

    fn with(&self, change: impl FnOnce(&mut Inner)) -> Self {
        let mut inner = Inner {
            address: self.inner.address.clone(),
            tls: self.inner.tls.clone(),
            authorization: self.inner.authorization.clone(),
            user: self.inner.user.clone(),
            connection: Mutex::default(),
            stopped: self.inner.stopped.clone(),
            limit: self.inner.limit,
        };
        change(&mut inner);
        Self { inner: Arc::new(inner) }
    }

    pub fn address(&self) -> &ServerAddress {
        &self.inner.address
    }

    pub fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        self.call(Method::GET, path, None, ANSWER)
    }

    pub fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        self.send(Method::POST, path, body)
    }

    pub fn patch<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        self.send(Method::PATCH, path, body)
    }

    pub fn put<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        self.send(Method::PUT, path, body)
    }

    pub fn delete<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        self.send(Method::DELETE, path, &json!({}))
    }

    /// Sends a file, whose handling may take the server long.
    pub fn post_file<T: DeserializeOwned>(&self, path: &str, file: String, wait: Duration) -> Result<T> {
        self.call(Method::POST, path, Some(file.into()), wait)
    }

    fn send<T: DeserializeOwned>(&self, method: Method, path: &str, body: &impl Serialize) -> Result<T> {
        let body = serde_json::to_vec(body).map_err(|error| Error::new("internal", error.to_string()))?;
        self.call(method, path, Some(body.into()), ANSWER)
    }

    fn call<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<Bytes>, wait: Duration) -> Result<T> {
        let reply = self.run(self.request(method, path, body, wait))?;
        read(&reply)
    }

    fn run<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        let mut stopped = self.inner.stopped.clone();
        runtime().block_on(async {
            tokio::select! {
                answer = work => answer,
                () = until_stopped(&mut stopped) => Err(Error::offline("Syncing has stopped.")),
                () = tokio::time::sleep(self.inner.limit.unwrap_or_default()), if self.inner.limit.is_some() => {
                    Err(Error::offline("The server takes too long to answer."))
                }
            }
        })
    }

    /// One request and its answer. On a connection kept from before, a request that the server can't
    /// have seen goes out again on a new one, and so does one that may be repeated.
    async fn request(&self, method: Method, path: &str, body: Option<Bytes>, wait: Duration) -> Result<Reply> {
        let body = body.unwrap_or_default();
        let upload = Duration::from_secs((body.len() / UPLOAD_PER_SECOND) as u64);
        // Lines sent twice are known the second time (docs/architecture/SYNC.md).
        let repeatable = method == Method::GET || (method == Method::POST && is_sync(path));
        let mut connection = self.inner.connection.lock().await;
        let mut kept = connection.take().filter(|open| !open.send.is_closed() && open.used.elapsed() < IDLE);
        loop {
            let again = kept.is_some();
            let mut open = match kept.take() {
                Some(open) => open,
                None => Open { send: self.connect().await?, used: Instant::now() },
            };
            let request = self.build(&method, path, body.clone())?;
            let sending = async {
                let ready = open.send.ready().await;
                match ready {
                    Ok(()) => open.send.try_send_request(request).await.map_err(|error| error.message().is_some()),
                    Err(_) => Err(true),
                }
            };
            let answer = match timeout(wait + upload, sending).await {
                Ok(Ok(answer)) => answer,
                Ok(Err(unseen)) if again && (unseen || repeatable) => continue,
                Ok(Err(_)) => return Err(Error::offline("The connection to the server broke off.")),
                Err(_) => return Err(Error::offline("The server takes too long to answer.")),
            };
            let most = if path.starts_with("/sync/") { MAX_SYNC_ANSWER } else { MAX_ANSWER };
            let reply = receive(answer, most).await?;
            open.used = Instant::now();
            *connection = Some(open);
            return Ok(reply);
        }
    }

    fn build(&self, method: &Method, path: &str, body: Bytes) -> Result<Request<Full<Bytes>>> {
        let mut request =
            Request::builder().method(method).uri(path).header(header::HOST, self.inner.address.authority());
        if method != Method::GET {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        for (name, value) in self.identity() {
            request = request.header(name, value);
        }
        request.body(Full::new(body)).map_err(|_| Error::new("bad_call", "That request can't be sent."))
    }

    fn identity(&self) -> impl Iterator<Item = (HeaderName, HeaderValue)> {
        let authorization = self.inner.authorization.clone().map(|value| (header::AUTHORIZATION, value));
        authorization.into_iter().chain(self.inner.user.clone().map(|value| (USER, value)))
    }

    async fn connect(&self) -> Result<SendRequest<Full<Bytes>>> {
        let stream = self.stream().await?;
        let shaken = handshake(TokioIo::new(stream)).await;
        let (send, connection) = shaken.map_err(|_| Error::offline("The connection to the server broke off."))?;
        // Ends when `send` is dropped or the server closes.
        tokio::spawn(connection);
        Ok(send)
    }

    async fn stream(&self) -> Result<Stream> {
        let address = &self.inner.address;
        match timeout(CONNECT, self.stream_untimed()).await {
            Ok(stream) => stream,
            Err(_) => Err(Error::offline(format!("{} doesn't answer.", address.authority()))),
        }
    }

    async fn stream_untimed(&self) -> Result<Stream> {
        let address = &self.inner.address;
        let tcp = reach(address).await?;
        let _ = tcp.set_nodelay(true);
        let Some(config) = &self.inner.tls else { return Ok(Stream::Plain(tcp)) };
        let name = ServerName::try_from(address.host().to_string())
            .map_err(|_| Error::invalid("That isn't a server's address."))?;
        match TlsConnector::from(config.clone()).connect(name, tcp).await {
            Ok(stream) => Ok(Stream::Tls(Box::new(stream))),
            Err(error) => Err(self.refused_handshake(&error)),
        }
    }

    fn refused_handshake(&self, error: &std::io::Error) -> Error {
        let address = self.inner.address.authority();
        match error.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
            Some(rustls::Error::InvalidCertificate(_)) if self.inner.address.cert().is_some() => {
                Error::untrusted(format!(
                    "{address} doesn't have the certificate from its invite link. It may be another server, or this \
                     one was set up anew. Nothing was sent to it."
                ))
            }
            Some(rustls::Error::InvalidCertificate(_) | rustls::Error::General(_) | rustls::Error::Other(_)) => {
                Error::untrusted(format!(
                    "This computer doesn't trust the certificate of {address}. If a teammate hosts the server in \
                     their app, use their invite link. Nothing was sent to it."
                ))
            }
            _ => Error::offline(format!("{address} doesn't take encrypted connections.")),
        }
    }

    /// Opens the socket that says when a workspace changed.
    pub(crate) async fn events(&self, workspace: &str) -> Result<Events> {
        let address = &self.inner.address;
        let broke = |_: tungstenite::Error| Error::offline("The server's live updates don't answer.");
        let scheme = if address.is_tls() { "wss" } else { "ws" };
        let url = format!("{scheme}://{}/api/v1/workspaces/{}/events", address.authority(), encode(workspace));
        let mut request = url.into_client_request().map_err(broke)?;
        request.headers_mut().extend(self.identity());
        let stream = self.stream().await?;
        let config = WebSocketConfig::default().max_message_size(Some(64 * 1024)).max_frame_size(Some(64 * 1024));
        let opening = tokio_tungstenite::client_async_with_config(request, stream, Some(config));
        match timeout(CONNECT, opening).await {
            Ok(opened) => Ok(Events { socket: opened.map_err(broke)?.0 }),
            Err(_) => Err(Error::offline("The server's live updates don't answer.")),
        }
    }
}

fn is_sync(path: &str) -> bool {
    path.strip_prefix("/sync/v1/workspaces/").is_some_and(|workspace| !workspace.contains('/'))
}

async fn until_stopped(stopped: &mut Option<watch::Receiver<bool>>) {
    match stopped {
        // An error means that whoever could stop it is gone, which stops it too.
        Some(stopped) => drop(stopped.wait_for(|stopped| *stopped).await),
        None => std::future::pending().await,
    }
}

/// Connects to the first of the server's addresses that answers, a little apart: one of two kinds of
/// address often leads nowhere.
async fn reach(address: &ServerAddress) -> Result<TcpStream> {
    let name = address.authority();
    let lookup = tokio::net::lookup_host((address.host(), address.port())).await;
    let mut found: Vec<SocketAddr> = lookup
        .map_err(|_| Error::offline(format!("There is no server named {}, or no connection.", address.host())))?
        .collect();
    if !address.is_tls() {
        // Whatever `localhost` is made to mean, nothing goes over a network unencrypted.
        found.retain(|address| address.ip().is_loopback());
    }
    if address.host() == "localhost" {
        found.sort_by_key(|address| address.is_ipv6());
    }
    let mut attempts = JoinSet::new();
    for (index, address) in found.into_iter().take(8).enumerate() {
        attempts.spawn(async move {
            tokio::time::sleep(NEXT_ADDRESS * index as u32).await;
            TcpStream::connect(address).await
        });
    }
    while let Some(attempt) = attempts.join_next().await {
        if let Ok(Ok(stream)) = attempt {
            return Ok(stream);
        }
    }
    Err(Error::offline(format!("Can't reach {name}. The server may be off, or this computer offline.")))
}

/// How long an answer may have taken until now, with so many bytes here.
fn allowed(received: usize) -> Duration {
    ANSWER + Duration::from_secs((received / SLOWEST_PER_SECOND) as u64)
}

async fn receive(answer: Response<Incoming>, most: usize) -> Result<Reply> {
    let (head, mut body) = answer.into_parts();
    let start = Instant::now();
    let mut bytes = Vec::new();
    loop {
        let wait = allowed(bytes.len()).saturating_sub(start.elapsed()).min(PIECE);
        let piece = match timeout(wait, body.frame()).await {
            Ok(None) => break,
            Ok(Some(Ok(frame))) => frame.into_data().unwrap_or_default(),
            _ => return Err(Error::offline("The server's answer broke off.")),
        };
        if bytes.len() + piece.len() > most {
            // Not `too_large`, which is the server's word for what it was sent.
            return Err(Error::new("internal", "The server's answer is too large."));
        }
        bytes.extend_from_slice(&piece);
    }
    let seconds = head.headers.get(header::RETRY_AFTER).and_then(|value| value.to_str().ok()?.parse().ok());
    let retry_after = seconds.map(|seconds: u64| Duration::from_secs(seconds.min(60 * 60)));
    Ok(Reply { status: head.status, retry_after, body: bytes.into() })
}

/// `{"ok": …}` as a value, `{"error": …}` as the error it is, and anything else as no team server.
fn read<T: DeserializeOwned>(reply: &Reply) -> Result<T> {
    #[derive(serde::Deserialize)]
    struct Success<T> {
        ok: T,
    }
    if reply.status == StatusCode::OK {
        return serde_json::from_slice(&reply.body)
            .map(|Success { ok }| ok)
            .map_err(|_| Error::offline("What answers at this address isn't a team server of this version."));
    }
    if reply.status.is_redirection() {
        return Err(Error::offline(
            "The server sends this app to another address. Use the address where it really is.",
        ));
    }
    let body: Value = serde_json::from_slice(&reply.body).unwrap_or_default();
    let error = &body["error"];
    if let (Some(kind), Some(message)) = (error["kind"].as_str(), error["message"].as_str()) {
        let message = message.chars().filter(|c| !c.is_control()).take(LONGEST_MESSAGE).collect::<String>();
        return Err(Error { retry_after: reply.retry_after, ..Error::new(kind.to_string(), message) });
    }
    Err(match reply.status {
        StatusCode::PAYLOAD_TOO_LARGE => Error::new("too_large", "That is too large for the server."),
        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT => {
            Error::offline("The server is down at the moment.")
        }
        _ => Error::offline("What answers at this address isn't a team server."),
    })
}

/// The live connection of a workspace.
pub(crate) struct Events {
    socket: WebSocketStream<Stream>,
}

/// Why no more revisions come.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ended {
    /// The connection is gone. Another may work.
    Broken,
    /// The session ended.
    SignedOut,
    /// The user isn't in the workspace.
    NotAMember,
}

impl Events {
    /// Waits for the next revision.
    pub async fn next(&mut self) -> std::result::Result<u64, Ended> {
        loop {
            let message = match timeout(SILENCE, self.socket.next()).await {
                Ok(Some(Ok(message))) => message,
                _ => return Err(Ended::Broken),
            };
            match message {
                Message::Text(text) => {
                    let message: Value = serde_json::from_str(&text).unwrap_or_default();
                    if let Some(revision) = message["revision"].as_u64() {
                        return Ok(revision);
                    }
                }
                Message::Close(frame) => {
                    return Err(match frame.map(|frame| u16::from(frame.code)) {
                        Some(SIGNED_OUT) => Ended::SignedOut,
                        Some(NOT_A_MEMBER) => Ended::NotAMember,
                        _ => Ended::Broken,
                    });
                }
                // Pings are answered while this reads on.
                _ => {}
            }
        }
    }
}

impl AsyncRead for Stream {
    fn poll_read(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_read(context, buffer),
            Self::Tls(stream) => Pin::new(stream).poll_read(context, buffer),
        }
    }
}

impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, context: &mut Context<'_>, bytes: &[u8]) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_write(context, bytes),
            Self::Tls(stream) => Pin::new(stream).poll_write(context, bytes),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_flush(context),
            Self::Tls(stream) => Pin::new(stream).poll_flush(context),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_shutdown(context),
            Self::Tls(stream) => Pin::new(stream).poll_shutdown(context),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_that_only_trickles_in_is_given_up() {
        // A byte every 20 seconds keeps every single piece in time.
        assert!(allowed(3) < Duration::from_secs(61));
        assert!(allowed(MAX_ANSWER) > Duration::from_secs(60 * 60));
    }
}
