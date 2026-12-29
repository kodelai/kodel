/**
 * The contract of `/v1` as a check any host can be run against: this kodel's node today, Kodel Server once it serves the
 * same API. It reads the answers of the main scenario (the node, its projects, the inbox, the managers, a project's
 * rights, tasks, runs and sessions, its Queue, its pipelines and the proposals that wait, a run's detail and feed) and
 * holds each to a schema of what the screens read from it, besides the version of the API on every answer, the refusal
 * of another version, the node's event stream and its MCP endpoint.
 *
 * A schema names the fields a client relies on, with their types and the values of their enums; a host may send more
 * (an addition is no break), and the schemas do not describe what no screen reads. Each schema is held to the type
 * of `contract.ts` it stands for at compile time (`fits` below), so the two cannot drift apart without the typecheck
 * saying so. A subpath of its own (`@kodel-ai/node-client/contract-check`): the page's bundle does not carry zod.
 */

import type { CheckItem, RunFeedAnswer } from "@kodel-ai/run-feed";
import { z } from "zod/v3";
import { NODE_API_HEADER, NODE_API_VERSION } from "./api-version";
import type { Fetch } from "./client";
import type {
  GateDetail,
  InboxView,
  ManagerView,
  Me,
  NodeView,
  PipelineChangeView,
  PipelineListView,
  PipelineProposalView,
  PipelineView,
  ProjectView,
  QueueView,
  RerunCheckView,
  RerunView,
  RunInterveneView,
  RunOverrideCheckView,
  RunOverrideView,
  RunSkipCheckView,
  RunSkipMarkCheckView,
  RunSkipView,
  Session,
  TasksLoad,
  WorkerView,
} from "./contract";
import { withoutTrailing } from "./trailing";

/** Compiles only when every value of type `T` passes for what schema `S` reads: the schema asks nothing `T` lacks. */
type Fits<T, S extends z.ZodTypeAny> = T extends z.input<S> ? true : false;
const fits = <T, S extends z.ZodTypeAny>(_schema: S, ok: Fits<T, S>): void => {
  void ok;
};

const nodeSchema = z.object({
  pid: z.number(),
  started: z.number(),
  build: z.string(),
  url: z.string(),
  mcp: z.boolean(),
  ask: z.boolean(),
  demo: z.boolean().optional(),
});
fits<NodeView, typeof nodeSchema>(nodeSchema, true);

const pauseSchema = z.object({ by: z.string(), at: z.number() });
const countsSchema = z.object({
  workers: z.number(),
  max_workers: z.number(),
  waiting: z.number(),
  max_open: z.number(),
});
const queueMemberSchema = z.object({
  key: z.string().min(1),
  by: z.enum(["person", "manager", "autostart", "dispatcher"]),
  pinned: z.boolean(),
  why: z.string().optional(),
});

const projectSchema = z.object({
  id: z.string().min(1),
  uuid: z.string().optional(),
  repositories: z
    .array(
      z.object({
        name: z.string(),
        clone_url: z.string().optional(),
        default_branch: z.string(),
        primary: z.boolean(),
      }),
    )
    .optional(),
  state: z.enum(["active", "idle", "off", "error", "missing"]),
  reason: z.string().optional(),
  autostart: z
    .object({
      on: z.boolean(),
      setting: z.boolean(),
      node_paused: pauseSchema.optional(),
      paused: pauseSchema.optional(),
      why: z.string().optional(),
      stop: z
        .object({
          kind: z.enum(["limit", "launch", "dead", "blocked"]),
          until: z.number().optional(),
          agent: z.string().optional(),
          line: z.string(),
          command: z.string().optional(),
        })
        .optional(),
      queue: z.array(z.string()).optional(),
      full: countsSchema.optional(),
      // The Queue and Autostart of TASK-NBWQ, as the board reads them from the project.
      members: z.array(queueMemberSchema).optional(),
      why_not: z.record(z.string()).optional(),
      holds: z.record(z.string()).optional(),
      places: z.record(z.number()).optional(),
      counts: countsSchema.optional(),
      autostart: z
        .object({
          enabled: z.boolean(),
          size: z.number(),
          min: z.number(),
          hold_new: z.boolean(),
          new_off: z.literal(true).optional(),
        })
        .optional(),
    })
    .optional(),
  serving_since: z.number().optional(),
  counts: z
    .object({
      runs: z.number().optional(),
      waiting: z.number().optional(),
      agents: z.number().optional(),
    })
    .optional(),
});
fits<ProjectView, typeof projectSchema>(projectSchema, true);

const optionalFlag = z.boolean().optional();
const meSchema = z.object({
  device: z.object({ id: z.string(), name: z.string() }),
  project: z.string(),
  source: z.enum(["demo", "project"]),
  canDecide: z.boolean(),
  canComment: z.boolean(),
  canAsk: z.boolean(),
  canCommentTask: z.boolean(),
  canCreateTask: z.boolean(),
  canPublishTask: optionalFlag,
  canApproveTask: optionalFlag,
  canCancel: z.boolean(),
  canStartTask: z.boolean(),
  canStopAgent: z.boolean(),
  canRestartAgent: optionalFlag,
  canStopRun: optionalFlag,
  canIntervene: optionalFlag,
  canOverride: optionalFlag,
  canSkip: optionalFlag,
  canMarkSkip: optionalFlag,
  canLinkTask: optionalFlag,
  canAck: optionalFlag,
  canChat: z.boolean(),
  canWorkers: optionalFlag,
  canPipelines: optionalFlag,
});
fits<Me, typeof meSchema>(meSchema, true);

