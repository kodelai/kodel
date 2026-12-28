/**
 * Every path the node's web server answers, with its method and who may call it (TASK-JEGN): the router
 * serves only what is here, so this table is the whole surface and a test pins it.
 *
 * - `none`: the page's own files, the health check and the redeeming of a pairing code.
 * - `device`: a paired device, by its cookie or its credential as `Authorization: Bearer`: a person.
 * - `token`: an MCP client, by `Authorization: Bearer kodel_...`; a token opens nothing else.
 *
 * A paired device may issue a pairing code for another device (`POST /v1/pair/code`) and make, change and revoke the
 * tokens of MCP clients (`/v1/node/mcp-tokens`), as a person does at a terminal; a token changes nothing of either. The routes of `ADMIN_ROUTES` are the
 * person's own commands as calls (`kodel project add|rm|pause|resume`, `kodel agent doctor`, a `git clone` of a project,
 * the project settings the window may change, the node's own settings and its sign-in to GitHub): a paired device has the rights of the node's socket
 * (TASK-PSBC), so they are open to it from anywhere, and every call is audited (`docs/web.md`).
 */

export type RouteAuth = "none" | "device" | "token";
export type RouteMethod = "GET" | "POST" | "DELETE";

export interface ScopeRoute {
  readonly method: RouteMethod;
  readonly path: string;
  readonly auth: RouteAuth;
}

const P = "/v1/projects/{id}";
const R = `${P}/runs/{run}`;
const W = `${P}/workers/{wid}`;
const A = "/v1/automations/{automation}";

