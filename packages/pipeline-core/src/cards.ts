/**
 * The cards a manager shows the person (`docs/plans/agent_cards.md`): one tool per card (`show_gate`, `show_run`,
 * `show_task`, `show_tasks`, `show_inbox`), each with its own strict input and the MCP Apps resource it points at,
 * and the snapshot the server takes from the node when it resolves a call. The holder keeps both in a `ui.show`
 * event and the window validates them again with these same schemas. Pure: no read, no clock.
 *
 * What the agent passes is ids, enums and names only: no free text, no titles, no labels, no actions. Every string a
 * card shows comes from the snapshot, which the server builds from the node's own reads, redacted.
 */
import { z } from "zod/v3";
import {
  AUTOMATION_ID,
  AUTOMATION_PROPOSAL_ID,
  AUTOMATION_PROPOSAL_KINDS,
} from "./automations/ids";
import { PROJECT_ID_PATTERN } from "./node/project-id";
import { UUID_PATTERN } from "./project";
import { RUN_ID_PATTERN } from "./run-id";
import { SETTINGS_PROPOSAL_ID } from "./settings/records";
import { SKILL_NAME, SKILL_PROPOSAL_ID, SKILL_ROLES } from "./skills";

/** The window checks an id in an agent's text against it before it makes a link of it. */
export { RUN_ID_PATTERN };

/** The cards, by the tool that shows each. */
export const CARD_TOOLS = [
  "show_gate",
  "show_run",
  "show_task",
  "show_tasks",
  "show_inbox",
  "show_plugin_proposal",
  "show_settings_proposal",
  "show_skill_proposal",
  "show_automation_proposal",
  "show_automation",
] as const;
export type CardTool = (typeof CARD_TOOLS)[number];

export const CARD_URIS = {
  show_gate: "ui://kodel/gate",
  show_run: "ui://kodel/run",
  show_task: "ui://kodel/task",
  show_tasks: "ui://kodel/tasks",
  show_inbox: "ui://kodel/inbox",
  show_plugin_proposal: "ui://kodel/plugin-proposal",
  show_settings_proposal: "ui://kodel/settings-proposal",
  show_skill_proposal: "ui://kodel/skill-proposal",
  show_automation_proposal: "ui://kodel/automation-proposal",
  show_automation: "ui://kodel/automation",
} as const satisfies Record<CardTool, string>;
export type CardUri = (typeof CARD_URIS)[CardTool];
export const CARD_URI_LIST = Object.values(CARD_URIS) as [CardUri, ...CardUri[]];

export const isCardTool = (name: string): name is CardTool =>
  (CARD_TOOLS as readonly string[]).includes(name);

/** A task key as a tracker names it (`TASK-ABCD`, `GH-12`, `PROJ.7`): the characters `--session-task` takes. */
export const TASK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** The kinds `manager_inbox` lists. */
export const INBOX_KINDS = [
  "gate",
  "paused",
  "pipeline_change",
  "proposal",
  "task_approval",
  "task_open",
  "run_failed",
  "repo_request",
  "question",
  "worker_gone",
  "worker_stalled",
  "worker_not_moving",
  "worker_outdated",
  "unreadable",
  "settings_proposal",
  "automation_proposal",
  "intervention",
] as const;

/** The id of a plugin an agent proposed (`manager_propose_plugin`, TASK-YX58). */
export const PLUGIN_PROPOSAL_ID_PATTERN = /^pp_[0-9a-f]{12}$/;

export const CARD_LIMITS = {
  /** Keys a `show_tasks` may name. */
  keys: 50,
  /** Values of one filter of `show_tasks`, and projects of a list. */
  values: 20,
  /** Rows a list's snapshot keeps (oldest first); the card shows the first `firstRows`. */
  rows: 50,
  firstRows: 5,
  /** Steps a run's snapshot keeps. */
  steps: 50,
  /** Projects whose failure a list's snapshot names. */
  problems: 20,
  /** A name from the tracker or the pipeline (a status, a slug, a kind). */
  name: 100,
  title: 200,
  /** The gate's own words (its `instructions`). */
  instructions: 2_000,
  /** One reason a project could not be read. */
  reason: 300,
  /** The agent's words of a plugin's proposal: what it would do, and why. */
  proposal: 4_000,
  /** What one snapshot may weigh as JSON: it travels in one frame and in one line of the feed. */
  snapshotBytes: 48 * 1024,
} as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: a name is one printable line
const NAME = /^[^\u0000-\u001f\u007f]+$/;

