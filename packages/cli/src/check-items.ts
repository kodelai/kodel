/**
 * The checks of each attempt of a run's steps, as a person reads them on a step's card (`CheckItem` of
 * `@kodel-ai/run-feed`): what the journal says each check did, where the run is now (which check runs), and the
 * pipeline (which checks the step has, the ones its kind adds included, so the ones ahead show too).
 *
 * The feed of a run and the gate page both read it, so the window and the terminal tell one story.
 */
import {
  checkIdOf,
  DEFAULT_MAX_ROUNDS,
  ENGINE_OPTIONS,
  type JournalRecord,
  type NodeSpec,
  type PipelineSpec,
  type RunState,
} from "@kodel-ai/pipeline-core";
import type { CheckFinding, CheckItem, CheckRound } from "@kodel-ai/run-feed";

export interface CheckItemsInput {
  spec: PipelineSpec;
  journal: readonly JournalRecord[];
  state: Pick<RunState, "status" | "active" | "nodes">;
  /** What commands and checks printed, by the `output.ref` of their records. */
  outputs?: ReadonlyMap<string, string>;
  /** What reviewers reported, by `reviewKey` of the attempt's check and the round. */
  reviews?: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  now?: number;
}

/** The key of one round's report of a check judged in rounds, in `CheckItemsInput.reviews`. */
export const reviewKey = (node: string, attempt: number, index: number, round: number) =>
  `${node}:${attempt}:${index}:${round}`;

/**
 * The rounds whose reports a card shows: the last round of each attempt's check judged in rounds, by the journal's
 * `check_round` records and the index its `check_finished` gives the check.
 */
export function lastReviewRounds(
  journal: readonly JournalRecord[],
): { node: string; attempt: number; index: number; round: number }[] {
  const index = new Map<string, number>();
  const last = new Map<string, number>();
  for (const r of journal) {
    if (typeof r.node !== "string" || typeof r.attempt !== "number") continue;
    const id = typeof r.check_id === "string" ? r.check_id : undefined;
    if (id === undefined) continue;
    const key = `${r.node}:${r.attempt}:${id}`;
    if (r.event === "check_finished" && typeof r.index === "number") index.set(key, r.index);
    if (r.event === "check_round" && typeof r.round === "number") last.set(key, r.round);
  }
  const out: { node: string; attempt: number; index: number; round: number }[] = [];
  for (const [key, round] of last) {
    const at = index.get(key);
    if (at === undefined) continue;
    const [node, attempt] = key.split(":");
    if (node !== undefined && attempt !== undefined) {
      out.push({ node, attempt: Number(attempt), index: at, round });
    }
  }
  return out;
}

/** The most rows of a round a card carries. */
const FINDINGS = 50;

/** A reviewer's row as a card shows it; none without a description. */
function findingOf(row: Record<string, unknown>): CheckFinding[] {
  const description = text(row.description);
  if (description === undefined) return [];
  const id = text(row.id);
  const severity = text(row.severity);
  const location = text(row.location);
  return [
    {
      ...(id === undefined ? {} : { id }),
      ...(severity === undefined ? {} : { severity }),
      ...(location === undefined ? {} : { location }),
      description,
    },
  ];
}

/** The most of what a check printed that its card carries: its tail. The rest is behind the full log. */
const TAIL = 4 * 1024;

const TERMINAL = new Set(["completed", "failed", "canceled"]);

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;
const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;

/** Where a check's or a command's output is kept, from its record. */
export function outputRefOf(
  r: JournalRecord,
): { ref: string; bytes: number; truncated: boolean } | undefined {
  const o = rec(r.output);
  const ref = text(o?.ref);
  if (ref === undefined) return undefined;
  return { ref, bytes: num(o?.bytes) ?? 0, truncated: o?.truncated === true };
}

const LABELS: Record<string, string> = {
  diff: "Diff",
  command: "Command",
  result: "Result report",
  agent: "Review",
  attachment: "Attachment",
  pr_current: "Pull request current",
  ci_green: "CI",
};

/** A check's name in a word or two, by its kind. */
export function checkLabel(kind: string): string {
  return LABELS[kind] ?? (kind.startsWith("plugin") ? "Plugin checks" : kind);
}

/** What exactly a check looks at, from its declared parameters. */
export function checkWhat(kind: string, params: Record<string, unknown>): string | undefined {
  switch (kind) {
    case "diff": {
      const paths = Array.isArray(params.paths)
        ? params.paths.filter((p) => typeof p === "string")
        : [];
      return paths.length ? paths.join(", ") : undefined;
    }
    case "command":
      return text(params.command);
    case "agent":
      return ["agent", text(params.model)].filter(Boolean).join(" · ");
    case "attachment":
      return text(params.name);
    case "result":
      return "the agent's report";
    default:
      return text(params.step);
  }
}

