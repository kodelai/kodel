/**
 * The two events of a node (`docs/telemetry.md`): the summary of a day and the first run. Counts only: from the journal
 * of a run are read the kind of each record, its time, the kind of a step or check and an error's code; no text.
 */
import {
  type AgentEnd,
  BUILTIN_PLUGINS,
  CODES,
  type Duration,
  durationBand,
  ENGINES,
  type Feature,
  known,
  OUTCOMES,
  type Outcome,
  type PropsOf,
  projectCountBand,
  RUN_STARTERS,
  type RunTask,
} from "@kodel-ai/node-client/telemetry";
import { runResult } from "./result";

export const DAY_MS = 86_400_000;
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The part of a journal's record the counts read. */
export interface JournalLine {
  event: string;
  ts: number;
  [field: string]: unknown;
}

export interface RunFacts {
  startedAt: number;
  finishedAt?: number;
  engine?: string;
  task: RunTask;
  journal: readonly JournalLine[];
  /** The kind of each step, by its slug. */
  kinds: ReadonlyMap<string, string>;
}

export interface NodeFacts {
  projects: number;
  features: readonly Feature[];
  /** The ids of the plugins turned on; only kodel's own are named. */
  plugins: readonly string[];
  /** The starts of automations that ended, those asked for before the person agreed left out. */
  automations: readonly { at: number; outcome: string }[];
  /** The sessions of agents started since the person agreed that are over. */
  agents: readonly { at: number; end: AgentEnd }[];
  /** The tasks of kodel's own tracker, by what happened to them since the person agreed. */
  tasks: readonly { at: number; what: "person" | "agent" | "done" }[];
  engines: { found: readonly string[]; signedOut: readonly string[] };
}

const bump = (counts: Record<string, number>, word: string) => {
  counts[word] = (counts[word] ?? 0) + 1;
};

const starterOf = (journal: readonly JournalLine[]): string => {
  const origin = journal.find((r) => r.event === "run_started")?.origin as
    | { by?: unknown; via?: unknown }
    | undefined;
  return origin === undefined
    ? "unattended"
    : known(RUN_STARTERS, `${String(origin.by)}_${String(origin.via)}`);
};

const outcomeOf = (
  journal: readonly JournalLine[],
): { outcome: Outcome; at: number } | undefined => {
  const end = journal.findLast((r) => r.event === "run_finished");
  const outcome = OUTCOMES.find((o) => o === end?.status);
  return end === undefined || outcome === undefined ? undefined : { outcome, at: end.ts };
};

/** What a record opens or answers for the person: a gate of a step, or a pause at it. */
const waitKey = (r: JournalLine): string | undefined =>
  r.event === "gate_waiting" || r.event === "gate_decided"
    ? `gate ${String(r.node)}`
    : r.event === "run_paused" || r.event === "run_resumed"
      ? `pause ${String(r.node)}`
      : undefined;

export function daySummary(
  day: string,
  runs: readonly RunFacts[],
  node: NodeFacts,
): PropsOf<"daily_summary"> {
  const from = Date.parse(day);
  const to = from + DAY_MS;
  const ended: Record<string, number> = {};
  const startedBy: Record<string, number> = {};
  const durations: Record<string, number> = {};
  const waits: Record<string, number> = {};
  const decisions: Record<string, number> = {};
  const engines: Record<string, number> = {};
  const results: Record<string, number> = {};
  const runTasks: Record<string, number> = {};
  const steps: Record<string, number> = {};
  const checks: Record<string, number> = {};
  const failed: Record<string, number> = {};
  const errors: Record<string, number> = {};
  let waiting = 0;
  let gates = 0;
  let repeats = 0;
  for (const run of runs) {
    const open = new Map<string, number>();
    for (const r of run.journal) {
      if (r.ts >= to) continue;
      const today = r.ts >= from;
      const key = waitKey(r);
      if (key !== undefined && (r.event === "gate_waiting" || r.event === "run_paused")) {
        open.set(key, r.ts);
        if (today && r.event === "gate_waiting") gates++;
      } else if (key !== undefined) {
        const since = open.get(key);
        open.delete(key);
        if (!today) continue;
        if (since !== undefined) bump(waits, durationBand(r.ts - since));
        if (r.event === "gate_decided") bump(decisions, String(r.decision));
      } else if (r.event === "run_finished") open.clear();
      if (!today) continue;
      if (r.event === "node_entered" && typeof r.attempt === "number" && r.attempt > 1) repeats++;
      else if (r.event === "node_finished") {
        bump(steps, run.kinds.get(String(r.node)) ?? "other");
      } else if (r.event === "check_finished") {
        bump(checks, String(r.kind));
        if (r.passed !== true) bump(failed, String(r.kind));
      } else if (r.event === "call_refused") bump(errors, String(r.code));
    }
    if (open.size > 0) waiting++;
    const end = outcomeOf(run.journal);
    if (end === undefined || end.at < from || end.at >= to) continue;
    bump(ended, end.outcome);
    bump(startedBy, starterOf(run.journal));
    bump(durations, durationBand(end.at - run.startedAt));
    bump(engines, run.engine ?? "other");
    bump(runTasks, run.task);
    if (end.outcome === "completed") bump(results, runResult(run.journal, run.kinds));
  }
  const automations: Record<string, number> = {};
  for (const { at, outcome } of node.automations)
    if (at >= from && at < to) bump(automations, outcome);
  const agents: Record<string, number> = {};
  for (const { at, end } of node.agents) if (at >= from && at < to) bump(agents, end);
  const created: Record<string, number> = {};
  let done = 0;
  for (const { at, what } of node.tasks) {
    if (at < from || at >= to) continue;
    if (what === "done") done++;
    else bump(created, what);
  }
  const named = (names: readonly string[]) => [...new Set(names.map((n) => known(ENGINES, n)))];
  const own = BUILTIN_PLUGINS.filter((p) => node.plugins.includes(p));
  return {
    day,
    runs: ended,
    waiting,
    started_by: startedBy,
    durations,
    waits,
    gates,
    decisions,
    repeats,
    engines,
    results,
    run_tasks: runTasks,
    tasks_created: created,
    tasks_done: done,
    agents,
    engines_found: named(node.engines.found),
    engines_signed_out: named(node.engines.signedOut),
    automations,
    steps,
    checks,
    checks_failed: failed,
    errors,
    features: node.features,
    plugins: own,
    other_plugins: new Set(node.plugins).size - own.length,
    projects: projectCountBand(node.projects),
  };
}

/** The first run that ended among those started since the person agreed. */
export function firstRun(runs: readonly RunFacts[]): PropsOf<"first_run_finished"> | undefined {
  const first = runs
    .flatMap((run) => {
      const end = outcomeOf(run.journal);
      return end === undefined ? [] : [{ run, end }];
    })
    .sort((a, b) => a.end.at - b.end.at)[0];
  if (first === undefined) return undefined;
  const code = first.run.journal.findLast((r) => r.event === "call_refused")?.code;
  const duration: Duration = durationBand(first.end.at - first.run.startedAt);
  return {
    outcome: first.end.outcome,
    duration,
    engine: known(["claude", "codex", "opencode"] as const, first.run.engine),
    ...(code === undefined ? {} : { code: known(CODES, code) }),
  };
}
