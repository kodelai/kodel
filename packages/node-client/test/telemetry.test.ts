import { describe, expect, test } from "bun:test";
import { createNodeClient } from "../src";
import {
  ACTIONS,
  actionOf,
  type CallEnd,
  checkBatch,
  choiceOf,
  cleanEvent,
  cleanProps,
  durationBand,
  EVENTS,
  type EventDef,
  endOf,
  isReceiver,
  MAX_ATTEMPTS,
  observeCalls,
  receiverConfig,
  releaseVersion,
  type SendResult,
  settingsOf,
  type UsageContext,
  type UsageEvent,
  UsageTracker,
  uuidV7,
} from "../src/telemetry";

const CONTEXT: UsageContext = {
  client: "web",
  app_version: "0.5.0",
  channel: "stable",
  os: "macos",
  locale: "ru",
};
const T0 = Date.parse("2026-12-26T10:00:00.000Z");

function stand(answers: SendResult[] = []) {
  let now = T0;
  let n = 0;
  const timers: { at: number; fn: () => void; off: boolean }[] = [];
  const sent: { id: string; events: UsageEvent[]; leaving: boolean }[] = [];
  const tracker = new UsageTracker({
    now: () => now,
    uuid: () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`,
    send: async (id, events, leaving) => {
      sent.push({ id, events: [...events], leaving });
      return answers.shift() ?? "ok";
    },
    later: (ms, fn) => {
      const timer = { at: now + ms, fn, off: false };
      timers.push(timer);
      return () => {
        timer.off = true;
      };
    },
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return {
    tracker,
    sent,
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        next.off = true;
        now = Math.max(now, next.at);
        next.fn();
        await settle();
      }
      now = end;
      await settle();
    },
    events: () => sent.flatMap((s) => s.events),
  };
}

const call = (over: Partial<CallEnd> = {}): CallEnd => ({
  method: "POST",
  path: "/v1/projects",
  ms: 12,
  ok: true,
  ...over,
});

describe("usage data: actions", () => {
  test("telemetry_an_action_is_named_by_its_route_and_never_by_its_path", () => {
    expect(actionOf("POST", "/v1/projects")).toBe("project_add");
    expect(actionOf("POST", "/v1/projects/clone")).toBe("project_clone");
    expect(actionOf("POST", "/v1/projects/secret-name/runs/r_1/decisions")).toBe("gate_decide");
    expect(actionOf("POST", "/v1/projects/p/tasks/ACME-1/start?x=1")).toBe("task_start");
    expect(actionOf("POST", "/v1/projects/p/runs/r/decisions/check")).toBeUndefined();
    expect(actionOf("POST", "/v1/acme/secret")).toBe("other");
    for (const action of ACTIONS) expect(action).toMatch(/^[a-z][a-z_]+$/);
  });

  test("telemetry_a_choice_is_a_word_of_the_list", () => {
    expect(choiceOf("/v1/projects/p/queue", { op: "pin", keys: ["ACME-1"] })).toBe("queue_pin");
    expect(choiceOf("/v1/projects/p/workers", { engine: "acme-agent" })).toBe("other");
    expect(choiceOf("/v1/projects/p/workers", { engine: "codex" })).toBe("codex");
    expect(choiceOf("/v1/node/autostart", { paused: true })).toBe("off");
    expect(choiceOf("/v1/projects/p/tasks", { title: "secret" })).toBeUndefined();
  });

  test("telemetry_a_setting_is_its_template_without_its_parameters_or_value", () => {
    const body = {
      values: [
        { setting: "node.voice.providers.acme.model", from: null, to: "secret" },
        { setting: "made.up", from: null, to: 1 },
      ],
    };
    expect(settingsOf("/v1/settings", body)).toEqual([
      "node.voice.providers.{provider}.model",
      "other",
    ]);
  });

  test("telemetry_a_refusal_inside_an_answer_is_a_failure_and_a_question_is_nothing", () => {
    expect(endOf({ ok: true, step: "confirm", flow: 1 })).toEqual({ asks: true });
    expect(endOf({ step: "done", result: { status: "refused", why: "full" } })).toEqual({
      asks: false,
      refused: "full",
    });
    expect(endOf({ step: "done", result: { status: "started" } })).toEqual({ asks: false });
    const refused = { status: "refused", code: "engine_not_signed_in" };
    expect(endOf({ result: { ...refused, engine: "claude" } }).engine).toBe("claude");
    expect(endOf({ result: { ...refused, engine: "acme-agent" } }).engine).toBe("other");
  });
});

describe("usage data: the schema", () => {
  const event = (over: Record<string, unknown> = {}) => ({
    id: uuidV7(T0, "00000000-0000-4000-8000-000000000001"),
    seq: 1,
    time: new Date(T0).toISOString(),
    name: "action_done",
    source: "ui",
    session_id: uuidV7(T0, "00000000-0000-4000-8000-000000000002"),
    screen: "work",
    context: CONTEXT,
    props: { action: "gate_decide", ms: 5 },
    ...over,
  });

  test("telemetry_no_property_is_free_text", () => {
    for (const def of Object.values(EVENTS) as EventDef[]) {
      for (const prop of Object.values(def.props)) {
        expect(["enum", "enums", "int", "bool", "day", "counts"]).toContain(prop.type);
        if ("of" in prop) for (const word of prop.of) expect(word).toMatch(/^[A-Za-z0-9_.{}-]+$/);
      }
      expect(def.why.endsWith("?")).toBe(true);
    }
  });

  test("telemetry_words_outside_the_lists_do_not_get_through", () => {
    const secret = "acme-secret";
    const got = cleanEvent(
      event({
        name: "action_failed",
        screen: secret,
        extra: secret,
        context: { ...CONTEXT, os: secret, arch: secret, locale: secret, host: secret },
        props: { action: secret, code: secret, ms: 3, choice: secret, note: secret },
      }),
    );
    expect(got).toBeDefined();
    expect(JSON.stringify(got)).not.toContain(secret);
    expect(got?.props).toEqual({ action: "other", code: "other", ms: 3, choice: "other" });
    expect(cleanEvent(event({ name: secret }))).toBeUndefined();
    expect(cleanEvent(event({ id: secret }))).toBeUndefined();
    expect(cleanEvent(event({ context: { ...CONTEXT, app_version: "0.5.0-my-branch" } }))).toBe(
      undefined,
    );
  });

  test("telemetry_counts_fold_unknown_words_into_other", () => {
    const props = cleanProps("daily_summary", {
      day: "2026-12-25",
      runs: { completed: 2, exploded: 1 },
      waiting: 0,
      started_by: { person_web: 2, someone: 1 },
      durations: {},
      waits: {},
      gates: 0,
      decisions: {},
      repeats: 0,
      automations: {},
      engines: { claude: 1, "acme-agent": 1 },
      results: { uncommitted: 1 },
      run_tasks: {},
      tasks_created: {},
      tasks_done: 0,
      agents: { failed: 1, "acme died": 1 },
      engines_found: ["claude"],
      engines_signed_out: [],
      steps: { agent: 2, "acme.deploy": 3 },
      checks: {},
      checks_failed: {},
      errors: { CHECK_FAILED: 1 },
      features: ["voice", "acme"],
      plugins: ["github", "acme"],
      other_plugins: 1,
      projects: "1",
    });
    expect(props?.runs).toEqual({ completed: 2 });
    expect(props?.engines).toEqual({ claude: 1, other: 1 });
    expect(props?.steps).toEqual({ agent: 2, other: 3 });
    expect(props?.agents).toEqual({ failed: 1 });
    expect(JSON.stringify(props)).not.toContain("acme");
  });

  test("telemetry_a_batch_keeps_its_good_events_and_leaves_out_the_rest", () => {
    const batch = {
      v: 1,
      batch_id: "00000000-0000-4000-8000-000000000009",
      sent_at: new Date(T0 + 1000).toISOString(),
      install_id: "00000000-0000-4000-8000-00000000000a",
      consent_v: 1,
      events: [
        event(),
        event({ time: new Date(T0 + 5000).toISOString() }),
        event({ time: new Date(T0 - 8 * 86_400_000).toISOString() }),
        "text",
      ],
    };
    const got = checkBatch(batch);
    expect(got.ok && [got.batch.events.length, got.dropped]).toEqual([1, 3]);
    expect(checkBatch({ ...batch, v: 2 })).toEqual({ ok: false, problem: "unsupported_version" });
    expect(checkBatch({ ...batch, install_id: "me@example.com" }).ok).toBe(false);
    expect(checkBatch({ ...batch, events: Array(101).fill(event()) }).ok).toBe(false);
  });

  test("telemetry_only_releases_have_a_version", () => {
    expect(releaseVersion("0.1.0-beta.2+abc123")).toBe("0.1.0-beta.2");
    expect(releaseVersion("0.1.0+dev.abc")).toBe("0.1.0");
    expect(releaseVersion("0.1.0-my-branch.1")).toBeUndefined();
    expect(durationBand(61_000)).toBe("1m_5m");
  });

  test("telemetry_only_kodels_own_addresses_over_https_are_taken", () => {
    expect(isReceiver("https://telemetry.kodel.ai/v1")).toBe(true);
    expect(isReceiver("https://telemetry-eu.kodel.ai/v1")).toBe(true);
    for (const bad of [
      "http://telemetry.kodel.ai/v1",
      "https://telemetry.kodel.ai.evil.com/v1",
      "https://evil.com/telemetry.kodel.ai",
      "https://a.telemetry.kodel.ai/v1",
      "https://telemetry.kodel.ai:8443/v1",
      "https://u:p@telemetry.kodel.ai/v1",
      "telemetry.kodel.ai",
    ])
      expect(isReceiver(bad)).toBe(false);
    expect(receiverConfig({ v: 1, enabled: true, endpoint: "https://evil.com" })).toBeUndefined();
    expect(receiverConfig({ v: 1, enabled: false })?.enabled).toBe(false);
  });
});

describe("usage data: the tracker", () => {
  test("telemetry_nothing_is_recorded_before_consent_or_after_it_is_taken_back", async () => {
    const s = stand();
    s.tracker.screen("home");
    s.tracker.track("clicked", { control: "copy" });
    s.tracker.callStarted("POST");
    s.tracker.callEnded(call());
    await s.pass(120_000);
    expect(s.sent).toEqual([]);
    s.tracker.start(CONTEXT);
    s.tracker.track("clicked", { control: "copy" });
    s.tracker.stop();
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(120_000);
    expect(s.sent).toEqual([]);
  });

  test("telemetry_the_place_shown_at_consent_is_the_first_screen", async () => {
    const s = stand();
    s.tracker.screen("settings", "usage");
    s.tracker.start(CONTEXT);
    await s.pass(30_000);
    expect(s.events().map((e) => [e.name, e.screen, e.props])).toEqual([
      ["screen_opened", "settings", { section: "usage" }],
    ]);
  });

  test("telemetry_events_are_numbered_and_go_in_batches", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    for (let i = 0; i < 50; i++) s.tracker.track("clicked", { control: "copy" });
    await s.pass(0);
    expect(s.sent.length).toBe(1);
    expect(s.events().map((e) => e.seq)).toEqual([...Array(50).keys()]);
    expect(new Set(s.events().map((e) => e.id)).size).toBe(50);
  });

  test("telemetry_a_batch_is_tried_again_with_the_same_ids_and_given_up_in_the_end", async () => {
    const s = stand(Array(MAX_ATTEMPTS).fill("retry"));
    s.tracker.start(CONTEXT);
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(3_600_000);
    expect(s.sent.length).toBe(MAX_ATTEMPTS);
    expect(new Set(s.sent.map((b) => b.id)).size).toBe(1);
    expect(new Set(s.events().map((e) => e.id)).size).toBe(1);
  });

  test("telemetry_an_answer_of_stop_forgets_the_queue", async () => {
    const s = stand(["stop"]);
    s.tracker.start(CONTEXT);
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(30_000);
    expect(s.tracker.on).toBe(false);
    await s.pass(600_000);
    expect(s.sent.length).toBe(1);
  });

  test("telemetry_the_window_that_closes_sends_what_waits", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    s.tracker.track("clicked", { control: "copy" });
    await s.tracker.flush(true);
    expect(s.sent[0]?.leaving).toBe(true);
  });

  test("telemetry_a_session_ends_after_half_an_hour_without_anything", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(29 * 60_000);
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(31 * 60_000);
    s.tracker.track("clicked", { control: "copy" });
    await s.pass(30_000);
    const [a, b, c] = s.events();
    expect(a?.session_id).toBe(b?.session_id as string);
    expect(c?.session_id).not.toBe(a?.session_id as string);
    expect(c?.seq).toBe(0);
  });

  test("telemetry_a_dialog_is_done_when_an_action_succeeded_and_cancelled_otherwise", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    const left = s.tracker.dialogOpened("task_new");
    s.tracker.callStarted("POST");
    s.tracker.callEnded(call({ ok: false, code: "bad_request" }));
    s.tracker.dialogClosed(left);
    const done = s.tracker.dialogOpened("task_new");
    s.tracker.callStarted("POST");
    s.tracker.callEnded(call());
    s.tracker.dialogClosed(done);
    const going = s.tracker.dialogOpened("task_new");
    s.tracker.callStarted("POST");
    s.tracker.dialogClosed(going);
    await s.pass(30_000);
    const results = s.events().filter((e) => e.name === "dialog_closed");
    expect(results.map((e) => e.props.result)).toEqual(["cancelled", "done", "done"]);
  });

  test("telemetry_a_screen_is_ready_when_its_last_read_ended", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    s.tracker.screen("home");
    s.tracker.callStarted("GET");
    await s.pass(100);
    s.tracker.callEnded(call({ method: "GET" }));
    await s.pass(50);
    s.tracker.callStarted("GET");
    await s.pass(250);
    s.tracker.callEnded(call({ method: "GET" }));
    await s.pass(30_000);
    const ready = s.events().filter((e) => e.name === "screen_ready");
    expect(ready.map((e) => e.props.ms)).toEqual([400]);
  });

  test("telemetry_a_read_made_long_after_a_screen_opened_is_not_its_loading", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    s.tracker.screen("home");
    await s.pass(5000);
    s.tracker.callStarted("GET");
    s.tracker.callEnded(call({ method: "GET" }));
    await s.pass(30_000);
    expect(s.events().some((e) => e.name === "screen_ready")).toBe(false);
  });

  test("telemetry_the_same_error_of_a_screen_is_told_once", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    for (let i = 0; i < 5; i++) s.tracker.errorShown("unknown_project", "screen");
    await s.pass(30_000);
    expect(s.events().length).toBe(1);
  });

  test("telemetry_an_error_names_its_engine_by_a_word_of_the_list", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    s.tracker.errorShown("engine_not_found", "board", "codex");
    s.tracker.errorShown("engine_not_found", "board", "acme-agent");
    await s.pass(30_000);
    expect(s.events().map((e) => e.props.engine)).toEqual(["codex", "other"]);
  });
});

describe("usage data: the client tells of its calls", () => {
  test("telemetry_calls_carry_no_word_of_the_person", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    const secret = "acme-secret";
    const answers: [number, unknown][] = [
      [200, { ok: true, flow: 7, result: { ok: true } }],
      [200, { ok: true, outcome: { status: "decided" } }],
      [422, { ok: false, code: secret, message: secret }],
    ];
    const client = createNodeClient({
      baseUrl: "http://node",
      auth: { kind: "transport" },
      observe: observeCalls(s.tracker),
      fetch: async () => {
        const [status, body] = answers.shift() ?? [500, {}];
        return new Response(JSON.stringify(body), { status });
      },
    });
    client.setProject(secret);
    await client.check(secret, { node: secret, attempt: 1 } as never, "approve", secret);
    await client.decide(secret, 7, secret);
    await client.changeSettings({ scope: "project", project: secret, values: [] }).catch(() => {});
    await s.pass(30_000);
    expect(JSON.stringify(s.events())).not.toContain(secret);
    expect(s.events().map((e) => [e.name, e.props.action, e.props.choice ?? e.props.code])).toEqual(
      [
        ["action_done", "gate_decide", "approved"],
        ["action_failed", "settings_change", "other"],
      ],
    );
  });

  test("telemetry_folded_clicks_are_counted_and_a_broken_observer_changes_nothing", async () => {
    const s = stand();
    s.tracker.start(CONTEXT);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = createNodeClient({
      baseUrl: "http://node",
      auth: { kind: "transport" },
      observe: observeCalls(s.tracker),
      fetch: async () => {
        await gate;
        return new Response(JSON.stringify({ ok: true }));
      },
    });
    const calls = [1, 2, 3].map(() => client.stopAnalysis("p"));
    release();
    await Promise.all(calls);
    await s.pass(30_000);
    expect(s.events().map((e) => e.props.repeats)).toEqual([2]);

    const broken = createNodeClient({
      baseUrl: "http://node",
      auth: { kind: "transport" },
      observe: {
        started() {
          throw new Error("no");
        },
        ended() {
          throw new Error("no");
        },
      },
      fetch: async () => new Response(JSON.stringify({ ok: true })),
    });
    await broken.stopAnalysis("p");
  });
});
