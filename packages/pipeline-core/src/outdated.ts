/**
 * What became outdated (TASK-S8RK, step 1). Every result of a check bound to the working tree and of a command step
 * carries the tree it ran on, and the checks phase it belongs to ends with the tree it left (`checks_settled`). A
 * result is outdated when the tree now is not the tree of its phase (D-13): a check that writes files itself (a
 * coverage report, test snapshots) does not outdate itself or its neighbours, since the phase's tree already holds
 * what it wrote. Any change outdates every result bound to the tree (D-7). A result of a check bound to an attachment
 * is outdated when a later version of that attachment was written; one bound to a commit, or to nothing, never is
 * here. Pure: the caller takes the tree, the journal says the rest.
 */
import { attachmentRecordOf } from "./attachments";
import { isTreeId } from "./changes";
import type { JournalRecord } from "./run";

/** The version of an attachment a check judged (`check_finished.attachment`). */
export interface AttachmentStamp {
  name: string;
  version: number;
  sha256: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const NAME_MAX = 200;

/** The stamp as the journal may hold it, or nothing for a value that is not one. */
export function cleanAttachmentStamp(value: unknown): AttachmentStamp | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, version, sha256 } = value as Record<string, unknown>;
  if (typeof name !== "string" || name.length === 0 || name.length > NAME_MAX) return undefined;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
  if (typeof sha256 !== "string" || !HEX64.test(sha256)) return undefined;
  return { name, version, sha256 };
}

/** One result whose freshness was looked at: a check of a step, or the work of a command step (no `index`). */
export interface ResultRef {
  node: string;
  attempt: number;
  /** The check's place among the node's checks; absent for the work of a command step. */
  index?: number;
  kind?: string;
  check_id?: string;
  params_hash?: string;
  bound: "tree" | "attachment";
  /** What it stands on: the tree of its phase, or `<name>@<version>` of the attachment it judged. */
  ranOn?: string;
  /** How long it took when it last ran, so a screen can tell the quick ones. */
  durationMs?: number;
  /** It last ran in a re-run at a gate (`rerun_finished`, TASK-S8RK step 3). */
  rerun?: true;
  /**
   * That re-run failed: the run no longer stands on a passing result, so it is listed with the outdated ones and an
   * approval past it takes a reason, whatever the tree.
   */
  failed?: true;
  /** Another branch of a fork wrote while that re-run ran (`rerun_finished.others_wrote`). */
  othersWrote?: true;
  /** It may run again at a gate (`CheckHandler.rerunnable`, `NodeHandler.rerunnable`); set by the host that knows. */
  rerunnable?: true;
}

export interface OutdatedReport {
  /** Results whose tree or attachment changed since, or whose check's definition did (D-20); oldest first. */
  outdated: ResultRef[];
  /** Results of a phase whose tree the host could not take: whether they are outdated cannot be told. */
  unknown: ResultRef[];
  fresh: ResultRef[];
  /**
   * Results a person overrode (TASK-S8RK, step 4, `check_overridden`) on the definition the check still has: an
   * approval does not go past them as outdated. Absent when there are none.
   */
  overridden?: ResultRef[];
}

/**
 * The `params_hash` a check has in the pipeline the run is on now, by step and `check_id`; undefined when the host
 * cannot tell (no such check, no fingerprint). A result of another definition is outdated, and an override of it void.
 */
export type CurrentCheckHash = (node: string, checkId: string) => string | undefined;

interface Entry {
  ref: ResultRef;
  /** The visit the result belongs to, for its `checks_settled`. */
  visit: string;
  /** For a result bound to the tree: the tree of its phase once the phase ended (`null`: not taken). */
  phase?: string | null;
  settled: boolean;
  stamp?: AttachmentStamp;
  /** A person overrode this very result (`check_overridden` of its definition). */
  overridden?: boolean;
  failed?: true;
}

const visitKey = (node: string, attempt: number) => `${node}#${attempt}`;

const durationOf = (record: JournalRecord): { durationMs?: number } =>
  typeof record.duration_ms === "number" && Number.isFinite(record.duration_ms)
    ? { durationMs: record.duration_ms }
    : {};

/**
 * The latest result of each check of each step, and of each command step, sorted by whether it is outdated against
 * `currentTree`. A step entered again leaves its earlier results behind; a result whose phase has not ended yet is
 * left out (it is not a result the run stands on yet).
 */
