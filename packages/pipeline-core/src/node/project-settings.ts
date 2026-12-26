/**
 * The settings of one project that belong to the person, not to the project's repository: kept by the
 * machine under the state base (`<base>/projects/<project_id>/settings.yaml` or
 * `<base>/checkouts/<key>/settings.yaml`, `docs/tasks.md`), never committed. They say where the
 * tasks are kept and which adapter keeps them, the limits of the project's agents at the host
 * (`docs/serve.md`, "The limits"), and who the project is (`project:`, its uuid, the host's epoch and its
 * repositories, `project.ts`), made once by the machine and never by hand. A user-written file with a `version`,
 * read strictly; a missing file is the defaults, with no identity yet. Version 2 brought `project:`, version 3 the
 * task sources (`tasks.sources`, several trackers at once, in place of one `tasks.adapter`); an older file is not read.
 */

import { stringify } from "yaml";
import { z } from "zod/v3";
import { type ConnectorGrants, connectorGrantsSchema } from "../connector-catalog";
import { KodelError } from "../errors";
import { type ProjectIdentity, parseProjectIdentity } from "../project";
import type { SkillSourceKind } from "../skills";
import {
  checkConditions,
  checkOrder,
  type SourceSelection,
  TASK_LIMITS,
  TASK_SOURCE_POLICIES,
  type TaskSourcePolicy,
} from "../tasks";

export const PROJECT_SETTINGS_VERSION = 3;
/**
 * The version of a file whose plugin sources live in the plugins' records (TASK-Y5R7, task 6): a source `plugin:<id>`
 * names its plugin and keeps its name, prefix, selection and policies, never its code (`from`) or its options. Only a
 * file the migration or a person's command of a newer kodel touched is of this version; an older kodel refuses it
 * with "upgrade kodel" instead of losing the plugin.
 */
export const PROJECT_SETTINGS_RECORD_VERSION = 4;
export const PROJECT_SETTINGS_FILE = "settings.yaml";

/** Where the files of the `local` task adapter are kept: under the state base, or in the project's `.kodel`. */
export const TASK_STORES = ["home", "project"] as const;
export type TaskStore = (typeof TASK_STORES)[number];

/**
 * Where the project's pipelines are kept: under the state base, with the settings (the node keeps their versions, no
 * commit is needed), or in the project's `.kodel/pipelines`, with the repository.
 */
export const PIPELINE_STORES = ["home", "project"] as const;
export type PipelineStore = (typeof PIPELINE_STORES)[number];

/** The name of an adapter kind: the shape the registry of adapters takes. */
export const TASK_ADAPTER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** The kind of a task source: an adapter this host knows (`local`), or one a plugin brings (`plugin:<id>`). */
export const TASK_SOURCE_KIND = /^(?:plugin:)?[a-z][a-z0-9_-]{0,31}$/;

/** The name a source is known by (`task_create`'s `source`, `default_create`, `match.source`). */
export const TASK_SOURCE_NAME = TASK_ADAPTER_NAME;

/** The start of the keys of a source, before the dash (`KDL` of `KDL-7K3Q`). */
export const TASK_SOURCE_PREFIX = /^[A-Z][A-Z0-9_]{0,31}$/;

/** The source that is always there: the tracker kodel keeps itself. */
export const LOCAL_SOURCE = "local";

export { TASK_SOURCE_POLICIES, type TaskSourcePolicy };

/** The policies of a source the person did not set: the local tracker lets the agent, another one only the person. */
export const defaultSourcePolicy = (kind: string): TaskSourcePolicy =>
  kind === LOCAL_SOURCE ? "agent" : "person";

