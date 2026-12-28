/**
 * The name of every write a window makes, by its route (`docs/telemetry.md`). Usage data carries the name and never the
 * path: a path holds the ids of projects and the keys of tasks. A route that is not counted says why; a test compares
 * this table with the node's own (`packages/cli/src/web/scope.ts`), so a new route cannot be forgotten.
 */

export type RouteRule = string | { not_counted: string };

const CHECK = { not_counted: "a check before the action, which is counted itself" } as const;
const FORM = { not_counted: "a form reads what it offers" } as const;
const PART = { not_counted: "a part of an action that is counted once" } as const;
const TOKEN = { not_counted: "an MCP client's call, not a person's" } as const;
const SELF = { not_counted: "the usage data itself" } as const;

const P = "/v1/projects/{id}";
const R = `${P}/runs/{run}`;
const W = `${P}/workers/{wid}`;
const DEV = "/v1/node/plugins/dev";
const INSTALLED = "/v1/node/plugins/installed";

export const ROUTE_ACTIONS = {
  "POST /v1/pair": "device_pair",
  "POST /v1/pair/code": "pair_code_create",
  "POST /v1/node/autostart": "node_autostart_set",
  [`POST ${P}/autostart`]: "project_autostart_set",
  "POST /v1/automations": "automation_create",
  "POST /v1/automations/{automation}": "automation_change",
  "DELETE /v1/automations/{automation}": "automation_delete",
  "POST /v1/automations/{automation}/enabled": "automation_set",
  "POST /v1/automations/{automation}/run": "automation_run",
  "POST /v1/automations/{automation}/starts/{start}/stop": "automation_stop",
  "POST /v1/automations/{automation}/starts/{start}/seen": {
    not_counted: "the window marks a result as seen by itself; its panel is counted",
  },
  "POST /v1/managers": "manager_start",
  "POST /v1/managers/{manager}/send": "manager_send",
  "POST /v1/managers/{manager}/attachments": "file_attach",
  "DELETE /v1/managers/{manager}/attachments/{att}": "file_detach",
  "POST /v1/drafts/{draft}/attachments": "file_attach",
  "DELETE /v1/drafts/{draft}/attachments/{att}": "file_detach",
  "POST /v1/managers/{manager}/interrupt": "manager_interrupt",
  "POST /v1/managers/{manager}/options": "manager_options_set",
  "POST /v1/managers/{manager}/stop": "manager_stop",
  "DELETE /v1/node/voice/{provider}": "voice_provider_remove",
  "POST /v1/node/voice/{provider}/sample": "voice_sample_play",
  "POST /v1/node/voice/{provider}/models": FORM,
  "POST /v1/node/dictation": "dictation_settings_set",
  "POST /v1/node/dictation/check": "dictation_check",
  "POST /v1/dictation": "dictation_start",
  "POST /v1/dictation/{recording}/audio": PART,
  "POST /v1/dictation/{recording}/finish": "dictation_finish",
  "DELETE /v1/dictation/{recording}": "dictation_cancel",
  "POST /v1/node/github/connect": "github_connect",
  "POST /v1/node/github/disconnect": "github_disconnect",
  "POST /v1/node/registries": "registry_sign_in",
  "DELETE /v1/node/registries/{host}": "registry_sign_out",
  "POST /v1/node/engines/{engine}/login": "engine_sign_in",
  "DELETE /v1/node/engines/{engine}/login": "engine_sign_in_cancel",
  "POST /v1/node/update": "node_update",
  "POST /v1/node/feedback": "feedback_send",
  "DELETE /v1/node/feedback/drafts/{draft}": "feedback_draft_discard",
  "DELETE /v1/node/feedback/{request}": "feedback_delete",
  "POST /v1/node/feedback/{request}/messages": "feedback_reply",
  "POST /v1/node/feedback/{request}/files": "file_attach",
  "POST /v1/projects/check": CHECK,
  "POST /v1/projects/clone": "project_clone",
  "POST /v1/projects": "project_add",
  [`DELETE ${P}`]: "project_remove",
  [`POST ${P}/task-sources`]: "task_sources_set",
  [`POST ${P}/serve-start`]: "serve_rules_set",
  [`POST ${P}/plugins`]: "plugin_add",
  [`DELETE ${P}/plugins/{plugin}`]: "plugin_remove",
  [`POST ${P}/plugins/{plugin}/update`]: "plugin_update",
  [`POST ${P}/plugins/{plugin}/options`]: "plugin_options_set",
  [`POST ${P}/plugins/{plugin}/trust`]: "plugin_trust",
  [`POST ${P}/plugins/{plugin}/untrust`]: "plugin_untrust",
  [`POST ${P}/plugins/{plugin}/permissions`]: "plugin_permissions_set",
  [`POST ${P}/plugins/{plugin}/secrets`]: "plugin_secret_set",
  [`DELETE ${P}/plugins/{plugin}/secrets/{field}`]: "plugin_secret_remove",
  [`POST ${P}/plugins/{plugin}/sign-ins/{name}/start`]: "plugin_sign_in",
  [`POST ${P}/plugins/{plugin}/sign-ins/{name}/sign-out`]: "plugin_sign_out",
  [`POST ${P}/plugins/{plugin}/sign-ins/{name}/client`]: "plugin_sign_in_client_set",
  "POST /v1/node/connectors": "connector_add",
  "DELETE /v1/node/connectors/{connector}": "connector_remove",
  "POST /v1/node/connectors/{connector}/probe": "connector_check",
  "POST /v1/node/connectors/{connector}/approve": "connector_approve",
  "POST /v1/node/connectors/{connector}/unapprove": "connector_unapprove",
  "POST /v1/node/connectors/{connector}/manager": "connector_grant_manager",
  "DELETE /v1/node/connectors/{connector}/manager": "connector_revoke_manager",
  [`POST ${INSTALLED}`]: "plugin_install",
  [`DELETE ${INSTALLED}/{plugin}`]: "plugin_uninstall",
  [`POST ${INSTALLED}/{plugin}/trust`]: "plugin_trust",
  [`POST ${INSTALLED}/{plugin}/untrust`]: "plugin_untrust",
  [`POST ${INSTALLED}/{plugin}/permissions`]: "plugin_permissions_set",
  [`POST ${INSTALLED}/{plugin}/options`]: "plugin_options_set",
  [`POST ${INSTALLED}/{plugin}/sidecar`]: "plugin_sidecar_install",
  [`POST ${INSTALLED}/{plugin}/sidecar/cancel`]: "plugin_sidecar_cancel",
  [`POST ${INSTALLED}/{plugin}/update`]: "plugin_update",
  [`POST ${INSTALLED}/{plugin}/projects/{project}`]: "plugin_enable",
  [`DELETE ${INSTALLED}/{plugin}/projects/{project}`]: "plugin_disable",
  "DELETE /v1/node/plugins/proposals/{proposal}": "plugin_proposal_discard",
  [`POST ${DEV}`]: "plugin_dev_create",
  [`POST ${DEV}/{plugin}/accept`]: "plugin_dev_accept",
  [`POST ${DEV}/{plugin}/restore`]: "plugin_dev_restore",
  [`POST ${DEV}/{plugin}/sessions`]: "plugin_dev_session_start",
  [`POST ${DEV}/{plugin}/sessions/{session}/send`]: "plugin_dev_session_send",
  [`POST ${DEV}/{plugin}/sessions/{session}/interrupt`]: "plugin_dev_session_interrupt",
  [`POST ${DEV}/{plugin}/sessions/{session}/stop`]: "plugin_dev_session_stop",
  "POST /v1/node/catalog/{plugin}/install": "plugin_install",
  "POST /v1/node/secrets": "node_secret_set",
  "DELETE /v1/node/secrets/{name}": "node_secret_remove",
  [`POST ${P}/connectors/{connector}/grant`]: "connector_grant",
  [`DELETE ${P}/connectors/{connector}/grant`]: "connector_revoke",
  [`POST ${P}/sources/{source}/policies`]: "task_source_policies_set",
  [`POST ${P}/source-query/fields`]: FORM,
  [`POST ${P}/source-query/values`]: FORM,
  [`POST ${P}/source-query/count`]: FORM,
  [`POST ${P}/sources/{source}/selection`]: "task_source_selection_set",
  [`POST ${P}/secrets`]: "project_secret_set",
  [`DELETE ${P}/secrets/{name}`]: "project_secret_remove",
  [`POST ${R}/places/{plugin}/call`]: { not_counted: "a plugin's own page made the call" },
  [`POST ${R}/ask`]: "run_ask",
  [`POST ${R}/comments`]: "gate_comment_add",
  [`DELETE ${R}/comments`]: "gate_comment_remove",
  [`POST ${R}/decisions/check`]: CHECK,
  [`POST ${R}/decisions`]: "gate_decide",
  [`POST ${R}/answers/check`]: CHECK,
  [`POST ${R}/answers`]: "question_answer",
  [`POST ${R}/ack/check`]: CHECK,
  [`POST ${R}/ack`]: "run_ack",
  [`POST ${R}/pipeline-change/accept`]: "pipeline_change_accept",
  [`POST ${R}/pipeline-change/discard`]: "pipeline_change_discard",
  [`POST ${R}/cancel/check`]: CHECK,
  [`POST ${R}/cancel/decide`]: "run_cancel",
  [`POST ${R}/stop`]: "run_stop",
  [`POST ${R}/intervene`]: "run_intervene",
  [`POST ${R}/override/check`]: CHECK,
  [`POST ${R}/override`]: "check_override",
  [`POST ${R}/rerun/check`]: CHECK,
  [`POST ${R}/rerun`]: "checks_rerun",
  [`POST ${R}/skip/check`]: CHECK,
  [`POST ${R}/skip`]: "step_skip",
  [`POST ${R}/task`]: "run_link_task",
  [`POST ${R}/agent/stop`]: "agent_stop",
  [`POST ${R}/agent/restart`]: "agent_restart",
  [`POST ${R}/agent/interrupt`]: "agent_interrupt",
  [`POST ${R}/agent/send`]: "agent_send",
  [`POST ${R}/agent/question`]: "agent_question_answer",
  [`POST ${P}/repositories`]: "repository_add",
  [`POST ${P}/repositories/{name}`]: "repository_change",
  [`DELETE ${P}/repositories/{name}`]: "repository_remove",
  [`POST ${P}/forwards/{forward}/link`]: "port_open",
  [`POST ${P}/forwards/{forward}/close`]: "port_close",
  [`POST ${P}/forwards/{forward}/share`]: "port_share",
  [`POST ${P}/forwards/{forward}/unshare`]: "port_unshare",
  [`POST ${P}/workspace-setups`]: "workspace_setup_add",
  [`POST ${P}/workspace-setups/try`]: "workspace_setup_try",
  [`DELETE ${P}/workspace-setups/try/{try}`]: "workspace_setup_try_stop",
  [`POST ${P}/workspace-setups/{setup}`]: "workspace_setup_change",
  [`DELETE ${P}/workspace-setups/{setup}`]: "workspace_setup_remove",
  [`DELETE ${P}/workspaces/{ws}`]: "workspace_remove",
  [`POST ${P}/workspaces/{ws}/screens/{plugin}/start`]: "plugin_screen_start",
  [`POST ${P}/workspaces/{ws}/terminals`]: "terminal_open",
  [`DELETE ${P}/workspaces/{ws}/terminals/{term}`]: "terminal_close",
  [`POST ${P}/workers`]: "session_start",
  [`POST ${W}/send`]: "session_send",
  [`POST ${W}/attachments`]: "file_attach",
  [`DELETE ${W}/attachments/{att}`]: "file_detach",
  [`POST ${W}/interrupt`]: "session_interrupt",
  [`POST ${W}/model`]: "session_model_set",
  [`POST ${W}/stop`]: "session_stop",
  [`POST ${W}/task`]: "session_link_task",
  [`POST ${P}/skills/accept`]: "skill_accept",
  [`POST ${P}/skills/save`]: "skill_save",
  [`POST ${P}/pipelines`]: "pipeline_save",
  [`POST ${P}/pipelines/check`]: CHECK,
  [`POST ${P}/proposals/{name}/accept`]: "pipeline_proposal_accept",
  [`POST ${P}/proposals/{name}/discard`]: "pipeline_proposal_discard",
  [`POST ${P}/analysis`]: "analysis_start",
  [`POST ${P}/analysis/stop`]: "analysis_stop",
  [`POST ${P}/queue`]: "queue_change",
  [`POST ${P}/tasks`]: "task_create",
  [`POST ${P}/tasks/{key}/comments`]: "task_comment",
  [`POST ${P}/tasks/{key}/publish`]: "task_publish",
  [`POST ${P}/tasks/{key}/approve`]: "task_approve",
  [`POST ${P}/tasks/{key}/start`]: "task_start",
  "POST /v1/node/mcp-tokens": "mcp_token_add",
  "POST /v1/node/mcp-tokens/{token}": "mcp_token_change",
  "DELETE /v1/node/mcp-tokens/{token}": "mcp_token_revoke",
  "POST /v1/settings": "settings_change",
  "POST /v1/skills/proposals/{proposal}/accept": "skill_proposal_accept",
  "POST /v1/skills/proposals/{proposal}/discard": "skill_proposal_discard",
  "POST /v1/settings/proposals/{proposal}/accept": "settings_proposal_accept",
  "POST /v1/settings/proposals/{proposal}/discard": "settings_proposal_discard",
  "POST /v1/node/mcp": TOKEN,
  "DELETE /v1/node/mcp": TOKEN,
  "POST /v1/telemetry/events": SELF,
  "POST /v1/telemetry/delete": SELF,
} as const satisfies Readonly<Record<string, RouteRule>>;

