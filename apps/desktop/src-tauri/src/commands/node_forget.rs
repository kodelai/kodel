//! `node_forget`: takes a remote node out of the app, and its credential out of the keychain; of a Kodel Server it
//! also ends the sign-in there (the refresh token is revoked). The app's device stays
//! paired on that node until a person there runs `kodel web revoke <device>` (the answer names it). This machine's
//! node cannot be forgotten.

use tauri::{AppHandle, Runtime, State, Webview};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::{CommandError, NODE_UNKNOWN};
use crate::node::Node;
use crate::node::remotes::LOCAL_ID;
use crate::node::tunnel::Tunnels;
use crate::node::voice::Voices;

/// Ends what the window holds open to the remote node `id` at `origin`: its tunnels, voices and streams. They carry
/// the credential the node had until now, which is gone (forgotten) or replaced (paired again).
pub fn end_connections(node: &Node, tunnels: &Tunnels, voices: &Voices, id: &str, origin: &str) {
    tunnels.close_for(origin);
    // A node reached through SSH has its tunnels known by its id (`Tunnels::open_socket`).
    tunnels.close_for(id);
    voices.close_for(id);
    node.streams().close_for(id);
}

#[tauri::command]
pub async fn node_forget<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    tunnels: State<'_, Tunnels>,
    voices: State<'_, Voices>,
    id: String,
) -> Result<NodesAnswer, CommandError> {
    if id == LOCAL_ID {
        return Err(CommandError::new(
            NODE_UNKNOWN,
            "this machine's node is not one the app forgets",
        ));
    }
    let main_showed_it = node
        .windows()
        .node_of(crate::node::windows::MAIN, node.remotes())
        .as_deref()
        == Some(id.as_str());
    // Signing out of a server ends the sign-in there too, as far as the server answers; its tokens are forgotten here
    // in any case.
    if let Some((address, place, refresh)) = node.remotes().sign_out_of(&id).await
        && let Err(e) = crate::node::server::revoke(&address, &place, &refresh).await
    {
        eprintln!("kodel-desktop: {}", e.message);
    }
    let forgotten = node.remotes().forget(&id).await?;
    end_connections(&node, &tunnels, &voices, &forgotten.id, &forgotten.address);
    node.ssh_tunnels().stop(&id).await;
    // The windows that showed it ask which node to open; the main window opens this machine's. One node shows in one
    // window: another window that showed this machine's node asks then too.
    let mut asking = node.windows().drop_node(&id);
    if main_showed_it {
        asking.extend(node.windows().drop_node(LOCAL_ID));
    }
    for label in asking {
        crate::commands::window_open::retitle(&app, &node, &label);
    }
    crate::commands::window_open::retitle(&app, &node, crate::node::windows::MAIN);
    if let Err(e) = node.windows().save(node.remotes()) {
        eprintln!("kodel-desktop: {}", e.message);
    }
    crate::node::watch::nodes_changed(&app);
    Ok(answer(&node, webview.label()))
}