const inboxSchema = z.object({
  project: z.string(),
  kind: z.string(),
  run_id: z.string().optional(),
  task: z.string().optional(),
  key: z.string().optional(),
  title: z.string().optional(),
  node_slug: z.string().optional(),
  attempt: z.number().int().optional(),
  command: z.string().optional(),
  why: z.string().optional(),
  // F2: the stage and the roles that decide, and a proposal's id.
  stage: z.string().optional(),
  roles: z.array(z.string()).optional(),
  proposal_id: z.string().min(1).optional(),
});
fits<InboxView, typeof inboxSchema>(inboxSchema, true);

const taskRowSchema = z.object({
  key: z.string().min(1),
  title: z.string(),
  state: z.enum(["todo", "progress", "done"]),
  status: z.string(),
  priority: z.string().optional(),
  parent: z.string().optional(),
  runCount: z.number(),
  waitsForApproval: z.boolean().optional(),
  blockedBy: z.array(z.string()).optional(),
  changedAt: z.number().optional(),
});
const tasksSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    rows: z.array(taskRowSchema),
    more: z.boolean(),
    problems: z.number(),
    todo: z.array(taskRowSchema),
    todoCut: z.boolean(),
    refreshing: z.boolean().optional(),
  }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
fits<TasksLoad, typeof tasksSchema>(tasksSchema, true);

/** One decision that waits in a run (`DecisionRef`): a gate, a pause or a question (TASK-F8Y4). */
const decisionRefSchema = z.object({
  kind: z.enum(["gate", "pause", "question"]),
  node: z.string().min(1),
  attempt: z.number().int().optional(),
  prompt: z.string(),
  command: z.string(),
  question: z.string().optional(),
  overridable: z.literal(true).optional(),
});

/** A question a step asks the person (`OpenQuestion`, TASK-F8Y4): the agent's or the engine's. */
const openQuestionSchema = z.object({
  id: z.string().min(1),
  node: z.string().min(1),
  attempt: z.number(),
  from: z.enum(["agent", "engine"]),
  check: z.string().optional(),
  message: z.string().optional(),
  questions: z.array(
    z.object({
      id: z.string().min(1),
      question: z.string(),
      context: z.string().optional(),
      options: z.array(
        z.object({
          id: z.string().min(1),
          label: z.string(),
          leadsTo: z.string().optional(),
          personOnly: z.literal(true).optional(),
        }),
      ),
      recommendation: z.string(),
    }),
  ),
});

const decisionKind = z.enum(["gate", "pause", "pipeline_change", "question", "intervention"]);

const interventionSchema = z.object({
  node: z.string().min(1),
  attempt: z.number(),
  reason: z.string(),
  since: z.number(),
});

/** A run's card on the board: what every card reads; the rest of `Session` is read only for some runs. */
const runCardSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  pipeline: z.string(),
  status: z.enum(["waiting", "running", "failed", "done", "canceled", "unreadable"]),
  need: z.enum(["hand_edit", "pipeline_edit", "paused", "approve", "answer"]).optional(),
  activity: z.enum(["working", "agent", "quiet"]).optional(),
  step: z.string(),
  since: z.number(),
  taskKey: z.string().optional(),
  taskTitle: z.string().optional(),
  // What waits in the run (gates, pauses and the questions of TASK-F8Y4) and what is asked of the person.
  decisions: z.array(decisionRefSchema).optional(),
  questions: z.array(openQuestionSchema).optional(),
  besides: z
    .array(
      z.object({
        kind: z.enum(["gate", "pause", "question"]),
        node: z.string().min(1),
        command: z.string(),
      }),
    )
    .optional(),
  // The last wait and the decision after it (F1: who decided, through a manager or not).
  lastWait: z
    .object({ seq: z.number(), ts: z.number(), kind: decisionKind, node: z.string() })
    .optional(),
  decision: z
    .object({
      seq: z.number(),
      ts: z.number(),
      kind: decisionKind,
      node: z.string(),
      outcome: z.enum([
        "approved",
        "rejected",
        "resumed",
        "overridden",
        "skipped",
        "accepted",
        "dropped",
        "answered",
        "ended",
      ]),
      reason: z.string().optional(),
      byAgent: z.boolean(),
      viaManager: z.boolean().optional(),
    })
    .optional(),
  moved: z.boolean().optional(),
  // TASK-S8RK: a stop after the current step, and an intervention in an agent step.
  stopAfterStep: z.enum(["marked", "stopped"]).optional(),
  pipelineChange: z.boolean().optional(),
  intervention: interventionSchema.optional(),
});
fits<Session, typeof runCardSchema>(runCardSchema, true);

