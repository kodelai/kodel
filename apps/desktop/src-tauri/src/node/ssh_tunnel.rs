//! A node on a server reached through SSH (`docs/desktop.md`, "A node reached through SSH"): the app keeps `ssh -N`
//! running with an OpenSSH forward of a unix socket of this machine to the node's socket on the server, and talks to
//! that socket as it talks to this machine's node (HTTP over a unix socket, the same allow-list). Nothing listens on a
//! network on the server, nothing is paired, and the way in is the person's SSH key.
//!
//! The socket here is `<temp>/kodel-desktop-<uid>/s/<8 hex of the node's id>/node.sock`: short (a unix socket's path
//! holds at most 104 bytes on macOS), in folders of 0700, and named `node.sock`, which the deny rules of the agents
//! refuse (`*node.sock*`). It signs in whoever opens it as the person on the server, like the node's own socket: an
//! accepted risk (`docs/daemon.md`, "Accepted risks").

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};

use crate::error::{CommandError, NODE_REQUEST_INVALID, NODE_UNREACHABLE};
use crate::node::ssh::{BASE_OPTIONS, SSH, Server};

/// How long the forward may take to answer.
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// The longest path of a unix socket the app makes (macOS holds 104 bytes, with the terminating zero).
pub const MAX_SOCKET_PATH: usize = 100;

/// The node's socket on the server, as `kodel daemon status --json` named it: an absolute path, with nothing `ssh`
/// would read as a separator (`:`) or expand (`%`, `$`, `~`), and no control character.
pub fn remote_socket_ok(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 200
        && !path.contains("..")
        && path
            .chars()
            .all(|c| !c.is_control() && !matches!(c, ':' | '%' | '$' | '~' | ' ' | '\'' | '"'))
}

/// A short, stable name for node `id`.
fn short(id: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for b in id.bytes() {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

/// Makes `dir` a folder of this user's only (0700), or refuses one that is not: a link, another user's, or a file. In
/// a temp folder shared with other users (Linux's `/tmp`), someone else may have made the path first.
pub fn private(dir: &Path) -> Result<(), CommandError> {
    let refuse = |why: String| CommandError::new(NODE_UNREACHABLE, why);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        // Each level is made by this user with 0700, and none is followed through a link.
        let mut at = PathBuf::new();
        for part in dir.components() {
            at.push(part);
            match std::fs::symlink_metadata(&at) {
                Ok(_) => {}
                Err(_) => {
                    std::fs::DirBuilder::new()
                        .mode(0o700)
                        .create(&at)
                        .or_else(|e| {
                            if e.kind() == std::io::ErrorKind::AlreadyExists {
                                Ok(())
                            } else {
                                Err(e)
                            }
                        })
                        .map_err(|e| refuse(format!("cannot make {}: {e}", at.display())))?;
                }
            }
        }
        let meta = std::fs::symlink_metadata(dir)
            .map_err(|e| refuse(format!("cannot read {}: {e}", dir.display())))?;
        // SAFETY: getuid has no preconditions.
        let me = unsafe { libc::getuid() };
        if !meta.file_type().is_dir() || meta.uid() != me {
            return Err(refuse(format!(
                "{} is not a folder of this user's own: the app does not use it",
                dir.display()
            )));
        }
        if meta.mode() & 0o077 != 0 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| refuse(format!("cannot keep {} private: {e}", dir.display())))?;
        }
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)
        .map_err(|e| refuse(format!("cannot make {}: {e}", dir.display())))?;
    Ok(())
}

/// Where the forward of node `id` listens on this machine.
pub fn local_socket(base: &Path, id: &str) -> Result<PathBuf, CommandError> {
    let path = base.join("s").join(short(id)).join("node.sock");
    if path.as_os_str().len() > MAX_SOCKET_PATH {
        return Err(CommandError::new(
            NODE_UNREACHABLE,
            format!("the path of the SSH socket is too long: {}", path.display()),
        ));
    }
    Ok(path)
}

/// The folder of the app's own sockets: `<temp>/kodel-desktop-<uid>`.
pub fn base() -> PathBuf {
    #[cfg(unix)]
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let uid = 0;
    std::env::temp_dir().join(format!("kodel-desktop-{uid}"))
}