interface Attempt {
  node: string;
  attempt: number;
  enteredAt: number;
  /** The record of the visit's first entry (not a rework inside it): rounds count from there. */
  visitSeq: number;
  /** When the last thing of the attempt happened: a running check began then. */
  lastAt: number;
  command?: JournalRecord;
  checks: Map<number, JournalRecord>;
  /** `check_round` marks that settle a check without running it, by check id. */
  marks: Map<string, "accepted" | "stopped">;
  /** Checks a person overrode (TASK-S8RK) for this attempt, by index: the reason they gave, or none. */
  overridden: Map<number, string | undefined>;
  finished?: JournalRecord;
  lastSeq: number;
}

/**
 * The checks of every attempt of the run, by `<node>:<attempt>`. An attempt whose step has no check and is no
 * command step has none.
 */
export function stepChecks(input: CheckItemsInput): Map<string, CheckItem[]> {
  const attempts = new Map<string, Attempt>();
  const current = new Map<string, number>();
  const visitStart = new Map<string, number>();
  const rounds: Array<{ seq: number; id: string; round: CheckRound }> = [];
  /** The check each question of the engine asks about. */
  const askedOf = new Map<string, string>();
  /** The checks an agent the project lets decide accepted, not the person. */
  const byAgent = new Set<string>();
  for (const r of input.journal) {
    if (typeof r.node !== "string") continue;
    if (r.event === "check_round") {
      const id = text(r.check_id);
      const round = num(r.round);
      if (id !== undefined && round !== undefined && typeof r.passed === "boolean") {
        rounds.push({
          seq: r.seq,
          id,
          round: { round, passed: r.passed, findings: num(r.findings) ?? 0 },
        });
      }
    }
    const n = num(r.attempt) ?? current.get(r.node);
    if (n === undefined) continue;
    const key = `${r.node}:${n}`;
    let a = attempts.get(key);
    if (r.event === "node_entered") {
      current.set(r.node, n);
      if (r.rework !== true) visitStart.set(r.node, r.seq);
    }
    if (!a) {
      if (r.event !== "node_entered") continue;
      a = {
        node: r.node,
        attempt: n,
        enteredAt: r.ts,
        visitSeq: visitStart.get(r.node) ?? r.seq,
        lastAt: r.ts,
        checks: new Map(),
        marks: new Map(),
        overridden: new Map(),
        lastSeq: r.seq,
      };
      attempts.set(key, a);
    }
    a.lastSeq = r.seq;
    switch (r.event) {
      case "agent_completed":
        a.lastAt = r.ts;
        break;
      case "command_finished":
        a.command = r;
        a.lastAt = r.ts;
        break;
      case "check_finished": {
        const index = num(r.index);
        if (index !== undefined) a.checks.set(index, r);
        a.lastAt = r.ts;
        break;
      }
      case "check_round": {
        const id = text(r.check_id);
        if (id === undefined) break;
        if (r.accepted_by_person === true) a.marks.set(id, "accepted");
        else if (r.stopped_by_author === true) a.marks.set(id, "stopped");
        a.lastAt = r.ts;
        break;
      }
      case "question_opened": {
        const id = text(r.check_id);
        if (r.from === "engine" && typeof r.question === "string" && id !== undefined)
          askedOf.set(r.question, id);
        break;
      }
      case "question_answered": {
        const id = typeof r.question === "string" ? askedOf.get(r.question) : undefined;
        const answer = Array.isArray(r.answers) ? rec(r.answers[0]) : undefined;
        if (id !== undefined && answer?.option === ENGINE_OPTIONS.accept) {
          a.marks.set(id, "accepted");
          if (r.decided_by === "agent") byAgent.add(`${a.node}:${a.attempt}:${id}`);
        }
        break;
      }
      case "check_overridden": {
        const index = num(r.index);
        if (index !== undefined) a.overridden.set(index, text(r.reason));
        break;
      }
      case "check_passed_over": {
        // An attempt after the override goes past the check: it keeps the reason given then, if this card knows it.
        const index = num(r.index);
        if (index !== undefined && !a.overridden.has(index)) {
          let reason: string | undefined;
          for (const other of attempts.values()) {
            if (other.node === a.node) reason = other.overridden.get(index) ?? reason;
          }
          a.overridden.set(index, reason);
        }
        a.lastAt = r.ts;
        break;
      }
      case "node_finished":
        a.finished = r;
        break;
    }
  }

  const out = new Map<string, CheckItem[]>();
  const runOver = TERMINAL.has(input.state.status);
  const now = input.now ?? Date.now();
  for (const [key, a] of attempts) {
    const node = (input.spec.nodes ?? []).find((x) => x.slug === a.node);
    const visit = (input.state.active ?? []).find(
      (v) => v.node === a.node && v.attempt === a.attempt,
    );
    const open = a.finished === undefined && !runOver;
    const running =
      open && visit?.phase === "checks" && visit.suspended !== true ? visit.checkIndex : undefined;
    const items: CheckItem[] = [];
    if (node?.kind === "command" || a.command !== undefined) {
      items.push(commandItem(a, node, open && visit?.phase === "engine", input, now));
    }
    const declared = node?.checks ?? [];
    // A check the journal has that the pipeline no longer lists (a change of it) still shows.
    const count = Math.max(declared.length, ...[...a.checks.keys()].map((i) => i + 1));
    let failedBefore = items.some((i) => i.status === "failed");
    for (let index = 0; index < count; index++) {
      const spec = declared[index];
      const fact = a.checks.get(index);
      const kind = spec?.kind ?? text(fact?.kind) ?? "check";
      const id =
        (node ? checkIdOf(node, index) : undefined) ??
        text(fact?.check_id) ??
        `${a.node}/${kind}#${index + 1}`;
      const what = spec ? checkWhat(kind, spec.params ?? {}) : text(fact?.command);
      const item: CheckItem = {
        id,
        index,
        kind,
        label: checkLabel(kind),
        ...(what === undefined ? {} : { what }),
        status: "next",
        for: "step",
      };
      const mark = a.marks.get(id);
      const overridden = a.overridden.has(index);
      if (fact !== undefined) {
        fill(item, fact, input.outputs);
        item.status = fact.passed === true ? "passed" : "failed";
        const env = rec(fact.env);
        if (fact.passed !== true && typeof env?.code === "string") {
          // The environment kept the check from judging: no failure of the attempt. While the run waits at it the line
          // is Paused; after the resume it runs again, and a step skipped or a run ended there never judged it. The
          // plugin's words and its link are the step's block of the environment, not this line.
          const held = open && visit?.suspended === true && visit.checkIndex === index;
          const why = `${text(env.plugin) ?? "The plugin"} needs you (${env.code})`;
          if (held) {
            item.status = "paused";
            item.reason = why;
          } else if (running === index) {
            item.status = "running";
            delete item.reason;
          } else {
            item.status = "not_run";
            item.reason = why;
          }
        }
      }
      if (overridden && fact?.passed !== true) {
        // A person accepted the check as it is: neither a pass nor a failure of the attempt.
        const why = a.overridden.get(index);
        item.status = "overridden";
        item.reason = why === undefined ? "Overridden by a person" : `Overridden: ${why}`;
      } else if (mark === "accepted" && fact?.passed === false) {
        // Taken as it is after its last round: why it failed stays to read.
        item.status = "overridden";
        const who = byAgent.has(`${a.node}:${a.attempt}:${id}`) ? "an agent" : "a person";
        item.reason = [`Accepted by ${who}`, item.reason].filter(Boolean).join(": ");
      } else if (fact === undefined) {
        settleUnrun(item, mark, running === index, open, failedBefore, a, now);
      }
      const limited = spec ? roundsLimit(kind, spec.params ?? {}, a.node, id, input) : undefined;
      const history = rounds
        .filter((x) => x.id === id && x.seq >= a.visitSeq && x.seq <= a.lastSeq)
        .map((x) => x.round);
      const lastRound = history.at(-1)?.round;
      const rows =
        lastRound === undefined
          ? undefined
          : input.reviews?.get(reviewKey(a.node, a.attempt, index, lastRound));
      if (rows !== undefined && rows.length > 0) {
        item.findings = rows.flatMap(findingOf).slice(0, FINDINGS);
      }
      if (limited !== undefined || history.length > 0) {
        const done = history.at(-1)?.round ?? 0;
        item.rounds = {
          current:
            item.status === "running" || item.status === "next" ? done + 1 : Math.max(done, 1),
          max: limited ?? DEFAULT_MAX_ROUNDS,
          history,
        };
      }
      if (item.status === "failed") failedBefore = true;
      items.push(item);
    }
    if (items.length) out.set(key, items);
  }
  return out;
}