const agentFields = {
  id: z.string().min(1),
  name: z.string(),
  mode: z.literal("sdk"),
  engine: z.string().optional(),
  state: z.enum(["starting", "running", "exited", "killed", "lost", "unknown"]),
  capabilities: z.object({}),
};
const workerSchema = z.object({
  ...agentFields,
  wid: z.string().min(1),
  task: z.string().optional(),
  title: z.string(),
  branch: z.string(),
  shared: z.boolean(),
  started_at: z.number(),
  last_at: z.number(),
});
fits<WorkerView, typeof workerSchema>(workerSchema, true);
const managerSchema = z.object({
  ...agentFields,
  title: z.string(),
  started_at: z.number(),
  last_at: z.number(),
});
fits<ManagerView, typeof managerSchema>(managerSchema, true);

const nullableString = z.string().nullable();
/** One check of a step's card (`CheckItem`): what the card of a check reads. */
const checkItemSchema = z.object({
  id: z.string(),
  index: z.number(),
  kind: z.string(),
  label: z.string(),
  what: z.string().optional(),
  status: z.enum([
    "next",
    "running",
    "passed",
    "failed",
    "not_run",
    "paused",
    "overridden",
    "outdated",
  ]),
  startedAt: z.string().optional(),
  durationMs: z.number().optional(),
  reason: z.string().optional(),
  command: z.string().optional(),
  exitCode: z.number().optional(),
  outputTail: z.string().optional(),
  output: z.object({ bytes: z.number(), truncated: z.boolean() }).optional(),
  rounds: z
    .object({
      current: z.number(),
      max: z.number(),
      history: z.array(z.object({ round: z.number(), passed: z.boolean(), findings: z.number() })),
    })
    .optional(),
  usage: z.object({ tokens: z.number().optional(), costUsd: z.number().optional() }).optional(),
  findings: z
    .array(
      z.object({
        id: z.string().optional(),
        severity: z.string().optional(),
        location: z.string().optional(),
        description: z.string(),
      }),
    )
    .optional(),
  ranOn: z.string().optional(),
  for: z.enum(["step", "gate_rerun"]).optional(),
});
fits<CheckItem, typeof checkItemSchema>(checkItemSchema, true);

/** A stage of a pipeline (F2), with the roles that own it. */
const stageSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  owner: z.array(z.string()),
});

const runFeedSchema = z.object({
  ok: z.literal(true),
  run: z.object({
    runId: z.string().min(1),
    pipelineName: z.string(),
    taskKey: z.string().optional(),
    status: z.enum(["running", "completed", "failed", "canceled"]),
    steps: z.array(
      z.object({
        slug: z.string(),
        name: z.string(),
        status: z.enum([
          "pending",
          "running",
          "waiting",
          "passed",
          "approved",
          "rejected",
          "failed",
          "skipped",
        ]),
        attempt: z.number(),
        attempts: z.number().optional(),
        // Who holds the step: at a gate, the roles that own it and who decided it (F1, F2).
        holder: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("this_session") }),
            z.object({
              kind: z.literal("other_session"),
              sessionId: z.string(),
              runner: z.string(),
            }),
            z.object({ kind: z.literal("platform") }),
            z.object({
              kind: z.literal("human"),
              roles: z.array(z.string()),
              decidedBy: z.string().optional(),
            }),
            z.object({ kind: z.literal("delegate"), sessionId: z.string(), engine: z.string() }),
          ])
          .nullable(),
        checks: z.array(checkItemSchema).optional(),
        stage: z.string().optional(),
        // TASK-S8RK: a mark to skip, a step the route comes to again, one never skipped, a stop, a retry.
        skipMark: z.object({ reason: z.string() }).optional(),
        ahead: z.boolean().optional(),
        noSkip: z.boolean().optional(),
        stopped: z.boolean().optional(),
        retried: z.boolean().optional(),
      }),
    ),
    // F2: the stages of the pipeline, each with the roles that own it.
    stages: z.array(stageSchema).optional(),
  }),
  start: z.object({}).nullable(),
  events: z.array(
    z.object({
      seq: z.number(),
      ts: z.string(),
      type: z.string(),
      task_id: nullableString,
      run_id: nullableString,
      node_slug: nullableString,
      payload: z.record(z.unknown()),
    }),
  ),
  turns: z.array(
    z.object({
      id: z.string(),
      turn_index: z.number(),
      prompt: nullableString,
      status: z.string(),
    }),
  ),
  cursor: z.string(),
});
fits<RunFeedAnswer, typeof runFeedSchema>(runFeedSchema, true);

/**
 * What a gate says of the freshness of the run's results (TASK-S8RK): the part of a run's detail (`GET
 * /v1/projects/{id}/runs/{run}`) the gate's screens read to say what is outdated.
 */
