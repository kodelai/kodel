/**
 * The catalog of the settings a person changes in the window and a manager may propose (TASK-9W9E,
 * `docs/settings.md`): every key of the node's and the projects' settings that is one value, with where it is kept,
 * how it is shown, when it takes effect and the schema of its value. Pure data: the stores that read and write the
 * values are adapters (`@kodel-ai/local`, `settings/stores.ts`), and the whole store is parsed again after a change,
 * so a rule across keys is the store's to say.
 *
 * A task source is a few lines (`project.tasks.sources.{source}.*`): the tracker the node keeps it in, written as the
 * Task sources screen writes it, and who may create, move and start its tasks. What only the person can do on a screen
 * (sign the node in to GitHub, add a plugin from git and trust it, add a repository, grant a connector, make an MCP
 * token) is a button to that screen (`kind: "plate"`), so a proposal can still lead the person there.
 *
 * Left out on purpose, with why: the pause of a queue (an action with who and when), `storage` and `project_id` (they
 * move the history), `engines`, `serve.start`, `mcp` and `commands` (structured blocks edited in the file).
 */
import { z } from "zod/v3";
import {
  DEFAULT_FORWARD_REMOTE,
  FORWARD_REMOTE_MODES,
  forwardPortsProblem,
} from "../node/forward-settings";
import {
  AGENT_LIMIT_MAX,
  DEFAULT_AGENT_LIMITS,
  DEFAULT_SYNC_INTERVAL_S,
  PIPELINE_STORES,
  SYNC_INTERVAL_MAX_S,
  SYNC_INTERVAL_MIN_S,
  TASK_SOURCE_POLICIES,
  TASK_STORES,
} from "../node/project-settings";
import {
  MANAGER_IDLE_STOP_S,
  MANAGER_INSTRUCTIONS_BYTES,
  MAX_AGENTS_LIMIT,
  projectsFolderProblem,
} from "../node/registry";
import { DEFAULT_TASK_ON_RUN, TASK_ON_RUN_MODES } from "../run-task-modes";
import { DEFAULT_SANDBOX_MODE, SANDBOX_MODES } from "../sandbox";
import { VOICE_LANGUAGE, VOICE_MICS, VOICE_PATIENCE } from "../voice";

export const SETTING_SCOPES = ["node", "project", "app"] as const;
export type SettingScope = (typeof SETTING_SCOPES)[number];

/** Where a value is kept; `device` is the window's own storage, which the node never reads or writes. */
export const SETTING_STORES = [
  "project-config",
  "project-settings",
  "task-sources",
  "registry",
  "voice",
  "mcp-access",
  "telemetry",
  "voice-keys",
  "project-secrets",
  "node-secrets",
  "device",
] as const;
export type SettingStore = (typeof SETTING_STORES)[number];

/** `value`: a value; `stored`: a credential the person types and nobody reads back; `plate`: a button to a screen. */
export const SETTING_KINDS = ["value", "stored", "plate"] as const;
export type SettingKind = (typeof SETTING_KINDS)[number];

export const SETTING_EFFECTS = ["now", "next_run", "next_agent", "node_restart"] as const;
export type SettingEffect = (typeof SETTING_EFFECTS)[number];

export type SettingControl =
  | { kind: "switch" }
  | {
      kind: "choice";
      /**
       * `note`: what the value is, on hover. `caveat`: what it does not do, shown with the control whenever it is the
       * value chosen (a limit the person must know before relying on it).
       */
      options: readonly { value: string; label: string; note?: string; caveat?: string }[];
      as: "seg" | "picker";
    }
  | { kind: "number"; min?: number; max?: number; empty?: string }
  | { kind: "text"; multiline?: boolean; empty?: string }
  | { kind: "stored" }
  /** A list of folders of the node's machine, absolute or under `~/` (TASK-8K3T: the sandbox's shared folders). */
  | { kind: "paths"; empty?: string }
  /** A button to a section of the settings (of the line's project, or of the node), with what the person does there. */
  | { kind: "plate"; opens: string; label: string; note?: string };

export const SETTING_CHECKS = ["docker_ready", "github_ready"] as const;
export type SettingCheck = (typeof SETTING_CHECKS)[number];

/** The trackers a task source can be proposed with: kodel's own, and the ones bundled with kodel. */
export const PROPOSED_TRACKERS = ["local", "github"] as const;

/** What a task source's autostart is, as a line: a condition by labels is set on the Task sources screen. */
export const SOURCE_AUTOSTART_VALUES = ["off", "all", "labels"] as const;

/** What a `{param}` of a setting's id names; the service checks that it exists. */
export const SETTING_PARAMS = ["provider", "repository", "secret", "source"] as const;
export type SettingParam = (typeof SETTING_PARAMS)[number];

