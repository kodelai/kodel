/** TASK-RDET part 7: the live layer of a run's pages — paced, stopped by `null`, bounded, never journaled. */
import { describe, expect, test } from "bun:test";
import { LIVE_LIMITS, LiveLayer, type RefreshAnswer } from "../src/plugins/live-layer";

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("rdet the live layer", () => {
  test("rdet_refresh_is_asked_at_most_every_30_seconds_while_a_page_asks", async () => {
    let now = 0;
    const layer = new LiveLayer(() => now);
    let asked = 0;
    const ask = async (): Promise<RefreshAnswer> => ({
      facts: { pr: { state: `s${++asked}` } },
      every_s: 5,
    });
    expect(layer.read("r/pr/gh", ask)).toBeUndefined();
    await settle();
    expect(layer.read("r/pr/gh", ask)).toEqual({ facts: { pr: { state: "s1" } }, at: 0 });
    now = 10_000;
    layer.read("r/pr/gh", ask);
    await settle();
    // `every_s: 5` is raised to 30.
    expect(asked).toBe(1);
    now = 31_000;
    layer.read("r/pr/gh", ask);
    await settle();
    expect(asked).toBe(2);
  });

  test("rdet_null_stops_refresh_until_the_pages_are_opened_again", async () => {
    let now = 0;
    const layer = new LiveLayer(() => now);
    let asked = 0;
    const ask = async (): Promise<RefreshAnswer> => {
      asked += 1;
      return { facts: null };
    };
    layer.read("k", ask);
    await settle();
    now = 60_000;
    layer.read("k", ask);
    await settle();
    expect(asked).toBe(1);
    // Nobody asked for two minutes: the pages were closed; opened again, it may ask again.
    now += LIVE_LIMITS.reopenAfterMs + 1;
    layer.read("k", ask);
    await settle();
    expect(asked).toBe(2);
  });

  test("rdet_a_refresh_that_hangs_or_throws_keeps_no_page_waiting_and_the_node_bounds_them", async () => {
    const layer = new LiveLayer(() => 0);
    const hang = () => new Promise<RefreshAnswer>(() => {});
    for (let i = 0; i < 10; i++) expect(layer.read(`k${i}`, hang)).toBeUndefined();
    let asked = 0;
    layer.read("other", async () => {
      asked += 1;
      return { facts: {} };
    });
    // Four hang already: the node starts no more.
    expect(asked).toBe(0);
    const failing = new LiveLayer(() => 0);
    expect(failing.read("x", async () => Promise.reject(new Error("boom")))).toBeUndefined();
    await settle();
  });
});