export function outdatedResults(
  journal: readonly JournalRecord[],
  currentTree: string,
  currentHash?: CurrentCheckHash,
): OutdatedReport {
  const latest = new Map<string, Entry>();
  const attachments = new Map<string, { version: number; sha256: string }>();
  for (const record of journal) {
    const node = record.node;
    const attempt = record.attempt;
    switch (record.event) {
      case "node_entered": {
        if (typeof node !== "string") break;
        for (const [key, entry] of latest) if (entry.ref.node === node) latest.delete(key);
        break;
      }
      case "attachment_written": {
        const version = attachmentRecordOf(record);
        if (version === undefined) break;
        const known = attachments.get(version.name);
        if (known === undefined || version.version > known.version)
          attachments.set(version.name, { version: version.version, sha256: version.sha256 });
        break;
      }
      case "check_finished":
      case "command_finished": {
        if (typeof node !== "string" || typeof attempt !== "number") break;
        const check = record.event === "check_finished";
        const index = typeof record.index === "number" ? record.index : undefined;
        if (check && index === undefined) break;
        const checkId = typeof record.check_id === "string" ? record.check_id : undefined;
        const key = check ? `${node}|${checkId ?? `#${index}`}` : `${node}|work`;
        const stamp = check ? cleanAttachmentStamp(record.attachment) : undefined;
        const base = {
          node,
          attempt,
          ...(check ? { index } : {}),
          ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
          ...(checkId === undefined ? {} : { check_id: checkId }),
          ...(typeof record.params_hash === "string" ? { params_hash: record.params_hash } : {}),
          ...durationOf(record),
        };
        // Set anew, so the list keeps the order the results came in.
        latest.delete(key);
        if (stamp !== undefined) {
          latest.set(key, {
            ref: { ...base, bound: "attachment", ranOn: `${stamp.name}@${stamp.version}` },
            visit: visitKey(node, attempt),
            settled: true,
            stamp,
          });
        } else if ("tree" in record) {
          latest.set(key, {
            ref: { ...base, bound: "tree" },
            visit: visitKey(node, attempt),
            settled: false,
          });
        }
        // Otherwise bound to a commit or to nothing: it only takes the place of an earlier result of the check.
        break;
      }
      case "rerun_finished": {
        // A result run again at a gate stands on its own: the tree it left (or ran on), or the version it judged.
        if (typeof node !== "string") break;
        const index = typeof record.index === "number" ? record.index : undefined;
        const checkId = typeof record.check_id === "string" ? record.check_id : undefined;
        const key = index === undefined ? `${node}|work` : `${node}|${checkId ?? `#${index}`}`;
        const known = latest.get(key);
        const stamp = cleanAttachmentStamp(record.attachment);
        const passed = record.passed === true;
        const ref: ResultRef = {
          node,
          // The step's attempt the result stands for (not the gate's); older records name only the gate's.
          attempt:
            typeof record.step_attempt === "number"
              ? record.step_attempt
              : (known?.ref.attempt ?? (typeof attempt === "number" ? attempt : 0)),
          ...(index === undefined ? {} : { index }),
          ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
          ...(checkId === undefined ? {} : { check_id: checkId }),
          ...(typeof record.params_hash === "string" ? { params_hash: record.params_hash } : {}),
          bound: stamp !== undefined ? "attachment" : "tree",
          ...durationOf(record),
          rerun: true,
          ...(passed ? {} : { failed: true as const }),
          ...(record.others_wrote === true ? { othersWrote: true as const } : {}),
        };
        latest.delete(key);
        if (stamp !== undefined) {
          ref.ranOn = `${stamp.name}@${stamp.version}`;
          latest.set(key, {
            ref,
            visit: "",
            settled: true,
            stamp,
            ...(passed ? {} : { failed: true as const }),
          });
        } else if (known !== undefined || "tree" in record || "tree_after" in record || !passed) {
          // A result bound to the tree whose tree could not be taken stays, as one that cannot be judged.
          const phase = isTreeId(record.tree_after)
            ? record.tree_after
            : isTreeId(record.tree)
              ? record.tree
              : null;
          latest.set(key, {
            ref,
            visit: "",
            settled: true,
            phase,
            ...(passed ? {} : { failed: true as const }),
          });
        }
        break;
      }
      case "checks_settled": {
        if (typeof node !== "string" || typeof attempt !== "number") break;
        const tree = isTreeId(record.tree) ? record.tree : null;
        const visit = visitKey(node, attempt);
        for (const [key, entry] of latest) {
          if (entry.visit !== visit || entry.ref.bound !== "tree") continue;
          if (entry.settled) {
            // A check of an earlier phase of this visit whose tree could not be taken, left out when the checks ran
            // again (a check in rounds the person accepted or the author stopped): the newer phase takes its place,
            // so one failed snapshot does not keep the step unknown. A result of an earlier phase with a tree keeps
            // it: judged against that tree, it fails closed.
            if (entry.phase === null && entry.ref.index !== undefined) latest.delete(key);
            continue;
          }
          entry.settled = true;
          entry.phase = tree;
        }
        break;
      }
      case "check_overridden": {
        // The result the person waived is the latest of the check; a later result of it is not waived (D-20).
        if (typeof node !== "string" || typeof record.check_id !== "string") break;
        const entry = latest.get(`${node}|${record.check_id}`);
        if (entry === undefined) break;
        const hash = typeof record.params_hash === "string" ? record.params_hash : undefined;
        if (
          hash === undefined ||
          entry.ref.params_hash === undefined ||
          hash === entry.ref.params_hash
        )
          entry.overridden = true;
        break;
      }
      case "checks_rerun": {
        // The checks of the visit run again from the first: what they gave before is not what the phase ends with.
        if (typeof node !== "string" || typeof attempt !== "number") break;
        const visit = visitKey(node, attempt);
        for (const [key, entry] of latest) {
          if (entry.visit === visit && entry.ref.bound === "tree" && !entry.settled)
            latest.delete(key);
        }
        break;
      }
    }
  }
  const out: OutdatedReport = { outdated: [], unknown: [], fresh: [] };
  const overridden: ResultRef[] = [];
  for (const entry of latest.values()) {
    if (!entry.settled) continue;
    const { check_id, params_hash } = entry.ref;
    const now =
      currentHash === undefined || check_id === undefined
        ? undefined
        : currentHash(entry.ref.node, check_id);
    // D-20: the check is no longer what gave this result; its override, if any, is void.
    if (now !== undefined && params_hash !== undefined && now !== params_hash) {
      out.outdated.push(entry.ref);
      continue;
    }
    if (entry.overridden === true) {
      overridden.push(entry.ref);
      continue;
    }
    // A re-run at the gate that failed (step 3): outdated until it passes or a person overrides it.
    if (entry.failed === true) {
      out.outdated.push(
        typeof entry.phase === "string" ? { ...entry.ref, ranOn: entry.phase } : entry.ref,
      );
      continue;
    }
    if (entry.stamp !== undefined) {
      const now = attachments.get(entry.stamp.name);
      const same =
        now === undefined ||
        (now.version === entry.stamp.version && now.sha256 === entry.stamp.sha256);
      (same ? out.fresh : out.outdated).push(entry.ref);
      continue;
    }
    if (typeof entry.phase !== "string") {
      out.unknown.push(entry.ref);
      continue;
    }
    const ref = { ...entry.ref, ranOn: entry.phase };
    (entry.phase === currentTree ? out.fresh : out.outdated).push(ref);
  }
  if (overridden.length > 0) out.overridden = overridden;
  return out;
}

