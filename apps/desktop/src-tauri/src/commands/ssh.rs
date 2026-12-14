//! The commands of the wizard that sets up a node on a server over SSH (`node/ssh.rs`, `docs/desktop.md`, "Installing
//! a node over SSH"): the hosts of `~/.ssh/config`, a probe of a server, trusting its host key, a fix opened in
//! Terminal, and the installation itself. Trusting a key is confirmed by the person in a dialog of the app's own, not
//! in the page: a page that went wrong cannot trust a key alone. The installation is confirmed in the wizard, by its
//! Install button: it changes nothing on the person's machine and reaches only a server they already sign in to.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime, State, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::commands::window_open::{focus, open_in};
use crate::error::{CommandError, DECLINED, SSH_FAILED};
use crate::node::Node;
use crate::node::remote::{self, Address};
use crate::node::ssh::{
    self, Auth, Facts, Fix, Install, InstallLine, Plan, Read, Resolved, SSH, Server,
};

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn failed(message: impl Into<String>) -> CommandError {
    CommandError::new(SSH_FAILED, message)
}

/// The aliases of `~/.ssh/config` (or of the file [`ssh::CONFIG_ENV`] names), for the field's suggestions: only the
/// names of its `Host` lines are read.
#[tauri::command]
pub fn ssh_hosts() -> Vec<String> {
    let config = match ssh::config_args().get(1) {
        Some(file) => std::path::PathBuf::from(file),
        None => home().join(".ssh").join("config"),
    };
    std::fs::read_to_string(config)
        .map(|text| ssh::hosts_of(&text))
        .unwrap_or_default()
}

/// What `ssh -G` resolves for `server`.
async fn resolve(server: &Server) -> Resolved {
    let mut args = vec!["-G".to_owned()];
    args.extend(server.args(&[]));
    match ssh::run(SSH, &args, None, ssh::PROBE_TIMEOUT).await {
        Ok(ran) if ran.ok => ssh::resolved_of(&ran.stdout, &home()),
        _ => Resolved::default(),
    }
}

/// Whether the agent this app sees holds a key (`ssh-add -l`).
async fn agent_has_keys() -> bool {
    matches!(
        ssh::run("/usr/bin/ssh-add", &["-l".to_owned()], None, ssh::PROBE_TIMEOUT).await,
        Ok(ran) if ran.ok
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub server: String,
    pub auth: Auth,
    /// The last words of `ssh`, for a person who wants them.
    pub detail: String,
    /// What the server has, once the app got in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facts: Option<Facts>,
    /// The commands of the fixes, to copy (`ssh_open_terminal` opens them in Terminal on macOS).
    pub fixes: HashMap<&'static str, String>,
    /// The agent the app sees (`SSH_AUTH_SOCK`), which may not be the one of the person's terminal.
    pub agent: String,
    /// Terminal can be opened with a fix (macOS).
    pub terminal: bool,
}

fn last_line(text: &str) -> String {
    text.lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(300)
        .collect()
}

/// Gets in to `server` with the person's keys, and says why not; once in, reads what the server has.
#[tauri::command]
pub async fn ssh_probe(host: String) -> Result<Probe, CommandError> {
    let server = Server::parse(&host)?;
    let resolved = resolve(&server).await;
    let key = resolved.identity_files.iter().find(|p| p.exists()).cloned();
    let fixes = HashMap::from([
        ("keygen", ssh::fix_command(Fix::Keygen, &server, None)),
        ("copyId", ssh::fix_command(Fix::CopyId, &server, None)),
        ("add", ssh::fix_command(Fix::Add, &server, key.as_deref())),
        ("linger", ssh::fix_command(Fix::Linger, &server, None)),
    ]);
    let mut probe = Probe {
        server: server.shown(),
        auth: Auth::Ok,
        detail: String::new(),
        facts: None,
        fixes,
        agent: std::env::var("SSH_AUTH_SOCK").unwrap_or_default(),
        terminal: cfg!(target_os = "macos"),
    };
    let mut args = server.args(&[]);
    args.extend(["sh".to_owned(), "-s".to_owned()]);
    let ran = ssh::run(SSH, &args, Some(ssh::FACTS_SCRIPT), ssh::PROBE_TIMEOUT).await?;
    if ran.ok {
        probe.facts = Some(ssh::facts_of(&ran.stdout));
        return Ok(probe);
    }
    probe.detail = last_line(&ran.stderr);
    probe.auth = match ssh::failure_of(&ran.stderr) {
        Some(auth) => auth,
        None => {
            let mut args = server.args(&["PreferredAuthentications=none"]);
            args.push("true".to_owned());
            let methods = ssh::run(SSH, &args, None, ssh::PROBE_TIMEOUT)
                .await
                .map(|r| ssh::methods_of(&r.stderr))
                .unwrap_or_default();
            ssh::why_denied(&methods, key.is_some(), agent_has_keys().await)
        }
    };
    Ok(probe)
}

/// A folder of the app's own for its passing files (a host key scanned, a fix for Terminal): 0700.
fn private_dir() -> Result<PathBuf, CommandError> {
    let dir = crate::node::ssh_tunnel::base();
    crate::node::ssh_tunnel::private(&dir).map_err(|e| failed(e.message))?;
    Ok(dir)
}

/// Asks the person in a dialog of the app (not of the page). Whether they said yes.
async fn ask<R: Runtime>(app: &AppHandle<R>, title: &str, text: String, yes: &str) -> bool {
    let app = app.clone();
    let (title, yes) = (title.to_owned(), yes.to_owned());
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(text)
            .title(title)
            .buttons(MessageDialogButtons::OkCancelCustom(
                yes,
                "Cancel".to_owned(),
            ))
            .blocking_show()
    })
    .await
    .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trusted {
    /// The fingerprints of the server's keys, as `ssh-keygen -l` prints them.
    pub fingerprint: String,
    pub trusted: bool,
}