export interface TaskSourceSettings {
  /** The adapter that keeps the tasks of this source. */
  kind: string;
  /** The name it is known by; its kind without `plugin:` by default. */
  name: string;
  /** The prefix of its keys; for `local`, the prefix of the keys it makes (its default when absent). */
  prefix?: string;
  /** The block of the adapter, unchecked here: the adapter checks its own. */
  options: Record<string, unknown>;
  /** Who may create tasks here; `agent` for the local source and `person` for another by default. */
  create: TaskSourcePolicy;
  /** Who may move the status of its tasks; the defaults of `create`. */
  transition: TaskSourcePolicy;
  /** For a `plugin:<id>` source: where its code is, a folder or `git:<url>#<commit>` (TASK-PC62). */
  from?: string;
  /** Which of its open tasks it brings and in what order; absent: all of them, in the tracker's order. */
  select?: StoredSelection;
}

/**
 * A condition as the settings keep it: what the tracker is given, and the names its values and field had when it was
 * saved (`labels`, `name`), so the window can show it while the tracker cannot be asked. Nothing is decided by them.
 */
export interface SelectCondition {
  field: string;
  op: "is" | "any_of" | "none_of";
  values: string[];
  name?: string;
  labels?: Record<string, string>;
}

export interface SelectSortKey {
  field: string;
  dir: "asc" | "desc";
  name?: string;
}

export interface StoredSelection {
  where?: SelectCondition[];
  order?: SelectSortKey[];
}

/** The selection as a tracker is given it: the names kept for the window are left out. */
export function selectionOf(stored: StoredSelection | undefined): SourceSelection | undefined {
  if (stored === undefined) return undefined;
  const out: SourceSelection = {};
  if (stored.where !== undefined && stored.where.length > 0) {
    out.where = stored.where.map((c) => ({ field: c.field, op: c.op, values: [...c.values] }));
  }
  if (stored.order !== undefined && stored.order.length > 0) {
    out.order = stored.order.map((k) => ({ field: k.field, dir: k.dir }));
  }
  return out.where === undefined && out.order === undefined ? undefined : out;
}

export interface TaskSettings {
  /** Where the files of the `local` source are kept; `home` by default. */
  store: TaskStore;
  /** The sources of the project's tasks, the `local` one always among them (first unless the person put it elsewhere). */
  sources: TaskSourceSettings[];
  /** The source `task_create` and `kodel task add` use when they name none; `local` by default. */
  default_create: string;
}

/** The name of a source of this kind when the settings give none. */
export const sourceNameOfKind = (kind: string): string =>
  kind.startsWith("plugin:") ? kind.slice("plugin:".length) : kind;

/** The bounds of each limit of a project's agents. */
export const AGENT_LIMIT_MAX = 64;

/**
 * The limits of the project's agents, kept by the host (the node), not in the repository: neither a commit nor an
 * agent's edit of the project widens them.
 */
export interface ProjectAgentLimits {
  /**
   * The cap of the project's agents at work at once (runs' agents and sessions started by hand), on top of the
   * executor's `max_agents`. Absent: the node starts and resumes at most `DEFAULT_RUN_AGENTS` agents of runs, and the
   * sessions a person started by hand do not count against it (TASK-NBWQ).
   */
  max?: number;
  /**
   * Open runs of the project, at work (Running) and waiting for the person (a gate, a pause, a question) together: no
   * new task starts while this many are open. Default 2: one at work and one that waits (TASK-NBWQ).
   */
  max_open: number;
  /** Steps of one fork held at once by the subagents of one session (`pipeline_take_step`). Default 8. */
  max_parallel: number;
}

export const DEFAULT_AGENT_LIMITS: Readonly<ProjectAgentLimits> = {
  max_open: 2,
  max_parallel: 8,
};

/** Agents of runs at work at once when `agents.max` is not set (TASK-NBWQ). */
export const DEFAULT_RUN_AGENTS = 1;

export interface PipelineSettings {
  /**
   * Where the pipelines are kept, as the person chose; absent: not chosen, and the place is found (`docs/pipelines.md`,
   * "Where pipelines are kept"): the project's `.kodel/pipelines` when it has pipelines and the state base has none,
   * else the state base.
   */
  store?: PipelineStore;
}