export const SCOPE = [
  { method: "GET", path: "/", auth: "none" },
  { method: "GET", path: "/index.html", auth: "none" },
  { method: "GET", path: "/app.js", auth: "none" },
  { method: "GET", path: "/app.css", auth: "none" },
  { method: "GET", path: "/manifest.webmanifest", auth: "none" },
  { method: "GET", path: "/icon.svg", auth: "none" },
  { method: "GET", path: "/healthz", auth: "none" },
  // The host of a plugin's page in a sandboxed frame (TASK-RDET part 3): static, the page itself never by address.
  { method: "GET", path: "/frame.html", auth: "none" },
  { method: "POST", path: "/v1/pair", auth: "none" },
  // A paired device brings another one in from the window (TASK-PSBC): a one-time code, shown once.
  { method: "POST", path: "/v1/pair/code", auth: "device" },
  { method: "GET", path: "/v1/node", auth: "device" },
  // Whether the node can work on its own (`node/readiness.ts`): it only reads, so every paired device may ask.
  { method: "GET", path: "/v1/node/readiness", auth: "device" },
  { method: "GET", path: "/v1/projects", auth: "device" },
  // A pause of the node's queue, or of a project's: any paired device, from here or from afar; never a token.
  { method: "POST", path: "/v1/node/autostart", auth: "device" },
  { method: "POST", path: "/v1/projects/{id}/autostart", auth: "device" },
  { method: "GET", path: "/v1/inbox", auth: "device" },
  { method: "GET", path: "/v1/events", auth: "device" },
  // Conversations with a manager of the node (stage 4): the node's, not a project's. `engines` is a literal and
  // comes before `{manager}`.
  { method: "GET", path: "/v1/managers/engines", auth: "device" },
  { method: "GET", path: "/v1/managers/skills", auth: "device" },
  { method: "GET", path: "/v1/managers", auth: "device" },
  { method: "POST", path: "/v1/managers", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}/events", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/send", auth: "device" },
  // Files attached to a message (`docs/attachments.md`): the body is the file's bytes, not JSON.
  { method: "GET", path: "/v1/managers/{manager}/attachments", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/attachments", auth: "device" },
  { method: "DELETE", path: "/v1/managers/{manager}/attachments/{att}", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}/attachments/{att}/content", auth: "device" },
  // The files of the first message of a session not started yet, by the draft's id the window made.
  { method: "GET", path: "/v1/drafts/{draft}/attachments", auth: "device" },
  { method: "POST", path: "/v1/drafts/{draft}/attachments", auth: "device" },
  { method: "DELETE", path: "/v1/drafts/{draft}/attachments/{att}", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/interrupt", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/options", auth: "device" },
  { method: "GET", path: "/v1/node/manager", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/stop", auth: "device" },
  // The voice of a conversation (`docs/voice.md`): a WebSocket, the node's only one; its Origin is checked as a write's.
  { method: "GET", path: "/v1/managers/{manager}/voice", auth: "device" },
  // A talk before its conversation exists: the voice's first question to the manager starts one.
  { method: "GET", path: "/v1/voice", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}/voice/talks", auth: "device" },
  // The node's voice providers (`docs/voice.md`): the person's, like the node's settings; a key never goes back.
  { method: "GET", path: "/v1/node/voice", auth: "device" },
  { method: "DELETE", path: "/v1/node/voice/{provider}", auth: "device" },
  { method: "POST", path: "/v1/node/voice/{provider}/sample", auth: "device" },
  { method: "POST", path: "/v1/node/voice/{provider}/models", auth: "device" },
  // Dictation (`docs/voice.md`): speech to text for the message field. The settings are the person's; the recording is
  // sent in chunks, because a body holds at most 64 KiB.
  { method: "GET", path: "/v1/node/dictation", auth: "device" },
  { method: "POST", path: "/v1/node/dictation", auth: "device" },
  { method: "POST", path: "/v1/node/dictation/check", auth: "device" },
  { method: "POST", path: "/v1/dictation", auth: "device" },
  { method: "POST", path: "/v1/dictation/{recording}/audio", auth: "device" },
  { method: "POST", path: "/v1/dictation/{recording}/finish", auth: "device" },
  { method: "DELETE", path: "/v1/dictation/{recording}", auth: "device" },
  { method: "GET", path: "/v1/engines", auth: "device" },
  // The node's own settings and its sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): a person's, like the
  // calls below; the token never goes back.
  { method: "GET", path: "/v1/node/settings", auth: "device" },
  { method: "GET", path: "/v1/node/github", auth: "device" },
  { method: "POST", path: "/v1/node/github/connect", auth: "device" },
  { method: "POST", path: "/v1/node/github/disconnect", auth: "device" },
  { method: "GET", path: "/v1/node/github/repos", auth: "device" },
  // The node's sandbox as it stands (its mode and folders change through the settings, `/v1/settings`), its sign-ins
  // to image registries and the projects' workspace setups (TASK-8K3T): a person's.
  { method: "GET", path: "/v1/node/sandbox", auth: "device" },
  { method: "GET", path: "/v1/node/registries", auth: "device" },
  { method: "POST", path: "/v1/node/registries", auth: "device" },
  { method: "DELETE", path: "/v1/node/registries/{host}", auth: "device" },
  { method: "GET", path: "/v1/node/engines/{engine}/login", auth: "device" },
  { method: "POST", path: "/v1/node/engines/{engine}/login", auth: "device" },
  { method: "DELETE", path: "/v1/node/engines/{engine}/login", auth: "device" },
  // The node's update of its own kodel (`node/self-update.ts`): only when its person started it with --self-update.
  { method: "GET", path: "/v1/node/update", auth: "device" },
  { method: "POST", path: "/v1/node/update", auth: "device" },
  { method: "POST", path: "/v1/projects/check", auth: "device" },
  { method: "POST", path: "/v1/projects/clone", auth: "device" },
  { method: "POST", path: "/v1/projects", auth: "device" },
  { method: "DELETE", path: P, auth: "device" },
  { method: "GET", path: `${P}/settings`, auth: "device" },
  { method: "POST", path: `${P}/task-sources`, auth: "device" },
  { method: "POST", path: `${P}/serve-start`, auth: "device" },
  // The plugins of a project (TASK-PC62): data on the node until trust, which the node checks itself.
  { method: "GET", path: `${P}/plugins`, auth: "device" },
  { method: "POST", path: `${P}/plugins`, auth: "device" },
  { method: "DELETE", path: `${P}/plugins/{plugin}`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/update`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/options`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/trust`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/untrust`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/permissions`, auth: "device" },
  // The secrets and sign-ins of a plugin: set and signed in by the person, never shown back.
  { method: "GET", path: `${P}/plugins/{plugin}/auth`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/secrets`, auth: "device" },
  { method: "DELETE", path: `${P}/plugins/{plugin}/secrets/{field}`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/sign-ins/{name}/start`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/sign-ins/{name}/sign-out`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/sign-ins/{name}/client`, auth: "device" },
  // The node's MCP connectors (TASK-YX58): its catalog, the person's approvals, its secrets, a project's grants.
  { method: "GET", path: "/v1/node/connectors", auth: "device" },
  { method: "POST", path: "/v1/node/connectors", auth: "device" },
  { method: "DELETE", path: "/v1/node/connectors/{connector}", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/probe", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/approve", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/unapprove", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/manager", auth: "device" },
  { method: "DELETE", path: "/v1/node/connectors/{connector}/manager", auth: "device" },
  // The plugins developed on the node (TASK-YX58): their working folders, the versions a person accepts, and the
  // conversations with the agent that develops one.
  // The plugins installed on the node, one record each (TASK-Y5R7): installed, trusted and turned on in a project
  // by a person only. `installed` is a literal and comes before `{plugin}` of the routes below it.
  { method: "GET", path: "/v1/node/plugins/installed", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/installed/{plugin}", auth: "device" },
  { method: "DELETE", path: "/v1/node/plugins/installed/{plugin}", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/trust", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/untrust", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/permissions", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/options", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/installed/{plugin}/sidecar", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/sidecar", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/sidecar/cancel", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/update", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "POST", path: "/v1/node/plugins/installed/{plugin}/projects/{project}", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "DELETE", path: "/v1/node/plugins/installed/{plugin}/projects/{project}", auth: "device" },
  // Feedback to the kodel developers (`docs/feedback.md`): the person's requests and the agents' drafts.
  { method: "GET", path: "/v1/node/feedback", auth: "device" },
  { method: "POST", path: "/v1/node/feedback", auth: "device" },
  { method: "DELETE", path: "/v1/node/feedback/drafts/{draft}", auth: "device" },
  { method: "GET", path: "/v1/node/feedback/{request}", auth: "device" },
  { method: "DELETE", path: "/v1/node/feedback/{request}", auth: "device" },
  { method: "POST", path: "/v1/node/feedback/{request}/messages", auth: "device" },
  { method: "POST", path: "/v1/node/feedback/{request}/files", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/proposals", auth: "device" },
  { method: "DELETE", path: "/v1/node/plugins/proposals/{proposal}", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/accept", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/versions", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/restore", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/events", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/send", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/stop", auth: "device" },
  // The plugin catalog (TASK-Y5R7): the node's copy, read by the window; its pictures as JSON, by their sha256 only.
  { method: "GET", path: "/v1/node/catalog", auth: "device" },
  { method: "GET", path: "/v1/node/catalog/{plugin}", auth: "device" },
  { method: "GET", path: "/v1/node/catalog/{plugin}/text", auth: "device" },
  { method: "GET", path: "/v1/node/catalog-assets/{sha256}", auth: "device" },
  // Install from the catalog (TASK-Y5R7, task 4): the person's trust, from a paired device only, as one record.
  { method: "POST", path: "/v1/node/catalog/{plugin}/install", auth: "device" },
  { method: "GET", path: "/v1/node/secrets", auth: "device" },
  { method: "POST", path: "/v1/node/secrets", auth: "device" },
  { method: "DELETE", path: "/v1/node/secrets/{name}", auth: "device" },
  { method: "GET", path: `${P}/connectors`, auth: "device" },
  { method: "POST", path: `${P}/connectors/{connector}/grant`, auth: "device" },
  { method: "DELETE", path: `${P}/connectors/{connector}/grant`, auth: "device" },
  // What `kodel plugin doctor` says, for the board's banner; and the policies of a task source, which the node keeps
  // outside a plugin's trust and only a person changes.
  { method: "GET", path: `${P}/plugins/doctor`, auth: "device" },
  { method: "POST", path: `${P}/sources/{source}/policies`, auth: "device" },
  // The selection of a task source (TASK-NXKZ): the fields, values and count its form asks for (POST: the body may
  // carry a source that is not added yet), and the person's change of it.
  { method: "POST", path: `${P}/source-query/fields`, auth: "device" },
  { method: "POST", path: `${P}/source-query/values`, auth: "device" },
  { method: "POST", path: `${P}/source-query/count`, auth: "device" },
  { method: "POST", path: `${P}/sources/{source}/selection`, auth: "device" },
  // The secrets of a project (TASK-PSBC): written by the person, used by name, never sent back.
  { method: "GET", path: `${P}/secrets`, auth: "device" },
  { method: "POST", path: `${P}/secrets`, auth: "device" },
  { method: "DELETE", path: `${P}/secrets/{name}`, auth: "device" },
  { method: "GET", path: `${P}/me`, auth: "device" },
  { method: "GET", path: `${P}/runs`, auth: "device" },
  { method: "GET", path: R, auth: "device" },
  { method: "GET", path: `${R}/diff`, auth: "device" },
  // The views plugins add to the run's card (plugin api part 10): the pull requests of the run. Reading only.
  { method: "GET", path: `${R}/views`, auth: "device" },
  // The places of plugins in a run (TASK-RDET part 3): which pages and components it shows, a page's document, the
  // data a page gets, and a page's call of its plugin's read-only tools (the views lane). Reading only.
  { method: "GET", path: `${R}/places`, auth: "device" },
  { method: "GET", path: `${R}/places/{plugin}/{place}/{name}`, auth: "device" },
  { method: "GET", path: `${R}/places/{plugin}/{place}/{name}/data`, auth: "device" },
  { method: "POST", path: `${R}/places/{plugin}/call`, auth: "device" },
  // The run's feed (`@kodel-ai/run-feed`): its rail and every agent session of it, and its stream. Reading only.
  { method: "GET", path: `${R}/feed`, auth: "device" },
  { method: "GET", path: `${R}/feed/events`, auth: "device" },
  // One call of an agent of the run, whole (`tool.completed.body`, TASK-PSJR). Reading only.
  { method: "GET", path: `${R}/calls/{body}`, auth: "device" },
  // All one check of a step printed: the card of the check shows its tail. Reading only.
  { method: "GET", path: `${R}/checks/{node}/{attempt}/{index}/output`, auth: "device" },
  { method: "GET", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/comments`, auth: "device" },
  { method: "DELETE", path: `${R}/comments`, auth: "device" },
  { method: "POST", path: `${R}/decisions/check`, auth: "device" },
  { method: "POST", path: `${R}/decisions`, auth: "device" },
  // The person's answer to a question a step asks (TASK-F8Y4), checked then written; not `ask`, the other way round.
  { method: "POST", path: `${R}/answers/check`, auth: "device" },
  { method: "POST", path: `${R}/answers`, auth: "device" },
  // A state changed outside kodel, shown and accepted by the person as `kodel ack` does.
  { method: "POST", path: `${R}/ack/check`, auth: "device" },
  { method: "POST", path: `${R}/ack`, auth: "device" },
  // A change of the run's pipeline that waits (the agent's proposal, or an edit of the file): shown, accepted or dropped.
  { method: "GET", path: `${R}/pipeline-change`, auth: "device" },
  { method: "POST", path: `${R}/pipeline-change/accept`, auth: "device" },
  { method: "POST", path: `${R}/pipeline-change/discard`, auth: "device" },
  { method: "POST", path: `${R}/cancel/check`, auth: "device" },
  { method: "POST", path: `${R}/cancel/decide`, auth: "device" },
  { method: "POST", path: `${R}/stop`, auth: "device" },
  // A person intervenes in an agent step, or ends it (TASK-S8RK): checked and confirmed, then written.
  { method: "POST", path: `${R}/intervene`, auth: "device" },
  // A check overridden at a pause or a gate (TASK-S8RK, step 4): what it would do, then the override with a reason.
  { method: "POST", path: `${R}/override/check`, auth: "device" },
  { method: "POST", path: `${R}/override`, auth: "device" },
  // Results run again at the gate that waits (TASK-S8RK, step 3): checked, then run; a person's action.
  { method: "POST", path: `${R}/rerun/check`, auth: "device" },
  { method: "POST", path: `${R}/rerun`, auth: "device" },
  // A step skipped at a pause (TASK-S8RK): what it would do and what stands on it, then the skip with a reason.
  { method: "POST", path: `${R}/skip/check`, auth: "device" },
  { method: "POST", path: `${R}/skip`, auth: "device" },
  // A run made without a task tied to one afterwards (TS5), and the task drafted from its history.
  { method: "GET", path: `${R}/task/draft`, auth: "device" },
  { method: "POST", path: `${R}/task`, auth: "device" },
  { method: "GET", path: `${R}/agent`, auth: "device" },
  { method: "GET", path: `${R}/agent/events`, auth: "device" },
  // The live screen of a plugin's sidecar beside the agent (`docs/plugins.md`, "The screen"): a WebSocket.
  { method: "GET", path: `${R}/agent/screen/{plugin}`, auth: "device" },
  { method: "POST", path: `${R}/agent/stop`, auth: "device" },
  { method: "POST", path: `${R}/agent/restart`, auth: "device" },
  { method: "POST", path: `${R}/agent/interrupt`, auth: "device" },
  { method: "POST", path: `${R}/agent/send`, auth: "device" },
  { method: "POST", path: `${R}/agent/question`, auth: "device" },
  // Where a run or a session works (RWSP): the machine, the folder, the branch. Reading only; `{ws}` is `run:<id>`,
  // `session:<wid>`, `ws:<id>` (the node's record of the folder) or `main`, as the manager's workspace tools name them.
  // The workspaces of the project from the node's records (TASK-WS), and taking one away: a person's action.
  // The repositories of the project (TASK-WS): a person adds and takes out, like the rest of its settings.
  { method: "GET", path: `${P}/repositories`, auth: "device" },
  { method: "POST", path: `${P}/repositories`, auth: "device" },
  { method: "POST", path: `${P}/repositories/{name}`, auth: "device" },
  { method: "DELETE", path: `${P}/repositories/{name}`, auth: "device" },
  // The forwarded ports of its workspaces (TASK-WS): a link to open one, closing and sharing are the person's.
  { method: "GET", path: `${P}/forwards`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/link`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/close`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/share`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/unshare`, auth: "device" },
  // Two-way bytes to one forward (an upgrade, a client's only): the desktop's tunnel to a node on another machine.
  { method: "GET", path: `${P}/forwards/{forward}/tunnel`, auth: "device" },
  { method: "GET", path: `${P}/workspace-setups`, auth: "device" },
  { method: "POST", path: `${P}/workspace-setups`, auth: "device" },
  // Try it of a setup: literal before `{setup}`, which would take `try` as a slug.
  { method: "POST", path: `${P}/workspace-setups/try`, auth: "device" },
  { method: "GET", path: `${P}/workspace-setups/try/{try}`, auth: "device" },
  { method: "DELETE", path: `${P}/workspace-setups/try/{try}`, auth: "device" },
  { method: "POST", path: `${P}/workspace-setups/{setup}`, auth: "device" },
  { method: "DELETE", path: `${P}/workspace-setups/{setup}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/setup-log`, auth: "device" },
  { method: "GET", path: `${P}/workspaces`, auth: "device" },
  { method: "DELETE", path: `${P}/workspaces/{ws}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/tree`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/view`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/changes`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/log`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/commits/{sha}`, auth: "device" },
  // The browser a workspace's sessions share (`sidecar.scope: "workspace"`): seen and started with no session.
  { method: "GET", path: `${P}/workspaces/{ws}/screens`, auth: "device" },
  { method: "POST", path: `${P}/workspaces/{ws}/screens/{plugin}/start`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/screen/{plugin}`, auth: "device" },
  // A person's shells in a workspace (TASK-7GGE): listed, opened and closed; reached as a WebSocket (`…/io`).
  { method: "GET", path: `${P}/workspaces/{ws}/terminals`, auth: "device" },
  { method: "POST", path: `${P}/workspaces/{ws}/terminals`, auth: "device" },
  { method: "DELETE", path: `${P}/workspaces/{ws}/terminals/{term}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/terminals/{term}/io`, auth: "device" },
  { method: "GET", path: `${P}/workers`, auth: "device" },
  { method: "POST", path: `${P}/workers`, auth: "device" },
  { method: "GET", path: W, auth: "device" },
  { method: "GET", path: `${W}/events`, auth: "device" },
  { method: "GET", path: `${W}/screen/{plugin}`, auth: "device" },
  { method: "POST", path: `${W}/send`, auth: "device" },
  { method: "GET", path: `${W}/attachments`, auth: "device" },
  { method: "POST", path: `${W}/attachments`, auth: "device" },
  { method: "DELETE", path: `${W}/attachments/{att}`, auth: "device" },
  { method: "GET", path: `${W}/attachments/{att}/content`, auth: "device" },
  { method: "POST", path: `${W}/interrupt`, auth: "device" },
  { method: "POST", path: `${W}/model`, auth: "device" },
  { method: "POST", path: `${W}/stop`, auth: "device" },
  { method: "GET", path: `${W}/task/draft`, auth: "device" },
  { method: "POST", path: `${W}/task`, auth: "device" },
  { method: "GET", path: `${P}/engines`, auth: "device" },
  // The skills of the project for a role (`docs/skills.md`): the `/` menu of a session.
  { method: "GET", path: `${P}/skills`, auth: "device" },
  { method: "POST", path: `${P}/skills/accept`, auth: "device" },
  // A person writes a skill of the project or the node in the form (`docs/skills.md`, "Writing a skill").
  { method: "GET", path: `${P}/skills/edit`, auth: "device" },
  { method: "POST", path: `${P}/skills/save`, auth: "device" },
  // The project's pipelines (`docs/pipelines.md`): read, checked by the engine, saved by the person; the agent's
  // proposals accepted or dropped by the person. `check` is a literal and comes before `{name}`.
  { method: "GET", path: `${P}/pipelines`, auth: "device" },
  { method: "POST", path: `${P}/pipelines`, auth: "device" },
  { method: "POST", path: `${P}/pipelines/check`, auth: "device" },
  { method: "GET", path: `${P}/pipelines/{name}`, auth: "device" },
  { method: "GET", path: `${P}/pipelines/{name}/versions/{n}`, auth: "device" },
  { method: "GET", path: `${P}/proposals/{name}`, auth: "device" },
  { method: "POST", path: `${P}/proposals/{name}/accept`, auth: "device" },
  { method: "POST", path: `${P}/proposals/{name}/discard`, auth: "device" },
  // The analyzer of the project (TASK-JVAR): what it keeps of the Backlog, a person's requests and its settings.
  { method: "GET", path: `${P}/analysis`, auth: "device" },
  { method: "POST", path: `${P}/analysis`, auth: "device" },
  { method: "POST", path: `${P}/analysis/stop`, auth: "device" },
  { method: "GET", path: `${P}/analysis/{key}`, auth: "device" },
  // The project's Queue and its Autostart (TASK-NBWQ): a person's, from a paired device.
  { method: "GET", path: `${P}/queue`, auth: "device" },
  { method: "POST", path: `${P}/queue`, auth: "device" },
  { method: "GET", path: `${P}/tasks`, auth: "device" },
  { method: "POST", path: `${P}/tasks`, auth: "device" },
  { method: "GET", path: `${P}/tasks/{key}`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/comments`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/publish`, auth: "device" },
  // A person's approval of a task an agent made or changed, as `kodel task approve` does.
  { method: "POST", path: `${P}/tasks/{key}/approve`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/start`, auth: "device" },
  // The node's MCP access (`web/mcp-access.ts`): the person's, from the window, like `kodel web token`; a token never
  // reaches it. `mcp-access` and `mcp-tokens` are literals of their own, not under `/v1/node/mcp`.
  { method: "GET", path: "/v1/node/mcp-access", auth: "device" },
  { method: "POST", path: "/v1/node/mcp-tokens", auth: "device" },
  { method: "POST", path: "/v1/node/mcp-tokens/{token}", auth: "device" },
  { method: "DELETE", path: "/v1/node/mcp-tokens/{token}", auth: "device" },
  // The settings of the node and its projects (TASK-9W9E, `docs/settings.md`): the person's, from the window; a
  // manager only proposes, through its own tools.
  // Usage data (`docs/telemetry.md`): the person's answer is a setting; here a window reads the state, hands its events
  // over for kodel's receiver and asks for a deletion under its own id.
  { method: "GET", path: "/v1/telemetry", auth: "device" },
  { method: "POST", path: "/v1/telemetry/events", auth: "device" },
  { method: "POST", path: "/v1/telemetry/delete", auth: "device" },
  { method: "GET", path: "/v1/settings", auth: "device" },
  { method: "POST", path: "/v1/settings", auth: "device" },
  // The automations of the node (`docs/automations.md`): what an agent nobody watches is told, so a person's only.
  { method: "GET", path: "/v1/automations", auth: "device" },
  { method: "POST", path: "/v1/automations", auth: "device" },
  { method: "GET", path: "/v1/automations/{automation}", auth: "device" },
  { method: "POST", path: "/v1/automations/{automation}", auth: "device" },
  { method: "DELETE", path: "/v1/automations/{automation}", auth: "device" },
  { method: "POST", path: "/v1/automations/{automation}/enabled", auth: "device" },
  { method: "POST", path: "/v1/automations/{automation}/run", auth: "device" },
  { method: "GET", path: "/v1/automations/{automation}/starts/{start}", auth: "device" },
  { method: "POST", path: "/v1/automations/{automation}/starts/{start}/stop", auth: "device" },
  { method: "POST", path: "/v1/automations/{automation}/starts/{start}/seen", auth: "device" },
  { method: "GET", path: `${A}/starts/{start}/artifacts/{artifact}/content`, auth: "device" },
  { method: "GET", path: "/v1/settings/proposals", auth: "device" },
  // The skills agents proposed (`docs/skills.md`): a person accepts or drops each.
  { method: "GET", path: "/v1/skills/proposals", auth: "device" },
  { method: "POST", path: "/v1/skills/proposals/{proposal}/accept", auth: "device" },
  { method: "POST", path: "/v1/skills/proposals/{proposal}/discard", auth: "device" },
  { method: "GET", path: "/v1/settings/proposals/{proposal}", auth: "device" },
  { method: "POST", path: "/v1/settings/proposals/{proposal}/accept", auth: "device" },
  { method: "POST", path: "/v1/settings/proposals/{proposal}/discard", auth: "device" },
  // The node's manager over MCP: a token and nothing else, served while MCP access is on.
  { method: "POST", path: "/v1/node/mcp", auth: "token" },
  { method: "GET", path: "/v1/node/mcp", auth: "token" },
  { method: "DELETE", path: "/v1/node/mcp", auth: "token" },
] as const satisfies readonly ScopeRoute[];

export type Route = (typeof SCOPE)[number];
type KeyOf<T> = T extends { method: infer M extends string; path: infer A extends string }
  ? `${M} ${A}`
  : never;
/** A route as `<METHOD> <path pattern>`, the key the server dispatches on. */
export type RouteKey = KeyOf<Route>;

export const routeKey = (r: ScopeRoute): RouteKey => `${r.method} ${r.path}` as RouteKey;

/** The routes the event streams and the MCP endpoints are: served on the socket, not by the handler. */
export const STREAM_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/events",
  "GET /v1/managers/{manager}/events",
  "GET /v1/node/plugins/dev/{plugin}/sessions/{session}/events",
  `GET ${R}/agent/events`,
  `GET ${R}/feed/events`,
  `GET ${W}/events`,
]);
/** The routes taken only as a WebSocket upgrade: a page's Origin is checked on them as on a write. */
export const UPGRADE_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/managers/{manager}/voice",
  "GET /v1/voice",
  "GET /v1/projects/{id}/runs/{run}/agent/screen/{plugin}",
  "GET /v1/projects/{id}/workers/{wid}/screen/{plugin}",
  "GET /v1/projects/{id}/workspaces/{ws}/screen/{plugin}",
  "GET /v1/projects/{id}/workspaces/{ws}/terminals/{term}/io",
]);
/** The WebSocket of a person's shell in a workspace (`server.ts`, `terminalUpgrade`, TASK-7GGE). */
export const TERMINAL_UPGRADES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/projects/{id}/workspaces/{ws}/terminals/{term}/io",
]);
/**
 * The WebSockets of a plugin's screen (`server.ts`, `screenUpgrade`): the rest of `UPGRADE_ROUTES`, but for the
 * terminal's, is the voice's.
 */