/** The connections a window opens as a WebSocket: they are no writes, so the client cannot count them as it does those. */
export const SOCKET_ACTIONS = {
  "GET /v1/managers/{manager}/voice": "voice_talk",
  "GET /v1/voice": "voice_talk",
  [`GET ${R}/agent/screen/{plugin}`]: "plugin_screen_open",
  [`GET ${W}/screen/{plugin}`]: "plugin_screen_open",
  [`GET ${P}/workspaces/{ws}/screen/{plugin}`]: "plugin_screen_open",
  [`GET ${P}/workspaces/{ws}/terminals/{term}/io`]: {
    not_counted: "the shell is counted when it is opened (terminal_open)",
  },
} as const satisfies Readonly<Record<string, RouteRule>>;

/** What the desktop app does itself, through its own commands and not through a node. */
export const APP_ACTIONS = [
  "app_node_setup",
  "app_node_start",
  "app_node_pair",
  "app_node_install_ssh",
  "app_node_select",
  "app_node_forget",
  "app_window_open",
  "app_update_install",
  "app_cli_install",
  "app_folder_pick",
] as const;

type Named<T> = Extract<T[keyof T], string>;
export type RouteAction = Named<typeof ROUTE_ACTIONS>;
export type SocketAction = Named<typeof SOCKET_ACTIONS>;
export type AppAction = (typeof APP_ACTIONS)[number];
export type Action = RouteAction | SocketAction | AppAction | "other";

