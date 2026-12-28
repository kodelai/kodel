//! The paths the window may ask of its node: the `device` routes of the node's route table
//! (`packages/cli/src/web/scope.ts`) and its health check, nothing else. Not the pairing, not the MCP endpoints,
//! not the page's own files. A test reads that table and fails when the two part.

/// How a route answers: a JSON body read whole, a stream of server-sent events read as it comes, or two-way bytes
/// after an upgrade, which Rust opens itself ([`crate::node::tunnel`]) and the window never asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Json,
    Stream,
    Tunnel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub method: &'static str,
    pub path: &'static str,
    pub kind: Kind,
}

const fn json(method: &'static str, path: &'static str) -> Route {
    Route {
        method,
        path,
        kind: Kind::Json,
    }
}

const fn tunnel(path: &'static str) -> Route {
    Route {
        method: "GET",
        path,
        kind: Kind::Tunnel,
    }
}

const fn stream(path: &'static str) -> Route {
    Route {
        method: "GET",
        path,
        kind: Kind::Stream,
    }
}

/// Spelled as the node spells them; `{name}` is one segment.
pub const ROUTES: &[Route] = &[
    json("GET", "/healthz"),
    json("GET", "/v1/node"),
    // Whether the node can work on its own: it only reads, so a remote node answers it too.
    json("GET", "/v1/node/readiness"),
    json("GET", "/v1/projects"),
    // Start/Stop of the queue, of the node or of a project: any paired device, a remote node's too.
    json("POST", "/v1/node/autostart"),
    json("POST", "/v1/projects/{id}/autostart"),
    json("GET", "/v1/inbox"),
    stream("/v1/events"),
    // Another device brought in from the window: a one-time code (TASK-PSBC). `POST /v1/pair` stays out.
    json("POST", "/v1/pair/code"),
    // Adding a project from the window, on this machine's node or a remote one (TASK-PSBC).
    json("POST", "/v1/projects/check"),
    json("POST", "/v1/projects/clone"),
    json("POST", "/v1/projects"),
    // Taking a broken project off the node, from the list of the projects it cannot open.
    json("DELETE", "/v1/projects/{id}"),
    // The node's own settings (the folder clones go into) and its sign-in to GitHub: a person's, like the above.
    json("GET", "/v1/node/settings"),
    json("GET", "/v1/node/github"),
    json("POST", "/v1/node/github/connect"),
    json("POST", "/v1/node/github/disconnect"),
    json("GET", "/v1/node/github/repos"),
    // The node's sandbox, its sign-ins to image registries and the workspace setups (TASK-8K3T): a person's.
    json("GET", "/v1/node/sandbox"),
    json("GET", "/v1/node/registries"),
    json("POST", "/v1/node/registries"),
    json("DELETE", "/v1/node/registries/{host}"),
    json("GET", "/v1/node/engines/{engine}/login"),
    json("POST", "/v1/node/engines/{engine}/login"),
    json("DELETE", "/v1/node/engines/{engine}/login"),
    json("GET", "/v1/projects/{id}/workspace-setups"),
    json("POST", "/v1/projects/{id}/workspace-setups"),
    json("POST", "/v1/projects/{id}/workspace-setups/try"),
    json("GET", "/v1/projects/{id}/workspace-setups/try/{try}"),
    json("DELETE", "/v1/projects/{id}/workspace-setups/try/{try}"),
    json("POST", "/v1/projects/{id}/workspace-setups/{setup}"),
    json("DELETE", "/v1/projects/{id}/workspace-setups/{setup}"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/setup-log"),
    // The node's update of its own kodel, where its person started it with --self-update.
    json("GET", "/v1/node/update"),
    json("POST", "/v1/node/update"),
    // The person's settings of a project, kept by the node.
    json("GET", "/v1/projects/{id}/settings"),
    json("POST", "/v1/projects/{id}/task-sources"),
    json("POST", "/v1/projects/{id}/serve-start"),
    // The plugins of a project (TASK-PC62): added, set up and turned on from the window.
    json("GET", "/v1/projects/{id}/plugins"),
    json("POST", "/v1/projects/{id}/plugins"),
    json("DELETE", "/v1/projects/{id}/plugins/{plugin}"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/update"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/options"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/trust"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/untrust"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/permissions"),
    json("GET", "/v1/projects/{id}/plugins/{plugin}/auth"),
    json("POST", "/v1/projects/{id}/plugins/{plugin}/secrets"),
    json(
        "DELETE",
        "/v1/projects/{id}/plugins/{plugin}/secrets/{field}",
    ),
    json(
        "POST",
        "/v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/start",
    ),
    json(
        "POST",
        "/v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/sign-out",
    ),
    json(
        "POST",
        "/v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/client",
    ),
    // The node's MCP connectors (TASK-YX58): its catalog, approvals, secrets, a project's grants.
    json("GET", "/v1/node/connectors"),
    json("POST", "/v1/node/connectors"),
    json("DELETE", "/v1/node/connectors/{connector}"),
    json("POST", "/v1/node/connectors/{connector}/probe"),
    json("POST", "/v1/node/connectors/{connector}/approve"),
    json("POST", "/v1/node/connectors/{connector}/unapprove"),
    json("POST", "/v1/node/connectors/{connector}/manager"),
    json("DELETE", "/v1/node/connectors/{connector}/manager"),
    // The node's MCP access: its switch and the tokens of MCP clients, made, changed and revoked from the window.
    json("GET", "/v1/node/mcp-access"),
    json("POST", "/v1/node/mcp-tokens"),
    json("POST", "/v1/node/mcp-tokens/{token}"),
    json("DELETE", "/v1/node/mcp-tokens/{token}"),
    // Usage data: the state, a window's events on their way to kodel's receiver, a deletion.
    json("GET", "/v1/telemetry"),
    json("POST", "/v1/telemetry/events"),
    json("POST", "/v1/telemetry/delete"),
    json("GET", "/v1/settings"),
    json("POST", "/v1/settings"),
    json("GET", "/v1/settings/proposals"),
    json("GET", "/v1/settings/proposals/{proposal}"),
    json("POST", "/v1/settings/proposals/{proposal}/accept"),
    json("POST", "/v1/settings/proposals/{proposal}/discard"),
    json("GET", "/v1/node/catalog"),
    json("GET", "/v1/node/catalog/{plugin}"),
    json("GET", "/v1/node/catalog/{plugin}/text"),
    json("GET", "/v1/node/catalog-assets/{sha256}"),
    json("POST", "/v1/node/catalog/{plugin}/install"),
    json("GET", "/v1/node/plugins/installed"),
    json("POST", "/v1/node/plugins/installed"),
    json("GET", "/v1/node/plugins/installed/{plugin}"),
    json("DELETE", "/v1/node/plugins/installed/{plugin}"),
    json("POST", "/v1/node/plugins/installed/{plugin}/trust"),
    json("POST", "/v1/node/plugins/installed/{plugin}/untrust"),
    json("POST", "/v1/node/plugins/installed/{plugin}/permissions"),
    json("POST", "/v1/node/plugins/installed/{plugin}/options"),
    json("GET", "/v1/node/plugins/installed/{plugin}/sidecar"),
    json("POST", "/v1/node/plugins/installed/{plugin}/sidecar"),
    json("POST", "/v1/node/plugins/installed/{plugin}/sidecar/cancel"),
    json("POST", "/v1/node/plugins/installed/{plugin}/update"),
    json(
        "POST",
        "/v1/node/plugins/installed/{plugin}/projects/{project}",
    ),
    json(
        "DELETE",
        "/v1/node/plugins/installed/{plugin}/projects/{project}",
    ),
    // Feedback to the kodel developers (docs/feedback.md).
    json("GET", "/v1/node/feedback"),
    json("POST", "/v1/node/feedback"),
    json("DELETE", "/v1/node/feedback/drafts/{draft}"),
    json("GET", "/v1/node/feedback/{request}"),
    json("DELETE", "/v1/node/feedback/{request}"),
    json("POST", "/v1/node/feedback/{request}/messages"),
    json("POST", "/v1/node/feedback/{request}/files"),
    json("GET", "/v1/node/plugins/proposals"),
    json("DELETE", "/v1/node/plugins/proposals/{proposal}"),
    json("GET", "/v1/node/plugins/dev"),
    json("POST", "/v1/node/plugins/dev"),
    json("GET", "/v1/node/plugins/dev/{plugin}"),
    json("POST", "/v1/node/plugins/dev/{plugin}/accept"),
    json("GET", "/v1/node/plugins/dev/{plugin}/versions"),
    json("POST", "/v1/node/plugins/dev/{plugin}/restore"),
    json("GET", "/v1/node/plugins/dev/{plugin}/sessions"),
    json("POST", "/v1/node/plugins/dev/{plugin}/sessions"),
    json("GET", "/v1/node/plugins/dev/{plugin}/sessions/{session}"),
    stream("/v1/node/plugins/dev/{plugin}/sessions/{session}/events"),
    json(
        "POST",
        "/v1/node/plugins/dev/{plugin}/sessions/{session}/send",
    ),
    json(
        "POST",
        "/v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt",
    ),
    json(
        "POST",
        "/v1/node/plugins/dev/{plugin}/sessions/{session}/stop",
    ),
    json("GET", "/v1/node/secrets"),
    json("POST", "/v1/node/secrets"),
    json("DELETE", "/v1/node/secrets/{name}"),
    json("GET", "/v1/projects/{id}/connectors"),
    json("POST", "/v1/projects/{id}/connectors/{connector}/grant"),
    json("DELETE", "/v1/projects/{id}/connectors/{connector}/grant"),
    // What `kodel plugin doctor` says (the board's banner), and the policies of a task source, which the node keeps
    // outside a plugin's trust and only a person changes.
    json("GET", "/v1/projects/{id}/plugins/doctor"),
    json("POST", "/v1/projects/{id}/sources/{source}/policies"),
    // The selection of a task source (TASK-NXKZ): what its form asks for, and the person's change of it.
    json("POST", "/v1/projects/{id}/source-query/fields"),
    json("POST", "/v1/projects/{id}/source-query/values"),
    json("POST", "/v1/projects/{id}/source-query/count"),
    json("POST", "/v1/projects/{id}/sources/{source}/selection"),
    // The secrets of a project (TASK-PSBC): set and removed from the window, never read back.
    json("GET", "/v1/projects/{id}/secrets"),
    json("POST", "/v1/projects/{id}/secrets"),
    json("DELETE", "/v1/projects/{id}/secrets/{name}"),
    // The project's pipelines (`docs/pipelines.md`): read, checked by the engine, saved by the person; the agent's
    // proposals accepted or dropped by the person.
    json("GET", "/v1/projects/{id}/pipelines"),
    json("POST", "/v1/projects/{id}/pipelines"),
    json("POST", "/v1/projects/{id}/pipelines/check"),
    json("GET", "/v1/projects/{id}/pipelines/{name}"),
    json("GET", "/v1/projects/{id}/pipelines/{name}/versions/{n}"),
    json("GET", "/v1/projects/{id}/proposals/{name}"),
    json("POST", "/v1/projects/{id}/proposals/{name}/accept"),
    json("POST", "/v1/projects/{id}/proposals/{name}/discard"),
    json("GET", "/v1/projects/{id}/me"),
    json("GET", "/v1/projects/{id}/runs"),
    json("GET", "/v1/projects/{id}/runs/{run}"),
    json("GET", "/v1/projects/{id}/runs/{run}/diff"),
    json("GET", "/v1/projects/{id}/runs/{run}/views"),
    // The places of plugins in a run (TASK-RDET part 3): the pages, their data and their calls of read-only tools.
    json("GET", "/v1/projects/{id}/runs/{run}/places"),
    json(
        "GET",
        "/v1/projects/{id}/runs/{run}/places/{plugin}/{place}/{name}",
    ),
    json(
        "GET",
        "/v1/projects/{id}/runs/{run}/places/{plugin}/{place}/{name}/data",
    ),
    json("POST", "/v1/projects/{id}/runs/{run}/places/{plugin}/call"),
    // The run's feed (`@kodel-ai/run-feed`), as the task screen follows a run: its rail and agent sessions, and its
    // stream.
    json("GET", "/v1/projects/{id}/runs/{run}/feed"),
    stream("/v1/projects/{id}/runs/{run}/feed/events"),
    json("GET", "/v1/projects/{id}/runs/{run}/calls/{body}"),
    json(
        "GET",
        "/v1/projects/{id}/runs/{run}/checks/{node}/{attempt}/{index}/output",
    ),
    json("GET", "/v1/projects/{id}/runs/{run}/ask"),
    json("POST", "/v1/projects/{id}/runs/{run}/ask"),
    json("POST", "/v1/projects/{id}/runs/{run}/comments"),
    json("DELETE", "/v1/projects/{id}/runs/{run}/comments"),
    json("POST", "/v1/projects/{id}/runs/{run}/decisions/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/decisions"),
    json("POST", "/v1/projects/{id}/runs/{run}/answers/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/answers"),
    json("POST", "/v1/projects/{id}/runs/{run}/ack/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/ack"),
    json("POST", "/v1/projects/{id}/runs/{run}/cancel/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/cancel/decide"),
    json("POST", "/v1/projects/{id}/runs/{run}/stop"),
    json("POST", "/v1/projects/{id}/runs/{run}/intervene"),
    json("GET", "/v1/projects/{id}/runs/{run}/pipeline-change"),
    json(
        "POST",
        "/v1/projects/{id}/runs/{run}/pipeline-change/accept",
    ),
    json(
        "POST",
        "/v1/projects/{id}/runs/{run}/pipeline-change/discard",
    ),
    json("POST", "/v1/projects/{id}/runs/{run}/override/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/override"),
    json("POST", "/v1/projects/{id}/runs/{run}/rerun/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/rerun"),
    json("POST", "/v1/projects/{id}/runs/{run}/skip/check"),
    json("POST", "/v1/projects/{id}/runs/{run}/skip"),
    json("GET", "/v1/projects/{id}/runs/{run}/task/draft"),
    json("POST", "/v1/projects/{id}/runs/{run}/task"),
    json("GET", "/v1/projects/{id}/runs/{run}/agent"),
    stream("/v1/projects/{id}/runs/{run}/agent/events"),
    json("POST", "/v1/projects/{id}/runs/{run}/agent/stop"),
    json("POST", "/v1/projects/{id}/runs/{run}/agent/restart"),
    json("POST", "/v1/projects/{id}/runs/{run}/agent/interrupt"),
    json("POST", "/v1/projects/{id}/runs/{run}/agent/send"),
    json("POST", "/v1/projects/{id}/runs/{run}/agent/question"),
    json("GET", "/v1/projects/{id}/repositories"),
    json("POST", "/v1/projects/{id}/repositories"),
    json("POST", "/v1/projects/{id}/repositories/{name}"),
    json("DELETE", "/v1/projects/{id}/repositories/{name}"),
    json("GET", "/v1/projects/{id}/forwards"),
    json("POST", "/v1/projects/{id}/forwards/{forward}/link"),
    json("POST", "/v1/projects/{id}/forwards/{forward}/close"),
    json("POST", "/v1/projects/{id}/forwards/{forward}/share"),
    json("POST", "/v1/projects/{id}/forwards/{forward}/unshare"),
    // The tunnel to a forwarded port of a remote node: opened by Rust, refused to the window (`check`).
    tunnel("/v1/projects/{id}/forwards/{forward}/tunnel"),
    json("GET", "/v1/projects/{id}/workspaces"),
    json("DELETE", "/v1/projects/{id}/workspaces/{ws}"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/tree"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/view"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/changes"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/log"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/commits/{sha}"),
    json("GET", "/v1/projects/{id}/workspaces/{ws}/screens"),
    json(
        "POST",
        "/v1/projects/{id}/workspaces/{ws}/screens/{plugin}/start",
    ),
    // A person's shells in a workspace (TASK-7GGE); the shell itself is a WebSocket Rust opens (`voice_open`).
    json("GET", "/v1/projects/{id}/workspaces/{ws}/terminals"),
    json("POST", "/v1/projects/{id}/workspaces/{ws}/terminals"),
    json(
        "DELETE",
        "/v1/projects/{id}/workspaces/{ws}/terminals/{term}",
    ),
    json("GET", "/v1/projects/{id}/workers"),
    json("POST", "/v1/projects/{id}/workers"),
    json("GET", "/v1/projects/{id}/workers/{wid}"),
    stream("/v1/projects/{id}/workers/{wid}/events"),
    json("POST", "/v1/projects/{id}/workers/{wid}/send"),
    // The files of a message (`docs/attachments.md`): an upload sends the file's bytes, a picture comes back as bytes.
    json("POST", "/v1/projects/{id}/workers/{wid}/attachments"),
    json("GET", "/v1/projects/{id}/workers/{wid}/attachments"),
    json(
        "DELETE",
        "/v1/projects/{id}/workers/{wid}/attachments/{att}",
    ),
    json(
        "GET",
        "/v1/projects/{id}/workers/{wid}/attachments/{att}/content",
    ),
    json("POST", "/v1/projects/{id}/workers/{wid}/interrupt"),
    json("POST", "/v1/projects/{id}/workers/{wid}/model"),
    json("POST", "/v1/projects/{id}/workers/{wid}/stop"),
    json("GET", "/v1/projects/{id}/workers/{wid}/task/draft"),
    json("POST", "/v1/projects/{id}/workers/{wid}/task"),
    json("GET", "/v1/projects/{id}/engines"),
    json("GET", "/v1/projects/{id}/skills"),
    json("POST", "/v1/projects/{id}/skills/accept"),
    json("GET", "/v1/projects/{id}/skills/edit"),
    json("POST", "/v1/projects/{id}/skills/save"),
    json("GET", "/v1/automations"),
    json("POST", "/v1/automations"),
    json("GET", "/v1/automations/{automation}"),
    json("POST", "/v1/automations/{automation}"),
    json("DELETE", "/v1/automations/{automation}"),
    json("POST", "/v1/automations/{automation}/enabled"),
    json("POST", "/v1/automations/{automation}/run"),
    json("GET", "/v1/automations/{automation}/starts/{start}"),
    json("POST", "/v1/automations/{automation}/starts/{start}/stop"),
    json("POST", "/v1/automations/{automation}/starts/{start}/seen"),
    json(
        "GET",
        "/v1/automations/{automation}/starts/{start}/artifacts/{artifact}/content",
    ),
    json("GET", "/v1/projects/{id}/analysis"),
    json("POST", "/v1/projects/{id}/analysis"),
    json("POST", "/v1/projects/{id}/analysis/stop"),
    json("GET", "/v1/projects/{id}/analysis/{key}"),
    json("GET", "/v1/projects/{id}/queue"),
    json("POST", "/v1/projects/{id}/queue"),
    json("GET", "/v1/projects/{id}/tasks"),
    json("POST", "/v1/projects/{id}/tasks"),
    json("GET", "/v1/projects/{id}/tasks/{key}"),
    json("POST", "/v1/projects/{id}/tasks/{key}/comments"),
    json("POST", "/v1/projects/{id}/tasks/{key}/start"),
    // Publishing a local task to another source, from its card (TS3).
    json("POST", "/v1/projects/{id}/tasks/{key}/publish"),
    // The person's approval of a task an agent made or changed, as `kodel task approve` gives it.
    json("POST", "/v1/projects/{id}/tasks/{key}/approve"),
    // Manager sessions of the node (TASK-W6WY).
    json("GET", "/v1/managers/engines"),
    json("GET", "/v1/managers/skills"),
    json("GET", "/v1/skills/proposals"),
    json("POST", "/v1/skills/proposals/{proposal}/accept"),
    json("POST", "/v1/skills/proposals/{proposal}/discard"),
    json("GET", "/v1/managers"),
    json("POST", "/v1/managers"),
    json("GET", "/v1/managers/{manager}"),
    stream("/v1/managers/{manager}/events"),
    json("POST", "/v1/managers/{manager}/send"),
    json("POST", "/v1/managers/{manager}/attachments"),
    json("GET", "/v1/managers/{manager}/attachments"),
    json("DELETE", "/v1/managers/{manager}/attachments/{att}"),
    json("GET", "/v1/managers/{manager}/attachments/{att}/content"),
    // The files of a new session's first message, by the draft the window made (docs/attachments.md).
    json("POST", "/v1/drafts/{draft}/attachments"),
    json("GET", "/v1/drafts/{draft}/attachments"),
    json("DELETE", "/v1/drafts/{draft}/attachments/{att}"),
    json("POST", "/v1/managers/{manager}/interrupt"),
    json("POST", "/v1/managers/{manager}/options"),
    json("GET", "/v1/node/manager"),
    json("POST", "/v1/managers/{manager}/stop"),
    // The voice of manager conversations (docs/voice.md): what was said with it, and the node's providers.
    json("GET", "/v1/managers/{manager}/voice/talks"),
    json("GET", "/v1/node/voice"),
    json("DELETE", "/v1/node/voice/{provider}"),
    json("POST", "/v1/node/voice/{provider}/sample"),
    json("POST", "/v1/node/voice/{provider}/models"),
    // Dictation into the message field (docs/voice.md): plain JSON, the recording goes in chunks.
    json("GET", "/v1/node/dictation"),
    json("POST", "/v1/node/dictation"),
    json("POST", "/v1/node/dictation/check"),
    json("POST", "/v1/dictation"),
    json("POST", "/v1/dictation/{recording}/audio"),
    json("POST", "/v1/dictation/{recording}/finish"),
    json("DELETE", "/v1/dictation/{recording}"),
];

/// Why a request is not sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Not a path the window may ask for, or not with that method.
    NotAllowed,
    /// A path of a stream asked as JSON, or the other way round.
    WrongKind(Kind),
    /// Not a request target at all (no leading slash, a fragment, a space or a control character, ...).
    Malformed(&'static str),
}

/// The route a request is for. `target` is the path with its query, as it goes on the request line.
/// The routes whose body is a file's bytes (`UPLOAD_ROUTES` of scope.ts): a larger body, the file's name, a longer wait.
pub const UPLOADS: &[&str] = &[
    "POST /v1/projects/{id}/workers/{wid}/attachments",
    "POST /v1/managers/{manager}/attachments",
    "POST /v1/drafts/{draft}/attachments",
    "POST /v1/node/feedback/{request}/files",
];

/// Whether `method target` is an upload of a file to a chat.
pub fn is_upload(method: &str, target: &str) -> bool {
    check(method, target)
        .map(|route| UPLOADS.contains(&format!("{} {}", route.method, route.path).as_str()))
        .unwrap_or(false)
}

pub fn check(method: &str, target: &str) -> Result<&'static Route, Refusal> {
    if !target.starts_with('/') {
        return Err(Refusal::Malformed("it does not start with /"));
    }
    if target.len() > 8 * 1024 {
        return Err(Refusal::Malformed("it is too long"));
    }
    // A request target is visible ASCII; anything else is percent-encoded by the caller.
    if !target.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(Refusal::Malformed(
            "it holds a space, a control character or a non-ASCII character",
        ));
    }
    if target.contains('#') {
        return Err(Refusal::Malformed("it holds a fragment"));
    }
    // The node reads its paths as a URL parser does, where `\` is `/` and dot segments then fold: `..\..\mcp` in
    // one segment here would be `/mcp` there.
    if target.contains('\\') {
        return Err(Refusal::Malformed("it holds a backslash"));
    }
    let path = target.split_once('?').map_or(target, |(path, _)| path);
    let parts: Vec<&str> = segments(path);
    for part in &parts {
        match decode(part) {
            Some(value)
                if !value.is_empty()
                    && value != "."
                    && value != ".."
                    && !value.contains(['/', '\\']) => {}
            _ => return Err(Refusal::NotAllowed),
        }
    }
    let found = ROUTES.iter().find(|route| {
        route.method == method && {
            let pattern = segments(route.path);
            pattern.len() == parts.len()
                && pattern
                    .iter()
                    .zip(&parts)
                    .all(|(want, got)| want.starts_with('{') || want == got)
        }
    });
    match found {
        Some(route) if route.kind != Kind::Tunnel => Ok(route),
        _ => Err(Refusal::NotAllowed),
    }
}

fn segments(path: &str) -> Vec<&str> {
    if path == "/" {
        Vec::new()
    } else {
        path[1..].split('/').collect()
    }
}

/// The percent-decoded text of a segment, or `None` when it is not valid percent-encoded UTF-8.
fn decode(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let text = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(text, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::path::Path;

    #[test]
    fn takes_the_device_paths_with_their_methods() {
        assert_eq!(check("GET", "/healthz").unwrap().path, "/healthz");
        assert_eq!(check("GET", "/v1/projects").unwrap().kind, Kind::Json);
        assert_eq!(check("GET", "/v1/events").unwrap().kind, Kind::Stream);
        let route = check("POST", "/v1/projects/etude/runs/r_1/decisions").unwrap();
        assert_eq!(route.path, "/v1/projects/{id}/runs/{run}/decisions");
        let route = check("GET", "/v1/projects/my%20app/runs/r_1/diff?path=src%2Fa.ts").unwrap();
        assert_eq!(route.path, "/v1/projects/{id}/runs/{run}/diff");
        assert_eq!(
            check("GET", "/v1/projects/a/runs/b/agent/events")
                .unwrap()
                .kind,
            Kind::Stream
        );
        assert_eq!(
            check("GET", "/v1/managers/km-1/events").unwrap().kind,
            Kind::Stream
        );
        assert_eq!(
            check("GET", "/v1/projects/a/runs/b/feed").unwrap().kind,
            Kind::Json
        );
        assert_eq!(
            check("GET", "/v1/projects/a/runs/b/feed/events?from=kw-b%3A12")
                .unwrap()
                .kind,
            Kind::Stream
        );
        assert_eq!(
            check("POST", "/v1/managers/km-1/send").unwrap().path,
            "/v1/managers/{manager}/send"
        );
    }

    #[test]
    fn the_uploads_are_the_upload_routes_of_the_node() {
        assert!(is_upload(
            "POST",
            "/v1/projects/etude/workers/w1/attachments"
        ));
        assert!(is_upload(
            "POST",
            "/v1/managers/a_0mxz6shad_o5bm/attachments"
        ));
        assert!(!is_upload(
            "GET",
            "/v1/managers/a_0mxz6shad_o5bm/attachments"
        ));
        assert!(!is_upload("POST", "/v1/managers/a_0mxz6shad_o5bm/send"));
        assert!(!is_upload(
            "POST",
            "/v1/projects/etude/workers/w1/attachments/../send"
        ));
        let scope =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/cli/src/web/scope.ts");
        let text = std::fs::read_to_string(scope).expect("scope.ts is readable from the checkout");
        let block = text
            .split_once("export const UPLOAD_ROUTES")
            .and_then(|(_, rest)| rest.split_once("]);"))
            .map(|(block, _)| block.to_owned())
            .expect("scope.ts has UPLOAD_ROUTES");
        let named: BTreeSet<String> = block
            .lines()
            .filter_map(|l| {
                let l = l.trim().trim_end_matches(',');
                (l.starts_with('"') || l.starts_with('`')).then(|| {
                    l.trim_matches(|c| c == '"' || c == '`')
                        .replace("${W}", "/v1/projects/{id}/workers/{wid}")
                })
            })
            .collect();
        let ours: BTreeSet<String> = UPLOADS.iter().map(|s| (*s).to_owned()).collect();
        assert_eq!(ours, named, "UPLOADS and UPLOAD_ROUTES part");
    }

    #[test]
    fn refuses_every_other_path_and_method() {
        for (method, target) in [
            ("POST", "/v1/pair"),
            ("POST", "/mcp"),
            ("POST", "/v1/node/mcp"),
            ("GET", "/v1/projects/etude/mcp"),
            ("GET", "/"),
            ("GET", "/app.js"),
            ("DELETE", "/v1/projects"),
            ("POST", "/v1/projects/etude/runs/r_1"),
            ("GET", "/v1/projects/etude/runs/r_1/decisions"),
            ("GET", "/v1/projects//runs"),
            ("GET", "/v1/projects/../runs"),
            ("GET", "/v1/projects/%2e%2e/runs"),
            ("GET", "/v1/projects/%zz/runs"),
            ("GET", "/v1/projects/%ff/runs"),
            ("GET", "/v1/projects/a%2f..%2f..%2fmcp/runs"),
            ("GET", "/v1/projects/a%5c..%5c..%5cmcp/runs"),
            ("GET", "/v1/projects/"),
            ("GET", "/v1/projects/a/b/c/d/e/f/g"),
            ("HEAD", "/healthz"),
            ("get", "/healthz"),
        ] {
            assert_eq!(
                check(method, target),
                Err(Refusal::NotAllowed),
                "{method} {target}"
            );
        }
    }

    #[test]
    fn refuses_what_is_not_a_request_target() {
        for target in [
            "v1/projects",
            "http://evil/v1/projects",
            "/v1/projects#x",
            "/v1/projects x",
            "/v1/projects\r\nCookie: a",
            "/v1/projécts",
            // Allowed in this shape, but the node would read `/mcp`.
            "/v1/projects/a/tasks/..\\..\\..\\..\\mcp",
            "/v1/projects/a/runs/b\\..\\..\\..\\..\\v1\\events",
        ] {
            assert!(
                matches!(check("GET", target), Err(Refusal::Malformed(_))),
                "{target:?}"
            );
        }
        assert!(matches!(
            check("GET", &format!("/v1/projects?{}", "a".repeat(9000))),
            Err(Refusal::Malformed(_))
        ));
    }

    /// The `device` routes of the node's table, read from its source, as `METHOD path`.
    fn device_routes_of_the_node() -> Option<(BTreeSet<String>, BTreeSet<String>)> {
        let scope =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/cli/src/web/scope.ts");
        let text = std::fs::read_to_string(scope).ok()?;
        let constant = |name: &str| -> String {
            let line = text
                .lines()
                .find(|l| l.starts_with(&format!("const {name} = ")))
                .unwrap_or_else(|| panic!("scope.ts has no `const {name}`"));
            line.split_once(" = ")
                .unwrap()
                .1
                .trim_end_matches(';')
                .trim_matches(|c| c == '"' || c == '`')
                .to_owned()
        };
        let p = constant("P");
        let r = constant("R").replace("${P}", &p);
        let w = constant("W").replace("${P}", &p);
        let a = constant("A");
        let expand = |s: &str| {
            s.trim_matches(|c| c == '"' || c == '`')
                .replace("${R}", &r)
                .replace("${W}", &w)
                .replace("${A}", &a)
                .replace("${P}", &p)
        };
        let field = |line: &str, name: &str| -> Option<String> {
            let start = line.find(&format!("{name}: "))? + name.len() + 2;
            // A quoted string: up to the quote that opened it (a template's `${R}` holds a brace).
            let rest = &line[start..];
            let quote = rest.chars().next()?;
            if quote != '"' && quote != '`' {
                // A bare constant (`path: R`).
                let name = &rest[..rest.find(',')?];
                return Some(expand(&format!("${{{name}}}")));
            }
            let end = rest[1..].find(quote)? + 2;
            Some(expand(&rest[..end]))
        };
        let mut device = BTreeSet::new();
        for line in text.lines().filter(|l| l.contains("auth: \"device\"")) {
            device.insert(format!(
                "{} {}",
                field(line, "method")?,
                field(line, "path")?
            ));
        }
        let streams_from = text.find("STREAM_ROUTES")?;
        let streams_to = streams_from + text[streams_from..].find("]);")?;
        let streams = text[streams_from..streams_to]
            .lines()
            .filter_map(|l| {
                let l = l.trim().trim_end_matches(',');
                (l.starts_with('"') || l.starts_with('`')).then(|| expand(l))
            })
            .collect();
        Some((device, streams))
    }

    /// The person's commands (`ADMIN_ROUTES` in scope.ts) the window does not make yet: it checks, clones, adds and
    /// removes a project and reads and changes its settings, and takes the others in with TASK-WAMV.
    const ADMIN_NOT_IN_THE_WINDOW_YET: &[&str] = &["GET /v1/engines"];

    /// The WebSockets of the node (`UPGRADE_ROUTES` in scope.ts): not the window's HTTP requests, which carry none, but
    /// the voice Rust opens for the window (`voice_open`), whose own check is [`crate::node::voice::voice_path_ok`].
    const UPGRADES: &[&str] = &[
        "GET /v1/managers/{manager}/voice",
        "GET /v1/voice",
        "GET /v1/projects/{id}/runs/{run}/agent/screen/{plugin}",
        "GET /v1/projects/{id}/workers/{wid}/screen/{plugin}",
        "GET /v1/projects/{id}/workspaces/{ws}/screen/{plugin}",
        "GET /v1/projects/{id}/workspaces/{ws}/terminals/{term}/io",
    ];

    #[test]
    fn psbc_a_remote_node_is_asked_what_this_machine_s_node_is() {
        // A paired device has the rights of the node's socket (TASK-PSBC): one allow-list for every node.
        for (method, target) in [
            ("POST", "/v1/projects/clone"),
            ("POST", "/v1/projects"),
            ("POST", "/v1/projects/etude/task-sources"),
            ("POST", "/v1/settings"),
            ("POST", "/v1/projects/etude/secrets"),
            ("DELETE", "/v1/projects/etude/secrets/GITHUB_TOKEN"),
            ("POST", "/v1/projects/etude/plugins/github-issues/trust"),
            ("POST", "/v1/pair/code"),
            ("GET", "/v1/node/settings"),
            ("POST", "/v1/node/github/connect"),
            ("GET", "/v1/node/github/repos"),
        ] {
            assert!(check(method, target).is_ok(), "{method} {target}");
        }
        assert_eq!(check("POST", "/v1/pair"), Err(Refusal::NotAllowed));
    }

    #[test]
    fn tws_the_window_never_opens_a_tunnel_itself() {
        let forward = "a".repeat(32);
        assert_eq!(
            check(
                "GET",
                &format!("/v1/projects/etude/forwards/{forward}/tunnel")
            ),
            Err(Refusal::NotAllowed)
        );
        assert!(
            check(
                "POST",
                &format!("/v1/projects/etude/forwards/{forward}/link")
            )
            .is_ok()
        );
    }

    #[test]
    fn the_paths_are_the_device_paths_of_the_node_route_table() {
        let Some((device, streams)) = device_routes_of_the_node() else {
            panic!("packages/cli/src/web/scope.ts must be readable from the checkout");
        };
        assert!(device.len() > 20, "read too few routes: {device:?}");
        for admin in ADMIN_NOT_IN_THE_WINDOW_YET {
            assert!(
                device.contains(*admin),
                "scope.ts no longer has {admin}: drop it from ADMIN_NOT_IN_THE_WINDOW_YET"
            );
        }
        for upgrade in UPGRADES {
            assert!(
                device.contains(*upgrade),
                "scope.ts no longer has {upgrade}: drop it from UPGRADES"
            );
        }
        let device: BTreeSet<String> = device
            .into_iter()
            .filter(|r| {
                !ADMIN_NOT_IN_THE_WINDOW_YET.contains(&r.as_str())
                    && !UPGRADES.contains(&r.as_str())
            })
            .collect();
        let ours: BTreeSet<String> = ROUTES
            .iter()
            .filter(|r| r.path != "/healthz")
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        assert_eq!(ours, device, "the allow-list and scope.ts part");
        let our_streams: BTreeSet<String> = ROUTES
            .iter()
            .filter(|r| r.kind == Kind::Stream)
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        assert_eq!(our_streams, streams, "the streams and STREAM_ROUTES part");
    }

    #[test]
    fn review_every_route_is_listed_once() {
        let mut seen = BTreeSet::new();
        for r in ROUTES {
            assert!(
                seen.insert(format!("{} {}", r.method, r.path)),
                "{} {} is listed twice",
                r.method,
                r.path
            );
        }
    }

    #[test]
    fn review_the_voice_opens_exactly_the_upgrades_of_the_node() {
        let scope =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/cli/src/web/scope.ts");
        let text = std::fs::read_to_string(scope).expect("scope.ts is readable from the checkout");
        let from = text
            .find("UPGRADE_ROUTES")
            .expect("scope.ts has UPGRADE_ROUTES");
        let to = from + text[from..].find("]);").expect("UPGRADE_ROUTES ends");
        let node: BTreeSet<String> = text[from..to]
            .lines()
            .filter_map(|l| {
                let l = l.trim().trim_end_matches(',');
                l.starts_with('"').then(|| l.trim_matches('"').to_owned())
            })
            .collect();
        let ours: BTreeSet<String> = UPGRADES.iter().map(|r| (*r).to_owned()).collect();
        assert_eq!(ours, node, "the voice's paths and UPGRADE_ROUTES part");
        for upgrade in UPGRADES {
            let path = upgrade
                .strip_prefix("GET ")
                .unwrap()
                .replace("{manager}", "km-1")
                .replace("{id}", "etude")
                .replace("{run}", "r1")
                .replace("{wid}", "w1")
                .replace("{ws}", "session%3Aw1")
                .replace("{plugin}", "browser")
                .replace("{term}", "a_0mxirvoth_xrah");
            assert!(
                crate::node::voice::voice_path_ok(&path)
                    || crate::node::voice::screen_path_ok(&path)
                    || crate::node::voice::terminal_path_ok(&path),
                "{path}"
            );
            // and the window's HTTP never asks for it
            assert_eq!(check("GET", &path), Err(Refusal::NotAllowed), "{path}");
        }
    }
}
