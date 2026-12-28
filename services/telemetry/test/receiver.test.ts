import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTS, type UsageEvent, uuidV7 } from "@kodel-ai/node-client/telemetry";
import { openSqlite } from "../scripts/sqlite";
import { d1Store } from "../src/d1";
import { DAY_BUDGET, DELETE_BUDGET, receive, sweep } from "../src/receiver";
import { senderKey } from "../src/worker";

// The reports look back from the real clock, so the receiver of the tests lives by it too.
const NOW = Date.now();
const INSTALL = "00000000-0000-4000-8000-0000000000aa";
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`;
const SESSION = uuid();

const event = (
  name: string,
  props: Record<string, unknown>,
  over: Partial<UsageEvent> = {},
): UsageEvent =>
  ({
    id: uuidV7(NOW, uuid()),
    seq: n,
    time: new Date(NOW - 1000).toISOString(),
    name,
    source: "ui",
    session_id: SESSION,
    screen: "home",
    context: { client: "web", app_version: "0.5.0", channel: "beta", os: "macos" },
    props,
    ...over,
  }) as UsageEvent;

const batch = (events: unknown[], over: Record<string, unknown> = {}) => ({
  v: 1,
  batch_id: uuid(),
  sent_at: new Date(NOW).toISOString(),
  install_id: INSTALL,
  consent_v: 1,
  events,
  ...over,
});

function stand(
  over: {
    country?: string;
    allowed?: boolean | ((kind: string, units: number) => boolean);
    now?: number;
  } = {},
) {
  const { db, d1 } = openSqlite();
  const store = d1Store(d1);
  const call = (method: string, path: string, body?: unknown) =>
    receive(
      new Request(`https://telemetry.kodel.ai${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
      {
        store,
        endpoint: "https://telemetry.kodel.ai/v1",
        now: () => over.now ?? NOW,
        allowed: async (kind, units) =>
          typeof over.allowed === "function" ? over.allowed(kind, units) : (over.allowed ?? true),
        ...(over.country === undefined ? {} : { country: over.country }),
      },
    );
  const rows = () =>
    db.query("SELECT * FROM events ORDER BY seq").all() as Record<string, unknown>[];
  return { db, store, call, rows };
}

