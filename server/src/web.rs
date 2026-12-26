//! The web app, embedded at build time from `app/dist` (`build.rs`). Without the feature `web` there is
//! only a short page in its place.

use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};

#[cfg(feature = "web")]
include!(concat!(env!("OUT_DIR"), "/web.rs"));
#[cfg(not(feature = "web"))]
static FILES: &[(&str, &[u8])] = &[];

#[cfg(not(feature = "web"))]
const NOT_BUILT: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>OpenBoard server</title>\
    <p>This OpenBoard server works with the desktop app only. Open the invite link you got there.</p></html>";
#[cfg(feature = "web")]
const NOT_BUILT: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>OpenBoard server</title>\
    <p>The server is running, but the web app wasn't built into it. Run <code>pnpm install</code> and \
    <code>pnpm build</code> in <code>app/</code>, then build <code>openboard-server</code> again.</p></html>";

/// The desktop app's policy (`app/src-tauri/tauri.conf.json`), with the server in place of Tauri's own
/// addresses. The socket is named because some browsers don't count it under `'self'`.
pub(crate) fn content_policy(origin: &str) -> String {
    let socket = origin.replacen("http", "ws", 1);
    format!(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' {socket}; \
         object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    )
}

/// Answers a request outside `/api`: a file of the web app, or its page for any other path, since the
/// app reads the path itself.
pub(crate) async fn serve(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "GET, HEAD")]).into_response();
    }
    find(FILES, uri.path())
}

fn find(files: &'static [(&'static str, &'static [u8])], path: &str) -> Response {
    let file = |name: &str| files.iter().find(|(path, _)| *path == name).map(|(_, bytes)| *bytes);
    // Vite puts a hash of the content in the names under /assets, so those never change.
    let hashed = path.starts_with("/assets/");
    let (name, bytes) = match (file(path), file("/index.html")) {
        (Some(bytes), _) => (path, bytes),
        (None, _) if hashed => return StatusCode::NOT_FOUND.into_response(),
        (None, Some(page)) => ("/index.html", page),
        (None, None) => ("/index.html", NOT_BUILT.as_bytes()),
    };
    let cache = if hashed { "public, max-age=31536000, immutable" } else { "no-cache" };
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static(content_type(name))),
        (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
    ];
    (headers, bytes).into_response()
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static BUILT: &[(&str, &[u8])] = &[("/assets/index-abc.js", b"js"), ("/index.html", b"page")];

    fn seen(files: &'static [(&'static str, &'static [u8])], path: &str) -> (u16, String, String) {
        let response = find(files, path);
        let header = |name| response.headers().get(name).map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
        (response.status().as_u16(), header(header::CONTENT_TYPE), header(header::CACHE_CONTROL))
    }

    #[test]
    fn files_the_page_for_other_paths_and_a_note_without_a_build() {
        let page = (200, "text/html; charset=utf-8".to_string(), "no-cache".to_string());
        assert_eq!(seen(BUILT, "/"), page);
        assert_eq!(seen(BUILT, "/projects/WEB"), page);
        assert_eq!(seen(&[], "/"), page);
        let (status, kind, cache) = seen(BUILT, "/assets/index-abc.js");
        assert_eq!((status, kind.as_str()), (200, "text/javascript; charset=utf-8"));
        assert!(cache.contains("immutable"));
        assert_eq!(seen(BUILT, "/assets/index-old.js").0, 404);
    }

    #[test]
    fn the_policy_keeps_the_desktop_apps_rules() {
        let desktop: serde_json::Value =
            serde_json::from_str(include_str!("../../app/src-tauri/tauri.conf.json")).unwrap();
        let desktop = desktop["app"]["security"]["csp"].as_str().unwrap();
        let policy = content_policy("https://board.example.com");
        for rule in desktop.split("; ").filter(|rule| !rule.starts_with("connect-src")) {
            assert!(policy.contains(rule), "{rule}");
        }
        assert!(policy.contains("connect-src 'self' wss://board.example.com;"));
        assert!(content_policy("http://localhost:7440").contains(" ws://localhost:7440;"));
    }
}
