//! The HTTP API (`docs/architecture/SERVER-API.md`): what each request takes and answers.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path as FilePath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Extension, Json, Router};
use openboard_core::{ImportMode, ItemKind};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::accounts::{
    NewUser, ProjectRole, Role, SESSION_DAYS, User, checked_email, checked_handle, new_id, normalized_email,
    now_millis, required_name, setup_done,
};
use crate::error::ApiError;
use crate::limits::{
    INVITE_ACCOUNT, INVITE_ADDRESS, PASSWORD_ACCOUNT, PASSWORD_PAIR, Rule, SETUP_ADDRESS, SIGN_IN_ADDRESS, address_key,
};
use crate::secrets::{check_new_password, hash_password, new_token, password_matches, token_hash};
use crate::workspace::Workspace;
use crate::{App, calls, commands, live, slot, web};

pub(crate) const ROOT: &str = "/api/v1";
const MAX_BODY: usize = 2 * 1024 * 1024;
const MAX_IMPORT: usize = 256 * 1024 * 1024;
/// How long an import whose file has arrived waits for another workspace's to end.
const IMPORT_WAIT: Duration = Duration::from_secs(2 * 60);
const COOKIE: &str = "openboard_session";
const REVISION: HeaderName = HeaderName::from_static("x-openboard-revision");
/// The user a request is meant for. Every tab of a browser has the same cookie, so after another user
/// signs in, a tab left open would act as them.
const USER: HeaderName = HeaderName::from_static("x-openboard-user");
/// Copies of a workspace file kept from before imports; older ones go.
const KEPT_BACKUPS: usize = 10;

type Shared = State<Arc<App>>;
type Answer = Result<Response, ApiError>;

pub(crate) fn router(app: Arc<App>) -> Router {
    let revised = || from_fn_with_state(app.clone(), with_revision);
    let api = Router::new()
        .route("/health", get(async || ok(json!({ "status": "ok" }))))
        .route("/server", get(server))
        .route("/setup", post(set_up))
        .route("/session", post(sign_in).delete(sign_out))
        .route("/me", get(me).patch(rename_me))
        .route("/me/password", post(change_password))
        .route("/workspaces", post(create_workspace))
        .route("/workspaces/{id}", patch(rename_workspace))
        .route("/workspaces/{id}/members", get(members))
        .route("/workspaces/{id}/members/{user_id}", patch(set_member_role).delete(remove_member))
        .route("/workspaces/{id}/grants", get(grants))
        .route("/workspaces/{id}/grants/{user_id}/{project_id}", put(set_grant))
        .route("/workspaces/{id}/invites", get(invites).post(create_invite))
        .route("/workspaces/{id}/invites/{invite_id}", delete(delete_invite))
        .route("/workspaces/{id}/call/{method}", post(call).layer(revised()))
        .route("/workspaces/{id}/export", get(export))
        .route("/workspaces/{id}/import", post(import).layer(DefaultBodyLimit::max(MAX_IMPORT)).layer(revised()))
        .route("/workspaces/{id}/events", get(live::events))
        .route("/invites/look", post(look_at_invite))
        .route("/invites/accept", post(accept_invite))
        .route("/invites/join", post(join))
        .method_not_allowed_fallback(async || ApiError::bad_call("That request doesn't take this method."));
    Router::new()
        .nest(ROOT, api)
        .fallback(other)
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(from_fn_with_state(app.clone(), guard))
        .with_state(app)
}

fn in_api(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

async fn other(method: Method, uri: Uri) -> Response {
    if in_api(uri.path()) {
        return ApiError::not_found("The API has no such request.").into_response();
    }
    web::serve(method, uri).await
}

/// The signed-in user of a request, from its cookie.
#[derive(Clone)]
pub(crate) struct Caller {
    pub user: User,
    /// The hash of the session's token, which names the session in the database.
    pub session: String,
}

/// The address a request came from, as the limits count it.
#[derive(Clone)]
struct Address(String);

impl<S: Send + Sync> FromRequestParts<S> for Caller {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        parts.extensions.get::<Caller>().cloned().ok_or_else(ApiError::signed_out)
    }
}

/// The parts of a request's path. axum refuses one it can't read in plain text; this answers like the
/// rest of the API. `Query` too.
pub(crate) struct Path<T>(pub T);