/**
 * The skills of the project (`docs/skills.md`): where its own are kept, which source wins a name two give, which
 * skills the person turned off, and whether the agents of worker sessions keep the engine's built-in skills and the
 * person's own (both on). The person's: under the state base, out of an agent's reach.
 */
export interface SkillSettings {
  /** Where the project's own skills are kept; absent: found, as the pipelines' place is. */
  store?: PipelineStore;
  /** The order of the sources when two give one name; absent: project, node, plugin, kodel. */
  precedence?: SkillSourceKind[];
  /** References of skills no agent of the project is given. */
  disabled?: string[];
  /** Whether worker sessions keep the skills their engine ships (`/review` of claude, the system skills of codex). */
  engine_builtin: boolean;
  /** Whether worker sessions keep the person's own skills (`~/.claude/skills`, the repository's `.claude/skills`). */
  personal: boolean;
}

/** The bounds of `sync.interval_s`. */
export const SYNC_INTERVAL_MIN_S = 10;
export const SYNC_INTERVAL_MAX_S = 86_400;
export const DEFAULT_SYNC_INTERVAL_S = 60;

/**
 * Whether the node keeps the project's checkout up to date with `origin` (`docs/workspaces.md`, "Keeping the checkout
 * up to date"), and how often it looks. On for a project the node cloned, off for a folder that was there.
 */
export interface SyncSettings {
  enabled: boolean;
  interval_s: number;
}

export interface ProjectSettings {
  version: number;
  /** Who the project is; absent until the machine first needs it (`ensureProjectIdentity` of the adapter). */
  project?: ProjectIdentity;
  tasks: TaskSettings;
  agents: ProjectAgentLimits;
  pipelines: PipelineSettings;
  skills: SkillSettings;
  sync: SyncSettings;
  /**
   * The connectors of the node's catalog this project's agents may call, each with its masks (every approved tool
   * without them): the person's grant (`docs/connectors.md`). Absent: none.
   */
  connectors?: ConnectorGrants;
}

export const defaultProjectSettings = (): ProjectSettings => ({
  version: PROJECT_SETTINGS_VERSION,
  tasks: {
    store: "home",
    sources: [localSource()],
    default_create: LOCAL_SOURCE,
  },
  agents: { ...DEFAULT_AGENT_LIMITS },
  pipelines: {},
  skills: { engine_builtin: true, personal: true },
  sync: { enabled: false, interval_s: DEFAULT_SYNC_INTERVAL_S },
});

const localSource = (): TaskSourceSettings => ({
  kind: LOCAL_SOURCE,
  name: LOCAL_SOURCE,
  options: {},
  create: "agent",
  transition: "agent",
});

const limit = z.number().int().min(1).max(AGENT_LIMIT_MAX);

const blockSchema = z.record(z.unknown());

/**
 * A name a selection keeps of what the tracker called a field or a value, shown later in a terminal
 * (`kodel plugin policy`): tracker text, so no control character (C0, DEL or C1) is kept that could drive the terminal.
 */
const snapshotName = z
  .string()
  .min(1)
  .max(TASK_LIMITS.name)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
  .refine((name) => !/[\u0000-\u001f\u007f-\u009f]/.test(name), "has control characters");

/** The shape first (its keys named on a refusal); the limits and the values by the task contract's own checks. */
const selectSchema = z
  .object({
    where: z
      .array(
        z
          .object({
            field: z.string(),
            op: z.string(),
            values: z.array(z.string()),
            name: snapshotName.optional(),
            labels: z.record(snapshotName).optional(),
          })
          .strict(),
      )
      .optional(),
    order: z
      .array(
        z.object({ field: z.string(), dir: z.string(), name: snapshotName.optional() }).strict(),
      )
      .optional(),
  })
  .strict();

