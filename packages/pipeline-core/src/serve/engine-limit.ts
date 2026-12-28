/**
 * An engine's usage or rate limit as the engine itself reports it at an agent's end (TASK-NBWQ): a limit is no fault
 * of the agent, so the node neither counts it toward its pause nor starts more agents into it; it waits until the limit
 * resets. Pure: the events and the times come in, nothing is read, and no time is read in a zone of the process.
 */
import type { SessionEvent } from "../sessions/events";
import type { ServeRunView } from "./plan";

/** How long the node waits after a limit whose reset the engine did not say. */
export const LIMIT_WAIT_MS = 60 * 60_000;
/** The longest a limit holds the starts, whatever reset its line names. */
export const LIMIT_MAX_MS = 24 * 60 * 60_000;
/** How many times the node starts the agent of one run again after a limit. */
export const LIMIT_RESTARTS_PER_RUN = 2;
/** An agent started again after a limit that ends on one within this of its start was not helped by the wait. */
export const LIMIT_AGAIN_MS = 5 * 60_000;

/** A limit that holds the starts: until when, the agent that met it and its line. */
export interface EngineLimitHold {
  until: number;
  agent: string;
  line: string;
}

/** The agents of a run the node started again after a limit: how many, when the last one, and the tries that failed since. */
export type LimitRestarts = Readonly<
  Record<string, { count: number; at: number; failed?: number }>
>;

/** What the engines say of a limit; a bare "rate limit" or "429" in a sentence is not one. */
const LIMIT_WORDS =
  /usage limit reached|hit your (?:usage |session |weekly |daily )?limit|usage_limit_reached|rate_limit_e(?:rror|xceeded)|rate limit (?:reached|exceeded)|(?:5-hour|session|weekly|daily) limit reached|429 too many requests|too many requests|quota exceeded|insufficient_quota|overloaded_error/i;

/** A whole message that is the engine's own notice of a limit, from its first word. */
const LIMIT_NOTICE =
  /^(?:claude ai usage limit reached|you['’]ve hit your (?:usage |session |weekly |daily )?limit|(?:5-hour|session|weekly|daily) limit reached)/i;

const LINE_CHARS = 200;

const flat = (text: string): string => {
  const one = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...one];
  return chars.length > LINE_CHARS ? `${chars.slice(0, LINE_CHARS - 1).join("")}…` : one;
};

/** A reset the engine named, kept only when it is after the end, and never later than `LIMIT_MAX_MS` after it. */
export function clampReset(until: number | undefined, endedAt: number): number | undefined {
  if (until === undefined || !Number.isFinite(until) || until <= endedAt) return undefined;
  return Math.min(until, endedAt + LIMIT_MAX_MS);
}

/**
 * Whether a line of the engine's is a limit, and when it resets if the line says so in a shape that reads exactly: a
 * Unix time after a `|` (`Claude AI usage limit reached|1765465200`), `try again in 2 hours 13 minutes` (days, hours,
 * minutes, seconds), or an ISO time with its zone. A clock time (`resets 3pm`) is not read: the reset is then not said.
 */
export function limitOf(
  line: string,
  endedAt: number,
): { line: string; until?: number } | undefined {
  if (!LIMIT_WORDS.test(line)) return undefined;
  const until = clampReset(resetOf(line, endedAt), endedAt);
  return until === undefined ? { line: flat(line) } : { line: flat(line), until };
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const AMOUNT =
  /(?<!\d)(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;

function resetOf(line: string, endedAt: number): number | undefined {
  const epoch = /\|\s*(\d{10})(?!\d)/.exec(line);
  if (epoch?.[1] !== undefined) return Number(epoch[1]) * 1000;
  const inside =
    /try again in((?:\s*(?:(?:,|and)\s*)?\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z]))+)/i.exec(
      line,
    );
  if (inside?.[1] !== undefined) {
    let ms = 0;
    for (const part of inside[1].matchAll(AMOUNT)) {
      ms += Number(part[1]) * (UNIT_MS[(part[2] ?? "").charAt(0).toLowerCase()] ?? 0);
    }
    return ms > 0 ? endedAt + Math.ceil(ms) : undefined;
  }
  const iso =
    /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)\s?(Z|[+-]\d{2}:?\d{2})(?![\d:])/.exec(
      line,
    );
  if (iso?.[1] !== undefined && iso[2] !== undefined && iso[3] !== undefined) {
    const zone = iso[3] === "Z" ? "Z" : `${iso[3].slice(0, 3)}:${iso[3].slice(-2)}`;
    const time = iso[2].length === 5 ? `${iso[2]}:00` : iso[2];
    const at = Date.parse(`${iso[1]}T${time}${zone}`);
    return Number.isNaN(at) ? undefined : at;
  }
  return undefined;
}