impl<T: DeserializeOwned + Send, S: Send + Sync> FromRequestParts<S> for Path<T> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiError> {
        let path = axum::extract::Path::from_request_parts(parts, state).await;
        path.map(|axum::extract::Path(path)| Self(path)).map_err(|_| ApiError::bad_call("The request's path is wrong."))
    }
}

struct Query<T>(T);

impl<T: DeserializeOwned, S: Send + Sync> FromRequestParts<S> for Query<T> {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiError> {
        let query = axum::extract::Query::from_request_parts(parts, state).await;
        query
            .map(|axum::extract::Query(query)| Self(query))
            .map_err(|_| ApiError::bad_call("What follows the ? in the request's address is wrong."))
    }
}

/// A request's body, or why it didn't arrive; the handler decides when that matters.
struct Body(Result<Bytes, ApiError>);

impl FromRequest<Arc<App>> for Body {
    type Rejection = Infallible;

    async fn from_request(request: Request, app: &Arc<App>) -> Result<Self, Infallible> {
        Ok(Self(arriving(request, app.bounds.body).await))
    }
}

async fn arriving(request: Request, wait: Duration) -> Result<Bytes, ApiError> {
    match tokio::time::timeout(wait, Bytes::from_request(request, &())).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(rejection)) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => Err(ApiError::too_large()),
        Ok(Err(_)) => Err(ApiError::bad_call("The request's body didn't arrive whole.")),
        Err(_) => Err(ApiError::bad_call("The request's body took too long to arrive.")),
    }
}

/// Goes around every request: checks where a change comes from, finds who sent it, and sets the
/// headers that all answers have.
async fn guard(State(app): Shared, mut request: Request, next: Next) -> Response {
    let api = in_api(request.uri().path());
    let mut renewed = None;
    let mut response = match check_source(&app, &request).and(Ok(api)) {
        Err(error) => error.into_response(),
        Ok(false) => next.run(request).await,
        Ok(true) => match find_caller(&app, &mut request).await {
            Err(error) => error.into_response(),
            Ok(cookie) => {
                renewed = cookie;
                next.run(request).await
            }
        },
    };
    let headers = response.headers_mut();
    if let Some(cookie) = renewed
        && !headers.contains_key(header::SET_COOKIE)
    {
        headers.insert(header::SET_COOKIE, cookie);
    }
    if api {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if let Ok(policy) = HeaderValue::from_str(&app.content_policy) {
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    }
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("same-origin"));
    response
}

/// A request that changes something, or opens a socket, comes from the server's own page when a browser
/// sends it, and carries JSON, which another site's page can't send without asking first.
fn check_source(app: &App, request: &Request) -> Result<(), ApiError> {
    let headers = request.headers();
    let reads = matches!(*request.method(), Method::GET | Method::HEAD);
    if !in_api(request.uri().path()) || (reads && !headers.contains_key(header::UPGRADE)) {
        return Ok(());
    }
    if headers.get_all(header::ORIGIN).iter().any(|origin| origin.as_bytes() != app.origin.as_bytes()) {
        return Err(ApiError::forbidden(format!(
            "This server only takes changes from its own address, {}.",
            app.origin
        )));
    }
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
    let media_type = content_type.split(';').next().unwrap_or_default().trim();
    if !reads && !media_type.eq_ignore_ascii_case("application/json") {
        return Err(ApiError::bad_call("Send this request with Content-Type: application/json."));
    }
    Ok(())
}

/// Puts the caller and their address on the request. Answers the cookie again when the session's end
/// moved.
async fn find_caller(app: &Arc<App>, request: &mut Request) -> Result<Option<HeaderValue>, ApiError> {
    let address = address_key(client_address(app, request));
    request.extensions_mut().insert(Address(address));
    let Some(token) = session_token(request.headers()) else { return Ok(None) };
    let session = token_hash(&token);
    let used = session.clone();
    let found = app.blocking(move |app| app.accounts.use_session(&used)).await?;
    let Some((user, moved)) = found else { return Ok(None) };
    if request.headers().get_all(USER).iter().any(|meant| meant.as_bytes() != user.id.as_bytes()) {
        return Err(ApiError::signed_out());
    }
    request.extensions_mut().insert(Caller { user, session });
    Ok(if moved { Some(cookie(app, &token, SESSION_DAYS)?) } else { None })
}

