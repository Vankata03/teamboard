//! A server's address with the certificate it must have, and invite links. All of it may come from a
//! link somebody sent, so everything is checked here and nothing is looked up.

use std::fmt;
use std::net::{IpAddr, Ipv6Addr};

use crate::error::{Error, Result};

const SCHEME: &str = "teamboard://";
const LONGEST_LINK: usize = 2048;

/// Where a server is, and the SHA-256 of its certificate (DER) when that is pinned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerAddress {
    tls: bool,
    /// Lowercase; an IPv6 address without its brackets.
    host: String,
    port: u16,
    cert: Option<String>,
}

fn wrong(message: &str) -> Error {
    Error::invalid(message)
}

impl ServerAddress {
    /// An address as somebody types it. Without a scheme it's `https`; `http://` works only for this
    /// computer.
    pub fn parse(text: &str) -> Result<Self> {
        let text = text.trim();
        if text.is_empty() {
            return Err(wrong("Enter the server's address."));
        }
        if text.len() > LONGEST_LINK || !text.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(wrong("That isn't a server's address."));
        }
        let lower = text.to_ascii_lowercase();
        let (tls, rest) = match lower.split_once("://") {
            Some(("https", rest)) => (true, rest),
            Some(("http", rest)) => (false, rest),
            Some(_) => return Err(wrong("A server's address starts with https://.")),
            None => (true, lower.as_str()),
        };
        let authority = rest.strip_suffix('/').unwrap_or(rest);
        if authority.contains(['/', '?', '#', '@', '\\']) {
            return Err(wrong("A server's address has only a name and a port, like https://team.example.com:7443."));
        }
        let (host, port) = split_port(authority)?;
        let host = checked_host(host)?;
        if !tls && !is_loopback(&host) {
            return Err(wrong("This address isn't encrypted. Use https:// for a server that isn't on this computer."));
        }
        let port = port.unwrap_or(if tls { 443 } else { 80 });
        Ok(Self { tls, host, port, cert: None })
    }

    /// The same server with its certificate pinned: `sha256:<hex>`, or the hex alone.
    pub fn pinned(mut self, cert: Option<&str>) -> Result<Self> {
        let Some(cert) = cert else { return Ok(self) };
        let hex = cert.strip_prefix("sha256:").unwrap_or(cert).to_ascii_lowercase();
        if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(wrong("The certificate's fingerprint is wrong. Ask for a new invite link."));
        }
        if !self.tls {
            return Err(wrong("A server with a certificate has an https:// address."));
        }
        self.cert = Some(hex);
        Ok(self)
    }

    /// `https://host:port`, without the port when it's the usual one.
    pub fn url(&self) -> String {
        format!("{}://{}", if self.tls { "https" } else { "http" }, self.authority())
    }

    pub fn authority(&self) -> String {
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        let usual = if self.tls { 443 } else { 80 };
        if self.port == usual { host } else { format!("{host}:{}", self.port) }
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn is_tls(&self) -> bool {
        self.tls
    }

    /// The pinned certificate's fingerprint, in lowercase hex.
    pub fn cert(&self) -> Option<&str> {
        self.cert.as_deref()
    }

    /// As a store's binding keeps it: the URL, and the fingerprint after a `#`. The two belong
    /// together, so whatever opens the store knows which certificate to accept.
    pub fn to_binding(&self) -> String {
        match &self.cert {
            Some(cert) => format!("{}#sha256:{cert}", self.url()),
            None => self.url(),
        }
    }

    pub fn from_binding(text: &str) -> Result<Self> {
        match text.split_once('#') {
            Some((url, cert)) => Self::parse(url)?.pinned(Some(cert)),
            None => Self::parse(text),
        }
    }
}

impl fmt::Display for ServerAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.url())
    }
}

fn split_port(authority: &str) -> Result<(&str, Option<u16>)> {
    let bad = || wrong("The port in that address is wrong.");
    let port = |text: &str| match text.parse::<u16>() {
        Ok(port) if port > 0 && text.bytes().all(|byte| byte.is_ascii_digit()) => Ok(Some(port)),
        _ => Err(bad()),
    };
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest.split_once(']').ok_or_else(|| wrong("That isn't a server's address."))?;
        host.parse::<Ipv6Addr>().map_err(|_| wrong("That isn't a server's address."))?;
        return match after.strip_prefix(':') {
            Some(text) => Ok((host, port(text)?)),
            None if after.is_empty() => Ok((host, None)),
            None => Err(bad()),
        };
    }
    match authority.split_once(':') {
        Some((host, text)) => Ok((host, port(text)?)),
        None => Ok((authority, None)),
    }
}