/// The arguments of the `ssh` that keeps the forward: no command, the forward fails the whole `ssh` when it cannot be
/// made, the server asked every 15 s, and the base options of every call but `ClearAllForwardings` (which would clear
/// this very forward).
pub fn tunnel_args(server: &Server, local: &Path, remote: &str) -> Vec<String> {
    let mut args = vec!["-N".to_owned()];
    args.extend(crate::node::ssh::config_args());
    for option in [
        "ExitOnForwardFailure=yes",
        "StreamLocalBindUnlink=yes",
        "ServerAliveInterval=15",
        "ServerAliveCountMax=3",
    ]
    .iter()
    .chain(
        BASE_OPTIONS
            .iter()
            .filter(|o| !o.starts_with("ClearAllForwardings")),
    ) {
        args.push("-o".to_owned());
        args.push((*option).to_owned());
    }
    args.push("-L".to_owned());
    args.push(format!("{}:{remote}", local.display()));
    if let Some(port) = server.port {
        args.push("-p".to_owned());
        args.push(port.to_string());
    }
    if let Some(user) = &server.user {
        args.push("-l".to_owned());
        args.push(user.clone());
    }
    args.push("--".to_owned());
    args.push(server.host.clone());
    args
}

struct Open {
    child: Child,
    socket: PathBuf,
}

/// The forwards the app keeps, by node; one start at a time for each node, so a server that does not answer holds up
/// only its own node.
#[derive(Default)]
pub struct SshTunnels {
    #[allow(clippy::type_complexity)]
    open: std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<Option<Open>>>>>,
}

impl SshTunnels {
    /// The socket of this machine that leads to node `id` on `server`, opening the forward when it is not running.
    pub async fn socket(
        &self,
        id: &str,
        server: &Server,
        remote: &str,
    ) -> Result<PathBuf, CommandError> {
        if !remote_socket_ok(remote) {
            return Err(CommandError::new(
                NODE_REQUEST_INVALID,
                "the node's socket on the server is not a plain absolute path",
            ));
        }
        let slot = self
            .open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.to_owned())
            .or_default()
            .clone();
        let mut open = slot.lock().await;
        if let Some(running) = open.as_mut() {
            if matches!(running.child.try_wait(), Ok(None)) {
                return Ok(running.socket.clone());
            }
            *open = None;
        }
        let base = base();
        private(&base)?;
        let socket = local_socket(&base, id)?;
        if let Some(dir) = socket.parent() {
            private(dir)?;
        }
        let _ = std::fs::remove_file(&socket);
        let mut child = Command::new(SSH)
            .args(tunnel_args(server, &socket, remote))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| CommandError::new(NODE_UNREACHABLE, format!("could not run ssh: {e}")))?;
        let deadline = tokio::time::Instant::now() + OPEN_TIMEOUT;
        loop {
            if let Ok(Some(_)) = child.try_wait() {
                let mut stderr = String::new();
                if let Some(mut err) = child.stderr.take() {
                    use tokio::io::AsyncReadExt;
                    let _ = err.read_to_string(&mut stderr).await;
                }
                return Err(CommandError::new(NODE_UNREACHABLE, describe(&stderr)));
            }
            #[cfg(unix)]
            if tokio::net::UnixStream::connect(&socket).await.is_ok() {
                break;
            }
            if tokio::time::Instant::now() > deadline {
                return Err(CommandError::new(
                    NODE_UNREACHABLE,
                    "SSH: the forward to the node did not come up in time (does the server allow it: AllowStreamLocalForwarding?)",
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        *open = Some(Open {
            child,
            socket: socket.clone(),
        });
        Ok(socket)
    }

    /// Stops the forward of node `id` and removes its socket (the node is forgotten).
    pub async fn stop(&self, id: &str) {
        let slot = self
            .open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        if let Some(slot) = slot
            && let Some(mut running) = slot.lock().await.take()
        {
            let _ = running.child.kill().await;
            let _ = std::fs::remove_file(&running.socket);
        }
    }

    /// Stops every forward at once (the app quits, which drops nothing it manages): each `ssh` is told to end and its
    /// socket removed. A forward still starting is left to its `ssh`, which ends with its parent's connection.
    pub fn stop_all(&self) {
        let slots: Vec<_> = self
            .open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, slot)| slot)
            .collect();
        for slot in slots {
            if let Ok(mut open) = slot.try_lock()
                && let Some(mut running) = open.take()
            {
                let _ = running.child.start_kill();
                let _ = std::fs::remove_file(&running.socket);
            }
        }
    }
}

