//! `node_fetch`: one call of the window to a node: this machine's over its unix socket, or a remote one over HTTPS
//! with the app's credential there (`src/node/`). Only a path of the allow-list goes out (`node::routes`; to a
//! remote node not the person's local commands), with only the headers `/v1` reads; the answer comes back as the
//! node gave it (a 401 or a 404 included), status, headers and body, without `Set-Cookie`. A stream is not read
//! here but by `node_stream_open`.
//!
//! A file goes to a chat (`routes::UPLOADS`) as bytes, in base64 over the IPC, and a picture, a video or any body that
//! is not whole UTF-8 (a piece of a long text cut inside a character) comes back the same way; every other body is text. A call the window numbers (`call`) can be cancelled (`node_fetch_cancel`): the request
//! is dropped, and the node keeps nothing of an upload it did not finish reading.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use tauri::{Runtime, State, Webview};
use tokio::sync::oneshot;

use crate::error::{CommandError, NODE_CANCELLED, NODE_PATH_REFUSED, NODE_REQUEST_INVALID};
use crate::node::routes::{self, Kind, Refusal};
use crate::node::{Node, client};

/// How long a call waits for the node by default.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// The longest wait a caller may ask for.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(120);
/// The longest wait of an upload: a file of 20 MB over a slow link to a remote node.
pub const MAX_UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);

/// The calls a window may still cancel, by window and the number it gave.
#[derive(Default)]
pub struct Calls {
    running: Mutex<HashMap<(String, u64), oneshot::Sender<()>>>,
}

impl Calls {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<(String, u64), oneshot::Sender<()>>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    /// The node: `local` (or none) for this machine's, else the id of a remote node (`nodes_list`).
    pub node: Option<String>,
    pub method: String,
    /// The path with its query: `/v1/projects/etude/runs/r_1/diff?path=a.ts`.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    /// The bytes of a file, in base64: on an upload route only.
    pub body_base64: Option<String>,
    /// How long to wait for the whole answer, in milliseconds; [`DEFAULT_TIMEOUT`] when absent.
    pub timeout_ms: Option<u64>,
    /// A number the window gave the call, to cancel it with `node_fetch_cancel`.
    pub call: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// The answer as text; empty when it is bytes (`body_base64`).
    pub body: String,
    /// The bytes of a picture, a video or a body that is no text, in base64.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
}

/// An answer that is a picture, a video or a file: its bytes go to the window as they are, not as text.
fn is_binary(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("content-type") && {
            let value = value.to_ascii_lowercase();
            value.starts_with("image/")
                || value.starts_with("video/")
                || value.starts_with("application/octet-stream")
        }
    })
}

/// The body of an answer for the window: its text, and its bytes in base64 when it is not one.
fn answer_body(headers: &[(String, String)], bytes: Vec<u8>) -> (String, Option<String>) {
    if is_binary(headers) {
        return (String::new(), Some(STANDARD.encode(&bytes)));
    }
    match String::from_utf8(bytes) {
        Ok(text) => (text, None),
        Err(e) => (String::new(), Some(STANDARD.encode(e.as_bytes()))),
    }
}

/// The body of a request: text, or a file's bytes on an upload route.
pub fn body_of(request: &FetchRequest, upload: bool) -> Result<Option<Vec<u8>>, CommandError> {
    let invalid = |why: &str| CommandError::new(NODE_REQUEST_INVALID, why);
    match (&request.body, &request.body_base64) {
        (Some(_), Some(_)) => Err(invalid("a request has one body")),
        (_, Some(_)) if !upload => Err(invalid("only an upload of a file sends bytes")),
        (_, Some(encoded)) => STANDARD
            .decode(encoded)
            .map(Some)
            .map_err(|_| invalid("the bytes of the file are not base64")),
        (Some(text), None) => Ok(Some(text.clone().into_bytes())),
        (None, None) => Ok(None),
    }
}

/// The allow-list's verdict on a request, for the kind of reading the command does; the same for every node
/// (TASK-PSBC: a paired device has the rights of the node's socket).
pub fn allowed(method: &str, path: &str, kind: Kind) -> Result<(), CommandError> {
    let shown: String = path.chars().take(120).collect();
    let refused = |why: String| CommandError::new(NODE_PATH_REFUSED, why);
    match routes::check(method, path) {
        Ok(route) if route.kind == kind => Ok(()),
        Ok(_) | Err(Refusal::WrongKind(_)) => Err(refused(match kind {
            Kind::Json => format!("{method} {shown:?} is a stream: open it with node_stream_open"),
            Kind::Stream => format!("{method} {shown:?} is not a stream: call it with node_fetch"),
            Kind::Tunnel => format!("the window may not open {method} {shown:?}"),
        })),
        Err(Refusal::NotAllowed) => Err(refused(format!(
            "the window may not ask the node for {method} {shown:?}"
        ))),
        Err(Refusal::Malformed(why)) => Err(refused(format!(
            "{shown:?} is not a path the node is asked for: {why}"
        ))),
    }
}

pub fn timeout_of(asked: Option<u64>, upload: bool) -> Duration {
    asked
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_TIMEOUT)
        .clamp(
            Duration::from_millis(1),
            if upload {
                MAX_UPLOAD_TIMEOUT
            } else {
                MAX_TIMEOUT
            },
        )
}