fn checked_host(host: &str) -> Result<String> {
    if let Ok(address) = host.parse::<IpAddr>() {
        return Ok(address.to_string());
    }
    let label = |label: &str| {
        !label.is_empty()
            && label.len() <= 63
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    };
    let name = host.strip_suffix('.').unwrap_or(host);
    // A name whose last part is a number would be read as an IPv4 address by some resolvers.
    let numeric = name.rsplit('.').next().is_some_and(|last| last.starts_with(|c: char| c.is_ascii_digit()));
    if name.len() > 253 || numeric || !name.split('.').all(label) {
        return Err(wrong("That isn't a server's address."));
    }
    Ok(name.to_string())
}

fn is_loopback(host: &str) -> bool {
    host == "localhost" || host.parse::<IpAddr>().is_ok_and(|address| address.is_loopback())
}

/// What an invite link holds. Opening one does nothing until the user confirms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteLink {
    pub server: ServerAddress,
    pub token: String,
}

/// An address or an invite link of either form, as the Join form takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Link {
    Server(ServerAddress),
    Invite(InviteLink),
}

impl Link {
    pub fn parse(text: &str) -> Result<Self> {
        let text = text.trim();
        if text.len() > LONGEST_LINK || !text.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(wrong("That isn't an invite link or a server's address."));
        }
        if text.get(..SCHEME.len()).is_some_and(|start| start.eq_ignore_ascii_case(SCHEME)) {
            return app_link(&text[SCHEME.len()..]).map(Self::Invite);
        }
        match text.split_once('#') {
            None => ServerAddress::parse(text).map(Self::Server),
            Some((server, "" | "/")) => ServerAddress::parse(server).map(Self::Server),
            Some((server, page)) => {
                let token = page.strip_prefix("/join/").ok_or_else(|| wrong("That isn't an invite link."))?;
                let token = checked_token(token.strip_suffix('/').unwrap_or(token))?;
                Ok(Self::Invite(InviteLink { server: ServerAddress::parse(server)?, token }))
            }
        }
    }
}

impl InviteLink {
    /// `teamboard://…`, which opens the desktop app and carries the certificate's fingerprint.
    pub fn for_app(&self) -> String {
        let mut link = format!("{SCHEME}join?server={}&invite={}", encode(&self.server.url()), self.token);
        if let Some(cert) = self.server.cert() {
            link.push_str(&format!("&cert=sha256:{cert}"));
        }
        link
    }

    /// The page of the web app, for a server that browsers trust.
    pub fn for_browser(&self) -> String {
        format!("{}/#/join/{}", self.server.url(), self.token)
    }

    /// The one that works for this server: only the app can check a pinned certificate.
    pub fn link(&self) -> String {
        if self.server.cert().is_some() { self.for_app() } else { self.for_browser() }
    }
}

fn app_link(rest: &str) -> Result<InviteLink> {
    let bad = || wrong("That isn't an invite link.");
    let (page, query) = rest.split_once('?').ok_or_else(bad)?;
    if !page.trim_end_matches('/').eq_ignore_ascii_case("join") || query.contains('#') {
        return Err(bad());
    }
    let (mut server, mut invite, mut cert) = (None, None, None);
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').ok_or_else(bad)?;
        let place = match key {
            "server" => &mut server,
            "invite" => &mut invite,
            "cert" => &mut cert,
            // From a later version; what it means can't matter less than being told.
            _ => continue,
        };
        // Two of one could show one thing and use another.
        if place.replace(decode(value).ok_or_else(bad)?).is_some() {
            return Err(bad());
        }
    }
    let server = ServerAddress::parse(&server.ok_or_else(bad)?)?;
    // A link that names a certificate must never fall back to one without.
    if cert.as_deref().is_some_and(|cert| !cert.starts_with("sha256:")) {
        return Err(wrong("The certificate's fingerprint is wrong. Ask for a new invite link."));
    }
    let token = checked_token(&invite.ok_or_else(bad)?)?;
    Ok(InviteLink { server: server.pinned(cert.as_deref())?, token })
}

pub(crate) fn checked_token(token: &str) -> Result<String> {
    let fits = (16..=256).contains(&token.len())
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'));
    if fits { Ok(token.to_string()) } else { Err(wrong("The invite in that link is wrong. Ask for a new one.")) }
}