const sourceSchema = z
  .object({
    kind: z
      .string()
      .regex(TASK_SOURCE_KIND, "must be the name of an adapter, like local, or plugin:<id>"),
    name: z
      .string()
      .regex(TASK_SOURCE_NAME, "must be a lowercase name, like local or tracker")
      .optional(),
    prefix: z
      .string()
      .regex(
        TASK_SOURCE_PREFIX,
        "must be capital letters, digits or _, starting with a letter (the part of a key before the dash)",
      )
      .optional(),
    options: blockSchema.optional(),
    create: z.enum(TASK_SOURCE_POLICIES).optional(),
    transition: z.enum(TASK_SOURCE_POLICIES).optional(),
    from: z.string().min(1).max(2_000).optional(),
    select: selectSchema.optional(),
  })
  .strict();

const settingsSchema = z
  .object({
    version: z.union([
      z.literal(PROJECT_SETTINGS_VERSION),
      z.literal(PROJECT_SETTINGS_RECORD_VERSION),
    ]),
    // read apart, by the codec of the identity, so a refusal names its key the same way everywhere
    project: z.unknown().optional(),
    tasks: z
      .object({
        store: z.enum(TASK_STORES).optional(),
        sources: z.array(sourceSchema).min(1).max(16).optional(),
        default_create: z
          .string()
          .regex(TASK_SOURCE_NAME, "must be the name of a source in tasks.sources")
          .optional(),
      })
      .strict()
      .optional(),
    agents: z
      .object({
        max: limit.optional(),
        max_open: limit.optional(),
        // The limit before TASK-NBWQ, of open runs at work and waiting: passed over, `max_open` replaces it.
        max_runs: z.unknown().optional(),
        // `max_open` replaced it (TASK-NBWQ), counting the runs at work too: passed over, so a node's settings still load.
        max_waiting: z.unknown().optional(),
        max_parallel: limit.optional(),
      })
      .strict()
      .optional(),
    pipelines: z
      .object({ store: z.enum(PIPELINE_STORES).optional() })
      .strict()
      .optional(),
    skills: z
      .object({
        store: z.enum(PIPELINE_STORES).optional(),
        precedence: z
          .array(z.enum(["project", "node", "plugin", "kodel"]))
          .min(1)
          .max(4)
          .refine((list) => new Set(list).size === list.length, "a source is listed twice")
          .optional(),
        disabled: z.array(z.string().min(3).max(120)).max(500).optional(),
        engine_builtin: z.boolean().optional(),
        personal: z.boolean().optional(),
      })
      .strict()
      .optional(),
    sync: z
      .object({
        enabled: z.boolean().optional(),
        interval_s: z.number().int().min(SYNC_INTERVAL_MIN_S).max(SYNC_INTERVAL_MAX_S).optional(),
      })
      .strict()
      .optional(),
    connectors: connectorGrantsSchema.nullish(),
  })
  .strict();

const where = (path: (string | number)[]): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

const invalid = (message: string) => new KodelError("CONFIG_INVALID", message);

/**
 * The settings from the parsed YAML (`null` for an empty file is the defaults). Throws
 * `CONFIG_INVALID` naming the key; the caller adds the file.
 */
