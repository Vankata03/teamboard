use std::net::SocketAddr;
use std::path::PathBuf;

use axum::http::Uri;

/// How a server runs. The binary reads it from the environment; the desktop app will fill it in.
#[derive(Debug, Clone)]
pub struct Config {
    /// Folder with `server.sqlite` and `workspaces/<id>/OpenBoard.sqlite`.
    pub data: PathBuf,
    /// Where the binary listens. A host that brings its own listener can leave it as it is.
    pub listen: SocketAddr,
    /// The address people open. Decides the allowed origin and whether cookies are `Secure`.
    pub public_url: String,
    /// Read the client's address from `X-Forwarded-For`; only behind a reverse proxy.
    pub trust_proxy: bool,
    /// A fixed setup code; `None` makes a random one.
    pub setup_code: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            data: "./data".into(),
            listen: SocketAddr::from(([127, 0, 0, 1], 7440)),
            public_url: "http://localhost:7440".into(),
            trust_proxy: false,
            setup_code: None,
        }
    }
}

impl Config {
    /// Reads the `OPENBOARD_…` settings; unset or empty ones keep their defaults.
    pub fn from_env() -> Result<Self, String> {
        Self::read(|name| std::env::var(name).ok())
    }

    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let get = |name: &str| get(name).map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        let mut config = Self::default();
        if let Some(data) = get("OPENBOARD_DATA") {
            config.data = data.into();
        }
        if let Some(listen) = get("OPENBOARD_LISTEN") {
            config.listen = listen.parse().map_err(|_| {
                format!("OPENBOARD_LISTEN is '{listen}'; it takes an address and port, like 0.0.0.0:7440.")
            })?;
        }
        if let Some(url) = get("OPENBOARD_PUBLIC_URL") {
            config.public_url = url;
        }
        config.trust_proxy = match get("OPENBOARD_TRUST_PROXY").as_deref() {
            None | Some("0") => false,
            Some("1") => true,
            Some(other) => return Err(format!("OPENBOARD_TRUST_PROXY is '{other}'; it takes 1 or 0.")),
        };
        config.setup_code = get("OPENBOARD_SETUP_CODE");
        config.origin()?;
        Ok(config)
    }

    /// The public URL as browsers send it in `Origin`: scheme, host, and the port unless it's the
    /// scheme's own.
    pub(crate) fn origin(&self) -> Result<String, String> {
        let wrong = || {
            format!(
                "The public URL '{}' isn't an http or https address without a path, like https://board.example.com.",
                self.public_url
            )
        };
        let uri: Uri = self.public_url.parse().map_err(|_| wrong())?;
        let scheme = uri.scheme_str().filter(|scheme| ["http", "https"].contains(scheme)).ok_or_else(wrong)?;
        let host = uri.host().filter(|host| !host.is_empty()).ok_or_else(wrong)?.to_ascii_lowercase();
        let has_user = uri.authority().is_some_and(|authority| authority.as_str().contains('@'));
        if has_user || uri.path() != "/" || uri.query().is_some() {
            return Err(wrong());
        }
        let standard = if scheme == "https" { 443 } else { 80 };
        Ok(match uri.port_u16() {
            Some(port) if port != standard => format!("{scheme}://{host}:{port}"),
            _ => format!("{scheme}://{host}"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(url: &str) -> Result<String, String> {
        Config { public_url: url.into(), ..Config::default() }.origin()
    }

    #[test]
    fn the_origin_is_the_public_url_as_a_browser_sends_it() {
        assert_eq!(origin("http://localhost:7440").unwrap(), "http://localhost:7440");
        assert_eq!(origin("https://Board.Example.com:443/").unwrap(), "https://board.example.com");
        assert_eq!(origin("http://[::1]:7440").unwrap(), "http://[::1]:7440");
        for wrong in ["board.example.com", "ftp://x", "https://x/app", "https://me@x", "https://x/?a=1", ""] {
            assert!(origin(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn settings_come_from_the_environment_and_wrong_ones_are_named() {
        let read = |pairs: &[(&str, &str)]| {
            let pairs: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Config::read(move |name| pairs.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone()))
        };
        let defaults = read(&[("OPENBOARD_DATA", " ")]).unwrap();
        assert_eq!((defaults.data, defaults.listen.port(), defaults.trust_proxy), ("./data".into(), 7440, false));
        let set = read(&[("OPENBOARD_LISTEN", "0.0.0.0:80"), ("OPENBOARD_TRUST_PROXY", "1")]).unwrap();
        assert!(set.listen.ip().is_unspecified() && set.trust_proxy);
        for (name, value) in
            [("OPENBOARD_LISTEN", "7440"), ("OPENBOARD_TRUST_PROXY", "yes"), ("OPENBOARD_PUBLIC_URL", "example.com")]
        {
            assert!(read(&[(name, value)]).unwrap_err().contains(value));
        }
    }
}
