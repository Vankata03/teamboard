//! The tokens this device is signed in with, in the system's password store.

use std::path::Path;

use openboard_core::CoreError;
use openboard_core::connector::secrets::Secrets;

use crate::error::{Error, Result};

/// One token for each workspace and user, so the app and the `openboard` command find it from the store
/// alone. Nothing here ever prints one.
pub struct Tokens(Secrets);

impl Tokens {
    pub fn for_store(store_path: &Path) -> Self {
        Self(Secrets::for_sign_ins(store_path.parent().unwrap_or(Path::new("."))))
    }

    pub fn get(&self, workspace: &str, user: &str) -> Result<Option<String>> {
        Ok(self.0.get(workspace, user)?)
    }

    pub fn set(&self, workspace: &str, user: &str, token: &str) -> Result<()> {
        self.0.set(workspace, user, token).map_err(|error| match error {
            CoreError::InvalidInput { .. } => Error::invalid(
                "The system's password store has no room for another sign-in. Leave a team workspace you don't use.",
            ),
            error => error.into(),
        })
    }

    pub fn delete(&self, workspace: &str, user: &str) -> Result<()> {
        Ok(self.0.delete(workspace, user)?)
    }
}