describe("the receiver of usage data", () => {
  test("telemetry_config_names_the_endpoint_and_is_off_in_russia", async () => {
    expect(await (await stand().call("GET", "/v1/config")).json()).toEqual({
      v: 1,
      enabled: true,
      endpoint: "https://telemetry.kodel.ai/v1",
      ttl_s: 86_400,
    });
    const ru = stand({ country: "RU" });
    expect(
      ((await (await ru.call("GET", "/v1/config")).json()) as { enabled: boolean }).enabled,
    ).toBe(false);
    const sent = await ru.call("POST", "/v1/events", batch([event("app_opened", { first: true })]));
    expect(sent.status).toBe(403);
    expect(ru.rows()).toEqual([]);
    expect((await ru.call("POST", "/v1/delete", { install_id: INSTALL })).status).toBe(200);
  });

  test("telemetry_a_batch_sent_twice_is_kept_once_and_unknown_words_are_not_kept", async () => {
    const s = stand();
    const body = batch([
      event("app_opened", { first: true, note: "acme-secret" }),
      event("action_failed", { action: "acme-secret", code: "acme-secret", ms: 1 }),
      { name: "acme-secret" },
    ]);
    expect((await s.call("POST", "/v1/events", body)).status).toBe(200);
    expect((await s.call("POST", "/v1/events", body)).status).toBe(200);
    expect(s.rows().length).toBe(2);
    expect(JSON.stringify(s.rows())).not.toContain("acme-secret");
    expect(s.rows()[0]?.props).toBe('{"first":true}');
  });

  test("telemetry_a_deleted_install_does_not_come_back_with_a_late_batch", async () => {
    const s = stand();
    await s.call("POST", "/v1/events", batch([event("app_opened", { first: true })]));
    expect((await s.call("POST", "/v1/delete", { install_id: INSTALL })).status).toBe(200);
    expect(s.rows()).toEqual([]);
    await s.call("POST", "/v1/events", batch([event("app_opened", { first: true })]));
    expect(s.rows()).toEqual([]);
    const kept = s.db.query("SELECT * FROM deleted").all();
    expect(JSON.stringify(kept)).not.toContain(INSTALL);
  });

  test("telemetry_a_wrong_clock_is_corrected_and_the_clients_time_is_kept", async () => {
    const s = stand();
    const behind = NOW - 3 * 3_600_000;
    const at = new Date(behind - 1000).toISOString();
    await s.call(
      "POST",
      "/v1/events",
      batch([event("app_opened", { first: true }, { time: at })], {
        sent_at: new Date(behind).toISOString(),
      }),
    );
    expect(s.rows()[0]?.time).toBe(new Date(NOW - 1000).toISOString());
    expect(s.rows()[0]?.client_time).toBe(at);
  });

  test("telemetry_what_is_no_batch_is_refused", async () => {
    const s = stand();
    expect((await s.call("POST", "/v1/events", "text")).status).toBe(400);
    expect((await s.call("POST", "/v1/events", batch([], { v: 9 }))).status).toBe(400);
    expect((await s.call("POST", "/v1/events", "x".repeat(300_000))).status).toBe(413);
    expect((await s.call("POST", "/v1/delete", { install_id: "%" })).status).toBe(400);
    expect((await s.call("GET", "/v1/events")).status).toBe(404);
    expect((await stand({ allowed: false }).call("POST", "/v1/events", batch([]))).status).toBe(
      429,
    );
  });

  test("telemetry_a_sender_is_held_by_its_events_and_by_its_deletions_apart", async () => {
    const asked: string[] = [];
    const s = stand({
      allowed: (kind, units) => {
        asked.push(`${kind} ${units}`);
        return true;
      },
    });
    const many = Array.from({ length: 35 }, () => event("app_opened", { first: true }));
    expect((await s.call("POST", "/v1/events", batch(many))).status).toBe(200);
    await s.call("POST", "/v1/delete", { install_id: crypto.randomUUID() });
    expect(asked).toEqual(["events 1", "events 3", "delete 1"]);
  });

  test("telemetry_past_the_days_deletions_the_events_go_and_the_id_is_asked_again", async () => {
    const s = stand();
    const sent = batch([event("app_opened", { first: true })]);
    await s.call("POST", "/v1/events", sent);
    s.db.run("UPDATE days SET deletes = ?", [DELETE_BUDGET]);
    const refused = await s.call("POST", "/v1/delete", { install_id: sent.install_id });
    expect(refused.status).toBe(503);
    expect(s.rows()).toEqual([]);
    expect(s.db.query("SELECT * FROM deleted").all()).toEqual([]);
  });

  test("telemetry_past_the_budget_of_a_day_only_a_deletion_is_taken", async () => {
    const s = stand();
    s.db.run("INSERT INTO days (day, events) VALUES (?, ?)", [
      new Date(NOW).toISOString().slice(0, 10),
      DAY_BUDGET,
    ]);
    const got = await s.call("POST", "/v1/events", batch([event("app_opened", { first: true })]));
    expect(got.status).toBe(503);
    expect((await s.call("POST", "/v1/delete", { install_id: INSTALL })).status).toBe(200);
  });

  test("telemetry_events_are_kept_a_year_and_hashes_30_days", async () => {
    const s = stand();
    await s.call("POST", "/v1/events", batch([event("app_opened", { first: true })]));
    await s.call("POST", "/v1/delete", { install_id: uuid() });
    await sweep(s.store, NOW + 29 * 86_400_000);
    expect(s.db.query("SELECT * FROM deleted").all().length).toBe(1);
    await sweep(s.store, NOW + 364 * 86_400_000);
    expect(s.rows().length).toBe(1);
    expect(s.db.query("SELECT * FROM deleted").all()).toEqual([]);
    await sweep(s.store, NOW + 366 * 86_400_000);
    expect(s.rows()).toEqual([]);
  });

  test("telemetry_an_ipv6_sender_is_counted_by_its_network", () => {
    expect(senderKey("203.0.113.9")).toBe("203.0.113.9");
    expect(senderKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
    expect(senderKey("2001:db8::1")).toBe("2001:db8");
  });
});

describe("the reports", () => {
  const folder = join(import.meta.dir, "..", "queries");
  const report = (s: ReturnType<typeof stand>, name: string) =>
    s.db.query(readFileSync(join(folder, `${name}.sql`), "utf8")).all() as Record<
      string,
      unknown
    >[];

  test("telemetry_every_report_runs_on_an_empty_database", () => {
    const s = stand();
    for (const file of readdirSync(folder)) report(s, file.replace(".sql", ""));
  });

  test("telemetry_the_funnel_counts_installs_and_finds_where_the_others_stopped", async () => {
    const s = stand();
    const other = uuid();
    await s.call(
      "POST",
      "/v1/events",
      batch([
        event("app_opened", { first: true }),
        event("action_done", { action: "project_add", ms: 1 }),
        event("run_result_seen", { outcome: "completed", first: true }),
      ]),
    );
    await s.call(
      "POST",
      "/v1/events",
      batch(
        [
          event("app_opened", { first: true }),
          event("screen_opened", {}, { screen: "onboarding" }),
          event("onboarding_step", { step: "project" }),
          event("error_shown", { code: "sandbox_not_signed_in", place: "board" }),
          event("action_failed", { action: "task_start", code: "sandbox_not_signed_in", ms: 1 }),
        ],
        { install_id: other },
      ),
    );
    const reached = report(s, "01_first_run_funnel").map((row) => [row.step, row.installs]);
    expect(Object.fromEntries(reached)).toEqual({
      opened: 2,
      added_project: 1,
      made_pipeline: 0,
      made_task: 0,
      pressed_start: 1,
      start_worked: 0,
      opened_run: 0,
      decided_gate: 0,
      saw_completed: 1,
    });
    expect(report(s, "02_first_run_left_at")).toEqual([
      {
        screen: "onboarding",
        last_done: null,
        refused: "task_start: sandbox_not_signed_in",
        blocked: "sandbox_not_signed_in",
        installs: 1,
      },
    ]);
  });

  test("telemetry_a_refused_action_tells_whether_it_worked_later", async () => {
    const s = stand();
    const at = (ms: number) => ({ time: new Date(NOW - 60_000 + ms).toISOString() });
    const start = { action: "task_start", ms: 1 };
    await s.call(
      "POST",
      "/v1/events",
      batch([
        event("action_failed", { ...start, code: "no_pipeline" }, at(0)),
        event("action_failed", { ...start, code: "no_pipeline" }, at(900)),
        event("action_done", start, at(9000)),
      ]),
    );
    expect(report(s, "07_refused_again")).toEqual([
      {
        action: "task_start",
        code: "no_pipeline",
        installs: 1,
        refusals: 2,
        tried_again: 1,
        worked_later: 1,
      },
    ]);
  });

  test("telemetry_the_results_report_reads_the_new_counts_and_the_engines", async () => {
    const s = stand();
    const counts = Object.fromEntries(
      Object.entries(EVENTS.daily_summary.props).map(([name, def]) => [
        name,
        def.type === "counts" ? {} : def.type === "enums" ? [] : 0,
      ]),
    );
    await s.call(
      "POST",
      "/v1/events",
      batch([
        {
          id: uuid(),
          time: new Date(NOW - 1000).toISOString(),
          name: "daily_summary",
          source: "node",
          context: { client: "node", app_version: "0.5.0-beta.1", channel: "beta", os: "linux" },
          props: {
            ...counts,
            day: new Date(NOW).toISOString().slice(0, 10),
            projects: "1",
            results: { uncommitted: 2, merged: 1 },
            agents: { limit: 3 },
            engines_found: ["claude"],
            engines_signed_out: ["claude"],
          },
        },
      ]),
    );
    expect(report(s, "12_results_and_agents")).toMatchObject([
      { nodes: 1, nodes_without_engine: 0, nodes_signed_out: 1, uncommitted: 2, agents_limit: 3 },
    ]);
  });
});
