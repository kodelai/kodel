/**
 * The Queue as the node works it (TASK-NBWQ): which tasks are in it now, why a task of the Backlog is not, which ones
 * Autostart puts in, and the holds the node sets after a run that left its task open. Pure: the daemon reads the tasks,
 * the runs and the record, asks these, and writes what changed.
 */
import { addToQueue, type HoldKind, holdOf, holdTask } from "../queue/ops";
import type { QueueEntry, QueueRecord } from "../queue/record";
import type { AutostartSettings } from "../queue/settings";
import { blockedBy } from "../schedule/links";
import { type PriorityPlaces, priorityIndex } from "../schedule/rank";
import { autostartAdmits, type SourceAutostart } from "../task-autostart";
import {
  autostartOf,
  matchesRule,
  type ServeRunView,
  type ServeStartRule,
  type ServeTaskView,
} from "./plan";
import { type AdmissionPoint, personApproval } from "./points";

const OPEN_RUN = new Set(["running", "paused"]);

/** Why a task of the Backlog is not put in the Queue by Autostart: the first reason, in this order. */
export type WhyNot =
  | { why: "held"; kind: HoldKind; run?: string }
  | { why: "in_progress_elsewhere" }
  | { why: "blocked"; by: string[] }
  | { why: "needs_approval" }
  | { why: "no_rule" }
  | { why: "source_off" }
  | { why: "source_unstartable" }
  | { why: "source_unread" };

export interface QueueContext {
  /** The open tasks the node read, in the order of the Backlog (`place`). */
  tasks: readonly ServeTaskView[];
  runs: readonly ServeRunView[];
  start: readonly ServeStartRule[];
  admission?: AdmissionPoint;
  autostart?: Readonly<Record<string, SourceAutostart>>;
  /** Sources whose read had a problem this cycle. */
  incomplete_sources?: readonly string[];
  /** A source whose tasks the node cannot start (no runs, no provenance). */
  unstartable?: (source: string | undefined) => boolean;
}

/** A task with an open run of this checkout is at work, not in the Backlog. */
export function openRunOf(runs: readonly ServeRunView[], key: string): ServeRunView | undefined {
  return runs.find((r) => r.taskKey === key && r.foreign !== true && OPEN_RUN.has(r.status));
}

/** A task in `progress` that kodel never ran is someone's work outside kodel. */
const elsewhere = (task: ServeTaskView, runs: readonly ServeRunView[]): boolean =>
  task.state === "progress" && task.started_runs === 0 && !runs.some((r) => r.taskKey === task.key);

/** Whether the rules take the task once a person approved it, and whether it is approved for that rule. */
function ruleState(task: ServeTaskView, ctx: QueueContext): "ok" | "needs_approval" | "no_rule" {
  const admission = ctx.admission ?? personApproval;
  const any = ctx.start.find((rule) =>
    matchesRule(task, { ...rule.match, approval: "any" }, admission),
  );
  if (any === undefined) return "no_rule";
  const taken = ctx.start.find((rule) => matchesRule(task, rule.match, admission));
  return taken === undefined ? "needs_approval" : "ok";
}

/**
 * Why Autostart does not take this open task, or nothing when it may. The same rule picks the candidates, so the
 * window's marks and what Autostart does never part.
 */
export function whyNot(
  task: ServeTaskView,
  record: QueueRecord,
  ctx: QueueContext,
): WhyNot | undefined {
  const kind = holdOf(record, task.key);
  if (kind !== undefined) {
    const run = record.hold.find((h) => h.key === task.key)?.run;
    return { why: "held", kind, ...(run === undefined ? {} : { run }) };
  }
  if (task.source !== undefined && ctx.incomplete_sources?.includes(task.source) === true) {
    return { why: "source_unread" };
  }
  if (ctx.unstartable?.(task.source) === true) return { why: "source_unstartable" };
  if (elsewhere(task, ctx.runs)) return { why: "in_progress_elsewhere" };
  const by = blockedBy(task);
  if (by.length > 0) return { why: "blocked", by };
  const rule = ruleState(task, ctx);
  if (rule !== "ok") return { why: rule };
  if (!autostartAdmits(autostartOf(ctx.autostart, task), task)) return { why: "source_off" };
  return undefined;
}

