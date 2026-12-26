use std::borrow::Cow;
use std::fmt;
use std::time::Duration;

use openboard_core::CoreError;
use serde_json::{Value, json};

/// Why something didn't work, as the front end gets it: `kind` is one of the server's
/// (`docs/architecture/SERVER-API.md`) or `offline`, `untrusted` or `incompatible`, and `message` a
/// sentence for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub kind: Cow<'static, str>,
    pub message: String,
    /// How long the server asked to wait, for `rate_limited`.
    pub retry_after: Option<Duration>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(kind: impl Into<Cow<'static, str>>, message: impl Into<String>) -> Self {
        Self { kind: kind.into(), message: message.into(), retry_after: None }
    }

    /// The server can't be reached, or what answers isn't one.
    pub fn offline(message: impl Into<String>) -> Self {
        Self::new("offline", message)
    }

    pub fn untrusted(message: impl Into<String>) -> Self {
        Self::new("untrusted", message)
    }

    pub fn incompatible(message: impl Into<String>) -> Self {
        Self::new("incompatible", message)
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }

    pub fn signed_out() -> Self {
        Self::new("signed_out", "Sign in to the team server again to go on syncing.")
    }

    pub fn is(&self, kind: &str) -> bool {
        self.kind == kind
    }

    /// `{"error": …}`, as the bridge answers one.
    pub fn to_json(&self) -> Value {
        json!({ "error": { "kind": self.kind, "message": self.message } })
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<CoreError> for Error {
    fn from(error: CoreError) -> Self {
        let kind = match error {
            CoreError::Storage { .. } => "storage",
            CoreError::NotFound { .. } => "not_found",
            CoreError::InvalidInput { .. } => "invalid_input",
            CoreError::Import { .. } => "import",
        };
        Self::new(kind, error.to_string())
    }
}