export const SCREEN_UPGRADES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/projects/{id}/runs/{run}/agent/screen/{plugin}",
  "GET /v1/projects/{id}/workers/{wid}/screen/{plugin}",
  "GET /v1/projects/{id}/workspaces/{ws}/screen/{plugin}",
]);
/** The routes of the voice: answered by the node's voice (`voice/node-voice.ts`, `voice/talks.ts`). */
export const VOICE_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/managers/{manager}/voice/talks",
  "GET /v1/node/voice",
  "DELETE /v1/node/voice/{provider}",
  "POST /v1/node/voice/{provider}/sample",
  "POST /v1/node/voice/{provider}/models",
]);
/** The routes of dictation: answered by the node's dictation (`voice/dictation.ts`). */
export const DICTATION_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/dictation",
  "POST /v1/node/dictation",
  "POST /v1/node/dictation/check",
  "POST /v1/dictation",
  "POST /v1/dictation/{recording}/audio",
  "POST /v1/dictation/{recording}/finish",
  "DELETE /v1/dictation/{recording}",
]);
/** The routes taken only as a connection upgrade, by the server (`server.ts`): the tunnel of a forwarded port. */
export const TUNNEL_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/forwards/{forward}/tunnel`,
]);
/** The person's commands as calls: audited, with the project looked up in the registry (`handler.ts`). */
export const ADMIN_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/engines",
  "GET /v1/node/settings",
  "GET /v1/node/github",
  "POST /v1/node/github/connect",
  "POST /v1/node/github/disconnect",
  "GET /v1/node/github/repos",
  "POST /v1/projects/check",
  "POST /v1/projects/clone",
  "POST /v1/projects",
  `DELETE ${P}`,
  `GET ${P}/settings`,
  `POST ${P}/task-sources`,
  `POST ${P}/serve-start`,
]);
/** The routes of a project's plugins and its secrets: answered by the node's plugins port, `web/plugins.ts`. */
export const PLUGIN_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/plugins`,
  `POST ${P}/plugins`,
  `DELETE ${P}/plugins/{plugin}`,
  `POST ${P}/plugins/{plugin}/update`,
  `POST ${P}/plugins/{plugin}/options`,
  `POST ${P}/plugins/{plugin}/trust`,
  `POST ${P}/plugins/{plugin}/untrust`,
  `POST ${P}/plugins/{plugin}/permissions`,
  `GET ${P}/plugins/{plugin}/auth`,
  `POST ${P}/plugins/{plugin}/secrets`,
  `DELETE ${P}/plugins/{plugin}/secrets/{field}`,
  `POST ${P}/plugins/{plugin}/sign-ins/{name}/start`,
  `POST ${P}/plugins/{plugin}/sign-ins/{name}/sign-out`,
  `POST ${P}/plugins/{plugin}/sign-ins/{name}/client`,
  `GET ${P}/plugins/doctor`,
  `POST ${P}/sources/{source}/policies`,
  `POST ${P}/source-query/fields`,
  `POST ${P}/source-query/values`,
  `POST ${P}/source-query/count`,
  `POST ${P}/sources/{source}/selection`,
  `GET ${P}/secrets`,
  `POST ${P}/secrets`,
  `DELETE ${P}/secrets/{name}`,
]);
/** The routes of the node's connectors and its secrets: answered by the node's connectors port, `web/connectors.ts`. */
export const CONNECTOR_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/connectors",
  "POST /v1/node/connectors",
  "DELETE /v1/node/connectors/{connector}",
  "POST /v1/node/connectors/{connector}/probe",
  "POST /v1/node/connectors/{connector}/approve",
  "POST /v1/node/connectors/{connector}/unapprove",
  "POST /v1/node/connectors/{connector}/manager",
  "DELETE /v1/node/connectors/{connector}/manager",
  "GET /v1/node/secrets",
  "POST /v1/node/secrets",
  "DELETE /v1/node/secrets/{name}",
  `GET ${P}/connectors`,
  `POST ${P}/connectors/{connector}/grant`,
  `DELETE ${P}/connectors/{connector}/grant`,
]);
/** The routes of the node's sandbox and the workspace setups: answered by `web/sandbox.ts` (TASK-8K3T). */
export const SANDBOX_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/sandbox",
  "GET /v1/node/registries",
  "POST /v1/node/registries",
  "DELETE /v1/node/registries/{host}",
  "GET /v1/node/engines/{engine}/login",
  "POST /v1/node/engines/{engine}/login",
  "DELETE /v1/node/engines/{engine}/login",
  `GET ${P}/workspace-setups`,
  `POST ${P}/workspace-setups`,
  `POST ${P}/workspace-setups/try`,
  `GET ${P}/workspace-setups/try/{try}`,
  `DELETE ${P}/workspace-setups/try/{try}`,
  `POST ${P}/workspace-setups/{setup}`,
  `DELETE ${P}/workspace-setups/{setup}`,
  `GET ${P}/workspaces/{ws}/setup-log`,
]);
/** The routes of the plugins installed on the node: answered by `web/installed.ts` (TASK-Y5R7). */
export const INSTALLED_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/plugins/installed",
  "POST /v1/node/plugins/installed",
  "GET /v1/node/plugins/installed/{plugin}",
  "DELETE /v1/node/plugins/installed/{plugin}",
  "POST /v1/node/plugins/installed/{plugin}/trust",
  "POST /v1/node/plugins/installed/{plugin}/untrust",
  "POST /v1/node/plugins/installed/{plugin}/permissions",
  "POST /v1/node/plugins/installed/{plugin}/options",
  "POST /v1/node/plugins/installed/{plugin}/update",
  "GET /v1/node/plugins/installed/{plugin}/sidecar",
  "POST /v1/node/plugins/installed/{plugin}/sidecar",
  "POST /v1/node/plugins/installed/{plugin}/sidecar/cancel",
  "POST /v1/node/plugins/installed/{plugin}/projects/{project}",
  "DELETE /v1/node/plugins/installed/{plugin}/projects/{project}",
  "POST /v1/node/catalog/{plugin}/install",
]);
/** The routes of the feedback to the kodel developers but its upload: answered by `web/feedback.ts`. */
export const FEEDBACK_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/feedback",
  "POST /v1/node/feedback",
  "DELETE /v1/node/feedback/drafts/{draft}",
  "GET /v1/node/feedback/{request}",
  "DELETE /v1/node/feedback/{request}",
  "POST /v1/node/feedback/{request}/messages",
]);
/** The routes of the plugins developed on the node: answered by `web/plugin-dev.ts` (TASK-YX58). */
export const PLUGIN_DEV_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/plugins/proposals",
  "DELETE /v1/node/plugins/proposals/{proposal}",
  "GET /v1/node/plugins/dev",
  "POST /v1/node/plugins/dev",
  "GET /v1/node/plugins/dev/{plugin}",
  "POST /v1/node/plugins/dev/{plugin}/accept",
  "GET /v1/node/plugins/dev/{plugin}/versions",
  "POST /v1/node/plugins/dev/{plugin}/restore",
  "GET /v1/node/plugins/dev/{plugin}/sessions",
  "POST /v1/node/plugins/dev/{plugin}/sessions",
  "GET /v1/node/plugins/dev/{plugin}/sessions/{session}",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/send",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/stop",
]);
/** The routes of a project's analyzer: answered by the node's analyzer (`node/analyzer.ts`, TASK-JVAR). */
export const ANALYSIS_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/analysis`,
  `POST ${P}/analysis`,
  `POST ${P}/analysis/stop`,
  `GET ${P}/analysis/{key}`,
]);
/** The routes of the plugin catalog (TASK-Y5R7): answered from the node's copy (`web/catalog.ts`). */
export const CATALOG_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/catalog",
  "GET /v1/node/catalog/{plugin}",
  "GET /v1/node/catalog/{plugin}/text",
  "GET /v1/node/catalog-assets/{sha256}",
]);
/** The routes of a project's Queue: answered by the node's Queue service (`node/queue-service.ts`, TASK-NBWQ). */
export const QUEUE_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/queue`,
  `POST ${P}/queue`,
]);
/**
 * The routes whose body is a file's bytes: the one exception to "a write is JSON". The server asks the handler
 * before it reads the body, and the handler reads it as a stream.
 */
