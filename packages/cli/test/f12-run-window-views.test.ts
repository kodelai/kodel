/**
 * The run window's pull requests (F12) and their refresh (F15): the window the board and the sidebar open
 * (`#/work/<project>/<run>`) shows the plugin views of a run in its panel and names each pull request in the head of
 * its feed; one read serves both, made again while the run goes and after it while a pull request is open, never
 * once every one is merged or closed.
 */
import { describe, expect, test } from "bun:test";
import type { PullRequestCard, RunPluginView } from "@kodel-ai/node-client";
import {
  prChip,
  prChips,
  VIEWS_AFTER_MS,
  VIEWS_LIVE_MS,
  viewsRefreshMs,
} from "../../ui/src/run-views-model";
import {
  RunViewsFeed,
  runViewsFeed,
  VIEWS_MAX_FAILURES,
  type ViewsState,
} from "../../ui/src/run-views-store";

const card = (extra: Partial<PullRequestCard> = {}): PullRequestCard => ({
  repo: "acme/app",
  host: "github.com",
  number: 2,
  url: "https://github.com/acme/app/pull/2",
  title: "slugify: transliterate accented Latin letters",
  state: "draft",
  ci: { state: "passing", total: 1, failing: [], pending: 0 },
  live: true,
  ...extra,
});

const view = (...prs: PullRequestCard[]): RunPluginView => ({
  plugin: "github",
  id: "pr",
  placement: "run.section",
  title: "Pull requests",
  block: "pull_request",
  data: { pull_requests: prs },
});