/** One line for a mark, in the window's words; keys only, never a title. */
export function whyNotWords(why: WhyNot): string {
  switch (why.why) {
    case "held":
      return why.kind === "auto"
        ? "held: new task"
        : why.kind === "person"
          ? "held by you"
          : why.kind === "manager"
            ? "held by the manager"
            : why.kind === "pr_closed"
              ? "held: its pull request was closed unmerged"
              : // The run's id is the node's: a person reads what happened, and opens the task for the run.
                `held: last run ${why.kind === "run_failed" ? "failed" : why.kind === "run_cancelled" ? "cancelled" : "ended with the task open"}`;
    case "in_progress_elsewhere":
      return "in progress outside kodel";
    case "blocked":
      return `after ${why.by.join(", ")}`;
    case "needs_approval":
      return "needs approval";
    case "no_rule":
      return "no rule starts it";
    case "source_off":
      return "source off";
    case "source_unstartable":
      return "its source cannot start runs";
    case "source_unread":
      return "its source cannot be read now";
  }
}

/** The place of each open task in the Backlog: each source's own order, merged by the rank of the priority. */
export function backlogPlaces(
  tasks: readonly ServeTaskView[],
  priorities: readonly string[],
  places?: PriorityPlaces,
): Map<string, number> {
  const bySource = new Map<string, ServeTaskView[]>();
  for (const task of tasks) {
    const source = task.source ?? "";
    const list = bySource.get(source) ?? [];
    list.push(task);
    bySource.set(source, list);
  }
  // A task with no priority goes after those with one; ties keep the order of the sources.
  const rankOf = (task: ServeTaskView): number =>
    task.priority === undefined
      ? Number.POSITIVE_INFINITY
      : priorityIndex(priorities, task.priority, task.source, places);
  const heads = [...bySource.values()];
  const at = heads.map(() => 0);
  const out = new Map<string, number>();
  let place = 0;
  for (;;) {
    let best = -1;
    for (let i = 0; i < heads.length; i++) {
      const head = heads[i]?.[at[i] ?? 0];
      if (head === undefined) continue;
      const bestHead = best < 0 ? undefined : heads[best]?.[at[best] ?? 0];
      if (bestHead === undefined || rankOf(head) < rankOf(bestHead)) best = i;
    }
    if (best < 0) break;
    const head = heads[best]?.[at[best] ?? 0];
    if (head === undefined) break;
    out.set(head.key, place++);
    at[best] = (at[best] ?? 0) + 1;
  }
  return out;
}

export interface QueueMember {
  entry: QueueEntry;
  task: ServeTaskView;
  pinned: boolean;
}

/**
 * The tasks in the Queue now, in its order: the pinned ones in the order they were pinned, then by the place each got
 * when it was put in. A task is a member while it has an entry, is open, and has no run since it was put in.
 */
export function queueMembers(
  record: QueueRecord,
  tasks: readonly ServeTaskView[],
  runs: readonly ServeRunView[],
): QueueMember[] {
  const byKey = new Map(tasks.map((t) => [t.key, t] as const));
  const members: QueueMember[] = [];
  for (const entry of record.entries) {
    const task = byKey.get(entry.key);
    if (task === undefined || task.state === "done") continue;
    if (
      runs.some(
        (r) => r.taskKey === entry.key && r.foreign !== true && (r.startedAt ?? 0) >= entry.at,
      )
    ) {
      continue;
    }
    if (openRunOf(runs, entry.key) !== undefined) continue;
    members.push({ entry, task, pinned: record.pins.includes(entry.key) });
  }
  const pinIndex = (m: QueueMember) => {
    const i = record.pins.indexOf(m.entry.key);
    return i < 0 ? Number.POSITIVE_INFINITY : i;
  };
  return members.sort((a, b) => pinIndex(a) - pinIndex(b) || a.entry.place - b.entry.place);
}

/**
 * A member nothing holds back for long: it waits at most for a place or for a neighbour to end. One that waits for a
 * dependency, an approval or a rule, or that is someone's work outside kodel, does not count toward `min` and `size`.
 */