fn client_address(app: &App, request: &Request) -> IpAddr {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(address)| address.ip());
    let forwarded = || {
        // The proxy adds the address it saw at the end; what comes before is whatever the client sent.
        let last = request.headers().get_all("x-forwarded-for").iter().next_back()?.to_str().ok()?;
        last.rsplit(',').next()?.trim().parse().ok()
    };
    let forwarded = if app.trust_proxy { forwarded() } else { None };
    forwarded.or(peer).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
}

fn session_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, token)| token.to_string())
        .filter(|token| !token.is_empty())
}

fn cookie(app: &App, token: &str, days: i64) -> Result<HeaderValue, ApiError> {
    let secure = if app.secure { "; Secure" } else { "" };
    let seconds = days * 24 * 60 * 60;
    let text = format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={seconds}{secure}");
    HeaderValue::from_str(&text).map_err(ApiError::internal)
}

fn ok(value: impl Serialize) -> Response {
    Json(json!({ "ok": value })).into_response()
}

fn signed_in(app: &App, me: impl Serialize, token: &str) -> Answer {
    let mut response = ok(me);
    response.headers_mut().insert(header::SET_COOKIE, cookie(app, token, SESSION_DAYS)?);
    Ok(response)
}

/// The body as `T`; an empty one counts as `{}`.
fn read<T: DeserializeOwned>(body: Body) -> Result<T, ApiError> {
    let bytes = body.0?;
    let bytes: &[u8] = if bytes.is_empty() { b"{}" } else { &bytes };
    serde_json::from_slice(bytes).map_err(|error| ApiError::bad_call(format!("The request's body is wrong: {error}.")))
}

/// Failed passwords count together for sign-in and for changing one: a stolen session gets no extra
/// guesses.
struct PasswordAttempt {
    account: String,
    pair: String,
}

impl PasswordAttempt {
    fn new(email: &str, address: &str) -> Self {
        // The hash bounds what a made-up email takes in memory.
        let account = token_hash(email);
        Self { pair: format!("{account} {address}"), account }
    }

    fn rules(&self) -> [(&Rule, &str); 2] {
        [(&PASSWORD_PAIR, &self.pair), (&PASSWORD_ACCOUNT, &self.account)]
    }

    /// The password was right. Failures from other addresses still count, or whoever makes them would
    /// start afresh each time the account's owner signs in.
    fn succeeded(&self, app: &App) {
        app.limits.refund(&PASSWORD_ACCOUNT, &self.account);
        app.limits.clear(&PASSWORD_PAIR, &self.pair);
    }
}

impl App {
    /// Hashes or checks a password when it's this request's turn.
    pub(crate) async fn hashing<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let turn = slot(&self.hashing, self.bounds.turn).await?;
        self.blocking(move |_| {
            let _turn = turn;
            work()
        })
        .await
    }

    async fn new_user(self: &Arc<Self>, account: AccountBody) -> Result<NewUser, ApiError> {
        let email = checked_email(&account.email)?;
        let name = required_name(&account.name, "Your name")?;
        let handle = checked_handle(account.handle.as_deref())?;
        check_new_password(&account.password)?;
        let password_hash = self.hashing(move || hash_password(&account.password)).await?;
        Ok(NewUser { email, name, handle, password_hash })
    }
}

// Server and account

async fn server(State(app): Shared) -> Answer {
    let setup_needed = app.blocking(|app| app.accounts.setup_needed()).await?;
    Ok(ok(json!({ "version": env!("CARGO_PKG_VERSION"), "setup_needed": setup_needed })))
}

#[derive(Deserialize)]
struct AccountBody {
    email: String,
    name: String,
    handle: Option<String>,
    password: String,
}

#[derive(Deserialize)]
struct SetupBody {
    code: String,
    workspace: String,
    #[serde(flatten)]
    account: AccountBody,
}

async fn set_up(State(app): Shared, Extension(Address(address)): Extension<Address>, body: Body) -> Answer {
    let SetupBody { code, workspace, account } = read(body)?;
    app.limits.take(&SETUP_ADDRESS, &address)?;
    let needed = app.blocking(|app| app.accounts.setup_needed()).await?;
    let Some(expected) = app.setup_code.as_ref().filter(|_| needed) else { return Err(setup_done()) };
    if token_hash(code.trim()) != *expected {
        return Err(ApiError::forbidden("That isn't the setup code. The server's log shows it."));
    }
    app.limits.refund(&SETUP_ADDRESS, &address);
    let workspace = required_name(&workspace, "The workspace's name")?;
    let user = app.new_user(account).await?;
    let token = new_token()?;
    let session = token_hash(&token);
    let me =
        app.blocking(move |app| app.new_workspace(|id| app.accounts.set_up(&user, id, &workspace, &session))).await?;
    signed_in(&app, me, &token)
}

