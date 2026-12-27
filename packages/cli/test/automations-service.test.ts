import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCreated, claimEnd, readStarts, writeStart } from "@kodel-ai/local";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import {
  type AutomationRef,
  type AutomationSpec,
  type AutomationStart,
  DEFAULT_AUTOMATION_LIMITS,
  START_VERSION,
} from "@kodel-ai/pipeline-core/automations";
import {
  type AutomationPorts,
  type AutomationsService,
  createAutomations,
  type StartedSession,
} from "../src/node/automations";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Sessions that do what the test says. */
class Sessions {
  made: { ref: AutomationRef; text: string; session: StartedSession }[] = [];
  events = new Map<string, SessionEvent[]>();
  live = new Set<string>();
  byPerson = new Set<string>();
  told: string[] = [];
  stopped: string[] = [];
  problem: string | undefined;
  held: string | undefined;
  room = true;
  unknown = false;
  opening = false;
  gone = new Set<string>();
  seq = 0;
  constructor(private readonly now: () => number) {}

  say(id: string, event: Record<string, unknown>): void {
    const list = this.events.get(id) ?? [];
    list.push({ v: 1, seq: ++this.seq, ts: this.now(), ...event } as unknown as SessionEvent);
    this.events.set(id, list);
  }
  begin(id: string): void {
    this.say(id, { type: "turn.started", turn: `t${this.seq}`, origin: "start" });
  }
  end(id: string, usd = 0.1, status = "ok"): void {
    this.say(id, {
      type: "turn.completed",
      turn: `t${this.seq}`,
      status,
      cost: { usd },
      tokens: { input: 10, output: 5 },
    });
  }
  ports(): AutomationPorts {
    return {
      check: async () =>
        this.opening
          ? { problem: "not open", opening: true }
          : this.problem === undefined
            ? { skill_hash: "h1" }
            : { problem: this.problem },
      held: () => this.held,
      room: async () => this.room,
      start: async ({ ref, text }) => {
        const id = `s${this.made.length + 1}`;
        const session = { id, name: `kx-${id}`, engine: "claude", branch: `kodel/${id}` };
        this.made.push({ ref, text, session });
        this.live.add(id);
        this.begin(id);
        return { ok: true, session };
      },
      find: async (_run, ref) =>
        this.made.find((m) => m.ref.id === ref.id && m.ref.start === ref.start)?.session,
      look: async (start) => {
        const id = start.session?.id ?? "";
        if (this.unknown) return { live: true, stopped: false, events: [], unknown: true };
        if (!this.events.has(id)) return undefined;
        return {
          live: this.live.has(id),
          stopped: this.byPerson.has(id),
          events: [...(this.events.get(id) ?? [])],
        };
      },
      tell: async (start, text) => {
        this.told.push(text);
        this.begin(start.session?.id ?? "");
        return true;
      },
      stop: async (start) => {
        const id = start.session?.id ?? "";
        this.stopped.push(id);
        this.live.delete(id);
      },
      changes: async () => ({ files: 2, added: 10, removed: 1 }),
      states: async (created) => created.map(() => undefined),
      noSandbox: () => false,
      project: (id) => ({ id, uuid: `u-${id}` }),
      serves: (run) => run.project === undefined || !this.gone.has(run.project.id),
    };
  }
}

let base: string;
let at: number;
let sessions: Sessions;
let service: AutomationsService;
const T0 = Date.UTC(2026, 11, 28, 8, 30);

const open = async (): Promise<AutomationsService> =>
  createAutomations({
    base,
    now: () => at,
    timeZone: "UTC",
    redact: (t) => t,
    log: () => {},
    ports: sessions.ports(),
  });

