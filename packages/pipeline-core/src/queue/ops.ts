/**
 * What a person, a manager or the node does to a project's Queue (TASK-NBWQ): pure operations on the record. Each
 * returns a new record or refuses with a `KodelError`; none reads a task: the caller checks a task exists and is open.
 */
import { KodelError } from "../errors";
import {
  type HoldWhy,
  QUEUE_LIMITS,
  type QueueBy,
  type QueueEntry,
  type QueueRecord,
} from "./record";

export const QUEUE_OPS = [
  "add",
  "remove",
  "pin",
  "unpin",
  "pin_next",
  "hold",
  "release",
  "dismiss_after",
] as const;
export type QueueOp = (typeof QUEUE_OPS)[number];

/** Who acts: a person (an attached device, the terminal, the socket) or a manager's session. */
export interface QueueActor {
  by: "person" | "manager";
  who?: string;
  at: number;
}

/** The kind of a task's hold, as the window tells them apart; `auto` comes from "Hold new tasks". */
export type HoldKind = HoldWhy | "auto";

/** Whether a task is held, and of which kind: an explicit hold wins over "Hold new tasks". */
export function holdOf(record: QueueRecord, key: string): HoldKind | undefined {
  const explicit = record.hold.find((h) => h.key === key);
  if (explicit !== undefined) return explicit.why;
  if (record.hold_new && !record.released.includes(key)) return "auto";
  return undefined;
}

const nextPlace = (record: QueueRecord): number =>
  record.entries.reduce((most, e) => Math.max(most, e.place), 0) + 1;

const without = (list: readonly string[], key: string): string[] => list.filter((k) => k !== key);

/** Takes any hold off: the explicit one goes, and under "Hold new tasks" the key is released. */
function released(record: QueueRecord, key: string): QueueRecord {
  return {
    ...record,
    hold: record.hold.filter((h) => h.key !== key),
    released:
      record.hold_new && !record.released.includes(key)
        ? [...record.released, key].slice(-QUEUE_LIMITS.released)
        : record.released,
  };
}

