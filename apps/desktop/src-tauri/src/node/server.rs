//! Kodel Server as a node of the app. The server serves the same `/v1` as a node, but the way in is OAuth: the app
//! signs the person in through the system browser (authorization code with PKCE, redirected to a loopback port of
//! this machine), and calls `/v1` with the access token the server gives. The access token lives an hour; the
//! refresh token turns into a new pair, and the old refresh token dies with that (rotation). Both are kept in the
//! keychain under the node's id, as the credential of a paired node is; the window never holds them.
//!
//! Every address used here is checked to be on the server's own origin, the one the person typed: the tokens never
//! go anywhere else, whatever the server's metadata names.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::error::{
    CommandError, NODE_TIMEOUT, NODE_UNREACHABLE, SERVER_API_MISMATCH, SERVER_SIGN_IN_FAILED,
    SERVER_SIGN_IN_REFUSED, SERVER_SIGNED_OUT,
};
use crate::node::remote::{Address, describe, http};

/// How long a call of the sign-in (discovery, registration, the exchange of the code) waits for the server.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// How long the app waits for the person to finish in the browser.
pub const BROWSER_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// An access token this close to its end is refreshed before a call rather than sent.
pub const REFRESH_AHEAD: Duration = Duration::from_secs(60);
/// The scope the server gives to its clients.
pub const SCOPE: &str = "kodel";
/// The name the app registers under; the server shows it on its consent page and in the list of devices.
pub const CLIENT_NAME: &str = "Kodel desktop";
/// The path of the loopback redirect.
pub const CALLBACK_PATH: &str = "/callback";
/// The largest request the loopback listener reads: a browser's GET with a code in its query.
const MAX_CALLBACK_REQUEST: usize = 16 * 1024;

/// The tokens of one sign-in, as they are kept in the keychain (JSON, under the node's id).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tokens {
    pub access: String,
    pub refresh: String,
    /// When the access token ends, in milliseconds since the epoch, by this machine's clock.
    pub expires: u64,
}

impl Tokens {
    pub fn to_secret(&self) -> String {
        serde_json::json!({ "v": 1, "access": self.access, "refresh": self.refresh, "expires": self.expires })
            .to_string()
    }

    pub fn from_secret(secret: &str) -> Result<Self, CommandError> {
        serde_json::from_str(secret).map_err(|_| {
            CommandError::new(
                SERVER_SIGNED_OUT,
                "the keychain holds no sign-in of this server that the app reads: sign in again",
            )
        })
    }

    /// Whether the access token is still good for a call made now.
    pub fn fresh(&self, now_ms: u64) -> bool {
        self.expires > now_ms + REFRESH_AHEAD.as_millis() as u64
    }
}

/// What the app keeps of a server besides the tokens: no secret, so it lives in `nodes.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerPlace {
    /// The client the app registered there (dynamic registration, once per sign-in).
    pub client_id: String,
    pub token_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revocation_endpoint: Option<String>,
    /// The organisation the person signed in to (one sign-in is one organisation of the server).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org: Option<String>,
}

/// The endpoints of the server's authorization server, from its metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoints {
    pub authorization: String,
    pub token: String,
    pub registration: String,
    pub revocation: Option<String>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sign_in_failed(message: impl Into<String>) -> CommandError {
    CommandError::new(SERVER_SIGN_IN_FAILED, message)
}

/// `url` if it is on the server's origin, else a refusal: the tokens are sent there.
pub fn same_origin(address: &Address, url: &str, what: &str) -> Result<String, CommandError> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| sign_in_failed(format!("the server names no usable {what}: {url:?}")))?;
    if parsed.origin().ascii_serialization() != address.origin() {
        return Err(sign_in_failed(format!(
            "the server's {what} ({url}) is not on {}: the app sends its sign-in nowhere else",
            address.origin()
        )));
    }
    Ok(parsed.to_string())
}

fn network(address: &Address, err: &reqwest::Error) -> CommandError {
    let code = if err.is_timeout() {
        NODE_TIMEOUT
    } else {
        NODE_UNREACHABLE
    };
    CommandError::new(
        code,
        format!(
            "the server at {} did not answer: {}",
            address.origin(),
            describe(err)
        ),
    )
}