export const gateFreshnessSchema = z.object({
  freshness: z.enum(["fresh", "outdated", "unknown"]).optional(),
  outdated: z
    .array(
      z.object({
        node: z.string().min(1),
        attempt: z.number(),
        index: z.number().optional(),
        kind: z.string().optional(),
        check_id: z.string().optional(),
        bound: z.enum(["tree", "attachment"]),
        rerunnable: z.literal(true).optional(),
        durationMs: z.number().optional(),
        failed: z.literal(true).optional(),
      }),
    )
    .optional(),
  uncommitted: z.literal(true).optional(),
  branchesWrote: z.literal(true).optional(),
  // The latest re-run at the gate (TASK-S8RK, step 3).
  rerun: z
    .object({
      running: z.boolean(),
      items: z.array(
        z.object({
          node: z.string().min(1),
          index: z.number().optional(),
          kind: z.string().optional(),
          check_id: z.string().optional(),
          status: z.enum(["queued", "running", "passed", "failed"]),
          durationMs: z.number().optional(),
          reason: z.string().optional(),
          othersWrote: z.literal(true).optional(),
        }),
      ),
    })
    .optional(),
  overrides: z
    .array(
      z.object({
        node: z.string().min(1),
        attempt: z.number().optional(),
        check_id: z.string().min(1),
        kind: z.string().optional(),
        reason: z.string(),
        at: z.enum(["pause", "gate"]),
        ts: z.number(),
      }),
    )
    .optional(),
});
fits<
  Pick<
    GateDetail,
    "freshness" | "outdated" | "uncommitted" | "branchesWrote" | "rerun" | "overrides"
  >,
  typeof gateFreshnessSchema
>(gateFreshnessSchema, true);

/**
 * An intervention in an agent step (TASK-S8RK): what a run's session says of the open one, and what `POST
 * /v1/projects/{id}/runs/{run}/intervene` answers once done.
 */
export const sessionInterventionSchema = z.object({
  intervention: interventionSchema.optional(),
});
fits<Pick<Session, "intervention">, typeof sessionInterventionSchema>(
  sessionInterventionSchema,
  true,
);

export const runInterveneSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["started", "ended", "already"]),
    run_id: z.string().min(1),
    node: z.string().min(1),
    attempt: z.number(),
  }),
  z.object({ status: z.literal("refused"), code: z.string(), reason: z.string() }),
]);
fits<RunInterveneView, typeof runInterveneSchema>(runInterveneSchema, true);

/** What a re-run at a gate would run (`POST /v1/projects/{id}/runs/{run}/rerun/check`, TASK-S8RK step 3). */
export const rerunCheckSchema = z.union([
  z.object({
    ok: z.literal(true),
    gate: z.string().min(1),
    items: z.array(
      z.object({
        node: z.string().min(1),
        check_id: z.string().optional(),
        index: z.number().optional(),
      }),
    ),
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
fits<RerunCheckView, typeof rerunCheckSchema>(rerunCheckSchema, true);

/** What came of a confirmed re-run (`POST /v1/projects/{id}/runs/{run}/rerun`). */
export const rerunSchema = z.union([
  z.object({ ok: z.literal(true), gate: z.string().min(1) }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
fits<RerunView, typeof rerunSchema>(rerunSchema, true);

/** What a skip at a pause would do (TASK-S8RK, `POST /v1/projects/{id}/runs/{run}/skip/check`): the pause pin reads it. */
export const runSkipCheckSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    node: z.string().min(1),
    pause: z.string(),
    attempt: z.number().optional(),
    label: z.string(),
    next: z.string(),
    attachments: z.array(z.string()),
    readers: z.array(z.object({ node: z.string().min(1), reads: z.array(z.string()) })),
    flow: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    node: z.string(),
    code: z.string(),
    reason: z.string(),
    targets: z.array(z.string()),
  }),
]);
fits<RunSkipCheckView, typeof runSkipCheckSchema>(runSkipCheckSchema, true);

/** What a skip did (`POST /v1/projects/{id}/runs/{run}/skip`). */
export const runSkipSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("skipped"), run_id: z.string(), node: z.string() }),
  z.object({
    status: z.literal("marked"),
    run_id: z.string(),
    node: z.string(),
    noop: z.literal(true).optional(),
  }),
  z.object({
    status: z.literal("cleared"),
    run_id: z.string(),
    node: z.string(),
    noop: z.literal(true).optional(),
  }),
  z.object({ status: z.literal("refused"), code: z.string(), reason: z.string() }),
]);
fits<RunSkipView, typeof runSkipSchema>(runSkipSchema, true);

/** What an override of a check would do (TASK-S8RK, `POST /v1/projects/{id}/runs/{run}/override/check`). */
export const runOverrideCheckSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    check: z.string().min(1),
    node: z.string().min(1),
    attempt: z.number(),
    at: z.enum(["pause", "gate"]),
    pause: z.string().optional(),
    gate: z.string().optional(),
    flow: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    check: z.string(),
    code: z.string(),
    reason: z.string(),
    targets: z.array(z.string()),
  }),
]);
fits<RunOverrideCheckView, typeof runOverrideCheckSchema>(runOverrideCheckSchema, true);

/** What an override did (`POST /v1/projects/{id}/runs/{run}/override`). */
export const runOverrideSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("overridden"),
    run_id: z.string(),
    check: z.string(),
    at: z.enum(["pause", "gate"]),
  }),
  z.object({ status: z.literal("refused"), code: z.string(), reason: z.string() }),
]);
fits<RunOverrideView, typeof runOverrideSchema>(runOverrideSchema, true);