export function isActive(member: QueueMember, ctx: QueueContext, attempts?: number): boolean {
  const { task } = member;
  if (attempts !== undefined && attempts >= 3) return false;
  if (ctx.unstartable?.(task.source) === true) return false;
  if (elsewhere(task, ctx.runs)) return false;
  if (!member.pinned && blockedBy(task).length > 0) return false;
  return ruleState(task, ctx) === "ok";
}

export interface RefillAnswer {
  /** The keys to put in, in order. */
  add: string[];
  /** Active members now. */
  active: number;
  /** Why nothing is added; absent when keys are added. */
  why?: "off" | "enough" | "full" | "no_candidates";
}

/** The candidates of Autostart in the order of the Backlog: open tasks of the Backlog that nothing holds back. */
export function autostartCandidates(
  record: QueueRecord,
  ctx: QueueContext,
  places: ReadonlyMap<string, number>,
): ServeTaskView[] {
  const queued = new Set(record.entries.map((e) => e.key));
  return ctx.tasks
    .filter(
      (t) =>
        t.state !== "done" &&
        !queued.has(t.key) &&
        openRunOf(ctx.runs, t.key) === undefined &&
        whyNot(t, record, ctx) === undefined,
    )
    .sort(
      (a, b) =>
        (places.get(a.key) ?? Number.POSITIVE_INFINITY) -
        (places.get(b.key) ?? Number.POSITIVE_INFINITY),
    );
}

/**
 * What Autostart puts in the Queue now, without the Dispatcher: when fewer than `min` members are active, the first
 * candidates until `size` are. The Queue holds at most `2 × size` members in all.
 */
export function refillByOrder(
  record: QueueRecord,
  settings: AutostartSettings,
  members: readonly QueueMember[],
  candidates: readonly ServeTaskView[],
  ctx: QueueContext,
  attempts: (key: string) => number | undefined = () => undefined,
): RefillAnswer {
  const active = members.filter((m) => isActive(m, ctx, attempts(m.entry.key))).length;
  if (!settings.enabled) return { add: [], active, why: "off" };
  if (active >= settings.min) return { add: [], active, why: "enough" };
  const room = Math.min(settings.size - active, 2 * settings.size - members.length);
  if (room <= 0) return { add: [], active, why: "full" };
  if (candidates.length === 0) return { add: [], active, why: "no_candidates" };
  return { add: candidates.slice(0, room).map((t) => t.key), active };
}

/** Puts Autostart's keys in the Queue. */
export function applyRefill(
  record: QueueRecord,
  add: readonly string[],
  by: "autostart" | "dispatcher",
  at: number,
): QueueRecord {
  return add.length === 0 ? record : addToQueue(record, add, { by, at });
}

/**
 * The holds after runs: a run of a task the node sees open is watched; when a watched run ended and its task is still
 * open, the task is held once with the reason, and the run is no longer watched. A run that is not listed stays
 * watched (it may not be readable now); a closed task's pairs go with `pruneQueue`.
 */
export function holdsAfterRuns(
  record: QueueRecord,
  runs: readonly ServeRunView[],
  openTasks: ReadonlySet<string>,
  at: number,
): QueueRecord {
  let out = record;
  const watched = new Set(out.watch.map((w) => w.run));
  const added = runs.filter(
    (r) =>
      r.taskKey !== undefined &&
      r.foreign !== true &&
      OPEN_RUN.has(r.status) &&
      !watched.has(r.runId),
  );
  if (added.length > 0) {
    out = {
      ...out,
      watch: [
        ...out.watch,
        ...added.map((r) => ({ key: r.taskKey as string, run: r.runId })),
      ].slice(-1_000),
    };
  }
  const byId = new Map(runs.map((r) => [r.runId, r] as const));
  for (const w of [...out.watch]) {
    const run = byId.get(w.run);
    if (run === undefined || OPEN_RUN.has(run.status)) continue;
    out = { ...out, watch: out.watch.filter((x) => x.run !== w.run) };
    if (!openTasks.has(w.key)) continue;
    const why =
      run.status === "failed"
        ? "run_failed"
        : run.status === "canceled"
          ? "run_cancelled"
          : "run_ended_open";
    out = holdTask(out, w.key, { why, run: w.run, at });
  }
  return out;
}
