//! Limits on attempts, in memory: how many a key (an address, an account) has made in its current
//! window. Restarting the server clears them.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::error::ApiError;

/// Most keys remembered at once. When it's full, the oldest window goes: filling it takes this many
/// different addresses, since each address can try only so many accounts.
const MAX_KEYS: usize = 50_000;

pub(crate) struct Rule {
    name: &'static str,
    max: u32,
    window: Duration,
}

const MINUTES: u64 = 60;

/// Failed sign-ins from one address. A team often shares one, so it's higher than the account's.
pub(crate) const SIGN_IN_ADDRESS: Rule =
    Rule { name: "sign-in address", max: 50, window: Duration::from_secs(15 * MINUTES) };
/// Failed passwords for one account from one address. Counting them together, somebody who guesses
/// doesn't lock the account's owner out.
pub(crate) const PASSWORD_PAIR: Rule =
    Rule { name: "password pair", max: 10, window: Duration::from_secs(15 * MINUTES) };
/// Failed passwords for one account from anywhere, against guessing from many addresses.
pub(crate) const PASSWORD_ACCOUNT: Rule =
    Rule { name: "password account", max: 100, window: Duration::from_secs(15 * MINUTES) };
pub(crate) const SETUP_ADDRESS: Rule =
    Rule { name: "setup address", max: 10, window: Duration::from_secs(15 * MINUTES) };
/// Invite tokens that didn't work, from one address.
pub(crate) const INVITE_ADDRESS: Rule =
    Rule { name: "invite address", max: 30, window: Duration::from_secs(15 * MINUTES) };
/// The same from one signed-in account.
pub(crate) const INVITE_ACCOUNT: Rule =
    Rule { name: "invite account", max: 30, window: Duration::from_secs(15 * MINUTES) };

struct Window {
    count: u32,
    ends: Instant,
}

#[derive(Default)]
pub(crate) struct Limits {
    windows: Mutex<HashMap<(&'static str, String), Window>>,
}

impl Limits {
    /// Counts an attempt before it's made, so many at once can't pass together. Refused when the key
    /// has used up its window.
    pub fn take(&self, rule: &Rule, key: &str) -> Result<(), ApiError> {
        self.take_at(rule, key, Instant::now())
    }

    /// Counts an attempt against each rule and key, or against none when one of them refuses.
    pub fn take_all(&self, rules: &[(&Rule, &str)]) -> Result<(), ApiError> {
        for (index, (rule, key)) in rules.iter().enumerate() {
            if let Err(refused) = self.take(rule, key) {
                self.refund_all(&rules[..index]);
                return Err(refused);
            }
        }
        Ok(())
    }

    pub fn refund_all(&self, rules: &[(&Rule, &str)]) {
        for (rule, key) in rules {
            self.refund(rule, key);
        }
    }

    fn take_at(&self, rule: &Rule, key: &str, now: Instant) -> Result<(), ApiError> {
        let mut windows = self.lock();
        let key = (rule.name, key.to_string());
        if windows.len() >= MAX_KEYS && !windows.contains_key(&key) {
            windows.retain(|_, window| window.ends > now);
            if windows.len() >= MAX_KEYS
                && let Some(oldest) = windows.iter().min_by_key(|(_, window)| window.ends).map(|(key, _)| key.clone())
            {
                windows.remove(&oldest);
            }
        }
        let window = windows.entry(key).or_insert(Window { count: 0, ends: now + rule.window });
        if window.ends <= now {
            *window = Window { count: 0, ends: now + rule.window };
        }
        if window.count >= rule.max {
            return Err(ApiError::rate_limited(window.ends.duration_since(now).as_secs() + 1));
        }
        window.count += 1;
        Ok(())
    }

    /// Takes one attempt back: it succeeded, and only failures count.
    pub fn refund(&self, rule: &Rule, key: &str) {
        if let Some(window) = self.lock().get_mut(&(rule.name, key.to_string())) {
            window.count = window.count.saturating_sub(1);
        }
    }

    /// Forgets the key's attempts, after its owner signed in.
    pub fn clear(&self, rule: &Rule, key: &str) {
        self.lock().remove(&(rule.name, key.to_string()));
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<(&'static str, String), Window>> {
        self.windows.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// The key of an address. An IPv6 customer has at least a /64 to pick addresses from, so that counts
/// as one.
pub(crate) fn address_key(address: IpAddr) -> String {
    match address.to_canonical() {
        IpAddr::V4(address) => address.to_string(),
        IpAddr::V6(address) => {
            let [a, b, c, d, ..] = address.segments();
            format!("{a:x}:{b:x}:{c:x}:{d:x}::/64")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RULE: Rule = Rule { name: "test", max: 2, window: Duration::from_secs(60) };

    #[test]
    fn a_key_gets_its_attempts_back_when_the_window_ends() {
        let limits = Limits::default();
        let start = Instant::now();
        assert!(limits.take_at(&RULE, "a", start).is_ok());
        assert!(limits.take_at(&RULE, "a", start).is_ok());
        let refused = limits.take_at(&RULE, "a", start + Duration::from_secs(20)).unwrap_err();
        assert_eq!((refused.kind, refused.retry_after), ("rate_limited", Some(41)));
        assert!(limits.take_at(&RULE, "b", start).is_ok());
        limits.refund(&RULE, "a");
        assert!(limits.take_at(&RULE, "a", start).is_ok());
        assert!(limits.take_at(&RULE, "a", start).is_err());
        assert!(limits.take_at(&RULE, "a", start + Duration::from_secs(61)).is_ok());
        limits.clear(&RULE, "a");
        assert_eq!(limits.lock().len(), 1);
    }

    #[test]
    fn an_attempt_that_one_rule_refuses_counts_for_none() {
        const WIDE: Rule = Rule { name: "wide", max: 5, window: Duration::from_secs(60) };
        let limits = Limits::default();
        let attempt = |key: &str| limits.take_all(&[(&WIDE, "address"), (&RULE, key)]);
        for _ in 0..2 {
            attempt("a").unwrap();
        }
        for _ in 0..10 {
            attempt("a").unwrap_err();
        }
        // Two of the five are used.
        for key in ["b", "c", "d"] {
            attempt(key).unwrap();
        }
        attempt("e").unwrap_err();
    }

    #[test]
    fn memory_stays_bounded() {
        let limits = Limits::default();
        let start = Instant::now();
        for index in 0..MAX_KEYS + 5 {
            limits.take_at(&RULE, &index.to_string(), start + Duration::from_nanos(index as u64)).unwrap();
        }
        assert_eq!(limits.lock().len(), MAX_KEYS);
        limits.take_at(&RULE, "later", start + Duration::from_secs(120)).unwrap();
        assert_eq!(limits.lock().len(), 1);
    }

    #[test]
    fn ipv6_addresses_count_by_network() {
        let key = |text: &str| address_key(text.parse().unwrap());
        assert_eq!(key("2001:db8:1:2:3::1"), key("2001:db8:1:2:ffff::9"));
        assert_ne!(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"));
        assert_eq!(key("::ffff:192.0.2.1"), key("192.0.2.1"));
    }
}
