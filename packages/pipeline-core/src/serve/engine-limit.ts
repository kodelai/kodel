/**
 * An engine's usage or rate limit as an agent's last error line says it (TASK-NBWQ): a limit is no fault of the agent,
 * so the node neither counts it toward its pause nor starts more agents into it; it waits until the limit resets. Pure:
 * the line and the time come in, nothing is read.
 */
import type { ServeRunView } from "./plan";

/** How long the node waits after a limit whose reset the engine did not say. */
export const LIMIT_WAIT_MS = 60 * 60_000;

/** A limit that holds the starts: until when, the agent that met it and its line. */
export interface EngineLimitHold {
  until: number;
  agent: string;
  line: string;
}

const LIMIT_WORDS =
  /usage limit|rate[ _-]?limit|hit your limit|limit reached|limit (?:will )?reset|too many requests|\b429\b|quota exceeded|overloaded_error/i;

/**
 * Whether an agent's last line is an engine's limit, and when it resets if the line says: a Unix time after a `|`
 * (`Claude AI usage limit reached|1765465200`), `try again in 2 hours 13 minutes`, or `resets 3pm` / `resets at 15:30`
 * (the next such time after `endedAt`, in the node's own time zone).
 */
export function limitOf(
  line: string,
  endedAt: number,
): { line: string; until?: number } | undefined {
  if (!LIMIT_WORDS.test(line)) return undefined;
  const until = resetOf(line, endedAt);
  return until === undefined ? { line } : { line, until };
}

function resetOf(line: string, endedAt: number): number | undefined {
  const epoch = /\|\s*(\d{10})\b/.exec(line);
  if (epoch?.[1] !== undefined) return Number(epoch[1]) * 1000;
  const inside = /try again in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(
    line,
  );
  if (inside !== null && (inside[1] !== undefined || inside[2] !== undefined)) {
    const ms = (Number(inside[1] ?? 0) * 60 + Number(inside[2] ?? 0)) * 60_000;
    if (ms > 0) return endedAt + ms;
  }
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(line);
  if (clock?.[1] !== undefined) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const half = clock[3]?.toLowerCase();
    if (half === "pm" && hour < 12) hour += 12;
    if (half === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return undefined;
    const at = new Date(endedAt);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= endedAt) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  return undefined;
}

/** The limit that holds the project's starts now: the one of its agents that ends last, while it lasts. */
export function engineLimit(
  runs: readonly ServeRunView[],
  now: number,
): EngineLimitHold | undefined {
  let found: EngineLimitHold | undefined;
  for (const run of runs) {
    const worker = run.worker;
    if (worker?.limit === undefined) continue;
    const until = worker.limit.until ?? (worker.since ?? worker.started) + LIMIT_WAIT_MS;
    if (until <= now) continue;
    if (found === undefined || until > found.until) {
      found = { until, agent: worker.name, line: worker.limit.line };
    }
  }
  return found;
}

/** The words of a limit that holds the starts, for the log and the board. */
export const limitWords = (limit: EngineLimitHold): string =>
  `${limit.agent} ended on its engine's limit (${limit.line})`;