async fn send(
    address: &Address,
    request: reqwest::RequestBuilder,
) -> Result<(u16, reqwest::header::HeaderMap, String), CommandError> {
    let response = match tokio::time::timeout(CALL_TIMEOUT, request.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Err(network(address, &e)),
        Err(_) => {
            return Err(CommandError::new(
                NODE_TIMEOUT,
                format!("the server at {} did not answer in time", address.origin()),
            ));
        }
    };
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let text = match tokio::time::timeout(CALL_TIMEOUT, response.text()).await {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return Err(network(address, &e)),
        Err(_) => {
            return Err(CommandError::new(
                NODE_TIMEOUT,
                format!(
                    "the server at {} did not finish its answer in time",
                    address.origin()
                ),
            ));
        }
    };
    Ok((status, headers, text))
}

async fn post_json(
    address: &Address,
    url: &str,
    body: serde_json::Value,
) -> Result<(u16, String), CommandError> {
    let request = http()?
        .post(url)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "application/json")
        .body(body.to_string());
    let (status, _, text) = send(address, request).await?;
    Ok((status, text))
}

/// Reads the server's OAuth metadata (`/.well-known/oauth-authorization-server`).
pub async fn discover(address: &Address) -> Result<Endpoints, CommandError> {
    let url = address.url("/.well-known/oauth-authorization-server");
    let (status, _, text) = send(
        address,
        http()?.get(&url).header(ACCEPT, "application/json"),
    )
    .await?;
    #[derive(Deserialize)]
    struct Metadata {
        authorization_endpoint: Option<String>,
        token_endpoint: Option<String>,
        registration_endpoint: Option<String>,
        revocation_endpoint: Option<String>,
    }
    let not_a_server = || {
        sign_in_failed(format!(
            "{} is not a Kodel Server: it has no sign-in for apps ({url} answered {status}). A Kodel node is \
             added with a pairing code instead",
            address.origin()
        ))
    };
    if !(200..300).contains(&status) {
        return Err(not_a_server());
    }
    let meta: Metadata = serde_json::from_str(&text).map_err(|_| not_a_server())?;
    let (Some(authorization), Some(token), Some(registration)) = (
        meta.authorization_endpoint,
        meta.token_endpoint,
        meta.registration_endpoint,
    ) else {
        return Err(not_a_server());
    };
    Ok(Endpoints {
        authorization: same_origin(address, &authorization, "sign-in page")?,
        token: same_origin(address, &token, "token endpoint")?,
        registration: same_origin(address, &registration, "client registration")?,
        revocation: meta
            .revocation_endpoint
            .map(|r| same_origin(address, &r, "revocation endpoint"))
            .transpose()?,
    })
}

/// Registers the app as a client of the server with the redirect `redirect` (dynamic registration: free, and made
/// again at each sign-in, since the loopback port changes).
pub async fn register(
    address: &Address,
    endpoints: &Endpoints,
    redirect: &str,
) -> Result<String, CommandError> {
    let body = serde_json::json!({
        "redirect_uris": [redirect],
        "client_name": CLIENT_NAME,
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    });
    let (status, text) = post_json(address, &endpoints.registration, body).await?;
    #[derive(Deserialize)]
    struct Registered {
        client_id: Option<String>,
    }
    match serde_json::from_str::<Registered>(&text) {
        Ok(Registered {
            client_id: Some(id),
        }) if (200..300).contains(&status) && !id.is_empty() => Ok(id),
        _ => Err(sign_in_failed(format!(
            "the server did not register the app ({status}): {}",
            oauth_error(&text)
        ))),
    }
}

/// The words of an OAuth error answer, or a part of the answer.
fn oauth_error(text: &str) -> String {
    #[derive(Deserialize)]
    struct Error {
        error: Option<String>,
        error_description: Option<String>,
        message: Option<String>,
    }
    match serde_json::from_str::<Error>(text) {
        Ok(e) => [e.error, e.error_description.or(e.message)]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(": "),
        Err(_) => text.chars().take(200).collect(),
    }
}

