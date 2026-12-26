use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use openboard_core::CoreError;
use serde_json::{Value, json};

/// A refused request: `{"error": {"kind", "message"}}` with the kind's status. The message is for
/// the user to read; what went wrong inside the server goes to its log only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ApiError {
    pub kind: &'static str,
    pub message: String,
    /// Seconds to wait, for `rate_limited`.
    pub retry_after: Option<u64>,
}

impl ApiError {
    fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), retry_after: None }
    }

    pub fn bad_call(message: impl Into<String>) -> Self {
        Self::new("bad_call", message)
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }

    pub fn signed_out() -> Self {
        Self::new("signed_out", "Sign in to go on.")
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    /// The core's own answer for an id it doesn't know, so an item the user may not know about
    /// can't be told from one that isn't there.
    pub fn no_item(id: &str) -> Self {
        Self::not_found(CoreError::NotFound { id: id.to_string() }.to_string())
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("conflict", message)
    }

    /// Another replica has sent changes under this one's device id. The client takes a new one.
    pub fn device_conflict(message: impl Into<String>) -> Self {
        Self::new("device_conflict", message)
    }

    pub fn too_large() -> Self {
        Self::new("too_large", "That is too large for the server.")
    }

    pub fn rate_limited(seconds: u64) -> Self {
        let minutes = seconds.div_ceil(60).max(1);
        let unit = if minutes == 1 { "minute" } else { "minutes" };
        Self {
            retry_after: Some(seconds.max(1)),
            ..Self::new("rate_limited", format!("Too many attempts. Try again in {minutes} {unit}."))
        }
    }

    /// Others have the turn this request waited for. It may simply be sent again.
    pub fn busy() -> Self {
        Self { retry_after: Some(5), ..Self::new("rate_limited", "The server is busy. Try again in a moment.") }
    }

    /// The server's own data failed. `detail` never holds what a request sent.
    pub fn storage(detail: impl std::fmt::Display) -> Self {
        crate::log(format_args!("storage error: {detail}"));
        Self::new("storage", "The server could not read or save its data. Its log says why.")
    }

    pub fn internal(detail: impl std::fmt::Display) -> Self {
        crate::log(format_args!("internal error: {detail}"));
        Self::new("internal", "Something went wrong on the server. Its log says why.")
    }

    /// The bridge's `{"error": …}` as the server's own.
    pub fn from_bridge(error: &Value) -> Self {
        let message = error["message"].as_str().unwrap_or_default();
        match error["kind"].as_str() {
            Some("bad_call") => Self::bad_call(message),
            Some("not_found") => Self::not_found(message),
            Some("invalid_input") => Self::invalid(message),
            Some("import") => Self::new("import", message),
            _ => Self::storage(message),
        }
    }

    fn status(&self) -> StatusCode {
        match self.kind {
            "bad_call" => StatusCode::BAD_REQUEST,
            "invalid_input" | "import" => StatusCode::UNPROCESSABLE_ENTITY,
            "signed_out" => StatusCode::UNAUTHORIZED,
            "forbidden" => StatusCode::FORBIDDEN,
            "not_found" => StatusCode::NOT_FOUND,
            "conflict" | "device_conflict" => StatusCode::CONFLICT,
            "too_large" => StatusCode::PAYLOAD_TOO_LARGE,
            "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl From<CoreError> for ApiError {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::Storage { message } => Self::storage(message),
            CoreError::NotFound { id } => Self::no_item(&id),
            CoreError::InvalidInput { message } => Self::invalid(message),
            CoreError::Import { message } => Self::new("import", message),
        }
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        Self::storage(error)
    }
}

impl From<std::io::Error> for ApiError {
    fn from(error: std::io::Error) -> Self {
        Self::storage(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "error": { "kind": self.kind, "message": self.message } });
        let mut response = (self.status(), Json(body)).into_response();
        if let Some(seconds) = self.retry_after {
            response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(seconds));
        }
        response
    }
}
