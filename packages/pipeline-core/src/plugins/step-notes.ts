/**
 * What plugins set on the steps of a run, as its journal keeps it (TASK-RDET part 4): the facts of a step by
 * `(plugin, key)`, folded over the step's visit; the latest status of a step and of the run; and the rules that keep
 * the journal small — a status only when it changed, facts only by the keys that changed, a budget of bytes per
 * `(run, plugin)` for each. Pure: the host reads the journal and writes what these say.
 */
import { stableJson } from "../canonical";
import { type RichText, readRich } from "../rich-text";
import type { JournalRecord, RunEvent } from "../run";

/** The bytes of the run's journal a plugin's statuses and facts may take, each. */
export const PLUGIN_NOTE_BUDGET = { status: 256 * 1024, facts: 1024 * 1024 } as const;

const size = (r: JournalRecord): number => new TextEncoder().encode(JSON.stringify(r)).length;

/** The attempts of the visit of `node` that `attempt` belongs to. */
export function visitAttemptsOf(
  journal: readonly JournalRecord[],
  node: string,
  attempt: number,
): number[] {
  const entered = journal.filter((r) => r.event === "node_entered" && r.node === node);
  const visit = entered.find((r) => r.attempt === attempt)?.visit;
  if (visit === undefined) return [attempt];
  return entered.flatMap((r) =>
    r.visit === visit && typeof r.attempt === "number" ? [r.attempt] : [],
  );
}

/** A plugin's facts of a step now: its `step_facts` over the step's visit, folded (`null` removes a key). */
export function stepFactsOf(
  journal: readonly JournalRecord[],
  node: string,
  plugin: string,
  attempt?: number,
): Record<string, unknown> {
  const last = attempt ?? lastAttempt(journal, node);
  if (last === undefined) return {};
  const attempts = new Set(visitAttemptsOf(journal, node, last));
  const out: Record<string, unknown> = {};
  for (const r of journal) {
    if (r.event !== "step_facts" || r.node !== node || r.plugin !== plugin) continue;
    if (typeof r.attempt !== "number" || !attempts.has(r.attempt)) continue;
    const set = r.set as Record<string, unknown> | undefined;
    for (const [k, v] of Object.entries(set ?? {})) {
      if (v === null) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

function lastAttempt(journal: readonly JournalRecord[], node: string): number | undefined {
  let last: number | undefined;
  for (const r of journal)
    if (r.event === "node_entered" && r.node === node && typeof r.attempt === "number")
      last = r.attempt;
  return last;
}

/** The latest status of a step by a plugin (or of the run: `of: "run"`), as kept. */
export function stepStatusOf(
  journal: readonly JournalRecord[],
  node: string,
  plugin: string,
  of: "step" | "run" = "step",
): RichText | undefined {
  for (let i = journal.length - 1; i >= 0; i--) {
    const r = journal[i] as JournalRecord;
    if (r.event !== "step_status" || r.node !== node || r.plugin !== plugin) continue;
    if ((r.of === "run" ? "run" : "step") !== of) continue;
    return readRich(r, plugin);
  }
  return undefined;
}

/**
 * The run's status: the newest `ctx.run.status` the owner of an open step set; without one, the newest status the
 * owner of a step set on its step. `owner` says whether a plugin owns a node (its kind is the plugin's).
 */
export function runStatusOf(
  journal: readonly JournalRecord[],
  owner: (node: string, plugin: string) => boolean,
): { plugin: string; status: RichText } | undefined {
  let step: { plugin: string; status: RichText } | undefined;
  for (let i = journal.length - 1; i >= 0; i--) {
    const r = journal[i] as JournalRecord;
    if (r.event !== "step_status" || typeof r.node !== "string" || typeof r.plugin !== "string")
      continue;
    if (!owner(r.node, r.plugin)) continue;
    const status = readRich(r, r.plugin);
    if (status === undefined) continue;
    if (r.of === "run") return { plugin: r.plugin, status };
    step ??= { plugin: r.plugin, status };
  }
  return step;
}

/**
 * What of a plugin's note the journal takes: the status when it changed and the plugin's budget has room; the facts by
 * the keys whose value changed. `undefined`: nothing to write.
 */
export function pluginNoteKept(
  journal: readonly JournalRecord[],
  event: RunEvent,
): RunEvent | undefined {
  if (event.type === "plugin_status") {
    const used = journal
      .filter((r) => r.event === "step_status" && r.plugin === event.plugin)
      .reduce((n, r) => n + size(r), 0);
    if (used >= PLUGIN_NOTE_BUDGET.status) return undefined;
    const last = stepStatusOf(journal, event.node, event.plugin, event.of);
    if (
      last !== undefined &&
      stableJson(last) === stableJson(readRich(event.status, event.plugin) ?? {})
    )
      return undefined;
    return event;
  }
  if (event.type === "plugin_facts") {
    const used = journal
      .filter((r) => r.event === "step_facts" && r.plugin === event.plugin)
      .reduce((n, r) => n + size(r), 0);
    if (used >= PLUGIN_NOTE_BUDGET.facts) return undefined;
    const now = stepFactsOf(journal, event.node, event.plugin, event.attempt);
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(event.set)) {
      const had = Object.hasOwn(now, k);
      if (v === null ? had : !had || stableJson(now[k]) !== stableJson(v)) set[k] = v;
    }
    return Object.keys(set).length === 0 ? undefined : { ...event, set };
  }
  return event;
}

/** Whether a plugin's budget of statuses or facts in the run is spent (for `kodel plugin doctor` and its card). */
export function pluginNotesSpent(
  journal: readonly JournalRecord[],
  plugin: string,
): ("status" | "facts")[] {
  const used = (event: string) =>
    journal
      .filter((r) => r.event === event && r.plugin === plugin)
      .reduce((n, r) => n + size(r), 0);
  return [
    ...(used("step_status") >= PLUGIN_NOTE_BUDGET.status ? ["status" as const] : []),
    ...(used("step_facts") >= PLUGIN_NOTE_BUDGET.facts ? ["facts" as const] : []),
  ];
}