/// What a failed `ssh` says, in the person's words.
pub fn describe(stderr: &str) -> String {
    let reason = if stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        "the server's host key has changed: check it before you go on".to_owned()
    } else if stderr.contains("Host key verification failed") {
        "the server's host key is not known here".to_owned()
    } else if stderr.contains("Permission denied") {
        "the server refused your key".to_owned()
    } else if stderr.contains("forwarding") || stderr.contains("administratively prohibited") {
        "the server does not allow forwarding a socket (AllowStreamLocalForwarding)".to_owned()
    } else {
        stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("the server does not answer")
            .chars()
            .filter(|c| !c.is_control())
            .take(200)
            .collect()
    };
    format!("SSH: {reason}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tasknshz_the_servers_socket_is_a_plain_absolute_path() {
        assert!(remote_socket_ok("/home/deploy/.kodel/run/node.sock"));
        for bad in [
            "~/.kodel/run/node.sock",
            "relative/node.sock",
            "/a:b",
            "/a%h",
            "/$HOME/x",
            "/a/../b",
            "/a b",
            "/a\nb",
        ] {
            assert!(!remote_socket_ok(bad), "{bad:?}");
        }
    }

    #[test]
    fn tasknshz_the_local_socket_is_short_private_and_named_node_sock() {
        let path = local_socket(
            Path::new("/var/folders/ab/T/kodel-desktop-501"),
            "kodel-box",
        )
        .unwrap();
        assert!(path.ends_with("node.sock"));
        assert!(path.as_os_str().len() <= MAX_SOCKET_PATH);
        assert_eq!(
            local_socket(Path::new("/t"), "a").unwrap(),
            local_socket(Path::new("/t"), "a").unwrap()
        );
        assert_ne!(
            local_socket(Path::new("/t"), "a").unwrap(),
            local_socket(Path::new("/t"), "b").unwrap()
        );
        assert!(local_socket(Path::new(&"/x".repeat(60)), "a").is_err());
    }

    #[test]
    fn tasknshz_the_tunnel_keeps_its_forward_and_shares_nothing() {
        let server = Server::parse("deploy@box:2222").unwrap();
        let args = tunnel_args(
            &server,
            Path::new("/t/s/1/node.sock"),
            "/home/d/.kodel/run/node.sock",
        );
        assert_eq!(args[0], "-N");
        for option in [
            "ExitOnForwardFailure=yes",
            "StreamLocalBindUnlink=yes",
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "ControlMaster=no",
            "ControlPath=none",
            "ForwardAgent=no",
        ] {
            assert!(
                args.windows(2).any(|w| w[0] == "-o" && w[1] == option),
                "{option}"
            );
        }
        assert!(!args.iter().any(|a| a.starts_with("ClearAllForwardings")));
        assert!(
            args.windows(2)
                .any(|w| w[0] == "-L" && w[1] == "/t/s/1/node.sock:/home/d/.kodel/run/node.sock")
        );
        let dash = args.iter().position(|a| a == "--").unwrap();
        assert_eq!(&args[dash + 1..], ["box"]);
    }

    #[test]
    fn tasknshz_a_failed_ssh_is_said_in_words() {
        assert!(describe("Permission denied (publickey).").contains("refused your key"));
        assert!(describe("@@@ REMOTE HOST IDENTIFICATION HAS CHANGED! @@@").contains("changed"));
        assert!(
            describe("channel 0: open failed: administratively prohibited")
                .contains("AllowStreamLocalForwarding")
        );
        assert_eq!(describe(""), "SSH: the server does not answer");
    }
}
