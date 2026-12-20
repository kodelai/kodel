/**
 * The sections plugins add to a run (`GET /v1/projects/{id}/runs/{run}/views`), read once for every screen of that
 * run: the head of its feed and its panel show the same pull requests from one read. Read again while the run goes,
 * and after it while a pull request of it is open, so a merge on the code host shows without a reload (F15); never
 * again once every one is merged or closed. No preact here: the pace is tested apart from the screen.
 */
import type { RunPluginView } from "@kodel-ai/node-client";
import { VIEWS_AFTER_MS, viewsRefreshMs } from "./run-views-model";

/**
 * A run that is over and whose sections keep failing to read is read less and less often (twice the wait each time,
 * five minutes at most), and no more after this many failures in a row; a screen opened on it again reads anew.
 */
export const VIEWS_MAX_FAILURES = 6;
const VIEWS_BACKOFF_MAX_MS = 300_000;

export interface ViewsState {
  views?: RunPluginView[];
  /** The last read failed; `views` keeps what the one before it gave. */
  error?: string;
}

export interface ViewsTimers {
  /** Returns the function that cancels the timer. */
  setTimeout(fn: () => void, ms: number): () => void;
}

const realTimers: ViewsTimers = {
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/** One run's sections and the screens that show them. */
export class RunViewsFeed {
  state: ViewsState = {};
  private readonly subs = new Set<(state: ViewsState) => void>();
  private live = false;
  private cancel: (() => void) | undefined;
  private reading = false;
  /** A read asked for while one runs: made when it is back. */
  private again = false;
  /** Failed reads in a row. */
  private failures = 0;
  /** Told when the first screen comes (`true`) and when the last one goes (`false`). */
  onWatch: ((watched: boolean) => void) | undefined;

  constructor(
    private readonly read: () => Promise<RunPluginView[]>,
    private readonly timers: ViewsTimers = realTimers,
    /** Whether the page is out of sight: a look then waits for the next turn of the timer. */
    private readonly hidden: () => boolean = () => false,
  ) {}

  get watched(): boolean {
    return this.subs.size > 0;
  }

  /** A screen shows the run: it is told every change, and the first one reads now. */
  subscribe(fn: (state: ViewsState) => void, live: boolean): () => void {
    this.subs.add(fn);
    if (this.subs.size === 1) {
      this.onWatch?.(true);
      this.live = live;
      this.failures = 0;
      this.load();
    } else {
      this.setLive(live);
      fn(this.state);
    }
    return () => {
      this.subs.delete(fn);
      if (this.subs.size === 0) {
        this.cancel?.();
        this.cancel = undefined;
        this.onWatch?.(false);
      }
    };
  }

  /** The run went on or ended: it is read now (the last state of its pull request), then at the new pace. */
  setLive(live: boolean): void {
    if (live === this.live) return;
    this.live = live;
    if (this.watched) this.load();
  }

  private load(): void {
    this.cancel?.();
    this.cancel = undefined;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    this.read().then(
      (views) => this.settle({ views }),
      (e: unknown) =>
        this.settle({
          ...(this.state.views === undefined ? {} : { views: this.state.views }),
          error: e instanceof Error ? e.message : String(e),
        }),
    );
  }

  private settle(state: ViewsState): void {
    this.reading = false;
    this.state = state;
    this.failures = state.error === undefined ? 0 : this.failures + 1;
    const again = this.again;
    this.again = false;
    for (const fn of this.subs) fn(state);
    if (!this.watched) return;
    if (again) {
      this.load();
      return;
    }
    this.schedule();
  }

  private schedule(): void {
    const ms =
      this.failures > 0 && !this.live
        ? this.backoffMs()
        : viewsRefreshMs(this.state.views, this.live);
    if (ms === undefined) return;
    this.cancel = this.timers.setTimeout(() => {
      this.cancel = undefined;
      if (this.hidden()) this.schedule();
      else this.load();
    }, ms);
  }

  /** The wait after a failed read of a run that is over, or none once it failed too often. */
  private backoffMs(): number | undefined {
    if (this.failures >= VIEWS_MAX_FAILURES) return undefined;
    return Math.min(VIEWS_AFTER_MS * 2 ** (this.failures - 1), VIEWS_BACKOFF_MAX_MS);
  }
}

/** The feed of a run's sections, shared by every screen of the run on one client. */
export function runViewsFeed<K extends object>(
  hubs: WeakMap<K, Map<string, RunViewsFeed>>,
  client: K,
  key: string,
  make: () => RunViewsFeed,
): RunViewsFeed {
  let byRun = hubs.get(client);
  if (byRun === undefined) {
    byRun = new Map();
    hubs.set(client, byRun);
  }
  const found = byRun.get(key);
  if (found !== undefined) return found;
  const feed = make();
  const runs = byRun;
  // Kept while a screen shows the run, so the map holds only the runs on screen; a screen that comes back to it
  // before another opens it puts it back.
  feed.onWatch = (watched) => {
    if (watched) {
      if (!runs.has(key)) runs.set(key, feed);
    } else if (runs.get(key) === feed) runs.delete(key);
  };
  byRun.set(key, feed);
  return feed;
}