/**
 * A result an approval went past while it was outdated (`gate_decided.outdated`, TASK-S8RK step 2): the step, and the
 * check by its id and parameters (D-20), or by its place when it has no id; neither for the work of a command step.
 */
export interface OutdatedMark {
  node: string;
  check_id?: string;
  params_hash?: string;
  index?: number;
}

/**
 * The most marks one decision keeps: a pipeline has far fewer checks. A longer list is cut to these, and the record
 * says how many there were (`outdated_total`), so a decision is never refused for its length.
 */
export const MAX_OUTDATED_MARKS = 200;
const MARK_TEXT_MAX = 200;

export function outdatedMarkOf(r: ResultRef): OutdatedMark {
  return {
    node: r.node,
    ...(r.check_id === undefined ? {} : { check_id: r.check_id }),
    ...(r.params_hash === undefined ? {} : { params_hash: r.params_hash }),
    ...(r.check_id === undefined && r.index !== undefined ? { index: r.index } : {}),
  };
}

/** One key per result, the same for a mark and for the result it was made of. */
export function outdatedKey(r: OutdatedMark | ResultRef): string {
  const which = r.check_id ?? (r.index === undefined ? "work" : `#${r.index}`);
  return `${r.node}|${which}|${r.params_hash ?? ""}`;
}

const shortText = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MARK_TEXT_MAX;

/**
 * The marks as a record may hold them, the first `MAX_OUTDATED_MARKS` of them, with how many were given (`total`);
 * `undefined` for a value that is not such a list.
 */