/// For one part of a path or a query: everything but letters, digits and `-._~`.
pub(crate) fn encode(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn decode(text: &str) -> Option<String> {
    let mut bytes = text.bytes();
    let mut decoded = Vec::with_capacity(text.len());
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            decoded.push(byte);
            continue;
        }
        let mut digit = || char::from(bytes.next()?).to_digit(16);
        let (high, low) = (digit()?, digit()?);
        decoded.push(u8::try_from(high * 16 + low).ok()?);
    }
    String::from_utf8(decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdefABCDEF_-0123456789";

    fn url(text: &str) -> String {
        ServerAddress::parse(text).map(|address| address.url()).unwrap_or_else(|error| error.message)
    }

    #[test]
    fn addresses_are_read_as_people_type_them() {
        for (typed, read) in [
            ("team.example.com", "https://team.example.com"),
            (" HTTPS://Team.Example.com:443/ ", "https://team.example.com"),
            ("https://192.168.1.5:7443", "https://192.168.1.5:7443"),
            ("https://[FE80::1]:7443", "https://[fe80::1]:7443"),
            ("localhost:7440", "https://localhost:7440"),
            ("https://localhost:7443", "https://localhost:7443"),
            ("http://127.0.0.1:7440", "http://127.0.0.1:7440"),
            ("http://[::1]", "http://[::1]"),
        ] {
            assert_eq!(url(typed), read, "{typed}");
        }
    }

    #[test]
    fn what_is_no_address_is_refused() {
        for text in [
            "",
            "http://team.example.com",
            "http://127.0.0.1.example.com",
            "http://localhost.example.com",
            "ftp://team.example.com",
            "javascript:alert(1)",
            "https://team.example.com/path",
            "https://user:password@team.example.com",
            "https://localhost@evil.example",
            "https://team.example.com?x",
            "https://team.example.com:0",
            "https://team.example.com:99999",
            "https://team.example.com:+80",
            "https://a:1:2",
            "https://[::1",
            "https://[nonsense]",
            "https://[::1]x",
            "https://exa mple.com",
            "https://exämple.com",
            "https://-x..y",
            "https://1.2.3",
            "https://0x7f.1",
            "https://",
            "a\r\nHost: b",
        ] {
            assert!(ServerAddress::parse(text).is_err(), "{text}");
        }
    }

    #[test]
    fn both_forms_of_an_invite_link_come_back_as_written() {
        let cert = "ab".repeat(32);
        let server = ServerAddress::parse("https://192.168.1.5:7443").unwrap().pinned(Some(&cert)).unwrap();
        let pinned = InviteLink { server: server.clone(), token: TOKEN.into() };
        assert_eq!(
            pinned.link(),
            format!("teamboard://join?server=https%3A%2F%2F192.168.1.5%3A7443&invite={TOKEN}&cert=sha256:{cert}")
        );
        assert_eq!(Link::parse(&pinned.link()), Ok(Link::Invite(pinned.clone())));
        // Browsers and shells may add a slash or change the case of the scheme.
        let other = pinned.link().replace("teamboard://join?", "Teamboard://join/?");
        assert_eq!(Link::parse(&other), Ok(Link::Invite(pinned)));

        let server = ServerAddress::parse("team.example.com").unwrap();
        let open = InviteLink { server: server.clone(), token: TOKEN.into() };
        assert_eq!(open.link(), format!("https://team.example.com/#/join/{TOKEN}"));
        assert_eq!(Link::parse(&open.link()), Ok(Link::Invite(open.clone())));
        assert_eq!(Link::parse(&open.for_app()), Ok(Link::Invite(open)));
        assert_eq!(Link::parse("https://team.example.com/#/"), Ok(Link::Server(server)));
    }

    #[test]
    fn a_link_that_was_tampered_with_is_refused() {
        let cert = "ab".repeat(32);
        for link in [
            "teamboard://join".to_string(),
            "teamboard://join?".into(),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}&cert="),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}&cert={cert}"),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}&cert=sha256:{}", &cert[2..]),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}&cert=sha1:{cert}"),
            format!("teamboard://join?server=http://a.example&invite={TOKEN}"),
            format!("teamboard://join?server=http://127.0.0.1&invite={TOKEN}&cert=sha256:{cert}"),
            format!("teamboard://join?server=https://a.example&server=https://b.example&invite={TOKEN}"),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}#x"),
            format!("teamboard://delete?server=https://a.example&invite={TOKEN}"),
            format!("teamboard://join?server=%zz&invite={TOKEN}"),
            format!("teamboard://join?server=%ff&invite={TOKEN}"),
            format!("teamboard://join?server=%e&invite={TOKEN}"),
            format!("teamboard://join?server=https://a.example%0d%0aX&invite={TOKEN}"),
            "teamboard://join?server=https://a.example&invite=short".into(),
            format!("teamboard://join?server=https://a.example&invite={TOKEN}%2F..%2F"),
            format!("https://a.example/#/other/{TOKEN}"),
            format!("https://a.example/x/#/join/{TOKEN}"),
            format!("https://a.example/#/join/{TOKEN}/../x"),
            format!("https://a.example/#/join/{}", "a".repeat(5000)),
        ] {
            assert!(Link::parse(&link).is_err(), "{link}");
        }
    }

    #[test]
    fn a_binding_keeps_the_certificate() {
        for (url, cert) in [("https://10.0.0.2:7443", Some("0f".repeat(32))), ("https://team.example.com", None)] {
            let address = ServerAddress::parse(url).unwrap().pinned(cert.as_deref()).unwrap();
            assert_eq!(ServerAddress::from_binding(&address.to_binding()), Ok(address));
        }
        assert!(ServerAddress::from_binding("https://a.example#").is_err());
        assert!(ServerAddress::from_binding("https://a.example#sha256:12").is_err());
    }
}
