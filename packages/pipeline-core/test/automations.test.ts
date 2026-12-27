/** The pure parts of the automations: the schedule's maths, the formats, the pause and the cost of a start. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Automation,
  type AutomationStart,
  artifactKindOf,
  artifactNameProblem,
  automationChanges,
  automationOnProblem,
  automationProblem,
  createdCodec,
  cursorCodec,
  decodeAutomation,
  decodeAutomationProposal,
  encodeAutomation,
  encodeAutomationProposal,
  failuresInARow,
  firstMessage,
  isNewResult,
  lastOf,
  localDay,
  nextLocalDay,
  nextOf,
  plannedStartId,
  readTrigger,
  START_ID,
  scheduleSettingsSchema,
  scheduleWords,
  specOf,
  startCodec,
  startEndCodec,
  turnsOf,
} from "../src/automations";
import type { SessionEvent } from "../src/sessions/events";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
const FIXTURES = join(import.meta.dir, "../../../fixtures/formats/automations-v1");

describe("auto1 schedule", () => {
  const daily = { repeat: "daily", time: "09:00", time_zone: "Europe/Madrid" } as const;

  test("auto1_daily_keeps_the_local_time_over_a_change_of_the_clock", () => {
    // Madrid moves on 2027-03-28 at 02:00 to 03:00.
    expect(iso(nextOf(daily, at("2027-03-27T08:00:00Z")))).toBe("2027-03-28T07:00:00.000Z");
    expect(iso(nextOf(daily, at("2027-03-26T09:00:00Z")))).toBe("2027-03-27T08:00:00.000Z");
    expect(iso(lastOf(daily, at("2027-03-28T06:59:00Z")))).toBe("2027-03-27T08:00:00.000Z");
  });

  test("auto1_a_time_that_does_not_exist_moves_to_the_next_valid_moment", () => {
    const night = { ...daily, time: "02:30" } as const;
    expect(iso(nextOf(night, at("2027-03-27T12:00:00Z")))).toBe("2027-03-28T01:00:00.000Z");
    // the day after is at its own time again
    expect(iso(nextOf(night, at("2027-03-28T01:00:00Z")))).toBe("2027-03-29T00:30:00.000Z");
  });

  test("auto1_a_time_that_comes_twice_starts_once", () => {
    const night = { ...daily, time: "02:30" } as const;
    // 2027-10-31: 03:00 CEST goes back to 02:00 CET; 02:30 is at 00:30Z and again at 01:30Z.
    const first = nextOf(night, at("2027-10-30T12:00:00Z"));
    expect(iso(first)).toBe("2027-10-31T00:30:00.000Z");
    expect(iso(nextOf(night, first ?? 0))).toBe("2027-11-01T01:30:00.000Z");
    expect(iso(lastOf(night, at("2027-10-31T05:00:00Z")))).toBe("2027-10-31T00:30:00.000Z");
  });

  test("auto1_hourly_is_the_top_of_the_local_hour", () => {
    const kolkata = { repeat: "hourly", time_zone: "Asia/Kolkata" } as const;
    expect(iso(nextOf(kolkata, at("2026-12-25T10:05:00Z")))).toBe("2026-12-25T10:30:00.000Z");
    expect(iso(nextOf(kolkata, at("2026-12-25T10:30:00Z")))).toBe("2026-12-25T11:30:00.000Z");
    expect(iso(lastOf(kolkata, at("2026-12-25T10:30:00Z")))).toBe("2026-12-25T10:30:00.000Z");
  });

  test("auto1_weekly_and_once", () => {
    const weekly = {
      repeat: "weekly",
      days: ["wed", "mon"],
      time: "09:00",
      time_zone: "UTC",
    } as const;
    const settings = { ...weekly, days: [...weekly.days] };
    // 2026-12-25 is a Friday
    const first = nextOf(settings, at("2026-12-25T10:00:00Z"));
    expect(iso(first)).toBe("2026-12-28T09:00:00.000Z");
    expect(iso(nextOf(settings, first ?? 0))).toBe("2026-12-30T09:00:00.000Z");
    expect(iso(lastOf(settings, at("2026-12-28T08:59:59Z")))).toBe("2026-12-23T09:00:00.000Z");
    expect(scheduleWords(settings)).toBe("Every Mon, Wed at 09:00");
    const once = { repeat: "once", date: "2026-12-31", time: "09:00", time_zone: "UTC" } as const;
    expect(iso(nextOf(once, at("2026-12-25T10:00:00Z")))).toBe("2026-12-31T09:00:00.000Z");
    expect(nextOf(once, at("2026-12-31T09:00:00Z"))).toBeUndefined();
    expect(lastOf(once, at("2026-12-31T08:59:00Z"))).toBeUndefined();
    expect(scheduleWords(once)).toBe("Once, 31 Dec 2026 at 09:00");
  });

  test("auto1_every_next_is_the_last_of_its_own_moment", () => {
    for (const time_zone of ["UTC", "America/New_York", "Australia/Lord_Howe", "Asia/Kathmandu"]) {
      for (const settings of [
        { repeat: "hourly", time_zone },
        { repeat: "daily", time: "02:15", time_zone },
      ] as const) {
        let ms = at("2027-03-01T00:00:00Z");
        for (let i = 0; i < 300; i++) {
          const next = nextOf(settings, ms);
          expect(next).toBeGreaterThan(ms);
          expect(lastOf(settings, next ?? 0)).toBe(next as number);
          ms = next ?? 0;
        }
      }
    }
  });

  test("auto1_the_day_of_a_budget_is_a_day_of_the_zone", () => {
    expect(localDay(at("2026-12-25T23:30:00Z"), "Europe/Madrid")).toBe("2026-12-26");
    expect(iso(nextLocalDay(at("2026-12-25T23:30:00Z"), "Europe/Madrid"))).toBe(
      "2026-12-26T23:00:00.000Z",
    );
  });

  test("auto1_settings_that_cannot_be_used_are_refused", () => {
    const refused = [
      { repeat: "daily", time: "24:00", time_zone: "UTC" },
      { repeat: "daily", time: "09:00", time_zone: "Mars/Base" },
      { repeat: "daily", time: "09:00" },
      { repeat: "weekly", days: [], time: "09:00", time_zone: "UTC" },
      { repeat: "once", date: "2026-02-30", time: "09:00", time_zone: "UTC" },
      { repeat: "cron", cron: "* * * * *", time_zone: "UTC" },
    ];
    for (const one of refused) expect(scheduleSettingsSchema.safeParse(one).success).toBe(false);
    expect(readTrigger({ trigger: "github.pull_request", settings: {} }).ok).toBe(false);
  });
});

const automation = (): Automation => {
  const read = decodeAutomation(
    JSON.parse(readFileSync(join(FIXTURES, "automation.json"), "utf8")),
  );
  if (!read.ok) throw new Error(read.why);
  return read.automation;
};

describe("auto1 formats", () => {
  test("auto1_the_fixtures_are_read_and_written_back_as_they_are", () => {
    const text = readFileSync(join(FIXTURES, "automation.json"), "utf8");
    expect(encodeAutomation(automation())).toBe(text);
    for (const [file, codec] of [
      ["start.json", startCodec],
      ["end.json", startEndCodec],
      ["state.json", cursorCodec],
      ["created.jsonl", createdCodec],
    ] as const) {
      const stored = readFileSync(join(FIXTURES, file), "utf8").trimEnd();
      const read = codec.decode(JSON.parse(stored));
      if (!read.ok) throw new Error(`${file}: ${read.why}`);
      expect(codec.encode(read.value as never)).toBe(stored);
    }
  });

  test("auto2_the_fixture_of_a_proposal_is_read_and_written_back_as_it_is", () => {
    const stored = readFileSync(join(FIXTURES, "proposal.json"), "utf8");
    const read = decodeAutomationProposal(JSON.parse(stored));
    if (!read.ok) throw new Error(read.why);
    expect(encodeAutomationProposal(read.proposal).trimEnd()).toBe(stored.trimEnd());
    expect(decodeAutomationProposal({ ...read.proposal, v: 2 })).toMatchObject({
      ok: false,
      code: "NEWER_FORMAT",
    });
    // A change without its fields, or a new one without its definition, is not a proposal.
    const { fields: _fields, ...bare } = read.proposal;
    expect(decodeAutomationProposal(bare).ok).toBe(false);
    expect(decodeAutomationProposal({ ...bare, kind: "create", rev: undefined }).ok).toBe(false);
  });

  test("auto2_what_changes_is_read_from_the_two_definitions", () => {
    const was = specOf(automation());
    const becomes = { ...was, limits: { ...was.limits, budget_start: 1.5, time_minutes: 90 } };
    expect(automationChanges(was, becomes).map((c) => [c.field, c.becomes])).toEqual([
      ["budget_start", "$1.50"],
      ["time_minutes", "90 min"],
    ]);
    expect(automationChanges(was, was)).toEqual([]);
  });

  test("auto1_a_newer_format_is_not_read_and_an_unknown_field_is_dropped", () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES, "automation.json"), "utf8"));
    const newer = decodeAutomation({ ...raw, v: 2 });
    expect(newer.ok ? "" : newer.code).toBe("NEWER_FORMAT");
    const more = decodeAutomation({ ...raw, later: true, limits: { ...raw.limits, more: 1 } });
    expect(more.ok && more.automation).toEqual(automation());
  });

  test("auto1_a_spec_has_one_target_and_a_worker_a_project", () => {
    const spec = specOf(automation());
    expect(automationProblem(spec)).toBeUndefined();
    const run = (change: object) => automationProblem({ ...spec, run: { ...spec.run, ...change } });
    expect(run({ prompt: "x" })).toContain("one of a skill and a prompt");
    expect(run({ skill: undefined })).toContain("one of a skill and a prompt");
    expect(run({ as: "worker", project: undefined })).toContain("one project");
    expect(run({ engine: undefined })).toContain("engine");
    expect(run({ effort: "minimal" })).toContain("minimal");
    expect(run({ engine: "opencode", model: "gpt" })).toContain("provider/model");
  });

  test("auto1_it_is_turned_on_only_with_a_trigger_and_both_budgets", () => {
    const spec = specOf(automation());
    expect(automationOnProblem(spec)).toBeUndefined();
    const { budget_day: _, ...limits } = spec.limits;
    expect(automationOnProblem({ ...spec, limits })).toBe("set both budgets");
    expect(automationOnProblem({ ...spec, on: [] })).toBe("say when it starts");
  });

  test("auto1_the_first_message_calls_the_skill_with_its_arguments", () => {
    expect(firstMessage({ as: "worker", skill: "review", arguments: " 12 " })).toBe("/review 12");
    expect(firstMessage({ as: "worker", skill: "review" }, "9")).toBe("/review 9");
    expect(firstMessage({ as: "worker", prompt: "Look" })).toBe("Look");
  });

  test("auto1_the_id_of_a_planned_start_is_its_trigger_and_time", () => {
    const id = plannedStartId("t-ab12", at("2026-12-28T09:00:00Z"));
    expect(id).toBe(plannedStartId("t-ab12", at("2026-12-28T09:00:00Z")));
    expect(id).not.toBe(plannedStartId("t-ab13", at("2026-12-28T09:00:00Z")));
    expect(START_ID.test(id)).toBe(true);
  });
});

describe("auto1 the pause", () => {
  let n = 0;
  const start = (outcome: AutomationStart["outcome"], more: Partial<AutomationStart> = {}) => {
    n++;
    return {
      v: 1,
      id: plannedStartId("t-ab12", n),
      automation: "a-00000001",
      by: { kind: "trigger", trigger: "t-ab12", name: "schedule", planned: n },
      asked_at: n,
      state: "closed",
      run: { as: "worker", prompt: "x" },
      message: "x",
      time_minutes: 60,
      closed_at: n,
      outcome,
      ...(outcome === "failed" || outcome === "no_result" ? { counted: true as const } : {}),
      ...more,
    } satisfies AutomationStart;
  };

  test("auto1_failures_in_a_row_are_counted_from_the_last_success", () => {
    const starts = [
      start("failed"),
      start("done"),
      start("failed"),
      start("skipped"),
      start("stopped"),
      start("no_result"),
    ];
    const last = n;
    expect(failuresInARow(starts, 0)).toBe(2);
    expect(failuresInARow([...starts, start("nothing")], 0)).toBe(0);
    // one a person started changes nothing, however it ended
    expect(failuresInARow([...starts, start("done", { by: { kind: "person" } })], 0)).toBe(2);
    // turned on again after them
    expect(failuresInARow(starts, last)).toBe(1);
    expect(failuresInARow([...starts, start("failed", { counted: undefined })], 0)).toBe(2);
  });

  test("auto1_nothing_found_is_not_a_new_result", () => {
    expect(isNewResult(start("done"))).toBe(true);
    expect(isNewResult(start("done", { seen_at: 1 }))).toBe(false);
    expect(isNewResult(start("nothing"))).toBe(false);
    expect(isNewResult(start("failed"))).toBe(false);
    expect(isNewResult(start("failed", { question: true }))).toBe(true);
  });
});

describe("auto1 cost", () => {
  const event = (e: object): SessionEvent => ({ v: 1, seq: 0, ...e }) as unknown as SessionEvent;
  const turn = (ts: number, end: number, more: object) => [
    event({ type: "turn.started", ts, turn: 1, origin: "start" }),
    event({ type: "turn.completed", ts: end, turn: 1, status: "ok", ...more }),
  ];

  test("auto1_the_cost_stops_at_the_turn_that_ended_the_start", () => {
    const events = [
      ...turn(10, 20, { cost: { usd: 0.5 }, tokens: { input: 1, output: 2 } }),
      ...turn(30, 60, { cost: { usd: 0.25 } }),
      ...turn(70, 90, { cost: { usd: 9 } }),
    ];
    const read = turnsOf(events, 50, 100);
    expect(read.cost).toEqual({ usd: 0.75, input_tokens: 1, output_tokens: 2 });
    expect(read.work_ms).toBe(40);
    expect(read.working).toBe(false);
  });

  test("auto1_tokens_without_a_price_say_that_the_cost_is_not_known", () => {
    const started = (model: string) =>
      event({ type: "session.started", ts: 1, engine: "codex", model });
    const tokens = { tokens: { input: 1_000_000, output: 0 } };
    expect(turnsOf([started("gpt-9"), ...turn(2, 3, tokens)], 9, 9).cost.unpriced).toBe(true);
    const priced = turnsOf([started("claude-sonnet-5-5"), ...turn(2, 3, tokens)], 9, 9).cost;
    expect(priced.unpriced).toBeUndefined();
    expect(priced.usd).toBeGreaterThan(0);
  });

  test("auto1_a_turn_that_runs_counts_its_time", () => {
    const [begun] = turn(10, 20, {});
    const read = turnsOf([begun as SessionEvent], 100, 40);
    expect(read.working).toBe(true);
    expect(read.work_ms).toBe(30);
  });
});

describe("auto1 artifacts", () => {
  test("auto1_the_kind_is_read_from_the_bytes", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(artifactKindOf("notes.md", png, false).kind).toBe("image");
    expect(artifactKindOf("page.png", bytes("<script>"), true).kind).toBe("code");
    expect(artifactKindOf("page.html", bytes("<html>"), true)).toEqual({
      kind: "code",
      mime: "text/plain; charset=utf-8",
    });
    expect(artifactKindOf("a.svg", bytes("<svg>"), true).mime).toBe("text/plain; charset=utf-8");
    expect(artifactKindOf("report.pdf", bytes("%PDF-1.7"), false).kind).toBe("pdf");
    expect(artifactKindOf("data.xlsx", bytes("PK"), false).kind).toBe("file");
    expect(artifactKindOf("data.zip", bytes("PK"), false).kind).toBe("archive");
    expect(artifactKindOf("run.log", bytes("x"), true).kind).toBe("log");
  });

  test("auto1_a_name_is_one_plain_file_name", () => {
    for (const name of ["audit.md", "Отчёт 1.csv", "a"])
      expect(artifactNameProblem(name)).toBeUndefined();
    for (const name of ["", "../x", "a/b", "a\\b", ".env", "a\u202egpj.md", "x.", "a".repeat(101)])
      expect(artifactNameProblem(name)).toBeDefined();
  });
});