const projectId = z.string().regex(PROJECT_ID_PATTERN, "not the id of a project of the node");
const runId = z.string().regex(RUN_ID_PATTERN, "not a run id");
const taskKey = z.string().regex(TASK_KEY_PATTERN, "not a task key");
/** A name of the tracker or of the pipeline: one line, bounded; it says which, never what to do. */
const name = z.string().min(1).max(CARD_LIMITS.name).regex(NAME, "not a name");
const names = z.array(name).min(1).max(CARD_LIMITS.values);

const projectArg = projectId
  .describe("The id of a project of the node; optional when the node serves one.")
  .optional();
const projectsArg = z
  .array(projectId)
  .min(1)
  .max(CARD_LIMITS.values)
  .describe("The projects to cover; without it, every project of the node.")
  .optional();

/** The input of each card's tool. Strict: an unknown key is refused. */
export const CARD_INPUT_SHAPES = {
  show_gate: {
    project: projectArg,
    run: runId.describe("The run that waits at the gate (`r_…`), as manager_inbox names it."),
    node: name.describe("The gate's slug, when the run waits at several (a fork).").optional(),
  },
  show_run: {
    project: projectArg,
    run: runId.describe("The run (`r_…`)."),
  },
  show_task: {
    project: projectArg,
    key: taskKey.describe("The task's key, as the tracker names it."),
  },
  show_tasks: {
    projects: projectsArg,
    status: names
      .describe("Statuses of the tracker (exact names, task_schema lists them).")
      .optional(),
    priority: names.describe("Priorities of the tracker (exact names).").optional(),
    source: names.describe("Task sources of the project (`tasks.sources`).").optional(),
    parent: taskKey.describe("Only the subtasks of this task.").optional(),
    keys: z
      .array(taskKey)
      .min(1)
      .max(CARD_LIMITS.keys)
      .describe(`A list of task keys (at most ${CARD_LIMITS.keys}) instead of a query.`)
      .optional(),
  },
  show_inbox: {
    projects: projectsArg,
    kinds: z
      .array(z.enum(INBOX_KINDS))
      .min(1)
      .max(INBOX_KINDS.length)
      .describe("Only these kinds of waits; without it, every kind.")
      .optional(),
  },
  show_plugin_proposal: {
    proposal: z
      .string()
      .regex(PLUGIN_PROPOSAL_ID_PATTERN, "not the id of a proposal (`pp_…`)")
      .describe("The proposal's id (`pp_…`), as manager_propose_plugin answered it."),
  },
  show_settings_proposal: {
    proposal: z
      .string()
      .regex(SETTINGS_PROPOSAL_ID, "not the id of a settings proposal (`sp_…`)")
      .describe("The proposal's id (`sp_…`), as settings_propose_change answered it."),
  },
  show_skill_proposal: {
    proposal: z
      .string()
      .regex(SKILL_PROPOSAL_ID, "not the id of a skill proposal (`skp_…`)")
      .describe("The proposal's id (`skp_…`), as skill_propose_change answered it."),
  },
  show_automation_proposal: {
    proposal: z
      .string()
      .regex(AUTOMATION_PROPOSAL_ID, "not the id of a proposal of an automation (`aup_…`)")
      .describe("The proposal's id (`aup_…`), as automation_propose_change answered it."),
  },
  show_automation: {
    automation: z
      .string()
      .regex(AUTOMATION_ID, "not the id of an automation (`a-…`)")
      .describe("The automation's id (`a-…`), as automation_list names it."),
  },
} as const satisfies Record<CardTool, z.ZodRawShape>;