#[tauri::command]
pub async fn node_fetch<R: Runtime>(
    webview: Webview<R>,
    node: State<'_, Node>,
    calls: State<'_, Calls>,
    request: FetchRequest,
) -> Result<FetchAnswer, CommandError> {
    let target = node.target(request.node.as_deref()).await?;
    allowed(&request.method, &request.path, Kind::Json)?;
    let upload = routes::is_upload(&request.method, &request.path);
    let body = body_of(&request, upload)?;
    let within = timeout_of(request.timeout_ms, upload);
    let fetched = client::fetch_from(
        &target,
        client::Outgoing {
            method: &request.method,
            target: &request.path,
            headers: &request.headers,
            body,
        },
        within,
    );
    let (head, bytes) = match request.call {
        None => fetched.await?,
        Some(number) => {
            let key = (webview.label().to_owned(), number);
            let (cancel, cancelled) = oneshot::channel();
            calls.lock().insert(key.clone(), cancel);
            let answer = tokio::select! {
                answer = fetched => answer,
                Ok(()) = cancelled => Err(CommandError::new(NODE_CANCELLED, "the call was cancelled")),
            };
            calls.lock().remove(&key);
            answer?
        }
    };
    let (body, body_base64) = answer_body(&head.headers, bytes);
    Ok(FetchAnswer {
        status: head.status,
        headers: head.headers,
        body,
        body_base64,
    })
}

/// Cancels the call `call` of this window, if it still runs: its request is dropped.
#[tauri::command]
pub fn node_fetch_cancel<R: Runtime>(webview: Webview<R>, calls: State<'_, Calls>, call: u64) {
    if let Some(cancel) = calls.lock().remove(&(webview.label().to_owned(), call)) {
        let _ = cancel.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_is_not_fetched_and_a_json_path_is_not_streamed() {
        assert!(allowed("GET", "/v1/projects", Kind::Json).is_ok());
        assert!(allowed("GET", "/v1/events", Kind::Stream).is_ok());
        let err = allowed("GET", "/v1/events", Kind::Json).unwrap_err();
        assert_eq!(err.code, NODE_PATH_REFUSED);
        assert!(err.message.contains("node_stream_open"), "{err}");
        let err = allowed("GET", "/v1/projects", Kind::Stream).unwrap_err();
        assert!(err.message.contains("node_fetch"), "{err}");
        let err = allowed("POST", "/mcp", Kind::Json).unwrap_err();
        assert_eq!(err.code, NODE_PATH_REFUSED);
    }

    #[test]
    fn the_wait_is_bounded() {
        assert_eq!(timeout_of(None, false), DEFAULT_TIMEOUT);
        assert_eq!(timeout_of(Some(0), false), Duration::from_millis(1));
        assert_eq!(timeout_of(Some(250), false), Duration::from_millis(250));
        assert_eq!(timeout_of(Some(u64::MAX), false), MAX_TIMEOUT);
        // an upload may wait longer, and no longer than that
        assert_eq!(timeout_of(Some(200_000), true), Duration::from_secs(200));
        assert_eq!(timeout_of(Some(u64::MAX), true), MAX_UPLOAD_TIMEOUT);
    }

    fn request(body: Option<&str>, bytes: Option<&str>) -> FetchRequest {
        FetchRequest {
            node: None,
            method: "POST".into(),
            path: "/v1/managers/a_0mxz6shad_o5bm/attachments".into(),
            headers: vec![],
            body: body.map(str::to_owned),
            body_base64: bytes.map(str::to_owned),
            timeout_ms: None,
            call: None,
        }
    }

    #[test]
    fn a_body_that_is_no_text_goes_as_its_bytes() {
        let of = |kind: &str, bytes: &[u8]| {
            answer_body(&[("Content-Type".into(), kind.into())], bytes.to_vec())
        };
        let text = "text/plain; charset=utf-8";
        assert_eq!(of(text, "да".as_bytes()), ("да".into(), None));
        // a piece of a text cut inside a character
        let cut = &"да".as_bytes()[..3];
        assert_eq!(of(text, cut), (String::new(), Some(STANDARD.encode(cut))));
        for kind in ["video/mp4", "image/png", "application/octet-stream"] {
            assert_eq!(of(kind, b"abc"), (String::new(), Some("YWJj".into())));
        }
    }

    #[test]
    fn bytes_go_to_an_upload_only() {
        assert_eq!(
            body_of(&request(None, Some("AAEC")), true).unwrap(),
            Some(vec![0, 1, 2])
        );
        assert_eq!(
            body_of(&request(Some("{}"), None), false).unwrap(),
            Some(b"{}".to_vec())
        );
        assert_eq!(body_of(&request(None, None), false).unwrap(), None);
        for (refused, upload) in [
            (request(None, Some("AAEC")), false),
            (request(None, Some("not base64!")), true),
            (request(Some("{}"), Some("AAEC")), true),
        ] {
            assert_eq!(
                body_of(&refused, upload).unwrap_err().code,
                NODE_REQUEST_INVALID
            );
        }
    }

    #[test]
    fn a_picture_comes_back_as_bytes() {
        assert!(is_binary(&[("Content-Type".into(), "image/png".into())]));
        assert!(!is_binary(&[(
            "content-type".into(),
            "application/json; charset=utf-8".into()
        )]));
        assert!(is_binary(&[(
            "content-type".into(),
            "application/octet-stream".into()
        )]));
        assert!(!is_binary(&[]));
    }
}