const spec = (limits: Partial<AutomationSpec["limits"]> = {}): AutomationSpec => ({
  name: "Audit",
  on: [{ id: "t-main", trigger: "schedule", settings: { repeat: "hourly", time_zone: "UTC" } }],
  run: { as: "worker", project: { id: "shop" }, skill: "audit", arguments: "all" },
  limits: { ...DEFAULT_AUTOMATION_LIMITS, budget_start: 5, budget_day: 20, ...limits },
});
const starts = async (id: string) => (await service.detail(id)).starts;
const finish = (
  id: string,
  start: string,
  outcome: "done" | "nothing" | "failed" = "done",
  more = {},
) =>
  claimEnd(base, id, start, {
    v: START_VERSION,
    at,
    by: "agent",
    outcome,
    summary: "3 findings",
    ...(outcome === "failed" ? { counted: true as const } : {}),
    ...more,
  });
const lastSession = () => sessions.made[sessions.made.length - 1]?.session.id ?? "";
/** The next hour's start, ended by its agent. */
const hour = async (id: string, outcome: "done" | "nothing" | "failed") => {
  at += HOUR;
  await service.tick();
  const [now] = await starts(id);
  await finish(id, now?.id ?? "", outcome);
  sessions.end(lastSession());
  await service.tick();
};

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "auto-svc-"));
  at = T0;
  sessions = new Sessions(() => at);
  service = await open();
});
afterEach(async () => {
  await service.close();
  rmSync(base, { recursive: true, force: true });
});