export const UPLOAD_ROUTES: ReadonlySet<RouteKey> = new Set([
  `POST ${W}/attachments`,
  "POST /v1/managers/{manager}/attachments",
  "POST /v1/drafts/{draft}/attachments",
  "POST /v1/node/feedback/{request}/files",
]);
export const isMcpRoute = (key: RouteKey): boolean => key.endsWith(" /v1/node/mcp");
/** The routes of the node's MCP access: answered by `web/mcp-access.ts`. */
export const MCP_ACCESS_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/mcp-access",
  "POST /v1/node/mcp-tokens",
  "POST /v1/node/mcp-tokens/{token}",
  "DELETE /v1/node/mcp-tokens/{token}",
]);

/** The routes of the automations: answered by `web/automations.ts`. */
export const isAutomationRoute = (key: RouteKey): boolean => key.includes(" /v1/automations");

/** The routes of the settings (TASK-9W9E): answered by the node's settings service. */
export const TELEMETRY_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/telemetry",
  "POST /v1/telemetry/events",
  "POST /v1/telemetry/delete",
]);

export const SETTINGS_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/settings",
  "POST /v1/settings",
  "GET /v1/settings/proposals",
  "GET /v1/settings/proposals/{proposal}",
  "POST /v1/settings/proposals/{proposal}/accept",
  "POST /v1/settings/proposals/{proposal}/discard",
]);

