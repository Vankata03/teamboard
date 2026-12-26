//! Passwords and random tokens. A password is kept as an Argon2id hash; a session or invite token as
//! its SHA-256, which is enough for 32 random bytes, so a copy of the database signs nobody in.

use std::fmt::Write;
use std::sync::OnceLock;

use argon2::password_hash::phc::PasswordHash;
use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use sha2::{Digest, Sha256};

use crate::error::ApiError;

pub(crate) const MIN_PASSWORD: usize = 10;
/// Enough for any passphrase, and too little to keep the hash function busy with.
const MAX_PASSWORD_BYTES: usize = 1024;

pub(crate) fn check_new_password(password: &str) -> Result<(), ApiError> {
    if password.chars().count() < MIN_PASSWORD {
        return Err(ApiError::invalid(format!("A password has at least {MIN_PASSWORD} characters.")));
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(ApiError::invalid("That password is too long."));
    }
    Ok(())
}

/// Hashes with the crate's defaults: Argon2id, 19 MiB, two passes, a random salt. Takes tens of
/// milliseconds and that much memory, so callers limit how many run at once.
pub(crate) fn hash_password(password: &str) -> Result<String, ApiError> {
    let hash: PasswordHash =
        Argon2::default().hash_password(password.as_bytes()).map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(hash.to_string())
}

/// Checks a password. Without a stored hash (an unknown email) it does the same work and answers no,
/// so the time taken doesn't say whether the account exists.
pub(crate) fn password_matches(password: &str, stored: Option<&str>) -> bool {
    static NOBODY: OnceLock<String> = OnceLock::new();
    let nobody = NOBODY.get_or_init(|| hash_password("no account has this password").unwrap_or_default());
    let Ok(hash) = PasswordHash::new(stored.unwrap_or(nobody)) else { return false };
    let fits = password.len() <= MAX_PASSWORD_BYTES;
    let password = if fits { password.as_bytes() } else { b"" };
    Argon2::default().verify_password(password, &hash).is_ok() && fits && stored.is_some()
}

/// Makes the hash that stands in for an unknown account, so the first such sign-in isn't slower.
pub(crate) fn prepare() {
    password_matches("", None);
}

/// 32 random bytes as 64 hexadecimal characters.
pub(crate) fn new_token() -> Result<String, ApiError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(hex(&bytes))
}

/// What the database keeps of a token. Comparing two of these takes no secret-dependent time that
/// helps guess the token, since a guess can't steer its own hash.
pub(crate) fn token_hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_are_argon2id_with_a_salt_of_their_own() {
        let (first, second) = (hash_password("correct horse").unwrap(), hash_password("correct horse").unwrap());
        assert!(first.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"), "{first}");
        assert_ne!(first, second);
        assert!(password_matches("correct horse", Some(&first)));
        assert!(!password_matches("correct horsf", Some(&first)));
        assert!(!password_matches("no account has this password", None));
        assert!(!password_matches(&"x".repeat(2000), Some(&first)));
        assert!(!password_matches("x", Some("not a hash")));
    }

    #[test]
    fn tokens_are_32_random_bytes_and_hash_to_something_else() {
        let (first, second) = (new_token().unwrap(), new_token().unwrap());
        assert_eq!(first.len(), 64);
        assert_ne!(first, second);
        assert_eq!(token_hash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn new_passwords_count_characters() {
        assert!(check_new_password("123456789").is_err());
        assert!(check_new_password("пароль-дълъг").is_ok());
        assert!(check_new_password(&"x".repeat(1025)).is_err());
    }
}