const inputSchemas = {
  show_gate: z.object(CARD_INPUT_SHAPES.show_gate).strict(),
  show_run: z.object(CARD_INPUT_SHAPES.show_run).strict(),
  show_task: z.object(CARD_INPUT_SHAPES.show_task).strict(),
  show_tasks: z.object(CARD_INPUT_SHAPES.show_tasks).strict(),
  show_inbox: z.object(CARD_INPUT_SHAPES.show_inbox).strict(),
  show_plugin_proposal: z.object(CARD_INPUT_SHAPES.show_plugin_proposal).strict(),
  show_settings_proposal: z.object(CARD_INPUT_SHAPES.show_settings_proposal).strict(),
  show_skill_proposal: z.object(CARD_INPUT_SHAPES.show_skill_proposal).strict(),
  show_automation_proposal: z.object(CARD_INPUT_SHAPES.show_automation_proposal).strict(),
  show_automation: z.object(CARD_INPUT_SHAPES.show_automation).strict(),
} as const;

export type CardArgs<T extends CardTool> = z.infer<(typeof inputSchemas)[T]>;
export type AnyCardArgs = { [T in CardTool]: CardArgs<T> }[CardTool];

/** The input schema of one card's tool (strict). */
export const cardInputSchema = <T extends CardTool>(tool: T): (typeof inputSchemas)[T] =>
  inputSchemas[tool];

// ── snapshots ───────────────────────────────────────────────────────────────

const count = z.number().int().nonnegative();
const title = z.string().max(CARD_LIMITS.title);
/** An ISO 8601 time, as the node wrote it. */
const time = z.string().max(40);
const seconds = z.number().nonnegative();
const problems = z
  .array(z.object({ project: projectId, reason: z.string().max(CARD_LIMITS.reason) }).strict())
  .max(CARD_LIMITS.problems);

const inboxRow = z
  .object({
    kind: name,
    id: name.optional(),
    run_id: runId.optional(),
    task_key: taskKey.optional(),
    title: title.optional(),
    pipeline: name.optional(),
    node_slug: name.optional(),
    attempt: count.optional(),
    quiet_s: seconds.optional(),
    /** Why an agent is not moving (`worker_not_moving`): `agent_stopped` waits for the person. */
    why: name.optional(),
    at: time.optional(),
  })
  .strict();

const taskRow = z
  .object({
    key: taskKey,
    title,
    status: name,
    state: name.optional(),
    priority: name.optional(),
    source: name.optional(),
    parent: taskKey.optional(),
    run_count: count.optional(),
    needs_approval: z.literal(true).optional(),
    created_at: time.optional(),
  })
  .strict();

const group = <R extends z.ZodTypeAny>(row: R) =>
  z
    .object({
      project: projectId,
      /** Everything of the project that matched, not only the rows kept. */
      count,
      truncated: z.literal(true).optional(),
      rows: z.array(row).max(CARD_LIMITS.rows),
    })
    .strict();

/** A value of a setting in a card: what the catalog's controls hold (a switch, a choice, a number, a line). */
const settingValue = z.union([z.boolean(), z.number(), z.string().max(8_192), z.null()]);
const settingRef = z.string().min(1).max(200);
const controlText = z.string().max(300);

/**
 * The catalog's control of a row, spelled out: an event's reader rebuilds every object of a card with only the keys
 * its schema names (`loosen` in `sessions/events.ts`), so a passthrough here would lose the options of a choice.
 */
const settingControl = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("switch") }).strict(),
  z
    .object({
      kind: z.literal("choice"),
      options: z
        .array(
          z
            .object({
              value: z.string().max(200),
              label: controlText,
              note: controlText.optional(),
            })
            .strict(),
        )
        .max(50),
      as: z.enum(["seg", "picker"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("number"),
      min: z.number().optional(),
      max: z.number().optional(),
      empty: controlText.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("text"),
      multiline: z.boolean().optional(),
      empty: controlText.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("stored") }).strict(),
  z
    .object({
      kind: z.literal("plate"),
      opens: z.string().max(500),
      label: controlText,
      note: controlText.optional(),
    })
    .strict(),
]);

