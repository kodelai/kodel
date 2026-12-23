//! The frame host of a plugin's page (TASK-RDET), on a scheme of its own: `kodel-frame://localhost/frame.html`.
//!
//! The window never points a frame at a plugin's page: it fetches the page from the node, as it fetches everything,
//! and hands it to this host in a frame sandboxed to `allow-scripts` (an opaque origin), which writes it under the
//! policy of `frame/csp.txt` (no network, no forms, framed only by the window). The files are the node's own frame
//! host (`packages/cli/src/web/frame-host.ts`), written by `scripts/frame-host.ts`.
//!
//! A scheme of its own keeps the host out of the window's origin, `tauri://localhost`, and the sandbox gives the page
//! an opaque origin: it cannot read the window, so it never sees Tauri's globals or the invoke key of the window's
//! script. That key is what keeps it from the app's commands: WebKit shows the webview's message handlers to every
//! frame, and Tauri refuses a message there without the key (`__TAURI_INVOKE_KEY__ expected … but received …` on
//! stderr). The end-to-end test `frames.e2e.ts` sends `notify` from a page in the frame by every way it finds and
//! checks that none left, while the window's own does.

use tauri::http::{Method, Request, Response, StatusCode, header};

/// The scheme the window's frames load from.
pub const SCHEME: &str = "kodel-frame";

const FRAME_HTML: &str = include_str!("../frame/frame.html");
const FRAME_CSP: &str = include_str!("../frame/csp.txt");

/// The answer to one request of the scheme: the host's page (its script inline) to a `GET`, and nothing else.
pub fn respond(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let plain = |status: StatusCode, text: &str| {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CACHE_CONTROL, "no-store")
            .body(text.as_bytes().to_vec())
            .unwrap_or_default()
    };
    if request.method() != Method::GET {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "only GET");
    }
    // The host is `localhost` on macOS and Linux; anything else was not asked for by the window.
    if request.uri().host() != Some("localhost") {
        return plain(StatusCode::NOT_FOUND, "not found");
    }
    if request.uri().path() != "/frame.html" {
        return plain(StatusCode::NOT_FOUND, "not found");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, FRAME_CSP.trim_end())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
        .body(FRAME_HTML.as_bytes().to_vec())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(uri: &str) -> Response<Vec<u8>> {
        respond(&Request::builder().uri(uri).body(Vec::new()).unwrap())
    }

    fn csp(response: &Response<Vec<u8>>) -> &str {
        response
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }

    #[test]
    fn rdet_frame_host_serves_its_page_under_its_policy() {
        let page = get("kodel-frame://localhost/frame.html");
        assert_eq!(page.status(), StatusCode::OK);
        assert_eq!(page.body(), FRAME_HTML.as_bytes());
        let policy = csp(&page);
        for part in [
            "default-src 'none'",
            "connect-src 'none'",
            "form-action 'none'",
            "frame-ancestors tauri://localhost",
            "sandbox allow-scripts",
        ] {
            assert!(policy.contains(part), "{part} in {policy}");
        }
        assert!(!policy.contains("allow-same-origin"));
        // WebKit runs no script of a sandboxed document's own origin: the host's script is inline, and nothing else
        // is loaded by address.
        assert!(policy.contains("script-src 'unsafe-inline';"));
        assert!(!FRAME_HTML.contains("src="));
    }

    #[test]
    fn rdet_frame_host_serves_nothing_else() {
        for uri in [
            "kodel-frame://localhost/",
            "kodel-frame://localhost/index.html",
            "kodel-frame://localhost/frame-host.js",
            "kodel-frame://localhost/frame.html/../index.html",
            "kodel-frame://localhost/../frame.html",
            "kodel-frame://other/frame.html",
        ] {
            let answer = get(uri);
            assert_eq!(answer.status(), StatusCode::NOT_FOUND, "{uri}");
            assert!(!answer.body().starts_with(b"<!doctype"), "{uri}");
        }
        let post = respond(
            &Request::builder()
                .method(Method::POST)
                .uri("kodel-frame://localhost/frame.html")
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
    }
}