export interface SettingDef {
  /** The id, a template where it has a parameter: `node.voice.providers.{provider}.model`. */
  id: string;
  params?: readonly SettingParam[];
  scope: SettingScope;
  /** The section of the settings window it is shown in (`settings-menu.ts`). */
  section: string;
  store: SettingStore;
  /** Where it is in its store, with `{param}` where the id has one. */
  path: readonly string[];
  /** The schema of its value. `null` takes the value away (back to its default) where `optional`. */
  schema: z.ZodTypeAny;
  optional?: true;
  default?: unknown;
  label: string;
  help: string;
  /** What changing it opens, shown with the line; every setting that widens what an agent may do has one. */
  warning?: string;
  widens?: true;
  /** The values that widen what an agent may do; absent: every change of it does. The warning is about those values. */
  widensWith?: readonly unknown[];
  /**
   * A live hint the node works out when it shows the line: `docker_ready`, whether Docker answers; `github_ready`,
   * whether the node is signed in to GitHub.
   */
  check?: SettingCheck;
  /**
   * Settings that must have a value when this one has `when`; with `only`, the window shows them only then (they mean
   * nothing otherwise).
   */
  requires?: { when: unknown; settings: readonly string[]; only?: true };
  effect: SettingEffect;
  kind: SettingKind;
  control: SettingControl;
  topics: readonly string[];
}

const on = { kind: "switch" } as const;
const choice = (
  values: readonly string[],
  labels: Readonly<Record<string, string>> = {},
  as: "seg" | "picker" = values.length <= 4 ? "seg" : "picker",
): SettingControl => ({
  kind: "choice",
  as,
  options: values.map((value) => ({ value, label: labels[value] ?? value })),
});
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const text = (max: number) => z.string().trim().min(1).max(max);
const RIGHTS_WARNING = "An agent may then do this without asking you, from the next call on.";

/** The project's config (`config.yaml` of a project of the node). */
const projectConfig: SettingDef[] = [
  {
    id: "project.worktree.mode",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["worktree", "mode"],
    schema: z.enum(["auto", "off"]),
    default: "auto",
    label: "Own worktree for each run",
    help: "On: each run works in a git worktree of its own. Off: runs work in the project's checkout.",
    warning: "Off: runs change the files of your checkout directly.",
    widens: true,
    widensWith: ["off"],
    effect: "next_run",
    kind: "value",
    control: choice(["auto", "off"], { auto: "On", off: "Off" }),
    topics: ["isolation"],
  },
  {
    id: "project.worktree.dir",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["worktree", "dir"],
    schema: text(4096),
    optional: true,
    label: "Where the worktrees are made",
    help: "Relative to the repository or absolute. Empty: in the node's folder of workspaces.",
    warning:
      "Runs work where this says: a folder outside the workspaces is not cleaned and may be shared.",
    widens: true,
    effect: "next_run",
    kind: "value",
    control: { kind: "text", empty: "the node's folder of workspaces" },
    topics: ["isolation"],
  },
  {
    id: "project.pipeline.uncommitted",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["pipeline", "uncommitted"],
    schema: z.enum(["ask", "working", "committed"]),
    default: "ask",
    label: "A pipeline with changes not committed",
    help: "What a run uses when its pipeline file has changes that are not committed.",
    warning:
      "The file as it is: a run uses changes of the pipeline nobody committed, an agent's too.",
    widens: true,
    widensWith: ["working"],
    effect: "next_run",
    kind: "value",
    control: choice(["ask", "working", "committed"], {
      ask: "Ask each time",
      working: "The file as it is",
      committed: "The last commit",
    }),
    topics: ["pipelines"],
  },
  {
    id: "project.tasks.timeout_s",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["tasks", "timeout_s"],
    schema: int(1, 300),
    default: 30,
    label: "Time for one call of the task tracker",
    help: "In seconds, 1 to 300.",
    effect: "now",
    kind: "value",
    control: { kind: "number", min: 1, max: 300 },
    topics: ["tasks"],
  },
  {
    id: "project.tasks.on_run.mode",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["tasks", "on_run", "mode"],
    schema: z.enum(TASK_ON_RUN_MODES),
    default: DEFAULT_TASK_ON_RUN,
    label: "A task's status when its run starts",
    help: "Auto: the engine moves it. Ask: the agent asks. Disabled: nothing is changed.",
    effect: "next_run",
    kind: "value",
    control: choice(TASK_ON_RUN_MODES, { auto: "Auto", ask: "Ask", disabled: "Disabled" }),
    topics: ["tasks"],
  },
  {
    id: "project.agents.subagents",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["agents", "subagents"],
    schema: z.enum(["auto", "yes", "no"]),
    default: "auto",
    label: "Parallel steps of a fork",
    help: "Whether an agent hands the open steps of a fork to subagents.",
    effect: "next_run",
    kind: "value",
    control: choice(["auto", "yes", "no"], { auto: "Auto", yes: "Yes", no: "No" }),
    topics: ["agents"],
  },
  {
    id: "project.agents.claim_ttl_s",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["agents", "claim_ttl_s"],
    schema: int(1, 86_400),
    optional: true,
    label: "How long a worker holds a step",
    help: "In seconds. Empty: the default.",
    effect: "next_run",
    kind: "value",
    control: { kind: "number", min: 1, max: 86_400, empty: "default" },
    topics: ["agents"],
  },
  {
    id: "project.serve.stalled_after_s",
    scope: "project",
    section: "runs",
    store: "project-config",
    path: ["serve", "stalled_after_s"],
    schema: int(0, 86_400),
    default: 1800,
    label: "A background agent counts as stalled after",
    help: "Seconds without progress; 0 never.",
    effect: "now",
    kind: "value",
    control: { kind: "number", min: 0, max: 86_400 },
    topics: ["agents"],
  },
  {
    id: "project.decisions.dialog",
    scope: "project",
    section: "rights",
    store: "project-config",
    path: ["decisions", "dialog"],
    schema: z.boolean(),
    default: false,
    label: "Ask in a dialog of the client",
    help: "A client that can show a form asks you there at a gate or a pause.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["rights"],
  },
  ...(
    [
      ["gate", "Decide a gate", "approve or send back a step at a gate"],
      [
        "pipeline_change",
        "Accept a change of a run's pipeline",
        "accept a change of the pipeline of a run",
      ],
      ["cancel_run", "Cancel a run", "cancel a run (a manager only)"],
      ["start_task", "Start a task", "start a task's run without your approval"],
      ["stop_agent", "Stop an agent", "stop the agent of a run"],
      ["exec", "Run any command", "run any command line in a working copy of the project"],
      ["answer_question", "Answer a step's question", "answer the question of a step for you"],
    ] as const
  ).map(
    ([key, label, what]): SettingDef => ({
      id: `project.decisions.agent.${key}`,
      scope: "project",
      section: "rights",
      store: "project-config",
      path: ["decisions", "agent", key],
      schema: z.boolean(),
      default: false,
      label: `Agent may: ${label.toLowerCase()}`,
      help: `On: the agent may ${what} when you tell it to in the chat.`,
      warning: RIGHTS_WARNING,
      widens: true,
      widensWith: [true],
      effect: "now",
      kind: "value",
      control: on,
      topics: ["rights"],
    }),
  ),
  {
    id: "project.agent_hints.wait",
    scope: "project",
    section: "rights",
    store: "project-config",
    path: ["agent_hints", "wait"],
    schema: z.boolean(),
    default: true,
    label: "Agents watch for your decision",
    help: "On: an agent that waits for you is offered `kodel wait`. Off: it ends its turn and waits to be told.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["agents"],
  },
  {
    id: "project.agent_hints.suggest_task",
    scope: "project",
    section: "rights",
    store: "project-config",
    path: ["agent_hints", "suggest_task"],
    schema: z.boolean(),
    default: true,
    label: "Offer a task for work without one",
    help: "An agent asked for a change with no task offers once to create or link one.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["tasks"],
  },
  ...(
    [
      ["changes", "The changes of each step", true],
      ["output", "The output of checks", true],
      ["prompts", "The prompts of steps", true],
      ["executor", "What the executor ran", true],
      ["tool_log", "The log of tools", true],
      ["agent_log", "The agent's own log", true],
    ] as const
  ).map(
    ([key, label, def]): SettingDef => ({
      id: `project.history.${key}.enabled`,
      scope: "project",
      section: "history",
      store: "project-config",
      path: ["history", key, "enabled"],
      schema: z.boolean(),
      default: def,
      label,
      help: "Kept in the history of each run.",
      effect: "next_run",
      kind: "value",
      control: on,
      topics: ["history"],
    }),
  ),
];