/** What a mark to skip a step in advance would do (step 6, `POST R/skip/check` with `mark: true`): the rail reads it. */
export const runSkipMarkCheckSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    node: z.string().min(1),
    label: z.string(),
    next: z.string(),
    attachments: z.array(z.string()),
    readers: z.array(z.object({ node: z.string().min(1), reads: z.array(z.string()) })),
    flow: z.number(),
  }),
  z.object({ ok: z.literal(false), node: z.string(), code: z.string(), reason: z.string() }),
]);
fits<RunSkipMarkCheckView, typeof runSkipMarkCheckSchema>(runSkipMarkCheckSchema, true);

/**
 * A run's detail (`GET /v1/projects/{id}/runs/{run}`, `GateDetail`): where it waits or is, the steps it visited with
 * each try's decision and who made it (F1: `agent`, `person via web`, ...), and the freshness of its results at a gate
 * (TASK-S8RK).
 */
export const runDetailSchema = gateFreshnessSchema.extend({
  kind: z.enum(["gate", "running"]),
  node: z.string().min(1),
  attempt: z.number(),
  position: z.string(),
  prompt: z.string(),
  visits: z.array(
    z.object({
      slug: z.string().min(1),
      kind: z.string(),
      human: z.boolean(),
      state: z.enum(["done", "running", "waiting", "pending", "failed"]),
      rework: z.boolean(),
      attempt: z.object({
        n: z.number(),
        outcome: z.string().optional(),
        ok: z.boolean().optional(),
        reason: z.string().optional(),
        checks: z.array(z.object({ node: z.string(), label: z.string(), passed: z.boolean() })),
        items: z.array(checkItemSchema).optional(),
        decision: z
          .object({
            decision: z.string(),
            reason: z.string().optional(),
            by: z.string().optional(),
          })
          .optional(),
      }),
    }),
  ),
  checks: z.array(z.object({ node: z.string(), label: z.string(), passed: z.boolean() })),
  changedAfterChecks: z.array(z.string()),
  journal: z.array(z.string()),
});
fits<GateDetail, typeof runDetailSchema>(runDetailSchema, true);

/** A project's Queue (`GET /v1/projects/{id}/queue`, TASK-NBWQ): its record, Autostart, the Dispatcher, the order. */
export const queueSchema = z.object({
  record: z.object({
    v: z.number(),
    entries: z.array(
      z.object({
        key: z.string().min(1),
        by: z.enum(["person", "manager", "autostart", "dispatcher"]),
        who: z.string().optional(),
        at: z.number(),
        place: z.number(),
      }),
    ),
    pins: z.array(z.string()),
    hold: z.array(
      z.object({
        key: z.string().min(1),
        why: z.enum([
          "person",
          "manager",
          "run_failed",
          "run_cancelled",
          "run_ended_open",
          "pr_closed",
        ]),
        run: z.string().optional(),
        who: z.string().optional(),
        at: z.number(),
      }),
    ),
    released: z.array(z.string()),
    hold_new: z.boolean(),
  }),
  autostart: z.object({
    enabled: z.boolean(),
    size: z.number(),
    min: z.number(),
    readable: z.boolean(),
  }),
  dispatcher: z.object({
    enabled: z.boolean(),
    n: z.number(),
    reconsider: z.boolean(),
    analyze: z.boolean(),
    engine: z.enum(["claude", "codex", "opencode"]),
    model: z.string().optional(),
    effort: z.string().optional(),
    prompt: z.string().optional(),
    budget_usd: z.number(),
    changed_by: z.string().optional(),
    readable: z.boolean(),
  }),
  state: z.object({
    last_error: z.string().optional(),
    failures: z.number(),
    stopped: z.boolean(),
    next_try: z.number().optional(),
  }),
  calls: z.object({ day: z.number(), cost_usd: z.number() }),
  default_prompt: z.string(),
  members: z.array(queueMemberSchema),
  why_not: z.record(z.string()),
  places: z.record(z.number()),
  version: z.string().min(1),
});
fits<QueueView, typeof queueSchema>(queueSchema, true);

const pipelineEdgeSchema = z.object({ from: z.string(), to: z.string(), when: z.string() });

/** How the engine reads a pipeline (`PipelineSpecView`), with the stages and owners of F2. */
const pipelineSpecSchema = z.object({
  name: z.string().min(1),
  version: z.string(),
  entry: z.string(),
  nodes: z.array(
    z.object({
      slug: z.string().min(1),
      name: z.string().optional(),
      kind: z.string(),
      max_attempts: z.number(),
      on_fail: z.string(),
      emits: z.object({ success: z.array(z.string()), failure: z.array(z.string()) }),
      stage: z.string().optional(),
      owner: z.array(z.string()).optional(),
    }),
  ),
  edges: z.array(pipelineEdgeSchema),
  owner: z.array(z.string()).optional(),
  stages: z.array(stageSchema).optional(),
  handoffs: z.array(pipelineEdgeSchema).optional(),
});