const names = (table: Readonly<Record<string, RouteRule>>): string[] =>
  Object.values(table).filter((rule): rule is string => typeof rule === "string");

/** Every action there is, each once, in the order of the tables. */
export const ACTIONS: readonly Action[] = [
  ...new Set([...names(ROUTE_ACTIONS), ...names(SOCKET_ACTIONS), ...APP_ACTIONS, "other"]),
] as Action[];

interface Template {
  method: string;
  parts: string[];
  rule: RouteRule;
}

const templatesOf = (table: Readonly<Record<string, RouteRule>>): Template[] =>
  Object.entries(table).map(([key, rule]) => {
    const [method, path] = key.split(" ") as [string, string];
    return { method, parts: path.split("/"), rule };
  });

const TEMPLATES = [...templatesOf(ROUTE_ACTIONS), ...templatesOf(SOCKET_ACTIONS)];

/** The action of a call: a literal part of a route wins over a parameter; `undefined` for a call that is not counted. */
export function actionOf(method: string, path: string): Action | undefined {
  const parts = (path.split("?")[0] ?? "").split("/");
  let best: { literals: number; rule: RouteRule } | undefined;
  for (const t of TEMPLATES) {
    if (t.method !== method || t.parts.length !== parts.length) continue;
    let literals = 0;
    const fits = t.parts.every((part, i) => {
      if (part.startsWith("{")) return parts[i] !== "";
      literals++;
      return part === parts[i];
    });
    if (fits && (best === undefined || literals > best.literals)) best = { literals, rule: t.rule };
  }
  if (best === undefined) return "other";
  return typeof best.rule === "string" ? (best.rule as Action) : undefined;
}