/** The project's settings on this machine (`settings.yaml`). */
const projectSettings: SettingDef[] = [
  {
    id: "project.tasks.store",
    scope: "project",
    section: "tasks",
    store: "project-settings",
    path: ["tasks", "store"],
    schema: z.enum(TASK_STORES),
    default: "home",
    label: "Where the tasks are kept",
    help: "Home: in the node's folder of the project. Project: in .kodel/tasks of the repository.",
    effect: "now",
    kind: "value",
    control: choice(TASK_STORES, { home: "On this machine", project: "In the repository" }),
    topics: ["tasks"],
  },
  {
    id: "project.tasks.default_create",
    scope: "project",
    section: "tasks",
    // Kept by the store of the sources: a source added in the same change can be the one new tasks go to.
    store: "task-sources",
    path: ["default_create"],
    schema: z.string().trim().min(1).max(64),
    default: "local",
    label: "Where a new task goes",
    help: "The name of the task source new tasks are created in.",
    effect: "now",
    kind: "value",
    control: { kind: "text" },
    topics: ["tasks"],
  },
  {
    id: "project.tasks.sources.{source}.tracker",
    params: ["source"],
    scope: "project",
    section: "sources",
    store: "task-sources",
    path: ["{source}", "tracker"],
    schema: z.string().trim().min(1).max(200),
    optional: true,
    label: "Tracker",
    help: "Where the tasks of this source are kept. Local: kodel's own. GitHub: the issues of the project's repository, read with the node's GitHub sign-in. Empty: the source is taken away, with your trust of its plugin.",
    warning: "GitHub: issues anyone who can open one wrote become tasks an agent reads.",
    widens: true,
    widensWith: ["github"],
    effect: "now",
    kind: "value",
    control: choice(PROPOSED_TRACKERS, { local: "Kodel", github: "GitHub issues" }),
    topics: ["tasks"],
  },
  ...(
    [
      [
        "create",
        "Who creates its tasks",
        "Who may create tasks in this source: nobody, the person, or an agent too.",
      ],
      [
        "transition",
        "Who moves its tasks",
        "Who may change the status of its tasks: nobody, the person, or an agent too.",
      ],
    ] as const
  ).map(
    ([key, label, help]): SettingDef => ({
      id: `project.tasks.sources.{source}.${key}`,
      params: ["source"],
      scope: "project",
      section: "sources",
      store: "task-sources",
      path: ["{source}", key],
      schema: z.enum(TASK_SOURCE_POLICIES),
      label,
      help,
      warning: "Agent: an agent may do it without asking you.",
      widens: true,
      widensWith: ["agent"],
      effect: "now",
      kind: "value",
      control: choice(TASK_SOURCE_POLICIES, {
        off: "Nobody",
        person: "You",
        agent: "An agent too",
      }),
      topics: ["tasks"],
    }),
  ),
  {
    id: "project.tasks.sources.{source}.autostart",
    params: ["source"],
    scope: "project",
    section: "sources",
    store: "task-sources",
    path: ["{source}", "autostart"],
    schema: z.enum(SOURCE_AUTOSTART_VALUES),
    label: "Started on their own",
    help: "Which of its tasks the node starts on its own when they are ready: none, or all. A condition by labels is set in Task sources.",
    warning: "All: an agent starts on every ready task of this source, whoever wrote it.",
    widens: true,
    widensWith: ["all"],
    effect: "now",
    kind: "value",
    control: choice(SOURCE_AUTOSTART_VALUES, { off: "None", all: "All", labels: "By labels" }),
    topics: ["tasks"],
  },
  {
    id: "project.plugins.add",
    scope: "project",
    section: "sources",
    store: "task-sources",
    path: [],
    schema: z.literal(true),
    label: "A tracker from a plugin",
    help: "A tracker that is not bundled with kodel is added from git or a folder and trusted by you, in Task sources.",
    effect: "now",
    kind: "plate",
    control: {
      kind: "plate",
      opens: "sources",
      label: "Open Task sources",
      note: "You add it and trust its code yourself.",
    },
    topics: ["tasks"],
  },
  {
    id: "project.connectors.grant",
    scope: "project",
    section: "connectors",
    store: "task-sources",
    path: [],
    schema: z.literal(true),
    label: "A connector for this project",
    help: "An MCP server of the node a step of this project may use. You approve it and grant it in Connectors.",
    effect: "now",
    kind: "plate",
    control: {
      kind: "plate",
      opens: "connectors",
      label: "Open Connectors",
      note: "You grant it yourself.",
    },
    topics: ["projects"],
  },
  {
    id: "project.repositories.add",
    scope: "project",
    section: "repositories",
    store: "task-sources",
    path: [],
    schema: z.literal(true),
    label: "Another repository",
    help: "A repository the workspaces of this project check out beside the main one. You add it in Repositories.",
    effect: "now",
    kind: "plate",
    control: {
      kind: "plate",
      opens: "repositories",
      label: "Open Repositories",
      note: "You add it yourself.",
    },
    topics: ["projects"],
  },
  {
    id: "project.pipelines.store",
    scope: "project",
    section: "pipelines",
    store: "project-settings",
    path: ["pipelines", "store"],
    schema: z.enum(PIPELINE_STORES),
    optional: true,
    label: "Where the pipelines are kept",
    help: "Home: on this machine. Project: in .kodel/pipelines of the repository.",
    effect: "now",
    kind: "value",
    control: choice(PIPELINE_STORES, { home: "On this machine", project: "In the repository" }),
    topics: ["pipelines"],
  },
  {
    id: "project.agents.max",
    scope: "project",
    section: "agents",
    store: "project-settings",
    path: ["agents", "max"],
    schema: int(1, AGENT_LIMIT_MAX),
    optional: true,
    label: "At work at once",
    help: "The most agents of this project at work at once. Empty: one agent of a run, and the sessions you start by hand do not count. Set, it counts those sessions too.",
    effect: "next_agent",
    kind: "value",
    control: { kind: "number", min: 1, max: AGENT_LIMIT_MAX, empty: "one agent of a run" },
    topics: ["agents"],
  },
  {
    id: "project.agents.max_open",
    scope: "project",
    section: "agents",
    store: "project-settings",
    path: ["agents", "max_open"],
    schema: int(1, AGENT_LIMIT_MAX),
    default: DEFAULT_AGENT_LIMITS.max_open,
    label: "Open runs",
    help: "Runs of this project open at once: at work and waiting for you (a gate, a pause, a question) together. No new task starts while this many are open.",
    effect: "next_agent",
    kind: "value",
    control: { kind: "number", min: 1, max: AGENT_LIMIT_MAX },
    topics: ["agents"],
  },
  {
    id: "project.agents.max_parallel",
    scope: "project",
    section: "agents",
    store: "project-settings",
    path: ["agents", "max_parallel"],
    schema: int(1, AGENT_LIMIT_MAX),
    default: 8,
    label: "Steps of a fork",
    help: "Steps of one fork that the subagents of one session work at once.",
    effect: "next_run",
    kind: "value",
    control: { kind: "number", min: 1, max: AGENT_LIMIT_MAX },
    topics: ["agents"],
  },
  {
    id: "project.repositories.{repository}.default_branch",
    params: ["repository"],
    scope: "project",
    section: "repositories",
    store: "project-settings",
    path: ["project", "repositories", "{repository}", "default_branch"],
    schema: z.string().trim().min(1).max(200),
    label: "Branch work starts from",
    help: "The branch a new workspace of this repository starts from.",
    effect: "next_run",
    kind: "value",
    control: { kind: "text" },
    topics: ["isolation"],
  },
  {
    id: "project.sync.enabled",
    scope: "project",
    section: "repositories",
    store: "project-settings",
    path: ["sync", "enabled"],
    schema: z.boolean(),
    default: false,
    label: "Fetch the repositories in the background",
    help: "The node fetches the project's repositories now and then.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["isolation"],
  },
  {
    id: "project.sync.interval_s",
    scope: "project",
    section: "repositories",
    store: "project-settings",
    path: ["sync", "interval_s"],
    schema: int(SYNC_INTERVAL_MIN_S, SYNC_INTERVAL_MAX_S),
    default: DEFAULT_SYNC_INTERVAL_S,
    label: "Fetch every",
    help: `Seconds, ${SYNC_INTERVAL_MIN_S} to ${SYNC_INTERVAL_MAX_S}.`,
    effect: "now",
    kind: "value",
    control: { kind: "number", min: SYNC_INTERVAL_MIN_S, max: SYNC_INTERVAL_MAX_S },
    topics: ["isolation"],
  },
  {
    id: "project.secrets.{secret}",
    params: ["secret"],
    scope: "project",
    section: "secrets",
    store: "project-secrets",
    path: ["{secret}"],
    schema: z.string(),
    label: "Secret",
    help: "A secret of the project, given to the plugins and steps you allow. Nobody reads it back.",
    effect: "now",
    kind: "stored",
    control: { kind: "stored" },
    topics: ["secrets"],
  },
];

