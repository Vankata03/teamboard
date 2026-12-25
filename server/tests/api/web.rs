use crate::support::TestServer;

#[test]
fn every_path_outside_the_api_is_the_web_app() {
    let server = TestServer::start();
    let mut client = server.client();
    for path in ["/", "/projects/WEB", "/apiary"] {
        let page = client.send("GET", path, &[], "");
        assert_eq!((page.status, page.header("content-type")), (200, Some("text/html; charset=utf-8")), "{path}");
        assert_eq!(page.header("cache-control"), Some("no-cache"));
        assert!(page.header("content-security-policy").unwrap().contains("default-src 'self'"));
        assert_eq!(page.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(page.header("x-frame-options"), Some("DENY"));
    }
    assert_eq!(client.send("GET", "/assets/none.js", &[], "").status, 404);
    assert_eq!(client.send("POST", "/", &[], "").status, 405);
}