export function parseProjectSettings(raw: unknown): ProjectSettings {
  if (raw === null || raw === undefined) return defaultProjectSettings();
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("not a mapping");
  const version = (raw as { version?: unknown }).version;
  if (version === undefined) {
    throw invalid(`version: missing; add "version: ${PROJECT_SETTINGS_VERSION}"`);
  }
  if (typeof version === "number" && Number.isInteger(version)) {
    if (version > PROJECT_SETTINGS_RECORD_VERSION) {
      throw invalid(`version ${version}: written by a newer kodel, upgrade kodel`);
    }
    if (version === 2) {
      throw invalid(
        `version 2: this kodel reads version ${PROJECT_SETTINGS_VERSION}, where tasks.adapter and tasks.adapters became tasks.sources (docs/tasks.md); set "version: ${PROJECT_SETTINGS_VERSION}" and write the prefix of tasks.adapters.local as "sources: [{ kind: local, prefix: ... }]", keeping project: as it is`,
      );
    }
    if (version < PROJECT_SETTINGS_VERSION) {
      throw invalid(
        `version ${version}: this kodel reads versions ${PROJECT_SETTINGS_VERSION} and ${PROJECT_SETTINGS_RECORD_VERSION} only; remove the file and set the project up again`,
      );
    }
  }
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.code === "unrecognized_keys") {
      const at = where(first.path);
      const keys = first.keys.map((key) => (at ? `${at}.${key}` : key));
      throw invalid(`${keys.join(", ")}: unknown key${keys.length > 1 ? "s" : ""}`);
    }
    throw invalid(`${where(first?.path ?? []) || "?"}: ${first?.message ?? "invalid"}`);
  }
  const tasks = parsed.data.tasks;
  const agents = parsed.data.agents;
  const defaults = defaultProjectSettings().tasks;
  const sources = taskSources(tasks?.sources, parsed.data.version);
  const defaultCreate = tasks?.default_create ?? defaults.default_create;
  const target = sources.find((source) => source.name === defaultCreate);
  if (target === undefined) {
    throw invalid(
      `tasks.default_create: "${defaultCreate}" is not a source of tasks.sources (${sources.map((s) => s.name).join(", ")})`,
    );
  }
  if (target.create === "off") {
    throw invalid(
      `tasks.default_create: nobody may create tasks in the source "${defaultCreate}" (its create is off); name another source or let it create`,
    );
  }
  return {
    version: parsed.data.version,
    ...(parsed.data.project === undefined
      ? {}
      : { project: parseProjectIdentity(parsed.data.project) }),
    tasks: {
      store: tasks?.store ?? defaults.store,
      sources,
      default_create: defaultCreate,
    },
    agents: {
      ...(agents?.max === undefined ? {} : { max: agents.max }),
      max_open: agents?.max_open ?? DEFAULT_AGENT_LIMITS.max_open,
      max_parallel: agents?.max_parallel ?? DEFAULT_AGENT_LIMITS.max_parallel,
    },
    pipelines:
      parsed.data.pipelines?.store === undefined ? {} : { store: parsed.data.pipelines.store },
    skills: {
      ...(parsed.data.skills?.store === undefined ? {} : { store: parsed.data.skills.store }),
      ...(parsed.data.skills?.precedence === undefined
        ? {}
        : { precedence: parsed.data.skills.precedence }),
      ...(parsed.data.skills?.disabled === undefined || parsed.data.skills.disabled.length === 0
        ? {}
        : { disabled: [...new Set(parsed.data.skills.disabled)] }),
      engine_builtin: parsed.data.skills?.engine_builtin ?? true,
      personal: parsed.data.skills?.personal ?? true,
    },
    sync: {
      enabled: parsed.data.sync?.enabled ?? false,
      interval_s: parsed.data.sync?.interval_s ?? DEFAULT_SYNC_INTERVAL_S,
    },
    ...(parsed.data.connectors == null || Object.keys(parsed.data.connectors).length === 0
      ? {}
      : { connectors: parsed.data.connectors }),
  };
}

/**
 * The sources as the codec keeps them: each with its name, the `local` one always there (first when the person did
 * not list it), no name and no prefix twice. Two sources with one prefix could not tell whose a key is.
 */
