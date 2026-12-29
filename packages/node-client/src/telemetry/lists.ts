/**
 * The closed lists of usage data (`docs/telemetry.md`): every word an event may carry is here, in `actions.ts` or in the
 * catalog of the settings. A value that is in no list is sent as `other`, never as itself.
 */
import { SETTINGS } from "@kodel-ai/pipeline-core/settings";

/** What a window shows in its middle, its panels, and the desktop's screens before a node is open. */
export const SCREENS = [
  "home",
  "run",
  "work",
  "step",
  "manager",
  "worker",
  "tasks",
  "settings",
  "node_settings",
  "node_add",
  "task_new",
  "onboarding",
  "pipelines",
  "pipeline",
  "pipeline_new",
  "pipeline_proposal",
  "plugins",
  "plugin",
  "automations",
  "artifact",
  "panel_automation",
  "panel_automation_form",
  "panel_automation_start",
  "panel_task",
  "panel_run",
  "panel_step",
  "panel_file",
  "panel_workspace",
  "panel_files",
  "panel_history",
  "panel_terminal",
  "panel_browser",
  "panel_plugin",
  "panel_skill",
  "panel_skill_proposal",
  "panel_pipeline_change",
  "panel_feedback",
  "app_consent",
  "app_first_run",
  "app_choose_node",
  "app_connecting",
  "app_node_down",
  "usage_details",
] as const;
export type Screen = (typeof SCREENS)[number];

/** The sections of the settings and the tabs of Plugins. */
export const SECTIONS = [
  "tasks",
  "sources",
  "plugins",
  "pipelines",
  "agents",
  "runs",
  "rights",
  "history",
  "analyzer",
  "queue",
  "repositories",
  "workspaces",
  "secrets",
  "connectors",
  "skills",
  "remove",
  "readiness",
  "proposals",
  "sandbox",
  "github",
  "folder",
  "ports",
  "devices",
  "mcp",
  "manager",
  "voice",
  "usage",
  "kodel",
  "app",
  "browse",
  "installed",
  "develop",
  "other",
] as const;
export type Section = (typeof SECTIONS)[number];

