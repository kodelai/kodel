/**
 * The run state machine: `decide(spec, state, event, now)` returns the next state, the effects a
 * host must carry out, and the journal records to append. It is pure: no clock, file, process or
 * network access, so every host (local CLI, server) runs the same rules.
 *
 * Vocabulary: a node is *entered* (a visit, from the start or from another node); each go at it is
 * an *attempt*. A failed attempt of an agent node with no edge for its label is retried as a new
 * attempt of the same visit (rework). Limits: `max_consecutive_failures` and `max_attempts`.
 *
 * Several edges with the same `from` and `when` *fork*: their targets are entered together, each
 * visit carrying the fork and its branch, and the `join: all` node they all lead to is entered once
 * every branch has *arrived* (settled with any label that has an edge to the join). A branch that
 * stops with no way on is *dead*: the join never starts and the run ends `failed` once the other
 * branches have settled. Pauses are per branch (`pauses[]`); the run is `paused` only when nothing
 * can move.
 */

import type { GroupApproval } from "./approvals";
import { type AttachmentClaim, type AttachmentType, attachmentRecordOf } from "./attachments";
import type { CheckEnv, ReviewUsage } from "./backend";
import { canonicalNode, checkIdOf, type NodeForms, stableJson } from "./canonical";
import { type ChangesRef, changesField, isTreeId, MAX_CHANGES_ERROR } from "./changes";
import {
  ENGINE_UNKNOWN_PREFIX,
  type EngineLaunchRequest,
  type EngineSessionRecord,
  enginePrompt,
  engineSessionName,
  MAX_ENGINE_PROMPT_BYTES,
  neutralizeReason,
} from "./engine-launch";
import { type ErrorCode, KodelError } from "./errors";
import { cleanSessionName, type EngineRecord, type ExecutorRecord } from "./executor";
import { cannotHoldError, withRunId } from "./formats/messages";
import { capabilitiesOf, encodeJournalRecord, encodeRunState } from "./formats/registry";
import type { FormatCapabilities } from "./formats/types";
import type { HistoryConfig } from "./history-config";
import { interventionReason, interventionTarget, type OpenIntervention } from "./intervention";
import { normalizeOrigin, type RunOrigin, STOP_INSTRUCTION_MAX } from "./origin";
import {
  type AttachmentStamp,
  cleanAttachmentStamp,
  cleanOutdatedMarks,
  type OutdatedMark,
} from "./outdated";
import {
  type AcceptedCheck,
  acceptedChecksOf,
  type OverridePin,
  overrideReason,
  planOverride,
  staleOverride,
} from "./override";
import { DEFAULT_ON_FAIL, type NodeSpec, type PipelineSpec } from "./pipeline";
import { type AcceptEffect, diffPipelines, standingOf } from "./pipeline-diff";
import { assertEpoch, derivedRecordId, FIRST_EPOCH, type RecordStamp } from "./project";
import {
  completeAnswers,
  ENGINE_OPTIONS,
  engineQuestion,
  QUESTION_LIMITS,
  type Question,
  type QuestionAnswer,
  type QuestionFrom,
  type QuestionShape,
  shapeOf,
} from "./questions";
import {
  beginsAsSession,
  boundToOf,
  COMMIT_HEAD,
  checkFeaturesOf,
  defaultRegistry,
  type HostOp,
  labelsOf,
  RESTART_FAILED,
  type Registry,
  requestedModelOf,
  rerunnableCheck,
  rerunnableNode,
  roundsOf,
  routeLabel,
} from "./registry";
import { renderContextOf, renderDeep, renderTemplate } from "./render";
import { type RichText, readRich } from "./rich-text";
import { type ActorRoles, checkRoles, type RoleGrant } from "./roles";
import type { PinnedSkill } from "./skills";
import { planSkip, planSkipMark, skipEdgeOf, skipReason } from "./skip";
import { runSlug } from "./slug";
import { TASK_LIMITS } from "./tasks";
import {
  MAX_TOOL_CALL_EVENTS,
  MAX_TOOL_CALL_SESSIONS,
  newToolCallsState,
  parseAttemptKey,
  TOOL_CALL_ROW_BYTES_BUDGET,
  TOOL_CALLS_FAILURES,
  type ToolCallsCursor,
  type ToolCallsFailure,
  type ToolCallsPayload,
  type ToolCallsState,
  toolCallsCursorSchema,
  toolCallsPayloadSchema,
  UNATTRIBUTED_KEY,
} from "./tool-calls-record";
import {
  addDelta,
  foldModelId,
  MAX_MODELS_PER_RECORD,
  MAX_USAGE_ATTEMPTS,
  MAX_USAGE_EVENTS,
  newTotals,
  newUsageState,
  USAGE_FAILURES,
  type UsageCursor,
  type UsageDelta,
  type UsageFailure,
  type UsageState,
  usageCursorSchema,
  usageDeltaSchema,
} from "./usage-record";
import { RECORD_VERSION, type RecordVersion } from "./version";

export const DEFAULT_STALE_MS = 30_000;
export const DEFAULT_MAX_RESTARTS = 3;
/** How many times work may be taken over from a process known to be gone before the run pauses. */
export const MAX_TAKEOVERS = 10;

/**
 * Every `event` a journal record of this engine can have, so a host that reads the journal by event (a query of a
 * database, a feed) names them from here. They are not the names of the events of the machine (`RunEvent.type`): a
 * `human_decided` is journaled as `gate_decided`, a `cancel` as `run_finished`.
 */
export const JOURNAL_EVENTS = [
  "agent_completed",
  "agent_log_failed",
  "agent_log_saved",
  "agent_session_named",
  "agent_stopped",
  "attachment_written",
  "branch_settled",
  "call_refused",
  "changes_recorded",
  "check_finished",
  "check_overridden",
  "check_passed_over",
  "check_progress",
  "check_round",
  "checks_rerun",
  "checks_settled",
  "command_finished",
  "edited_while_running",
  "engine_session_started",
  "feedback_reported",
  "fork_started",
  "gate_decided",
  "gate_turn",
  "gate_turn_started",
  "gate_waiting",
  "intervention_ended",
  "intervention_started",
  "join_reached",
  "manager_command",
  "manual_edit",
  "node_entered",
  "node_finished",
  "node_restarted",
  "node_skipped",
  "node_superseded",
  "override_void",
  "pipeline_accepted",
  "pipeline_change_proposed",
  "plugin_call",
  "plugin_check",
  "plugin_step_prepared",
  "question_answered",
  "question_opened",
  "repo_added",
  "repo_requested",
  "report_accepted",
  "rerun_finished",
  "rerun_started",
  "run_finished",
  "run_migrated",
  "run_paused",
  "run_resumed",
  "run_started",
  "served_write_failed",
  "skip_cleared",
  "skip_marked",
  "step_claim_conflict",
  "step_claimed",
  "step_facts",
  "step_served",
  "step_status",
  "stop_cleared",
  "stop_marked",
  "task_link",
  "task_linked",
  "tool_calls_failed",
  "tool_calls_recorded",
  "usage_failed",
  "usage_recorded",
  "worker_note",
] as const;
export type JournalEvent = (typeof JOURNAL_EVENTS)[number];

export interface EngineOptions {
  registry?: Registry;
  /** How long engine work may go without a heartbeat before it counts as interrupted. */
  staleMs?: number;
  /** How many times interrupted work is restarted before the run pauses. */
  maxRestarts?: number;
  /**
   * Turns the canonical form of a node (`canonicalNode`) into a short stable string. The core does not
   * hash anything itself; without this the journal simply carries no node hashes.
   */
  fingerprint?: (text: string) => string;
  /**
   * Whether this host runs engine steps (an agent node with `engine:`, T-42), and whether it is the
   * one that starts their sessions (`start`: only the MCP host). Absent: a pipeline with an engine
   * step is refused by every decision, before anything is written.
   */
  engineSteps?: { start: boolean; owner?: string };
  /**
   * The process (or replica) that carries out the work this decision issues. Written on the visit of
   * every command, check and code-host operation the decision issues, so that a crash between the
   * write of the decision and the start of its work is seen by the next tick at once (`deadOwners`),
   * not only after `staleMs`: what a decision asked for can always be derived from the state.
   */
  workOwner?: string;
  /**
   * The project the host writes for, the epoch it holds and the maker of record ids. Absent (a test host, the
   * engine in memory): the run names no project, holds the first epoch, and its records get ids derived from the
   * run and their place in it.
   */
  stamp?: RecordStamp;
  /**
   * The roles a person holds when the event names none (F2): `all` for a host whose people hold every role (a node,
   * where every role is the one person). Absent: an event that needs a role and names none is refused.
   */
  personRoles?: "all";
}

/**
 * Put the role a person acted in on the records of their decision: the ones marked as a decision (`decided_via`, or
 * `decided_by: "agent"` for an agent that decided for them). A format that marks no decision writes no role.
 */
function markGrant(journal: JournalRecord[], grant: RoleGrant) {
  for (const record of journal as unknown as Record<string, unknown>[]) {
    if (record.decided_via === undefined && record.decided_by !== "agent") continue;
    record.role = grant.role;
    if (grant.roles !== undefined) record.roles = grant.roles;
    record.as = grant.as;
  }
}

/** Whether a pipeline has a step that runs as a session (an agent node with `engine:`). */
export function hasEngineSteps(
  spec: PipelineSpec,
  registry: Registry = defaultRegistry(),
): boolean {
  return spec.nodes.some((node) => beginsAsSession(registry, node));
}

/**
 * The models a worker's log showed, as the journal keeps them: each folded to `other` when it does not look
 * like a model id, no repeats, sorted, at most as many as one usage record holds. The state is not redacted.
 */
export function cleanWorkerModels(models: readonly unknown[]): string[] {
  const folded = models.filter((m): m is string => typeof m === "string").map(foldModelId);
  return [...new Set(folded)].sort().slice(0, MAX_MODELS_PER_RECORD);
}

/**
 * Whether a pipeline has a step that asks for a model without an engine (a subagent, or a worker, on that
 * model). Not an engine step: it needs nothing of the engine-steps switch, only a format that can keep it.
 */
export function hasModelSteps(spec: PipelineSpec, registry: Registry = defaultRegistry()): boolean {
  return spec.nodes.some((node) => requestedModelOf(registry, node) !== undefined);
}

/** Whether a pipeline names stages or owners (F2), which only a format with the `stages` feature holds. */
export function namesOwnership(spec: PipelineSpec): boolean {
  return (
    spec.stages !== undefined ||
    spec.owner !== undefined ||
    spec.nodes.some((n) => n.stage !== undefined || n.owner !== undefined)
  );
}

/**
 * What a pipeline's checks need that a stored format cannot hold, in words for the refusal (a check
 * that reads the run's attachments, in a format with no record of them); `undefined` when it holds all.
 */
export function unheldCheckFeature(
  spec: PipelineSpec,
  registry: Registry,
  caps: FormatCapabilities,
): string | undefined {
  const lacking = checkFeaturesOf(registry, spec.nodes).find(
    (feature) => !caps.pipelineFeatures.includes(feature),
  );
  if (lacking === undefined) return undefined;
  return lacking === "code"
    ? "a pipeline with a step on the code host (pr, ci or merge)"
    : `a pipeline with a check of kind "${lacking}"`;
}

/** Whether an active visit is the work of an engine step: by its phase and its node, never by a record. */
export function isSessionVisit(
  spec: PipelineSpec,
  visit: Visit,
  registry: Registry = defaultRegistry(),
): boolean {
  if (visit.phase !== "engine") return false;
  const node = spec.nodes.find((n) => n.slug === visit.node);
  return node !== undefined && beginsAsSession(registry, node);
}

// ── state ───────────────────────────────────────────────────────────────────

export type RunStatus = "running" | "paused" | "completed" | "failed" | "canceled";
export type NodeStatus =
  | "pending"
  | "running"
  | "waiting"
  | "rework"
  | "passed"
  | "failed"
  | "skipped";

export interface Feedback {
  /**
   * Where the failure came from: `command`, `human`, `check:<kind>`, `pipeline`, or `session` (the
   * outcome of an engine step's session could not be proven; a person decides).
   */
  source: string;
  reason: string;
  /** The node that failed, when the failure was handed to a different node along an edge. */
  from?: string;
  /** The id of the check that failed (`checkIdOf`), when a check did. */
  check_id?: string;
  /** For a check judged in rounds: the round that failed. */
  round?: number;
}

/**
 * What git says about the run's directory when the run ends, read by the host: the core reads no
 * file system. Each field is left out when it could not be read.
 */
export interface RunFacts {
  head?: string;
  /** The commits made during the run: those reachable from HEAD first, then amended or reset away ones. */
  commits?: string[];
  /** There were more commits than `commits` holds. */
  commitsTruncated?: boolean;
  /**
   * A run in a workspace of several repositories (TASK-WS): the same facts for each clone, by its name. `head` is then
   * the id of the map of their heads, as a gate shows it, and `commits` is left out.
   */
  repos?: Record<string, RepoFacts>;
}

/** HEAD and the commits of one repository of a run's workspace. */
export interface RepoFacts {
  head?: string;
  commits?: string[];
  commitsTruncated?: boolean;
}

/** Which branch of which fork a visit, a route or a pause belongs to. */
export interface ForkRef {
  /** The fork instance (`RunState.forks`). */
  id: string;
  /** The branch, named by its first node (the target of the fork edge). */
  branch: string;
}

/** How a branch of a fork settled. */
export interface Arrival {
  /** The node the branch ended at, and the label it ended with. */
  node: string;
  label: string;
  /** Set when the branch arrived by a failure label: what the join is told. */
  failure?: Feedback;
  /** The branch stopped with no way on; the join can never start. */
  dead?: true;
  /**
   * The journal record of the arrival (`seq` of its `branch_settled`). It orders the arrivals: the
   * keys of `arrived` do not, since an integer-like key comes first whenever it was added.
   */
  seq?: number;
}

/** One time a fork fired. A fork in a loop fires once per pass, each pass its own instance. */
export interface ForkState {
  id: string;
  /** The node and label that forked. */
  from: string;
  label: string;
  join: string;
  /** The branches, named by their first nodes, in the order of the edges. */
  branches: string[];
  arrived: Record<string, Arrival>;
  /** How many times the join was entered for this instance (`restart_failed` enters it again). */
  joined: number;
}

export interface NodeRun {
  slug: string;
  status: NodeStatus;
  /** The label of the last finished attempt. */
  outcome: string | null;
  /** The number of the current or last attempt; 0 until the node is first entered. */
  attempt: number;
  consecutiveFailures: number;
  /** Attempts granted by `resume` on top of `max_attempts`. */
  extraAttempts: number;
  /** The current visit (entry into the node from the start or from another node). */
  visitId: number;
  lastFailure?: Feedback;
  /** For a join: why each branch that arrived failed (empty when none did); kept over its rework. */
  lastFailures?: Feedback[];
  /** The branch the node was last entered in, when it was entered inside a fork. */
  fork?: ForkRef;
  /**
   * The outcome the agent declared for the current or last attempt (`Visit.declared`), kept on the
   * node so that an attempt opened again to be rechecked after its check failed still ends with it.
   * Dropped when the node is entered again or the attempt passes.
   */
  declared?: string;
  /** The node is no longer in the pipeline; its attempts stay in the history. */
  removed?: boolean;
  /**
   * Comments a person approved a gate with and carried on to this step (`comments: carry`): its next
   * attempt is handed them, and they are dropped when that attempt finishes.
   */
  gateComments?: GateComments[];
  /**
   * A worker's hold on the node's open agent step. It sits on the node, not on the attempt, so it
   * outlives a restart of the step (an accepted change, a recheck, a resume): the worker that holds
   * it goes on with the new attempt, and no second worker is handed the step meanwhile.
   */
  claim?: StepClaim;
  /**
   * For a gate: the commit the person saw when they last approved it (`human_decided.head`), absent when
   * that approval named none. A `merge` that names the gate merges only this commit.
   */
  approvedHead?: string;
  /**
   * For checks judged in rounds (`CheckHandler.rounds`), by `check_id`: the rounds run in the current visit
   * (a broken reviewer's run is no round). Numbers only; the findings are in the journal.
   */
  checkRounds?: Record<string, number>;
  /** Rounds granted on top of `max_rounds` by the person's answer to the engine's question, by `check_id`. */
  extraRounds?: Record<string, number>;
  /**
   * The checks a person took on themselves for the rest of the visit (D-19): accepted as they are when their rounds
   * ran out (`accept`), or overridden at a pause (TASK-S8RK, `overridden`). A later hand-in of the same visit does not
   * run them again, unless the check's definition (`params_hash`) changed since (D-20). Read with `acceptedChecksOf`,
   * which also takes a bare `check_id` of an older state.
   */
  acceptedChecks?: AcceptedCheck[];
  /** The ids of the findings of the last failed round, by `check_id`: what the author must reply to. */
  lastFindings?: Record<string, string[]>;
}

/** The comments of one approved gate, carried to a step that follows it. */
export interface GateComments {
  /** The gate. */
  from: string;
  /** The rows, as CSV with a header line. */
  csv: string;
}

/** `question`: the step waits for the person's answer to a question (`Visit.question`). */
export type Phase = "agent" | "engine" | "checks" | "human" | "question";

/**
 * A worker's hold on an agent step: a mark, not a lock. The engine never refuses a completion on it;
 * it only keeps two workers from being handed the same step, and says when one was crossed.
 */
export interface StepClaim {
  /** The token, hashed by the host; the token itself is never stored. */
  tokenHash: string;
  at: number;
  /** When the claim lapses unless renewed (`at` plus the project's `claim_ttl_s`). */
  until: number;
  /** A short mark of the holder (a prefix of the hash), for the answers; it identifies nobody. */
  by: string;
}

/** The claim on a node's step that still holds at `now`, if any. */
export function liveClaim(run: NodeRun | undefined, now: number): StepClaim | undefined {
  const claim = run?.claim;
  return claim !== undefined && now < claim.until ? claim : undefined;
}

/**
 * How often a step handed in without the report its check reads is refused in one attempt (G-13). Past it the hand-in is
 * taken and the check fails, so an agent that never reports still ends its attempt.
 */
export const MAX_UNREPORTED_HAND_INS = 2;

/** The label of an attempt whose check failed a round: it never routes, the step is entered again. */
export const ROUND_FAILED = "round_failed";

/** What the agent is told of a hand-in without its report. */
export const UNREPORTED_HAND_IN =
  "the step is not handed in: its report is missing. Send it with pipeline_report_result (completeness is required; no rows when there is nothing to report), then complete the step again";

/** The most finding ids a round keeps, and replies an agent hands in at once. */
export const MAX_FINDING_IDS = 200;
/** The longest reason of a rejected finding that is kept. */
export const MAX_REPLY_REASON = 2_000;

/** How many claim events of each kind a run journals; the claims themselves are not limited. */
export const MAX_LOGGED_CLAIMS = 200;

/** Default `agents.claim_ttl_s`: how long a worker's hold on a step lasts unless renewed. */
export const DEFAULT_CLAIM_TTL_S = 900;

/**
 * Whether the run has open agent steps and every one of them is held by a live claim: then a caller
 * that asks what to do next has nothing to do but wait for the workers, as it does for engine work.
 */
export function claimedStepsOpen(state: RunState, now: number): boolean {
  const open = state.active.filter((v) => v.phase === "agent");
  return open.length > 0 && open.every((v) => liveClaim(state.nodes[v.node], now) !== undefined);
}

/** An attempt that is in progress. The state holds a set of them: one per node, several in a fork. */
export interface Visit {
  node: string;
  attempt: number;
  visitId: number;
  phase: Phase;
  /** The branch this visit belongs to, when it is inside a fork. */
  fork?: ForkRef;
  /** Which check is running, in the `checks` phase. */
  checkIndex: number;
  /** Last sign of life of the process running engine work. */
  heartbeatAt?: number;
  /** Who is running the engine work (a process id, as the host names it); see `tick`. */
  owner?: string;
  /**
   * The outcome the agent said the step ends with, when it is not the usual one. It is only a claim:
   * it is used as the label once the node's checks have all passed, and not before.
   */
  declared?: string;
  restarts: number;
  /** How many times the work was taken over from a process known to be gone. */
  takeovers?: number;
  /** Engine work that was restarted too often; waits for `resume`. */
  suspended?: boolean;
  /**
   * An open agent step set aside when the run was marked to stop after its step (`stop_after_step`):
   * no agent is handed it until `resume`. An agent that was working it may still complete it.
   */
  stopped?: boolean;
  startedAt: number;
  /** The open question of the step (`question` phase): ids only, the text is in the journal. */
  question?: OpenQuestion;
  /** How many hand-ins without the report the step owes were refused in this attempt (`MAX_UNREPORTED_HAND_INS`). */
  unreported?: number;
  /** How many questions the visit opened, for their ids. */
  asked?: number;
  /** The last question answered in this attempt, handed to the agent with its step. */
  answered?: string;
  /** The author said no further round is needed (`agent_completed.recheck: false`), for this hand-in. */
  recheck?: false;
  /** The failure of a round whose question the person answers, kept until the answer sends it back. */
  pendingFailure?: Feedback;
  /**
   * The pipeline version the engine work in flight (the command, or the current check) was issued
   * under; set again each time work is issued. A result that names another version is dropped: it
   * came from work issued before a change re-issued it. An accepted change that leaves the node as
   * it is does not re-issue, so a command or check in flight in a sibling branch is kept.
   */
  spec?: string;
  /**
   * The working trees the host recorded in this visit's checks phase (TASK-S8RK): the first a check bound to the
   * tree ran on, and the latest one known. `null`: the host tried and could not take it. Absent until a result
   * carries a tree; the latest is the phase's tree (`checks_settled`) when the phase ends.
   */
  trees?: { first?: string | null; last: string | null };
  /**
   * A person intervenes in this agent step (TASK-S8RK, step 7): the agent is handed the intervention's instruction
   * instead of the step's, and the step is not handed in, until the person ends it. Only in the `agent` phase.
   */
  intervention?: OpenIntervention;
  /** How many interventions this visit had: the host that drives the run tells its turns apart by it. */
  interventions?: number;
  /**
   * How many changes of the pipeline a person decided while this visit was open (G-30): the host that drives the run
   * gives the step back to its agent after each.
   */
  changes_decided?: number;
  /**
   * A re-run at a gate the person asked for (TASK-S8RK, step 3): only on a gate's visit, while it runs. The gate is not
   * decided until it ends; a restart of the process issues `items[next]` again.
   */
  rerun?: GateRerun;
  /** How many re-runs this gate's visit started. */
  reruns?: number;
}

/** One result a re-run at a gate runs again: a check of a step (`index`), or the work of a command step (none). */
export interface RerunItem {
  node: string;
  /** The step's attempt whose result runs again: its latest. */
  attempt: number;
  index?: number;
  check_id?: string;
  params_hash?: string;
}

/** What a re-run at a gate runs, in order, and the first item that has not finished. */
export interface GateRerun {
  items: RerunItem[];
  next: number;
  /** Which re-run of this visit it is, from 1. */
  round: number;
}

/** The most items one re-run takes: a pipeline has far fewer checks. */
export const MAX_RERUN_ITEMS = 64;

/** A question the step waits on. */
export interface OpenQuestion {
  id: string;
  from: QuestionFrom;
  /** The phase the step goes back to once answered (the agent's step, or the checks of an engine question). */
  resume: "agent" | "checks";
  /** For the engine's question: the index of the check whose rounds ran out. */
  check?: number;
  questions: QuestionShape[];
}

/** A reply of the author to a finding of a check judged in rounds. */
export interface FindingReply {
  check: string;
  finding: string;
  status: "fixed" | "rejected";
  reason?: string;
}

export interface BlockedRoute {
  from: string;
  label: string;
  to: string;
  rework: boolean;
  /** Why the node before failed, handed to the node this route enters (a rejection, a red build). */
  feedback?: Feedback;
  /** For a route into a join: why each failed branch failed, in branch order. */
  feedbacks?: Feedback[];
  /** The branch the route stays in, so a node entered later still belongs to it. */
  fork?: ForkRef;
  /** The fork instance whose join this route enters. */
  join?: string;
  /**
   * A fork held back before it fired (`from` failed too often in a row): the heads it will enter, in
   * edge order, `to` being the first. Taking the route forks once, into every head.
   */
  heads?: string[];
}

/**
 * Whether a held-back route enters a branch from outside it: a fork's own edge into a head, or the
 * join's `restart_failed` into a branch. Such a route is taken as it is when the run goes on; working
 * it out again from `from` would fire the fork a second time beside the open instance.
 */
export function routeEntersBranch(state: RunState, route: BlockedRoute): boolean {
  return route.fork !== undefined && state.nodes[route.from]?.fork?.id !== route.fork.id;
}

/** The branch a node stands in: its attempt in progress, else the one it was last entered in. */
export function branchOf(state: RunState, node: string): ForkRef | undefined {
  return state.active.find((v) => v.node === node)?.fork ?? state.nodes[node]?.fork;
}

/**
 * Whether the work of `node` is for whoever decided or completed `decided` to wait for: the work of
 * the same branch, and work outside every branch (the join and what follows it, which the decided
 * branch's own arrival may have started). Only another branch of a fork is somebody else's.
 */
export function inOwnBranch(state: RunState, decided: string, node: string): boolean {
  const own = branchOf(state, decided);
  const other = branchOf(state, node);
  return (
    own === undefined || other === undefined || (own.id === other.id && own.branch === other.branch)
  );
}

export interface Pause {
  /**
   * `stop`: the run was marked to stop after its current step (`RunState.stopAfterStep`); `blocked` is
   * the route the step would have taken, or absent for an open agent step set aside at the mark.
   */
  reason: "consecutive" | "total" | "restarts" | "stop" | "check_broken" | "environment";
  /** The node whose limit was hit (the one `resume` gives a fresh budget). */
  node: string;
  blocked?: BlockedRoute;
  /** The branch that paused, when the node is inside a fork; the other branches go on. */
  fork?: ForkRef;
  /** `environment`: what the person must fix, by its code, and the plugin that said it (its words are journaled). */
  env?: { code: string; plugin: string };
}

export interface RunState {
  /** The stored format the run lives in (`formats/`): it is read and written in it to the end. */
  v: RecordVersion;
  runId: string;
  /** The project of the run, by its uuid (`project.ts`); absent for a run of a host that serves no project. */
  project?: string;
  /**
   * The epoch of the host that last wrote the run: a host of an older epoch is refused (`STALE_EPOCH`), so a
   * project that moved to another host is never written by the old one.
   */
  epoch: number;
  task: string;
  /**
   * The run's name for `{{run.slug}}`: a label that is not unique (the id is the identity). Runs
   * from before it existed have none, and read as the name their task text would have given.
   */
  slug?: string;
  /** The key of the task this run was started for; absent for a run that is not tied to one. */
  taskKey?: string;
  /** Hash of the pipeline spec this run started with. */
  specHash: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  nodes: Record<string, NodeRun>;
  active: Visit[];
  /** Nodes entered, in order (rework inside a visit adds nothing). */
  trail: string[];
  /** Where the run waits for `resume`, one entry per paused branch (or one for a run without forks). */
  pauses: Pause[];
  /**
   * The run is marked to stop after its current step (`stop_after_step`): no route is taken, every
   * step that settles pauses the run with a `stop` pause instead, until `resume` lifts the mark.
   */
  stopAfterStep?: StopMark;
  /**
   * Steps a person marked to skip on their next entry (TASK-S8RK, `skip_marked`): such a step does not start, it
   * closes as `skipped` and the run goes on by its edge; the mark is used up. Absent when there is none.
   */
  skipMarks?: SkipMark[];
  /** Every time a fork fired, by instance id, in order; absent until the first fork. */
  forks?: Record<string, ForkState>;
  nextVisitId: number;
  /** Sequence number of the last journal record. */
  seq: number;
  /** How many refused calls were journaled; there is a limit (`MAX_LOGGED_REFUSALS`). */
  refusals?: number;
  /** How many proposals to change the pipeline were journaled; there is a limit. */
  proposals?: number;
  /** How many `step_claimed` and `step_claim_conflict` events were journaled; each has a limit. */
  claimEvents?: { claimed: number; conflicts: number };
  /**
   * Where the host runs this run's commands, when not in the repository root; opaque to the core.
   * It lives in the state, which the host checks against its trusted hash, because a command must
   * never be run somewhere a file the agent can write has sent it.
   */
  workdir?: string;
  /**
   * The branch the run's work is based on and is to go back into (`{{run.base_branch}}`), as the host named it at
   * the start: the project's main branch on the node, else the branch the checkout was on.
   */
  baseBranch?: string;
  /**
   * The coding agent that drives the run (`claude`, `codex`, `opencode`), as the host knew it at the start: the
   * engine of a check of kind `agent` that names none (TASK-F8Y4). Updated when another engine goes on with it.
   */
  driverEngine?: string;
  /**
   * The skills the run may give, pinned at its start: the version (the hash of its folder) of each, which every
   * attempt is given whatever the source has since (`docs/skills.md`). Absent: the run gives none.
   */
  skills?: PinnedSkill[];
  /**
   * The pipeline file of this run, relative to the repository root. Like `workdir` it lives in the
   * state and not in `meta.json`, which an agent can write.
   */
  pipelineFile?: string;
  /** The `history` settings the run was started with. */
  history?: HistoryConfig;
  /** The version of the engine that started the run; a later record from another one says so. */
  engineVersion?: string;
  /**
   * What the agent was shown, per `node:attempt`: a short hash of each answer-and-client already
   * kept (never the client or the session themselves: the state is not redacted). Present only for a
   * run that records prompts, so its absence says "not collected".
   */
  served?: Record<string, string[]>;
  /** How many `step_served` and `served_write_failed` events were journaled; there is a limit. */
  servedEvents?: number;
  /**
   * The agent's conversation log of the run (`agent_log/`): where each stored stream ends and how much was
   * stored. Present only for a run started with `history.agent_log` on, so its absence says "not captured". Holds
   * numbers, ids and hex hashes, never text: the state is not redacted.
   */
  agentLog?: AgentLogState;
  /**
   * What the agent used, per attempt and for the run, summed from the records a pass of the host appended
   * (`usage_recorded`). Present only for a run started with `history.usage` on, so its absence says "not captured".
   * Holds numbers, safe ids and hex hashes, never text: the state is not redacted. Information only: nothing here
   * feeds a check, a route or a gate.
   */
  usage?: UsageState;
  /**
   * What the agent called, as the cursors of the records a pass of the host appended (`tool_calls_recorded`) and the size
   * of the rows so far. Present only for a run started with `history.tool_calls` on, so its absence says "not captured".
   * Holds numbers, safe ids and hex hashes, never text or names: the state is not redacted. Information only: nothing here
   * feeds a check, a route or a gate.
   */
  toolCalls?: ToolCallsState;
  /**
   * The run's open engine session (T-42): written by the decision that issues its start, before the
   * session exists, and removed once its outcome is proven or a person resumes past an unknown one.
   * While it is here no other session of the run is started. Absent for every run without one.
   */
  engineSession?: EngineSessionRecord;
}