/** The pipelines of a project (`GET /v1/projects/{id}/pipelines`) and the proposals that wait, each with its id (F2). */
export const pipelineListSchema = z.object({
  place: z.object({
    store: z.enum(["home", "project"]),
    chosen: z.boolean(),
    folder: z.string(),
  }),
  pipelines: z.array(
    z.object({
      name: z.string().min(1),
      file: z.string(),
      steps: z.number(),
      gates: z.number(),
      going: z.number(),
      runs: z.number(),
      proposal: z.boolean(),
    }),
  ),
  problems: z.array(z.object({ file: z.string(), message: z.string() })),
  proposals: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      kind: z.enum(["new", "change"]),
      summary: z.string(),
      at: z.number().optional(),
      hash: z.string().optional(),
    }),
  ),
});
fits<PipelineListView, typeof pipelineListSchema>(pipelineListSchema, true);

/** One pipeline (`GET /v1/projects/{id}/pipelines/{name}`): its text, how the engine reads it, its versions. */
export const pipelineSchema = z.object({
  name: z.string().min(1),
  file: z.string(),
  hash: z.string().min(1),
  yaml: z.string(),
  spec: pipelineSpecSchema,
  versions: z.array(
    z.object({
      n: z.number(),
      at: z.number(),
      by: z.enum(["person", "agent", "before"]),
      summary: z.string().optional(),
    }),
  ),
  going: z.number(),
  proposal: z.boolean(),
});
fits<PipelineView, typeof pipelineSchema>(pipelineSchema, true);

/**
 * A pipeline proposed outside a run (`GET /v1/projects/{id}/proposals/{name}`): its id and who must approve it, group
 * by group (F2).
 */
export const pipelineProposalSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["new", "change"]),
  summary: z.string(),
  at: z.number(),
  approval: z
    .object({
      groups: z.array(z.object({ key: z.string().min(1), roles: z.array(z.string()) })),
      admin: z.boolean(),
    })
    .optional(),
  yaml: z.string(),
  hash: z.string().min(1),
  commands: z.array(z.object({ where: z.string(), command: z.string(), is_new: z.boolean() })),
  refused: z.string().optional(),
});
fits<PipelineProposalView, typeof pipelineProposalSchema>(pipelineProposalSchema, true);

/** A change of a run's pipeline that waits (`GET /v1/projects/{id}/runs/{run}/pipeline-change`). */
export const pipelineChangeSchema = z.object({
  source: z.enum(["proposal", "file"]),
  watched: z.string().optional(),
  summary: z.string().optional(),
  pipeline: z.string().min(1),
  changes: z.array(
    z.object({
      slug: z.string().min(1),
      changes: z.array(z.enum(["added", "removed", "work", "checks", "routing", "owner"])),
    }),
  ),
  total: z.number(),
  redo: z.array(z.string()),
  refused: z.string().optional(),
  hash: z.string().min(1),
  standing: z.string(),
  yaml: z.string(),
  base_yaml: z.string(),
  file_edited: z.boolean(),
  redacted: z.boolean().optional(),
  file_hash: z.string().optional(),
});
fits<PipelineChangeView, typeof pipelineChangeSchema>(pipelineChangeSchema, true);

/**
 * The answer of the node's MCP endpoint to `initialize` (`POST /v1/node/mcp`): a JSON-RPC result of the MCP protocol,
 * not a type of `contract.ts`.
 */
export const mcpInitializeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  result: z.object({
    protocolVersion: z.string().min(1),
    capabilities: z.object({ tools: z.object({}).passthrough().optional() }).passthrough(),
    serverInfo: z.object({ name: z.string().min(1), version: z.string() }),
  }),
});

/** The refusal of the MCP endpoint to a call with no token: a JSON-RPC error. */
const mcpRefusalSchema = z.object({
  jsonrpc: z.literal("2.0"),
  error: z.object({ code: z.number(), message: z.string() }),
});

/** The protocol version the check offers in `initialize`. */
const MCP_PROTOCOL_VERSION = "2025-06-18";

const ok = z.object({ ok: z.literal(true) });

/** Where to check: the host's address and the way in, with the names of things there to read. */
export interface ContractTarget {
  /** The host's origin, e.g. `http://127.0.0.1:4317`. */
  baseUrl: string;
  /**
   * A paired device's credential, sent as `Authorization: Bearer`; absent where `fetch` is the way in itself (a unix
   * socket). A cookie is not a way in here: the check is no browser page.
   */
  token?: string;
  /** Defaults to the global `fetch`. */
  fetch?: Fetch;
  /** A project of the host, whose rights, tasks, runs and sessions are read. */
  project: string;
  /** A run of that project, whose detail and feed are read; without it they are not checked. */
  run?: string;
  /**
   * A token of the node's MCP access (`kodel web token add`), sent to `/v1/node/mcp` only: with it the check opens an
   * MCP session there (`initialize`) and closes it at once, calling no tool. Without it the endpoint is held only to
   * its refusal of a call with no token.
   */
  mcpToken?: string;
  /** How long one call may take before it counts as no answer. Default 10 s. */
  timeoutMs?: number;
}

/** What does not hold: which call, and what is wrong with its answer. */
export interface ContractProblem {
  call: string;
  problem: string;
}