function taskSources(
  raw:
    | {
        kind: string;
        name?: string;
        prefix?: string;
        options?: Record<string, unknown>;
        create?: TaskSourcePolicy;
        transition?: TaskSourcePolicy;
        from?: string;
        select?: z.infer<typeof selectSchema>;
      }[]
    | undefined,
  version: number,
): TaskSourceSettings[] {
  const listed: TaskSourceSettings[] = (raw ?? []).map((source, n) => {
    const select =
      source.select === undefined
        ? undefined
        : storedSelection(`tasks.sources[${n}].select`, source.select);
    const plugin = source.kind.startsWith("plugin:");
    if (!plugin && source.from !== undefined) {
      throw invalid(
        `tasks.sources: from is for a plugin's source (kind: plugin:<id>), not ${source.kind}`,
      );
    }
    if (plugin && version >= PROJECT_SETTINGS_RECORD_VERSION) {
      const given = {
        from: source.from !== undefined,
        options: source.options !== undefined && Object.keys(source.options).length > 0,
      };
      for (const key of ["from", "options"] as const) {
        if (given[key]) {
          throw invalid(
            `tasks.sources[${n}].${key}: lives in the plugin's record (Plugins), not in a settings file of version ${version}`,
          );
        }
      }
    }
    return {
      kind: source.kind,
      name: source.name ?? sourceNameOfKind(source.kind),
      ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
      options: source.options ?? {},
      create: source.create ?? defaultSourcePolicy(source.kind),
      transition: source.transition ?? defaultSourcePolicy(source.kind),
      ...(source.from === undefined ? {} : { from: source.from }),
      ...(select === undefined ? {} : { select }),
    };
  });
  const locals = listed.filter((source) => source.kind === LOCAL_SOURCE);
  if (locals.length > 1) {
    throw invalid("tasks.sources: the local source is listed twice; a project has one");
  }
  const local = locals[0];
  if (local !== undefined && local.name !== LOCAL_SOURCE) {
    throw invalid(`tasks.sources: the local source is named "${local.name}"; it is always "local"`);
  }
  const sources = local === undefined ? [localSource(), ...listed] : listed;
  for (const [n, source] of sources.entries()) {
    const twin = sources.slice(0, n).find((other) => other.name === source.name);
    if (twin !== undefined) {
      throw invalid(`tasks.sources: two sources are named "${source.name}"; give one a name`);
    }
    if (source.kind !== LOCAL_SOURCE && source.prefix === undefined) {
      throw invalid(
        `tasks.sources: the source "${source.name}" has no prefix; give the part of its keys before the dash (prefix: ABC)`,
      );
    }
  }
  for (const [n, source] of sources.entries()) {
    for (const other of sources.slice(n + 1)) {
      if (source.prefix !== undefined && source.prefix === other.prefix) {
        throw invalid(
          `tasks.sources: the sources "${source.name}" and "${other.name}" both have the prefix ${source.prefix}; a key would not say whose it is`,
        );
      }
    }
  }
  return sources;
}

/** A selection as the settings keep it, checked by the task contract's rules; empty lists are left out. */
function storedSelection(
  at: string,
  raw: z.infer<typeof selectSchema>,
): StoredSelection | undefined {
  const check = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw invalid(message.startsWith(at) ? message : `${at}: ${message}`);
    }
  };
  const out: StoredSelection = {};
  if (raw.where !== undefined && raw.where.length > 0) {
    const checked = check(() => checkConditions(`${at}.where`, raw.where));
    out.where = checked.map((condition, n) => {
      const given = raw.where?.[n];
      const labels = given?.labels;
      if (labels !== undefined) {
        const extra = Object.keys(labels).find((value) => !condition.values.includes(value));
        if (extra !== undefined) {
          throw invalid(`${at}.where[${n}].labels: "${extra}" is not one of its values`);
        }
      }
      return {
        ...condition,
        ...(given?.name === undefined ? {} : { name: given.name }),
        ...(labels === undefined || Object.keys(labels).length === 0
          ? {}
          : { labels: { ...labels } }),
      };
    });
  }
  if (raw.order !== undefined && raw.order.length > 0) {
    const checked = check(() => checkOrder(`${at}.order`, raw.order));
    out.order = checked.map((key, n) => {
      const name = raw.order?.[n]?.name;
      return name === undefined ? key : { ...key, name };
    });
  }
  return out.where === undefined && out.order === undefined ? undefined : out;
}