/// One `ssh_trust_host` at a time.
static TRUSTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// The scans' own numbers, so two never share a file.
static SCANS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Reads the server's host key as `ssh` itself would (its config, its jumps), into a file of the app's own; shows the
/// person its fingerprint in a dialog; and, on their yes, adds that line to their `known_hosts`, as `ssh` would have.
#[tauri::command]
pub async fn ssh_trust_host<R: Runtime>(
    app: AppHandle<R>,
    host: String,
) -> Result<Trusted, CommandError> {
    let server = Server::parse(&host)?;
    // One trust at a time: a page that asks for two hosts at once never gets the key of one under the other's yes.
    let _one = TRUSTING.lock().await;
    // Only a key `ssh` does not know is offered: a known one needs nothing, and a changed one is never added beside the
    // old (ssh would then take either), whatever the page asked.
    let mut strict = server.args(&["PreferredAuthentications=none"]);
    strict.push("true".to_owned());
    let checked = ssh::run(SSH, &strict, None, ssh::PROBE_TIMEOUT).await?;
    match ssh::failure_of(&checked.stderr) {
        Some(Auth::HostUnknown) => {}
        Some(Auth::HostChanged) => {
            return Err(failed(format!(
                "the host key of {} changed since you last connected: the app does not trust a changed key",
                server.shown()
            )));
        }
        None => {
            return Err(failed(format!(
                "the host key of {} is known already",
                server.shown()
            )));
        }
        Some(_) => {
            return Err(failed(format!(
                "{} did not answer: {}",
                server.shown(),
                last_line(&checked.stderr)
            )));
        }
    }
    let dir = private_dir()?;
    let scanned = dir.join(format!(
        "host-{}-{}.keys",
        std::process::id(),
        SCANS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let _ = std::fs::remove_file(&scanned);
    let file_option = format!("UserKnownHostsFile={}", scanned.display());
    let mut args = server.args(&[
        "StrictHostKeyChecking=accept-new",
        &file_option,
        "GlobalKnownHostsFile=/dev/null",
        "PreferredAuthentications=none",
    ]);
    args.push("true".to_owned());
    let _ = ssh::run(SSH, &args, None, ssh::PROBE_TIMEOUT).await?;
    let lines = std::fs::read_to_string(&scanned).unwrap_or_default();
    if lines.trim().is_empty() {
        return Err(failed(format!(
            "{} did not show a host key",
            server.shown()
        )));
    }
    let printed = ssh::run(
        "/usr/bin/ssh-keygen",
        &[
            "-l".to_owned(),
            "-f".to_owned(),
            scanned.display().to_string(),
        ],
        None,
        ssh::PROBE_TIMEOUT,
    )
    .await?;
    let fingerprint = printed.stdout.trim().to_owned();
    let yes = ask(
        &app,
        "Is this your server?",
        format!(
            "{} is not known on this computer. Its key:\n\n{fingerprint}\n\nCompare it with the server's own \
             (ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub there). Trusted, it is added to your known_hosts, \
             as ssh would.",
            server.shown()
        ),
        "Trust it",
    )
    .await;
    if !yes {
        let _ = std::fs::remove_file(&scanned);
        return Ok(Trusted {
            fingerprint,
            trusted: false,
        });
    }
    // What is added is what the person saw: the file is read again and printed again before it is written anywhere.
    let again = ssh::run(
        "/usr/bin/ssh-keygen",
        &[
            "-l".to_owned(),
            "-f".to_owned(),
            scanned.display().to_string(),
        ],
        None,
        ssh::PROBE_TIMEOUT,
    )
    .await?;
    if again.stdout.trim() != fingerprint {
        let _ = std::fs::remove_file(&scanned);
        return Err(failed(
            "the host key changed while you were asked: nothing was trusted",
        ));
    }
    let resolved = resolve(&server).await;
    if resolved.hash_known_hosts {
        let _ = ssh::run(
            "/usr/bin/ssh-keygen",
            &[
                "-H".to_owned(),
                "-f".to_owned(),
                scanned.display().to_string(),
            ],
            None,
            ssh::PROBE_TIMEOUT,
        )
        .await;
        let _ = std::fs::remove_file(scanned.with_extension("keys.old"));
    }
    let lines = std::fs::read_to_string(&scanned).unwrap_or_default();
    let _ = std::fs::remove_file(&scanned);
    let target = resolved
        .known_hosts
        .first()
        .cloned()
        .unwrap_or_else(|| home().join(".ssh").join("known_hosts"));
    append(&target, &lines)?;
    Ok(Trusted {
        fingerprint,
        trusted: true,
    })
}

fn append(path: &Path, lines: &str) -> Result<(), CommandError> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| failed(format!("cannot make {}: {e}", dir.display())))?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o644);
    }
    let mut file = options
        .open(path)
        .map_err(|e| failed(format!("cannot write {}: {e}", path.display())))?;
    let text = if lines.ends_with('\n') {
        lines.to_owned()
    } else {
        format!("{lines}\n")
    };
    file.write_all(text.as_bytes())
        .map_err(|e| failed(format!("cannot write {}: {e}", path.display())))
}