#[derive(Deserialize)]
struct SignInBody {
    email: String,
    password: String,
}

async fn sign_in(
    State(app): Shared,
    Extension(Address(address)): Extension<Address>,
    old: Result<Caller, ApiError>,
    body: Body,
) -> Answer {
    let SignInBody { email, password } = read(body)?;
    let email = normalized_email(&email);
    let attempt = PasswordAttempt::new(&email, &address);
    let [pair, account] = attempt.rules();
    app.limits.take_all(&[(&SIGN_IN_ADDRESS, &address), pair, account])?;
    let stored = app.blocking(move |app| app.accounts.password_of(&email)).await?;
    let checked = stored.clone();
    let matches =
        app.hashing(move || Ok(password_matches(&password, checked.as_ref().map(|(_, hash)| hash.as_str())))).await?;
    let wrong = || ApiError::invalid("The email or the password isn't right.");
    let (user_id, hash) = stored.filter(|_| matches).ok_or_else(wrong)?;
    let token = new_token()?;
    let session = token_hash(&token);
    let old = old.ok().map(|caller| caller.session);
    let me = app
        .blocking(move |app| {
            let me = app.accounts.sign_in(&user_id, &hash, &session, old.as_deref())?;
            app.access_changed();
            Ok(me)
        })
        .await?
        .ok_or_else(wrong)?;
    app.limits.refund(&SIGN_IN_ADDRESS, &address);
    attempt.succeeded(&app);
    signed_in(&app, me, &token)
}

async fn sign_out(State(app): Shared, caller: Result<Caller, ApiError>) -> Answer {
    // Signing out twice is fine: the browser forgets the cookie either way.
    if let Ok(caller) = caller {
        app.blocking(move |app| {
            app.accounts.sign_out(&caller.session)?;
            app.access_changed();
            Ok(())
        })
        .await?;
    }
    let mut response = ok(Value::Null);
    response.headers_mut().insert(header::SET_COOKIE, cookie(&app, "", 0)?);
    Ok(response)
}

async fn me(State(app): Shared, caller: Caller) -> Answer {
    app.blocking(move |app| app.accounts.me(&caller.user.id)).await.map(ok)
}

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

async fn rename_me(State(app): Shared, caller: Caller, body: Body) -> Answer {
    let NameBody { name } = read(body)?;
    app.blocking(move |app| app.accounts.rename_user(&caller.user.id, &name)).await.map(ok)
}

#[derive(Deserialize)]
struct PasswordBody {
    current: String,
    password: String,
}

async fn change_password(
    State(app): Shared,
    Extension(Address(address)): Extension<Address>,
    caller: Caller,
    body: Body,
) -> Answer {
    let PasswordBody { current, password } = read(body)?;
    check_new_password(&password)?;
    let email = caller.user.email.clone();
    let attempt = PasswordAttempt::new(&email, &address);
    app.limits.take_all(&attempt.rules())?;
    let stored = app.blocking(move |app| app.accounts.password_of(&email)).await?;
    let hash = stored.map(|(_, hash)| hash);
    let checked = hash.clone();
    let matches = app.hashing(move || Ok(password_matches(&current, checked.as_deref()))).await?;
    let wrong = || ApiError::invalid("Your current password isn't right.");
    if !matches {
        return Err(wrong());
    }
    attempt.succeeded(&app);
    let new_hash = app.hashing(move || hash_password(&password)).await?;
    let changed = app
        .blocking(move |app| {
            let changed =
                app.accounts.set_password(&caller.user.id, hash.as_deref(), &new_hash, Some(&caller.session))?;
            app.access_changed();
            Ok(changed)
        })
        .await?;
    if changed { Ok(ok(Value::Null)) } else { Err(wrong()) }
}

// Workspaces, members and invites

impl App {
    /// Makes a workspace's file, then lets `save` put it in the accounts under its id. The file goes
    /// again when that is refused.
    fn new_workspace<T>(&self, save: impl FnOnce(&str) -> Result<T, ApiError>) -> Result<T, ApiError> {
        let id = new_id();
        let file = self.workspace_file(&id);
        let made = Workspace::create(&file).and_then(|()| save(&id));
        if made.is_err()
            && let Some(folder) = file.parent()
        {
            let _ = std::fs::remove_dir_all(folder);
        }
        made
    }
}

