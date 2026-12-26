/**
 * The live layer of a run's pages (TASK-RDET part 7): what a plugin's `host.refresh` answers for a step while a page
 * of the run is open, kept in the node's memory only and shown as live, never written to the run's journal.
 *
 * - A page that asks for its data is what keeps a step refreshed: the node asks `refresh` at most every `every_s`
 *   (30 s at least) for that step, in the background; the page gets the journal's facts with the live ones over them.
 * - `null` from `refresh` stops it for the step until the run's pages are opened again (no page asked for two minutes).
 * - At most 4 refreshes go at once on the node; one that fails or hangs is dropped (the views lane's limits apply).
 */
export const LIVE_LIMITS = { everyMinS: 30, concurrent: 4, reopenAfterMs: 2 * 60_000 } as const;

interface Entry {
  facts?: Record<string, unknown>;
  /** When the last answer came (ms). */
  at?: number;
  /** When the last page asked (ms). */
  seen: number;
  /** When the next refresh may start (ms). */
  next: number;
  stopped: boolean;
  going: boolean;
}

/** What `refresh` answered: facts of the plugin, or `null` (stop), and the pace it asked for. */
export type RefreshAnswer = { facts: Record<string, unknown> | null; every_s?: number } | undefined;

export class LiveLayer {
  private readonly entries = new Map<string, Entry>();
  private going = 0;
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A page of the step asked for its data: the live facts kept now (if any), and a refresh started when it is due.
   * `ask` calls the plugin's `refresh` (the views process).
   */
  read(
    key: string,
    ask: () => Promise<RefreshAnswer>,
  ): { facts: Record<string, unknown>; at: number } | undefined {
    const at = this.now();
    let e = this.entries.get(key);
    if (e === undefined) {
      e = { seen: at, next: at, stopped: false, going: false };
      this.entries.set(key, e);
    } else if (at - e.seen > LIVE_LIMITS.reopenAfterMs) {
      // Opened again: a refresh that said "stop" may go again.
      e.stopped = false;
    }
    e.seen = at;
    if (!e.stopped && !e.going && at >= e.next && this.going < LIVE_LIMITS.concurrent) {
      const entry = e;
      entry.going = true;
      this.going += 1;
      void ask()
        .then((answer) => {
          const every = Math.max(answer?.every_s ?? LIVE_LIMITS.everyMinS, LIVE_LIMITS.everyMinS);
          entry.next = this.now() + every * 1000;
          if (answer === undefined) return;
          if (answer.facts === null) {
            entry.stopped = true;
            return;
          }
          entry.facts = answer.facts;
          entry.at = this.now();
        })
        .catch(() => {
          entry.next = this.now() + LIVE_LIMITS.everyMinS * 1000;
        })
        .finally(() => {
          entry.going = false;
          this.going -= 1;
        });
    }
    return e.facts === undefined || e.at === undefined ? undefined : { facts: e.facts, at: e.at };
  }

  /** Forget what is kept of a run (its pages are gone). */
  forget(prefix: string): void {
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key);
  }
}