/** Who marked a run to stop after its step, and when. */
/** What an agent's turn at a gate cost, as its engine said it (`gate_turn.usage`). */
export interface GateTurnUsage {
  input_tokens?: number;
  output_tokens?: number;
  usd?: number;
}

function cleanGateTurnUsage(value: GateTurnUsage | undefined): GateTurnUsage | undefined {
  if (value === undefined || typeof value !== "object" || value === null) return undefined;
  const count = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12 ? v : undefined;
  const input = count(value.input_tokens);
  const output = count(value.output_tokens);
  const usd = count(value.usd);
  const out: GateTurnUsage = {
    ...(input === undefined ? {} : { input_tokens: Math.round(input) }),
    ...(output === undefined ? {} : { output_tokens: Math.round(output) }),
    ...(usd === undefined ? {} : { usd }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

export interface StopMark {
  at: number;
  /** Why, in a few words (a move of the project, a change of executor); absent for a person's own stop. */
  reason?: string;
}

/** A step marked to be skipped on its next entry (`RunState.skipMarks`). */
export interface SkipMark {
  node: string;
  reason: string;
  at: number;
  /** Who marked it, when the format keeps it. */
  via?: Decider;
}

/** The longest reason a stop mark keeps. */
export const MAX_STOP_REASON = 200;

/**
 * Whether a run stands still because it was marked to stop after its step: it is marked, it is not
 * over, and nothing of it works (no engine work, no checks, no agent step that was not set aside). A
 * gate or another pause may wait besides. An agent that was working a step set aside may still hand
 * it in: the host is the one that knows whether such an agent is alive.
 */
export function runStands(state: RunState): boolean {
  if (state.stopAfterStep === undefined) return false;
  if (state.status !== "running" && state.status !== "paused") return false;
  return state.active.every(
    (v) =>
      v.phase === "human" ||
      v.phase === "question" ||
      (v.phase === "agent" && v.stopped === true) ||
      v.suspended === true,
  );
}

/** Where the stored stream of one session ends, and what the journal vouches for. */
export interface AgentLogSessionState {
  last_seq: number;
  /** The length of the stored stream in bytes: where the next append goes. Bytes past it are not stored. */
  length: number;
  /** sha256 (lowercase hex) of the last 64 bytes of the stored stream at `length`. */
  tail_hash: string;
  /** sha256 of what identifies the event at `last_seq`; a different one means the log itself changed. */
  last_key: string;
  entries: number;
}

export interface AgentLogState {
  /** The nodes of the pipeline the run started with, in order: the share of each step is cut from them. */
  nodes: string[];
  sessions: Record<string, AgentLogSessionState>;
  /** Events journaled by the ticker and by the end of a step; each has a limit. */
  ticks: number;
  steps: number;
  /** Bytes stored by all sessions, and the events left out for want of room. */
  bytes: number;
  cut: number;
  /** The reasons already journaled as a failure: a reason is journaled once. */
  failed: string[];
  /** Set when the run ends: the steps of the agent (`node:attempt`) that were still going. */
  endedInStep?: string[];
  /**
   * Bytes stored per visit of a step (`node:attempt`), so that a step that goes on over many copies is held to
   * its share and a step that comes again is told from it. Runs from before this have none. Bounded.
   */
  visits?: Record<string, number>;
  /**
   * The sha256 of the last name journaled for each session (`agent_session_named`), so that the same name
   * is not journaled twice. Hashes, never the text: the state is not redacted. Runs from before this, and
   * runs of a format that cannot hold the event, have none.
   */
  nameHashes?: Record<string, string>;
}

/** How many visits are told apart in the account of the bytes; beyond it a visit counts only in the total. */
export const MAX_AGENT_LOG_VISITS = 2_000;

/** How many refused calls a run journals: enough to see what was tried, too few to be a way to fill the disk. */
export const MAX_LOGGED_REFUSALS = 100;

/** How many proposals to change the pipeline a run journals. */
export const MAX_LOGGED_PROPOSALS = 100;

/** How many different answers of one attempt are kept: one per client, so a loop cannot fill the disk. */
export const MAX_SERVED_PER_ATTEMPT = 20;

/** How many `step_served` and `served_write_failed` events a run journals. */
export const MAX_SERVED_EVENTS = 500;

/** How many copies of the agent's log a run journals from the ticker, and from the ends of steps. */
export const MAX_AGENT_LOG_TICKS = 4_000;
export const MAX_AGENT_LOG_STEPS = 1_000;

/** Why a copy of the agent's log was not made; each is journaled once per run. */
export const AGENT_LOG_FAILURES = [
  "session_unknown",
  "log_missing",
  "refused",
  "log_changed",
  "stored_copy_changed",
  "tick_cap",
  "unreadable",
  "stalled",
] as const;
export type AgentLogFailure = (typeof AGENT_LOG_FAILURES)[number];

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** A worker's record name or id in a `worker_note`: bounded and opaque. */
const WORKER_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** A branch name as git allows it, kept short: no `..`, no leading `-`. */
const BRANCH_NAME = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/** The longest reason a cancel keeps in the journal; the commands and the tool refuse a longer one. */
export const MAX_CANCEL_REASON = 2_000;

/** The mark of a claim's holder: a prefix of the hash, which gives nothing of the token away. */
const markOf = (tokenHash: string) => `w-${tokenHash.slice(0, 8)}`;

// ── events in, effects out ──────────────────────────────────────────────────

/**
 * A decision that a person would make, made by the agent because the project's config allows it and
 * the person told it to. The engine cannot check that; it keeps the words the agent says it was given.
 */
export interface AgentDecision {
  instruction: string;
  /**
   * The agent decided through a manager's server (5M9D): it works no step of the run, so the run's own
   * worker still has to be resumed. Kept only where the format holds the role of a server.
   */
  viaManager?: boolean;
  /** The roles of the person the agent decides for (whose session or token it is), as `Decider.roles`. */
  roles?: ActorRoles;
  /** As `Decider.pipelineOwnerActs`. */
  pipelineOwnerActs?: boolean;
}

/** The journal fields that mark a decision as the agent's; a person's decision has none. */
const decidedBy = (by: AgentDecision | undefined, role: boolean): Record<string, unknown> =>
  by === undefined
    ? {}
    : {
        decided_by: "agent",
        instruction: by.instruction,
        ...(role && by.viaManager === true ? { decided_via: "manager" } : {}),
      };

/**
 * The ways a person's decision reaches a run, as the host that took it says: `cli` a command at a terminal, `tui` the
 * terminal UI, `web` a paired device (the page, the desktop app), `dialog` a form the agent's client showed (MCP
 * elicitation), `local` the node's local socket, `server` a person signed in to a team server that hosts the run. The
 * journal keeps it as `decided_via`. An agent's decision never carries one of these: its own mark is `decided_by:
 * "agent"`, with `decided_via: "manager"` when it came through a manager's server.
 */
export const DECIDED_VIA = ["cli", "tui", "web", "dialog", "local", "server"] as const;
export type DecidedVia = (typeof DECIDED_VIA)[number];

/** A gate as the decider was shown it: the step and the attempt of it that waited. */
export interface GateRef {
  node: string;
  attempt: number;
}

/** The longest `by` a decision keeps. */
export const MAX_DECIDER_ID = 200;

/**
 * Who decided, as the host knows them: the way (`via`) and, where the host has one, `by`, an opaque id of the person
 * or the device (a paired device's id, a server's user id). Never a secret, never a name the engine reads: the engine
 * only keeps it, as `decider` on the journal record. Set by the path that took the decision, never by a tool's
 * arguments.
 */
export interface Decider {
  via: DecidedVia;
  by?: string;
  /**
   * The roles the person holds in the project, as the host found them (F2): `all` on a node, where every role is the
   * one person. The engine checks them against the owners of what the event touches (`checkRoles`) and journals the
   * role that matched; it never keeps the list. Absent: the host's `EngineOptions.personRoles`, or a refusal
   * (`ROLE_REQUIRED`) where an owner is named.
   */
  roles?: ActorRoles;
  /** The host lets the pipeline's owner act for any stage and step (a setting of the host, never the pipeline's). */
  pipelineOwnerActs?: boolean;
  /**
   * The person has the host's right to administer the project (on a server `project:update`): what a change of the
   * pipeline's own owner needs besides its groups (`ChangeRights.admin`). `roles: "all"` has it too.
   */
  admin?: boolean;
}

/** Whether `value` is a source of this build: a known `via`, and a `by` that is a short single-line string. */
export function isDecider(value: unknown): value is Decider {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (!(DECIDED_VIA as readonly unknown[]).includes(v.via)) return false;
  if (v.roles !== undefined && v.roles !== "all") {
    if (!Array.isArray(v.roles) || !v.roles.every((r) => typeof r === "string")) return false;
  }
  if (v.pipelineOwnerActs !== undefined && typeof v.pipelineOwnerActs !== "boolean") return false;
  if (v.admin !== undefined && typeof v.admin !== "boolean") return false;
  return (
    v.by === undefined ||
    (typeof v.by === "string" &&
      v.by.length > 0 &&
      v.by.length <= MAX_DECIDER_ID &&
      ![...v.by].some((c) => c.charCodeAt(0) < 0x20))
  );
}

/**
 * Who made a decision, in a few words, from the marks of its journal record: `agent`, `agent via manager`, `person`,
 * `person via web`, `person via server (<id>)`. What the history shows beside a decision.
 */
export function deciderWords(record: Readonly<Record<string, unknown>>): string {
  const via = typeof record.decided_via === "string" ? ` via ${record.decided_via}` : "";
  if (record.decided_by === "agent") return `agent${via}`;
  const id = typeof record.decider === "string" ? ` (${record.decider})` : "";
  return `person${via}${id}`;
}

const sourceMark = (source: Decider | undefined, caps: FormatCapabilities) =>
  source !== undefined && caps.decisionSource
    ? { decided_via: source.via, ...(source.by === undefined ? {} : { decider: source.by }) }
    : {};

/** A file in the run folder that holds what a command printed; `bytes` counts what is stored. */
export interface OutputRef {
  ref: string;
  bytes: number;
  truncated: boolean;
}

/** Which item of which gate's re-run a piece of work is (`Effect.rerun`). */
export interface RerunTag {
  gate: string;
  attempt: number;
  item: number;
  /** The gate's visit and how many re-runs it started, so what each keeps has a name of its own. */
  visitId: number;
  round: number;
}

export type RunEvent =
  | {
      type: "start";
      runId: string;
      task: string;
      /** The run's slug, already validated by the host; absent: made from the task text. */
      slug?: string;
      specHash: string;
      /** Where the host runs this run's commands, when not in the repository root. Opaque to the core. */
      workdir?: string;
      /** The branch the host made for the run, when it made one. */
      branch?: string;
      /** The pipeline file, relative to the repository root, when the pipeline was read from one. */
      pipelineFile?: string;
      /** The task the run was started for (its key as the tracker resolved it). */
      taskKey?: string;
      /** The effective `history` settings, fixed for the run. */
      history?: HistoryConfig;
      /** The engine that serves the run; the host leaves it out when `history.executor` is off. */
      engine?: EngineRecord;
      /** Who started the run; same rule as `engine`. */
      executor?: ExecutorRecord;
      /**
       * How the run was started, as a kind (a person at the TUI or the web, an agent through a manager): set
       * by the path of the call. Kept only by a format that holds it; the daemon and `pipeline_start` give none.
       */
      origin?: RunOrigin;
      /** The commit the run's work began at; absent without a repository or a commit. */
      baseCommit?: string;
      /** The branch that commit was taken from, and that the work goes back into. */
      baseBranch?: string;
      /**
       * What the agent and the person should know of where the run works: that it goes on with the work of an earlier
       * run of its task in the task's workspace, say. Only journaled.
       */
      workdirNote?: string;
      /**
       * The working copy already holds work of an earlier run of the task, from `baseCommit` on: the run's changes are
       * counted from that commit, not from the files as they were at the start.
       */
      earlierWork?: boolean;
      /**
       * The task's earlier run left work that its base branch already holds (merged): the run does not go on with it
       * and starts from the base. Only journaled, for the person to be told.
       */
      earlierMerged?: boolean;
      /** The coding agent that drives the run, when the host knows it (`RunState.driverEngine`). */
      driverEngine?: string;
      /** The skills the host pinned for the run (`RunState.skills`). */
      skills?: PinnedSkill[];
    }
  | {
      type: "agent_completed";
      node: string;
      attempt: number;
      summary?: string;
      /** Who completed the step, and the version of the engine if it is not the one that began the run. */
      executor?: ExecutorRecord;
      engineVersion?: string;
      /** One of the node's other outcomes (`outcomes:`), instead of the usual `passed`. */
      outcome?: string;
      /**
       * The hash of the claim token the worker handed in with, as the host hashed it. A completion
       * is never refused for a missing or wrong one: it is journaled as crossing the live claim.
       */
      claimToken?: string;
      /** HEAD of the run's directory when the step was handed in, as the host read it. */
      head?: string;
      /** The patch of the work since the previous hand-in, when the host kept one (`history.changes`). */
      changes?: ChangesRef;
      /** Why there is no patch, when the host tried and could not. */
      changesError?: string;
      /** The work tree at this hand-in; the next hand-in's patch starts there. */
      tree?: string;
      /** A limit of the patch the host knows of (another branch wrote to the same tree meanwhile). */
      changesNote?: string;
      /**
       * Only for a step a worker handed in (with a claim token) whose node asks for a model, when usage is recorded:
       * the models of the worker's own log for this step (T-43), or an empty list when that log was not found. The
       * report also knows a worker's step from its claim, so the field is absent for a step that asks for no model.
       */
      workerModels?: string[];
      /** `false`: the author says the checks judged in rounds need no further round (`min_rounds` reached). */
      recheck?: boolean;
      /** The author's replies to the findings of the last round. */
      replies?: FindingReply[];
      /** A check of the step reads the agent's report, and the host holds none for this attempt. */
      unreported?: true;
    }
  /** The agent of a step asks the person; the step waits for the answer. */
  | {
      type: "question_asked";
      /** Absent: the only step open to an agent. */
      node?: string;
      attempt?: number;
      claimToken?: string;
      message: string;
      questions: Question[];
    }
  /** The person (or a manager the project lets answer) answered a question. */
  | {
      type: "question_answered";
      node: string;
      question: string;
      reply?: string;
      answers: { question: string; option?: string; other?: string }[];
      byAgent?: AgentDecision;
      source?: Decider;
    }
  /** The engine work of a node (its own command) finished. The host judged the exit code. */
  | {
      type: "work_finished";
      node: string;
      attempt: number;
      passed: boolean;
      reason: string;
      /** What the command exited with and how long it ran, for the journal. */
      exit?: number;
      duration_ms?: number;
      /** Where the host kept what the command printed, or why it could not. */
      output?: OutputRef;
      output_error?: string;
      /** The pipeline version the work ran under; a result of another version is dropped. */
      specHash?: string;
      /**
       * For work on the code host (`run_host`): the label the host answered with. A failure label of the node
       * ends the attempt with it; a success label runs the node's checks and then ends it with that label.
       */
      outcome?: string;
      /** What the code host reported (a pull request, the checks), for the journal; never a secret. */
      result?: Record<string, unknown>;
      /**
       * For a command the host ran: the working tree it ran on, and the one it left when the host took it too
       * (`run_command.tree.after`, or a failure). `null`: the host tried and could not take it.
       */
      tree?: string | null;
      treeAfter?: string | null;
    }
  | {
      type: "check_finished";
      node: string;
      attempt: number;
      index: number;
      passed: boolean;
      reason: string;
      exit?: number;
      duration_ms?: number;
      /** For a check that ran a command: its text, and where the host kept what it printed. */
      command?: string;
      output?: OutputRef;
      output_error?: string;
      /** The pipeline version the check ran under; a result of another version is dropped. */
      specHash?: string;
      /** The agent sent no report for the check to judge: the attempt failed, not what it looked at. */
      unreported?: true;
      /** For a check judged in rounds: the ids of its findings (every row), when it reported. */
      findings?: string[];
      /** The check could not judge (its reviewer is missing, timed out or said nothing usable): no round. */
      broken?: boolean;
      /** A plugin's check broke on its environment (`ENV_*`): what the person must fix. */
      env?: CheckEnv;
      /** For a check judged in rounds: what its reviewer used in this round, as far as its engine says. */
      usage?: ReviewUsage;
      /**
       * For a check bound to the tree (`run_check.tree`): the tree it ran on, and the one it left when the host
       * took it too. `null`: the host tried and could not take it.
       */
      tree?: string | null;
      treeAfter?: string | null;
      /** For a check bound to an attachment: the version it judged. */
      attachment?: AttachmentStamp;
    }
  /**
   * A person accepted another version of the pipeline for this run. The event is decided with the
   * new pipeline (`decide`'s first argument); `before` is the one the run was on.
   */
  | {
      type: "pipeline_accepted";
      from: string;
      to: string;
      /** Where the new version came from: the agent's proposal or an edit of the file. */
      source: "proposal" | "file";
      before: PipelineSpec;
      reason?: string;
      byAgent?: AgentDecision;
      /** The person who accepted it, as the host says (F2: their roles approve the groups still open). */
      decider?: Decider;
      /**
       * The approvals of groups other people gave before (F2, `changeRights`), of this very change (`from` and `to`
       * as their `base_hash` and `change_hash`); the person who accepts approves the rest.
       */
      approvals?: GroupApproval[];
      /**
       * Where the run stood when the change was shown (`standingOf`): the change is refused when the
       * run has moved on since, so what is accepted is what was looked at.
       */
      standing?: string;
    }
  /** The host accepted the agent's report of findings. Journaled; it changes nothing else. */
  | {
      type: "report_accepted";
      node: string;
      attempt: number;
      completeness: string;
      rows: number;
    }
  /**
   * The host stored a version of an attachment for an open agent step (T-45). Journaled; nothing in the
   * state changes but its `seq`. The file is the host's: the event carries its hash and place, never the
   * content. `claimToken` is the hash of the token the write came with; it is only compared with the
   * live claim on the step, to say whose write it was (`claim` in the record): a write never takes,
   * renews or releases a claim.
   */
  | {
      type: "attachment_written";
      node: string;
      attempt: number;
      name: string;
      version: number;
      ref: string;
      fileType: AttachmentType;
      bytes: number;
      lines?: number;
      sha256: string;
      scanned: boolean;
      redacted?: boolean;
      claimToken?: string;
    }
  /**
   * A call of the agent was refused (the engine said no). Journaled, up to a limit, so that what was
   * tried can be looked at afterwards; it changes nothing else.
   */
  | {
      type: "call_refused";
      about: string;
      node?: string;
      attempt?: number;
      code: string;
      message: string;
    }
  | {
      type: "human_decided";
      node: string;
      /**
       * The attempt of the gate the decider was shown. A gate that waits at another attempt refuses it
       * (`ATTEMPT_MISMATCH`): an approval read on an earlier round never lands on the current one.
       */
      attempt: number;
      decision: "approved" | "rejected";
      reason?: string;
      byAgent?: AgentDecision;
      /** Who decided, as the host that took the decision says (a person's decision only). */
      source?: Decider;
      /**
       * What an approval does with the comments recorded at the gate: `carry` hands them (`carried`,
       * as CSV, `commentCount` rows) to every step the approval leads into, `drop` leaves them behind.
       * Absent when there were none, and for a rejection (its `reason` carries them).
       */
      comments?: "carry" | "drop";
      commentCount?: number;
      carried?: string;
      /** The commit the person was shown (40 hex digits); an approval keeps it on the gate (`approvedHead`). */
      head?: string;
      /** The working tree when the decision was made, as the host took it (TASK-S8RK). */
      tree?: string;
      /**
       * The results of the run that were outdated when the person decided, as they were shown them (TASK-S8RK, step
       * 2); an approval past them carries the person's `reason`. `freshness: "unknown"`: whether the results still
       * hold could not be told. Both absent where no repository says anything.
       */
      outdated?: OutdatedMark[];
      freshness?: "known" | "unknown";
    }
  /**
   * The agent's turn at a gate, on a person's question, ended (TASK-S8RK, step 2): the tree before and after it
   * (`null`: not taken), and what the turn cost. A turn that changed the tree while another branch of a fork was in
   * its work phase is also `edited_while_running` (D-3): the edit and that branch's work share the one tree.
   * `busyBefore`: the branches the host saw at work when the turn began.
   */
  /**
   * The person's message at a waiting gate went to the agent (TASK-S8RK, step 2): its turn is followed until the
   * `gate_turn` of the same gate and attempt.
   */
  | { type: "gate_turn_started"; node: string; attempt: number }
  | {
      type: "gate_turn";
      node: string;
      attempt: number;
      treeBefore: string | null;
      treeAfter: string | null;
      usage?: GateTurnUsage;
      busyBefore?: { node: string; attempt: number }[];
    }
  /**
   * A person asks a gate that waits to run results of the run again, on the files as they are now (TASK-S8RK, step
   * 3): checks of steps (`check_id`, or `index`) and the work of command steps (neither). Journaled as
   * `rerun_started`; the route of the run does not change. Never an agent's tool.
   */
  | {
      type: "rerun_requested";
      node: string;
      items: { node: string; check_id?: string; index?: number }[];
      source?: Decider;
    }
  /**
   * One item of a re-run at a gate finished (`item`: its place in the re-run). Journaled as `rerun_finished`, never as
   * `check_finished`: the checks of the step's attempt stay what they were.
   */
  | {
      type: "rerun_finished";
      gate: string;
      attempt: number;
      item: number;
      /** Which re-run of which visit of the gate the item belongs to: a result of another one is late, and dropped. */
      round?: number;
      visitId?: number;
      passed: boolean;
      reason?: string;
      exit?: number;
      duration_ms?: number;
      command?: string;
      output?: OutputRef;
      output_error?: string;
      tree?: string | null;
      treeAfter?: string | null;
      attachment?: AttachmentStamp;
    }
  | { type: "heartbeat"; node: string; attempt: number; owner?: string }
  /** The agent noticed a problem in a step description. Journaled; it never changes the run. */
  | {
      type: "feedback";
      node?: string;
      attempt?: number;
      category: string;
      message: string;
      suggestion?: string;
      /** The `check_id` of the check the note is about (`wrong_check` only). */
      check?: string;
    }
  /**
   * The agent proposed another version of the pipeline (`withdrawn`: took its proposal back).
   * Journaled; changes nothing else: only a person's `pipeline_accepted` moves the run.
   */
  | {
      type: "change_proposed";
      hash: string;
      summary: string;
      withdrawn?: boolean;
      /** A person dropped it, not the agent that proposed it. */
      byPerson?: boolean;
    }
  /**
   * The agent was handed the step of this attempt. `key` is a short hash of the answer and the client
   * (the host builds it); the machine decides whether it is new, and gives it a number and a file name.
   */
  | {
      type: "step_served";
      node: string;
      attempt: number;
      key: string;
      promptHash: string;
      executor?: ExecutorRecord;
      /** The skills the step was given, by version (`docs/skills.md`): what the history counts per skill. */
      skills?: { ref: string; hash: string; invoked: boolean }[];
    }
  /** The file of a `step_served` event could not be written. */
  | { type: "served_write_failed"; node: string; attempt: number; n: number; message: string }
  /**
   * A worker takes the open agent step of `node`, or, without one, the first free open step (chosen
   * here, under the run's lock, so two workers never pick the same). `token` is the hash of the
   * token the host made for it (the core has no crypto). A live claim with another hash, or no
   * free step, leaves the state as it is and says so (`noop`): the host reads who holds what from
   * the state it gets back. The same hash renews the claim. `ttlMs` is the project's `claim_ttl_s`.
   */
  | {
      type: "step_claimed";
      node?: string;
      token: string;
      ttlMs: number;
      /**
       * `agents.max_parallel`: while that many steps are held, a take is refused (`noop`), by slug
       * too; only the holder of a step renews it under the cap.
       */
      maxParallel?: number;
    }
  /**
   * Events of the agent's log were appended to the run's `agent_log/<session>.jsonl`. The stream was
   * `stream_from` bytes long before and is `stream_to` now; `first_seq`..`last_seq` are the events appended.
   * `why` is who asked: the ticker or the end of a step.
   */
  | {
      type: "agent_log_saved";
      why: "tick" | "step";
      session: string;
      parent?: string;
      node: string;
      attempt: number;
      first_seq: number;
      last_seq: number;
      stream_from: number;
      stream_to: number;
      tail_hash: string;
      last_key: string;
      entries: number;
      /** Events left out for want of room. */
      cut?: number;
    }
  /** The agent's log could not be copied, for this reason; journaled once per reason. */
  | { type: "agent_log_failed"; reason: AgentLogFailure; session?: string }
  /**
   * The name a session of the agent has in its own log changed (a session proven to belong to the run:
   * its log calls the run's tools). `name` is display text, already cleaned. `name_hash` is the sha256 of
   * the name as it is journaled, computed by the host: the state keeps the hash, never the text, because
   * the state is not redacted. Only a format that can hold the event takes it.
   */
  | { type: "agent_session_named"; session: string; name: string; name_hash: string }
  /**
   * What the agent used since the last record of this session, as a delta. With `node` and `attempt` it is credited to
   * that attempt, which must be the agent step the run is at; without them it is use outside every step. `cursor` is
   * where the credited part of the session's log now ends.
   */
  | {
      type: "usage_recorded";
      session: string;
      node?: string;
      attempt?: number;
      delta: UsageDelta;
      cursor: UsageCursor;
    }
  /** Usage could not be recorded, for this reason; journaled once per reason. */
  | { type: "usage_failed"; reason: UsageFailure; session?: string }
  /**
   * The tool calls and results a pass read from the agent's log since the last record of this session. `node` and
   * `attempt` are the agent step the pass runs for, which must be the one the run is at; the rows carry the attempt each
   * call belongs to. `cursor` is where the recorded part of the session's log now ends.
   */
  | {
      type: "tool_calls_recorded";
      session: string;
      node: string;
      attempt: number;
      calls: ToolCallsPayload;
      cursor: ToolCallsCursor;
    }
  /** Tool calls could not be recorded, for this reason; journaled once per reason. */
  | { type: "tool_calls_failed"; reason: ToolCallsFailure; session?: string }
  /** A human accepted a change made to the run's files outside kodel. Journaled; changes nothing else. */
  | { type: "acknowledge"; note?: string; source?: Decider }
  /**
   * Look for engine work that was interrupted. `deadOwners` are the owners (see `Visit.owner`) the
   * host knows to be gone, so their work restarts at once instead of after `staleMs`.
   */
  | {
      type: "tick";
      deadOwners?: string[];
      /**
       * Only these nodes' work is looked at: a caller that waits for its own chain must not take
       * over (and start in its own process) work of a sibling branch it will not wait for.
       */
      nodes?: string[];
      /**
       * Gates whose re-run is held by a process that is gone or silent: that re-run is ended, its unfinished items
       * failed, instead of started again here (a person acts at the gate, in a process that will not run it).
       */
      endReruns?: string[];
    }
  /**
   * Carry a paused branch on; `node` picks the pause when more than one branch is paused.
   * `engineSession: "cleared"`: the host looked the paused step's open engine session up and found it
   * ended or gone (the person's resume is the confirmation); without it such a pause is not lifted.
   */
  | { type: "resume"; node?: string; engineSession?: "cleared"; source?: Decider }
  /**
   * Mark the run to stop after its current step: a person's command, the node's API, or the host
   * itself before a move. Every step that settles from now on pauses the run (`stop`) instead of
   * taking its route; an open agent step no claim holds is set aside at once. A gate or a pause
   * that waits is left as it is. `resume` lifts the mark. Never an agent's tool.
   */
  | { type: "stop_after_step"; reason?: string; source?: Decider }
  /**
   * A person intervenes in an agent step at work (TASK-S8RK, step 7): `reason` is what they ask the agent to do outside
   * the step. `node` picks the step when several are active. Never an agent's tool.
   */
  | { type: "intervene"; node?: string; reason: string; source?: Decider }
  /** A person ends the intervention open on `node` (or the only one open): the agent goes back to its step. */
  | { type: "intervention_end"; node?: string; source?: Decider }
  /**
   * A person overrides a check (TASK-S8RK, `kodel run override`, the node's API): at a pause (`planOverride`) the
   * visit of the step whose check failed opens again in its checks phase and the check is passed over; at a gate the
   * override is recorded and the route is left as it is. `resumeAfter`: the host found the files as the failed
   * check's phase left them, so the checks go on after it (otherwise from the first). `tree`: the files now. `expect`:
   * where the run waited and for which attempt when the person looked; a run that moved on since refuses the override
   * (`OVERRIDE_STALE`). An agent never overrides: an event that names one is refused. Never an agent's tool.
   */
  | {
      type: "override_check";
      check: string;
      reason: string;
      expect?: OverridePin;
      tree?: string | null;
      resumeAfter?: boolean;
      byAgent?: AgentDecision;
      source?: Decider;
    }
  /**
   * A person skips a step at a pause (TASK-S8RK, `kodel run skip`, the node's API): the step a pause names
   * (`skipTargetOf`) closes as `skipped` and the run goes on by its edge without a condition (`planSkip` says when it
   * may). Neither a failure nor a pass. `engineSession: "cleared"` as with `resume`. Never an agent's tool.
   */
  | { type: "skip"; node: string; reason: string; engineSession?: "cleared"; source?: Decider }
  /**
   * A person marks a step to be skipped on its next entry (TASK-S8RK, `kodel run skip --mark`): when the run comes to
   * it, it does not start, closes as `skipped` and the run goes on by its edge; the mark is used up. Refused for a step
   * that may not be skipped (`planSkipMark`). A step marked already is a repeat. Never an agent's tool.
   */
  | { type: "skip_mark"; node: string; reason: string; source?: Decider }
  /** A person lifts a mark to skip a step (`kodel run skip --clear`); a step not marked is a repeat. */
  | { type: "skip_clear"; node: string; source?: Decider }
  /**
   * The host that starts engine sessions found a session visit with no open record (a person's command
   * entered it, or an earlier record was cleared): the record is written and the start issued now. Not
   * a restart: it counts nothing.
   */
  | { type: "engine_start_pending"; node: string; attempt: number }
  /** `start()` answered with the session's id; written under the run's lock right after it. */
  | {
      type: "engine_session_started";
      node: string;
      attempt: number;
      name: string;
      id: string;
      /** sha256 of the redacted argv, the env names and the cwd, made by the host. */
      launch: string;
    }
  /**
   * Another process takes the waiting for an open engine session over (its owner is gone): a join,
   * never a second start. Counted in `takeovers`; past `MAX_TAKEOVERS` the outcome is unknown.
   */
  | { type: "engine_session_joined"; node: string; attempt: number; owner: string }
  /**
   * The issuer of a start found, under the lock, that the attempt is no longer to be started (the run
   * moved on, was paused or ended) and never called `start()`: its record, which has no id, goes.
   */
  | { type: "engine_start_abandoned"; node: string; attempt: number; name: string }
  /**
   * The outcome of an engine step's session cannot be proven (lost, unreadable, a child still alive,
   * a start that may have begun): the attempt fails with source `session` and the run pauses; only a
   * person's `resume` goes on. The open record stays.
   */
  | { type: "work_unknown"; node: string; attempt: number; reason: string }
  /**
   * A person upgraded the run to the newest stored format (`kodel migrate`). The only event that
   * changes the format a run lives in, and only that command builds it: no tool of the agent does.
   * `from` is given only to write the mark of an upgrade that was made without it (the state was
   * written and the journal line was not).
   */
  | { type: "run_migrated"; from?: RecordVersion }
  /**
   * Ends a running or paused run as `canceled` (NE3N). `reason` is why, in the words of whoever
   * canceled; `byAgent` marks a cancel the agent made on the person's instruction (a manager with
   * `decisions.agent.cancel_run`). A run that is over takes no cancel (`Repeat`): the host says why.
   */
  | { type: "cancel"; reason?: string; byAgent?: AgentDecision; source?: Decider }
  /**
   * The patch of the whole run, or why there is none. Applied once the run has finished, like
   * `task_note`; only journaled.
   */
  | { type: "changes_recorded"; changes?: ChangesRef; changesError?: string }
  /** What the tie between the run and its task did (or could not do); only goes to the journal. */
  | {
      type: "task_note";
      what: "linked" | "restarted" | "closed" | "commented" | "hinted" | "awaits_merge" | "failed";
      task: string;
      note?: string;
      /** `awaits_merge`: the pull requests the task waits for; `closed` after it: the ones that merged. */
      prs?: { host: string; repo: string; number: number; url: string }[];
      /** The task had been done and the person allowed starting it again. */
      restarting?: true;
    }
  /**
   * Ties a run that was started without a task to one afterwards (TS5): by a person (`kodel run link`, the node's
   * API) or by the agent that works the run, on the person's word (`task_link_run`). The key is the one the tracker
   * resolved. The run's `taskKey` becomes it from here on, so the history, the reports and the end of the run go by
   * it; the earlier records are not rewritten. A run tied to another task is refused; the same key is a repeat.
   * Allowed in every status: a finished run is linked as well.
   */
  | { type: "task_linked"; task: string; by: "person" | "agent"; source?: Decider }
  /**
   * A background worker of the run is gone (TASK-G8KM, T-44): written by the daemon that started it, a
   * fact about the run's agent and nothing else, so only journaled. The engine checks the shape only;
   * whether `worker` belongs to the run is the host's convention.
   */
  | {
      type: "worker_note";
      what: "gone";
      worker: string;
      id?: string;
      reason: WorkerGoneReason;
      exit_code?: number;
      /** When the worker was seen gone (milliseconds); not after the record's own time. */
      at?: number;
    }
  /**
   * An agent stopped the run's background agent through a manager's server. A fact of the history that
   * names who asked (the stop record of the session can be removed), so only journaled; the state keeps
   * nothing. The words are the agent's, redacted by the host and bounded here.
   */
  | { type: "agent_stopped"; instruction?: string }
  /**
   * A manager ran a command in the run's worktree (TASK-WSPC): one of the project's named commands, or a command
   * line of its own under `decisions.agent.exec`. A fact of the history, only journaled; the state keeps nothing.
   * The command line is redacted by the host and bounded here.
   */
  /**
   * A repository of the project's catalog was added to the run's workspace of clones (TASK-WS), by the run's agent
   * (`workspace_add_repo`). A fact of the history, only journaled; the state keeps nothing.
   */
  | { type: "repo_added"; name: string; base_branch?: string; base_commit?: string }
  /**
   * The run's agent asked for a repository of the catalog that only a person adds (`add: ask`, TASK-WS): the inbox lists
   * it until the repository is in the workspace. Only journaled; the state keeps nothing.
   */
  | { type: "repo_requested"; name: string; workspace: string; base_branch?: string }
  /**
   * What a plugin's step was given at the start of an attempt: the prompt and the checks its hooks
   * answered, or why they could not be used (`error`). Only journaled; the node reads it back to run the checks.
   */
  | {
      type: "plugin_step_prepared";
      node: string;
      attempt: number;
      plugin: string;
      prompt?: string;
      checks?: PluginStepCheckRecord[];
      error?: string;
      /** Fields of the hooks' answers this kodel does not know: passed over. */
      ignored?: string[];
    }
  /**
   * One call of a plugin on a step of the run (a tool, a check, a hook): what it was, how it ended, and whether it acted
   * outside, as the node saw it (`action`). Only journaled.
   */
  | {
      type: "plugin_call";
      node?: string;
      attempt?: number;
      plugin: string;
      /** `tool`, `check` or `hook`. */
      call: "tool" | "check" | "hook";
      name: string;
      ok: boolean;
      code?: string;
      duration_ms: number;
      methods: string[];
      wrote: boolean;
      pushed: boolean;
      action: boolean;
      /** A tool declared `read_only` acted all the same. */
      read_only_broken?: boolean;
      /**
       * What a tool answered, as data (the JSON of its text), at most `PLUGIN_RESULT_MAX` bytes: what a plugin's view
       * of the run shows (`tools` of its data, plugin api part 10). Redacted on the way in like the rest of the journal.
       */
      result?: unknown;
      /** The tool's row in the step's feed (`host.tools.result({ display, icon })`): narrow rich text. */
      display?: RichText & { icon?: string };
    }
  /**
   * What a check of a plugin answered on a step (beyond the verdict the check event keeps): its facts and details,
   * and the fields this kodel passed over. Only journaled.
   */
  | {
      type: "plugin_check";
      node: string;
      attempt: number;
      plugin: string;
      kind: string;
      passed: boolean;
      /** The answer could not be read, or the call failed: no verdict. */
      error?: string;
      reason?: string;
      facts?: unknown;
      details?: unknown;
      ignored?: string[];
      round?: number;
      /** The verdict for the person, in the step's feed (narrow rich text, checked by the node). */
      summary?: RichText;
    }
  /**
   * A plugin set the status of a step it works on, or of the run (`ctx.step.status`, `ctx.run.status`): narrow rich
   * text, checked by the node. Journaled as `step_status` only while the step is open and the run going.
   */
  | {
      type: "plugin_status";
      node: string;
      attempt: number;
      plugin: string;
      of: "step" | "run";
      status: RichText;
    }
  /**
   * A plugin set facts of a step (`ctx.facts.set`, a check's `facts`, a hook's): by key, `null` removes one. Journaled
   * as `step_facts`, only the keys whose value changed.
   */
  | {
      type: "plugin_facts";
      node: string;
      attempt: number;
      plugin: string;
      set: Record<string, unknown>;
      from: "tool" | "check" | "hook" | "sidecar";
      /** The tool or check whose call set them. */
      call?: string;
    }
  /** A tool of the plugin that owns a step met an environment only the person can fix: the run waits. */
  | {
      type: "plugin_env_pause";
      node: string;
      attempt: number;
      plugin: string;
      env: CheckEnv;
    }
  /** A check of a plugin answered "too early" (`pending`): what it waits for, how often it was asked. */
  | {
      type: "check_progress";
      node: string;
      attempt: number;
      plugin: string;
      check: string;
      /** The check's params, hashed: a change of them starts the wait again. */
      params_hash: string;
      poll: number;
      started_at: string;
      waiting?: RichText;
      facts?: Record<string, unknown>;
    }
  | {
      type: "manager_command";
      kind: "named" | "exec";
      name?: string;
      command: string;
      exit: number;
      timed_out: boolean;
      duration_ms: number;
    };

/** A check of a plugin's step, as `plugin_step_prepared` keeps it. */
export interface PluginStepCheckRecord {
  kind: string;
  params: Record<string, unknown>;
  max_rounds?: number;
  timeout_s?: number;
}

/** The longest prompt a `plugin_step_prepared` event keeps. */
export const PLUGIN_PROMPT_MAX = 16_000;
/** The longest text (a reason, an error) a plugin's event keeps. */
const PLUGIN_TEXT_MAX = 4_000;
/** The most characters of the checks (their params included) a `plugin_step_prepared` event keeps. */
const PLUGIN_CHECKS_MAX = 64 * 1024;
/** The most bytes of a tool's answer a `plugin_call` event keeps. */
export const PLUGIN_RESULT_MAX = 64 * 1024;
/** The most bytes of facts or details a `plugin_check` event keeps. */
const PLUGIN_FACTS_MAX = 256 * 1024;
const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,30}$/;
/** A key of a step's facts, and how many and how large they are (`ctx.facts.set`). */
const FACT_KEY = /^[a-z][a-z0-9_]{0,31}$/;
export const STEP_FACTS_LIMITS = { keys: 16, valueBytes: 16 * 1024 } as const;

/** Facts as a record may hold them: keys of the form, at most 16, each value JSON of at most 16 KB or `null`. */
function factsSet(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const keys = Object.keys(value);
  if (keys.length > STEP_FACTS_LIMITS.keys) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!FACT_KEY.test(key) || key === "set") return undefined;
    const v = value[key];
    if (v !== null && !fitsIn(v, STEP_FACTS_LIMITS.valueBytes)) return undefined;
    out[key] = v;
  }
  return out;
}