async fn create_workspace(State(app): Shared, caller: Caller, body: Body) -> Answer {
    let NameBody { name } = read(body)?;
    if !caller.user.server_admin {
        return Err(ApiError::forbidden("Only the server's administrator can add a workspace."));
    }
    let name = required_name(&name, "The workspace's name")?;
    app.blocking(move |app| app.new_workspace(|id| app.accounts.create_workspace(&caller.session, id, &name)))
        .await
        .map(ok)
}

async fn rename_workspace(State(app): Shared, Path(id): Path<String>, caller: Caller, body: Body) -> Answer {
    let NameBody { name } = read(body)?;
    app.changing_members(caller, id, move |app, session, id| app.accounts.rename_workspace(session, id, &name)).await
}

async fn members(State(app): Shared, Path(id): Path<String>, caller: Caller) -> Answer {
    app.blocking(move |app| app.accounts.members(&caller.session, &id)).await.map(ok)
}

impl App {
    /// Changes who may do what in a workspace while no call runs in it, then has clients read again:
    /// what they may see may have changed.
    async fn changing_members<T: Serialize + Send + 'static>(
        self: &Arc<Self>,
        caller: Caller,
        id: String,
        change: impl FnOnce(&App, &str, &str) -> Result<T, ApiError> + Send + 'static,
    ) -> Answer {
        let (session, workspace) = (caller.session.clone(), id.clone());
        let changing = self.in_workspace(&session, &workspace, move |app, held, _| {
            let answer = change(app, &caller.session, &id)?;
            held.bump();
            app.access_changed();
            Ok(answer)
        });
        changing.await.0.map(ok)
    }
}

#[derive(Deserialize)]
struct RoleBody {
    role: Role,
}

async fn set_member_role(
    State(app): Shared,
    Path((id, user_id)): Path<(String, String)>,
    caller: Caller,
    body: Body,
) -> Answer {
    let RoleBody { role } = read(body)?;
    app.changing_members(caller, id, move |app, session, id| app.accounts.set_member_role(session, id, &user_id, role))
        .await
}

async fn remove_member(State(app): Shared, Path((id, user_id)): Path<(String, String)>, caller: Caller) -> Answer {
    app.changing_members(caller, id, move |app, session, id| app.accounts.remove_member(session, id, &user_id)).await
}

async fn grants(State(app): Shared, Path(id): Path<String>, caller: Caller) -> Answer {
    let (session, workspace) = (caller.session.clone(), id.clone());
    let reading = app.in_workspace(&session, &workspace, move |app, held, _| {
        let mut grants = app.accounts.grants(&caller.session, &id)?;
        // A deleted project's grants stay, in case an import brings it back, but there's nothing to
        // show for them.
        let projects = held.store().projects(true)?;
        grants.retain(|grant| projects.iter().any(|project| project.id == grant.project_id));
        Ok(grants)
    });
    reading.await.0.map(ok)
}

#[derive(Deserialize)]
struct GrantBody {
    // Not an `Option`: serde would take a missing role as null, which removes the grant.
    role: Value,
}

async fn set_grant(
    State(app): Shared,
    Path((id, user_id, project_id)): Path<(String, String, String)>,
    caller: Caller,
    body: Body,
) -> Answer {
    let GrantBody { role } = read(body)?;
    let role: Option<ProjectRole> = serde_json::from_value(role)
        .map_err(|_| ApiError::bad_call("A grant's role is member, viewer, none, or null."))?;
    let (session, workspace) = (caller.session.clone(), id.clone());
    let granting = app.in_workspace(&session, &workspace, move |app, held, access| {
        access.require(Role::Admin)?;
        if role.is_some() {
            calls::check_item(held.store(), access, ItemKind::Project, &project_id, Role::Admin)?;
        }
        app.accounts.set_grant(&caller.session, &id, &user_id, &project_id, role)?;
        held.bump();
        Ok(())
    });
    granting.await.0.map(ok)
}

async fn invites(State(app): Shared, Path(id): Path<String>, caller: Caller) -> Answer {
    app.blocking(move |app| app.accounts.invites(&caller.session, &id)).await.map(ok)
}

#[derive(Deserialize)]
struct InviteBody {
    role: Role,
    days: Option<i64>,
}

