/** What a start costs, from the turns its session's feed kept. Pure. */
import { defaultPricing, resolvePrice } from "../price-table";
import type { SessionEvent } from "../sessions/events";
import { roundUsd } from "../usage-record";
import type { StartCost } from "./start";

export interface StartTurns {
  cost: StartCost;
  work_ms: number;
  /** A turn runs now. */
  working: boolean;
  /** How the last turn ended; nothing before the first one did. */
  last?: "ok" | "error" | "interrupted";
  /** The last error the engine said. */
  error?: string;
  /** The model it runs with, as the session said it. */
  model?: string;
}

/**
 * The turns of a start: those that began before it ended (`until`), the one that ended it included. What a person asks
 * after it is the person's own work and is not counted.
 */
export function turnsOf(events: readonly SessionEvent[], until: number, now: number): StartTurns {
  let usd = 0;
  let input = 0;
  let output = 0;
  let unpriced = false;
  let work = 0;
  let model: string | undefined;
  let begun: number | undefined;
  let last: StartTurns["last"];
  let error: string | undefined;
  for (const event of events) {
    if (event.type === "session.started") {
      // A session that continues the conversation: a turn of the one before it never ended.
      begun = undefined;
      if (event.model !== undefined) model = event.model;
    } else if (event.type === "session.model") model = event.model;
    else if (event.type === "error") error = event.message;
    else if (event.type === "turn.started") {
      if (event.ts > until) break;
      begun = event.ts;
      error = undefined;
    } else if (event.type === "turn.completed" && begun !== undefined) {
      work += Math.max(0, event.ts - begun);
      begun = undefined;
      last = event.status;
      const tokens = event.tokens;
      input += (tokens?.input ?? 0) + (tokens?.cache_read ?? 0) + (tokens?.cache_write ?? 0);
      output += tokens?.output ?? 0;
      if (event.cost !== undefined) usd += event.cost.usd;
      else {
        const price =
          model === undefined
            ? undefined
            : resolvePrice(defaultPricing(), model, new Date(event.ts).toISOString())?.price;
        if (tokens === undefined || price === undefined) unpriced = true;
        else {
          // `input` is what the cache did not hold: the adapters take the cached part out.
          usd +=
            (tokens.input * price.input +
              tokens.output * price.output +
              (tokens.cache_read ?? 0) * price.cache_read +
              (tokens.cache_write ?? 0) * price.cache_write) /
            1_000_000;
        }
      }
    }
  }
  if (begun !== undefined) work += Math.max(0, now - begun);
  return {
    cost: {
      usd: roundUsd(usd),
      input_tokens: input,
      output_tokens: output,
      ...(unpriced ? { unpriced: true as const } : {}),
    },
    work_ms: Math.round(work),
    working: begun !== undefined,
    ...(last === undefined ? {} : { last }),
    ...(error === undefined ? {} : { error }),
    ...(model === undefined ? {} : { model }),
  };
}