export function cleanOutdatedMarks(
  value: unknown,
): { marks: OutdatedMark[]; total: number } | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: OutdatedMark[] = [];
  for (const item of value.slice(0, MAX_OUTDATED_MARKS)) {
    if (typeof item !== "object" || item === null) return undefined;
    const { node, check_id, params_hash, index } = item as Record<string, unknown>;
    if (!shortText(node)) return undefined;
    if (check_id !== undefined && !shortText(check_id)) return undefined;
    if (params_hash !== undefined && !shortText(params_hash)) return undefined;
    if (index !== undefined && (typeof index !== "number" || !Number.isInteger(index) || index < 0))
      return undefined;
    out.push({
      node,
      ...(check_id === undefined ? {} : { check_id }),
      ...(params_hash === undefined ? {} : { params_hash }),
      ...(index === undefined ? {} : { index }),
    });
  }
  return { marks: out, total: value.length };
}

/** A turn at a gate longer than this is let go: the agent no longer counts as at work on the person's message. */
export const GATE_TURN_LIMIT_MS = 2 * 60 * 60_000;

/**
 * Whether the agent is still at work on the person's message at a gate (TASK-S8RK, step 2): a `gate_turn_started` of
 * that gate and attempt that no `gate_turn` has closed, begun less than `GATE_TURN_LIMIT_MS` before `now`. An approval
 * made meanwhile would let what the turn still changes land after it, unseen.
 */
export function gateTurnInFlight(
  journal: readonly JournalRecord[],
  node: string,
  attempt: number,
  now: number,
): boolean {
  let started: number | undefined;
  for (const record of journal) {
    if (record.node !== node || record.attempt !== attempt) continue;
    if (record.event === "gate_turn_started")
      started = typeof record.ts === "number" ? record.ts : now;
    else if (record.event === "gate_turn") started = undefined;
  }
  return started !== undefined && now - started < GATE_TURN_LIMIT_MS;
}

/** One item of a re-run at a gate as a screen shows it (TASK-S8RK, step 3). */
export interface RerunProgressItem {
  node: string;
  index?: number;
  kind?: string;
  check_id?: string;
  status: "queued" | "running" | "passed" | "failed";
  durationMs?: number;
  /** Why it failed, as the engine said it. */
  reason?: string;
  exit?: number;
  /** Another branch of a fork wrote while it ran. */
  othersWrote?: true;
}

export interface RerunProgress {
  gate: string;
  attempt: number;
  /** It still runs: the gate is not decided until it ends. */
  running: boolean;
  items: RerunProgressItem[];
}

/**
 * The latest re-run at a gate's attempt, as the journal and the gate's visit say it: what it ran or runs, and how each
 * item came out. `next`: the first unfinished item while it runs (`Visit.rerun.next`), absent once it ended.
 */
export function rerunProgress(
  journal: readonly JournalRecord[],
  gate: string,
  attempt: number,
  next?: number,
): RerunProgress | undefined {
  let start = -1;
  for (let i = journal.length - 1; i >= 0; i--) {
    const r = journal[i];
    if (r?.event === "rerun_started" && r.gate === gate && r.attempt === attempt) {
      start = i;
      break;
    }
  }
  const started = journal[start];
  if (started === undefined || !Array.isArray(started.items)) return undefined;
  const items: RerunProgressItem[] = [];
  for (const raw of started.items.slice(0, 200)) {
    if (typeof raw !== "object" || raw === null) continue;
    const { node, index, check_id } = raw as Record<string, unknown>;
    if (typeof node !== "string") continue;
    items.push({
      node,
      ...(typeof index === "number" ? { index } : {}),
      ...(typeof check_id === "string" ? { check_id } : {}),
      status: "queued",
    });
  }
  let done = 0;
  for (const r of journal.slice(start + 1)) {
    if (r.event === "rerun_started" && r.gate === gate && r.attempt === attempt) break;
    if (r.event !== "rerun_finished" || r.gate !== gate || r.attempt !== attempt) continue;
    const item = items[done++];
    if (item === undefined) break;
    item.status = r.passed === true ? "passed" : "failed";
    if (typeof r.kind === "string") item.kind = r.kind;
    if (typeof r.duration_ms === "number") item.durationMs = r.duration_ms;
    if (r.passed !== true && typeof r.reason === "string") item.reason = r.reason;
    if (typeof r.exit === "number") item.exit = r.exit;
    if (r.others_wrote === true) item.othersWrote = true;
  }
  const running = next !== undefined;
  const current = running ? items[next] : undefined;
  if (current !== undefined && current.status === "queued") current.status = "running";
  return { gate, attempt, running, items };
}