/// Opens Terminal with one of the three fixes for `host` (macOS): a `.command` file of the app's own, written from a
/// constant and the checked server, never from text of the window.
#[tauri::command]
pub async fn ssh_open_terminal(host: String, fix: Fix) -> Result<(), CommandError> {
    let server = Server::parse(&host)?;
    if !cfg!(target_os = "macos") {
        return Err(failed("Terminal is opened on macOS only: copy the command"));
    }
    let resolved = resolve(&server).await;
    let key = resolved.identity_files.iter().find(|p| p.exists()).cloned();
    let line = ssh::fix_command(fix, &server, key.as_deref());
    let dir = private_dir()?;
    let file = dir.join(format!("kodel-ssh-{}.command", std::process::id()));
    let text = format!(
        "#!/bin/sh\necho {}\n{line}\necho\necho 'Done: go back to Kodel and check again.'\n",
        ssh::quote(&format!("$ {line}"))
    );
    {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.create(true).write(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o700);
        }
        let mut out = options
            .open(&file)
            .map_err(|e| failed(format!("cannot write {}: {e}", file.display())))?;
        out.write_all(text.as_bytes())
            .map_err(|e| failed(format!("cannot write {}: {e}", file.display())))?;
    }
    let ran = ssh::run(
        "/usr/bin/open",
        &[
            "-a".to_owned(),
            "Terminal".to_owned(),
            file.display().to_string(),
        ],
        None,
        ssh::PROBE_TIMEOUT,
    )
    .await?;
    if !ran.ok {
        return Err(failed(format!(
            "Terminal did not open: {}",
            last_line(&ran.stderr)
        )));
    }
    Ok(())
}

