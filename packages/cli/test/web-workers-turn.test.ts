import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { workerSessions } from "../src/web/workers";
import { fake, sessionId, started } from "./web-workers-support";

const WORKER = { title: "Fix the login", branch: "kodel/w00000001", shared: false };

const event = (seq: number, type: string, more: Record<string, unknown>): SessionEvent =>
  ({ ...started(seq), type, ...more }) as unknown as SessionEvent;

describe("the turn of a session started by hand (TASK-36SQ)", () => {
  test("36sq_a_live_session_says_whether_its_turn_ended", async () => {
    const f = fake();
    f.add({ name: "kx-w00000001", id: sessionId(1), worker: WORKER });
    const sessions = workerSessions(f.deps);

    f.feed = [started(1), event(2, "turn.started", { turn: 1, origin: "person" })];
    expect((await sessions.list()).map((w) => w.turn)).toEqual(["working"]);

    f.feed = [...f.feed, event(3, "turn.completed", { turn: 1, status: "ok" })];
    expect((await sessions.list()).map((w) => w.turn)).toEqual(["idle"]);
  });

  test("36sq_the_feed_is_read_again_only_when_the_session_wrote_more", async () => {
    const f = fake();
    const row = f.add({
      name: "kx-w00000001",
      id: sessionId(1),
      worker: WORKER,
      status: { state: "running", lastOutputAt: 100 },
    });
    let reads = 0;
    const feed = f.deps.adapter.feed?.bind(f.deps.adapter);
    f.deps.adapter.feed = async (id, from) => {
      reads += 1;
      return (await feed?.(id, from)) ?? [];
    };
    const sessions = workerSessions(f.deps);
    f.feed = [started(1), event(2, "turn.started", { turn: 1, origin: "person" })];
    expect((await sessions.list()).map((w) => w.turn)).toEqual(["working"]);
    expect((await sessions.list()).map((w) => w.turn)).toEqual(["working"]);
    expect(reads).toBe(1);
    f.feed = [...f.feed, event(3, "turn.completed", { turn: 1, status: "ok" })];
    row.status = { state: "running", lastOutputAt: 200 };
    expect((await sessions.list()).map((w) => w.turn)).toEqual(["idle"]);
    expect(reads).toBe(2);
  });

  test("36sq_a_session_that_no_longer_lives_has_no_turn", async () => {
    const f = fake();
    f.add({
      name: "kx-w00000001",
      id: sessionId(1),
      worker: WORKER,
      status: { state: "exited" },
    });
    f.feed = [started(1), event(2, "turn.completed", { turn: 1, status: "ok" })];
    const [view] = await workerSessions(f.deps).list();
    expect(view?.state).toBe("exited");
    expect(view?.turn).toBeUndefined();
  });
});