/**
 * The engine's limit in the feed of an agent that ended (`events.jsonl`, read by kind, never by a text an agent can
 * print): an `error` event of its last turn that says one, or a last turn the engine closed as an error whose last
 * message is, whole, the engine's notice of a limit. The reset is the line's, else that of the usage windows the
 * engine reported full.
 */
export function limitInFeed(
  events: readonly SessionEvent[],
  endedAt: number,
): { line: string; until?: number } | undefined {
  let from = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "turn.started") {
      from = i;
      break;
    }
  }
  const turn = events.slice(from);
  let found: { line: string; until?: number } | undefined;
  for (let i = turn.length - 1; i >= 0 && found === undefined; i--) {
    const event = turn[i];
    if (event?.type === "error") found = limitOf(event.message, endedAt);
  }
  if (found === undefined) {
    const closed = turn.findLast((e) => e.type === "turn.completed");
    const said = turn.findLast((e) => e.type === "message.completed" && e.parent === undefined);
    if (
      closed?.type === "turn.completed" &&
      closed.status === "error" &&
      said?.type === "message.completed" &&
      said.truncated !== true
    ) {
      const text = said.text.trim();
      if (text.length <= 300 && !text.includes("\n") && LIMIT_NOTICE.test(text)) {
        found = limitOf(text, endedAt) ?? { line: flat(text) };
      }
    }
  }
  if (found === undefined || found.until !== undefined) return found;
  const windows = events.findLast((e) => e.type === "usage.limits");
  if (windows?.type !== "usage.limits") return found;
  const resets = windows.windows
    .filter((w) => w.used >= 1 && w.resets_at !== undefined)
    .map((w) => w.resets_at as number);
  const until = clampReset(resets.length === 0 ? undefined : Math.max(...resets), endedAt);
  return until === undefined ? found : { ...found, until };
}

/** When the agent of a run ended, as its record says. */
const endedAtOf = (worker: { started: number; since?: number }): number =>
  worker.since ?? worker.started;

/**
 * The limit that holds the project's starts now: the one that lasts longest among `runs` (the runs whose agent ended
 * on a limit outside a wait, as the plan tells them), while it lasts. A limit met at or before `passedAt` holds
 * nothing: a person said to start anyway.
 */
export function engineLimit(
  runs: readonly ServeRunView[],
  now: number,
  passedAt?: number,
): EngineLimitHold | undefined {
  let found: EngineLimitHold | undefined;
  for (const run of runs) {
    const worker = run.worker;
    if (worker?.limit === undefined) continue;
    const ended = endedAtOf(worker);
    if (passedAt !== undefined && ended <= passedAt) continue;
    const until = clampReset(worker.limit.until, ended) ?? ended + LIMIT_WAIT_MS;
    if (until <= now) continue;
    if (found === undefined || until > found.until) {
      found = { until, agent: worker.name, line: worker.limit.line };
    }
  }
  return found;
}

/**
 * Whether a limit at the end of a run's agent is taken as one: not when the node already started the run's agent again
 * `LIMIT_RESTARTS_PER_RUN` times, and not when the agent it started again ended on a limit within `LIMIT_AGAIN_MS`
 * of its start. Such an end is a dead agent's.
 */
export function limitStands(
  runId: string,
  worker: { started: number; since?: number },
  restarts: LimitRestarts | undefined,
): boolean {
  const done = restarts?.[runId];
  // Never started again yet (only tries that failed), or the record is the one from before the restart.
  if (done === undefined || done.count === 0 || worker.started < done.at) return true;
  if (done.count >= LIMIT_RESTARTS_PER_RUN) return false;
  return endedAtOf(worker) - worker.started >= LIMIT_AGAIN_MS;
}

/** The words of a limit that holds the starts, for the log and the board. */
export const limitWords = (limit: EngineLimitHold): string =>
  `${limit.agent} ended on its engine's limit (${limit.line})`;