/// The installations going on, by window: Cancel stops its `ssh`.
#[derive(Default)]
pub struct Installs {
    running: Mutex<HashMap<String, tokio::task::AbortHandle>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub list: NodesAnswer,
}

/// Installs a node on `host` by `plan`, after the person pressed Install in the wizard. The steps and the log come
/// on `channel`; the node is then kept (paired at its address, or reached through SSH) and opened in this window.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn node_install<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    installs: State<'_, Installs>,
    host: String,
    plan: Plan,
    channel: Channel<InstallLine>,
) -> Result<Installed, CommandError> {
    let server = Server::parse(&host)?;
    let (kodel_spec, channel_name) = ssh::spec_of(
        &app.package_info().version.to_string(),
        cfg!(debug_assertions),
    );
    let (node_version, sha_x64, sha_arm64) = ssh::bundled_node()?;
    let port = plan.port.unwrap_or(4317);
    // Through SSH the node listens only on the server (127.0.0.1) and is not paired; at an address, it listens there
    // and the app pairs with it.
    let address = match plan.transport.as_str() {
        "ssh" => None,
        "address" => {
            let listen = plan
                .listen_host
                .clone()
                .ok_or_else(|| failed("the address the node listens at is missing"))?;
            Some((Address::parse(&format!("http://{listen}:{port}"))?, listen))
        }
        other => return Err(failed(format!("no way to reach a node called {other:?}"))),
    };
    // A debug build (`tauri dev`) installs the kodel of its own checkout: npm has no release of the code it was built
    // from. That node does not update itself from a channel, which would put a release in its place.
    let from_checkout = cfg!(debug_assertions);
    let install = Install {
        kodel_spec,
        from_checkout,
        channel: (plan.self_update && !from_checkout).then_some(channel_name),
        listen_host: address.as_ref().map(|(_, listen)| listen.clone()),
        port,
        sudo: plan.sudo,
        node_version,
        sha_x64,
        sha_arm64,
    };
    let script = install.script()?;
    let window = webview.label().to_owned();
    let mut args = server.args(&[]);
    args.extend(["sh".to_owned(), "-s".to_owned()]);
    // The send of the checkout is in the task too, so Stop ends it as it ends the installer.
    let sent_to = server.clone();
    let task = tokio::spawn(async move {
        if from_checkout {
            send_checkout(&sent_to, &channel).await?;
        }
        run_installer(args, script, channel).await
    });
    installs
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window.clone(), task.abort_handle());
    let outcome = task.await;
    installs
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&window);
    let done = match outcome {
        Ok(result) => result?,
        Err(_) => return Err(CommandError::new(DECLINED, "the installation was stopped")),
    };
    let added = match address {
        Some((address, _)) => {
            let code = done
                .code
                .ok_or_else(|| failed("the node issued no pairing code"))?;
            let paired = remote::pair(
                &address,
                &code,
                &crate::commands::node_pair::default_device_name(),
                crate::commands::node_pair::PAIR_TIMEOUT,
            )
            .await?;
            node.remotes()
                .add(&address, Some(&server.host), paired)
                .await?
        }
        None => {
            let socket = done
                .socket
                .filter(|s| crate::node::ssh_tunnel::remote_socket_ok(s))
                .ok_or_else(|| failed("the node did not name a plain path of its socket"))?;
            node.remotes()
                .add_ssh(&server.shown(), &socket, Some(&server.host))?
        }
    };
    crate::commands::nodes_list::settle(&node).await;
    match node.windows().holder(&added.id, node.remotes()) {
        Some(holder) if holder != window => focus(&app, &holder),
        _ => open_in(&app, &node, &window, &added.id)?,
    }
    crate::node::watch::nodes_changed(&app);
    Ok(Installed {
        list: answer(&node, &window),
    })
}

/// What the installer said besides its lines: the pairing code and the node's socket on the server.
struct Done {
    code: Option<String>,
    socket: Option<String>,
}