/** The steps of the first run, in their order, and what is picked at each. */
export const ONBOARDING_STEPS = [
  "consent",
  "where",
  "node_ready",
  "project",
  "project_added",
  "tasks_from",
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export const ONBOARDING_CHOICES = [
  "this_computer",
  "pair",
  "install_ssh",
  "folder",
  "clone",
  "tracker",
  "first_task",
] as const;
export type OnboardingChoice = (typeof ONBOARDING_CHOICES)[number];

/** Dialogs and wizards: what a person opens and may leave. */
export const DIALOGS = [
  "agent_restart",
  "agent_stop",
  "ask_agent",
  "automation_enable",
  "automation_run",
  "dictation_remove",
  "engine_sign_in",
  "gate_comment",
  "gate_decide",
  "mcp_token_edit",
  "mcp_token_revoke",
  "node_pair",
  "node_ssh",
  "registry_sign_in",
  "run_cancel",
  "run_stop",
  "session_start",
  "task_link",
  "task_new",
  "task_start",
  "task_start_blocked",
  "voice_provider_remove",
] as const;
export type Dialog = (typeof DIALOGS)[number];

/** Controls that make no call to the node: `data-track` of the element names one. */
export const CONTROLS = [
  "project_switch",
  "node_switch",
  "sessions_fold",
  "menu_open",
  "theme_switch",
  "copy",
  "panel_close",
  "panel_back",
  "tab_switch",
  "filter_change",
  "external_link",
  "usage_details",
  "usage_settings",
  "tracker_connect",
  "first_task",
  "pulls_setup",
  "step_add",
  "step_push",
] as const;
export type Control = (typeof CONTROLS)[number];

export const ENGINES = ["claude", "codex", "opencode", "other"] as const;
export type Engine = (typeof ENGINES)[number];

/** What an action chose, where the choice itself answers a question: the engine, the verdict, the kind of change. */
export const CHOICES = [
  "approved",
  "rejected",
  "resumed",
  ...(["claude", "codex", "opencode"] as const),
  "on",
  "off",
  "queue_add",
  "queue_remove",
  "queue_pin",
  "queue_unpin",
  "queue_hold",
  "queue_release",
  "queue_autostart",
  "queue_dispatcher",
  "other",
] as const;
export type Choice = (typeof CHOICES)[number];

export const SETTING_IDS: readonly string[] = [...SETTINGS.map((s) => s.id), "other"];

export const OUTCOMES = ["completed", "failed", "canceled"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** How a start of an automation ended; `skipped`: it never began. */
export const AUTOMATION_OUTCOMES = [
  "done",
  "nothing",
  "failed",
  "no_result",
  "skipped",
  "stopped",
] as const;

export const STEP_KINDS = ["agent", "command", "human", "pr", "ci", "merge", "other"] as const;
export const CHECK_KINDS = [
  "diff",
  "command",
  "result",
  "agent",
  "attachment",
  "pr_current",
  "ci_green",
  "other",
] as const;

/**
 * What a completed run left when it ended, by the furthest it got: `uncommitted` changed files with no commit,
 * `unknown` is a run whose journal does not say (the project keeps no patches).
 */
export const RUN_RESULTS = [
  "merged",
  "pull_request",
  "committed",
  "uncommitted",
  "no_changes",
  "unknown",
] as const;
export type RunResult = (typeof RUN_RESULTS)[number];

/** Where the task of a run is kept: in kodel, in an outside tracker, or it had none. */
export const RUN_TASKS = ["local", "tracker", "none"] as const;
export type RunTask = (typeof RUN_TASKS)[number];
export const TASK_AUTHORS = ["person", "agent"] as const;

/**
 * How the session of an agent ended. `done`: by itself or by kodel, its work over; `stopped`: by a person; `limit`: on
 * its engine's usage limit; `signed_out`: the engine refused its sign-in; `failed`: with an error or killed; `lost`: it
 * went without a trace.
 */
export const AGENT_ENDS = ["done", "stopped", "limit", "signed_out", "failed", "lost"] as const;
export type AgentEnd = (typeof AGENT_ENDS)[number];

/**
 * Who started a run: `by` and `via` of its origin. `unattended` is a run with no origin: the node's Autostart or an
 * agent's own `pipeline_start`, which the history does not tell apart.
 */
export const RUN_STARTERS = [
  "person_web",
  "person_local",
  "person_tui",
  "person_cli",
  "agent_manager",
  "unattended",
  "person_automation",
  "agent_automation",
  "other",
] as const;
export type RunStarter = (typeof RUN_STARTERS)[number];

/** Bands of time: enough to see minutes from hours, too wide to tell one run from another. */
export const DURATIONS = [
  "under_1m",
  "1m_5m",
  "5m_15m",
  "15m_1h",
  "1h_4h",
  "4h_1d",
  "over_1d",
] as const;
export type Duration = (typeof DURATIONS)[number];

export const PROJECT_COUNTS = ["0", "1", "2_3", "4_10", "over_10"] as const;
export type ProjectCount = (typeof PROJECT_COUNTS)[number];

export const FEATURES = [
  "autostart",
  "sandbox_disk",
  "sandbox_docker",
  "voice",
  "mcp_access",
  "workspaces",
  "github",
  "automations",
] as const;
export type Feature = (typeof FEATURES)[number];

export const BUILTIN_PLUGINS = ["github", "browser"] as const;

/** Where an error was shown: a screen that could not be read, the node itself, the board's banner, or a form. */
export const ERROR_PLACES = ["screen", "node", "board", "form"] as const;
export type ErrorPlace = (typeof ERROR_PLACES)[number];

/** What a crash of the window was: the class of the error, never its text. */
export const CRASHES = [
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "DOMException",
  "other",
] as const;

export const CLIENTS = ["desktop", "web", "node"] as const;
export const CHANNELS = ["alpha", "beta", "stable"] as const;
export type ReleaseChannel = (typeof CHANNELS)[number];
export const SYSTEMS = ["macos", "linux", "windows", "ios", "android", "other"] as const;
export const ARCHS = ["arm64", "x64", "other"] as const;

const MINUTE = 60_000;
export function durationBand(ms: number): Duration {
  if (ms < MINUTE) return "under_1m";
  if (ms < 5 * MINUTE) return "1m_5m";
  if (ms < 15 * MINUTE) return "5m_15m";
  if (ms < 60 * MINUTE) return "15m_1h";
  if (ms < 240 * MINUTE) return "1h_4h";
  if (ms < 1440 * MINUTE) return "4h_1d";
  return "over_1d";
}

export function projectCountBand(n: number): ProjectCount {
  if (n <= 0) return "0";
  if (n === 1) return "1";
  if (n <= 3) return "2_3";
  if (n <= 10) return "4_10";
  return "over_10";
}

/** The member of a closed list, or `other` for what is not in it. */
export const known = <T extends string>(list: readonly T[], value: unknown): T | "other" =>
  list.includes(value as T) ? (value as T) : "other";