/** Where a check with no result of its own in an attempt stands: settled by a mark, running, ahead or not run. */
function settleUnrun(
  item: CheckItem,
  mark: "accepted" | "stopped" | undefined,
  running: boolean,
  open: boolean,
  failedBefore: boolean,
  a: Attempt,
  now: number,
): void {
  if (mark === "accepted") {
    item.status = "overridden";
    item.reason = "Accepted by a person when its rounds ran out";
  } else if (mark === "stopped") {
    item.status = "not_run";
    item.reason = "Rounds stopped by the author";
  } else if (running) {
    item.status = "running";
    item.startedAt = new Date(a.lastAt).toISOString();
    item.durationMs = Math.max(0, now - a.lastAt);
  } else if (!open) {
    item.status = "not_run";
    item.reason = failedBefore
      ? "A previous check failed"
      : a.finished === undefined
        ? "The run ended before it"
        : "The step ended before it";
  }
}

/** The most rounds a check judged in rounds gets now, extra ones granted by a person included. */
function roundsLimit(
  kind: string,
  params: Record<string, unknown>,
  node: string,
  id: string,
  input: CheckItemsInput,
): number | undefined {
  const judged = kind === "agent" || typeof params.max_rounds === "number";
  if (!judged) return undefined;
  const max = num(params.max_rounds) ?? DEFAULT_MAX_ROUNDS;
  return max + (input.state.nodes?.[node]?.extraRounds?.[id] ?? 0);
}