/**
 * Whether a `{name}` of the address, decoded, could be read as a path (`..`, a separator, a control character): no id,
 * name, key or number of the node's is one, and a route that puts its name into a path would leave its folder with it.
 * `matchRoute` decodes every `{name}`, so a route that does so refuses such a name itself.
 */
export function pathLikeParam(value: string): boolean {
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type RouteMatch =
  | { found: true; route: Route; key: RouteKey; params: Record<string, string> }
  | { found: false; status: 404 | 405 };

const segmentsOf = (path: string): string[] => (path === "/" ? [] : path.slice(1).split("/"));

const COMPILED = SCOPE.map((route) => ({ route, parts: segmentsOf(route.path) }));

/** The route a request is for, with the decoded `{name}`s; HEAD is matched as GET. */
export function matchRoute(method: string, path: string): RouteMatch {
  const asked = method === "HEAD" ? "GET" : method;
  const parts = segmentsOf(path);
  let pathKnown = false;
  for (const { route, parts: pattern } of COMPILED) {
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length && ok; i++) {
      const want = pattern[i] ?? "";
      const got = parts[i] ?? "";
      if (want.startsWith("{")) {
        let value: string;
        try {
          value = decodeURIComponent(got);
        } catch {
          value = "";
        }
        if (value === "") ok = false;
        else params[want.slice(1, -1)] = value;
      } else if (want !== got) ok = false;
    }
    if (!ok) continue;
    pathKnown = true;
    if (route.method === asked) return { found: true, route, key: routeKey(route), params };
  }
  return { found: false, status: pathKnown ? 405 : 404 };
}