/** Timers the test moves by hand. */
class Clock {
  now = 0;
  private timers: { at: number; fn: () => void; off: boolean }[] = [];
  setTimeout = (fn: () => void, ms: number) => {
    const t = { at: this.now + ms, fn, off: false };
    this.timers.push(t);
    return () => {
      t.off = true;
    };
  };
  get pending(): number[] {
    return this.timers.filter((t) => !t.off).map((t) => t.at - this.now);
  }
  advance(ms: number): void {
    this.now += ms;
    const due = this.timers.filter((t) => !t.off && t.at <= this.now);
    this.timers = this.timers.filter((t) => !due.includes(t) && !t.off);
    for (const t of due) t.fn();
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A node whose answer the test sets; it counts the reads. */
function node(first: RunPluginView[]) {
  let answer: RunPluginView[] | Error = first;
  let reads = 0;
  return {
    read: async () => {
      reads++;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    set: (next: RunPluginView[] | Error) => {
      answer = next;
    },
    get reads() {
      return reads;
    },
  };
}

describe("f12 the run window's pull requests", () => {
  test("f12_the_head_of_the_feed_names_each_pull_request_with_its_state", () => {
    expect(prChip(card())).toEqual({
      key: "github.com/acme/app#2",
      label: "#2",
      word: "Draft",
      tone: "off",
      title: "acme/app #2 · Draft · CI passing",
      url: "https://github.com/acme/app/pull/2",
    });
    expect(prChip(card({ state: "merged" }))).toMatchObject({ word: "Merged", tone: "ok" });
    expect(prChip(card({ state: "closed" }))).toMatchObject({ word: "Closed", tone: "bad" });
    // An open pull request whose CI is red or running says that first: it is what the person waits on.
    const red = card({
      state: "open",
      ci: { state: "failing", total: 2, failing: [{ name: "test", required: true }], pending: 0 },
    });
    expect(prChip(red)).toMatchObject({ word: "CI failing", tone: "bad" });
    expect(prChip(red).title).toBe("acme/app #2 · Open · CI failing: 1 check");
    expect(
      prChip(card({ state: "open", ci: { state: "pending", total: 2, failing: [], pending: 2 } })),
    ).toMatchObject({ word: "CI running", tone: "wait" });
    expect(prChip(card({ state: "open" }))).toMatchObject({ word: "Open", tone: "run" });
    // A link that is not http(s) is no link.
    expect(prChip(card({ url: "javascript:alert(1)" })).url).toBeUndefined();
  });

  test("f12_a_pull_request_two_views_name_is_one_chip", () => {
    const pr = card();
    expect(prChips([view(pr), { ...view(pr), id: "other" }]).map((c) => c.key)).toEqual([
      "github.com/acme/app#2",
    ]);
    expect(prChips(undefined)).toEqual([]);
    expect(prChips([view()])).toEqual([]);
  });

  test("f12_the_run_window_draws_them_in_its_panel_and_its_head", async () => {
    const src = await Bun.file(new URL("../../ui/src/task-feed.tsx", import.meta.url)).text();
    const panel = src.slice(
      src.indexOf("export function RunPanel("),
      src.indexOf("export function runWindowTitle("),
    );
    // In the panel, between the steps and the changes.
    expect(panel.indexOf("<RunPanelViews")).toBeGreaterThan(panel.indexOf("<Rail "));
    expect(panel.indexOf("<RunPanelViews")).toBeLessThan(panel.indexOf("<h3>Changes</h3>"));
    const screen = src.slice(src.indexOf("export function TaskFeedScreen("));
    const head = screen.slice(screen.indexOf("const head = ("), screen.indexOf("</header>"));
    expect(head).toContain("<PullRequestChips");
  });
});

describe("f15 the pull requests refresh after the run", () => {
  test("f15_the_pace_follows_the_run_and_its_open_pull_requests", () => {
    expect(viewsRefreshMs([view(card())], true)).toBe(VIEWS_LIVE_MS);
    // Over: read again while a pull request can still change on the host.
    expect(viewsRefreshMs([view(card())], false)).toBe(VIEWS_AFTER_MS);
    expect(viewsRefreshMs([view(card({ state: "open" }))], false)).toBe(VIEWS_AFTER_MS);
    // Merged or closed, or none at all: never again.
    expect(viewsRefreshMs([view(card({ state: "merged" }))], false)).toBeUndefined();
    expect(
      viewsRefreshMs(
        [view(card({ state: "merged" }), card({ number: 3, state: "closed" }))],
        false,
      ),
    ).toBeUndefined();
    expect(viewsRefreshMs([], false)).toBeUndefined();
    // A read that failed is tried again.
    expect(viewsRefreshMs(undefined, false)).toBe(VIEWS_AFTER_MS);
    // The node keeps the host's answers for half a minute: no faster than that once the run is over.
    expect(VIEWS_AFTER_MS).toBeGreaterThanOrEqual(30_000);
  });

  test("f15_a_merge_after_the_run_shows_without_a_reload_and_then_reading_stops", async () => {
    const clock = new Clock();
    const host = node([view(card())]);
    const feed = new RunViewsFeed(host.read, clock);
    const seen: ViewsState[] = [];
    const off = feed.subscribe((s) => seen.push(s), false);
    await flush();
    expect(seen.at(-1)?.views?.[0]?.data.pull_requests[0]?.state).toBe("draft");
    expect(clock.pending).toEqual([VIEWS_AFTER_MS]);
    // Merged on GitHub: the next read shows it, with no reload of the page.
    host.set([view(card({ state: "merged" }))]);
    clock.advance(VIEWS_AFTER_MS);
    await flush();
    expect(seen.at(-1)?.views?.[0]?.data.pull_requests[0]?.state).toBe("merged");
    expect(host.reads).toBe(2);
    // Nothing more can change: no more reads.
    expect(clock.pending).toEqual([]);
    clock.advance(10 * VIEWS_AFTER_MS);
    await flush();
    expect(host.reads).toBe(2);
    off();
  });

  test("f15_the_end_of_the_run_reads_at_once_then_at_the_slower_pace", async () => {
    const clock = new Clock();
    const host = node([view(card({ state: "open" }))]);
    const feed = new RunViewsFeed(host.read, clock);
    const off = feed.subscribe(() => undefined, true);
    await flush();
    expect(clock.pending).toEqual([VIEWS_LIVE_MS]);
    clock.advance(VIEWS_LIVE_MS);
    await flush();
    expect(host.reads).toBe(2);
    feed.setLive(false);
    await flush();
    expect(host.reads).toBe(3);
    expect(clock.pending).toEqual([VIEWS_AFTER_MS]);
    off();
    // Nobody shows the run: nothing is read.
    expect(clock.pending).toEqual([]);
  });

  test("f15_the_head_and_the_panel_share_one_read_and_a_failure_keeps_what_was_shown", async () => {
    const clock = new Clock();
    const host = node([view(card())]);
    const hubs = new WeakMap<object, Map<string, RunViewsFeed>>();
    const client = {};
    const make = () => new RunViewsFeed(host.read, clock);
    const a = runViewsFeed(hubs, client, "p:r_1", make);
    const b = runViewsFeed(hubs, client, "p:r_1", make);
    expect(a).toBe(b);
    const head: ViewsState[] = [];
    const panel: ViewsState[] = [];
    a.subscribe((s) => head.push(s), false);
    await flush();
    b.subscribe((s) => panel.push(s), false);
    expect(host.reads).toBe(1);
    expect(panel.at(-1)?.views).toEqual(head.at(-1)?.views);
    // The host cannot be reached now: the card stays as it was, with the error beside it, and is tried again.
    host.set(new Error("the node cannot be reached"));
    clock.advance(VIEWS_AFTER_MS);
    await flush();
    expect(head.at(-1)?.views?.[0]?.data.pull_requests[0]?.state).toBe("draft");
    expect(head.at(-1)?.error).toBe("the node cannot be reached");
    expect(clock.pending).toEqual([VIEWS_AFTER_MS]);
  });

  test("f15_a_page_out_of_sight_reads_nothing_until_it_is_back", async () => {
    const clock = new Clock();
    const host = node([view(card())]);
    let hidden = false;
    const feed = new RunViewsFeed(host.read, clock, () => hidden);
    feed.subscribe(() => undefined, false);
    await flush();
    hidden = true;
    clock.advance(VIEWS_AFTER_MS);
    await flush();
    expect(host.reads).toBe(1);
    hidden = false;
    clock.advance(VIEWS_AFTER_MS);
    await flush();
    expect(host.reads).toBe(2);
  });

  test("f15_a_run_whose_sections_keep_failing_is_read_less_often_then_no_more", async () => {
    const clock = new Clock();
    const host = node([]);
    host.set(new Error("the node cannot be reached"));
    const feed = new RunViewsFeed(host.read, clock);
    const leave = feed.subscribe(() => undefined, false);
    await flush();
    const waits: number[] = [];
    while (clock.pending.length > 0) {
      const ms = clock.pending[0] as number;
      waits.push(ms);
      clock.advance(ms);
      await flush();
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
    expect(host.reads).toBe(VIEWS_MAX_FAILURES);
    // A screen opened on the run again reads anew.
    leave();
    feed.subscribe(() => undefined, false);
    await flush();
    expect(host.reads).toBe(VIEWS_MAX_FAILURES + 1);
  });

  test("f15_a_read_asked_for_while_the_last_screen_left_is_not_made_twice_later", async () => {
    const clock = new Clock();
    let reads = 0;
    let release: () => void = () => undefined;
    const read = () => {
      reads++;
      return new Promise<RunPluginView[]>((resolve) => {
        release = () => resolve([view(card())]);
      });
    };
    const feed = new RunViewsFeed(read, clock);
    const off = feed.subscribe(() => undefined, true);
    feed.setLive(false);
    off();
    release();
    await flush();
    expect(reads).toBe(1);
    feed.subscribe(() => undefined, false);
    release();
    await flush();
    expect(reads).toBe(2);
    expect(clock.pending).toEqual([VIEWS_AFTER_MS]);
  });

  test("f15_a_run_no_screen_shows_is_let_go", async () => {
    const clock = new Clock();
    const host = node([view(card())]);
    const hubs = new WeakMap<object, Map<string, RunViewsFeed>>();
    const client = {};
    const make = () => new RunViewsFeed(host.read, clock);
    const a = runViewsFeed(hubs, client, "p:r_1", make);
    const off = a.subscribe(() => undefined, false);
    await flush();
    expect(hubs.get(client)?.size).toBe(1);
    off();
    expect(hubs.get(client)?.size).toBe(0);
    expect(runViewsFeed(hubs, client, "p:r_1", make)).not.toBe(a);
  });

  test("f15_the_run_window_reads_nothing_until_its_run_is_known", async () => {
    const src = await Bun.file(new URL("../../ui/src/task-feed.tsx", import.meta.url)).text();
    expect(
      src.match(/useRunViews\(runId, project, run === undefined \? undefined : live\)/g)?.length,
    ).toBe(2);
  });
});