/** The environment of a broken check as the journal keeps it: a code of the set, bounded texts, an https link. */
function envField(env: CheckEnv | undefined): Record<string, unknown> {
  if (env === undefined || !/^ENV_[A-Z_]{1,32}$/.test(env.code) || !PLUGIN_NAME.test(env.plugin))
    return {};
  return {
    env: {
      code: env.code,
      plugin: env.plugin,
      message: String(env.message).slice(0, PLUGIN_TEXT_MAX),
      ...(typeof env.link === "string" && /^https:\/\//.test(env.link)
        ? { link: env.link.slice(0, 2048) }
        : {}),
      ...(typeof env.retry_at === "string" ? { retry_at: env.retry_at.slice(0, 40) } : {}),
    },
  };
}

/** A field of narrow rich text as the journal keeps it: `{ tree?, text }`, or nothing when it is no rich text. */
function richField(name: string, value: unknown, plugin: string): Record<string, unknown> {
  const r = readRich(value, plugin);
  return r === undefined ? {} : { [name]: r.tree === undefined ? { text: r.text } : r };
}

/** A tool's row: its rich text and a known icon. */
function displayOf(value: unknown, plugin: string): Record<string, unknown> {
  const r = readRich(value, plugin);
  if (r === undefined) return {};
  const icon = (value as { icon?: unknown }).icon;
  return {
    display: {
      ...(r.tree === undefined ? {} : { tree: r.tree }),
      text: r.text,
      ...(typeof icon === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(icon) ? { icon } : {}),
    },
  };
}
/** Whether a value is JSON of at most `max` bytes. */
const fitsIn = (value: unknown, max: number): boolean => {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && new TextEncoder().encode(text).length <= max;
  } catch {
    return false;
  }
};
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The longest command line a `manager_command` event keeps. */
export const MANAGER_COMMAND_MAX = 2_000;

/** Why a worker is gone: its holder vanished, its timeout killed it, it exited outside a wait, or it never started. */
export type WorkerGoneReason = "lost" | "killed" | "exited" | "not_started";
export const WORKER_GONE_REASONS: readonly WorkerGoneReason[] = [
  "lost",
  "killed",
  "exited",
  "not_started",
];

export type Effect =
  /** Remember the working tree under this key, so a `diff` check can compare against it. */
  | { type: "take_snapshot"; key: string }
  | { type: "need_agent"; node: string; attempt: number; prompt: string }
  | {
      type: "run_command";
      node: string;
      attempt: number;
      command: string;
      expect: { exit: number };
      timeout?: number;
      restart: boolean;
      /** The pipeline version the work is issued under: the host labels the result with it. */
      spec?: string;
      /** Take the tree before the command, and after it too when `after` (nothing after it takes one). */
      tree?: { after: boolean };
      /** The command runs again in a re-run at a gate: its result is that item's `rerun_finished`. */
      rerun?: RerunTag;
    }
  | {
      type: "run_check";
      node: string;
      attempt: number;
      index: number;
      kind: string;
      params: Record<string, unknown>;
      /** The snapshot key to compare against, for checks that need one. */
      baseline?: string;
      /** For a check judged in rounds: the round this run of it is. */
      round?: number;
      restart: boolean;
      /** The pipeline version the check is issued under: the host labels the result with it. */
      spec?: string;
      /**
       * The check is bound to the tree (`CheckHandler.boundTo`): take the tree before it, and after it too when
       * `after` (the next check takes none, so the tree it leaves may be the phase's).
       */
      tree?: { after: boolean };
      /** The check runs again in a re-run at a gate: its result is that item's `rerun_finished`. */
      rerun?: RerunTag;
    }
  | { type: "await_human"; node: string; attempt: number; prompt: string; instructions?: string }
  | RunHostEffect
  /**
   * Start (only the decision that wrote the open record issues it) or join the session of an engine
   * step. The host starts only under the run's lock, after reading the record again.
   */
  | {
      type: "run_engine_step";
      node: string;
      attempt: number;
      mode: "start" | "join";
      name: string;
      request: EngineLaunchRequest;
      spec?: string;
    };

/**
 * Do an operation on the code host of the run's repository (`pr`, `ci`, `merge`) and answer with
 * `work_finished`, its `outcome` one of the node's labels. For `merge`, `params.approved_head` is the
 * commit the gate named by the node last approved (absent when none was named).
 */
export interface RunHostEffect {
  type: "run_host";
  node: string;
  attempt: number;
  op: HostOp;
  params: Record<string, unknown>;
  /** Seconds the operation may take (the node's `timeout`). */
  timeout?: number;
  restart: boolean;
  /** The pipeline version the work is issued under: the host labels the result with it. */
  spec?: string;
}

export interface JournalRecord {
  v: RecordVersion;
  /** Globally unique (a uuid): an archive of the project can be added to by the ids of its records. */
  id: string;
  /** The epoch of the host that wrote it. */
  epoch: number;
  seq: number;
  ts: number;
  event: string;
  [field: string]: unknown;
}

export type Decision =
  | {
      ok: true;
      state: RunState;
      effects: Effect[];
      journal: JournalRecord[];
      noop?: true;
      /**
       * A `step_claimed` that held a step: which, and whether the same token already held it. Said
       * here, not only in the journal, whose claim records stop at a limit.
       */
      claimed?: { node: string; renewed: boolean };
      /**
       * The state and the journal records as the format of the run stores them, ready to write. A
       * store writes these and nothing else, so a model can never be written under the wrong `v`;
       * when the format cannot hold the outcome the decision is a refusal and nothing is written.
       * Absent for a repeat (`noop`), which writes nothing.
       */
      encoded?: { state: unknown; journal: Record<string, unknown>[] };
    }
  | { ok: false; error: KodelError };

/** The keys of every journal record: the data of an event never names one of them. */
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["v", "id", "epoch", "seq", "ts", "event"]);

/** Thrown inside `decide` for a repeat of something that already happened. */
class Repeat extends Error {}

const fail = (code: ErrorCode, message: string) => new KodelError(code, message);

/** A tree id the host gave, or `null` for anything else: what it could not take is not known. */
const treeOrNull = (value: unknown): string | null => (isTreeId(value) ? value : null);

/** The trees a result carries into the journal, as the host gave them (TASK-S8RK). */
const treeFields = (event: {
  tree?: string | null;
  treeAfter?: string | null;
}): { tree?: string | null; tree_after?: string | null } => ({
  ...(event.tree === undefined ? {} : { tree: treeOrNull(event.tree) }),
  ...(event.treeAfter === undefined ? {} : { tree_after: treeOrNull(event.treeAfter) }),
});

// ── the machine ─────────────────────────────────────────────────────────────

class Machine {
  readonly effects: Effect[] = [];
  readonly journal: JournalRecord[] = [];
  claimed: { node: string; renewed: boolean } | undefined;
  private readonly nodes: Map<string, NodeSpec>;
  private readonly registry: Registry;
  private readonly staleMs: number;
  private readonly maxRestarts: number;
  private readonly fingerprint: ((text: string) => string) | undefined;
  private readonly engineSteps: EngineOptions["engineSteps"];
  private readonly stamp: EngineOptions["stamp"];

  constructor(
    private readonly spec: PipelineSpec,
    readonly s: RunState,
    private readonly now: number,
    options: EngineOptions,
    private readonly facts: RunFacts = {},
  ) {
    this.nodes = new Map(spec.nodes.map((n) => [n.slug, n]));
    this.registry = options.registry ?? defaultRegistry();
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.fingerprint = options.fingerprint;
    this.engineSteps = options.engineSteps;
    this.stamp = options.stamp;
  }

  /** Whether a visit is the work of an engine step (a session), by its phase and its node. */
  private isSession(visit: Visit): boolean {
    const node = this.nodes.get(visit.node);
    return visit.phase === "engine" && node !== undefined && beginsAsSession(this.registry, node);
  }

  // lookups

  private node(slug: string): NodeSpec {
    const node = this.nodes.get(slug);
    if (!node) throw fail("UNKNOWN_NODE", `the pipeline has no node "${slug}"`);
    return node;
  }