async fn create_invite(State(app): Shared, Path(id): Path<String>, caller: Caller, body: Body) -> Answer {
    let InviteBody { role, days } = read(body)?;
    app.blocking(move |app| {
        let token = new_token()?;
        let invite = app.accounts.create_invite(&caller.session, &id, role, days, &token)?;
        Ok(json!({ "invite": invite, "token": token }))
    })
    .await
    .map(ok)
}

async fn delete_invite(State(app): Shared, Path((id, invite_id)): Path<(String, String)>, caller: Caller) -> Answer {
    app.blocking(move |app| app.accounts.delete_invite(&caller.session, &id, &invite_id)).await.map(ok)
}

#[derive(Deserialize)]
struct TokenBody {
    token: String,
}

impl App {
    /// Tries an invite token. Only tokens that don't work count towards the limits.
    async fn trying_invite<T: Send + 'static>(
        self: &Arc<Self>,
        rules: &[(&Rule, &str)],
        work: impl FnOnce(&Arc<App>) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        self.limits.take_all(rules)?;
        let answer = self.blocking(work).await;
        if !matches!(&answer, Err(error) if error.kind == "not_found") {
            self.limits.refund_all(rules);
        }
        answer
    }
}

async fn look_at_invite(State(app): Shared, Extension(Address(address)): Extension<Address>, body: Body) -> Answer {
    let TokenBody { token } = read(body)?;
    app.trying_invite(&[(&INVITE_ADDRESS, &address)], move |app| app.accounts.look_at_invite(&token)).await.map(ok)
}

async fn accept_invite(
    State(app): Shared,
    Extension(Address(address)): Extension<Address>,
    caller: Caller,
    body: Body,
) -> Answer {
    let TokenBody { token } = read(body)?;
    let rules = [(&INVITE_ADDRESS, address.as_str()), (&INVITE_ACCOUNT, caller.user.id.as_str())];
    let session = caller.session.clone();
    let accepting = app.trying_invite(&rules, move |app| {
        let (joined, new) = app.accounts.accept_invite(&session, &token)?;
        if new {
            app.joined(&joined.workspace_id);
        }
        Ok(joined)
    });
    accepting.await.map(ok)
}

#[derive(Deserialize)]
struct JoinBody {
    token: String,
    #[serde(flatten)]
    account: AccountBody,
}

async fn join(State(app): Shared, Extension(Address(address)): Extension<Address>, body: Body) -> Answer {
    let JoinBody { token: invite, account } = read(body)?;
    // The invite first: nobody without one learns whether an email is taken, or keeps the server
    // hashing.
    let rules = [(&INVITE_ADDRESS, address.as_str())];
    let looked = invite.clone();
    app.trying_invite(&rules, move |app| app.accounts.look_at_invite(&looked)).await?;
    let user = app.new_user(account).await?;
    let token = new_token()?;
    let session = token_hash(&token);
    let joining = app.trying_invite(&rules, move |app| {
        let joined = app.accounts.join(&invite, &user, &session)?;
        app.joined(&joined.workspace_id);
        Ok(joined)
    });
    let joined = joining.await?;
    signed_in(&app, joined, &token)
}

// The workspace's data

/// Goes around the requests whose answers carry the workspace's revision. One that got to the workspace
/// has the revision it ended at; this adds the current one to those refused before that.
async fn with_revision(
    State(app): Shared,
    path: Result<Path<HashMap<String, String>>, ApiError>,
    caller: Result<Caller, ApiError>,
    request: Request,
    next: Next,
) -> Response {
    let mut response = next.run(request).await;
    if !response.headers().contains_key(REVISION)
        && let (Ok(Path(path)), Ok(caller)) = (path, caller)
        && let Some(id) = path.get("id")
        && let Some(revision) = app.revision(&caller.session, id).await
    {
        response.headers_mut().insert(REVISION, HeaderValue::from(revision));
    }
    response
}

/// An answer, or a refusal, with the workspace's revision.
fn at_revision((answer, revision): (Result<Value, ApiError>, Option<u64>)) -> Response {
    let mut response = answer.map(ok).into_response();
    if let Some(revision) = revision {
        response.headers_mut().insert(REVISION, HeaderValue::from(revision));
    }
    response
}

async fn call(State(app): Shared, Path((id, method)): Path<(String, String)>, caller: Caller, body: Body) -> Answer {
    let arguments: Value = read(body)?;
    let calling =
        app.in_workspace(&caller.session, &id, move |_, held, access| calls::run(held, access, &method, &arguments));
    Ok(at_revision(calling.await))
}