fn random_text(bytes: usize) -> Result<String, CommandError> {
    use ring::rand::SecureRandom;
    let mut buf = vec![0u8; bytes];
    ring::rand::SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| sign_in_failed("the system gave no random bytes"))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// A PKCE verifier and its S256 challenge.
pub fn pkce() -> Result<(String, String), CommandError> {
    let verifier = random_text(32)?;
    Ok((verifier.clone(), challenge(&verifier)))
}

pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(ring::digest::digest(
        &ring::digest::SHA256,
        verifier.as_bytes(),
    ))
}

pub fn state() -> Result<String, CommandError> {
    random_text(24)
}

/// The resource the app's tokens are for: the server's `/v1`.
pub fn resource(address: &Address) -> String {
    address.url("/v1")
}

/// The address of the sign-in page the browser opens.
pub fn authorize_url(
    address: &Address,
    endpoints: &Endpoints,
    client_id: &str,
    redirect: &str,
    challenge: &str,
    state: &str,
) -> Result<String, CommandError> {
    let mut url = reqwest::Url::parse(&endpoints.authorization)
        .map_err(|_| sign_in_failed("the server's sign-in page is not an address"))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("resource", &resource(address))
        .append_pair("scope", SCOPE)
        .append_pair("state", state);
    Ok(url.to_string())
}

/// A loopback listener for the redirect, on a port the system picks.
pub async fn listen() -> Result<(TcpListener, String), CommandError> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| sign_in_failed(format!("no port of this machine to sign in on: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| sign_in_failed(format!("no port of this machine to sign in on: {e}")))?
        .port();
    Ok((listener, format!("http://127.0.0.1:{port}{CALLBACK_PATH}")))
}

/// What the browser brought back to the redirect.
#[derive(Debug, PartialEq, Eq)]
pub enum Callback {
    Code(String),
    /// The server said no (`access_denied` when the person declined), with its words.
    Refused(String),
    /// Not the redirect of this sign-in (another path, another state): the listener waits on.
    Other,
}

/// Reads the redirect's request line: `GET /callback?code=…&state=… HTTP/1.1`.
pub fn parse_callback(request: &str, expected_state: &str) -> Callback {
    let Some(line) = request.lines().next() else {
        return Callback::Other;
    };
    let mut parts = line.split(' ');
    let (Some("GET"), Some(target)) = (parts.next(), parts.next()) else {
        return Callback::Other;
    };
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Callback::Other;
    };
    if url.path() != CALLBACK_PATH {
        return Callback::Other;
    }
    let get = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    if get("state").as_deref() != Some(expected_state) {
        return Callback::Other;
    }
    if let Some(error) = get("error") {
        let words = get("error_description").unwrap_or_default();
        return Callback::Refused(if words.is_empty() {
            error
        } else {
            format!("{error}: {words}")
        });
    }
    match get("code") {
        Some(code) if !code.is_empty() => Callback::Code(code),
        _ => Callback::Other,
    }
}

const PAGE_DONE: &str = "<!doctype html><meta charset=utf-8><title>Kodel</title>\
<body style=\"font:15px -apple-system,system-ui,sans-serif;margin:4em auto;max-width:28em;color:#222\">\
<h1 style=\"font-size:18px\">Signed in</h1><p>You can close this tab and go back to the Kodel app.</p>";
const PAGE_REFUSED: &str = "<!doctype html><meta charset=utf-8><title>Kodel</title>\
<body style=\"font:15px -apple-system,system-ui,sans-serif;margin:4em auto;max-width:28em;color:#222\">\
<h1 style=\"font-size:18px\">Not signed in</h1><p>The Kodel app was not let in. You can close this tab.</p>";