/** Puts tasks in the Queue after the ones there, in the order given; one there already stays where it is. */
export function addToQueue(
  record: QueueRecord,
  keys: readonly string[],
  by: { by: QueueBy; who?: string; at: number },
): QueueRecord {
  let out = record;
  let place = nextPlace(record);
  for (const key of keys) {
    out = by.by === "person" || by.by === "manager" ? released(out, key) : out;
    if (out.entries.some((e) => e.key === key)) continue;
    if (out.entries.length >= QUEUE_LIMITS.entries) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the queue holds at most ${QUEUE_LIMITS.entries} tasks`,
      );
    }
    const entry: QueueEntry = {
      key,
      by: by.by,
      ...(by.who === undefined ? {} : { who: by.who }),
      at: by.at,
      place: place++,
    };
    out = { ...out, entries: [...out.entries, entry] };
  }
  return out;
}

/** Holds a task: it leaves the Queue and Autostart does not take it again until it is released. */
export function holdTask(
  record: QueueRecord,
  key: string,
  hold: { why: HoldWhy; run?: string; who?: string; at: number },
): QueueRecord {
  const others = record.hold.filter((h) => h.key !== key);
  if (others.length >= QUEUE_LIMITS.holds) {
    throw new KodelError("INVALID_ARGUMENTS", `at most ${QUEUE_LIMITS.holds} tasks are held`);
  }
  return {
    ...record,
    entries: record.entries.filter((e) => e.key !== key),
    pins: without(record.pins, key),
    hold: [
      ...others,
      {
        key,
        why: hold.why,
        ...(hold.run === undefined ? {} : { run: hold.run }),
        ...(hold.who === undefined ? {} : { who: hold.who }),
        at: hold.at,
      },
    ],
    released: without(record.released, key),
  };
}

/**
 * Holds a task whose run's pull requests were all closed without a merge (`pr_closed`, F25 of the GitHub e2e), unless a
 * person or a manager said otherwise of it: their entry in the Queue, their pin and their hold stay as they are.
 */
export function holdTurnedDown(
  record: QueueRecord,
  key: string,
  hold: { run: string; at: number },
): QueueRecord {
  if (record.pins.includes(key)) return record;
  if (record.entries.some((e) => e.key === key && (e.by === "person" || e.by === "manager"))) {
    return record;
  }
  const held = record.hold.find((h) => h.key === key);
  if (held !== undefined && (held.why === "person" || held.why === "manager")) return record;
  if (held?.why === "pr_closed" && held.run === hold.run) return record;
  return holdTask(record, key, { why: "pr_closed", run: hold.run, at: hold.at });
}

/** Applies a person's or a manager's operation to some tasks. */
export function applyQueueOp(
  record: QueueRecord,
  op: QueueOp,
  keys: readonly string[],
  actor: QueueActor,
): QueueRecord {
  if (keys.length === 0) throw new KodelError("INVALID_ARGUMENTS", "no task given");
  const who = actor.who === undefined ? {} : { who: actor.who };
  switch (op) {
    case "add":
      return addToQueue(record, keys, { by: actor.by, ...who, at: actor.at });
    case "pin_next": {
      const added = addToQueue(record, keys, { by: actor.by, ...who, at: actor.at });
      return applyQueueOp(added, "pin", keys, actor);
    }
    case "remove":
    case "hold":
      return keys.reduce(
        (r, key) => holdTask(r, key, { why: actor.by, ...who, at: actor.at }),
        record,
      );
    case "release":
      return keys.reduce((r, key) => released(r, key), record);
    case "pin": {
      for (const key of keys) {
        if (!record.entries.some((e) => e.key === key)) {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `${key} is not in the queue: put it there first`,
          );
        }
      }
      // A task pinned now goes first, ahead of the ones pinned before it (TASK-NBWQ: "Next" is next).
      const first = [...new Set(keys)];
      const pins = [...first, ...record.pins.filter((k) => !first.includes(k))];
      if (pins.length > QUEUE_LIMITS.pins) {
        throw new KodelError("INVALID_ARGUMENTS", `at most ${QUEUE_LIMITS.pins} tasks are pinned`);
      }
      return { ...record, pins };
    }
    case "unpin":
      return { ...record, pins: record.pins.filter((k) => !keys.includes(k)) };
    case "dismiss_after": {
      if (keys.length !== 2 || keys[0] === undefined || keys[1] === undefined) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          "dismiss_after takes two keys: the later task and the one before it",
        );
      }
      const pair: [string, string] = [keys[0], keys[1]];
      const has = record.dismissed.some(([a, b]) => a === pair[0] && b === pair[1]);
      return has
        ? record
        : { ...record, dismissed: [...record.dismissed, pair].slice(-QUEUE_LIMITS.dismissed) };
    }
  }
}

/** "Hold new tasks" on (every task of the Backlog held but those released after) or off (only explicit holds). */
export function setHoldNew(record: QueueRecord, on: boolean): QueueRecord {
  if (on === record.hold_new) return record;
  return { ...record, hold_new: on, released: on ? [] : record.released };
}

/** What the node knows of the tasks named by the record, from a complete read of their source. */
export interface QueueKnown {
  /** The open tasks (`todo`, `progress`) that were read. */
  open: ReadonlySet<string>;
  /** Tasks seen closed, or that their source said do not exist, on a complete read of it. */
  gone: ReadonlySet<string>;
}

/**
 * The record without what the node knows to be over: entries and pins of closed tasks or of tasks that got a run after
 * they were put in, holds and releases of closed tasks, pairs of closed tasks. What a partial read did not list stays.
 */
export function pruneQueue(
  record: QueueRecord,
  known: QueueKnown,
  runsOf: (key: string) => readonly { startedAt?: number }[],
): QueueRecord {
  const started = (e: QueueEntry) => runsOf(e.key).some((r) => (r.startedAt ?? 0) >= e.at);
  const entries = record.entries.filter((e) => !known.gone.has(e.key) && !started(e));
  const keep = new Set(entries.map((e) => e.key));
  const alive = (k: string) => !known.gone.has(k);
  return {
    ...record,
    entries,
    pins: record.pins.filter((k) => keep.has(k)),
    hold: record.hold.filter((h) => alive(h.key)),
    released: record.released.filter(alive),
    watch: record.watch.filter((w) => alive(w.key)),
    dismissed: record.dismissed.filter(([a, b]) => alive(a) && alive(b)),
  };
}
