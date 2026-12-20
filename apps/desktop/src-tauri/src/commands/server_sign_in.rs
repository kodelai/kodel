//! `server_sign_in`: adds a Kodel Server, or signs in to one again. Rust reads the server's OAuth metadata, registers
//! the app with a redirect to a loopback port of this machine, opens the server's sign-in page in the person's
//! browser and waits for it to come back with a code; then it exchanges the code (PKCE) for the tokens, checks that
//! the server speaks this API, keeps the tokens in the keychain and the server in the list, and opens it.
//! `server_sign_in_cancel` stops the sign-in of the window that asks. The tokens never reach the window.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Runtime, State, Webview};

use crate::commands::node_forget::end_connections;
use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::commands::window_open::{focus, open_in};
use crate::error::{CommandError, DECLINED};
use crate::node::Node;
use crate::node::remote::Address;
use crate::node::server::{self, ServerPlace};
use crate::node::tunnel::Tunnels;
use crate::node::voice::Voices;

/// The sign-ins under way, one per window.
#[derive(Default)]
pub struct SignIns {
    running: Mutex<HashMap<String, tokio::task::AbortHandle>>,
}

impl SignIns {
    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<String, tokio::task::AbortHandle>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The sign-in itself, from the address to the tokens and what the server says of itself.
async fn sign_in(address: Address) -> Result<(ServerPlace, server::Tokens), CommandError> {
    let endpoints = server::discover(&address).await?;
    let (listener, redirect) = server::listen().await?;
    let client_id = server::register(&address, &endpoints, &redirect).await?;
    let (verifier, challenge) = server::pkce()?;
    let state = server::state()?;
    let url = server::authorize_url(
        &address, &endpoints, &client_id, &redirect, &challenge, &state,
    )?;
    crate::commands::open_external::open_external(url).await?;
    let code = server::wait_for_code(listener, &state, server::BROWSER_TIMEOUT).await?;
    let tokens = server::exchange(
        &address,
        &endpoints.token,
        &client_id,
        &redirect,
        &code,
        &verifier,
    )
    .await?;
    let info = server::whoami(&address, &tokens.access).await?;
    Ok((
        ServerPlace {
            client_id,
            token_endpoint: endpoints.token,
            revocation_endpoint: endpoints.revocation,
            org: info.org,
        },
        tokens,
    ))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn server_sign_in<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    tunnels: State<'_, Tunnels>,
    voices: State<'_, Voices>,
    sign_ins: State<'_, SignIns>,
    address: String,
    name: Option<String>,
) -> Result<NodesAnswer, CommandError> {
    let address = Address::parse(&address)?;
    let window = webview.label().to_owned();
    let task = tokio::spawn(sign_in(address.clone()));
    if let Some(before) = sign_ins
        .running()
        .insert(window.clone(), task.abort_handle())
    {
        before.abort();
    }
    let outcome = task.await;
    sign_ins.running().remove(&window);
    let (place, tokens) = match outcome {
        Ok(result) => result?,
        Err(_) => return Err(CommandError::new(DECLINED, "the sign-in was stopped")),
    };
    let added = node
        .remotes()
        .add_server(&address, name.as_deref(), place, tokens)
        .await?;
    // Signed in again: what is open to it still carries the tokens of the sign-in before.
    end_connections(&node, &tunnels, &voices, &added.id, &added.address);
    crate::commands::nodes_list::settle(&node).await;
    match node.windows().holder(&added.id, node.remotes()) {
        Some(holder) if holder != window => focus(&app, &holder),
        _ => open_in(&app, &node, &window, &added.id)?,
    }
    crate::node::watch::nodes_changed(&app);
    Ok(answer(&node, &window))
}

/// Stops the sign-in of this window; the browser's page, if the person goes on there, then lands on no listener.
#[tauri::command]
pub fn server_sign_in_cancel<R: Runtime>(webview: Webview<R>, sign_ins: State<'_, SignIns>) {
    if let Some(task) = sign_ins.running().remove(webview.label()) {
        task.abort();
    }
}