describe("the schedule", () => {
  test("auto1_a_planned_start_runs_once_and_ends_with_its_result", async () => {
    const { id } = await service.create(spec(), true, "device d");
    await service.tick();
    expect(sessions.made).toHaveLength(0);
    at = Date.UTC(2026, 11, 28, 9, 0, 3);
    await Promise.all([service.tick(), service.tick()]);
    await service.tick();
    expect(sessions.made.map((m) => m.text)).toEqual(["/audit all"]);
    const [going] = await starts(id);
    expect(going).toMatchObject({ state: "running", by: { kind: "trigger" } });
    await appendCreated(base, id, going?.id ?? "", {
      v: 1,
      at,
      kind: "task",
      id: "T-1",
      project: "shop",
    });
    await finish(id, going?.id ?? "");
    await service.tick();
    // The turn that finished still runs: its cost is not known, and the session is left alone.
    expect(sessions.stopped).toEqual([]);
    sessions.end(lastSession(), 0.4);
    await service.tick();
    const done = await service.start(id, going?.id ?? "");
    expect(done).toMatchObject({
      state: "closed",
      outcome: "done",
      summary: "3 findings",
      cost: { usd: 0.4 },
      changes: { files: 2 },
      counts: { tasks: 1 },
      fresh: true,
      skill_hash: "h1",
      branch: "kodel/s1",
    });
    expect(sessions.stopped).toEqual(["s1"]);
    expect(service.creatorOf("shop", "T-1")).toMatchObject({ automation: id, start: going?.id });
    await service.seen(id, going?.id ?? "");
    expect((await service.list()).automations[0]).toMatchObject({
      fresh: 0,
      month: { usd: 0.4, starts: 1 },
    });
  });

  test("auto1_a_restart_never_starts_the_same_time_twice", async () => {
    const { id } = await service.create(spec(), true, "d");
    at += HOUR;
    await service.tick();
    expect(sessions.made).toHaveLength(1);
    // Killed between the intention and the cursor: the start is there, the cursor is not.
    rmSync(join(base, "automations", id, "state.json"));
    await service.close();
    service = await open();
    await service.tick();
    await service.tick();
    expect(sessions.made).toHaveLength(1);
    expect(await starts(id)).toHaveLength(1);
    expect((await starts(id))[0]).toMatchObject({ state: "running" });
  });

  test("auto1_a_start_waits_while_the_node_still_opens_its_project", async () => {
    const { id } = await service.create(spec(), true, "d");
    await service.close();
    at += HOUR;
    sessions.opening = true;
    service = await open();
    await service.tick();
    expect((await starts(id))[0]?.state).toBe("queued");
    expect((await service.list()).automations[0]?.problem).toBeUndefined();
    sessions.opening = false;
    await service.tick();
    expect((await starts(id)).map((s) => s.state)).toEqual(["running"]);
    expect(sessions.made).toHaveLength(1);
  });

  test("auto1_an_intention_with_no_session_fails_and_is_not_tried_again", async () => {
    const { id } = await service.create(spec(), true, "d");
    at += HOUR;
    await service.tick();
    const [stored] = await readStarts(base, id);
    const { session: _s, ...bare } = stored as AutomationStart;
    // As a node killed while it made the session leaves it: once with a session of that start, once with none.
    await writeStart(base, { ...bare, state: "starting" });
    await service.close();
    service = await open();
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ state: "running" });

    await writeStart(base, { ...bare, state: "starting" });
    sessions.made = [];
    await service.close();
    service = await open();
    await service.tick();
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("restarted"),
    });
    expect(sessions.made).toHaveLength(0);
    expect((await service.list()).automations[0]?.enabled).toBe(true);
  });

  test("auto1_a_missed_start_is_made_up_once_within_a_day", async () => {
    const { id } = await service.create(spec(), true, "d");
    await service.close();
    at += 5 * HOUR;
    service = await open();
    await service.tick();
    expect(await starts(id)).toHaveLength(1);
    expect((await starts(id))[0]).toMatchObject({ state: "running", by: { late: true } });
  });

  test("auto1_a_start_more_than_a_day_late_or_told_to_skip_is_skipped", async () => {
    const daily = {
      ...spec(),
      on: [
        {
          id: "t-main",
          trigger: "schedule",
          settings: { repeat: "once", date: "2026-12-28", time: "09:00", time_zone: "UTC" },
        },
      ],
    };
    const { id } = await service.create(daily, true, "d");
    const { id: other } = await service.create(spec({ missed: "skip" }), true, "d");
    at += 26 * HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ outcome: "skipped" });
    expect((await starts(other))[0]).toMatchObject({
      outcome: "skipped",
      reason: "The node was off at that time.",
    });
    expect(sessions.made).toHaveLength(0);
  });

  test("auto1_the_time_it_was_off_is_not_made_up", async () => {
    const { id } = await service.create(spec(), false, "d");
    at += 5 * HOUR;
    await service.enable(id, true, "d");
    await service.tick();
    expect(await starts(id)).toHaveLength(0);
  });

  test("auto1_a_pause_of_the_node_skips_and_run_now_works", async () => {
    const { id } = await service.create(spec(), true, "d");
    sessions.held = "The node is paused.";
    at += HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({
      outcome: "skipped",
      reason: "The node is paused.",
    });
    await service.run(id, "one");
    await service.tick();
    expect(sessions.made.map((m) => m.text)).toEqual(["/audit one"]);
  });
});

describe("a start that meets another", () => {
  test("auto1_wait_keeps_one_waiting_and_later_ones_join_it", async () => {
    const { id } = await service.create(spec({ time_minutes: 600 }), true, "d");
    at += HOUR;
    await service.tick();
    for (let i = 0; i < 3; i++) {
      at += HOUR;
      await service.tick();
    }
    const list = await starts(id);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ state: "queued", waits_for: "last", joined: 2 });
    await finish(id, list[1]?.id ?? "");
    sessions.end("s1");
    await service.tick();
    await service.tick();
    expect(sessions.made).toHaveLength(2);
  });

  test("auto1_fail_ends_at_once_without_a_session_and_does_not_count", async () => {
    const { id } = await service.create(
      spec({ overlap: "fail", time_minutes: 600, pause_after: 1 }),
      true,
      "d",
    );
    at += HOUR;
    await service.tick();
    at += HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ outcome: "failed", state: "closed" });
    expect(sessions.made).toHaveLength(1);
    expect((await service.list()).automations[0]?.enabled).toBe(true);
  });

  test("auto1_no_free_place_waits_an_hour_then_skips", async () => {
    const { id } = await service.create(spec({ missed: "start" }), true, "d");
    sessions.room = false;
    at += HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ state: "queued", waits_for: "place" });
    at += 59 * MIN;
    await service.tick();
    expect((await starts(id)).at(-1)).toMatchObject({ state: "queued" });
    at += 2 * MIN;
    await service.tick();
    expect((await starts(id)).at(-1)).toMatchObject({
      outcome: "skipped",
      reason: "No free place for an hour.",
    });
  });
});