/** The checks, by their call: what a host that serves `/v1` answers. */
export const CONTRACT_CALLS = [
  "GET /v1/node",
  "GET /v1/projects",
  "GET /v1/inbox",
  "GET /v1/managers",
  "GET /v1/projects/{id}/me",
  "GET /v1/projects/{id}/tasks",
  "GET /v1/projects/{id}/runs",
  "GET /v1/projects/{id}/workers",
  "GET /v1/projects/{id}/queue",
  "GET /v1/projects/{id}/pipelines",
  "GET /v1/projects/{id}/pipelines/{name}",
  "GET /v1/projects/{id}/proposals/{name}",
  "GET /v1/projects/{id}/runs/{run}",
  "GET /v1/projects/{id}/runs/{run}/feed",
  "GET /v1/events",
  "POST /v1/node/mcp",
  "GET /v2/projects",
] as const;

const pathOf = (parts: readonly string[]) => parts.map(encodeURIComponent).join("/");

/** The issues of a parse, one line each, by the path of the field. */
function issuesOf(error: z.ZodError): string[] {
  return error.issues.map(
    (i) => `${i.path.length === 0 ? "(answer)" : i.path.join(".")}: ${i.message}`,
  );
}

/** The one JSON-RPC message of an MCP answer: the body as JSON, or the first `data:` of an event stream. */
function mcpMessageOf(type: string, text: string | undefined): unknown {
  if (text === undefined) return undefined;
  const data = type.startsWith("text/event-stream")
    ? text
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
    : text;
  try {
    return data === undefined ? undefined : JSON.parse(data);
  } catch {
    return undefined;
  }
}

/**
 * Runs every check against the host and lists what does not hold; an empty list is a host that speaks this contract.
 * It only reads: nothing is created, started or decided. Its one write is the MCP session it opens with a token, which
 * it closes at once.
 */