  /** A note names a check only as `wrong_check`, and only one of the checks of its node. */
  private checkOfNote(check: string, category: string, slug: string | undefined) {
    if (category !== "wrong_check")
      throw new KodelError("INVALID_ARGUMENTS", "check is only for the category wrong_check", [
        { field: "check" },
      ]);
    if (slug === undefined)
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "check needs node_slug when no single step is running",
        [{ field: "node_slug" }],
      );
    const node = this.node(slug);
    const ids = node.checks.map((_, i) => checkIdOf(node, i));
    if (!ids.includes(check))
      throw new KodelError(
        "INVALID_ARGUMENTS",
        ids.length === 0
          ? `node "${slug}" has no checks`
          : `"${check}" is not a check of node "${slug}"`,
        [{ field: "check", valid: ids }],
      );
  }

  private run(slug: string): NodeRun {
    // `__proto__` is no node: a plain lookup would answer with what every object has.
    const run = Object.hasOwn(this.s.nodes, slug) ? this.s.nodes[slug] : undefined;
    if (!run) throw fail("UNKNOWN_NODE", `the run has no node "${slug}"`);
    return run;
  }

  private handler(node: NodeSpec) {
    const handler = this.registry.node(node.kind);
    if (!handler) throw fail("PIPELINE_INVALID", `node kind "${node.kind}" is not registered`);
    return handler;
  }

  private render = (text: string) => renderTemplate(text, renderContextOf(this.s));

  private log(event: JournalEvent, data: Record<string, unknown> = {}) {
    const taken = Object.keys(data).find((key) => ENVELOPE_KEYS.has(key));
    if (taken !== undefined) throw new Error(`the ${event} record names its own ${taken}`);
    this.s.seq += 1;
    this.journal.push({
      v: this.s.v,
      id: this.stamp?.newId() ?? derivedRecordId(this.s.runId, this.s.seq),
      epoch: this.s.epoch,
      seq: this.s.seq,
      ts: this.now,
      event,
      ...data,
    });
  }

  /** What the format the run lives in can hold and which behaviours it keeps. */
  private get caps(): FormatCapabilities {
    return capabilitiesOf(this.s.v);
  }

  /**
   * The pipeline version a command or a check is issued under. A format that stores it keeps it on
   * the visit (a result naming another version is then dropped); one that does not leaves the
   * visit alone, and the result is judged against the version of the run, as it always was there.
   */
  private issuedUnder(visit: Visit): string {
    if (this.caps.visitSpec) visit.spec = this.s.specHash;
    return this.s.specHash;
  }

  private get ended(): boolean {
    return this.s.status !== "running" && this.s.status !== "paused";
  }

  /** The journal fields that say which branch something belongs to. */
  private forkFields(fork: ForkRef | undefined): Record<string, unknown> {
    return fork === undefined ? {} : { fork: fork.id, branch: fork.branch };
  }

  private forkState(ref: ForkRef): ForkState {
    const fork = this.s.forks?.[ref.id];
    if (!fork) {
      throw fail(
        "STATE_MODIFIED_EXTERNALLY",
        `the state names a fork "${ref.id}" that it does not hold`,
      );
    }
    return fork;
  }

  /** The instance whose join `slug` is: the latest one, since a join belongs to one fork and a fork in a loop fires again. */
  private forkOfJoin(slug: string): ForkState | undefined {
    const all = Object.values(this.s.forks ?? {});
    for (let i = all.length - 1; i >= 0; i--) {
      const fork = all[i];
      if (fork?.join === slug) return fork;
    }
    return undefined;
  }

  /** The join the branches starting at `heads` lead to: the first `join: all` node reached without passing another. */
  private joinOf(heads: string[]): string | undefined {
    const seen = new Set<string>();
    const queue = [...heads];
    for (let slug = queue.shift(); slug !== undefined; slug = queue.shift()) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      if (this.nodes.get(slug)?.join !== undefined) return slug;
      for (const edge of this.spec.edges) if (edge.from === slug) queue.push(edge.to);
    }
    return undefined;
  }

  /** The nodes of a branch: what its first node reaches without passing the join. */
  private branchNodes(ref: ForkRef): Set<string> {
    const { join } = this.forkState(ref);
    const seen = new Set<string>();
    const queue = [ref.branch];
    for (let slug = queue.shift(); slug !== undefined; slug = queue.shift()) {
      if (seen.has(slug) || slug === join) continue;
      seen.add(slug);
      for (const edge of this.spec.edges) if (edge.from === slug) queue.push(edge.to);
    }
    return seen;
  }

  /**
   * The nodes that are not in a branch of a fork that joins at `join`; every node when no fork that
   * fired joins there (the node is not a join, or its fork has not fired yet).
   */
  private outsideBranchesOf(join: string): Set<string> | undefined {
    const forks = Object.values(this.s.forks ?? {}).filter((f) => f.join === join);
    if (forks.length === 0) return undefined;
    const inside = new Set<string>();
    for (const fork of forks) {
      for (const branch of fork.branches) {
        for (const slug of this.branchNodes({ id: fork.id, branch })) inside.add(slug);
      }
    }
    return new Set(this.spec.nodes.map((n) => n.slug).filter((slug) => !inside.has(slug)));
  }

  /**
   * The branches of a fork that `restart_failed` runs again: failed, not by a person's rejection, and
   * with a step of their own (a branch that is the join itself has nothing to run again).
   */
  private restartable(fork: ForkState | undefined): string[] {
    if (!fork) return [];
    return fork.branches.filter((branch) => {
      const failure = fork.arrived[branch]?.failure;
      return branch !== fork.join && failure !== undefined && failure.source !== "human";
    });
  }

  /**
   * A result that names the pipeline version it was made under, and that version is not the one the
   * node's work was issued under (`Visit.spec`): it ran against another definition and is dropped.
   */
  private staleResult(event: { node: string; specHash?: string }): boolean {
    if (event.specHash === undefined) return false;
    const visit = this.s.active.find((v) => v.node === event.node);
    return event.specHash !== (visit?.spec ?? this.s.specHash);
  }

  /** The attempt a hand-in names passed already, with the ending it asks for (or it asks for none). */
  private passedAlready(event: { node: string; attempt?: number; outcome?: string }): boolean {
    const node = this.s.nodes[event.node];
    if (node === undefined || node.status !== "passed") return false;
    if (this.s.active.some((v) => v.node === event.node)) return false;
    if (event.attempt !== undefined && event.attempt !== node.attempt) return false;
    return event.outcome === undefined || event.outcome === (node.outcome ?? "passed");
  }

  /** The active visit an event is about, or a precise error, or `Repeat` for a duplicate. */
  private visitFor(slug: string, attempt: number | undefined, phases: Phase[]): Visit {
    this.node(slug);
    const run = this.run(slug);
    const visit = this.s.active.find((v) => v.node === slug);
    if (!visit) {
      const finished = run.status === "passed" || run.status === "failed";
      if (finished && (attempt === undefined || attempt === run.attempt)) throw new Repeat();
      throw fail("NODE_NOT_RUNNING", `node "${slug}" is not running`);
    }
    if (attempt !== undefined && visit.attempt !== attempt) {
      throw fail(
        "ATTEMPT_MISMATCH",
        `node "${slug}" is on attempt ${visit.attempt}, not ${attempt}`,
      );
    }
    if (!phases.includes(visit.phase)) {
      // The agent, or the engine's own command, already reported and the checks are running.
      if (visit.phase === "checks" && (phases.includes("agent") || phases.includes("engine"))) {
        throw new Repeat();
      }
      throw fail(
        "NODE_NOT_RUNNING",
        `node "${slug}" is not waiting for that (it is in the ${visit.phase} phase)`,
      );
    }
    return visit;
  }

  /**
   * The visit a gate decision is for. Only a `human` step is decided (`NOT_AT_GATE` otherwise), and only at the attempt
   * the decider was shown (`ATTEMPT_MISMATCH`). A decision the gate already took, for the same attempt, is a repeat
   * (a delivery made twice); another decision for an attempt already decided is refused, never taken silently.
   */
  private gateVisit(event: Extract<RunEvent, { type: "human_decided" }>): Visit {
    const node = this.node(event.node);
    if (node.kind !== "human") {
      throw fail("NOT_AT_GATE", `node "${event.node}" is not a gate (it is a ${node.kind} step)`);
    }
    if (!Number.isInteger(event.attempt) || event.attempt < 1) {
      throw fail("INVALID_ARGUMENTS", "a gate decision names the attempt it was made at");
    }
    try {
      return this.visitFor(event.node, event.attempt, ["human"]);
    } catch (error) {
      if (!(error instanceof Repeat)) throw error;
      const outcome = this.run(event.node).outcome;
      if (outcome !== event.decision) {
        throw fail(
          "NODE_NOT_RUNNING",
          `attempt ${event.attempt} of "${event.node}" was already ${outcome ?? "closed"}; it cannot now be ${event.decision}`,
        );
      }
      throw error;
    }
  }

  /** The hashes of the definition an attempt runs on, so the history shows which one it was. */
  private definitionOf(node: NodeSpec): { definition?: NodeForms } {
    const fingerprint = this.fingerprint;
    if (!fingerprint) return {};
    const forms = canonicalNode(this.spec, node);
    return {
      definition: {
        work: fingerprint(forms.work),
        checks: fingerprint(forms.checks),
        routing: fingerprint(forms.routing),
      },
    };
  }

  // entering nodes

  /**
   * `fork`: the branch the node is entered in. `feedbacks`: for a join, why each failed branch failed
   * (given on every fresh entry of a join, empty when none failed; a rework keeps the last ones).
   */
  private enter(
    slug: string,
    rework: boolean,
    feedback?: Feedback,
    fork?: ForkRef,
    feedbacks?: Feedback[],
  ) {
    const node = this.node(slug);
    const run = this.run(slug);
    if (this.s.active.some((v) => v.node === slug)) {
      // One attempt of a node at a time is what every reader of the state relies on. The validator
      // keeps the branches of a fork apart, so this is a defect of the pipeline or the state, and the
      // run says so instead of going on with two visits of one node.
      this.end("failed", `node "${slug}" was entered while an attempt of it was still going`);
      return;
    }
    run.attempt += 1;
    if (feedback) run.lastFailure = feedback;
    if (fork) run.fork = fork;
    else delete run.fork;
    if (feedbacks !== undefined) {
      run.lastFailures = feedbacks;
      const first = feedbacks[0];
      if (first) run.lastFailure = first;
      else delete run.lastFailure;
    } else if (!rework) {
      delete run.lastFailures;
    }
    // A new attempt: what the agent declared for the last one is not what this one ends with.
    delete run.declared;
    if (!rework) {
      run.visitId = this.s.nextVisitId++;
      this.s.trail.push(slug);
      // Rounds are counted per visit: a step entered again along an edge starts them over.
      delete run.checkRounds;
      delete run.extraRounds;
      delete run.acceptedChecks;
      delete run.lastFindings;
      // A new visit is new work; a rework or a restart of the step stays with its worker.
      delete run.claim;
    }
    const begin = this.handler(node).begin(node.params, this.render);
    const visit: Visit = {
      node: slug,
      attempt: run.attempt,
      visitId: run.visitId,
      phase:
        begin.needs === "engine" || begin.needs === "session" || begin.needs === "host"
          ? "engine"
          : begin.needs,
      ...(fork === undefined ? {} : { fork }),
      checkIndex: 0,
      restarts: 0,
      startedAt: this.now,
      ...(this.caps.visitSpec ? { spec: this.s.specHash } : {}),
    };
    this.s.active.push(visit);
    run.status = begin.needs === "human" ? "waiting" : rework ? "rework" : "running";
    this.log("node_entered", {
      node: slug,
      attempt: run.attempt,
      visit: run.visitId,
      rework,
      ...this.forkFields(fork),
      ...this.definitionOf(node),
    });

    for (const check of node.checks) {
      const baseline = this.registry.check(check.kind)?.baseline?.(check.params);
      if (baseline === "node" && !rework) {
        this.effects.push({ type: "take_snapshot", key: `visit:${run.visitId}` });
      } else if (baseline === "attempt") {
        this.effects.push({ type: "take_snapshot", key: `attempt:${run.visitId}:${run.attempt}` });
      }
    }

    if (begin.needs === "agent") {
      this.effects.push({
        type: "need_agent",
        node: slug,
        attempt: run.attempt,
        prompt: begin.prompt,
      });
    } else if (begin.needs === "engine" || begin.needs === "host") {
      visit.heartbeatAt = this.now;
      this.effects.push(this.commandEffect(node, visit, false));
    } else if (begin.needs === "session") {
      // No heartbeat: the session outlives every process, so the stale rule never applies to it.
      this.issueSessionStart(visit, node);
    } else {
      this.effects.push({
        type: "await_human",
        node: slug,
        attempt: run.attempt,
        prompt: begin.prompt,
        ...(begin.instructions === undefined ? {} : { instructions: begin.instructions }),
      });
      this.log("gate_waiting", { node: slug, attempt: run.attempt });
    }
  }

  /** What the host is asked to run for an engine step: the request with the full prompt. */
  private sessionRequest(node: NodeSpec, visit: Visit): EngineLaunchRequest {
    const begin = this.handler(node).begin(node.params, this.render);
    if (begin.needs !== "session") {
      throw fail("PIPELINE_INVALID", `node "${node.slug}" is not a step with engine`);
    }
    const instructions = node.checks
      .map((check) => this.registry.check(check.kind)?.instruction?.(check.params))
      .filter((text): text is string => typeof text === "string" && text !== "");
    return {
      ...begin.spec,
      prompt: enginePrompt(
        begin.spec.prompt,
        instructions,
        this.run(visit.node).lastFailure,
        this.run(visit.node).gateComments,
      ),
      ...(node.timeout === undefined ? {} : { timeout: node.timeout }),
    };
  }

  /**
   * Write the run's open record and issue the start of an engine step's session: only the host that
   * starts sessions, only while no record is open, and never for a node a pause names. Anything else
   * leaves the visit waiting; the starting host's next tick sends `engine_start_pending`.
   */
  private issueSessionStart(visit: Visit, node: NodeSpec): boolean {
    if (this.engineSteps?.start !== true) return false;
    if (this.s.engineSession !== undefined) return false;
    if (this.s.pauses.some((p) => p.node === visit.node)) return false;
    const request = this.sessionRequest(node, visit);
    if (new TextEncoder().encode(request.prompt).length > MAX_ENGINE_PROMPT_BYTES) {
      // Before any record: nothing was started, so this is a known failure of the attempt.
      this.finish(visit, node.on_fail, {
        source: "command",
        reason: `the prompt of this engine step is over ${MAX_ENGINE_PROMPT_BYTES / 1024} KiB; nothing was started`,
      });
      return false;
    }
    const name = engineSessionName(this.s.runId, visit.visitId, visit.attempt);
    this.s.engineSession = {
      node: visit.node,
      attempt: visit.attempt,
      visitId: visit.visitId,
      name,
    };
    if (this.engineSteps.owner !== undefined) visit.owner = this.engineSteps.owner;
    this.effects.push({
      type: "run_engine_step",
      node: visit.node,
      attempt: visit.attempt,
      mode: "start",
      name,
      request,
      spec: this.issuedUnder(visit),
    });
    return true;
  }

  /**
   * The outcome of an engine step cannot be proven: the attempt fails with source `session` and its
   * branch pauses (`consecutive`) whatever the limits say; the record stays, so nothing starts again
   * until a person resumes.
   */
  private unknown(visit: Visit, reason: string) {
    const node = this.node(visit.node);
    const run = this.run(visit.node);
    this.s.active = this.s.active.filter((v) => v !== visit);
    this.dropIntervention(visit, "closed");
    run.outcome = node.on_fail;
    run.status = "failed";
    run.consecutiveFailures += 1;
    const text = reason.startsWith(ENGINE_UNKNOWN_PREFIX)
      ? reason
      : `${ENGINE_UNKNOWN_PREFIX}: ${reason}`;
    run.lastFailure = { source: "session", reason: text };
    this.log("node_finished", {
      node: node.slug,
      attempt: visit.attempt,
      outcome: node.on_fail,
      status: run.status,
      ...this.forkFields(visit.fork),
      source: "session",
      reason: text,
    });
    this.pause({
      reason: "consecutive",
      node: node.slug,
      blocked: { from: node.slug, label: node.on_fail, to: node.slug, rework: true },
    });
  }

  /** The open engine session, when it is of this attempt. */
  private recordOf(node: string, attempt: number): EngineSessionRecord | undefined {
    const record = this.s.engineSession;
    return record !== undefined && record.node === node && record.attempt === attempt
      ? record
      : undefined;
  }

  /**
   * `start()` answered: the id goes on the open record. Taken whatever the run's status (a cancel may
   * have come in between), since the id is what a person needs to find the session.
   */
  private sessionStarted(event: Extract<RunEvent, { type: "engine_session_started" }>) {
    const record = this.recordOf(event.node, event.attempt);
    if (record === undefined || record.name !== event.name) {
      throw fail(
        "NODE_NOT_RUNNING",
        `the run has no open engine session ${event.name} of "${event.node}" #${event.attempt}`,
      );
    }
    if (record.id === event.id) throw new Repeat();
    if (record.id !== undefined) {
      throw fail(
        "STATE_MODIFIED_EXTERNALLY",
        `the engine session ${event.name} is recorded as ${record.id}, not ${event.id}`,
      );
    }
    record.id = event.id;
    this.log("engine_session_started", {
      node: event.node,
      attempt: event.attempt,
      name: event.name,
      session_id: event.id,
      launch: event.launch,
    });
  }

  /**
   * What finished work ends with. A command has no outcome of its own (`passed` or `on_fail`). Work on
   * the code host names one of the node's labels; a label the node does not have, or one that disagrees
   * with `passed`, fails the attempt (fail closed), and so does a pass on a node whose usual success label
   * is not `passed` that names none.
   */
  private workOutcome(
    node: NodeSpec,
    event: Extract<RunEvent, { type: "work_finished" }>,
  ): { passed: boolean; label?: string; reason?: string } {
    const labels = labelsOf(this.registry, node) ?? this.handler(node).labels(node);
    if (event.outcome === undefined) {
      if (event.passed && labels.success[0] !== "passed") {
        return {
          passed: false,
          reason: `the host answered without an outcome; "${node.slug}" ends with one of: ${labels.success.join(", ")}`,
        };
      }
      return { passed: event.passed };
    }
    const success = labels.success.includes(event.outcome);
    const failure = labels.failure.includes(event.outcome);
    if (!success && !failure) {
      return {
        passed: false,
        reason: `the host answered "${event.outcome}", which is not an outcome of "${node.slug}"`,
      };
    }
    if (success !== event.passed) {
      return {
        passed: false,
        reason: `the host answered "${event.outcome}" but said the work ${event.passed ? "passed" : "failed"}`,
      };
    }
    return { passed: success, label: event.outcome };
  }

  private commandEffect(node: NodeSpec, visit: Visit, restart: boolean): Effect {
    const begin = this.handler(node).begin(node.params, this.render);
    if (begin.needs === "host") {
      const params = { ...begin.params };
      if (begin.approvalOf !== undefined) {
        // The gate's latest approval, read when the work is issued: an approval given after it is not
        // what this attempt merges.
        const head = this.s.nodes[begin.approvalOf]?.approvedHead;
        if (head !== undefined) params.approved_head = head;
      }
      const effect: RunHostEffect = {
        type: "run_host",
        node: node.slug,
        attempt: visit.attempt,
        op: begin.op,
        params,
        restart,
        spec: this.issuedUnder(visit),
      };
      if (node.timeout !== undefined) effect.timeout = node.timeout;
      return effect;
    }
    if (begin.needs !== "engine")
      throw fail("PIPELINE_INVALID", `node "${node.slug}" has no engine work`);
    const effect: Effect = {
      type: "run_command",
      node: node.slug,
      attempt: visit.attempt,
      command: begin.command,
      expect: begin.expect,
      restart,
    };
    effect.spec = this.issuedUnder(visit);
    // The tree a command runs on is taken before it; the tree it leaves only when no check of the node takes one
    // next, or it fails (then the phase ends with it).
    effect.tree = { after: !this.takesTree(node, 0) };
    if (node.timeout !== undefined) effect.timeout = node.timeout;
    return effect;
  }

  // checks

  private afterWork(visit: Visit) {
    const run = this.run(visit.node);
    run.status = "running";
    visit.phase = "checks";
    visit.checkIndex = 0;
    this.emitCheck(visit, false);
  }

  private emitCheck(visit: Visit, restart: boolean) {
    const node = this.node(visit.node);
    const check = node.checks[visit.checkIndex];
    if (!check) {
      this.finish(visit, visit.declared ?? "passed", undefined);
      return;
    }
    const rounds = roundsOf(this.registry, check);
    const checkId =
      checkIdOf(node, visit.checkIndex) ?? `${node.slug}/${check.kind}#${visit.checkIndex + 1}`;
    // A person took this check on themselves in this visit (accepted when its rounds ran out, or overridden): it is
    // not run again, unless its definition changed since (D-20); then the override is void and the check runs.
    const run = this.run(node.slug);
    const accepted = acceptedChecksOf(run).find((a) => a.check_id === checkId);
    if (accepted !== undefined) {
      const hash = this.fingerprint?.(stableJson(check.params));
      if (
        accepted.params_hash === undefined ||
        hash === undefined ||
        accepted.params_hash === hash
      ) {
        if (accepted.overridden === true) {
          this.log("check_passed_over", {
            node: node.slug,
            attempt: visit.attempt,
            index: visit.checkIndex,
            check_id: checkId,
            overridden: true,
          });
        } else {
          this.log("check_round", {
            node: node.slug,
            attempt: visit.attempt,
            check_id: checkId,
            round: run.checkRounds?.[checkId] ?? 0,
            accepted_by_person: true,
          });
        }
        visit.checkIndex += 1;
        this.emitCheck(visit, false);
        return;
      }
      run.acceptedChecks = acceptedChecksOf(run).filter((a) => a.check_id !== checkId);
      if (run.acceptedChecks.length === 0) delete run.acceptedChecks;
      this.log("override_void", {
        node: node.slug,
        attempt: visit.attempt,
        check_id: checkId,
        params_hash: accepted.params_hash,
      });
    }
    let round: number | undefined;
    if (rounds !== undefined) {
      const done = run.checkRounds?.[checkId] ?? 0;
      // The author stopped the rounds for this hand-in, and `agent_completed` already refused it before
      // `min_rounds` or without a reply to every finding: the check is left out, and the journal says so.
      if (visit.recheck === false && done >= rounds.min && rounds.authorCanStop && done > 0) {
        // Its findings were answered with the stop: they are not asked for again at a later stop.
        if (run.lastFindings !== undefined) {
          const { [checkId]: _answered, ...rest } = run.lastFindings;
          if (Object.keys(rest).length === 0) delete run.lastFindings;
          else run.lastFindings = rest;
        }
        this.log("check_round", {
          node: node.slug,
          attempt: visit.attempt,
          check_id: checkId,
          round: done,
          stopped_by_author: true,
        });
        visit.checkIndex += 1;
        this.emitCheck(visit, false);
        return;
      }
      round = done + 1;
    }
    const params = renderDeep(check.params, renderContextOf(this.s));
    const kind = this.registry.check(check.kind)?.baseline?.(params);
    const baseline =
      kind === "run"
        ? "run"
        : kind === "node"
          ? `visit:${visit.visitId}`
          : kind === "attempt"
            ? `attempt:${visit.visitId}:${visit.attempt}`
            : undefined;
    visit.heartbeatAt = this.now;
    const effect: Effect = {
      type: "run_check",
      node: node.slug,
      attempt: visit.attempt,
      index: visit.checkIndex,
      kind: check.kind,
      params,
      restart,
      spec: this.issuedUnder(visit),
    };
    if (baseline !== undefined) effect.baseline = baseline;
    if (round !== undefined) effect.round = round;
    if (boundToOf(this.registry, check.kind) === "tree") {
      // The tree it leaves is taken too when the next check takes none: it may be the tree the phase ends on.
      effect.tree = { after: !this.takesTree(node, visit.checkIndex + 1) };
    }
    this.effects.push(effect);
  }

  /**
   * Whether the check at `index` surely runs and takes the tree before it. A check with rounds may be left out
   * (the person accepted it, or the author stopped the rounds), so the one before it does not count on it: else a
   * check that wrote files would end the phase on the tree it ran on, and look outdated by its own write.
   */
  private takesTree(node: NodeSpec, index: number): boolean {
    const check = node.checks[index];
    if (check === undefined) return false;
    if (boundToOf(this.registry, check.kind) !== "tree") return false;
    return roundsOf(this.registry, check) === undefined;
  }

  /** Keep the trees a result carries on its visit: the first one of the phase, and the latest known. */
  private noteTrees(
    visit: Visit,
    event: { tree?: string | null; treeAfter?: string | null },
    check: boolean,
  ): void {
    if (event.tree === undefined && event.treeAfter === undefined) return;
    const before = event.tree === undefined ? undefined : treeOrNull(event.tree);
    const after = event.treeAfter === undefined ? undefined : treeOrNull(event.treeAfter);
    const trees = visit.trees ?? { last: null };
    if (check && trees.first === undefined && before !== undefined) trees.first = before;
    trees.last = after ?? before ?? trees.last;
    visit.trees = trees;
  }

  /**
   * The checks phase of a visit ended (it passed, or a result failed it): its tree is the one a result is judged
   * outdated against (TASK-S8RK, D-13), and a phase that left another tree than its first check ran on wrote files.
   * Only a visit whose results carried a tree says so.
   */
  private settleChecks(visit: Visit): void {
    const trees = visit.trees;
    if (trees === undefined) return;
    delete visit.trees;
    const wrote =
      typeof trees.first === "string" &&
      typeof trees.last === "string" &&
      trees.first !== trees.last;
    this.log("checks_settled", {
      node: visit.node,
      attempt: visit.attempt,
      tree: trees.last,
      ...(wrote ? { wrote_files: true } : {}),
    });
  }

  // outcomes and routing

  private finish(visit: Visit, label: string, failure: Feedback | undefined) {
    this.settleChecks(visit);
    const node = this.node(visit.node);
    const run = this.run(visit.node);
    this.s.active = this.s.active.filter((v) => v !== visit);
    this.dropIntervention(visit, "closed");
    run.outcome = label;
    delete visit.heartbeatAt;
    // The comments of a gate were for the attempt that has just ended.
    delete run.gateComments;
    if (failure === undefined) {
      run.status = "passed";
      run.consecutiveFailures = 0;
      delete run.lastFailure;
      delete run.declared;
    } else {
      run.status = "failed";
      if (this.handler(node).automaticFailures) run.consecutiveFailures += 1;
      run.lastFailure = failure;
    }
    this.log("node_finished", {
      node: node.slug,
      attempt: visit.attempt,
      outcome: label,
      status: run.status,
      ...this.forkFields(visit.fork),
      ...(failure ? { source: failure.source, reason: failure.reason } : {}),
    });
    this.route(node, label, failure !== undefined);
  }

  /** The steps an approval of the gate leads into, as `route` takes them. */
  private approvedTargets(gate: string): string[] {
    const matching = this.spec.edges.filter((e) => e.from === gate && e.when === "approved");
    const edges = this.spec.firstDuplicateEdgeWins ? matching.slice(0, 1) : matching;
    return [...new Set(edges.map((e) => e.to))];
  }

  private route(node: NodeSpec, finished: string, failure: boolean) {
    const run = this.run(node.slug);
    const fork = run.fork;
    const own = failure ? run.lastFailure : undefined;
    // Only a declared outcome that passed its checks runs the failed branches again; a failure label
    // of that name (a pipeline written before it was refused) is routed like any other failure.
    if (node.join !== undefined && finished === RESTART_FAILED && !failure) {
      this.restartFailed(node);
      return;
    }
    // A label with no edge of its own may go where another goes (`ci`: `no_ci` where `all_passed` goes).
    const label = routeLabel(this.registry, node, finished, (l) =>
      this.spec.edges.some((e) => e.from === node.slug && e.when === l),
    );
    const matching = this.spec.edges.filter((e) => e.from === node.slug && e.when === label);
    // A snapshot written before forks took the first of two equal edges: that is the route, not a fork.
    const edges = this.spec.firstDuplicateEdgeWins ? matching.slice(0, 1) : matching;
    if (edges.length >= 2) {
      this.fork(
        node,
        label,
        edges.map((e) => e.to),
        own,
      );
      return;
    }
    const edge = edges[0];
    if (edge) {
      if (fork && this.forkState(fork).join === edge.to) {
        this.arrive(fork, node.slug, label, own);
        return;
      }
      this.proceed({
        from: node.slug,
        label,
        to: edge.to,
        rework: false,
        ...(own ? { feedback: { ...own, from: node.slug } } : {}),
        ...(fork ? { fork } : {}),
      });
      return;
    }
    if (!failure) {
      if (fork) {
        // The validator does not let a branch end anywhere but at the join; said here all the same.
        this.die(fork, node.slug, label, {
          source: "pipeline",
          reason: `node "${node.slug}" finished with "${label}" and its branch has no way on`,
        });
      } else if (this.s.active.length === 0 && this.s.pauses.length === 0) {
        this.end("completed");
      }
      return;
    }
    if (this.handler(node).requiresRoutes) {
      const reason = `node "${node.slug}" failed with "${label}" and nothing handles that`;
      if (fork) this.die(fork, node.slug, label, own ?? { source: "pipeline", reason });
      else this.end("failed", reason);
      return;
    }
    this.proceed({
      from: node.slug,
      label,
      to: node.slug,
      rework: true,
      ...(fork ? { fork } : {}),
    });
  }

  /** Take a route unless a limit forbids the next attempt; then the branch (or the run) pauses. */
  private proceed(route: BlockedRoute) {
    const fromRun = this.run(route.from);
    const pauseFields = route.fork === undefined ? {} : { fork: route.fork };
    // A step marked to be skipped goes first: it does not start, and a stop mark then stops after it.
    if (this.skipMarked(route)) return;
    if (this.s.stopAfterStep !== undefined) {
      // Marked to stop after the step: the route is kept, whole (a held-back fork with its heads),
      // and taken by `resume`.
      this.pause({ reason: "stop", node: route.from, blocked: route, ...pauseFields });
      return;
    }
    if (route.heads !== undefined) {
      // A fork held back before it fired: it fires now, once, into every head.
      this.fork(this.node(route.from), route.label, route.heads, fromRun.lastFailure);
      return;
    }
    // A route into a join comes from arrivals that are settled; a branch that failed too often in a
    // row paused itself before it arrived, or arrived by a failure label the join is told about. Its
    // `from` is not looked up: a change may have removed that branch node meanwhile.
    if (route.join === undefined) {
      const from = this.node(route.from);
      if (
        fromRun.status === "failed" &&
        this.handler(from).automaticFailures &&
        fromRun.consecutiveFailures >= from.max_consecutive_failures
      ) {
        this.pause({ reason: "consecutive", node: route.from, blocked: route, ...pauseFields });
        return;
      }
    }
    const to = this.nodes.get(route.to);
    if (to === undefined) {
      // The pipeline the run is on lost the node (a change accepted on a state that still named
      // it). A route is taken on a check path, where a refusal would stall the branch for good, so
      // the branch dies with the missing node named, and the run ends by the dead-branch rule.
      const reason = `node "${route.to}" is no longer in the pipeline`;
      if (route.fork) this.die(route.fork, route.from, route.label, { source: "pipeline", reason });
      else this.end("failed", reason);
      return;
    }
    const toRun = this.run(route.to);
    if (toRun.attempt + 1 > to.max_attempts + toRun.extraAttempts) {
      this.pause({ reason: "total", node: route.to, blocked: route, ...pauseFields });
      return;
    }
    if (route.join !== undefined) {
      // Said only when the join is really entered: a route held back at the join's attempt limit
      // enters it later, by `resume` or a change, and is counted then.
      const fork = this.forkState({ id: route.join, branch: route.to });
      fork.joined += 1;
      this.log("join_reached", {
        fork: fork.id,
        join: fork.join,
        failed: fork.branches.filter((branch) => fork.arrived[branch]?.failure !== undefined),
        ...(route.feedbacks === undefined || route.feedbacks.length === 0
          ? {}
          : { feedbacks: route.feedbacks }),
      });
    }
    this.enter(route.to, route.rework, route.feedback, route.fork, route.feedbacks);
  }

  private pause(pause: Pause, extra: Record<string, unknown> = {}) {
    this.s.pauses.push(pause);
    this.log("run_paused", {
      reason: pause.reason,
      node: pause.node,
      ...this.forkFields(pause.fork),
      ...extra,
    });
  }

  /**
   * A tool of the plugin that owns the step met an environment only the person can fix (`ENV_*`): the run waits for
   * them, the step's attempt not spent. A tool of another plugin never pauses the run, nor a view's call.
   */
  private pluginEnvPause(event: Extract<RunEvent, { type: "plugin_env_pause" }>) {
    const visit = this.s.active.find((v) => v.node === event.node);
    const node = this.spec.nodes.find((n) => n.slug === event.node);
    if (
      this.ended ||
      visit === undefined ||
      visit.attempt !== event.attempt ||
      node === undefined ||
      typeof event.plugin !== "string" ||
      !node.kind.startsWith(`${event.plugin}.`) ||
      this.s.pauses.some((p) => p.reason === "environment" && p.node === event.node)
    ) {
      throw new Repeat();
    }
    if (!this.envPause(visit, event.env)) throw new Repeat();
  }

  /** Pause the run for the person on an error of the environment; false when `env` is not one the journal keeps. */
  private envPause(visit: Visit, env: CheckEnv | undefined): boolean {
    const field = envField(env);
    const kept = field.env as { code: string; plugin: string } | undefined;
    if (kept === undefined) return false;
    if (this.s.pauses.some((p) => p.reason === "environment" && p.node === visit.node)) return true;
    this.pause(
      {
        reason: "environment",
        node: visit.node,
        ...(visit.fork === undefined ? {} : { fork: visit.fork }),
        env: { code: kept.code, plugin: kept.plugin },
      },
      field,
    );
    return true;
  }

  /** Drop the pause a change or a resume takes care of, and say which it was. */
  private takePause(matches: (pause: Pause) => boolean): Pause | undefined {
    const index = this.s.pauses.findIndex(matches);
    if (index < 0) return undefined;
    const [pause] = this.s.pauses.splice(index, 1);
    return pause;
  }

  // forks

  private fork(node: NodeSpec, label: string, heads: string[], own: Feedback | undefined) {
    const join = this.joinOf(heads);
    if (join === undefined) {
      this.end(
        "failed",
        `node "${node.slug}" has several edges for "${label}" but no \`join: all\` node where the branches meet`,
      );
      return;
    }
    const fromRun = this.run(node.slug);
    const [first] = heads;
    if (first !== undefined && this.s.stopAfterStep !== undefined) {
      // Marked to stop after the step: the fork is held back before it fires, once for all heads.
      this.pause({
        reason: "stop",
        node: node.slug,
        blocked: {
          from: node.slug,
          label,
          to: first,
          rework: false,
          ...(own ? { feedback: { ...own, from: node.slug } } : {}),
          heads,
        },
      });
      return;
    }
    if (
      first !== undefined &&
      fromRun.status === "failed" &&
      this.handler(node).automaticFailures &&
      fromRun.consecutiveFailures >= node.max_consecutive_failures
    ) {
      // Judged once for the fork, not once per head: one pause, and the resume or the repair that
      // lifts it enters every head under one instance. Each head's own attempt limit stays its own.
      this.pause({
        reason: "consecutive",
        node: node.slug,
        blocked: {
          from: node.slug,
          label,
          to: first,
          rework: false,
          ...(own ? { feedback: { ...own, from: node.slug } } : {}),
          heads,
        },
      });
      return;
    }
    const forks = this.s.forks ?? {};
    this.s.forks = forks;
    const id = `f${Object.keys(forks).length + 1}`;
    const fork: ForkState = {
      id,
      from: node.slug,
      label,
      join,
      branches: heads,
      arrived: {},
      joined: 0,
    };
    forks[id] = fork;
    this.log("fork_started", { fork: id, node: node.slug, label, branches: heads, join });
    for (const head of heads) {
      const ref: ForkRef = { id, branch: head };
      if (head === join) {
        // A branch with no step of its own: it has arrived as soon as the fork starts.
        this.arrive(ref, node.slug, label, own);
      } else {
        this.proceed({
          from: node.slug,
          label,
          to: head,
          rework: false,
          ...(own ? { feedback: { ...own, from: node.slug } } : {}),
          fork: ref,
        });
      }
      if (this.ended) return;
    }
  }

  /** A branch settled at a node with an edge to the join. */
  private arrive(ref: ForkRef, node: string, label: string, failure: Feedback | undefined) {
    const fork = this.forkState(ref);
    this.log("branch_settled", {
      fork: fork.id,
      branch: ref.branch,
      node,
      label,
      failed: failure !== undefined,
      ...(failure ? { source: failure.source, reason: failure.reason } : {}),
    });
    fork.arrived[ref.branch] = {
      node,
      label,
      ...(failure ? { failure: { ...failure, from: node } } : {}),
      seq: this.s.seq,
    };
    this.tryJoin(fork);
  }

  /** A branch stopped with nothing to handle its failure: it is settled, but the join cannot start. */
  private die(ref: ForkRef, node: string, label: string, failure: Feedback) {
    const fork = this.forkState(ref);
    this.log("branch_settled", {
      fork: fork.id,
      branch: ref.branch,
      node,
      label,
      failed: true,
      dead: true,
      source: failure.source,
      reason: failure.reason,
    });
    fork.arrived[ref.branch] = {
      node,
      label,
      failure: { ...failure, from: node },
      dead: true,
      seq: this.s.seq,
    };
  }

  /**
   * The arrival that came last, by the order of the arrivals (`seq`); arrivals without one (a state
   * written before it was recorded) tie, and the later branch in branch order wins.
   */
  private lastArrival(fork: ForkState): Arrival {
    let last: Arrival | undefined;
    for (const branch of fork.branches) {
      const arrival = fork.arrived[branch];
      if (arrival && (last === undefined || (arrival.seq ?? 0) >= (last.seq ?? 0))) last = arrival;
    }
    return last as Arrival;
  }

  /** Enter the join once every branch has arrived and none is dead. */
  private tryJoin(fork: ForkState) {
    const arrivals = fork.branches.map((branch) => fork.arrived[branch]);
    if (arrivals.some((a) => a === undefined || a.dead)) return;
    const failed = fork.branches.filter((branch) => fork.arrived[branch]?.failure !== undefined);
    const feedbacks = failed.map((branch) => fork.arrived[branch]?.failure as Feedback);
    const last = this.lastArrival(fork);
    this.proceed({
      from: last.node,
      label: last.label,
      to: fork.join,
      rework: false,
      feedbacks,
      join: fork.id,
    });
  }

  /** The join finished with `restart_failed`: its failed branches start again, and it waits for them. */
  private restartFailed(node: NodeSpec) {
    const fork = this.forkOfJoin(node.slug);
    const branches = this.restartable(fork);
    if (!fork || branches.length === 0) {
      // The completion was checked for this; here nothing can be refused, so the run says what happened.
      this.end(
        "failed",
        `node "${node.slug}" finished with "${RESTART_FAILED}" but no branch of its fork had failed`,
      );
      return;
    }
    for (const branch of branches) {
      const arrival = fork.arrived[branch] as Arrival;
      delete fork.arrived[branch];
      this.proceed({
        from: node.slug,
        label: RESTART_FAILED,
        to: branch,
        rework: false,
        ...(arrival.failure ? { feedback: arrival.failure } : {}),
        fork: { id: fork.id, branch },
      });
      if (this.ended) return;
    }
  }

  /** The dead branches of every fork, each with why, in branch order. */
  private deadBranches(): { branch: string; arrival: Arrival }[] {
    return Object.values(this.s.forks ?? {}).flatMap((fork) =>
      fork.branches.flatMap((branch) => {
        const arrival = fork.arrived[branch];
        return arrival?.dead ? [{ branch, arrival }] : [];
      }),
    );
  }

  /**
   * After every event: the status follows what can move, and a run left with nothing to do because a
   * branch died ends `failed` with every dead branch named. Nothing else ends a run here.
   */
  settle() {
    if (this.ended) return;
    // A `restarts` pause is lifted by issuing its suspended work again; one whose work is gone (a state
    // written before late results of suspended work were refused) has nothing to resume and would
    // hold the run for good.
    this.s.pauses = this.s.pauses.filter(
      (p) =>
        (p.reason !== "restarts" && p.reason !== "check_broken") ||
        this.s.active.some((v) => v.suspended && v.node === p.node),
    );
    // A step set aside at a stop mark that its agent handed in after all is no longer set aside: its
    // checks run, and its route is held like any other while the mark stands.
    for (const visit of this.s.active) if (visit.phase !== "agent") delete visit.stopped;
    this.s.pauses = this.s.pauses.filter(
      (p) =>
        p.reason !== "stop" ||
        p.blocked !== undefined ||
        this.s.active.some((v) => v.stopped === true && v.node === p.node),
    );
    const { active, pauses } = this.s;
    if (active.length === 0 && pauses.length === 0) {
      const dead = this.deadBranches();
      if (dead.length > 0) {
        this.end(
          "failed",
          dead
            .map(({ branch, arrival }) => {
              const failure = arrival.failure;
              return `branch "${branch}" failed at "${arrival.node}" (${failure?.source ?? "unknown"}): ${failure?.reason ?? arrival.label}`;
            })
            .join("; "),
        );
        return;
      }
      // Nothing is left to move and nothing waits: the run ends here, not `paused` with nothing to
      // resume. A branch that never arrived has nothing to bring it to its join.
      const stranded = Object.values(this.s.forks ?? {}).flatMap((fork) =>
        fork.branches.filter((branch) => fork.arrived[branch] === undefined),
      );
      if (stranded.length > 0) {
        this.end(
          "failed",
          stranded
            .map((branch) => `branch "${branch}" stopped with nothing running and nothing paused`)
            .join("; "),
        );
      } else {
        this.end("completed");
      }
      return;
    }
    const movable = active.some((v) =>
      v.phase === "agent"
        ? v.stopped !== true
        : v.phase === "human" || v.phase === "question" || !v.suspended,
    );
    this.s.status = movable ? "running" : "paused";
  }

  private end(
    status: "completed" | "failed" | "canceled",
    reason?: string,
    byAgent?: AgentDecision,
    source?: Decider,
  ) {
    this.s.status = status;
    this.s.finishedAt = this.now;
    if (this.s.agentLog !== undefined) {
      this.s.agentLog.endedInStep = this.s.active
        .filter((visit) => visit.phase === "agent")
        .map((visit) => `${visit.node}:${visit.attempt}`);
    }
    for (const visit of this.s.active) this.dropIntervention(visit, status);
    this.s.active = [];
    this.s.pauses = [];
    // A worker's hold means nothing once the run is over; a cancel drops it so that no worker reads
    // its step as still held.
    if (status === "canceled") {
      for (const run of Object.values(this.s.nodes)) delete run.claim;
    }
    this.log("run_finished", {
      status,
      ...(reason === undefined ? {} : { reason }),
      ...decidedBy(byAgent, this.caps.executorRole),
      ...(byAgent === undefined ? sourceMark(source, this.caps) : {}),
      ...(this.facts.head === undefined ? {} : { head: this.facts.head }),
      ...(this.facts.commits === undefined ? {} : { commits: this.facts.commits }),
      ...(this.facts.commitsTruncated === true ? { commits_truncated: true } : {}),
      ...(this.facts.repos === undefined
        ? {}
        : {
            repos: Object.fromEntries(
              Object.entries(this.facts.repos).map(([name, repo]) => [
                name,
                {
                  ...(repo.head === undefined ? {} : { head: repo.head }),
                  ...(repo.commits === undefined ? {} : { commits: repo.commits }),
                  ...(repo.commitsTruncated === true ? { commits_truncated: true } : {}),
                },
              ]),
            ),
          }),
    });
  }

  // events

  apply(event: RunEvent) {
    // Who decided is the host's word, kept as it is: one this build cannot read is refused, never written.
    if (
      event.type !== "pipeline_accepted" &&
      "source" in event &&
      event.source !== undefined &&
      !isDecider(event.source)
    ) {
      throw fail(
        "INVALID_ARGUMENTS",
        `who decided is not understood (a way of ${DECIDED_VIA.join(", ")}, and an id of at most ${MAX_DECIDER_ID} characters on one line)`,
      );
    }
    if (event.type === "start") return this.start(event);
    if (event.type === "acknowledge") {
      this.log("manual_edit", { note: event.note ?? null, ...sourceMark(event.source, this.caps) });
      return;
    }
    if (event.type === "changes_recorded") {
      this.log("changes_recorded", {
        ...changesField(event.changes),
        ...(typeof event.changesError === "string"
          ? { changes_error: event.changesError.slice(0, MAX_CHANGES_ERROR) }
          : {}),
      });
      return;
    }
    if (event.type === "task_note") {
      this.log("task_link", {
        what: event.what,
        task: event.task,
        ...(event.note === undefined ? {} : { note: event.note }),
        ...(event.restarting === true ? { restarting: true } : {}),
        ...(event.prs === undefined ? {} : { prs: event.prs }),
      });
      return;
    }
    if (event.type === "task_linked") return this.taskLinked(event);
    if (event.type === "feedback") {
      if (event.node !== undefined) this.node(event.node);
      // A note is about the pipeline as it was when it was written, and the pipeline may change
      // under a run, so it says which version and, when only one step is going, which step.
      const only = this.s.active.length === 1 ? this.s.active[0]?.node : undefined;
      if (event.check !== undefined)
        this.checkOfNote(event.check, event.category, event.node ?? only);
      this.log("feedback_reported", {
        node: event.node ?? only ?? null,
        attempt: event.attempt ?? null,
        category: event.category,
        message: event.message,
        suggestion: event.suggestion ?? null,
        ...(event.check === undefined ? {} : { check: event.check }),
        spec: this.s.specHash,
      });
      return;
    }
    if (event.type === "change_proposed") {
      if (event.withdrawn === true && event.byPerson === true) this.changeDecided();
      // Only the first few are kept, like refused calls: a proposal is one file that is replaced, but
      // every one of them is a line in the journal.
      const so_far = this.s.proposals ?? 0;
      if (so_far >= MAX_LOGGED_PROPOSALS && event.byPerson !== true) throw new Repeat();
      this.s.proposals = so_far + 1;
      this.log("pipeline_change_proposed", {
        hash: event.hash,
        summary: event.summary,
        from: this.s.specHash,
        ...(event.withdrawn === true ? { withdrawn: true } : {}),
        ...(event.withdrawn === true && event.byPerson === true ? { by_person: true } : {}),
      });
      return;
    }
    if (event.type === "report_accepted") {
      this.node(event.node);
      this.log("report_accepted", {
        node: event.node,
        attempt: event.attempt,
        completeness: event.completeness,
        rows: event.rows,
      });
      return;
    }
    if (event.type === "attachment_written") return this.attachmentWritten(event);
    if (event.type === "call_refused") {
      // Only the first few are kept: an agent that keeps making refused calls must not be able to
      // grow the journal without end.
      const so_far = this.s.refusals ?? 0;
      if (so_far >= MAX_LOGGED_REFUSALS) throw new Repeat();
      this.s.refusals = so_far + 1;
      this.log("call_refused", {
        about: event.about.slice(0, 40),
        node: event.node?.slice(0, 100) ?? null,
        attempt: event.attempt ?? null,
        code: event.code.slice(0, 40),
        message: event.message.slice(0, 300),
      });
      return;
    }
    if (event.type === "step_served") return this.stepServed(event);
    if (event.type === "served_write_failed") return this.servedWriteFailed(event);
    if (event.type === "step_claimed") return this.claim(event);
    if (event.type === "agent_log_saved") return this.agentLogSaved(event);
    if (event.type === "agent_log_failed") return this.agentLogFailed(event);
    if (event.type === "agent_session_named") return this.agentSessionNamed(event);
    if (event.type === "worker_note") return this.workerNote(event);
    if (event.type === "agent_stopped") return this.agentStopped(event);
    if (event.type === "manager_command") return this.managerCommand(event);
    if (event.type === "plugin_step_prepared") return this.pluginStepPrepared(event);
    if (event.type === "plugin_call") return this.pluginCall(event);
    if (event.type === "plugin_check") return this.pluginCheck(event);
    if (event.type === "plugin_status") return this.pluginStatus(event);
    if (event.type === "plugin_env_pause") return this.pluginEnvPause(event);
    if (event.type === "plugin_facts") return this.pluginFacts(event);
    if (event.type === "check_progress") return this.checkProgress(event);
    if (event.type === "repo_added") return this.repoAdded(event);
    if (event.type === "repo_requested") return this.repoRequested(event);
    if (event.type === "usage_recorded") return this.usageRecorded(event);
    if (event.type === "usage_failed") return this.usageFailed(event);
    if (event.type === "tool_calls_recorded") return this.toolCallsRecorded(event);
    if (event.type === "tool_calls_failed") return this.toolCallsFailed(event);
    if (event.type === "cancel") {
      if (this.s.status === "running" || this.s.status === "paused") {
        const reason = event.reason?.trim() ? event.reason.slice(0, MAX_CANCEL_REASON) : undefined;
        this.end("canceled", reason, event.byAgent, event.source);
      } else throw new Repeat();
      return;
    }
    if (event.type === "resume") {
      return this.resume(event.node, event.engineSession === "cleared", event.source);
    }
    if (event.type === "stop_after_step") return this.markStop(event);
    if (event.type === "intervene") return this.intervene(event);
    if (event.type === "intervention_end") return this.endIntervention(event);
    if (event.type === "override_check") return this.override(event);
    if (event.type === "skip") return this.skip(event);
    if (event.type === "skip_mark") return this.markSkip(event);
    if (event.type === "skip_clear") return this.clearSkipMark(event.node, "person", event.source);
    if (event.type === "gate_turn_started") return this.gateTurnStarted(event);
    if (event.type === "gate_turn") return this.gateTurn(event);
    if (event.type === "rerun_requested") return this.rerunRequested(event);
    if (event.type === "rerun_finished") return this.rerunFinished(event);
    if (event.type === "engine_session_started") return this.sessionStarted(event);
    if (event.type === "engine_start_abandoned") {
      const record = this.recordOf(event.node, event.attempt);
      if (record === undefined || record.name !== event.name || record.id !== undefined) {
        throw new Repeat();
      }
      delete this.s.engineSession;
      return;
    }
    if (event.type === "run_migrated") return this.migrated(event);
    if (event.type === "pipeline_accepted") return this.acceptPipeline(event);
    if (event.type === "tick" || event.type === "heartbeat") {
      if (this.s.status !== "running") throw new Repeat();
    } else if (
      this.s.status !== "running" &&
      // A step set aside at a stop mark can still be handed in by the agent that was working it.
      !(
        event.type === "agent_completed" &&
        this.s.active.some((v) => v.node === event.node && v.stopped === true)
      )
    ) {
      // A late result of suspended work is the same repeat whether a sibling keeps the run going
      // or the run is paused: only `resume` issues that work again.
      if (
        (event.type === "work_finished" || event.type === "check_finished") &&
        this.s.active.some(
          (v) => v.node === event.node && v.attempt === event.attempt && v.suspended === true,
        )
      ) {
        throw new Repeat();
      }
      // The engine closed the step on its own checks (a pull request current and green) while its agent was still in
      // its turn, and that closed the run: the agent's own hand-in that follows is the same repeat as in a run that
      // goes on, not an error, so long as it asks for the ending the step got. A run canceled or failed since says so.
      if (
        event.type === "agent_completed" &&
        this.s.status === "completed" &&
        this.passedAlready(event)
      ) {
        throw new Repeat();
      }
      throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    }

    switch (event.type) {
      case "agent_completed": {
        let visit: Visit;
        try {
          visit = this.visitFor(event.node, event.attempt, ["agent"]);
        } catch (error) {
          // The step was already completed. Doing it again is a repeat, but not when it asks for a
          // different ending: the agent would think it had changed how the step ended.
          if (error instanceof Repeat && event.outcome !== undefined) {
            const standing = this.s.active.find((v) => v.node === event.node);
            const label = standing ? (standing.declared ?? "passed") : this.run(event.node).outcome;
            if (label !== null && event.outcome !== label) {
              throw fail(
                "NODE_NOT_RUNNING",
                `node "${event.node}" was already completed with "${label}"; it cannot now end with "${event.outcome}"`,
              );
            }
          }
          // The step was started again under its worker (a change was accepted, a check was rerun,
          // the branch was resumed): the claim is still the worker's, and the new attempt is one
          // call away.
          if (
            error instanceof KodelError &&
            error.code === "ATTEMPT_MISMATCH" &&
            event.claimToken !== undefined &&
            liveClaim(this.s.nodes[event.node], this.now)?.tokenHash === event.claimToken
          ) {
            throw fail(
              "ATTEMPT_MISMATCH",
              `${error.message}; the step was restarted; call pipeline_take_step with your token to continue`,
            );
          }
          throw error;
        }
        if (visit.intervention !== undefined) {
          throw fail(
            "INTERVENTION_OPEN",
            `a person is intervening in step "${event.node}"; the step is handed in only after they end it. Call pipeline_next_step for what they ask`,
          );
        }
        this.claimCrossed(event);
        if (event.unreported === true && (visit.unreported ?? 0) < MAX_UNREPORTED_HAND_INS) {
          // The step stays open, and the count is written: a decision that refuses would write nothing.
          visit.unreported = (visit.unreported ?? 0) + 1;
          this.log("call_refused", {
            about: "complete_step",
            node: event.node,
            attempt: event.attempt,
            code: "MISSING_REQUIRED_RESULT",
            message: UNREPORTED_HAND_IN,
          });
          return;
        }
        const node = this.node(event.node);
        if (event.outcome !== undefined && event.outcome !== "passed") {
          const others = (
            labelsOf(this.registry, node) ?? this.handler(node).labels(node)
          ).success.slice(1);
          if (!others.includes(event.outcome)) {
            throw fail(
              "UNKNOWN_OUTCOME",
              others.length === 0
                ? `node "${node.slug}" has no outcome "${event.outcome}" (it only finishes the usual way)`
                : `node "${node.slug}" has no outcome "${event.outcome}" (it may finish with: ${others.join(", ")})`,
            );
          }
          // The reserved outcome is a claim like any other, checked here where a refusal reaches the
          // agent; once the checks have passed, `route` can only act on it.
          if (event.outcome === RESTART_FAILED) {
            const fork = this.forkOfJoin(node.slug);
            if (this.restartable(fork).length === 0) {
              const rejected = fork?.branches.some(
                (b) => fork.arrived[b]?.failure?.source === "human",
              );
              throw fail(
                "INVALID_ARGUMENTS",
                `node "${node.slug}" cannot finish with "${RESTART_FAILED}": no branch of its fork failed${
                  rejected
                    ? " (a branch a person sent back is not run again by the agent; the person decides at its gate or with kodel resume)"
                    : ""
                }`,
              );
            }
          }
          visit.declared = event.outcome;
          // Kept on the node so a recheck after a failed check ends with it; a format that never
          // kept it (format 1) goes on deciding as its engine did.
          if (this.caps.keepsDeclaredAfterFailedCheck) {
            this.run(event.node).declared = event.outcome;
          }
        } else {
          delete this.run(event.node).declared;
        }
        const replies = this.repliesOf(node, event);
        if (event.recheck === false && this.authorStops(node).size > 0) visit.recheck = false;
        else delete visit.recheck;
        delete visit.answered;
        this.log("agent_completed", {
          node: event.node,
          attempt: event.attempt,
          outcome: visit.declared ?? "passed",
          summary: event.summary ?? null,
          ...(event.executor === undefined ? {} : { executor: event.executor }),
          ...(event.engineVersion === undefined || event.engineVersion === this.s.engineVersion
            ? {}
            : { engine_version: event.engineVersion }),
          ...(event.head === undefined ? {} : { head: event.head }),
          // The host made these and checked them; once more here, and a bad value is left out, never a
          // reason to refuse the hand-in (a patch is a record, not a verdict).
          ...changesField(event.changes),
          ...(typeof event.changesError === "string"
            ? { changes_error: event.changesError.slice(0, MAX_CHANGES_ERROR) }
            : {}),
          ...(isTreeId(event.tree) ? { tree: event.tree } : {}),
          ...(typeof event.changesNote === "string"
            ? { changes_note: event.changesNote.slice(0, MAX_CHANGES_ERROR) }
            : {}),
          ...(Array.isArray(event.workerModels)
            ? { worker_models: cleanWorkerModels(event.workerModels) }
            : {}),
          ...(event.recheck === undefined ? {} : { recheck: event.recheck }),
          ...(replies.length === 0 ? {} : { replies }),
        });
        // A new hand-in: the trees of an earlier checks phase of this visit are not this one's.
        delete visit.trees;
        this.afterWork(visit);
        return;
      }
      case "question_asked":
        this.questionAsked(event);
        return;
      case "question_answered":
        this.questionAnswered(event);
        return;
      case "work_finished": {
        if (this.staleResult(event)) throw new Repeat();
        const visit = this.visitFor(event.node, event.attempt, ["engine"]);
        // Work suspended after too many restarts waits for `resume`, which issues it again; a late
        // result of the run given up on is a repeat, as it was when a suspension paused the whole run.
        if (visit.suspended) throw new Repeat();
        const node = this.node(event.node);
        const session = this.isSession(visit);
        if (session) {
          // The record is of this attempt, or the result is of work nobody issued now.
          if (this.recordOf(event.node, event.attempt) === undefined) throw new Repeat();
          delete this.s.engineSession;
        }
        const reason = session ? neutralizeReason(event.reason) : event.reason;
        const outcome = this.workOutcome(node, event);
        this.log("command_finished", {
          node: event.node,
          attempt: event.attempt,
          passed: outcome.passed,
          ...(event.exit === undefined ? {} : { exit: event.exit }),
          ...(event.duration_ms === undefined ? {} : { duration_ms: event.duration_ms }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.output_error === undefined ? {} : { output_error: event.output_error }),
          ...(outcome.label === undefined ? {} : { outcome: outcome.label }),
          ...(event.result === undefined ? {} : { result: event.result }),
          ...(outcome.passed ? {} : { reason: outcome.reason ?? reason }),
          ...treeFields(event),
        });
        this.noteTrees(visit, event, false);
        if (outcome.passed) {
          // Like an agent's declared outcome: the checks still decide, and a pass ends with this label.
          if (outcome.label !== undefined) {
            visit.declared = outcome.label;
            if (this.caps.keepsDeclaredAfterFailedCheck)
              this.run(event.node).declared = outcome.label;
          }
          this.afterWork(visit);
        } else {
          this.finish(visit, outcome.label ?? node.on_fail, {
            source: "command",
            reason: outcome.reason ?? reason,
          });
        }
        return;
      }
      case "work_unknown": {
        const visit = this.visitFor(event.node, event.attempt, ["engine"]);
        if (!this.isSession(visit) || this.recordOf(event.node, event.attempt) === undefined) {
          throw new Repeat();
        }
        this.unknown(visit, event.reason);
        return;
      }
      case "engine_start_pending": {
        if (this.engineSteps?.start !== true) throw new Repeat();
        const visit = this.visitFor(event.node, event.attempt, ["engine"]);
        if (!this.isSession(visit) || this.s.engineSession !== undefined) throw new Repeat();
        const before = this.journal.length;
        if (
          !this.issueSessionStart(visit, this.node(event.node)) &&
          this.journal.length === before
        ) {
          throw new Repeat();
        }
        return;
      }
      case "engine_session_joined": {
        const visit = this.visitFor(event.node, event.attempt, ["engine"]);
        const record = this.recordOf(event.node, event.attempt);
        if (!this.isSession(visit) || record === undefined) throw new Repeat();
        if (visit.owner !== event.owner) {
          visit.takeovers = (visit.takeovers ?? 0) + 1;
          if (visit.takeovers > MAX_TAKEOVERS) {
            this.unknown(
              visit,
              `the waiting for session ${record.id ?? record.name} was taken over more than ${MAX_TAKEOVERS} times`,
            );
            return;
          }
          visit.owner = event.owner;
        }
        this.effects.push({
          type: "run_engine_step",
          node: visit.node,
          attempt: visit.attempt,
          mode: "join",
          name: record.name,
          request: this.sessionRequest(this.node(visit.node), visit),
          spec: visit.spec ?? this.s.specHash,
        });
        return;
      }
      case "check_finished": {
        if (this.staleResult(event)) throw new Repeat();
        const visit = this.visitFor(event.node, event.attempt, ["checks"]);
        if (visit.suspended || event.index !== visit.checkIndex) throw new Repeat();
        const check = this.node(event.node).checks[event.index];
        if (!check) throw new Repeat();
        const checkId = checkIdOf(this.node(event.node), event.index);
        // The declared params, not the rendered ones: the hash follows the condition, not the run.
        const paramsHash = this.fingerprint?.(stableJson(check.params));
        this.log("check_finished", {
          node: event.node,
          attempt: event.attempt,
          index: event.index,
          kind: check.kind,
          ...(checkId === undefined ? {} : { check_id: checkId }),
          ...(paramsHash === undefined ? {} : { params_hash: paramsHash }),
          passed: event.passed,
          ...(event.exit === undefined ? {} : { exit: event.exit }),
          ...(event.duration_ms === undefined ? {} : { duration_ms: event.duration_ms }),
          ...(event.command === undefined ? {} : { command: event.command }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.output_error === undefined ? {} : { output_error: event.output_error }),
          ...this.reviewerUsage(event),
          ...(event.passed ? {} : { reason: event.reason }),
          ...envField(event.env),
          ...treeFields(event),
          ...this.attachmentField(check.kind, event.attachment),
        });
        this.noteTrees(visit, event, true);
        // A plugin's check broke on its environment (`ENV_*`): not the author's to fix and no round. The run waits for
        // the person, the check held where it is; their resume runs it again (TASK-RDET part 6).
        if (event.broken === true && event.env !== undefined) {
          visit.suspended = true;
          if (this.envPause(visit, event.env)) return;
          visit.suspended = false;
        }
        const rounds = roundsOf(this.registry, check);
        if (rounds !== undefined) {
          this.roundFinished(
            visit,
            event,
            rounds,
            checkId ?? `${event.node}/${check.kind}#${event.index + 1}`,
          );
          return;
        }
        if (event.passed) {
          visit.checkIndex += 1;
          this.emitCheck(visit, false);
        } else {
          // No report is not a finding: the step does its own work again, and nothing goes back to the author.
          this.finish(visit, event.unreported === true ? DEFAULT_ON_FAIL : check.on_fail, {
            source: `check:${check.kind}`,
            reason: event.reason,
            ...(checkId === undefined ? {} : { check_id: checkId }),
          });
        }
        return;
      }
      case "human_decided": {
        const visit = this.gateVisit(event);
        // AC-5: what a re-run finds is part of what the gate is decided on.
        if (visit.rerun !== undefined) {
          throw fail(
            "GATE_RERUN_RUNNING",
            `checks run again at "${event.node}"; decide when they are done`,
          );
        }
        const approved = event.decision === "approved";
        if (event.head !== undefined && !COMMIT_HEAD.test(event.head)) {
          throw fail(
            "INVALID_ARGUMENTS",
            "the head of a gate decision is a commit: 40 lowercase hexadecimal digits (64 for a workspace of several repositories)",
          );
        }
        const outdated =
          event.outdated === undefined ? undefined : cleanOutdatedMarks(event.outdated);
        if (event.outdated !== undefined && outdated === undefined) {
          throw fail(
            "INVALID_ARGUMENTS",
            "the outdated results of a gate decision are not a list of results",
          );
        }
        // D-21: an agent the project lets decide never approves past results that are outdated or cannot be judged.
        if (
          approved &&
          event.byAgent !== undefined &&
          ((outdated?.total ?? 0) > 0 || event.freshness === "unknown")
        ) {
          throw fail(
            "GATE_OUTDATED",
            "results of this run are outdated or could not be judged since the files changed; only the person approves past them",
          );
        }
        const carried =
          approved && event.comments === "carry" && event.carried !== undefined
            ? event.carried
            : undefined;
        const to = carried === undefined ? [] : this.approvedTargets(event.node);
        this.log("gate_decided", {
          node: event.node,
          attempt: visit.attempt,
          decision: event.decision,
          reason: event.reason ?? null,
          ...(approved && event.comments !== undefined
            ? {
                comments: {
                  count: event.commentCount ?? 0,
                  choice: event.comments === "carry" ? "carried" : "dropped",
                  ...(carried === undefined ? {} : { to }),
                },
              }
            : {}),
          ...decidedBy(event.byAgent, this.caps.executorRole),
          ...(event.byAgent === undefined ? sourceMark(event.source, this.caps) : {}),
          ...(event.head === undefined ? {} : { head: event.head }),
          ...(isTreeId(event.tree) ? { tree: event.tree } : {}),
          ...(outdated === undefined || outdated.total === 0
            ? {}
            : {
                outdated: outdated.marks,
                ...(outdated.total > outdated.marks.length
                  ? { outdated_total: outdated.total }
                  : {}),
              }),
          ...(event.freshness === undefined ? {} : { freshness: event.freshness }),
        });
        // The latest decision is the one a merge stands on: an approval that named no commit, and a
        // rejection, leave it none.
        const gate = this.run(event.node);
        if (approved && event.head !== undefined) gate.approvedHead = event.head;
        else delete gate.approvedHead;
        // Put on the steps before they are entered: the approval enters them right below.
        if (carried !== undefined) {
          for (const slug of to) {
            const next = this.s.nodes[slug];
            if (next)
              next.gateComments = [
                ...(next.gateComments ?? []),
                { from: event.node, csv: carried },
              ];
          }
        }
        this.finish(
          visit,
          approved ? "approved" : "rejected",
          approved
            ? undefined
            : { source: "human", reason: event.reason ?? "rejected without a reason" },
        );
        return;
      }
      case "heartbeat": {
        const visit = this.s.active.find(
          (v) => v.node === event.node && v.attempt === event.attempt,
        );
        if (
          !visit ||
          visit.suspended ||
          (visit.phase !== "engine" &&
            visit.phase !== "checks" &&
            !(visit.phase === "human" && visit.rerun !== undefined)) ||
          this.isSession(visit)
        ) {
          throw new Repeat();
        }
        // Only the process that owns the work may say it is alive. One that stalled, was replaced
        // and woke up again must not take the work back, or its later exit would look like the
        // death of work another process is running.
        if (event.owner !== undefined && visit.owner !== undefined && visit.owner !== event.owner) {
          throw new Repeat();
        }
        visit.heartbeatAt = this.now;
        if (event.owner !== undefined) visit.owner = event.owner;
        return;
      }
      case "tick": {
        const dead = new Set(event.deadOwners ?? []);
        for (const visit of [...this.s.active]) {
          if (event.nodes !== undefined && !event.nodes.includes(visit.node)) continue;
          if (visit.phase === "human" && visit.rerun !== undefined) {
            const gone = visit.owner !== undefined && dead.has(visit.owner);
            const stale =
              visit.heartbeatAt === undefined || this.now - visit.heartbeatAt >= this.staleMs;
            if (!gone && !stale) continue;
            if (event.endReruns?.includes(visit.node)) this.endRerun(visit);
            else this.restartRerun(visit, gone);
            continue;
          }
          const engineWork = visit.phase === "engine" || visit.phase === "checks";
          if (!engineWork || visit.suspended || visit.heartbeatAt === undefined) continue;
          // A session outlives its process: it is joined, never restarted (`engine_session_joined`).
          if (this.isSession(visit)) continue;
          const gone = visit.owner !== undefined && dead.has(visit.owner);
          if (gone || this.now - visit.heartbeatAt >= this.staleMs) this.restart(visit, gone);
        }
        return;
      }
    }
  }

  private start(event: Extract<RunEvent, { type: "start" }>) {
    // A caller's mistake is refused; a format that cannot hold the field leaves it out, as it does the role.
    const origin = event.origin === undefined ? undefined : normalizeOrigin(event.origin);
    if (event.origin !== undefined && origin === undefined) {
      throw fail("INVALID_ARGUMENTS", "the origin of the run is not one this engine knows");
    }
    for (const node of this.spec.nodes) {
      this.s.nodes[node.slug] = {
        slug: node.slug,
        status: "pending",
        outcome: null,
        attempt: 0,
        consecutiveFailures: 0,
        extraAttempts: 0,
        visitId: 0,
      };
    }
    if (event.history?.prompts.enabled === true) this.s.served = {};
    if (event.history?.agent_log?.enabled === true) {
      this.s.agentLog = {
        nodes: this.spec.nodes.map((node) => node.slug),
        sessions: {},
        ticks: 0,
        steps: 0,
        bytes: 0,
        cut: 0,
        failed: [],
      };
    }
    if (event.history?.usage?.enabled === true) this.s.usage = newUsageState();
    if (event.history?.tool_calls?.enabled === true) this.s.toolCalls = newToolCallsState();
    this.log("run_started", {
      run: event.runId,
      ...(this.s.project === undefined ? {} : { project: this.s.project }),
      task: event.task,
      slug: event.slug ?? runSlug(undefined, event.task),
      spec: event.specHash,
      ...(event.workdir === undefined ? {} : { workdir: event.workdir }),
      ...(event.branch === undefined ? {} : { branch: event.branch }),
      ...(event.pipelineFile === undefined ? {} : { pipelineFile: event.pipelineFile }),
      ...(event.taskKey === undefined ? {} : { task_key: event.taskKey }),
      ...(event.history === undefined ? {} : { history: event.history }),
      ...(event.engine === undefined ? {} : { engine: event.engine }),
      ...(event.executor === undefined ? {} : { executor: event.executor }),
      ...(origin === undefined || !this.caps.origin ? {} : { origin }),
      ...(event.baseCommit === undefined ? {} : { base_commit: event.baseCommit }),
      ...(event.baseBranch === undefined ? {} : { base_branch: event.baseBranch }),
      ...(typeof event.workdirNote === "string" && event.workdirNote !== ""
        ? { workdir_note: event.workdirNote.slice(0, 1_000) }
        : {}),
      ...(event.earlierWork === true && event.baseCommit !== undefined
        ? { earlier_work: true }
        : {}),
      ...(event.earlierMerged === true ? { earlier_merged: true } : {}),
      ...(event.skills === undefined || event.skills.length === 0 ? {} : { skills: event.skills }),
    });
    const needsRunBaseline = this.spec.nodes.some((n) =>
      n.checks.some((c) => this.registry.check(c.kind)?.baseline?.(c.params) === "run"),
    );
    if (needsRunBaseline) this.effects.push({ type: "take_snapshot", key: "run" });
    this.enter(this.spec.entry, false);
  }

  /**
   * Keep a record of what the agent was handed, once per answer and client. Anything that does not
   * hold (the run is not running, the step moved on, a run that does not record prompts, a repeat, a
   * limit) is a quiet no-op: the agent has the answer already and recording must never refuse it.
   */
  private stepServed(event: Extract<RunEvent, { type: "step_served" }>) {
    const served = this.s.served;
    if (served === undefined || this.s.status !== "running") throw new Repeat();
    const visit = this.s.active.find((v) => v.node === event.node);
    if (visit?.attempt !== event.attempt || visit.phase !== "agent") throw new Repeat();
    const so_far = this.s.servedEvents ?? 0;
    if (so_far >= MAX_SERVED_EVENTS) throw new Repeat();
    const id = `${event.node}:${event.attempt}`;
    const keys = served[id] ?? [];
    if (keys.includes(event.key) || keys.length >= MAX_SERVED_PER_ATTEMPT) throw new Repeat();
    served[id] = [...keys, event.key];
    this.s.servedEvents = so_far + 1;
    const n = keys.length + 1;
    this.log("step_served", {
      node: event.node,
      attempt: event.attempt,
      n,
      // A node slug is lowercase letters, digits and dashes (`pipeline.ts`), so it is a safe file name.
      ref: `served/${event.node}-${event.attempt}-${n}.json`,
      prompt_hash: event.promptHash,
      ...(event.executor === undefined ? {} : { executor: event.executor }),
      ...(event.skills === undefined || event.skills.length === 0
        ? {}
        : { skills: event.skills.slice(0, 64) }),
    });
  }

  /**
   * A worker takes a step. The hold is on the node and keyed by the token's hash, so the worker
   * that holds it may renew it and go on after a restart of the step, and another worker meets a
   * live claim as a quiet no-op (the host reads the holder from the state). A lapsed claim is free.
   */
  private claim(event: Extract<RunEvent, { type: "step_claimed" }>) {
    if (this.s.status !== "running") throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    // A format without claims holds no worker's hold: the answer is "no step to take", which is
    // what a caller already handles (`none`), not a refusal that offers an upgrade it does not need.
    if (!this.caps.claims) throw new Repeat();
    const open = this.s.active.filter((v) => v.phase === "agent");
    const held = open.filter((v) => liveClaim(this.s.nodes[v.node], this.now) !== undefined);
    // Judged against the requested step's own claim: a worker holding two steps renews either.
    const own = held.find(
      (v) =>
        liveClaim(this.s.nodes[v.node], this.now)?.tokenHash === event.token &&
        (event.node === undefined || v.node === event.node),
    );
    // The cap `pipeline_next_step` hands steps out under caps the steps in flight: a take meets it
    // whether it names a step or asks for the next free one, so a worker that knows a slug cannot
    // get past it; only the holder of a step renews it under the cap.
    if (own === undefined && event.maxParallel !== undefined && held.length >= event.maxParallel) {
      throw new Repeat();
    }
    // A run marked to stop hands out no step: the holder of a claim renews it and hands it in, even after it
    // lapsed (nobody else took it), and nobody else takes one, neither a step the mark set aside nor one
    // whose claim lapsed since.
    if (
      this.s.stopAfterStep !== undefined &&
      own === undefined &&
      (event.node === undefined || this.s.nodes[event.node]?.claim?.tokenHash !== event.token)
    ) {
      throw new Repeat();
    }
    const slug =
      event.node ?? own?.node ?? open.find((v) => !held.includes(v) && v.stopped !== true)?.node;
    if (slug === undefined) throw new Repeat();
    const visit = this.visitFor(slug, undefined, ["agent"]);
    if (visit.stopped === true) throw new Repeat();
    const run = this.run(slug);
    const live = liveClaim(run, this.now);
    if (live !== undefined && live.tokenHash !== event.token) throw new Repeat();
    const ttl = Math.max(1_000, Math.trunc(event.ttlMs) || DEFAULT_CLAIM_TTL_S * 1000);
    run.claim = {
      tokenHash: event.token,
      at: this.now,
      until: this.now + ttl,
      by: markOf(event.token),
    };
    this.claimed = { node: slug, renewed: live !== undefined };
    const events = this.s.claimEvents ?? { claimed: 0, conflicts: 0 };
    this.s.claimEvents = events;
    if (events.claimed >= MAX_LOGGED_CLAIMS) return;
    events.claimed += 1;
    this.log("step_claimed", {
      node: slug,
      attempt: visit.attempt,
      by: run.claim.by,
      ttl_s: Math.round(ttl / 1000),
      ...(live === undefined ? {} : { renewed: true }),
      ...this.forkFields(visit.fork),
    });
  }

  /**
   * A completion that does not carry the token of the live claim on its step is accepted all the
   * same (the checks decide, not the claim) and journaled, so a run worked by two workers at once
   * can be read afterwards. The claim is released: the step is handed in.
   */
  private claimCrossed(
    event: { node: string; attempt?: number; claimToken?: string },
    keep = false,
  ) {
    const run = this.run(event.node);
    const live = liveClaim(run, this.now);
    if (live !== undefined && live.tokenHash !== event.claimToken) {
      const events = this.s.claimEvents ?? { claimed: 0, conflicts: 0 };
      this.s.claimEvents = events;
      if (events.conflicts < MAX_LOGGED_CLAIMS) {
        events.conflicts += 1;
        this.log("step_claim_conflict", {
          node: event.node,
          attempt: event.attempt,
          holder: live.by,
          // Whether the completion named a token at all; whose it was is not recorded.
          token_given: event.claimToken !== undefined,
        });
      }
    }
    if (!keep) delete run.claim;
  }

  /**
   * Journal a version of an attachment. Taken only for an open agent step at its current attempt, in a
   * format that has the event; a refusal reaches the agent, since its file was not kept. The shape is
   * checked again here (the host made it), so a record that would not read back is never written.
   */
  private attachmentWritten(event: Extract<RunEvent, { type: "attachment_written" }>) {
    if (!this.caps.attachments) throw cannotHoldError(this.s.v, "an attachment", this.s.runId);
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    this.node(event.node);
    const visit = this.s.active.find((v) => v.node === event.node);
    if (!visit) throw fail("NODE_NOT_RUNNING", `node "${event.node}" is not running`);
    if (visit.attempt !== event.attempt) {
      throw fail(
        "ATTEMPT_MISMATCH",
        `node "${event.node}" is on attempt ${visit.attempt}, not ${event.attempt}`,
      );
    }
    if (visit.phase !== "agent" || visit.suspended === true) {
      throw fail(
        "NODE_NOT_RUNNING",
        `node "${event.node}" is not an open agent step (it is in the ${visit.phase} phase): an attachment is written while the agent works a step`,
      );
    }
    const live = liveClaim(this.run(event.node), this.now);
    const claim: AttachmentClaim =
      live === undefined ? "none" : live.tokenHash === event.claimToken ? "matched" : "foreign";
    const data = {
      node: event.node,
      attempt: event.attempt,
      name: event.name,
      version: event.version,
      ref: event.ref,
      type: event.fileType,
      bytes: event.bytes,
      ...(event.lines === undefined ? {} : { lines: event.lines }),
      sha256: event.sha256,
      scanned: event.scanned,
      ...(event.redacted === true ? { redacted: true } : {}),
      claim,
      ...this.forkFields(visit.fork),
    };
    const probe = {
      v: this.s.v,
      id: derivedRecordId(this.s.runId, 0),
      epoch: this.s.epoch,
      seq: 0,
      ts: this.now,
      event: "attachment_written",
      ...data,
    };
    if (attachmentRecordOf(probe) === undefined) {
      throw fail("INVALID_ARGUMENTS", "the record of the attachment does not hold");
    }
    this.log("attachment_written", data);
  }

  private servedWriteFailed(event: Extract<RunEvent, { type: "served_write_failed" }>) {
    if (this.s.served === undefined || this.s.status !== "running") throw new Repeat();
    const so_far = this.s.servedEvents ?? 0;
    if (so_far >= MAX_SERVED_EVENTS) throw new Repeat();
    this.s.servedEvents = so_far + 1;
    this.log("served_write_failed", {
      node: event.node.slice(0, 100),
      attempt: event.attempt,
      n: event.n,
      message: event.message.slice(0, 200),
    });
  }

  /**
   * Keep the account of a copy of the agent's log. Like `stepServed`, anything that does not hold (the run is not
   * running, a run that does not copy, a limit, a copy that does not continue the stored stream) is a quiet no-op: the
   * copy is display data and must never refuse or fail a step. The stream must continue where the journal says it
   * ends, and the events must be newer than the last ones stored: that is what keeps two writers from storing an
   * event twice or over each other.
   */
  private agentLogSaved(event: Extract<RunEvent, { type: "agent_log_saved" }>) {
    const log = this.s.agentLog;
    if (log === undefined || this.s.status !== "running") throw new Repeat();
    const whole = (n: number) => Number.isSafeInteger(n) && n >= 0;
    if (
      !SAFE_ID.test(event.session) ||
      !(event.parent === undefined || SAFE_ID.test(event.parent)) ||
      !HEX64.test(event.tail_hash) ||
      !HEX64.test(event.last_key) ||
      ![event.first_seq, event.last_seq, event.stream_from, event.stream_to, event.entries].every(
        whole,
      ) ||
      event.first_seq < 1 ||
      event.last_seq < event.first_seq ||
      event.stream_to < event.stream_from
    ) {
      throw new Repeat();
    }
    if (event.why === "tick") {
      if (log.ticks >= MAX_AGENT_LOG_TICKS) throw new Repeat();
    } else if (log.steps >= MAX_AGENT_LOG_STEPS) {
      throw new Repeat();
    }
    const stored = log.sessions[event.session];
    if (event.stream_from !== (stored?.length ?? 0)) throw new Repeat();
    if (event.first_seq <= (stored?.last_seq ?? 0)) throw new Repeat();
    if (event.why === "tick") log.ticks += 1;
    else log.steps += 1;
    log.sessions[event.session] = {
      last_seq: event.last_seq,
      length: event.stream_to,
      tail_hash: event.tail_hash,
      last_key: event.last_key,
      entries: (stored?.entries ?? 0) + event.entries,
    };
    log.bytes += event.stream_to - event.stream_from;
    log.cut += event.cut ?? 0;
    const visit = `${event.node}:${event.attempt}`;
    const counted = log.visits ?? {};
    if (visit in counted || Object.keys(counted).length < MAX_AGENT_LOG_VISITS) {
      counted[visit] = (counted[visit] ?? 0) + (event.stream_to - event.stream_from);
      log.visits = counted;
    }
    this.log("agent_log_saved", {
      why: event.why,
      session: event.session,
      ...(event.parent === undefined ? {} : { parent: event.parent }),
      node: event.node.slice(0, 100),
      attempt: event.attempt,
      first_seq: event.first_seq,
      last_seq: event.last_seq,
      stream_from: event.stream_from,
      stream_to: event.stream_to,
      tail_hash: event.tail_hash,
      last_key: event.last_key,
      entries: event.entries,
      ...(event.cut === undefined || event.cut === 0 ? {} : { cut: event.cut }),
    });
  }

  /**
   * Journal the new name of a session of the agent. Display data like the copy of the agent's log, so
   * anything that does not hold is a quiet no-op, and so is a format that has no place for the event
   * (a refusal from the codec would offer the agent an upgrade it does not need). The same name is not
   * journaled twice: the state keeps its hash.
   */
  private agentSessionNamed(event: Extract<RunEvent, { type: "agent_session_named" }>) {
    const log = this.s.agentLog;
    if (log === undefined || this.s.status !== "running" || !this.caps.sessionNames) {
      throw new Repeat();
    }
    if (
      !SAFE_ID.test(event.session) ||
      !HEX64.test(event.name_hash) ||
      cleanSessionName(event.name) !== event.name
    ) {
      throw new Repeat();
    }
    const hashes = log.nameHashes ?? {};
    if (hashes[event.session] === event.name_hash) throw new Repeat();
    hashes[event.session] = event.name_hash;
    log.nameHashes = hashes;
    this.log("agent_session_named", { session: event.session, name: event.name });
  }

  /**
   * Journal that a worker of the run is gone. A fact the host writes, not a request of anyone, so
   * whatever does not hold is a quiet no-op, and so is a format that has no place for it: a refusal
   * would offer an upgrade nobody asked for. Nothing in the state changes.
   */
  private taskLinked(event: Extract<RunEvent, { type: "task_linked" }>) {
    const key = event.task.trim();
    // A key as an adapter resolved it: one word with no control character, never text that runs on.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    if (key === "" || key.length > TASK_LIMITS.key || /[\s\u0000-\u001f\u007f]/.test(key)) {
      throw fail("INVALID_ARGUMENTS", "task_linked needs a task key");
    }
    if (this.s.taskKey === key) throw new Repeat();
    if (this.s.taskKey !== undefined) {
      throw fail(
        "INVALID_ARGUMENTS",
        `run ${this.s.runId} is already tied to task ${this.s.taskKey}; a run belongs to one task`,
      );
    }
    this.s.taskKey = key;
    this.log("task_linked", {
      task: key,
      by: event.by,
      ...(event.by === "person" ? sourceMark(event.source, this.caps) : {}),
    });
  }

  private workerNote(event: Extract<RunEvent, { type: "worker_note" }>) {
    if (this.ended || !this.caps.workerNotes) throw new Repeat();
    const name = (value: unknown) => typeof value === "string" && WORKER_NAME.test(value);
    if (
      event.what !== "gone" ||
      !name(event.worker) ||
      (event.id !== undefined && !name(event.id)) ||
      !WORKER_GONE_REASONS.includes(event.reason) ||
      (event.exit_code !== undefined && !Number.isSafeInteger(event.exit_code)) ||
      (event.at !== undefined &&
        (!Number.isSafeInteger(event.at) || event.at < 0 || event.at > this.now))
    ) {
      throw new Repeat();
    }
    this.log("worker_note", {
      what: "gone",
      worker: event.worker,
      ...(event.id === undefined ? {} : { session_id: event.id }),
      reason: event.reason,
      ...(event.exit_code === undefined ? {} : { exit_code: event.exit_code }),
      ...(event.at === undefined ? {} : { at: event.at }),
    });
  }

  /**
   * Journal that an agent stopped the run's agent. Whatever does not hold is a quiet no-op (a run that
   * ended, a format with no place for the event): the stop itself is not this event's to refuse.
   */
  private agentStopped(event: Extract<RunEvent, { type: "agent_stopped" }>) {
    if (this.ended || !this.caps.agentStops) throw new Repeat();
    if (event.instruction !== undefined && typeof event.instruction !== "string") {
      throw new Repeat();
    }
    const words = event.instruction?.slice(0, STOP_INSTRUCTION_MAX);
    this.log("agent_stopped", {
      by: "agent",
      via: "manager",
      ...(words === undefined || words === "" ? {} : { agent_instruction: words }),
    });
  }

  /**
   * Journal that a manager ran a command in the run's worktree. Like `agent_stopped`, whatever does not hold is a
   * quiet no-op (a run that ended, a format with no place for it, a malformed event): the command has already run.
   */
  private managerCommand(event: Extract<RunEvent, { type: "manager_command" }>) {
    if (this.ended || !this.caps.managerCommands) throw new Repeat();
    if (
      (event.kind !== "named" && event.kind !== "exec") ||
      typeof event.command !== "string" ||
      !Number.isInteger(event.exit) ||
      typeof event.timed_out !== "boolean" ||
      !Number.isFinite(event.duration_ms) ||
      (event.name !== undefined && typeof event.name !== "string")
    ) {
      throw new Repeat();
    }
    this.log("manager_command", {
      by: "agent",
      via: "manager",
      kind: event.kind,
      ...(event.name === undefined ? {} : { name: event.name.slice(0, 64) }),
      command: event.command.slice(0, MANAGER_COMMAND_MAX),
      exit: event.exit,
      ...(event.timed_out ? { timed_out: true } : {}),
      duration_ms: Math.max(0, Math.trunc(event.duration_ms)),
    });
  }

  /**
   * Journal what a plugin's step was given for an attempt of a visit that is open. The host writes it once per attempt
   * (it reads the journal under the run's lock first); were there two, the first is what the attempt runs on. A
   * malformed event or a run that ended is a no-op.
   */
  private pluginStepPrepared(event: Extract<RunEvent, { type: "plugin_step_prepared" }>) {
    if (
      this.ended ||
      typeof event.node !== "string" ||
      !Number.isInteger(event.attempt) ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      (event.prompt !== undefined && typeof event.prompt !== "string") ||
      (event.error !== undefined && typeof event.error !== "string") ||
      (event.error === undefined && (event.prompt === undefined || event.checks === undefined)) ||
      (event.checks !== undefined &&
        (!Array.isArray(event.checks) ||
          event.checks.length > 32 ||
          (JSON.stringify(event.checks) ?? "").length > PLUGIN_CHECKS_MAX))
    ) {
      throw new Repeat();
    }
    const visit = this.s.active.find((v) => v.node === event.node && v.attempt === event.attempt);
    if (visit === undefined) throw new Repeat();
    const checks = (event.checks ?? []).flatMap((c) =>
      typeof c?.kind === "string" && isPlainRecord(c.params)
        ? [
            {
              kind: c.kind.slice(0, 128),
              params: c.params,
              ...(Number.isInteger(c.max_rounds) ? { max_rounds: c.max_rounds } : {}),
              ...(Number.isInteger(c.timeout_s) ? { timeout_s: c.timeout_s } : {}),
            },
          ]
        : [],
    );
    this.log("plugin_step_prepared", {
      node: event.node,
      attempt: event.attempt,
      plugin: event.plugin,
      ...(event.error === undefined
        ? { prompt: (event.prompt as string).slice(0, PLUGIN_PROMPT_MAX), checks }
        : { error: event.error.slice(0, PLUGIN_TEXT_MAX) }),
      ...(event.ignored === undefined || event.ignored.length === 0
        ? {}
        : {
            ignored: event.ignored
              .filter((k) => typeof k === "string")
              .slice(0, 32)
              .map((k) => k.slice(0, 64)),
          }),
    });
  }

  /** Journal one call of a plugin on a step of the run; a run that ended or a malformed event is a no-op. */
  private pluginCall(event: Extract<RunEvent, { type: "plugin_call" }>) {
    if (
      this.ended ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      !["tool", "check", "hook"].includes(event.call) ||
      typeof event.name !== "string" ||
      typeof event.ok !== "boolean" ||
      !Array.isArray(event.methods) ||
      typeof event.wrote !== "boolean" ||
      typeof event.pushed !== "boolean" ||
      typeof event.action !== "boolean" ||
      !Number.isFinite(event.duration_ms) ||
      (event.node !== undefined && typeof event.node !== "string") ||
      (event.attempt !== undefined && !Number.isInteger(event.attempt))
    ) {
      throw new Repeat();
    }
    this.log("plugin_call", {
      ...(event.node === undefined ? {} : { node: event.node }),
      ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
      plugin: event.plugin,
      call: event.call,
      name: event.name.slice(0, 128),
      ok: event.ok,
      ...(event.code === undefined ? {} : { code: String(event.code).slice(0, 64) }),
      duration_ms: Math.max(0, Math.trunc(event.duration_ms)),
      methods: event.methods
        .filter((m) => typeof m === "string" && /^[A-Z]{1,16}$/.test(m))
        .slice(0, 16),
      ...(event.wrote ? { wrote: true } : {}),
      ...(event.pushed ? { pushed: true } : {}),
      action: event.action,
      ...(event.read_only_broken === true ? { read_only_broken: true } : {}),
      ...(event.call === "tool" &&
      event.result !== undefined &&
      fitsIn(event.result, PLUGIN_RESULT_MAX)
        ? { result: event.result }
        : {}),
      ...(event.call === "tool" ? displayOf(event.display, event.plugin) : {}),
    });
  }

  /** Journal what a check of a plugin answered; a run that ended or a malformed event is a no-op. */
  private pluginCheck(event: Extract<RunEvent, { type: "plugin_check" }>) {
    if (
      this.ended ||
      typeof event.node !== "string" ||
      !Number.isInteger(event.attempt) ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      typeof event.kind !== "string" ||
      typeof event.passed !== "boolean"
    ) {
      throw new Repeat();
    }
    const bounded = (value: unknown) => {
      try {
        const text = JSON.stringify(value);
        return text !== undefined && text.length <= PLUGIN_FACTS_MAX ? value : undefined;
      } catch {
        return undefined;
      }
    };
    const facts = event.facts === undefined ? undefined : bounded(event.facts);
    const details = event.details === undefined ? undefined : bounded(event.details);
    this.log("plugin_check", {
      node: event.node,
      attempt: event.attempt,
      plugin: event.plugin,
      kind: event.kind.slice(0, 128),
      passed: event.passed,
      ...(typeof event.error === "string" ? { error: event.error.slice(0, PLUGIN_TEXT_MAX) } : {}),
      ...(typeof event.reason === "string"
        ? { reason: event.reason.slice(0, PLUGIN_TEXT_MAX) }
        : {}),
      ...(facts === undefined ? {} : { facts }),
      ...(details === undefined ? {} : { details }),
      ...(event.ignored === undefined || event.ignored.length === 0
        ? {}
        : {
            ignored: event.ignored
              .filter((k) => typeof k === "string")
              .slice(0, 32)
              .map((k) => k.slice(0, 64)),
          }),
      ...(Number.isInteger(event.round) ? { round: event.round } : {}),
      ...richField("summary", event.summary, event.plugin),
    });
  }

  /** Journal a status a plugin set; a run that ended, a step not open or a malformed event is a no-op. */
  private pluginStatus(event: Extract<RunEvent, { type: "plugin_status" }>) {
    const status = readRich(event.status, event.plugin);
    if (
      this.ended ||
      typeof event.node !== "string" ||
      !Number.isInteger(event.attempt) ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      (event.of !== "step" && event.of !== "run") ||
      status === undefined ||
      // Only while the step is open: a status after the step finished would rewrite what the person saw.
      this.s.nodes[event.node]?.attempt !== event.attempt
    ) {
      throw new Repeat();
    }
    this.log("step_status", {
      node: event.node,
      attempt: event.attempt,
      plugin: event.plugin,
      ...(event.of === "run" ? { of: "run" } : {}),
      ...(status.tree === undefined ? {} : { tree: status.tree }),
      text: status.text,
    });
  }

  /** Journal facts a plugin set on a step: keys of the form, JSON values of at most 16 KB each. */
  private pluginFacts(event: Extract<RunEvent, { type: "plugin_facts" }>) {
    if (
      this.ended ||
      typeof event.node !== "string" ||
      !Number.isInteger(event.attempt) ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      !["tool", "check", "hook", "sidecar"].includes(event.from) ||
      typeof event.set !== "object" ||
      event.set === null
    ) {
      throw new Repeat();
    }
    const set = factsSet(event.set);
    if (set === undefined) throw new Repeat();
    this.log("step_facts", {
      node: event.node,
      attempt: event.attempt,
      plugin: event.plugin,
      set,
      from: event.from,
      ...(typeof event.call === "string" ? { call: event.call.slice(0, 128) } : {}),
    });
  }

  /** Journal what a check that answered "too early" waits for. */
  private checkProgress(event: Extract<RunEvent, { type: "check_progress" }>) {
    if (
      this.ended ||
      typeof event.node !== "string" ||
      !Number.isInteger(event.attempt) ||
      typeof event.plugin !== "string" ||
      !PLUGIN_NAME.test(event.plugin) ||
      typeof event.check !== "string" ||
      typeof event.params_hash !== "string" ||
      !/^[0-9a-f]{8,64}$/.test(event.params_hash) ||
      !Number.isInteger(event.poll) ||
      event.poll < 1 ||
      typeof event.started_at !== "string"
    ) {
      throw new Repeat();
    }
    const facts = event.facts === undefined ? undefined : factsSet(event.facts);
    this.log("check_progress", {
      node: event.node,
      attempt: event.attempt,
      plugin: event.plugin,
      check: event.check.slice(0, 128),
      params_hash: event.params_hash,
      poll: event.poll,
      started_at: event.started_at.slice(0, 40),
      ...richField("waiting", event.waiting, event.plugin),
      ...(facts === undefined ? {} : { facts }),
    });
  }

  /** Journal a repository the run's agent added to its workspace; a run that ended or a malformed event is a no-op. */
  private repoAdded(event: Extract<RunEvent, { type: "repo_added" }>) {
    if (
      this.ended ||
      typeof event.name !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(event.name) ||
      (event.base_branch !== undefined && !BRANCH_NAME.test(event.base_branch)) ||
      (event.base_commit !== undefined && !/^[0-9a-f]{40,64}$/.test(event.base_commit))
    ) {
      throw new Repeat();
    }
    this.log("repo_added", {
      by: "agent",
      name: event.name,
      ...(event.base_branch === undefined ? {} : { base_branch: event.base_branch }),
      ...(event.base_commit === undefined ? {} : { base_commit: event.base_commit }),
    });
  }

  /** Journal a repository the run's agent asked the person for; a run that ended or a malformed event is a no-op. */
  private repoRequested(event: Extract<RunEvent, { type: "repo_requested" }>) {
    if (
      this.ended ||
      typeof event.name !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(event.name) ||
      typeof event.workspace !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(event.workspace) ||
      (event.base_branch !== undefined && typeof event.base_branch !== "string")
    ) {
      throw new Repeat();
    }
    this.log("repo_requested", {
      by: "agent",
      name: event.name,
      workspace: event.workspace,
      ...(event.base_branch === undefined ? {} : { base_branch: event.base_branch.slice(0, 200) }),
    });
  }

  private agentLogFailed(event: Extract<RunEvent, { type: "agent_log_failed" }>) {
    const log = this.s.agentLog;
    if (log === undefined || this.s.status !== "running") throw new Repeat();
    if (!AGENT_LOG_FAILURES.includes(event.reason) || log.failed.includes(event.reason)) {
      throw new Repeat();
    }
    log.failed.push(event.reason);
    this.log("agent_log_failed", {
      reason: event.reason,
      ...(event.session !== undefined && SAFE_ID.test(event.session)
        ? { session: event.session }
        : {}),
    });
  }

  /**
   * Keep the account of usage. A record with a node is accepted only for the agent step the run is at, so a call that
   * names another node or a future attempt cannot close a record that does not exist; one without a node is use
   * outside every step. Like the copy of the agent's log, anything that does not hold is a quiet no-op: usage is
   * display data and must never refuse or fail a step. A record only adds: the cursor of its session must not go back.
   */
  private usageRecorded(event: Extract<RunEvent, { type: "usage_recorded" }>) {
    const usage = this.s.usage;
    if (usage === undefined || this.s.status !== "running") throw new Repeat();
    const delta = usageDeltaSchema.safeParse(event.delta);
    const cursor = usageCursorSchema.safeParse(event.cursor);
    if (!SAFE_ID.test(event.session) || !delta.success || !cursor.success) throw new Repeat();
    if (usage.events >= MAX_USAGE_EVENTS) throw new Repeat();
    const stored = usage.sessions[event.session];
    if (cursor.data.last_seq < (stored?.last_seq ?? 0)) throw new Repeat();
    let key: string | undefined;
    if (event.node !== undefined || event.attempt !== undefined) {
      const visit = this.s.active.find(
        (v) => v.node === event.node && v.attempt === event.attempt && v.phase === "agent",
      );
      if (visit === undefined) throw new Repeat();
      key = `${visit.node}:${visit.attempt}`;
      // Past the limit a record counts in the run's `unattributed`: the state stays bounded and the sum stays whole.
      if (!(key in usage.attempts) && Object.keys(usage.attempts).length >= MAX_USAGE_ATTEMPTS) {
        key = undefined;
      }
    }
    const totals = key === undefined ? usage.unattributed : (usage.attempts[key] ?? newTotals());
    addDelta(totals, delta.data);
    if (key !== undefined) usage.attempts[key] = totals;
    usage.sessions[event.session] = cursor.data;
    usage.events += 1;
    if (!usage.revisions.includes(delta.data.revision)) usage.revisions.push(delta.data.revision);
    this.log("usage_recorded", {
      session: event.session,
      ...(key === undefined ? {} : { node: event.node, attempt: event.attempt }),
      delta: delta.data,
      cursor: cursor.data,
    });
  }

  private usageFailed(event: Extract<RunEvent, { type: "usage_failed" }>) {
    const usage = this.s.usage;
    if (usage === undefined || this.s.status !== "running") throw new Repeat();
    if (!USAGE_FAILURES.includes(event.reason) || usage.failed.includes(event.reason)) {
      throw new Repeat();
    }
    usage.failed.push(event.reason);
    this.log("usage_failed", {
      reason: event.reason,
      ...(event.session !== undefined && SAFE_ID.test(event.session)
        ? { session: event.session }
        : {}),
    });
  }

  /**
   * Keep the account of tool calls. The record is accepted only for the agent step the run is at; the rows name the attempt
   * each call belongs to, which may be an earlier one (a call is placed by the time it started). A row that names a node the
   * run does not have, or an attempt below 1 or above the node's highest, loses its attempt and is the run's: the check is
   * cheap and weak (the times come from a log the agent can edit), and the report says `unverified`. Like usage, anything
   * that does not hold is a quiet no-op: this is display data and must never refuse or fail a step. Once the rows of a run
   * pass a budget a record keeps its counts only, so the journal that every reader reads whole stays small.
   */
  private toolCallsRecorded(event: Extract<RunEvent, { type: "tool_calls_recorded" }>) {
    const tc = this.s.toolCalls;
    if (tc === undefined || this.s.status !== "running") throw new Repeat();
    const payload = toolCallsPayloadSchema.safeParse(event.calls);
    const cursor = toolCallsCursorSchema.safeParse(event.cursor);
    if (!SAFE_ID.test(event.session) || !payload.success || !cursor.success) throw new Repeat();
    // A session id is a key of a plain object: `__proto__` would set the prototype, not a cursor.
    if (event.session === "__proto__") throw new Repeat();
    if (tc.events >= MAX_TOOL_CALL_EVENTS) throw new Repeat();
    const hasCursor = Object.hasOwn(tc.sessions, event.session);
    if (!hasCursor && Object.keys(tc.sessions).length >= MAX_TOOL_CALL_SESSIONS) throw new Repeat();
    const stored = hasCursor ? tc.sessions[event.session] : undefined;
    if (cursor.data.last_seq < (stored?.last_seq ?? 0)) throw new Repeat();
    const visit = this.s.active.find(
      (v) => v.node === event.node && v.attempt === event.attempt && v.phase === "agent",
    );
    if (visit === undefined) throw new Repeat();

    const known = (node: string | undefined, attempt: number | undefined): boolean => {
      if (node === undefined || attempt === undefined) return false;
      const run = this.s.nodes[node];
      return run !== undefined && attempt >= 1 && attempt <= run.attempt;
    };
    const rows = payload.data.rows.map((row) => {
      if (row.k !== "c" || (row.node === undefined && row.attempt === undefined)) return row;
      if (known(row.node, row.attempt)) return row;
      const { node: _node, attempt: _attempt, shared: _shared, ...rest } = row;
      return rest;
    });
    const counts: Record<string, Record<string, number>> = {};
    for (const [key, tools] of Object.entries(payload.data.counts)) {
      const where = parseAttemptKey(key);
      const into = where !== undefined && known(where.node, where.attempt) ? key : UNATTRIBUTED_KEY;
      const sum = counts[into] ?? {};
      for (const [tool, n] of Object.entries(tools)) sum[tool] = (sum[tool] ?? 0) + n;
      counts[into] = sum;
    }

    const size = JSON.stringify(rows).length;
    let kept = rows;
    let cut = payload.data.rows_cut === true;
    if (rows.length > 0 && tc.rowBytes + size > TOOL_CALL_ROW_BYTES_BUDGET) {
      kept = [];
      cut = true;
      // Latched: a later, smaller record must not bring rows back after rows were cut (their results would join no call).
      tc.rowBytes = TOOL_CALL_ROW_BYTES_BUDGET;
    } else {
      tc.rowBytes += size;
    }
    tc.sessions[event.session] = cursor.data;
    tc.events += 1;
    this.log("tool_calls_recorded", {
      session: event.session,
      node: event.node,
      attempt: event.attempt,
      calls: {
        ...payload.data,
        rows: kept,
        counts,
        ...(cut ? { rows_cut: true as const } : {}),
      },
      cursor: cursor.data,
    });
  }

  private toolCallsFailed(event: Extract<RunEvent, { type: "tool_calls_failed" }>) {
    const tc = this.s.toolCalls;
    if (tc === undefined || this.s.status !== "running") throw new Repeat();
    if (!TOOL_CALLS_FAILURES.includes(event.reason) || tc.failed.includes(event.reason)) {
      throw new Repeat();
    }
    tc.failed.push(event.reason);
    this.log("tool_calls_failed", {
      reason: event.reason,
      ...(event.session !== undefined && SAFE_ID.test(event.session)
        ? { session: event.session }
        : {}),
    });
  }

  // checks judged in rounds and questions to the person (TASK-F8Y4)

  /** A round of a check judged in rounds came back. */
  private roundFinished(
    visit: Visit,
    event: Extract<RunEvent, { type: "check_finished" }>,
    rounds: NonNullable<ReturnType<typeof roundsOf>>,
    checkId: string,
  ) {
    const run = this.run(visit.node);
    const check = this.node(visit.node).checks[event.index];
    if (!check) throw new Repeat();
    if (event.broken === true) {
      // The reviewer could not judge: no round, and the author cannot fix that. The step waits for a
      // person, who resumes it once the reviewer works (`kodel resume` runs the check again).
      visit.suspended = true;
      this.pause({
        reason: "check_broken",
        node: visit.node,
        ...(visit.fork === undefined ? {} : { fork: visit.fork }),
      });
      return;
    }
    const round = (run.checkRounds?.[checkId] ?? 0) + 1;
    run.checkRounds = { ...run.checkRounds, [checkId]: round };
    const findings = (event.findings ?? []).slice(0, MAX_FINDING_IDS);
    this.log("check_round", {
      node: visit.node,
      attempt: visit.attempt,
      check_id: checkId,
      round,
      passed: event.passed,
      findings: findings.length,
      ...(findings.length === 0 ? {} : { finding_ids: findings }),
    });
    if (event.passed) {
      if (run.lastFindings !== undefined) {
        const { [checkId]: _gone, ...rest } = run.lastFindings;
        if (Object.keys(rest).length === 0) delete run.lastFindings;
        else run.lastFindings = rest;
      }
      visit.checkIndex += 1;
      this.emitCheck(visit, false);
      return;
    }
    run.lastFindings = { ...run.lastFindings, [checkId]: findings };
    const failure: Feedback = {
      source: `check:${check.kind}`,
      reason: event.reason,
      check_id: checkId,
      round,
    };
    const limit = rounds.max + (run.extraRounds?.[checkId] ?? 0);
    if (round >= limit) {
      // The rounds ran out: the person decides (D-11), not a pause and not a failure of the step.
      visit.pendingFailure = failure;
      // The person sees what is left: the findings of the last round, as the author was shown them.
      const head = `The last round of ${checkId} failed:\n`;
      const limit = QUESTION_LIMITS.message - head.length;
      const left =
        event.reason.length > limit ? `${event.reason.slice(0, limit - 1)}\u2026` : event.reason;
      this.openQuestion(
        visit,
        "engine",
        "checks",
        `${head}${left}`,
        [engineQuestion(checkId, round)],
        event.index,
      );
      return;
    }
    this.reworkRound(visit, failure);
  }

  /**
   * A failed round goes back to the same step, whatever edges the node has: an edge for `failed` (a command
   * check's) is not the way out of a round. The attempt is journaled as failed, and the step entered again.
   */
  private reworkRound(visit: Visit, failure: Feedback) {
    const node = this.node(visit.node);
    const run = this.run(visit.node);
    this.s.active = this.s.active.filter((v) => v !== visit);
    this.dropIntervention(visit, "closed");
    run.outcome = ROUND_FAILED;
    run.status = "failed";
    run.lastFailure = failure;
    delete visit.heartbeatAt;
    delete run.gateComments;
    this.log("node_finished", {
      node: node.slug,
      attempt: visit.attempt,
      outcome: ROUND_FAILED,
      status: run.status,
      ...this.forkFields(visit.fork),
      source: failure.source,
      reason: failure.reason,
    });
    this.proceed({
      from: node.slug,
      label: ROUND_FAILED,
      to: node.slug,
      rework: true,
      ...(visit.fork === undefined ? {} : { fork: visit.fork }),
    });
  }

  /** The version of the attachment a check bound to one judged, for the journal; nothing for another check. */
  private attachmentField(
    kind: string,
    stamp: AttachmentStamp | undefined,
  ): { attachment?: AttachmentStamp } {
    if (stamp === undefined || boundToOf(this.registry, kind) !== "attachment") return {};
    const clean = cleanAttachmentStamp(stamp);
    return clean === undefined ? {} : { attachment: clean };
  }

  /** What a reviewer used in its round, journaled as given: it decides nothing. */
  private reviewerUsage(event: Extract<RunEvent, { type: "check_finished" }>): {
    usage?: ReviewUsage;
  } {
    return event.usage === undefined ? {} : { usage: event.usage };
  }

  /**
   * The checks whose rounds the author's `recheck: false` stops: each check judged in rounds that has run its
   * `min_rounds` (at least one) and lets the author stop (`author_can_stop`), as `rounds.can_stop` told the
   * author. The other checks of the step run as usual. A stop that would stop nothing, because every check that
   * has run its minimum forbids it, is refused (`RECHECK_NOT_ALLOWED`); one before the minimum is ignored.
   */
  private authorStops(node: NodeSpec): Set<string> {
    const run = this.run(node.slug);
    const stoppable = new Set<string>();
    const forbidding: string[] = [];
    node.checks.forEach((check, i) => {
      const rounds = roundsOf(this.registry, check);
      if (rounds === undefined) return;
      const id = checkIdOf(node, i) ?? `${node.slug}/${check.kind}#${i + 1}`;
      const done = run.checkRounds?.[id] ?? 0;
      if (done === 0 || done < rounds.min) return;
      if (rounds.authorCanStop) stoppable.add(id);
      else forbidding.push(id);
    });
    if (stoppable.size === 0 && forbidding.length > 0) {
      throw fail(
        "RECHECK_NOT_ALLOWED",
        `the check ${forbidding.join(", ")} does not let the author stop its rounds (author_can_stop: false); hand in without recheck`,
      );
    }
    return stoppable;
  }

  /**
   * The author's replies to the findings of the last round, as kept: each names a finding of that round, a
   * rejection says why. With `recheck: false` every open finding needs one (`FINDINGS_UNANSWERED`).
   */
  private repliesOf(
    node: NodeSpec,
    event: Extract<RunEvent, { type: "agent_completed" }>,
  ): FindingReply[] {
    const open = this.run(node.slug).lastFindings ?? {};
    const replies = Array.isArray(event.replies) ? event.replies : [];
    if (replies.length > MAX_FINDING_IDS) {
      throw fail("INVALID_ARGUMENTS", `at most ${MAX_FINDING_IDS} replies at once`);
    }
    const kept: FindingReply[] = [];
    const seen = new Set<string>();
    for (const reply of replies) {
      const ids = open[reply.check];
      if (ids === undefined) {
        const known = Object.keys(open);
        throw fail(
          "INVALID_ARGUMENTS",
          known.length === 0
            ? `there are no open findings to reply to (${reply.check})`
            : `${reply.check} has no open findings; reply to ${known.join(", ")}`,
        );
      }
      if (!ids.includes(reply.finding)) {
        throw fail(
          "INVALID_ARGUMENTS",
          `${reply.check} has no finding ${reply.finding} in its last round (it has ${ids.join(", ")})`,
        );
      }
      if (reply.status !== "fixed" && reply.status !== "rejected") {
        throw fail(
          "INVALID_ARGUMENTS",
          `a reply is fixed or rejected, not ${String(reply.status)}`,
        );
      }
      const reason = typeof reply.reason === "string" ? reply.reason.trim() : "";
      if (reply.status === "rejected" && reason.length === 0) {
        throw fail("INVALID_ARGUMENTS", `rejecting ${reply.finding} needs a reason`);
      }
      const key = `${reply.check}\u0000${reply.finding}`;
      if (seen.has(key)) {
        throw fail("INVALID_ARGUMENTS", `${reply.check} ${reply.finding} is replied to twice`);
      }
      seen.add(key);
      kept.push({
        check: reply.check,
        finding: reply.finding,
        status: reply.status,
        ...(reason.length === 0 ? {} : { reason: reason.slice(0, MAX_REPLY_REASON) }),
      });
    }
    const stopped = event.recheck === false ? this.authorStopsQuietly(node) : new Set<string>();
    if (stopped.size > 0) {
      // Only the findings of the checks the stop ends need a reply; another check runs again anyway.
      const missing = Object.entries(open)
        .filter(([check]) => stopped.has(check))
        .flatMap(([check, ids]) =>
          ids.filter((id) => !seen.has(`${check}\u0000${id}`)).map((id) => `${check} ${id}`),
        );
      if (missing.length > 0) {
        throw new KodelError(
          "FINDINGS_UNANSWERED",
          `to stop the rounds, reply to every finding of the last round: ${missing.join(", ")}`,
          [{ field: "replies", valid: missing }],
        );
      }
    }
    return kept;
  }

  /** `authorStops` without its refusal: the checks a stop would end, for the check of the replies. */
  private authorStopsQuietly(node: NodeSpec): Set<string> {
    try {
      return this.authorStops(node);
    } catch {
      return new Set();
    }
  }

  private openQuestion(
    visit: Visit,
    from: QuestionFrom,
    resume: "agent" | "checks",
    message: string,
    questions: Question[],
    check?: number,
  ) {
    visit.asked = (visit.asked ?? 0) + 1;
    const id = `q-${visit.visitId}-${visit.attempt}-${visit.asked}`;
    visit.question = {
      id,
      from,
      resume,
      ...(check === undefined ? {} : { check }),
      questions: questions.map(shapeOf),
    };
    visit.phase = "question";
    delete visit.heartbeatAt;
    this.run(visit.node).status = "waiting";
    this.log("question_opened", {
      node: visit.node,
      attempt: visit.attempt,
      question: id,
      from,
      ...(check === undefined ? {} : { check_id: checkIdOf(this.node(visit.node), check) ?? null }),
      ...(message.length === 0 ? {} : { message }),
      questions,
      ...this.forkFields(visit.fork),
    });
  }

  private questionAsked(event: Extract<RunEvent, { type: "question_asked" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    let slug = event.node;
    if (slug === undefined) {
      const open = this.s.active.filter((v) => v.phase === "agent" || v.phase === "question");
      if (open.length !== 1 || !open[0]) {
        throw new KodelError(
          "AMBIGUOUS_STEP",
          open.length === 0
            ? "no step is open to an agent"
            : `several steps are open (${open.map((v) => v.node).join(", ")}); say which with node_slug`,
          [{ field: "node_slug", valid: open.map((v) => v.node) }],
        );
      }
      slug = open[0].node;
    }
    const standing = this.s.active.find((v) => v.node === slug);
    if (standing?.phase === "question") {
      throw fail(
        "QUESTION_OPEN",
        `step "${slug}" already waits for the answer to ${standing.question?.id ?? "a question"}`,
      );
    }
    // Only the step's agent, while it works on the step, asks: once it handed the step in (its checks run) or the
    // step ended, a question is refused, never dropped as a repeat the agent would take for asked.
    if (standing === undefined || standing.phase !== "agent") {
      throw fail(
        "NODE_NOT_RUNNING",
        standing === undefined
          ? `step "${slug}" is not open`
          : `step "${slug}" is not with its agent now (${standing.phase}); ask while you work on the step`,
      );
    }
    const visit = this.visitFor(slug, event.attempt, ["agent"]);
    // A question would make the step wait for an answer while the person holds it: they are already there.
    if (visit.intervention !== undefined) {
      throw fail(
        "INTERVENTION_OPEN",
        `a person is intervening in step "${slug}"; ask them in your reply instead, and call pipeline_next_step for what they ask`,
      );
    }
    if (visit.stopped === true) {
      throw fail(
        "NODE_NOT_RUNNING",
        `step "${slug}" was set aside when the run was marked to stop`,
      );
    }
    // The asker keeps its claim: the step comes back to the same worker with the answer.
    this.claimCrossed({ node: slug, claimToken: event.claimToken }, true);
    this.openQuestion(visit, "agent", "agent", event.message, event.questions);
  }

  private questionAnswered(event: Extract<RunEvent, { type: "question_answered" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const visit = this.s.active.find((v) => v.node === event.node);
    const open = visit?.question;
    if (visit === undefined || open === undefined || visit.phase !== "question") {
      throw fail("NODE_NOT_RUNNING", `step "${event.node}" waits for no answer`);
    }
    if (open.id !== event.question) {
      throw fail(
        "NODE_NOT_RUNNING",
        `question ${event.question} is no longer open (step "${event.node}" waits for ${open.id})`,
      );
    }
    const by = event.byAgent === undefined ? "person" : "agent";
    // The engine's question takes one of its options; the person's words for the author go in the reply.
    const answers: QuestionAnswer[] = completeAnswers(
      open.questions,
      event.answers,
      by,
      open.from !== "engine",
    );
    const reply = typeof event.reply === "string" && event.reply.trim() ? event.reply : undefined;
    if (reply !== undefined && reply.length > QUESTION_LIMITS.reply) {
      throw fail(
        "INVALID_ARGUMENTS",
        `the reply is longer than ${QUESTION_LIMITS.reply} characters`,
      );
    }
    const choice = open.from === "engine" ? answers[0]?.option : undefined;
    // Accepting a check that failed its last round is a decision about trust: a person's alone (D-12).
    if (choice === ENGINE_OPTIONS.accept && event.byAgent !== undefined) {
      throw fail(
        "INVALID_ARGUMENTS",
        "only a person accepts a check that failed its last round; an agent may choose round or back",
      );
    }
    this.log("question_answered", {
      node: visit.node,
      attempt: visit.attempt,
      question: open.id,
      from: open.from,
      answers,
      ...(reply === undefined ? {} : { reply }),
      ...decidedBy(event.byAgent, this.caps.managerCommands),
      ...sourceMark(event.source, this.caps),
    });
    delete visit.question;
    if (open.from === "agent") {
      visit.phase = "agent";
      visit.answered = open.id;
      this.run(visit.node).status = "running";
      // The asker held the step while it waited; a fork's worker reports and ends instead of waiting, so the answered
      // step is free to be taken again now, not when the asker's hold runs out.
      delete this.run(visit.node).claim;
      const node = this.node(visit.node);
      const begin = this.handler(node).begin(node.params, this.render);
      if (begin.needs === "agent") {
        this.effects.push({
          type: "need_agent",
          node: visit.node,
          attempt: visit.attempt,
          prompt: begin.prompt,
        });
      }
      return;
    }
    // The engine's question: the rounds of check `open.check` ran out.
    const failure = visit.pendingFailure;
    delete visit.pendingFailure;
    const index = open.check ?? visit.checkIndex;
    const node = this.node(visit.node);
    const check = node.checks[index];
    if (!check) throw fail("NODE_NOT_RUNNING", `step "${visit.node}" has no such check`);
    const checkId = checkIdOf(node, index) ?? `${node.slug}/${check.kind}#${index + 1}`;
    visit.phase = "checks";
    visit.checkIndex = index;
    const run = this.run(visit.node);
    if (choice === ENGINE_OPTIONS.accept) {
      // Accepted for the rest of the visit: its findings need no reply, and it does not run again.
      const accepted = acceptedChecksOf(run);
      if (!accepted.some((a) => a.check_id === checkId)) {
        const hash = this.fingerprint?.(stableJson(check.params));
        run.acceptedChecks = [
          ...accepted,
          { check_id: checkId, ...(hash === undefined ? {} : { params_hash: hash }) },
        ];
      }
      if (run.lastFindings !== undefined) {
        const { [checkId]: _accepted, ...rest } = run.lastFindings;
        if (Object.keys(rest).length === 0) delete run.lastFindings;
        else run.lastFindings = rest;
      }
      run.status = "running";
      visit.checkIndex = index + 1;
      this.emitCheck(visit, false);
      return;
    }
    run.extraRounds = { ...run.extraRounds, [checkId]: (run.extraRounds?.[checkId] ?? 0) + 1 };
    const reason = [
      failure?.reason ?? `the check ${checkId} failed`,
      reply === undefined ? undefined : `The person: ${reply}`,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    this.reworkRound(visit, {
      source: `check:${check.kind}`,
      reason,
      check_id: checkId,
      ...(failure?.round === undefined ? {} : { round: failure.round }),
    });
  }

  private restart(visit: Visit, ownerGone = false) {
    // Work whose process went silent counts against `maxRestarts`. Work whose process is known to be
    // gone is counted apart and allowed more: closing the agent in the middle of a build is a normal
    // thing to do, and the next session picks the build up again; it is not a crash.
    const suspend = () => {
      visit.suspended = true;
      this.pause({
        reason: "restarts",
        node: visit.node,
        ...(visit.fork === undefined ? {} : { fork: visit.fork }),
      });
    };
    if (ownerGone) {
      visit.takeovers = (visit.takeovers ?? 0) + 1;
      if (visit.takeovers > MAX_TAKEOVERS) {
        suspend();
        return;
      }
    } else {
      visit.restarts += 1;
      if (visit.restarts > this.maxRestarts) {
        suspend();
        return;
      }
    }
    visit.heartbeatAt = this.now;
    delete visit.owner;
    this.log("node_restarted", {
      node: visit.node,
      attempt: visit.attempt,
      restarts: visit.restarts,
      ...(ownerGone ? { takeovers: visit.takeovers } : {}),
      reason: ownerGone
        ? "the process running it is gone"
        : "the process running it stopped answering",
    });
    this.reissue(visit);
  }

  private reissue(visit: Visit) {
    this.issuedUnder(visit);
    if (visit.phase === "engine")
      this.effects.push(this.commandEffect(this.node(visit.node), visit, true));
    else this.emitCheck(visit, true);
  }

  /** Clear the pause of a node that the change takes care of. */
  private unpause(node: string) {
    this.takePause((p) => p.node === node || p.blocked?.from === node);
  }

  /**
   * The run moves to the newest format: from here its state and its journal lines are of that
   * format (the earlier lines keep theirs), and what the older format could not hold is open to it.
   * Refused while an engine answers for a step (the older process that has it would write its old
   * state back); a run already in the newest format changes nothing, unless the mark of the upgrade
   * is missing, which is then written.
   */
  private migrated(event: Extract<RunEvent, { type: "run_migrated" }>) {
    if (this.ended) {
      throw fail(
        "NODE_NOT_RUNNING",
        `the run is ${this.s.status}; only a run that is going is upgraded`,
      );
    }
    const busy = this.s.active.find(
      (v) => v.heartbeatAt !== undefined && this.now - v.heartbeatAt < this.staleMs,
    );
    if (busy?.heartbeatAt !== undefined) {
      throw fail(
        "INVALID_ARGUMENTS",
        `an engine is working on "${busy.node}" (it answered ${Math.round((this.now - busy.heartbeatAt) / 1000)} s ago); close it, or wait until it has stopped, then upgrade the run`,
      );
    }
    if (this.s.v === RECORD_VERSION) {
      if (event.from === undefined) throw new Repeat();
      this.log("run_migrated", { from: event.from, to: RECORD_VERSION });
      return;
    }
    const from = this.s.v;
    this.s.v = RECORD_VERSION;
    this.log("run_migrated", { from, to: RECORD_VERSION });
  }

  private acceptPipeline(event: Extract<RunEvent, { type: "pipeline_accepted" }>) {
    if (this.s.specHash === event.to) throw new Repeat();
    if (this.s.specHash !== event.from) {
      throw fail(
        "PIPELINE_CHANGE_REFUSED",
        "the run is no longer on the version this change was made from",
      );
    }
    // A pipeline the format of the run cannot parse is refused before anything is looked at: the
    // kept copy of it would be unreadable by the engine that wrote the run.
    if (
      this.spec.nodes.some((n) => n.join !== undefined) &&
      !this.caps.pipelineFeatures.includes("join")
    ) {
      throw cannotHoldError(this.s.v, "a pipeline with a fork and a join", this.s.runId);
    }
    if (
      hasEngineSteps(this.spec, this.registry) &&
      !this.caps.pipelineFeatures.includes("engine")
    ) {
      throw cannotHoldError(this.s.v, "a pipeline with a step with engine", this.s.runId);
    }
    if (hasModelSteps(this.spec, this.registry) && !this.caps.pipelineFeatures.includes("model")) {
      throw cannotHoldError(this.s.v, "a pipeline with a step that asks for a model", this.s.runId);
    }
    if (namesOwnership(this.spec) && !this.caps.pipelineFeatures.includes("stages")) {
      throw cannotHoldError(this.s.v, "a pipeline with stages or owners", this.s.runId);
    }
    const lacking = unheldCheckFeature(this.spec, this.registry, this.caps);
    if (lacking !== undefined) throw cannotHoldError(this.s.v, lacking, this.s.runId);
    // An unknown outcome waits for a person's resume, which looks the session up first; a change
    // would enter the step again past it.
    const open = this.s.engineSession;
    if (
      open !== undefined &&
      this.s.pauses.some((p) => p.reason === "consecutive" && p.node === open.node)
    ) {
      throw fail(
        "PIPELINE_CHANGE_REFUSED",
        `the outcome of the engine step "${open.node}" is unknown (session ${open.id ?? open.name}); resume the run first (kodel resume), then change the pipeline`,
      );
    }
    // Before the change itself is judged: a change worked out for another standing may well be
    // acceptable still, but it is not the one the person looked at.
    if (event.standing !== undefined && event.standing !== standingOf(this.s)) {
      throw fail(
        "PIPELINE_CHANGE_REFUSED",
        "the run moved on since the change was shown; look at it again before accepting it",
      );
    }
    const diff = diffPipelines(event.before, this.spec, this.s);
    if (diff.refused !== undefined) throw fail("PIPELINE_CHANGE_REFUSED", diff.refused);

    for (const { slug, changes } of diff.nodes) {
      if (changes.includes("added")) {
        this.s.nodes[slug] = {
          slug,
          status: "pending",
          outcome: null,
          attempt: 0,
          consecutiveFailures: 0,
          extraAttempts: 0,
          visitId: 0,
        };
      } else if (changes.includes("removed")) {
        this.run(slug).removed = true;
        this.clearSkipMark(slug, "node_removed");
      }
    }
    this.s.specHash = event.to;
    this.log("pipeline_accepted", {
      from: event.from,
      to: event.to,
      source: event.source,
      nodes: diff.nodes,
      effects: diff.effects,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      ...decidedBy(event.byAgent, this.caps.executorRole),
      ...(event.byAgent === undefined ? sourceMark(event.decider, this.caps) : {}),
      ...(event.approvals === undefined || event.approvals.length === 0
        ? {}
        : {
            approvals: event.approvals.map((a) => ({
              group: a.group,
              ...(a.role === undefined ? {} : { role: a.role }),
              ...(a.via === undefined ? {} : { via: a.via }),
              ...(a.by === undefined ? {} : { by: a.by }),
              at: a.at,
            })),
          }),
    });

    this.changeDecided(event.byAgent !== undefined);
    // Each effect names its own node, and no node is standing in two places at once (a branch is
    // its own set of nodes), so they apply one after the other without stepping on each other. A
    // branch that ends the run on the way (a reroute into a dead end) ends it for all of them.
    for (const effect of diff.effects) {
      if (this.ended) return;
      this.applyEffect(effect);
    }
    // What is still running was not touched by the change (a touched running step is refused, a
    // suspended one restarted or rechecked above). Where the format keeps `Visit.spec`, its work keeps
    // the version it was issued under, so its result is not dropped for naming that version; in
    // format 1 it has none, and a result naming the old version is dropped as stale, as it was.
  }

  /**
   * A change of the pipeline was decided: every step an agent works is given back to it. A decision of an agent (a
   * manager the project lets accept) gives an attempt one turn at most: two agents must not renew each other's turns.
   */
  private changeDecided(byAgent = false) {
    for (const visit of this.s.active) {
      if (byAgent && visit.changes_decided !== undefined) continue;
      if (visit.phase === "agent") visit.changes_decided = (visit.changes_decided ?? 0) + 1;
    }
  }

  private applyEffect(effect: AcceptEffect) {
    if (effect.kind === "restart") {
      const visit = this.s.active.find((v) => v.node === effect.node);
      if (!visit) return;
      // The attempt is closed without a verdict: it is not routed, it does not count as a failure,
      // and it does not use up an attempt of the node.
      this.s.active = this.s.active.filter((v) => v !== visit);
      this.dropIntervention(visit, "superseded");
      this.log("node_superseded", { node: visit.node, attempt: visit.attempt });
      this.unpause(visit.node);
      this.run(visit.node).extraAttempts += 1;
      this.enter(
        visit.node,
        true,
        {
          source: "pipeline",
          reason:
            "the definition of this step was changed; the work done so far is still in the working directory",
        },
        visit.fork,
      );
    } else if (effect.kind === "recheck") {
      this.unpause(effect.node);
      const visit = this.s.active.find((v) => v.node === effect.node);
      if (visit) {
        visit.suspended = false;
        visit.restarts = 0;
        visit.checkIndex = 0;
        visit.heartbeatAt = this.now;
        delete visit.owner;
        delete visit.trees;
        this.log("checks_rerun", { node: visit.node, attempt: visit.attempt });
        this.emitCheck(visit, true);
        return;
      }
      // The attempt failed a check and the run was held back: it is opened again to be checked. It
      // is the same attempt, so it ends with the outcome the agent declared for it, not "passed".
      const run = this.run(effect.node);
      run.status = "running";
      run.consecutiveFailures = Math.max(0, run.consecutiveFailures - 1);
      // A branch that arrived by this attempt runs again: its arrival is gone until it arrives anew,
      // as with `restart_failed`. The join was not entered on it (a held route into the join counts
      // only when taken), so `joined` stays.
      if (run.fork !== undefined) {
        const fork = this.s.forks?.[run.fork.id];
        if (fork?.arrived[run.fork.branch]?.node === effect.node)
          delete fork.arrived[run.fork.branch];
      }
      const reopened: Visit = {
        node: effect.node,
        attempt: run.attempt,
        visitId: run.visitId,
        phase: "checks",
        ...(run.fork === undefined ? {} : { fork: run.fork }),
        ...(run.declared === undefined ? {} : { declared: run.declared }),
        checkIndex: 0,
        restarts: 0,
        heartbeatAt: this.now,
        startedAt: this.now,
        ...(this.caps.visitSpec ? { spec: this.s.specHash } : {}),
      };
      this.s.active.push(reopened);
      this.log("checks_rerun", { node: effect.node, attempt: run.attempt });
      this.emitCheck(reopened, false);
    } else {
      const pause = this.takePause(
        (p) =>
          p.blocked?.from === effect.node &&
          (effect.to === undefined || p.blocked.to === effect.to),
      );
      const blocked = pause?.blocked;
      if (!blocked) return;
      if (blocked.join !== undefined || routeEntersBranch(this.s, blocked)) {
        // The join was held back at its attempt limit; the branches have arrived and stay arrived,
        // so the way into the join is taken again, not the last branch's way out. The same for a
        // head held back at the fork's own edge: the instance is open, and must not fire again.
        this.proceed(blocked);
        return;
      }
      // The person accepted a repair of this very failure: like `resume`, that starts the failure
      // count over, or a branch held back for failing in a row would pause again before the new
      // definition got its turn. The attempt limit is not touched: a raised one is in the pipeline.
      this.run(blocked.from).consecutiveFailures = 0;
      this.route(this.node(blocked.from), blocked.label, true);
    }
  }

  // re-runs at a gate (TASK-S8RK, step 3)

  /** A person asks a gate that waits to run results again; see `rerun_requested`. */
  private rerunRequested(event: Extract<RunEvent, { type: "rerun_requested" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const gate = this.s.active.find((v) => v.node === event.node && v.phase === "human");
    if (gate === undefined) {
      throw fail("NOT_AT_GATE", `the run does not wait at "${event.node}"`);
    }
    if (gate.rerun !== undefined) {
      throw fail("GATE_RERUN_RUNNING", `checks already run again at "${event.node}"`);
    }
    if (
      !Array.isArray(event.items) ||
      event.items.length === 0 ||
      event.items.length > MAX_RERUN_ITEMS
    ) {
      throw fail(
        "INVALID_ARGUMENTS",
        `a re-run names 1 to ${MAX_RERUN_ITEMS} checks or command steps`,
      );
    }
    const items: RerunItem[] = [];
    const seen = new Set<string>();
    for (const asked of event.items) {
      const item = this.rerunItem(asked, gate);
      const key = `${item.node}|${item.index ?? "work"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    gate.reruns = (gate.reruns ?? 0) + 1;
    gate.rerun = { items, next: 0, round: gate.reruns };
    gate.restarts = 0;
    delete gate.takeovers;
    delete gate.owner;
    this.log("rerun_started", {
      gate: gate.node,
      attempt: gate.attempt,
      items: items.map((i) => ({
        node: i.node,
        ...(i.index === undefined ? {} : { index: i.index }),
        ...(i.check_id === undefined ? {} : { check_id: i.check_id }),
        ...(i.params_hash === undefined ? {} : { params_hash: i.params_hash }),
      })),
      ...sourceMark(event.source, this.caps),
    });
    this.emitRerun(gate, false);
  }

  /** One item a person asked to run again, as the run knows it; refused when it cannot run again (D-16). */
  private rerunItem(asked: unknown, gate: Visit): RerunItem {
    const {
      node: slug,
      check_id,
      index,
    } = (typeof asked === "object" && asked !== null ? asked : {}) as Record<string, unknown>;
    if (typeof slug !== "string" || slug.length === 0) {
      throw fail("INVALID_ARGUMENTS", "an item of a re-run names its step");
    }
    const node = this.spec.nodes.find((n) => n.slug === slug);
    if (node === undefined) throw fail("UNKNOWN_NODE", `the pipeline has no step "${slug}"`);
    if (slug === gate.node) {
      throw fail("INVALID_ARGUMENTS", `"${slug}" is the gate itself; it has nothing to run again`);
    }
    const run = this.s.nodes[slug];
    if (run === undefined || run.attempt === 0) {
      throw fail("INVALID_ARGUMENTS", `"${slug}" has not run yet; there is nothing to run again`);
    }
    if (this.s.active.some((v) => v.node === slug)) {
      throw fail("INVALID_ARGUMENTS", `"${slug}" is running now; its results are not settled`);
    }
    if (check_id === undefined && index === undefined) {
      const begin = rerunnableNode(this.registry, node.kind)
        ? this.handler(node).begin(node.params, this.render)
        : undefined;
      if (begin?.needs !== "engine") {
        throw fail(
          "INVALID_ARGUMENTS",
          `the work of "${slug}" (${node.kind}) does not run again at a gate; only a command step's does. Name one of its checks, or send the step back`,
        );
      }
      return { node: slug, attempt: run.attempt };
    }
    const at =
      typeof check_id === "string"
        ? node.checks.findIndex((_, i) => checkIdOf(node, i) === check_id)
        : typeof index === "number" && Number.isInteger(index)
          ? index
          : -1;
    const check = at >= 0 ? node.checks[at] : undefined;
    if (check === undefined) {
      throw fail(
        "INVALID_ARGUMENTS",
        `"${slug}" has no check ${typeof check_id === "string" ? `"${check_id}"` : `#${String(index)}`}`,
      );
    }
    if (!rerunnableCheck(this.registry, check.kind)) {
      throw fail(
        "INVALID_ARGUMENTS",
        `a "${check.kind}" check does not run again at a gate (it judges what the step's agent did, not the files); override it or send the step back`,
      );
    }
    const id = checkIdOf(node, at);
    const paramsHash = this.fingerprint?.(stableJson(check.params));
    return {
      node: slug,
      attempt: run.attempt,
      index: at,
      ...(id === undefined ? {} : { check_id: id }),
      ...(paramsHash === undefined ? {} : { params_hash: paramsHash }),
    };
  }

  /** Issue the next item of the gate's re-run, or end the re-run when none is left. */
  private emitRerun(gate: Visit, restart: boolean) {
    const rerun = gate.rerun;
    if (rerun === undefined) return;
    const item = rerun.items[rerun.next];
    if (item === undefined) {
      delete gate.rerun;
      delete gate.owner;
      delete gate.heartbeatAt;
      return;
    }
    gate.heartbeatAt = this.now;
    const tag: RerunTag = {
      gate: gate.node,
      attempt: gate.attempt,
      item: rerun.next,
      visitId: gate.visitId,
      round: rerun.round,
    };
    const node = this.spec.nodes.find((n) => n.slug === item.node);
    const check = item.index === undefined ? undefined : node?.checks[item.index];
    // The pipeline changed under the re-run (an accepted change): what was asked is no longer there.
    const gone = (why: string) => {
      this.logRerun(gate, item, { passed: false, reason: why });
      rerun.next += 1;
      this.emitRerun(gate, false);
    };
    if (node === undefined) return gone(`the pipeline no longer has "${item.node}"`);
    if (item.index === undefined) {
      const begin = this.handler(node).begin(node.params, this.render);
      if (begin.needs !== "engine") return gone(`"${item.node}" no longer runs a command`);
      const effect: Effect = {
        type: "run_command",
        node: node.slug,
        attempt: item.attempt,
        command: begin.command,
        expect: begin.expect,
        restart,
        tree: { after: true },
        rerun: tag,
      };
      if (node.timeout !== undefined) effect.timeout = node.timeout;
      this.effects.push(effect);
      return;
    }
    if (check === undefined || checkIdOf(node, item.index) !== item.check_id) {
      return gone(`the pipeline changed: "${item.node}" no longer has that check`);
    }
    // Rendered from the run as it is now; a `diff` is judged against the step's own baseline, as in its visit.
    const params = renderDeep(check.params, renderContextOf(this.s));
    const kind = this.registry.check(check.kind)?.baseline?.(params);
    const visitId = this.s.nodes[node.slug]?.visitId ?? 0;
    const baseline =
      kind === "run"
        ? "run"
        : kind === "node"
          ? `visit:${visitId}`
          : kind === "attempt"
            ? `attempt:${visitId}:${item.attempt}`
            : undefined;
    const effect: Effect = {
      type: "run_check",
      node: node.slug,
      attempt: item.attempt,
      index: item.index,
      kind: check.kind,
      params,
      restart,
      rerun: tag,
    };
    if (baseline !== undefined) effect.baseline = baseline;
    if (boundToOf(this.registry, check.kind) === "tree") effect.tree = { after: true };
    this.effects.push(effect);
  }

  /** Journal one finished item of a re-run. */
  private logRerun(
    gate: Visit,
    item: RerunItem,
    result: Omit<
      Extract<RunEvent, { type: "rerun_finished" }>,
      "type" | "gate" | "attempt" | "item" | "round" | "visitId"
    >,
  ) {
    const node = this.spec.nodes.find((n) => n.slug === item.node);
    const kind = item.index === undefined ? undefined : node?.checks[item.index]?.kind;
    const before = result.tree === undefined ? undefined : treeOrNull(result.tree);
    const after = result.treeAfter === undefined ? undefined : treeOrNull(result.treeAfter);
    // In a fork, another branch may write while the item runs: the tree it leaves is then not only its own.
    const others =
      typeof before === "string" &&
      typeof after === "string" &&
      before !== after &&
      this.s.active.some(
        (v) =>
          v !== gate &&
          v.node !== item.node &&
          (v.phase === "agent" || v.phase === "engine" || v.phase === "checks"),
      );
    this.log("rerun_finished", {
      gate: gate.node,
      attempt: gate.attempt,
      node: item.node,
      // The step's attempt whose result ran again: what the result stands for in freshness.
      step_attempt: item.attempt,
      ...(item.index === undefined ? {} : { index: item.index }),
      ...(kind === undefined ? {} : { kind }),
      ...(item.check_id === undefined ? {} : { check_id: item.check_id }),
      ...(item.params_hash === undefined ? {} : { params_hash: item.params_hash }),
      passed: result.passed,
      ...(result.exit === undefined ? {} : { exit: result.exit }),
      ...(result.duration_ms === undefined ? {} : { duration_ms: result.duration_ms }),
      ...(result.command === undefined ? {} : { command: result.command }),
      ...(result.output === undefined ? {} : { output: result.output }),
      ...(result.output_error === undefined ? {} : { output_error: result.output_error }),
      ...(result.passed ? {} : { reason: result.reason ?? "it failed" }),
      ...(before === undefined ? {} : { tree: before }),
      ...(after === undefined ? {} : { tree_after: after }),
      ...(kind === undefined ? {} : this.attachmentField(kind, result.attachment)),
      ...(others ? { others_wrote: true } : {}),
    });
  }

  /** One item of a re-run finished; see `rerun_finished`. A late or repeated result changes nothing. */
  private rerunFinished(event: Extract<RunEvent, { type: "rerun_finished" }>) {
    if (this.ended) throw new Repeat();
    const gate = this.s.active.find(
      (v) => v.node === event.gate && v.attempt === event.attempt && v.phase === "human",
    );
    const rerun = gate?.rerun;
    if (gate === undefined || rerun === undefined || rerun.next !== event.item) throw new Repeat();
    // A straggler of an earlier re-run (or visit) of this gate must not stand as this one's result.
    if (event.round !== undefined && event.round !== rerun.round) throw new Repeat();
    if (event.visitId !== undefined && event.visitId !== gate.visitId) throw new Repeat();
    const item = rerun.items[event.item];
    if (item === undefined) throw new Repeat();
    const { type: _t, gate: _g, attempt: _a, item: _i, round: _r, visitId: _v, ...result } = event;
    this.logRerun(gate, item, result);
    rerun.next += 1;
    gate.restarts = 0;
    this.emitRerun(gate, false);
  }

  /**
   * A re-run whose process is gone or silent, met by a person acting at the gate (`tick.endReruns`): it is not started
   * again in that person's process, which will not run it, but ended, every item that did not finish failed, so the
   * gate can be decided or run again.
   */
  private endRerun(gate: Visit) {
    const rerun = gate.rerun;
    if (rerun === undefined) return;
    for (const item of rerun.items.slice(rerun.next)) {
      this.logRerun(gate, item, {
        passed: false,
        reason: "the re-run was interrupted before it finished; run it again",
      });
    }
    delete gate.rerun;
    delete gate.owner;
    delete gate.heartbeatAt;
    delete gate.takeovers;
    gate.restarts = 0;
  }

  /** The process running an item of a re-run went silent or is gone: the item is issued again, a few times. */
  private restartRerun(gate: Visit, ownerGone: boolean) {
    const rerun = gate.rerun;
    const item = rerun?.items[rerun.next];
    if (rerun === undefined || item === undefined) return;
    if (ownerGone) gate.takeovers = (gate.takeovers ?? 0) + 1;
    else gate.restarts += 1;
    const count = ownerGone ? (gate.takeovers ?? 0) : gate.restarts;
    if (count > (ownerGone ? MAX_TAKEOVERS : this.maxRestarts)) {
      this.logRerun(gate, item, {
        passed: false,
        reason: "the re-run was restarted too often; run it again",
      });
      rerun.next += 1;
      gate.restarts = 0;
      delete gate.takeovers;
      delete gate.owner;
      this.emitRerun(gate, false);
      return;
    }
    delete gate.owner;
    this.log("node_restarted", {
      node: gate.node,
      attempt: gate.attempt,
      restarts: gate.restarts,
      rerun: true,
      reason: ownerGone
        ? "the process running the re-run is gone"
        : "the process running the re-run stopped answering",
    });
    this.emitRerun(gate, true);
  }

  /** A person skips a step at a pause; see the `skip` event. */
  private skip(event: Extract<RunEvent, { type: "skip" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const reason = skipReason(event.reason);
    const planned = planSkip(this.s, this.spec, this.registry, event.node);
    if (!planned.ok) throw planned.error;
    const { plan } = planned;
    const { pause } = plan;
    // As with `resume`: a step whose engine session may still run is skipped only by a host that looked it up.
    const record = this.s.engineSession;
    const cleared = record !== undefined && record.node === plan.node ? record : undefined;
    if (cleared !== undefined) {
      if (event.engineSession !== "cleared") {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the session ${cleared.id ?? cleared.name} of "${plan.node}" may still run; skip from a kodel that runs engine steps, which looks it up first (if it still runs, stop it first: kodel agent stop ${cleared.id ?? cleared.name})`,
        );
      }
      delete this.s.engineSession;
    }
    this.s.pauses = this.s.pauses.filter((p) => p !== pause);
    const node = this.node(plan.node);
    const run = this.run(plan.node);
    const open = this.s.active.find((v) => v.node === plan.node);
    if (open !== undefined) this.s.active = this.s.active.filter((v) => v !== open);
    // A step a `stop` pause skips before it was entered stands where its route would have put it.
    if (open === undefined && pause.reason === "stop" && pause.blocked !== undefined) {
      if (pause.blocked.fork !== undefined) run.fork = pause.blocked.fork;
      else if (pause.blocked.from !== plan.node) delete run.fork;
    }
    run.status = "skipped";
    run.outcome = plan.label;
    run.consecutiveFailures = 0;
    delete run.lastFailure;
    delete run.declared;
    delete run.claim;
    this.log("node_skipped", {
      node: plan.node,
      ...(plan.attempt === undefined ? {} : { attempt: plan.attempt }),
      reason,
      when: "pause",
      pause: pause.reason,
      label: plan.label,
      ...this.forkFields(run.fork),
      ...(cleared === undefined ? {} : { session: cleared.id ?? cleared.name }),
      ...sourceMark(event.source, this.caps),
    });
    // The skip at the pause did what a mark on this step was for: the mark goes, so a later entry runs the step.
    this.clearSkipMark(plan.node, "skipped_at_pause");
    this.route(node, plan.label, false);
  }

  /** A person marks a step to be skipped on its next entry; see the `skip_mark` event. */
  private markSkip(event: Extract<RunEvent, { type: "skip_mark" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    if (this.s.skipMarks?.some((m) => m.node === event.node)) throw new Repeat();
    const reason = skipReason(event.reason);
    const planned = planSkipMark(this.s, this.spec, this.registry, event.node);
    if (!planned.ok) throw planned.error;
    const via =
      event.source !== undefined && this.caps.decisionSource
        ? {
            via: event.source.via,
            ...(event.source.by === undefined ? {} : { by: event.source.by }),
          }
        : undefined;
    this.s.skipMarks = [
      ...(this.s.skipMarks ?? []),
      { node: event.node, reason, at: this.now, ...(via === undefined ? {} : { via }) },
    ];
    this.log("skip_marked", {
      node: event.node,
      reason,
      label: planned.plan.label,
      next: planned.plan.next,
      ...sourceMark(event.source, this.caps),
    });
  }

  /** A mark to skip `node` goes: a person lifted it, the node left the pipeline, or it was skipped at a pause. */
  private clearSkipMark(
    node: string,
    why: "person" | "node_removed" | "not_skippable" | "skipped_at_pause",
    source?: Decider,
  ) {
    if (why === "person" && this.ended)
      throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const marks = this.s.skipMarks ?? [];
    if (!marks.some((m) => m.node === node)) {
      if (why === "person") throw new Repeat();
      return;
    }
    const left = marks.filter((m) => m.node !== node);
    if (left.length === 0) delete this.s.skipMarks;
    else this.s.skipMarks = left;
    this.log("skip_cleared", { node, why, ...sourceMark(source, this.caps) });
  }

  /**
   * The route leads into a step marked to be skipped: the step does not start, it closes as `skipped` and the run goes
   * on by its edge (`node_skipped`, `when: "marked"`); the mark is used up, so a later entry runs the step. A step
   * that can no longer be skipped (its pipeline changed) loses the mark and starts. False when nothing was skipped.
   */
  private skipMarked(route: BlockedRoute): boolean {
    const mark = this.s.skipMarks?.find((m) => m.node === route.to);
    if (mark === undefined) return false;
    // A fork held back, a route into a join and a step that goes again on itself are not an entry a mark takes.
    if (route.heads !== undefined || route.join !== undefined || route.to === route.from) {
      return false;
    }
    // A step that failed too often in a row pauses the run before its route is taken, whatever comes next.
    const from = this.nodes.get(route.from);
    const fromRun = this.run(route.from);
    if (
      from !== undefined &&
      fromRun.status === "failed" &&
      this.handler(from).automaticFailures &&
      fromRun.consecutiveFailures >= from.max_consecutive_failures
    ) {
      return false;
    }
    const node = this.nodes.get(route.to);
    if (node === undefined) return false;
    const edge = skipEdgeOf(this.spec, this.registry, node);
    if (this.registry.node(node.kind)?.skippable !== true || node.join !== undefined || !edge.ok) {
      this.clearSkipMark(route.to, "not_skippable");
      return false;
    }
    const left = (this.s.skipMarks ?? []).filter((m) => m !== mark);
    if (left.length === 0) delete this.s.skipMarks;
    else this.s.skipMarks = left;
    const run = this.run(route.to);
    if (route.fork !== undefined) run.fork = route.fork;
    else delete run.fork;
    run.status = "skipped";
    run.outcome = edge.label;
    run.consecutiveFailures = 0;
    delete run.lastFailure;
    delete run.lastFailures;
    delete run.declared;
    delete run.claim;
    this.log("node_skipped", {
      node: route.to,
      reason: mark.reason,
      when: "marked",
      from: route.from,
      label: edge.label,
      ...this.forkFields(route.fork),
      ...sourceMark(mark.via, this.caps),
    });
    this.route(node, edge.label, false);
    return true;
  }

  /** The person's message at a waiting gate went to the agent; see the `gate_turn_started` event. */
  private gateTurnStarted(event: Extract<RunEvent, { type: "gate_turn_started" }>) {
    if (this.s.status !== "running") throw new Repeat();
    const gate = this.s.active.find(
      (v) => v.node === event.node && v.attempt === event.attempt && v.phase === "human",
    );
    if (gate === undefined) throw new Repeat();
    this.log("gate_turn_started", { node: event.node, attempt: event.attempt });
  }

  /**
   * The agent's turn at a gate ended; see the `gate_turn` event. A turn that ends after its gate was decided is
   * recorded all the same, marked `late`: what it changed came after the decision, and the history says so.
   */
  private gateTurn(event: Extract<RunEvent, { type: "gate_turn" }>) {
    if (this.s.nodes[event.node] === undefined || !Number.isInteger(event.attempt))
      throw new Repeat();
    const gate =
      this.s.status === "running"
        ? this.s.active.find(
            (v) => v.node === event.node && v.attempt === event.attempt && v.phase === "human",
          )
        : undefined;
    const before = isTreeId(event.treeBefore) ? event.treeBefore : null;
    const after = isTreeId(event.treeAfter) ? event.treeAfter : null;
    const usage = cleanGateTurnUsage(event.usage);
    this.log("gate_turn", {
      node: event.node,
      attempt: event.attempt,
      tree_before: before,
      tree_after: after,
      ...(usage === undefined ? {} : { usage }),
      ...(gate === undefined ? { late: true } : {}),
    });
    if (gate === undefined || before === null || after === null || before === after) return;
    const branches = new Map<string, { node: string; attempt: number }>();
    const atWork = [
      ...(event.busyBefore ?? []),
      ...this.s.active.filter((v) => v.phase === "agent" || v.phase === "engine"),
    ];
    for (const v of atWork.slice(0, 64)) {
      if (v.node === event.node || typeof v.node !== "string" || !Number.isInteger(v.attempt))
        continue;
      if (this.s.nodes[v.node] === undefined) continue;
      branches.set(`${v.node}#${v.attempt}`, { node: v.node, attempt: v.attempt });
    }
    if (branches.size === 0) return;
    this.log("edited_while_running", {
      gate: event.node,
      branches: [...branches.values()],
      tree_before: before,
      tree_after: after,
    });
  }

  /** The visit an intervention is about (`interventionTarget`), or the engine's refusal. */
  private interventionVisit(node: string | undefined, end: boolean): Visit {
    if (node !== undefined) this.node(node);
    const target = interventionTarget(this.s, node, end);
    if (!target.ok) {
      throw new KodelError(
        target.code,
        target.message,
        target.valid === undefined ? undefined : [{ field: "node", valid: target.valid }],
      );
    }
    const visit = this.s.active.find((v) => v.node === target.node);
    if (visit === undefined) throw new Error(`no visit of ${target.node}`);
    return visit;
  }

  /** A person intervenes in an agent step at work; see the `intervene` event. */
  private intervene(event: Extract<RunEvent, { type: "intervene" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const visit = this.interventionVisit(event.node, false);
    const reason = interventionReason(event.reason);
    if (visit.intervention !== undefined) {
      if (visit.intervention.reason === reason) throw new Repeat();
      throw fail(
        "INVALID_ARGUMENTS",
        `an intervention is already open on "${visit.node}"; end it first (--end)`,
      );
    }
    visit.intervention = { reason, at: this.now };
    visit.interventions = (visit.interventions ?? 0) + 1;
    // Its time is the person's, not the engine's: whatever watches the visit sees it alive.
    visit.heartbeatAt = this.now;
    this.log("intervention_started", {
      node: visit.node,
      attempt: visit.attempt,
      reason,
      ...this.forkFields(visit.fork),
      ...sourceMark(event.source, this.caps),
    });
  }

  /** A person ends an intervention: the agent is handed its step again; see the `intervention_end` event. */
  private endIntervention(event: Extract<RunEvent, { type: "intervention_end" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const visit = this.interventionVisit(event.node, true);
    const open = visit.intervention;
    if (open === undefined) throw new Repeat();
    delete visit.intervention;
    visit.heartbeatAt = this.now;
    this.log("intervention_ended", {
      node: visit.node,
      attempt: visit.attempt,
      duration_ms: Math.max(0, this.now - open.at),
      ...this.forkFields(visit.fork),
      ...sourceMark(event.source, this.caps),
    });
  }

  /**
   * A visit with an intervention open goes another way than the person's end (a restart by an accepted change of the
   * pipeline, the end of the run, an attempt closed by the engine): the journal closes the intervention with why, so
   * that nothing reads it as open (the inbox, the report) and no worker is resumed after it.
   */
  private dropIntervention(visit: Visit, why: string) {
    const open = visit.intervention;
    if (open === undefined) return;
    delete visit.intervention;
    this.log("intervention_ended", {
      node: visit.node,
      attempt: visit.attempt,
      duration_ms: Math.max(0, this.now - open.at),
      why,
      ...this.forkFields(visit.fork),
    });
  }

  /** A person overrides a check; see the `override_check` event. */
  private override(event: Extract<RunEvent, { type: "override_check" }>) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    // AC-6: only a person waives a check; an agent may propose it, never do it, whatever the project lets it decide.
    if (event.byAgent !== undefined) {
      throw fail(
        "INVALID_ARGUMENTS",
        "only a person overrides a check; tell the person, who runs kodel run override",
      );
    }
    const reason = overrideReason(event.reason);
    const planned = planOverride(this.s, this.spec, event.check);
    if (!planned.ok) throw planned.error;
    const { plan } = planned;
    const stale = event.expect === undefined ? undefined : staleOverride(plan, event.expect);
    if (stale !== undefined) throw stale;
    const node = this.node(plan.node);
    const check = node.checks[plan.index];
    if (check === undefined)
      throw fail("INVALID_ARGUMENTS", `the pipeline has no check "${event.check}"`);
    const paramsHash = this.fingerprint?.(stableJson(check.params));
    this.log("check_overridden", {
      node: plan.node,
      attempt: plan.attempt,
      index: plan.index,
      kind: check.kind,
      check_id: plan.check_id,
      ...(paramsHash === undefined ? {} : { params_hash: paramsHash }),
      reason,
      ...(isTreeId(event.tree) ? { tree: event.tree } : {}),
      at: plan.at,
      ...(plan.at === "gate" ? { gate: plan.gate } : { pause: plan.pause.reason }),
      ...this.forkFields(this.run(plan.node).fork),
      ...sourceMark(event.source, this.caps),
    });
    // At a gate the result is only waived: the route is the gate's, and an approval reads the override (outdated.ts).
    if (plan.at === "gate") return;

    const { pause } = plan;
    this.s.pauses = this.s.pauses.filter((p) => p !== pause);
    const run = this.run(plan.node);
    const accepted = acceptedChecksOf(run).filter((a) => a.check_id !== plan.check_id);
    run.acceptedChecks = [
      ...accepted,
      {
        check_id: plan.check_id,
        ...(paramsHash === undefined ? {} : { params_hash: paramsHash }),
        overridden: true,
      },
    ];
    if (run.lastFindings !== undefined) {
      const { [plan.check_id]: _waived, ...rest } = run.lastFindings;
      if (Object.keys(rest).length === 0) delete run.lastFindings;
      else run.lastFindings = rest;
    }
    // A stop the person set to override before the limits ran out is lifted with it, as `resume` lifts one: the
    // step goes on, and so do the other steps held at the mark. The overridden pause was taken out of `pauses` above,
    // so `stops` holds only the others: their held routes go on below, the overridden one's is dropped.
    const stops = pause.reason === "stop" ? this.s.pauses.filter((p) => p.reason === "stop") : [];
    if (pause.reason === "stop") {
      delete this.s.stopAfterStep;
      this.s.pauses = this.s.pauses.filter((p) => p.reason !== "stop");
      for (const visit of this.s.active) delete visit.stopped;
    }

    if (plan.suspended) {
      // `check_broken`: the visit is open at the check that could not judge; it goes on after it.
      const visit = this.s.active.find((v) => v.node === plan.node && v.suspended === true);
      if (visit !== undefined) {
        visit.suspended = false;
        visit.restarts = 0;
        visit.heartbeatAt = this.now;
        delete visit.owner;
        visit.checkIndex = plan.index + 1;
        this.emitCheck(visit, false);
      }
    } else {
      // The attempt failed this check and the run was held back: the held route is dropped and the attempt is opened
      // again to be checked, as `checks_rerun` does after a change (D-18). It is the same attempt, so it ends with the
      // outcome the agent declared for it.
      run.status = "running";
      run.consecutiveFailures = Math.max(0, run.consecutiveFailures - 1);
      if (run.fork !== undefined) {
        const fork = this.s.forks?.[run.fork.id];
        if (fork?.arrived[run.fork.branch]?.node === plan.node)
          delete fork.arrived[run.fork.branch];
      }
      const from = event.resumeAfter === true ? plan.index + 1 : 0;
      const reopened: Visit = {
        node: plan.node,
        attempt: run.attempt,
        visitId: run.visitId,
        phase: "checks",
        ...(run.fork === undefined ? {} : { fork: run.fork }),
        ...(run.declared === undefined ? {} : { declared: run.declared }),
        checkIndex: from,
        restarts: 0,
        heartbeatAt: this.now,
        startedAt: this.now,
        ...(this.caps.visitSpec ? { spec: this.s.specHash } : {}),
      };
      this.s.active.push(reopened);
      this.log("checks_rerun", {
        node: plan.node,
        attempt: run.attempt,
        from,
        overridden: plan.check_id,
      });
      this.emitCheck(reopened, false);
    }
    for (const stop of stops) {
      if (this.ended) return;
      this.log("run_resumed", {
        reason: stop.reason,
        node: stop.node,
        ...this.forkFields(stop.fork),
        ...sourceMark(event.source, this.caps),
      });
      if (stop.blocked) this.proceed(stop.blocked);
    }
  }

  /** The run is marked to stop after its current step; see the `stop_after_step` event. */
  private markStop(event: { reason?: string; source?: Decider }) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    if (!this.caps.stopAfterStep) {
      throw fail(
        "UNSUPPORTED_FORMAT_FEATURE",
        `run-state format ${this.s.v} has no place for a stop after the step; kodel migrate takes the run to the newest format`,
      );
    }
    if (this.s.stopAfterStep !== undefined) throw new Repeat();
    const reason = event.reason?.trim() ? event.reason.trim().slice(0, MAX_STOP_REASON) : undefined;
    this.s.stopAfterStep = { at: this.now, ...(reason === undefined ? {} : { reason }) };
    // An open agent step no worker holds may have nobody working it: it is set aside now, so a run
    // with no agent at work stands at once. One whose agent is at work is handed in all the same.
    const aside = this.s.active.filter(
      (v) => v.phase === "agent" && liveClaim(this.s.nodes[v.node], this.now) === undefined,
    );
    for (const visit of aside) visit.stopped = true;
    this.log("stop_marked", {
      ...(reason === undefined ? {} : { reason }),
      set_aside: aside.map((v) => v.node),
      ...sourceMark(event.source, this.caps),
    });
    for (const visit of aside) {
      this.pause({ reason: "stop", node: visit.node, ...(visit.fork ? { fork: visit.fork } : {}) });
    }
  }

  /**
   * A person lifts a stop mark (`resume`): every `stop` pause goes at once, the steps set aside are
   * handed out again and the held routes are taken. The budget of no node changes: a stop is no failure.
   */
  private liftStop(source: Decider | undefined) {
    const stops = this.s.pauses.filter((p) => p.reason === "stop");
    delete this.s.stopAfterStep;
    this.s.pauses = this.s.pauses.filter((p) => p.reason !== "stop");
    for (const visit of this.s.active) delete visit.stopped;
    if (stops.length === 0) {
      // Marked, and no step had settled yet: only the mark goes.
      this.log("stop_cleared", sourceMark(source, this.caps));
      return;
    }
    for (const pause of stops) {
      this.log("run_resumed", {
        reason: pause.reason,
        node: pause.node,
        ...this.forkFields(pause.fork),
        ...sourceMark(source, this.caps),
      });
    }
    for (const pause of stops) {
      if (pause.blocked) this.proceed(pause.blocked);
      if (this.ended) return;
    }
  }

  private resume(node: string | undefined, sessionCleared = false, source?: Decider) {
    if (this.ended) throw fail("NODE_NOT_RUNNING", `the run is ${this.s.status}`);
    const { pauses } = this.s;
    if (
      this.s.stopAfterStep !== undefined &&
      (node === undefined
        ? pauses.every((p) => p.reason === "stop")
        : pauses.some((p) => p.reason === "stop" && p.node === node))
    ) {
      this.liftStop(source);
      return;
    }
    if (pauses.length === 0) throw new Repeat();
    const named = pauses.map((p) => `"${p.node}"`).join(", ");
    const details = [{ field: "node", valid: pauses.map((p) => p.node) }];
    const pause = node === undefined ? pauses[0] : pauses.find((p) => p.node === node);
    if (node === undefined && pauses.length > 1) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the run is paused at several steps (${named}); say which one to resume`,
        details,
      );
    }
    if (!pause) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the run is not paused at "${node}" (it is paused at ${named})`,
        details,
      );
    }
    // A pause over an engine step whose outcome is unknown: its session may still run, and only the
    // host that looked it up and found it over (or gone) may say so. Nothing is written otherwise.
    const record = this.s.engineSession;
    const cleared = record !== undefined && record.node === pause.node ? record : undefined;
    if (cleared !== undefined) {
      if (!sessionCleared) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the session ${cleared.id ?? cleared.name} of "${pause.node}" may still run; resume from a kodel that runs engine steps, which looks it up first (if it still runs, stop it first: kodel agent stop ${cleared.id ?? cleared.name})`,
        );
      }
      delete this.s.engineSession;
    }
    this.s.pauses = pauses.filter((p) => p !== pause);
    this.log("run_resumed", {
      reason: pause.reason,
      node: pause.node,
      ...this.forkFields(pause.fork),
      ...(cleared === undefined ? {} : { session: cleared.id ?? cleared.name }),
      ...sourceMark(source, this.caps),
    });

    // The person fixed the environment: the step goes on where it was, with no budget of attempts touched; a check
    // held by it runs again.
    if (
      pause.reason === "restarts" ||
      pause.reason === "check_broken" ||
      pause.reason === "environment"
    ) {
      const visit = this.s.active.find((v) => v.suspended && v.node === pause.node);
      if (visit) {
        visit.suspended = false;
        visit.restarts = 0;
        visit.heartbeatAt = this.now;
        this.reissue(visit);
      }
      return;
    }
    // A human saying "go on" gives a fresh budget: the node that caused the pause starts its failure
    // count over, and every node that has used up its attempts gets another `max_attempts` (a loop
    // runs through several nodes, so topping up only one would just pause again at the next). In a
    // fork only the paused branch is meant: its sibling did not ask for anything; and a pause at the
    // join is the join's, not the branches' that arrived at it.
    this.run(pause.node).consecutiveFailures = 0;
    const scope =
      pause.fork === undefined ? this.outsideBranchesOf(pause.node) : this.branchNodes(pause.fork);
    for (const spec of this.spec.nodes) {
      if (scope !== undefined && !scope.has(spec.slug) && spec.slug !== pause.node) continue;
      const run = this.run(spec.slug);
      if (run.attempt >= spec.max_attempts + run.extraAttempts)
        run.extraAttempts += spec.max_attempts;
    }
    if (pause.blocked) this.proceed(pause.blocked);
  }
}

/** Why a pipeline with an engine step is refused by a host that does not run engine steps. */
export const ENGINE_STEPS_OFF =
  "this pipeline has a step with engine, and this kodel does not run engine steps (they are not turned on here); nothing was written";

/** A run that has not started yet; `decide` fills it in on the `start` event. */
function emptyState(now: number): RunState {
  return {
    v: RECORD_VERSION,
    runId: "",
    epoch: FIRST_EPOCH,
    task: "",
    specHash: "",
    status: "running",
    startedAt: now,
    nodes: {},
    active: [],
    trail: [],
    pauses: [],
    nextVisitId: 1,
    seq: 0,
  };
}

/**
 * Apply one event to a run. A repeat of something that already happened changes nothing and says
 * so (`noop`); a request that makes no sense is an error and also changes nothing.
 */
/** Name the issuer as the owner of every piece of work a decision issues (`EngineOptions.workOwner`). */
function claimIssuedWork(state: RunState, effects: Effect[], owner: string): void {
  for (const effect of effects) {
    if (
      effect.type !== "run_command" &&
      effect.type !== "run_check" &&
      effect.type !== "run_host"
    ) {
      continue;
    }
    const visit = state.active.find((v) => v.node === effect.node && v.attempt === effect.attempt);
    if (visit !== undefined && !visit.suspended) visit.owner = owner;
  }
}

export function decide(
  spec: PipelineSpec,
  state: RunState | undefined,
  event: RunEvent,
  now: number,
  options: EngineOptions = {},
  facts?: RunFacts,
): Decision {
  if (event.type === "start") {
    if (state) return { ok: false, error: fail("NODE_NOT_RUNNING", "the run has already started") };
  } else if (!state) {
    return { ok: false, error: fail("NODE_NOT_RUNNING", "the run has not started") };
  }

  // A pipeline with an engine step on a host that does not run them: refused before anything, every
  // path alike (a tick changes nothing).
  const registry = options.registry ?? defaultRegistry();
  if (
    options.engineSteps === undefined &&
    (hasEngineSteps(spec, registry) ||
      (event.type === "pipeline_accepted" && hasEngineSteps(event.before, registry)))
  ) {
    if (event.type === "tick" && state) {
      return { ok: true, state, effects: [], journal: [], noop: true };
    }
    return { ok: false, error: fail("PIPELINE_INVALID", ENGINE_STEPS_OFF) };
  }

  // A host of an older epoch than the one that last wrote the run only reads it: the project moved on.
  const held = options.stamp?.epoch ?? FIRST_EPOCH;
  if (state) {
    try {
      assertEpoch(held, state.epoch, `run ${state.runId}`);
    } catch (error) {
      if (error instanceof KodelError) return { ok: false, error };
      throw error;
    }
  }
  const draft: RunState = state ? structuredClone(state) : emptyState(now);
  draft.epoch = Math.max(draft.epoch, held);
  if (event.type === "start") {
    draft.runId = event.runId;
    if (options.stamp !== undefined) draft.project = options.stamp.project;
    draft.task = event.task;
    draft.slug = event.slug ?? runSlug(undefined, event.task);
    draft.specHash = event.specHash;
    if (event.workdir !== undefined) draft.workdir = event.workdir;
    if (event.baseBranch !== undefined) draft.baseBranch = event.baseBranch;
    if (event.driverEngine !== undefined) draft.driverEngine = event.driverEngine;
    if (event.skills !== undefined && event.skills.length > 0) draft.skills = event.skills;
    if (event.pipelineFile !== undefined) draft.pipelineFile = event.pipelineFile;
    if (event.taskKey !== undefined) draft.taskKey = event.taskKey;
    if (event.history !== undefined) draft.history = event.history;
    if (event.engine !== undefined) draft.engineVersion = event.engine.version;
  }
  // Who may act (F2): checked on the run as it is, under the run's lock, before anything is decided.
  let grant: RoleGrant | undefined;
  if (state) {
    const checked = checkRoles(spec, state, event, options.personRoles, registry);
    if (!checked.ok) return { ok: false, error: checked.error };
    grant = checked.grant;
  }
  const machine = new Machine(spec, draft, now, options, facts);
  try {
    machine.apply(event);
    if (grant !== undefined) markGrant(machine.journal, grant);
    machine.settle();
    if (options.workOwner !== undefined) claimIssuedWork(draft, machine.effects, options.workOwner);
  } catch (error) {
    if (error instanceof KodelError) return { ok: false, error };
    if (error instanceof Repeat && state) {
      return { ok: true, state, effects: [], journal: [], noop: true };
    }
    throw error;
  }
  // Encoded before anything is returned, so a store cannot write half of a decision: a state or a
  // record the format of the run cannot hold refuses the whole decision.
  let encoded: { state: unknown; journal: Record<string, unknown>[] };
  try {
    encoded = {
      state: encodeRunState(draft),
      journal: machine.journal.map(
        (record) => encodeJournalRecord(record) as Record<string, unknown>,
      ),
    };
  } catch (error) {
    if (error instanceof KodelError) return { ok: false, error: withRunId(error, draft.runId) };
    throw error;
  }
  return {
    ok: true,
    state: draft,
    effects: machine.effects,
    journal: machine.journal,
    encoded,
    ...(machine.claimed === undefined ? {} : { claimed: machine.claimed }),
  };
}
