/**
 * The sections plugins add to a run (`GET /v1/projects/{id}/runs/{run}/views`), read once for every screen of that
 * run: the head of its feed and its panel show the same pull requests from one read. Read again while the run goes,
 * and after it while a pull request of it is open, so a merge on the code host shows without a reload (F15); never
 * again once every one is merged or closed. No preact here: the pace is tested apart from the screen.
 */
import type { RunPluginView } from "@kodel-ai/node-client";
import { viewsRefreshMs } from "./run-views-model";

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
      this.live = live;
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
    for (const fn of this.subs) fn(state);
    if (!this.watched) return;
    if (this.again) {
      this.again = false;
      this.load();
      return;
    }
    this.schedule();
  }

  private schedule(): void {
    const ms = viewsRefreshMs(
      this.state.error === undefined ? this.state.views : undefined,
      this.live,
    );
    if (ms === undefined) return;
    this.cancel = this.timers.setTimeout(() => {
      this.cancel = undefined;
      if (this.hidden()) this.schedule();
      else this.load();
    }, ms);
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
  byRun.set(key, feed);
  return feed;
}