export async function checkContract(target: ContractTarget): Promise<ContractProblem[]> {
  const base = withoutTrailing(target.baseUrl, "/");
  const doFetch: Fetch = target.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = target.timeoutMs ?? 10_000;
  const headers: Record<string, string> =
    target.token === undefined ? {} : { authorization: `Bearer ${target.token}` };
  const problems: ContractProblem[] = [];
  const project = `/v1/projects/${pathOf([target.project])}`;

  /**
   * One call, its answer's body read as JSON unless `stream` (then only the headers): the time limit holds until the
   * body is in, so a node that sends its headers and then nothing counts as no answer in time.
   */
  const request = async (
    call: string,
    path: string,
    opts: {
      stream?: boolean;
      method?: string;
      body?: unknown;
      /** In place of the device's credential (the MCP endpoint takes a token of its own, or none). */
      headers?: Record<string, string>;
    } = {},
  ) => {
    const stream = opts.stream === true;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    aborted.catch(() => undefined);
    try {
      const res = await Promise.race([
        doFetch(`${base}${path}`, {
          method: opts.method ?? "GET",
          headers: {
            ...(opts.headers ?? headers),
            ...(stream ? { accept: "text/event-stream" } : {}),
          },
          ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
          signal: abort.signal,
        }),
        aborted,
      ]);
      const version = res.headers.get(NODE_API_HEADER);
      if (version !== NODE_API_VERSION) {
        problems.push({
          call,
          problem: `${NODE_API_HEADER} is ${version === null ? "missing" : JSON.stringify(version)}, not ${NODE_API_VERSION}`,
        });
      }
      if (stream) return { res, abort, body: undefined, json: false, text: undefined };
      const text = await Promise.race([res.text(), aborted]).catch((e: unknown) => {
        if (abort.signal.aborted) {
          res.body?.cancel().catch(() => undefined);
          throw e;
        }
        return undefined;
      });
      let body: unknown;
      let json = text !== undefined;
      try {
        body = text === undefined ? undefined : JSON.parse(text);
      } catch {
        json = false;
      }
      return { res, abort, body, json, text };
    } catch (e) {
      problems.push({
        call,
        problem: abort.signal.aborted
          ? `no answer within ${timeoutMs} ms`
          : `no answer: ${e instanceof Error ? e.message : String(e)}`,
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * A JSON answer of `call`, held to `ok: true` and then to `schema` under `field` (the whole answer without one); the
   * value read, when it holds.
   */
  const read = async <S extends z.ZodTypeAny>(
    call: string,
    path: string,
    schema: S,
    field?: string,
  ): Promise<z.output<S> | undefined> => {
    const got = await request(call, path);
    if (got === undefined) return;
    if (!got.json) {
      problems.push({ call, problem: `answered ${got.res.status} with no JSON` });
      return;
    }
    const body = got.body;
    if (!got.res.ok || !ok.safeParse(body).success) {
      problems.push({
        call,
        problem: `answered ${got.res.status}: ${JSON.stringify(body).slice(0, 200)}`,
      });
      return;
    }
    const value = field === undefined ? body : (body as Record<string, unknown>)[field];
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of issuesOf(parsed.error)) {
        problems.push({ call, problem: field === undefined ? issue : `${field}.${issue}` });
      }
      return undefined;
    }
    return parsed.data;
  };

  /**
   * The node's MCP endpoint answers as one, and nothing is called there: with a token, `initialize` and the session it
   * opens closed at once (`DELETE`); without one, a refusal of the MCP protocol (401, a JSON-RPC error and a Bearer
   * challenge), or 404 while the node's MCP access is off. The device's credential is never sent there.
   */
  const checkMcp = async (token: string | undefined) => {
    const call = "POST /v1/node/mcp";
    const got = await request(call, "/v1/node/mcp", {
      method: "POST",
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "kodel-contract-check", version: "1" },
        },
      },
    });
    if (got === undefined) return;
    const { res } = got;
    if (token === undefined) {
      if (res.status === 404) return;
      const challenge = res.headers.get("www-authenticate") ?? "";
      if (res.status !== 401 || !/^Bearer\b/i.test(challenge)) {
        problems.push({
          call,
          problem: `answered ${res.status} with ${challenge ? JSON.stringify(challenge) : "no challenge"} to a call with no token, not 401 Bearer`,
        });
        return;
      }
      if (!got.json || !mcpRefusalSchema.safeParse(got.body).success) {
        problems.push({ call, problem: "the refusal is not a JSON-RPC error" });
      }
      return;
    }
    const session = res.headers.get("mcp-session-id");
    try {
      if (res.status !== 200) {
        problems.push({ call, problem: `answered ${res.status} to initialize` });
        return;
      }
      const message = mcpMessageOf(res.headers.get("content-type") ?? "", got.text);
      const parsed = mcpInitializeSchema.safeParse(message);
      if (!parsed.success) {
        for (const issue of issuesOf(parsed.error)) problems.push({ call, problem: issue });
      }
      if (session === null) problems.push({ call, problem: "no mcp-session-id on the answer" });
    } finally {
      if (session !== null) {
        await request("DELETE /v1/node/mcp", "/v1/node/mcp", {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}`, "mcp-session-id": session },
        });
      }
    }
  };

  await read("GET /v1/node", "/v1/node", nodeSchema, "node");
  await read("GET /v1/projects", "/v1/projects", z.array(projectSchema), "projects");
  await read("GET /v1/inbox", "/v1/inbox", z.array(inboxSchema), "entries");
  await read("GET /v1/managers", "/v1/managers", z.array(managerSchema), "managers");
  await read("GET /v1/projects/{id}/me", `${project}/me`, meSchema);
  await read("GET /v1/projects/{id}/tasks", `${project}/tasks`, tasksSchema, "tasks");
  await read(
    "GET /v1/projects/{id}/runs",
    `${project}/runs`,
    z.object({ sessions: z.array(runCardSchema), proposals: z.number() }),
  );
  await read(
    "GET /v1/projects/{id}/workers",
    `${project}/workers`,
    z.array(workerSchema),
    "workers",
  );
  await read("GET /v1/projects/{id}/queue", `${project}/queue`, queueSchema, "queue");
  const list = await read(
    "GET /v1/projects/{id}/pipelines",
    `${project}/pipelines`,
    pipelineListSchema,
  );
  // One pipeline and one proposal, the first of each the list names: there may be none of either.
  const pipeline = list?.pipelines[0];
  if (pipeline !== undefined) {
    await read(
      "GET /v1/projects/{id}/pipelines/{name}",
      `${project}/pipelines/${pathOf([pipeline.name])}`,
      pipelineSchema,
      "pipeline",
    );
  }
  const proposal = list?.proposals[0];
  if (proposal !== undefined) {
    const shown = await read(
      "GET /v1/projects/{id}/proposals/{name}",
      `${project}/proposals/${pathOf([proposal.name])}`,
      pipelineProposalSchema,
      "proposal",
    );
    if (shown !== undefined && shown.id !== proposal.id) {
      problems.push({
        call: "GET /v1/projects/{id}/proposals/{name}",
        problem: `proposal.id is ${JSON.stringify(shown.id)}, the list says ${JSON.stringify(proposal.id)}`,
      });
    }
  }
  if (target.run !== undefined) {
    await read(
      "GET /v1/projects/{id}/runs/{run}",
      `${project}/runs/${pathOf([target.run])}`,
      runDetailSchema,
      "detail",
    );
    await read(
      "GET /v1/projects/{id}/runs/{run}/feed",
      `${project}/runs/${pathOf([target.run])}/feed`,
      runFeedSchema,
    );
  }

  // The node's stream opens as a stream; it is let go at once.
  const events = await request("GET /v1/events", "/v1/events", { stream: true });
  if (events !== undefined) {
    const type = events.res.headers.get("content-type") ?? "";
    if (events.res.status !== 200 || !type.startsWith("text/event-stream")) {
      problems.push({
        call: "GET /v1/events",
        problem: `answered ${events.res.status} as ${type || "no content type"}, not a stream`,
      });
    }
    events.abort.abort();
    await events.res.body?.cancel().catch(() => undefined);
  }

  await checkMcp(target.mcpToken);

  // Another version of the API is refused by name.
  const other = await request("GET /v2/projects", "/v2/projects");
  if (other !== undefined) {
    const body = (other.json ? other.body : undefined) as { code?: unknown } | null | undefined;
    if (other.res.status !== 404 || body?.code !== "unknown_api_version") {
      problems.push({
        call: "GET /v2/projects",
        problem: `answered ${other.res.status} ${JSON.stringify(body?.code)}, not 404 unknown_api_version`,
      });
    }
  }
  return problems;
}