describe("the end of a start", () => {
  test("auto1_one_reminder_then_no_result", async () => {
    const { id } = await service.create(spec(), true, "d");
    await service.run(id);
    await service.tick();
    sessions.end("s1");
    await service.tick();
    expect(sessions.told).toHaveLength(1);
    await service.tick();
    expect(sessions.told).toHaveLength(1);
    at += 1000;
    sessions.end("s1");
    await service.tick();
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ outcome: "no_result" });
    expect(sessions.told).toHaveLength(1);
  });

  test("auto1_the_time_limit_stops_the_session", async () => {
    const { id } = await service.create(spec(), true, "d");
    await service.run(id);
    await service.tick();
    at += 59 * MIN;
    await service.tick();
    expect(sessions.stopped).toEqual([]);
    at += MIN;
    await service.tick();
    expect(sessions.stopped).toEqual(["s1"]);
    expect((await starts(id)).at(-1)).toMatchObject({
      outcome: "failed",
      reason: "Stopped after 60 minutes.",
    });
  });

  test("auto1_a_project_that_is_not_open_ends_nothing_before_the_limit", async () => {
    const { id } = await service.create(spec(), false, "d");
    await service.run(id);
    await service.tick();
    sessions.end("s1", 0.7);
    sessions.begin("s1");
    await service.tick();
    sessions.unknown = true;
    at += 10 * MIN;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ state: "running", cost: { usd: 0.7 } });
  });

  test("auto1_a_stop_of_the_person_is_not_a_failure", async () => {
    const { id } = await service.create(spec({ pause_after: 1 }), true, "d");
    at += HOUR;
    await service.tick();
    sessions.live.delete("s1");
    sessions.byPerson.add("s1");
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ outcome: "stopped" });
    expect((await service.list()).automations[0]?.enabled).toBe(true);
    const made = await service.run(id);
    await service.stop(id, made.id);
    expect((await starts(id))[0]).toMatchObject({ outcome: "stopped" });
    expect(sessions.stopped).toContain("s2");
  });

  test("auto1_what_a_person_asks_after_the_end_changes_nothing", async () => {
    const { id } = await service.create(spec(), false, "d");
    const made = await service.run(id);
    await service.tick();
    await finish(id, made.id);
    at += 10;
    sessions.end("s1", 0.2);
    sessions.say("s1", { type: "message.person", text: "why?" });
    at += 10;
    sessions.begin("s1");
    sessions.end("s1", 9);
    await service.tick();
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ outcome: "done", cost: { usd: 0.2 } });
    expect(sessions.stopped).toEqual([]);
  });

  test("auto1_cannot_start_says_why_makes_no_session_and_does_not_count", async () => {
    const { id } = await service.create(spec({ pause_after: 1 }), true, "d");
    sessions.problem = "claude is not signed in";
    await expect(service.run(id)).rejects.toThrow("not signed in");
    at += HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({
      outcome: "skipped",
      cannot_start: true,
      reason: "claude is not signed in",
    });
    expect((await service.list()).automations[0]).toMatchObject({
      enabled: true,
      problem: "claude is not signed in",
    });
    expect(sessions.made).toHaveLength(0);
  });
});

