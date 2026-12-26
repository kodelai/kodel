/**
 * The node's `runs` event: a page gets it when the runs of a project change, not when the only thing that moved is
 * how long a quiet agent has been quiet (`quietMs`, which grows at every tick). A page that read everything again at
 * each such event dropped its read of the tasks every two seconds and showed an empty board. The stream test binds a
 * loopback port and is skipped with its reason where none can be bound.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import type { Session } from "@kodel-ai/node-client";
import { runsChangeKey, startWebServer } from "../src/web/server";
import { sourceOf } from "./web-source";
import { fake, node } from "./web-workers-support";

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the runs event of the node: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A run whose agent has been quiet for `quietMs`, as the node lists it. */
function quietRun(quietMs: number, step = "quiet 4d"): Session {
  return {
    id: "r_0mxp5hz75_fb02",
    pipeline: "dev",
    workdir: "/tmp/r",
    status: "running",
    activity: "quiet",
    quietMs,
    step,
    since: 1_797_366_320_300,
  } as Session;
}

async function listen(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers });
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no stream");
  const decoder = new TextDecoder();
  const box = { text: "" };
  void (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined || chunk.done) return;
      box.text += decoder.decode(chunk.value, { stream: true });
    }
  })();
  return { box, stop: () => reader.cancel().catch(() => undefined) };
}

const until = async (done: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

const count = (text: string, what: string) => text.split(what).length - 1;

describe("the runs event of the node", () => {
  test("quiet_runs_key_leaves_out_how_long_an_agent_is_quiet", () => {
    expect(runsChangeKey([quietRun(1_000)], 0)).toBe(runsChangeKey([quietRun(9_000)], 0));
    // what a page shows of it is still a change
    expect(runsChangeKey([quietRun(1_000, "quiet 4d")], 0)).not.toBe(
      runsChangeKey([quietRun(1_000, "quiet 5d")], 0),
    );
    expect(runsChangeKey([quietRun(1_000)], 0)).not.toBe(runsChangeKey([quietRun(1_000)], 1));
    expect(runsChangeKey([quietRun(1_000)], 0)).not.toBe(runsChangeKey([], 0));
  });

  portTest("quiet_runs_event_is_not_sent_while_only_the_quiet_time_grows", async () => {
    const n = await node(fake());
    cleanups.push(n.cleanup);
    let ticks = 0;
    const run = { step: "quiet 4d" };
    const api = {
      ...n.api,
      sessions: async () => {
        ticks += 1;
        return { sessions: [quietRun(349_148_187 + ticks * 2_000, run.step)], proposals: 0 };
      },
    };
    const web = startWebServer({
      handler: n.handler,
      source: sourceOf([{ api }]),
      keepAliveMs: 60_000,
      pollMs: 30,
    });
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => web.close(100));
    const address = web.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const stream = await listen(`http://127.0.0.1:${port}/v1/events`, { cookie: n.cookie });
    cleanups.push(stream.stop);
    await until(() => stream.box.text.includes("event: runs"));
    const before = ticks;
    await until(() => ticks >= before + 5);
    expect(ticks).toBeGreaterThanOrEqual(before + 5);
    expect(count(stream.box.text, "event: runs")).toBe(1);
    // a change a page shows is sent
    run.step = "quiet 5d";
    await until(() => count(stream.box.text, "event: runs") === 2);
    expect(count(stream.box.text, "event: runs")).toBe(2);
    expect(stream.box.text).toContain('"step":"quiet 5d"');
  });
});