async fn answer(stream: &mut tokio::net::TcpStream, status: &str, page: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
         cache-control: no-store\r\nconnection: close\r\n\r\n",
        page.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(page.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// Waits for the browser to come back to the redirect with the code of this sign-in, at most `within`.
pub async fn wait_for_code(
    listener: TcpListener,
    expected_state: &str,
    within: Duration,
) -> Result<String, CommandError> {
    let wait = async {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                continue;
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            let read = tokio::time::timeout(Duration::from_secs(10), async {
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < MAX_CALLBACK_REQUEST
                {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
            })
            .await;
            if read.is_err() {
                continue;
            }
            match parse_callback(&String::from_utf8_lossy(&buf), expected_state) {
                Callback::Code(code) => {
                    answer(&mut stream, "200 OK", PAGE_DONE).await;
                    return Ok(code);
                }
                Callback::Refused(words) => {
                    answer(&mut stream, "200 OK", PAGE_REFUSED).await;
                    return Err(CommandError::new(
                        SERVER_SIGN_IN_REFUSED,
                        format!("the server did not let the app in: {words}"),
                    ));
                }
                Callback::Other => answer(&mut stream, "404 Not Found", "").await,
            }
        }
    };
    tokio::time::timeout(within, wait)
        .await
        .unwrap_or_else(|_| {
            Err(sign_in_failed(format!(
                "the sign-in was not finished in the browser within {} minutes",
                within.as_secs() / 60
            )))
        })
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

fn tokens_of(answer: TokenAnswer, received_ms: u64) -> Option<Tokens> {
    Some(Tokens {
        access: answer.access_token.filter(|t| !t.is_empty())?,
        refresh: answer.refresh_token.filter(|t| !t.is_empty())?,
        expires: received_ms + answer.expires_in.unwrap_or(3600) * 1000,
    })
}

/// Exchanges the code of the redirect for the first tokens.
pub async fn exchange(
    address: &Address,
    token_endpoint: &str,
    client_id: &str,
    redirect: &str,
    code: &str,
    verifier: &str,
) -> Result<Tokens, CommandError> {
    let body = serde_json::json!({
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": verifier,
        "client_id": client_id,
        "redirect_uri": redirect,
    });
    let (status, text) = post_json(address, token_endpoint, body).await?;
    let parsed: Option<TokenAnswer> = serde_json::from_str(&text).ok();
    match parsed.and_then(|a| tokens_of(a, now_ms())) {
        Some(tokens) if (200..300).contains(&status) => Ok(tokens),
        _ => Err(sign_in_failed(format!(
            "the server did not give the app its tokens ({status}): {}",
            oauth_error(&text)
        ))),
    }
}

/// Turns the refresh token into a new pair. `invalid_grant` (the sign-in was revoked, or the refresh token was used
/// already) is [`SERVER_SIGNED_OUT`]: the person signs in again; the app does not try again by itself.
pub async fn refresh(
    address: &Address,
    place: &ServerPlace,
    refresh_token: &str,
) -> Result<Tokens, CommandError> {
    let endpoint = same_origin(address, &place.token_endpoint, "token endpoint")?;
    let body = serde_json::json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": place.client_id,
    });
    let (status, text) = post_json(address, &endpoint, body).await?;
    let parsed: Option<TokenAnswer> = serde_json::from_str(&text).ok();
    if (200..300).contains(&status)
        && let Some(tokens) = parsed.and_then(|a| tokens_of(a, now_ms()))
    {
        return Ok(tokens);
    }
    if (400..500).contains(&status) {
        return Err(signed_out(address, &oauth_error(&text)));
    }
    Err(CommandError::new(
        NODE_UNREACHABLE,
        format!(
            "the server at {} did not renew the app's sign-in ({status}): {}",
            address.origin(),
            oauth_error(&text)
        ),
    ))
}

pub fn signed_out(address: &Address, why: &str) -> CommandError {
    CommandError::new(
        SERVER_SIGNED_OUT,
        format!(
            "{} no longer lets this app in{}: sign in again",
            address.origin(),
            if why.is_empty() {
                String::new()
            } else {
                format!(" ({why})")
            }
        ),
    )
}

/// Ends the sign-in on the server (the refresh token, and with it the device), as far as the server lets: a sign-out
/// that cannot reach the server still forgets the tokens here.
pub async fn revoke(
    address: &Address,
    place: &ServerPlace,
    refresh_token: &str,
) -> Result<(), CommandError> {
    let Some(endpoint) = &place.revocation_endpoint else {
        return Ok(());
    };
    let endpoint = same_origin(address, endpoint, "revocation endpoint")?;
    let body = serde_json::json!({ "token": refresh_token, "client_id": place.client_id });
    let (status, text) = post_json(address, &endpoint, body).await?;
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(CommandError::new(
            NODE_UNREACHABLE,
            format!(
                "the server did not end the sign-in ({status}): {}",
                oauth_error(&text)
            ),
        ))
    }
}