describe("the bounds", () => {
  test("auto1_three_failures_in_a_row_pause_it_and_turning_on_begins_anew", async () => {
    const { id } = await service.create(spec(), true, "d");
    await hour(id, "failed");
    await hour(id, "nothing");
    await hour(id, "failed");
    await hour(id, "failed");
    expect((await service.list()).automations[0]?.enabled).toBe(true);
    await hour(id, "failed");
    const [paused] = (await service.list()).automations;
    expect(paused).toMatchObject({ enabled: false, paused: { failures: 3 } });
    expect(paused?.next_at).toBeUndefined();
    at += HOUR;
    await service.tick();
    expect(sessions.made).toHaveLength(5);
    const on = await service.enable(id, true, "d");
    expect(on.paused).toBeUndefined();
    await hour(id, "failed");
    expect((await service.list()).automations[0]?.enabled).toBe(true);
  });

  test("auto1_the_budget_of_a_start_stops_the_next_turn_not_the_one_that_runs", async () => {
    const { id } = await service.create(spec({ budget_start: 1 }), false, "d");
    await service.run(id);
    await service.tick();
    sessions.end("s1", 3);
    sessions.begin("s1");
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({ state: "running", cost: { usd: 3 } });
    sessions.end("s1", 1);
    await service.tick();
    await service.tick();
    expect(sessions.told).toEqual([]);
    expect((await starts(id))[0]).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("budget"),
    });
    expect(sessions.stopped).toEqual(["s1"]);
  });

  test("auto1_the_budget_of_a_day_holds_until_the_next_day", async () => {
    const { id } = await service.create(spec({ budget_start: 1, budget_day: 1 }), true, "d");
    at += HOUR;
    await service.tick();
    const [first] = await starts(id);
    await finish(id, first?.id ?? "");
    sessions.end("s1", 1.5);
    await service.tick();
    const [view] = (await service.list()).automations;
    expect(view).toMatchObject({ budget_reached: true, next_at: Date.UTC(2026, 11, 29) });
    await expect(service.run(id)).rejects.toThrow("budget");
    at += HOUR;
    await service.tick();
    expect((await starts(id))[0]).toMatchObject({
      outcome: "skipped",
      reason: "The budget of the day is reached.",
    });
    at = Date.UTC(2026, 11, 29, 0, 0, 5);
    await service.tick();
    expect(sessions.made).toHaveLength(2);
  });

  test("auto1_turning_on_needs_both_budgets", async () => {
    const { budget_day: _d, ...limits } = spec().limits;
    const bare = { ...spec(), limits };
    await expect(service.create(bare, true, "d")).rejects.toThrow("set both budgets");
    const { id } = await service.create(bare, false, "d");
    await expect(service.enable(id, true, "d")).rejects.toThrow("set both budgets");
  });
});

describe("the definition", () => {
  test("auto1_a_change_from_an_older_one_is_refused_and_a_new_time_starts_from_now", async () => {
    const made = await service.create(spec(), true, "d");
    const changed = await service.change(made.id, made.rev, { ...spec(), name: "Audit 2" }, "d");
    expect(changed).toMatchObject({ rev: 2, name: "Audit 2" });
    await expect(service.change(made.id, made.rev, spec(), "d")).rejects.toMatchObject({
      code: "conflict",
    });
    const early = [
      {
        id: "t-main",
        trigger: "schedule",
        settings: { repeat: "daily", time: "08:00", time_zone: "UTC" },
      },
    ];
    await service.change(made.id, 2, { ...spec(), on: early }, "d");
    await service.tick();
    expect(await starts(made.id)).toHaveLength(0);
  });

  test("auto1_a_deleted_one_leaves_the_list_and_its_history_stays", async () => {
    const { id } = await service.create(spec(), true, "d");
    const made = await service.run(id);
    await expect(service.remove(id, "d")).rejects.toThrow("stop it first");
    await service.stop(id, made.id);
    await service.remove(id, "d");
    expect((await service.list()).automations).toEqual([]);
    expect(await readStarts(base, id)).toHaveLength(1);
    await service.close();
    service = await open();
    at += HOUR;
    await service.tick();
    expect((await service.list()).automations).toEqual([]);
    expect(sessions.made).toHaveLength(1);
  });
});