const settingRow = z
  .object({
    setting: settingRef,
    label: title,
    help: z.string().max(1_000),
    warning: z.string().max(1_000).optional(),
    widens: z.literal(true).optional(),
    widens_with: z.array(settingValue).max(10).optional(),
    hint: z
      .object({ ok: z.boolean(), text: z.string().max(300) })
      .strict()
      .optional(),
    effect: z.enum(["now", "next_run", "next_agent", "node_restart"]),
    kind: z.enum(["value", "stored", "plate"]),
    control: settingControl,
    optional: z.literal(true).optional(),
    requires: z
      .object({ when: settingValue, settings: z.array(settingRef).max(10) })
      .strict()
      .optional(),
    device: z.literal(true).optional(),
    required: z.literal(true).optional(),
    was: settingValue.optional(),
    was_stored: z.boolean().optional(),
    to: settingValue.optional(),
    action: z.enum(["set", "remove"]).optional(),
    result: z
      .object({
        to: settingValue.optional(),
        stored: z.enum(["set", "removed"]).optional(),
        edited: z.boolean().optional(),
        dropped: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** What an automation does in a few words (`automationFacts`): the node's, from its definition. */
const automationFactsCard = z
  .object({
    when: z.array(title).max(20),
    time_zone: name,
    skill: name.optional(),
    as: z.enum(["worker", "manager"]),
    project: projectId.optional(),
    budget_start: z.number().optional(),
    budget_day: z.number().optional(),
  })
  .strict();

const SNAPSHOTS = {
  show_gate: z
    .object({
      project: projectId,
      run_id: runId,
      pipeline: name.optional(),
      slug: name.optional(),
      status: name.optional(),
      task_key: taskKey.optional(),
      title: title.optional(),
      node_slug: name,
      attempt: count.optional(),
      since: time.optional(),
      instructions: z.string().max(CARD_LIMITS.instructions).optional(),
      /** The gate's place among the steps the run has visited, and how many those are. */
      step: z.object({ index: z.number().int().positive(), of: count }).strict().optional(),
      changes: z
        .object({
          kind: z.enum(["changes", "unavailable", "no_repo"]),
          files: count,
          lines: count,
        })
        .strict(),
      attachments: count,
    })
    .strict(),
  show_run: z
    .object({
      project: projectId,
      run_id: runId,
      pipeline: name.optional(),
      slug: name.optional(),
      status: name,
      task_key: taskKey.optional(),
      total_s: seconds,
      work_s: seconds,
      waiting_s: seconds,
      steps: z
        .array(z.object({ node: name, gate: z.boolean(), attempts: count, seconds }).strict())
        .max(CARD_LIMITS.steps),
      steps_omitted: count.optional(),
      /** What of it waits for the person now. */
      waiting: z
        .array(
          z.object({ kind: name, node_slug: name.optional(), attempt: count.optional() }).strict(),
        )
        .max(CARD_LIMITS.steps),
    })
    .strict(),
  show_task: z
    .object({
      project: projectId,
      key: taskKey,
      title,
      status: name,
      state: name.optional(),
      priority: name.optional(),
      type: name.optional(),
      source: name.optional(),
      parent: taskKey.optional(),
      url: z.string().max(1_000).optional(),
      runs: count,
      subtasks: z.object({ done: count, total: count }).strict().optional(),
      needs_approval: z.literal(true).optional(),
    })
    .strict(),
  show_tasks: z
    .object({
      /** Tasks that matched in every project (a lower bound when one is `truncated`). */
      total: count,
      /** Rows kept here, oldest first. */
      listed: count,
      groups: z.array(group(taskRow)).max(CARD_LIMITS.rows),
      problems: problems.optional(),
    })
    .strict(),
  show_inbox: z
    .object({
      total: count,
      listed: count,
      groups: z.array(group(inboxRow)).max(CARD_LIMITS.rows),
      problems: problems.optional(),
    })
    .strict(),
  /**
   * A plugin an agent proposed: the one card whose text is an agent's own words (what the plugin would do, and why),
   * since they are what the person judges; the node redacted them when it kept the proposal, and the card says whose
   * words they are.
   */
  show_plugin_proposal: z
    .object({
      id: z.string().regex(PLUGIN_PROPOSAL_ID_PATTERN),
      kind: z.enum(["tools", "tracker", "code-host"]),
      idea: z.string().min(1).max(CARD_LIMITS.proposal),
      why: z.string().min(1).max(CARD_LIMITS.proposal),
      project: projectId.optional(),
      by: z.enum(["manager", "worker"]),
      run: runId.optional(),
      proposed_at: time,
    })
    .strict(),
  /**
   * Settings a manager proposed (TASK-9W9E): every label, control and current value comes from the node's catalog
   * and its reads, never from the agent; the agent's only words are the title. No credential is in it.
   */
  show_settings_proposal: z
    .object({
      id: z.string().regex(SETTINGS_PROPOSAL_ID),
      title,
      scope: z.enum(["node", "project", "app"]),
      project: projectId.optional(),
      state: z.enum(["waits", "applied", "discarded", "replaced"]),
      by: z.enum(["manager", "mcp"]),
      groups: z
        .array(
          z
            .object({
              scope: z.enum(["node", "project", "app"]),
              owner: z.string().max(64),
              section: name,
              section_label: name,
              rows: z.array(settingRow).max(40),
            })
            .strict(),
        )
        .max(40),
      proposed_at: z.number().int().nonnegative(),
      decided_at: z.number().int().nonnegative().optional(),
    })
    .strict(),
  /**
   * A skill an agent proposed (`docs/skills.md`, "Proposals"): a short card, its name, where it goes and the agent's
   * line of when to use it and why; the text and its difference from the skill as it is are read from the node when
   * the person opens it.
   */
  show_skill_proposal: z
    .object({
      id: z.string().regex(SKILL_PROPOSAL_ID),
      name: z.string().regex(SKILL_NAME),
      scope: z.enum(["project", "node"]),
      project: projectId.optional(),
      /** A change of a skill that exists; a new skill otherwise. */
      change: z.boolean(),
      description: z.string().min(1).max(1024),
      roles: z.array(z.enum(SKILL_ROLES)).min(1).max(SKILL_ROLES.length),
      why: z.string().min(1).max(CARD_LIMITS.proposal),
      by: z.enum(["manager", "worker"]),
      /** The files of the skill, `SKILL.md` among them. */
      files: count,
      proposed_at: time,
    })
    .strict(),
  /**
   * What a manager proposed about an automation (`docs/automations.md`, "Proposals"): what it does and what changes
   * are the node's words, from the definition; only `reason` is the agent's, and the card says so.
   */
  show_automation_proposal: z
    .object({
      id: z.string().regex(AUTOMATION_PROPOSAL_ID),
      kind: z.enum(AUTOMATION_PROPOSAL_KINDS),
      automation: z.string().regex(AUTOMATION_ID),
      name: title,
      reason: z.string().max(CARD_LIMITS.proposal),
      facts: automationFactsCard.optional(),
      changes: z
        .array(z.object({ field: name, was: title.optional(), becomes: title.optional() }).strict())
        .max(20)
        .optional(),
      proposed_at: z.number().int().nonnegative(),
    })
    .strict(),
  /** An automation the person may start: read again from the node when the card is drawn and when Run now is pressed. */
  show_automation: z
    .object({
      id: z.string().regex(AUTOMATION_ID),
      name: title,
      facts: automationFactsCard,
      enabled: z.boolean(),
    })
    .strict(),
} as const satisfies Record<CardTool, z.ZodTypeAny>;

export type CardSnapshot<T extends CardTool> = z.infer<(typeof SNAPSHOTS)[T]>;
export type InboxCardRow = z.infer<typeof inboxRow>;
export type TaskCardRow = z.infer<typeof taskRow>;

/** The snapshot schema of one card (strict). */
export const cardSnapshotSchema = <T extends CardTool>(tool: T): (typeof SNAPSHOTS)[T] =>
  SNAPSHOTS[tool];

// ── checks ──────────────────────────────────────────────────────────────────

export type CardCheck<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; issues: { path: (string | number)[]; message: string }[] };

const problemOf = (what: string, error: z.ZodError): CardCheck<never> => {
  const first = error.issues[0];
  const where = first?.path.join(".");
  return {
    ok: false,
    message:
      first?.code === "unrecognized_keys"
        ? `${what} does not take ${first.keys.join(", ")}`
        : `bad ${what}${where ? ` at "${where}"` : ""}: ${first?.message ?? "invalid"}`,
    issues: error.issues.map((i) => ({ path: i.path, message: i.message })),
  };
};

/**
 * The arguments of a card's tool, strictly: the schema, then what one schema cannot say (`show_tasks` takes a query
 * or a list of keys, not both).
 */
export function checkCardArgs<T extends CardTool>(tool: T, raw: unknown): CardCheck<CardArgs<T>> {
  const parsed = inputSchemas[tool].safeParse(raw ?? {});
  if (!parsed.success) return problemOf(tool, parsed.error);
  if (tool === "show_tasks") {
    const args = parsed.data as CardArgs<"show_tasks">;
    const query = (["status", "priority", "source", "parent"] as const).filter(
      (k) => args[k] !== undefined,
    );
    if (args.keys !== undefined && query.length > 0) {
      return {
        ok: false,
        message: `show_tasks takes a query or keys, not both: drop keys or ${query.join(", ")}`,
        issues: [{ path: ["keys"], message: "a query or keys, not both" }],
      };
    }
  }
  return { ok: true, value: parsed.data as CardArgs<T> };
}

export function checkCardSnapshot<T extends CardTool>(
  tool: T,
  raw: unknown,
): CardCheck<CardSnapshot<T>> {
  const parsed = SNAPSHOTS[tool].safeParse(raw);
  if (!parsed.success) return problemOf(`snapshot of ${tool}`, parsed.error);
  const size = new TextEncoder().encode(JSON.stringify(parsed.data)).length;
  if (size > CARD_LIMITS.snapshotBytes) {
    return {
      ok: false,
      message: `the snapshot of ${tool} weighs ${size} bytes, more than ${CARD_LIMITS.snapshotBytes}`,
      issues: [{ path: [], message: "too large" }],
    };
  }
  return { ok: true, value: parsed.data as CardSnapshot<T> };
}

/** What a server hands its holder, and what the holder keeps as a `ui.show` (with its own head and turn). */
export interface CardShow {
  tool: CardTool;
  uri: CardUri;
  args: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  /** When the server took the snapshot (milliseconds). */
  at: number;
}

/**
 * A whole show, as a holder receives it: the tool and its resource agree, and the arguments and the snapshot hold
 * to that tool's schemas. Closed: anything else is refused.
 */
export function checkCardShow(raw: unknown): CardCheck<CardShow> {
  const fail = (message: string): CardCheck<never> => ({
    ok: false,
    message,
    issues: [{ path: [], message }],
  });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("not an object");
  const { tool, uri, args, snapshot, at, ...rest } = raw as Record<string, unknown>;
  const stray = Object.keys(rest);
  if (stray.length > 0) return fail(`a card does not take ${stray.join(", ")}`);
  if (typeof tool !== "string" || !isCardTool(tool)) return fail("not a card's tool");
  if (uri !== CARD_URIS[tool]) return fail(`${tool} shows ${CARD_URIS[tool]}, not ${String(uri)}`);
  if (typeof at !== "number" || !Number.isInteger(at) || at < 0) return fail("no time");
  const checkedArgs = checkCardArgs(tool, args);
  if (!checkedArgs.ok) return checkedArgs;
  const checkedSnapshot = checkCardSnapshot(tool, snapshot);
  if (!checkedSnapshot.ok) return checkedSnapshot;
  return {
    ok: true,
    value: {
      tool,
      uri: CARD_URIS[tool],
      args: checkedArgs.value as Record<string, unknown>,
      snapshot: checkedSnapshot.value as Record<string, unknown>,
      at,
    },
  };
}

// ── notes to the agent ──────────────────────────────────────────────────────

/**
 * The mark a decision made from a card carries on the node's API (`via`): `card:` and the id of the `ui.show` event
 * that drew the card. Only the node turns it into a note, and only for a card it finds in a manager's feed.
 */
export const CARD_VIA_PATTERN =
  /^card:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const cardVia = (eventId: string): string => `card:${eventId}`;

/** The id of the `ui.show` event a `via` names, or nothing for one that is not a card's. */
export const cardOfVia = (via: unknown): string | undefined =>
  typeof via === "string" && CARD_VIA_PATTERN.test(via) ? via.slice("card:".length) : undefined;

/** How long a holder gathers notes before it tells its agent: a row of decisions is one message. */
export const CARD_NOTE_BATCH_MS = 3_000;
/** The most notes one message carries; more are counted, not listed. */
export const CARD_NOTE_LINES = 20;

/**
 * What the person did through a card, as the node recorded it (`docs/plans/agent_cards.md`, "Telling the agent what
 * the person did"): ids, an outcome and counts, never a word of the person's or of the card. Strict.
 */
const runNoteSchema = z
  .object({
    /** The `ui.show` event the decision came through. */
    card: z.string().regex(UUID_PATTERN),
    kind: z.enum(["gate", "pause"]),
    outcome: z.enum(["approved", "sent_back", "resumed"]),
    project: projectId,
    run: runId,
    task: taskKey.optional(),
    /** The gate's or the paused step's slug. */
    node: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/, "not a step's slug"),
    /** The gate's comments that went to the run's agent with the decision. */
    comments: z.number().int().nonnegative().max(100_000),
    at: z.number().int().nonnegative(),
  })
  .strict();

/**
 * A proposal of settings the person accepted or discarded in its card (TASK-9W9E): the settings by id, whether the
 * person changed or left out each, and a value only where it is one of the catalog's own (a switch, a choice, a
 * number); a line the person typed and every credential are left for the agent to read with `settings_get`.
 */
const settingsNoteSchema = z
  .object({
    card: z.string().regex(UUID_PATTERN),
    kind: z.literal("settings"),
    outcome: z.enum(["applied", "discarded"]),
    proposal: z.string().regex(SETTINGS_PROPOSAL_ID),
    project: projectId.optional(),
    rows: z
      .array(
        z
          .object({
            setting: settingRef,
            edited: z.boolean(),
            dropped: z.boolean(),
            to: z.union([z.boolean(), z.number(), z.string().max(100), z.null()]).optional(),
          })
          .strict(),
      )
      .max(40),
    at: z.number().int().nonnegative(),
  })
  .strict();

/** A proposal about an automation the person decided in its card or its form: ids and the names of fields. */
const automationNoteSchema = z
  .object({
    card: z.string().regex(UUID_PATTERN),
    kind: z.literal("automation"),
    outcome: z.enum(["accepted", "discarded"]),
    change: z.enum(AUTOMATION_PROPOSAL_KINDS),
    proposal: z.string().regex(AUTOMATION_PROPOSAL_ID),
    automation: z.string().regex(AUTOMATION_ID),
    /** Whether a new one was turned on with it. */
    enabled: z.boolean().optional(),
    /** The fields the person accepted other than they were proposed. */
    edited: z.array(name).max(20),
    at: z.number().int().nonnegative(),
  })
  .strict();

const cardNoteSchema = z.union([runNoteSchema, settingsNoteSchema, automationNoteSchema]);

export type CardNote = z.infer<typeof cardNoteSchema>;
export type RunCardNote = z.infer<typeof runNoteSchema>;
export type SettingsCardNote = z.infer<typeof settingsNoteSchema>;
export type AutomationCardNote = z.infer<typeof automationNoteSchema>;

export function checkCardNote(raw: unknown): CardCheck<CardNote> {
  const parsed = cardNoteSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : problemOf("note", parsed.error);
}

/** Whether a card is the one of this proposal. */
export function cardNamesProposal(card: { args: unknown }, proposal: string): boolean {
  return (card.args as { proposal?: unknown } | null)?.proposal === proposal;
}

/** Whether a card (its arguments or its snapshot) names this run: a note goes only to the card the decision was about. */
export function cardNamesRun(card: { args: unknown; snapshot: unknown }, run: string): boolean {
  const seen = (value: unknown, depth: number): boolean => {
    if (depth > 6 || typeof value !== "object" || value === null) return false;
    if (Array.isArray(value)) return value.some((one) => seen(one, depth + 1));
    const record = value as Record<string, unknown>;
    if (record.run === run || record.run_id === run) return true;
    return Object.values(record).some((one) => seen(one, depth + 1));
  };
  return seen(card.args, 0) || seen(card.snapshot, 0);
}

const timeOf = (at: number): string => `${new Date(at).toISOString().slice(11, 16)} UTC`;

const settingsLine = (note: SettingsCardNote): string => {
  if (note.outcome === "discarded") {
    return `the person discarded the settings proposal ${note.proposal} at ${timeOf(note.at)}`;
  }
  const rows = note.rows.map((row) =>
    row.dropped
      ? `${row.setting} left out`
      : `${row.setting}${row.to === undefined ? " set (read it with settings_get)" : ` → ${JSON.stringify(row.to)}`}${row.edited ? " (changed by the person)" : ""}`,
  );
  return `the person applied the settings proposal ${note.proposal} at ${timeOf(note.at)}: ${rows.join("; ") || "nothing to apply"}`;
};

const automationLine = (note: AutomationCardNote): string => {
  const what = `the proposal ${note.proposal} (${note.change} of the automation ${note.automation})`;
  if (note.outcome === "discarded") {
    return `the person discarded ${what} at ${timeOf(note.at)}`;
  }
  const on = note.enabled === undefined ? "" : note.enabled ? ", turned on" : ", left off";
  const edited =
    note.edited.length === 0
      ? ""
      : `; they changed ${note.edited.join(", ")} (read it with automation_get)`;
  return `the person accepted ${what} at ${timeOf(note.at)}${on}${edited}`;
};

/** What a note is about, for the audit. */
export const cardNoteSubject = (note: CardNote): string =>
  "proposal" in note ? note.proposal : `${note.run} ${note.node}`;

const noteLine = (note: CardNote): string => {
  if (note.kind === "automation") return automationLine(note);
  if (note.kind === "settings") return settingsLine(note);
  const verb =
    note.outcome === "approved"
      ? "approved"
      : note.outcome === "sent_back"
        ? "sent back"
        : "resumed";
  const where = note.task === undefined ? note.project : `${note.task}, ${note.project}`;
  const comments =
    note.comments === 0
      ? ""
      : `; ${note.comments} comment${note.comments === 1 ? "" : "s"} went to the run's agent`;
  return `the person ${verb} ${note.node} of ${note.run} (${where}) at ${timeOf(note.at)}${comments}`;
};

/**
 * The message kodel gives a manager for notes of its cards: one line per decision, built only from the node's
 * facts. The words are kodel's; the agent reads the current state with its own tools.
 */
export function cardNotesText(notes: readonly CardNote[]): string {
  const read = "Read manager_inbox before you act on anything else";
  if (notes.length === 1) {
    return `Kodel: from your card, ${noteLine(notes[0] as CardNote)}. ${read} it showed.`;
  }
  const listed = notes.slice(0, CARD_NOTE_LINES).map((note) => `- ${noteLine(note)}`);
  const more = notes.length - listed.length;
  return [
    `Kodel: from your cards, ${notes.length} decisions:`,
    ...listed,
    ...(more > 0 ? [`- and ${more} more`] : []),
    `${read} they showed.`,
  ].join("\n");
}