/** The node's own secrets, for the connectors no one project owns. */
const nodeSecrets: SettingDef[] = [
  {
    id: "node.secrets.{secret}",
    params: ["secret"],
    scope: "node",
    section: "connectors",
    store: "node-secrets",
    path: ["{secret}"],
    schema: z.string(),
    label: "Secret of the node",
    help: "A secret of the node, given to the connectors you allow. Nobody reads it back.",
    effect: "now",
    kind: "stored",
    control: { kind: "stored" },
    topics: ["secrets"],
  },
];

/** Folders of the node's machine, as the registry takes them: absolute or under `~/`, no control character. */
const folders = z
  .array(
    z
      .string()
      .min(1)
      .max(4096)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      .refine((p) => !/[\u0000-\u001f\u007f]/.test(p), "has a control character in it")
      .refine((p) => p.startsWith("/") || p.startsWith("~/"), "must be absolute or start with ~/"),
  )
  .max(64);

/** The node's registry (`projects.yaml`). */
const registry: SettingDef[] = [
  {
    id: "node.sandbox.mode",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["executor", "sandbox", "mode"],
    schema: z.enum(SANDBOX_MODES),
    default: DEFAULT_SANDBOX_MODE,
    label: "Sandbox",
    help: "What an agent may touch on this machine. None: anything you can. Disk: only its workspace and what you add. Docker: a container.",
    warning: "Applies to every project of this node. None lets agents write anywhere you can.",
    widens: true,
    widensWith: ["none"],
    check: "docker_ready",
    requires: { when: "docker", settings: ["node.sandbox.docker.image"] },
    effect: "next_agent",
    kind: "value",
    control: choice(SANDBOX_MODES, { none: "None", disk: "Disk", docker: "Docker" }),
    topics: ["isolation", "sandbox"],
  },
  {
    id: "node.terminal",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["terminal"],
    schema: z.boolean(),
    default: true,
    label: "Terminal in workspaces",
    help: "On: you open a shell in a workspace from the window. It runs in the workspace's sandbox, as its agents do.",
    warning: "On: every device paired with this node can run commands in its workspaces.",
    widens: true,
    widensWith: [true],
    effect: "now",
    kind: "value",
    control: on,
    topics: ["sandbox"],
  },
  {
    id: "node.sandbox.docker.image",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["executor", "sandbox", "docker", "image"],
    schema: text(512),
    optional: true,
    label: "Docker image",
    help: "The image the agents run in with the Docker sandbox.",
    effect: "next_agent",
    kind: "value",
    control: { kind: "text" },
    topics: ["sandbox"],
  },
  {
    id: "node.sandbox.read_paths",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["executor", "sandbox", "read_paths"],
    schema: folders,
    optional: true,
    label: "Shared folders: read",
    help: "Folders of this machine every sandboxed agent may read: a toolchain outside the system's folders.",
    warning: "Every agent of every project on this node may read these folders.",
    widens: true,
    effect: "next_agent",
    kind: "value",
    control: { kind: "paths", empty: "No folder" },
    topics: ["sandbox", "isolation"],
  },
  {
    id: "node.sandbox.write_paths",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["executor", "sandbox", "write_paths"],
    schema: folders,
    optional: true,
    label: "Shared folders: read and write",
    help: "Folders every sandboxed agent may read and write: a cache shared by all of them. Never your home folder.",
    warning: "Every agent of every project on this node may change what is in these folders.",
    widens: true,
    effect: "next_agent",
    kind: "value",
    control: { kind: "paths", empty: "No folder" },
    topics: ["sandbox", "isolation"],
  },
  {
    id: "node.sandbox.workspace_paths",
    scope: "node",
    section: "sandbox",
    store: "registry",
    path: ["executor", "sandbox", "workspace_paths"],
    schema: folders,
    optional: true,
    label: "Shared folders: for workspaces",
    help: "Folders inside which a workspace setup may open folders of its own to its workspaces (volumes).",
    warning: "A workspace setup may open any folder inside these to its agents.",
    widens: true,
    effect: "next_agent",
    kind: "value",
    control: { kind: "paths", empty: "No folder" },
    topics: ["sandbox", "isolation"],
  },
  {
    id: "node.agents.max",
    scope: "node",
    section: "agents",
    store: "registry",
    path: ["executor", "max_agents"],
    schema: int(1, MAX_AGENTS_LIMIT),
    default: 4,
    label: "Background agents at once",
    help: `For the whole node, 1 to ${MAX_AGENTS_LIMIT}.`,
    effect: "next_agent",
    kind: "value",
    control: { kind: "number", min: 1, max: MAX_AGENTS_LIMIT },
    topics: ["agents"],
  },
  {
    id: "node.agents.workspaces_dir",
    scope: "node",
    section: "agents",
    store: "registry",
    path: ["executor", "workspaces_dir"],
    schema: text(4096).refine(
      (path) => path.startsWith("/") || path.startsWith("~/"),
      "must be absolute or start with ~/",
    ),
    optional: true,
    label: "Folder of workspaces",
    help: "Where the node makes the workspaces of tasks. Empty: ~/kodel-workspaces.",
    warning: "Agents work and write in this folder.",
    widens: true,
    effect: "next_run",
    kind: "value",
    control: { kind: "text", empty: "~/kodel-workspaces" },
    topics: ["isolation"],
  },
  {
    id: "node.autostart",
    scope: "node",
    section: "agents",
    store: "registry",
    path: ["autostart"],
    schema: z.boolean(),
    default: true,
    label: "Start ready tasks on their own",
    help: "On: the node starts the ready tasks of its projects by their rules. Off: you start them.",
    warning: "On: agents start on tasks without you starting each one.",
    widens: true,
    widensWith: [true],
    effect: "now",
    kind: "value",
    control: on,
    topics: ["agents"],
  },
  {
    id: "node.forwards.remote",
    scope: "node",
    section: "ports",
    store: "registry",
    path: ["forwards", "remote"],
    schema: z.enum(FORWARD_REMOTE_MODES),
    default: DEFAULT_FORWARD_REMOTE,
    label: "Open ports from other devices",
    help: "How a port an agent forwards opens in a browser that is not on this machine. On this machine and in the desktop app it always opens in full.",
    requires: { when: "ports", settings: ["node.forwards.ports"], only: true },
    effect: "now",
    kind: "value",
    control: {
      kind: "choice",
      as: "seg",
      options: [
        { value: "off", label: "Off", note: "Only on this machine and in the desktop app." },
        {
          value: "path",
          label: "Path",
          note: "Under the node's own address. Nothing to set up.",
          caveat:
            "A preview: no cookies, localStorage or service workers in the browser, and URLs that start with / do not work. For a full app, choose Ports.",
        },
        {
          value: "ports",
          label: "Ports",
          note: "Each port at a port of its own of the node's address. Everything works.",
        },
      ],
    },
    topics: ["ports"],
  },
  {
    id: "node.forwards.ports",
    scope: "node",
    section: "ports",
    store: "registry",
    path: ["forwards", "ports"],
    schema: z
      .string()
      .trim()
      .superRefine((text, ctx) => {
        const problem = forwardPortsProblem(text);
        if (problem !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      }),
    optional: true,
    label: "Port range",
    help: "The ports of this machine the node opens forwards at: ports and ranges split by commas, like 4000-4019,4200. Behind Tailscale Serve or a TLS proxy, each must be served too.",
    effect: "now",
    kind: "value",
    control: { kind: "text", empty: "4400-4419" },
    topics: ["ports"],
  },
  {
    id: "node.projects_folder",
    scope: "node",
    section: "folder",
    store: "registry",
    path: ["projects_folder"],
    schema: text(4096).superRefine((path, ctx) => {
      const problem = projectsFolderProblem(path);
      if (problem !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
    optional: true,
    label: "Folder of new projects",
    help: "Where a project cloned in the window goes. Empty: the default.",
    effect: "now",
    kind: "value",
    control: { kind: "text", empty: "the default" },
    topics: ["projects"],
  },
  {
    id: "node.manager.instructions",
    scope: "node",
    section: "manager",
    store: "registry",
    path: ["manager", "instructions"],
    schema: z
      .string()
      .refine((value) => value.trim() !== "", "empty: take them away instead")
      .refine(
        (value) => new TextEncoder().encode(value).length <= MANAGER_INSTRUCTIONS_BYTES,
        `at most ${MANAGER_INSTRUCTIONS_BYTES} bytes`,
      ),
    optional: true,
    label: "Instructions to every manager",
    help: "Told to every manager conversation of the node, after kodel's rules.",
    warning: "Every manager conversation is told this: it steers what the managers do.",
    widens: true,
    effect: "now",
    kind: "value",
    control: { kind: "text", multiline: true, empty: "none" },
    topics: ["manager"],
  },
  {
    id: "node.manager.idle_stop_s",
    scope: "node",
    section: "manager",
    store: "registry",
    path: ["manager", "idle_stop_s"],
    schema: int(MANAGER_IDLE_STOP_S.min, MANAGER_IDLE_STOP_S.max),
    optional: true,
    default: 900,
    label: "An idle conversation frees its process after",
    help: `Seconds, ${MANAGER_IDLE_STOP_S.min} to ${MANAGER_IDLE_STOP_S.max}. Empty: the default.`,
    effect: "now",
    kind: "value",
    control: {
      kind: "number",
      min: MANAGER_IDLE_STOP_S.min,
      max: MANAGER_IDLE_STOP_S.max,
      empty: "default",
    },
    topics: ["manager"],
  },
  {
    id: "node.manager.wake",
    scope: "node",
    section: "manager",
    store: "registry",
    path: ["manager", "wake"],
    schema: z.boolean(),
    default: true,
    label: "Wake a conversation when its agent needs you",
    help: "On: a manager is woken when an agent it started waits for you.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["manager"],
  },
];

/** The node's voice (`voice/settings.json`) and its keys. */
const voice: SettingDef[] = [
  {
    id: "node.voice.default",
    scope: "node",
    section: "voice",
    store: "voice",
    path: ["default"],
    schema: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    optional: true,
    label: "Voice provider talks go through",
    help: "The id of a provider set up below. Empty: none.",
    effect: "now",
    kind: "value",
    control: { kind: "text", empty: "none" },
    topics: ["voice"],
  },
  ...(
    [
      ["enabled", "On", z.boolean(), on],
      ["model", "Model", text(100), { kind: "text" } as const],
      ["voice", "Voice", text(100), { kind: "text" } as const],
      [
        "language",
        "Language",
        z.string().regex(VOICE_LANGUAGE),
        { kind: "text", empty: "any" } as const,
      ],
      ["mic", "Microphone", z.enum(VOICE_MICS), choice(VOICE_MICS, { near: "Near", far: "Far" })],
      [
        "patience",
        "Patience",
        z.enum(VOICE_PATIENCE),
        choice(VOICE_PATIENCE, { eager: "Eager", normal: "Normal", patient: "Patient" }),
      ],
      [
        "limit",
        "Spending limit",
        z.number().positive().max(1000),
        { kind: "number", min: 1, max: 1000, empty: "none" } as const,
      ],
      ["record", "Keep the audio for debugging", z.boolean(), on],
    ] as const
  ).map(
    ([key, label, schema, control]): SettingDef => ({
      id: `node.voice.providers.{provider}.${key}`,
      params: ["provider"],
      scope: "node",
      section: "voice",
      store: "voice",
      path: ["providers", "{provider}", key],
      schema,
      ...(key === "language" || key === "limit" ? { optional: true as const } : {}),
      label,
      help: `${label} of this voice provider.`,
      effect: "now",
      kind: "value",
      control,
      topics: ["voice"],
    }),
  ),
  {
    id: "node.voice.providers.{provider}.key",
    params: ["provider"],
    scope: "node",
    section: "voice",
    store: "voice-keys",
    path: ["{provider}"],
    schema: z.string(),
    label: "API key",
    help: "The key of this voice provider. Kept in the node's secrets; nobody reads it back.",
    effect: "now",
    kind: "stored",
    control: { kind: "stored" },
    topics: ["voice"],
  },
];

const access: SettingDef[] = [
  {
    id: "node.mcp.enabled",
    scope: "node",
    section: "mcp",
    store: "mcp-access",
    path: ["enabled"],
    schema: z.boolean(),
    label: "MCP access to this node",
    help: "On: an MCP client with a token you made can reach the node at /v1/node/mcp.",
    warning: "A client with a token can then read and do what its token allows.",
    widens: true,
    widensWith: [true],
    effect: "now",
    kind: "value",
    control: on,
    topics: ["mcp-access"],
  },
  {
    id: "node.mcp.token",
    scope: "node",
    section: "mcp",
    store: "mcp-access",
    path: [],
    schema: z.literal(true),
    label: "A token for an MCP client",
    help: "You make the token yourself in MCP access; nobody else sees it.",
    effect: "now",
    kind: "plate",
    control: { kind: "plate", opens: "mcp", label: "Open MCP access" },
    topics: ["mcp-access"],
  },
  {
    id: "node.github.account",
    scope: "node",
    section: "github",
    store: "mcp-access",
    path: [],
    schema: z.literal(true),
    label: "The node's GitHub sign-in",
    help: "The GitHub account the node reads issues, opens pull requests and clones with. You sign it in on the GitHub screen.",
    check: "github_ready",
    effect: "now",
    kind: "plate",
    control: {
      kind: "plate",
      opens: "github",
      label: "Open GitHub",
      note: "You sign in yourself; the agent never sees the token.",
    },
    topics: ["tasks"],
  },
];

const USAGE_HELP =
  "Anonymous: counts, outcomes, error codes and the features in use, under a random ID. Never code, prompts, project names or paths. Off deletes what was sent.";

const telemetry: SettingDef[] = [
  {
    id: "node.telemetry.runs",
    scope: "node",
    section: "usage",
    store: "telemetry",
    path: ["runs"],
    schema: z.boolean(),
    label: "Share run totals",
    help: `Once a day this node sends the totals of its runs to Kodel. ${USAGE_HELP}`,
    effect: "now",
    kind: "value",
    control: on,
    topics: ["usage-data"],
  },
  {
    id: "app.telemetry.activity",
    scope: "app",
    section: "usage",
    store: "device",
    path: ["kodel.usage", "consent"],
    schema: z.boolean(),
    label: "Share app activity",
    help: `On this device only: the screens opened, the actions done and the errors shown. ${USAGE_HELP}`,
    effect: "now",
    kind: "value",
    control: on,
    topics: ["usage-data"],
  },
];

const device: SettingDef[] = [
  {
    id: "app.voice.button",
    scope: "app",
    section: "voice",
    store: "device",
    path: ["kodel.voice", "hidden"],
    schema: z.boolean(),
    default: true,
    label: "Show the voice button",
    help: "On this device only.",
    effect: "now",
    kind: "value",
    control: on,
    topics: ["voice"],
  },
];

export const SETTINGS: readonly SettingDef[] = [
  ...projectConfig,
  ...projectSettings,
  ...registry,
  ...nodeSecrets,
  ...voice,
  ...access,
  ...telemetry,
  ...device,
];

const PARAM = /\{([a-z]+)\}/g;

const templateRegex = (id: string): RegExp =>
  new RegExp(
    `^${id
      .split(".")
      .map((part) =>
        part.startsWith("{")
          ? "([A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}?)"
          : part.replace(/[.*+?^$()|[\]\\]/g, "\\$&"),
      )
      .join("\\.")}$`,
  );

const MATCHERS = SETTINGS.map((def) => ({ def, regex: templateRegex(def.id) }));

/** The definition of a setting by its id, with the values of its parameters; undefined for an id the catalog has not. */
export function resolveSetting(
  id: string,
): { def: SettingDef; params: Record<string, string> } | undefined {
  if (typeof id !== "string" || id.length > 200) return undefined;
  for (const { def, regex } of MATCHERS) {
    const found = regex.exec(id);
    if (found === null) continue;
    const names = [...def.id.matchAll(PARAM)].map((m) => m[1] as string);
    const params: Record<string, string> = {};
    names.forEach((name, i) => {
      params[name] = found[i + 1] as string;
    });
    return { def, params };
  }
  return undefined;
}

/** The concrete id of a template for these parameters. */
export function settingId(def: SettingDef, params: Readonly<Record<string, string>> = {}): string {
  return def.id.replace(PARAM, (_, name: string) => params[name] ?? `{${name}}`);
}

/** The path of a setting in its store, its parameters filled in. */
export function settingPath(def: SettingDef, params: Readonly<Record<string, string>>): string[] {
  return def.path.map((part) => part.replace(PARAM, (_, name: string) => params[name] ?? ""));
}

/** The settings of a scope, a section or a topic, in the catalog's order. */
export function settingsOf(filter: {
  scope?: SettingScope;
  section?: string;
  topic?: string;
}): SettingDef[] {
  return SETTINGS.filter(
    (def) =>
      (filter.scope === undefined || def.scope === filter.scope) &&
      (filter.section === undefined || def.section === filter.section) &&
      (filter.topic === undefined || def.topics.includes(filter.topic)),
  );
}

/** Why `value` cannot be the value of this setting, or undefined. `null` takes an optional one away. */
export function settingValueProblem(def: SettingDef, value: unknown): string | undefined {
  if (def.kind !== "value") return "this setting has no value to set";
  if (value === null) return def.optional ? undefined : "it cannot be empty";
  const parsed = def.schema.safeParse(value);
  if (parsed.success) return undefined;
  return parsed.error.issues[0]?.message ?? "not a valid value";
}

/** The words of the sections, as the settings window names them. */
export const SECTION_LABELS: Readonly<Record<string, string>> = {
  runs: "Runs",
  rights: "Agent rights",
  history: "History",
  tasks: "Tasks",
  pipelines: "Pipelines",
  agents: "Agents",
  repositories: "Repositories",
  secrets: "Secrets",
  sandbox: "Sandbox",
  folder: "Projects folder",
  manager: "Manager",
  voice: "Voice",
  mcp: "MCP access",
  sources: "Task sources",
  connectors: "Connectors",
  github: "GitHub",
  usage: "Usage data",
};

/** Whether `value` of a setting widens what an agent may do: one of its `widensWith`, or any value where it has none. */
export function settingWidens(
  def: { widens?: true; widensWith?: readonly unknown[] },
  value: unknown,
): boolean {
  if (def.widens !== true) return false;
  if (def.widensWith === undefined) return true;
  return def.widensWith.some((v) => JSON.stringify(v) === JSON.stringify(value ?? null));
}

/** The value as the setting keeps it (trimmed where its schema trims), or why it cannot be one. */
export function settingValueOf(
  def: SettingDef,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; problem: string } {
  const problem = settingValueProblem(def, value);
  if (problem !== undefined) return { ok: false, problem };
  if (value === null) return { ok: true, value: null };
  const parsed = def.schema.safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: true, value };
}