function fill(
  item: CheckItem,
  r: JournalRecord,
  outputs: ReadonlyMap<string, string> | undefined,
): void {
  const ms = num(r.duration_ms);
  if (ms !== undefined) {
    item.durationMs = ms;
    item.startedAt = new Date(r.ts - ms).toISOString();
  }
  const reason = text(r.reason);
  if (r.passed !== true && reason !== undefined) item.reason = reason;
  const command = text(r.command);
  if (command !== undefined) item.command = command;
  const exit = num(r.exit);
  if (exit !== undefined) item.exitCode = exit;
  const kept = outputRefOf(r);
  if (kept) {
    item.output = { bytes: kept.bytes, truncated: kept.truncated };
    const printed = outputs?.get(kept.ref);
    if (printed !== undefined && printed !== "") {
      item.outputTail = printed.length > TAIL ? printed.slice(-TAIL) : printed;
    }
  }
  const usage = rec(r.usage);
  if (usage) {
    const tokens =
      num(usage.total) ?? ((num(usage.input) ?? 0) + (num(usage.output) ?? 0) || undefined);
    const costUsd = num(usage.usd);
    if (tokens !== undefined || costUsd !== undefined) {
      item.usage = {
        ...(tokens === undefined ? {} : { tokens }),
        ...(costUsd === undefined ? {} : { costUsd }),
      };
    }
  }
}

/** The command of a command step: the first check of its card. */
function commandItem(
  a: Attempt,
  node: NodeSpec | undefined,
  working: boolean,
  input: CheckItemsInput,
  now: number,
): CheckItem {
  const command = text(node?.params?.command);
  const item: CheckItem = {
    id: `${a.node}/command`,
    index: -1,
    kind: "step",
    label: "Command",
    ...(command === undefined ? {} : { what: command, command }),
    status: "next",
    for: "step",
  };
  const r = a.command;
  if (r !== undefined) {
    fill(item, r, input.outputs);
    item.status = r.passed === true ? "passed" : "failed";
  } else if (working) {
    item.status = "running";
    item.startedAt = new Date(a.enteredAt).toISOString();
    item.durationMs = Math.max(0, now - a.enteredAt);
  } else if (a.finished !== undefined) {
    // It ended with no result of its own (a timeout, the process gone): the step's failure is its.
    item.status = a.finished.status === "passed" ? "passed" : "failed";
    const reason = text(a.finished.reason);
    if (reason !== undefined && item.status === "failed") item.reason = reason;
  } else if (TERMINAL.has(input.state.status)) {
    item.status = "not_run";
    item.reason = "The run ended before it";
  }
  return item;
}

/** What one check of an attempt printed, whole, as the node kept it; `bytes` and `truncated` from its record. */
export interface CheckOutput {
  text: string;
  bytes: number;
  truncated: boolean;
}

/**
 * The output of one check of one attempt (`index`), or of a command step's own command (`"command"`): the latest
 * record of it in the journal, read by its `output.ref`. Undefined when there is no such check, or it kept nothing.
 */
export async function readCheckOutput(
  run: {
    journal(): Promise<JournalRecord[]>;
    keptOutput?(ref: string): Promise<string | undefined>;
  },
  node: string,
  attempt: number,
  index: number | "command",
): Promise<CheckOutput | undefined> {
  if (!run.keptOutput) return undefined;
  const journal = await run.journal();
  const found = journal.findLast(
    (r) =>
      r.node === node &&
      r.attempt === attempt &&
      (index === "command"
        ? r.event === "command_finished"
        : r.event === "check_finished" && r.index === index),
  );
  const kept = found ? outputRefOf(found) : undefined;
  if (kept === undefined) return undefined;
  const printed = await run.keptOutput(kept.ref);
  return printed === undefined
    ? undefined
    : { text: printed, bytes: kept.bytes, truncated: kept.truncated };
}

/** The `{index}` of the output route: a check's place, or `command`; undefined for anything else. */
export function checkIndexOf(value: string): number | "command" | undefined {
  if (value === "command") return value;
  return /^(0|[1-9]\d{0,3})$/.test(value) ? Number(value) : undefined;
}