/** The `agents` block as written: only what differs from the defaults. */
function agentsText(agents: ProjectAgentLimits): Partial<ProjectAgentLimits> | undefined {
  const out: Partial<ProjectAgentLimits> = {
    ...(agents.max === undefined ? {} : { max: agents.max }),
    ...(agents.max_open === DEFAULT_AGENT_LIMITS.max_open ? {} : { max_open: agents.max_open }),
    ...(agents.max_parallel === DEFAULT_AGENT_LIMITS.max_parallel
      ? {}
      : { max_parallel: agents.max_parallel }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The text of the settings as the machine writes them (checked first). */
export function projectSettingsText(settings: ProjectSettings): string {
  const checked = parseProjectSettings({
    version: settings.version,
    ...(settings.project === undefined ? {} : { project: settings.project }),
    tasks: settings.tasks,
    ...(settings.agents === undefined ? {} : { agents: settings.agents }),
    ...(settings.pipelines?.store === undefined ? {} : { pipelines: settings.pipelines }),
    ...(settings.skills === undefined ? {} : { skills: settings.skills }),
    ...(settings.sync === undefined ? {} : { sync: settings.sync }),
    ...(settings.connectors === undefined ? {} : { connectors: settings.connectors }),
  });
  const agents = agentsText(checked.agents);
  const sync = syncText(checked.sync);
  const skills = skillsText(checked.skills);
  return stringify({
    version: checked.version,
    ...(checked.project === undefined ? {} : { project: identityText(checked.project) }),
    tasks: {
      store: checked.tasks.store,
      sources: checked.tasks.sources.map((source) => ({
        kind: source.kind,
        ...(source.name === sourceNameOfKind(source.kind) ? {} : { name: source.name }),
        ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
        ...(Object.keys(source.options).length === 0 ? {} : { options: source.options }),
        ...(source.create === defaultSourcePolicy(source.kind) ? {} : { create: source.create }),
        ...(source.transition === defaultSourcePolicy(source.kind)
          ? {}
          : { transition: source.transition }),
        ...(source.from === undefined ? {} : { from: source.from }),
        ...(source.select === undefined ? {} : { select: source.select }),
      })),
      default_create: checked.tasks.default_create,
    },
    ...(agents === undefined ? {} : { agents }),
    ...(checked.pipelines.store === undefined
      ? {}
      : { pipelines: { store: checked.pipelines.store } }),
    ...(skills === undefined ? {} : { skills }),
    ...(sync === undefined ? {} : { sync }),
    ...(checked.connectors === undefined ? {} : { connectors: checked.connectors }),
  });
}

/** The `skills` block as written: only what differs from the defaults. */
function skillsText(skills: SkillSettings): Partial<SkillSettings> | undefined {
  const out: Partial<SkillSettings> = {
    ...(skills.store === undefined ? {} : { store: skills.store }),
    ...(skills.precedence === undefined ? {} : { precedence: skills.precedence }),
    ...(skills.disabled === undefined || skills.disabled.length === 0
      ? {}
      : { disabled: skills.disabled }),
    ...(skills.engine_builtin ? {} : { engine_builtin: false }),
    ...(skills.personal ? {} : { personal: false }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The `sync` block as written: only what differs from the defaults. */
function syncText(sync: SyncSettings): Partial<SyncSettings> | undefined {
  const out: Partial<SyncSettings> = {
    ...(sync.enabled ? { enabled: true } : {}),
    ...(sync.interval_s === DEFAULT_SYNC_INTERVAL_S ? {} : { interval_s: sync.interval_s }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The identity in the order it is written: the uuid first, the repositories last. */
const identityText = (identity: ProjectIdentity): Record<string, unknown> => ({
  uuid: identity.uuid,
  epoch: identity.epoch,
  repositories: identity.repositories.map((repo) => ({
    name: repo.name,
    ...(repo.clone_url === undefined ? {} : { clone_url: repo.clone_url }),
    default_branch: repo.default_branch,
    primary: repo.primary,
    ...(repo.lazy === true ? { lazy: true } : {}),
    ...(repo.add === undefined ? {} : { add: repo.add }),
  })),
});