#[derive(Deserialize)]
struct ExportQuery {
    project: Option<String>,
}

async fn export(
    State(app): Shared,
    Path(id): Path<String>,
    Query(ExportQuery { project }): Query<ExportQuery>,
    caller: Caller,
) -> Answer {
    let exporting = app.in_workspace(&caller.session, &id, |_, held, access| {
        let store = held.store();
        let Some(project) = project else {
            access.require(Role::Admin)?;
            return Ok((store.export_json()?, "OpenBoard".to_string()));
        };
        calls::check_item(store, access, ItemKind::Project, &project, Role::Viewer)?;
        let key = store.projects(true)?.into_iter().find(|other| other.id == project).map(|found| found.key);
        let file = store.export_project_json_hiding(project, &access.hidden())?;
        Ok((file, format!("OpenBoard-{}", key.unwrap_or_default())))
    });
    let (file, name) = exporting.await.0?;
    // A key is letters and digits, but an old store may hold anything.
    let name: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let headers = [
        (header::CONTENT_TYPE, "application/json".to_string()),
        (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}.json\"")),
    ];
    Ok((headers, file).into_response())
}

#[derive(Deserialize)]
struct ImportQuery {
    mode: Option<String>,
}

async fn import(
    State(app): Shared,
    Path(id): Path<String>,
    Query(ImportQuery { mode }): Query<ImportQuery>,
    caller: Caller,
    request: Request,
) -> Answer {
    let mode = match mode.as_deref() {
        Some("merge") => ImportMode::Merge,
        Some("replace") => ImportMode::Replace,
        _ => return Err(ApiError::bad_call("An import's mode is merge or replace.")),
    };
    // Before the file is read, which may be large.
    let (session, checked) = (caller.session.clone(), id.clone());
    app.blocking(move |app| app.accounts.access(&session, &checked)?.require(Role::Admin)).await?;
    let workspace = app.workspace(&id).await?;
    // A file that never ends keeps only its own workspace from importing.
    let uploading = slot(&workspace.importing, app.bounds.turn).await?;
    let file = arriving(request, app.bounds.file).await?;
    let json = String::from_utf8(file.into()).map_err(|_| ApiError::bad_call("An export file is text in UTF-8."))?;
    let importing = slot(&app.importing, IMPORT_WAIT).await?;
    let answer = app.in_workspace(&caller.session, &id, move |_, held, access| {
        let _slots = (uploading, importing);
        access.require(Role::Admin)?;
        let copy = back_up(held.path())?;
        held.store().set_actor(access.handle.as_str());
        match held.changing(|store| store.import_json(json, mode)) {
            Ok(summary) => {
                drop_old_backups(&copy);
                Ok(json!(summary))
            }
            Err(error) => {
                // Nothing changed, so the copy is of no use, and must not push out one that is.
                remove_backup(&copy);
                Err(error.into())
            }
        }
    });
    Ok(at_revision(answer.await))
}

const BACKUP_PREFIX: &str = "before-import-";

/// Copies the workspace's file into `Backups` beside it. Answers the copy.
fn back_up(workspace: &FilePath) -> Result<PathBuf, ApiError> {
    let copy = workspace.with_file_name("Backups").join(format!("{BACKUP_PREFIX}{}.sqlite", now_millis()));
    commands::copy_database(workspace, &copy).map_err(|error| {
        remove_backup(&copy);
        ApiError::storage(error)
    })?;
    Ok(copy)
}

/// Keeps the newest copies, `newest` among them. The import is done by now, so what goes wrong here is
/// only logged.
fn drop_old_backups(newest: &FilePath) {
    let Some(entries) = newest.parent().and_then(|folder| std::fs::read_dir(folder).ok()) else { return };
    let mut copies: Vec<_> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(BACKUP_PREFIX))
        .map(|entry| entry.path())
        .collect();
    // Milliseconds have the same number of digits for the next centuries, so names sort by time.
    copies.sort();
    for old in copies.iter().rev().skip(KEPT_BACKUPS) {
        remove_backup(old);
    }
}

fn remove_backup(copy: &FilePath) {
    if let Err(error) = std::fs::remove_file(copy)
        && error.kind() != ErrorKind::NotFound
    {
        crate::log(format_args!("can't remove {}: {error}", copy.display()));
    }
}