/// Runs the installer on the server and hands its lines to the window.
/// Packs `packages/cli` of the checkout this debug build was built from (`npm pack`, of its `dist`, which `bun run
/// build` makes) and sends it to the server, where the installer finds it (`ssh::CHECKOUT_PACKAGE`).
async fn send_checkout(
    server: &Server,
    channel: &Channel<InstallLine>,
) -> Result<(), CommandError> {
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/cli");
    if !cli.join("dist/kodel.js").is_file() {
        return Err(failed(format!(
            "this debug build installs the kodel of its checkout, which is not built: run `bun run build` in {}",
            cli.display()
        )));
    }
    let log = |line: String| {
        let _ = channel.send(InstallLine::Log { line });
    };
    log(format!(
        "packing the kodel of this checkout ({})",
        cli.display()
    ));
    let out_dir = private_dir()?.join("checkout");
    let _ = std::fs::remove_dir_all(&out_dir);
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| failed(format!("cannot make {}: {e}", out_dir.display())))?;
    let packed = tokio::process::Command::new("npm")
        .args(["pack", "--loglevel=error", "--pack-destination"])
        .arg(&out_dir)
        .current_dir(&cli)
        .output()
        .await
        .map_err(|e| failed(format!("could not run npm pack: {e}")))?;
    if !packed.status.success() {
        return Err(failed(format!(
            "npm pack failed: {}",
            String::from_utf8_lossy(&packed.stderr).trim()
        )));
    }
    let name = String::from_utf8_lossy(&packed.stdout).trim().to_owned();
    let file = out_dir.join(name.lines().last().unwrap_or_default());
    let bytes =
        std::fs::read(&file).map_err(|e| failed(format!("cannot read {}: {e}", file.display())))?;
    log(format!(
        "sending {} ({} KB) to the server",
        file.file_name().unwrap_or_default().to_string_lossy(),
        bytes.len() / 1024
    ));
    let mut args = server.args(&[]);
    args.push(format!(
        "umask 077 && mkdir -p \"$HOME/.kodel-npm\" && cat > \"$HOME/{}\"",
        ssh::CHECKOUT_PACKAGE
    ));
    let mut child = tokio::process::Command::new(SSH)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| failed(format!("could not run ssh: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&bytes)
            .await
            .map_err(|e| failed(format!("could not send the package: {e}")))?;
    }
    let done = child
        .wait_with_output()
        .await
        .map_err(|e| failed(format!("ssh: {e}")))?;
    let _ = std::fs::remove_dir_all(&out_dir);
    if !done.status.success() {
        return Err(failed(format!(
            "could not send the package: {}",
            String::from_utf8_lossy(&done.stderr).trim()
        )));
    }
    Ok(())
}

async fn run_installer(
    args: Vec<String>,
    script: String,
    channel: Channel<InstallLine>,
) -> Result<Done, CommandError> {
    let mut child = tokio::process::Command::new(SSH)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| failed(format!("could not run ssh: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(script.as_bytes())
            .await
            .map_err(|e| failed(format!("could not send the installer: {e}")))?;
    }
    let stderr = child.stderr.take();
    let log = channel.clone();
    let errors = tokio::spawn(async move {
        let Some(stderr) = stderr else {
            return;
        };
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Read::Line(line) = ssh::read_line(&line) {
                let _ = log.send(line);
            }
        }
    });
    let mut code = None;
    let mut socket = None;
    let mut failed_step = None;
    if let Some(stdout) = child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match ssh::read_line(&line) {
                Read::Code(c) => code = Some(c),
                Read::Socket(s) => socket = Some(s),
                Read::Line(line) => {
                    if let InstallLine::Step { state, text, .. } = &line
                        && state == "fail"
                    {
                        failed_step = Some(text.clone());
                    }
                    let _ = channel.send(line);
                }
            }
        }
    }
    let status = child
        .wait()
        .await
        .map_err(|e| failed(format!("ssh failed: {e}")))?;
    let _ = errors.await;
    if let Some(why) = failed_step {
        return Err(failed(why));
    }
    if !status.success() {
        return Err(failed("the installer ended with an error: see its log"));
    }
    Ok(Done { code, socket })
}

/// Stops the installation of this window: its `ssh` ends, and what was done on the server stays.
#[tauri::command]
pub fn node_install_cancel<R: Runtime>(webview: Webview<R>, installs: State<'_, Installs>) {
    if let Some(task) = installs
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(webview.label())
    {
        task.abort();
    }
}