/// What `GET /v1/node` of a server says, checked: it speaks this API, and it is a server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerInfo {
    pub org: Option<String>,
}

/// The version of the node's API the app speaks (`NODE_API_VERSION` of `@kodel-ai/node-client`).
pub const API_VERSION: &str = "1";

pub async fn whoami(address: &Address, access: &str) -> Result<ServerInfo, CommandError> {
    let mut bearer = HeaderValue::from_str(&format!("Bearer {access}"))
        .map_err(|_| sign_in_failed("the server gave a token that is not a header value"))?;
    bearer.set_sensitive(true);
    let request = http()?
        .get(address.url("/v1/node"))
        .header(AUTHORIZATION, bearer)
        .header(ACCEPT, "application/json");
    let (status, headers, text) = send(address, request).await?;
    let api = headers
        .get("kodel-api")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if api.as_deref() != Some(API_VERSION) {
        return Err(CommandError::new(
            SERVER_API_MISMATCH,
            match api {
                Some(v) => format!(
                    "the server speaks version {v} of the Kodel API and this app version {API_VERSION}: update \
                     the {} one",
                    if v.parse::<u32>().unwrap_or(0) > API_VERSION.parse::<u32>().unwrap_or(0) {
                        "app"
                    } else {
                        "server"
                    }
                ),
                None => format!(
                    "{} does not serve the Kodel API (no Kodel-Api header): it is no Kodel Server, or one too old \
                     for this app",
                    address.origin()
                ),
            },
        ));
    }
    #[derive(Deserialize)]
    struct Node {
        product: Option<String>,
        org: Option<Org>,
    }
    #[derive(Deserialize)]
    struct Org {
        name: Option<String>,
    }
    if !(200..300).contains(&status) {
        return Err(sign_in_failed(format!(
            "the server did not let the new sign-in in ({status}): {}",
            oauth_error(&text)
        )));
    }
    #[derive(Deserialize)]
    struct Answer {
        node: Node,
    }
    let Answer { node } = serde_json::from_str(&text)
        .map_err(|_| sign_in_failed("the server's /v1/node does not say what it is"))?;
    if node.product.as_deref() != Some("server") {
        return Err(sign_in_failed(format!(
            "{} is a Kodel node, not a Kodel Server: add it with a pairing code of `kodel web pair`",
            address.origin()
        )));
    }
    Ok(ServerInfo {
        org: node
            .org
            .and_then(|o| o.name)
            .filter(|n| !n.trim().is_empty()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address() -> Address {
        Address::parse("https://kodel.example.com").unwrap()
    }

    #[test]
    fn the_challenge_is_s256_of_the_verifier() {
        // RFC 7636, appendix B.
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let (verifier, made) = pkce().unwrap();
        assert!(verifier.len() >= 43);
        assert_eq!(made, challenge(&verifier));
        assert_ne!(pkce().unwrap().0, verifier);
    }

    #[test]
    fn tokens_go_only_to_the_servers_own_origin() {
        let a = address();
        assert_eq!(
            same_origin(
                &a,
                "https://kodel.example.com/api/mcp-oauth/token",
                "token endpoint"
            )
            .unwrap(),
            "https://kodel.example.com/api/mcp-oauth/token"
        );
        for elsewhere in [
            "https://evil.example.com/token",
            "http://kodel.example.com/token",
            "https://kodel.example.com:8443/token",
            "not a url",
        ] {
            assert_eq!(
                same_origin(&a, elsewhere, "token endpoint")
                    .unwrap_err()
                    .code,
                SERVER_SIGN_IN_FAILED,
                "{elsewhere}"
            );
        }
    }

    #[test]
    fn the_redirect_is_read_only_with_the_state_of_this_sign_in() {
        let req = |target: &str| format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert_eq!(
            parse_callback(&req("/callback?code=abc&state=s1"), "s1"),
            Callback::Code("abc".into())
        );
        assert_eq!(
            parse_callback(&req("/callback?code=abc&state=s2"), "s1"),
            Callback::Other
        );
        assert_eq!(
            parse_callback(&req("/callback?code=abc"), "s1"),
            Callback::Other
        );
        assert_eq!(parse_callback(&req("/favicon.ico"), "s1"), Callback::Other);
        assert_eq!(
            parse_callback("POST /callback?code=a&state=s1 HTTP/1.1", "s1"),
            Callback::Other
        );
        assert_eq!(
            parse_callback(
                &req(
                    "/callback?error=access_denied&error_description=The+person+declined&state=s1"
                ),
                "s1"
            ),
            Callback::Refused("access_denied: The person declined".into())
        );
    }

    #[test]
    fn the_sign_in_url_carries_pkce_the_resource_and_the_state() {
        let a = address();
        let endpoints = Endpoints {
            authorization: "https://kodel.example.com/api/mcp-oauth/authorize".into(),
            token: "https://kodel.example.com/api/mcp-oauth/token".into(),
            registration: "https://kodel.example.com/api/mcp-oauth/register".into(),
            revocation: None,
        };
        let url = authorize_url(
            &a,
            &endpoints,
            "c1",
            "http://127.0.0.1:5555/callback",
            "ch",
            "st",
        )
        .unwrap();
        let parsed = reqwest::Url::parse(&url).unwrap();
        let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["client_id"], "c1");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555/callback");
        assert_eq!(q["code_challenge"], "ch");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["resource"], "https://kodel.example.com/v1");
        assert_eq!(q["scope"], "kodel");
        assert_eq!(q["state"], "st");
    }

    #[test]
    fn tokens_round_trip_through_the_keychain_and_age() {
        let t = Tokens {
            access: "a".into(),
            refresh: "r".into(),
            expires: 1_000_000,
        };
        assert_eq!(Tokens::from_secret(&t.to_secret()).unwrap(), t);
        assert!(t.fresh(1_000_000 - 61_000));
        assert!(!t.fresh(1_000_000 - 59_000));
        assert_eq!(
            Tokens::from_secret("device-credential").unwrap_err().code,
            SERVER_SIGNED_OUT
        );
    }

    #[tokio::test]
    async fn the_listener_answers_the_browser_and_gives_the_code() {
        let (listener, redirect) = listen().await.unwrap();
        let port: u16 = redirect
            .trim_start_matches("http://127.0.0.1:")
            .trim_end_matches(CALLBACK_PATH)
            .parse()
            .unwrap();
        let waiting =
            tokio::spawn(
                async move { wait_for_code(listener, "s1", Duration::from_secs(5)).await },
            );
        let get = |target: &'static str| async move {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        };
        assert!(get("/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(
            get("/callback?code=c0de&state=s1")
                .await
                .contains("Signed in")
        );
        assert_eq!(waiting.await.unwrap().unwrap(), "c0de");
    }
}

/// The whole sign-in against a real Kodel Server, with the person's browser played by its API (the server's own
/// consent endpoint, approved with a session of a test user). Run by hand against a throwaway server:
/// `KODEL_TEST_SERVER=http://127.0.0.1:3917 KODEL_TEST_SERVER_SESSION=<session JWT> cargo test -- --ignored live_server`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::node::remotes::Remotes;
    use crate::secrets::Secrets;

    async fn approve_as_browser(address: &Address, url: &str, session: &str) {
        let parsed = reqwest::Url::parse(url).unwrap();
        let params: serde_json::Map<String, serde_json::Value> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), serde_json::Value::String(v.into_owned())))
            .collect();
        let answer = http()
            .unwrap()
            .post(address.url("/api/mcp-oauth/authorize/approve"))
            .header(AUTHORIZATION, format!("Bearer {session}"))
            .header(CONTENT_TYPE, "application/json")
            .body(serde_json::Value::Object(params).to_string())
            .send()
            .await
            .unwrap();
        let body: serde_json::Value = answer.json_text().await;
        let redirect = body["redirect"]
            .as_str()
            .expect("the server answers a redirect")
            .to_owned();
        // The browser lands on the loopback redirect.
        http().unwrap().get(redirect).send().await.unwrap();
    }

    trait JsonText {
        async fn json_text(self) -> serde_json::Value;
    }
    impl JsonText for reqwest::Response {
        async fn json_text(self) -> serde_json::Value {
            serde_json::from_str(&self.text().await.unwrap()).unwrap()
        }
    }

    #[tokio::test]
    #[ignore = "needs a running Kodel Server and a session of a test user"]
    async fn live_server_sign_in_renew_and_sign_out() {
        let (Ok(server), Ok(session)) = (
            std::env::var("KODEL_TEST_SERVER"),
            std::env::var("KODEL_TEST_SERVER_SESSION"),
        ) else {
            panic!("set KODEL_TEST_SERVER and KODEL_TEST_SERVER_SESSION");
        };
        let address = Address::parse(&server).unwrap();
        let endpoints = discover(&address).await.unwrap();
        let (listener, redirect) = listen().await.unwrap();
        let client_id = register(&address, &endpoints, &redirect).await.unwrap();
        let (verifier, challenge) = pkce().unwrap();
        let state = state().unwrap();
        let url = authorize_url(
            &address, &endpoints, &client_id, &redirect, &challenge, &state,
        )
        .unwrap();
        let waiting =
            tokio::spawn(
                async move { wait_for_code(listener, &state, Duration::from_secs(20)).await },
            );
        approve_as_browser(&address, &url, &session).await;
        let code = waiting.await.unwrap().unwrap();
        let tokens = exchange(
            &address,
            &endpoints.token,
            &client_id,
            &redirect,
            &code,
            &verifier,
        )
        .await
        .unwrap();
        let info = whoami(&address, &tokens.access).await.unwrap();
        eprintln!(
            "signed in to {:?}; secret is {} bytes",
            info.org,
            tokens.to_secret().len()
        );
        let place = ServerPlace {
            client_id,
            token_endpoint: endpoints.token,
            revocation_endpoint: endpoints.revocation,
            org: info.org,
        };
        let remotes = Remotes::in_memory(Secrets::memory());
        let node = remotes
            .add_server(&address, None, place.clone(), tokens.clone())
            .await
            .unwrap();
        assert_eq!(remotes.credential(&node.id).await.unwrap().1, tokens.access);
        // A 401 renews: a new pair, rotated.
        // (The access token is a JWT of the same second: it may be the same text; the refresh token is new.)
        let (_, renewed) = remotes.renew(&node.id).await.unwrap().unwrap();
        let (_, _, refresh_now) = remotes.sign_out_of(&node.id).await.unwrap();
        assert_ne!(refresh_now, tokens.refresh, "the refresh token rotated");
        let projects = http()
            .unwrap()
            .get(address.url("/v1/projects"))
            .header(AUTHORIZATION, format!("Bearer {renewed}"))
            .send()
            .await
            .unwrap();
        assert_eq!(projects.status().as_u16(), 200);
        // The old refresh token is dead.
        assert_eq!(
            refresh(&address, &place, &tokens.refresh)
                .await
                .unwrap_err()
                .code,
            SERVER_SIGNED_OUT
        );
        // Sign-out revokes the sign-in there: the refresh token no longer renews.
        revoke(&address, &place, &refresh_now).await.unwrap();
        assert_eq!(
            refresh(&address, &place, &refresh_now)
                .await
                .unwrap_err()
                .code,
            SERVER_SIGNED_OUT
        );
    }
}
