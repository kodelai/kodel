/** The usage data of a node, end to end against the real receiver code (`services/telemetry`): `docs/telemetry.md`. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanProps } from "@kodel-ai/node-client/telemetry";
import {
  decodeTelemetryState,
  encodeTelemetryState,
  KodelError,
  type TelemetryState,
} from "@kodel-ai/pipeline-core";
import { openSqlite } from "../../../services/telemetry/scripts/sqlite";
import { d1Store } from "../../../services/telemetry/src/d1";
import { receive } from "../../../services/telemetry/src/receiver";
import { nodeSettingsService } from "../src/settings-node";
import { uuidOf } from "../src/telemetry";
import type { Collector } from "../src/telemetry/collect";
import { createSender, localReceiver } from "../src/telemetry/sender";
import { blockedByEnv, TelemetryService } from "../src/telemetry/service";
import { changeTelemetryState, telemetryFile } from "../src/telemetry/state-file";
import { daySummary, firstRun, type JournalLine, type RunFacts } from "../src/telemetry/summary";

const T0 = Date.parse("2026-12-26T10:00:00.000Z");
const DAY = 86_400_000;
const LOCAL = "http://127.0.0.1:4390";
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (over: Partial<RunFacts> & { at: number; end?: number }): RunFacts => ({
  startedAt: over.at,
  engine: "claude",
  task: "local",
  kinds: new Map([
    ["plan", "agent"],
    ["ok", "human"],
    ["ship", "acme.deploy"],
  ]),
  journal: [
    {
      event: "run_started",
      ts: over.at,
      task: "acme-secret",
      origin: { by: "person", via: "web" },
    },
    { event: "node_entered", ts: over.at + 1, node: "plan", attempt: 2 },
    { event: "call_refused", ts: over.at + 2, code: "CHECK_FAILED", message: "acme-secret" },
    { event: "check_finished", ts: over.at + 3, kind: "acme.lint", passed: false },
    { event: "node_finished", ts: over.at + 4, node: "plan" },
    { event: "gate_waiting", ts: over.at + 5, node: "ok" },
    ...(over.end === undefined
      ? []
      : ([
          { event: "gate_decided", ts: over.end - 2, node: "ok", decision: "approved" },
          { event: "node_finished", ts: over.end - 1, node: "ship" },
          { event: "run_finished", ts: over.end, status: "completed" },
        ] as JournalLine[])),
  ],
  ...over,
});

function stand(
  over: {
    env?: Record<string, string>;
    release?: boolean;
    version?: string;
    country?: string;
  } = {},
) {
  const base = mkdtempSync(join(tmpdir(), "kodel-usage-"));
  made.push(base);
  const { db, d1 } = openSqlite();
  const store = d1Store(d1);
  const clock = { now: T0 };
  const net = {
    down: false,
    calls: [] as string[],
    before: undefined as ((url: string) => Promise<void>) | undefined,
  };
  const place = { country: over.country };
  let runs: RunFacts[] = [];
  let had = false;
  const collect: Collector = {
    hasRuns: async () => had,
    runs: async (since) => runs.filter((r) => r.startedAt >= since),
    node: async () => ({
      projects: 1,
      features: ["autostart"],
      plugins: ["github", "other:github"],
      automations: [{ at: T0 + 5000, outcome: "nothing" }],
      agents: [
        { at: T0 + 5000, end: "limit" },
        { at: T0 - DAY, end: "failed" },
      ],
      tasks: [
        { at: T0 + 5000, what: "person" },
        { at: T0 + 6000, what: "done" },
      ],
      engines: { found: ["claude", "acme-agent"], signedOut: ["claude"] },
    }),
  };
  const make = () =>
    new TelemetryService({
      base,
      env: over.env ?? {},
      version: over.version ?? "0.5.0-beta.1",
      release: over.release ?? true,
      local: false,
      zone: "Europe/Madrid",
      system: { platform: "darwin", arch: "arm64", release: "24.5.0" },
      now: () => clock.now,
      uuid: () => crypto.randomUUID(),
      uuidOf,
      collect,
      sender: createSender({
        now: () => clock.now,
        fetch: async (url, init) => {
          net.calls.push(url);
          await net.before?.(url);
          if (net.down) throw new Error("no network");
          expect(init.redirect).toBe("error");
          return receive(new Request(url, init), {
            store,
            endpoint: "https://telemetry.kodel.ai/v1",
            now: () => clock.now,
            allowed: async () => true,
            ...(place.country === undefined ? {} : { country: place.country }),
          });
        },
      }),
    });
  return {
    base,
    clock,
    net,
    place,
    make,
    service: make(),
    setRuns: (next: RunFacts[], before = false) => {
      runs = next;
      had = before;
    },
    rows: () =>
      db.query("SELECT install_id, name, props, context FROM events ORDER BY props").all() as {
        install_id: string;
        name: string;
        props: string;
        context: string;
      }[],
  };
}

const browserBatch = (install_id: string) => ({
  v: 1,
  batch_id: crypto.randomUUID(),
  sent_at: new Date(T0).toISOString(),
  install_id,
  consent_v: 1,
  events: [
    {
      id: crypto.randomUUID(),
      seq: 0,
      time: new Date(T0 - 1000).toISOString(),
      name: "app_opened",
      source: "ui",
      session_id: crypto.randomUUID(),
      screen: "home",
      context: { client: "web", app_version: "9.9.9", channel: "stable", os: "macos" },
      props: { first: true, note: "acme-secret" },
    },
  ],
});

describe("usage data of a node", () => {
  test("telemetry_nothing_is_written_or_sent_before_the_person_agrees", async () => {
    const s = stand();
    await s.service.tick();
    expect((await s.service.status()).consent).toBe("undecided");
    expect(await s.service.relay(browserBatch(crypto.randomUUID()))).toBe("stop");
    expect(s.net.calls).toEqual([]);
    expect(existsSync(join(s.base, "telemetry"))).toBe(false);
  });

  test("telemetry_the_state_is_private_and_carries_a_random_id_after_yes", async () => {
    const s = stand();
    const view = await s.service.decide(true, "Chrome on macOS");
    expect(view.consent).toBe("on");
    expect(view.install_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(statSync(telemetryFile(s.base)).mode & 0o777).toBe(0o600);
    expect((await s.make().status()).install_id).toBe(view.install_id as string);
  });

  test("telemetry_off_forgets_the_id_and_deletes_what_was_sent_until_it_is_confirmed", async () => {
    const s = stand();
    const { install_id } = await s.service.decide(true, "terminal");
    s.setRuns([run({ at: T0 + 1000, end: T0 + 60_000 })]);
    s.clock.now = T0 + 120_000;
    await s.service.tick();
    expect(s.rows().map((r) => [r.install_id, r.name])).toEqual([
      [install_id as string, "first_run_finished"],
    ]);
    s.net.down = true;
    const off = await s.service.decide(false, "terminal");
    await s.service.deletePending();
    expect(off.install_id).toBeUndefined();
    expect((await s.service.status()).deleting).toBe(true);
    expect(s.rows().length).toBe(1);
    s.net.down = false;
    await s.make().tick();
    expect(s.rows()).toEqual([]);
    expect((await s.service.status()).deleting).toBeUndefined();
    const again = await s.service.decide(true, "terminal");
    expect(again.install_id).not.toBe(install_id as string);
  });

  test("telemetry_a_day_is_summed_once_from_runs_started_after_consent", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    s.setRuns([
      run({ at: T0 - 5000, end: T0 + 1000 }),
      run({ at: T0 + 1000, end: T0 + 20 * 60_000 }),
      run({ at: T0 + 2000 }),
    ]);
    s.clock.now = T0 + DAY;
    await s.service.tick();
    await s.make().tick();
    const days = s.rows().filter((r) => r.name === "daily_summary");
    expect(days.length).toBe(1);
    expect(JSON.parse(days[0]?.props ?? "")).toMatchObject({
      day: "2026-12-26",
      runs: { completed: 1 },
      waiting: 1,
      started_by: { person_web: 1 },
      durations: { "15m_1h": 1 },
      waits: { "15m_1h": 1 },
      gates: 2,
      decisions: { approved: 1 },
      results: { unknown: 1 },
      run_tasks: { local: 1 },
      tasks_created: { person: 1 },
      tasks_done: 1,
      agents: { limit: 1 },
      engines_found: ["claude", "other"],
      engines_signed_out: ["claude"],
      repeats: 2,
      steps: { agent: 2, other: 1 },
      checks: { other: 2 },
      checks_failed: { other: 2 },
      errors: { CHECK_FAILED: 2 },
      automations: { nothing: 1 },
      plugins: ["github"],
      other_plugins: 1,
      projects: "1",
    });
    expect(JSON.stringify(s.rows())).not.toContain("acme");
    expect((await s.service.status()).last?.event.name).toBe("daily_summary");
  });

  test("telemetry_a_no_in_the_middle_of_the_nodes_work_stops_the_rest_of_it", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    s.clock.now = T0 + 5 * DAY;
    let sent = 0;
    s.net.before = async (url) => {
      if (!url.endsWith("/events")) return;
      sent++;
      // The person takes the answer back while the first summary is on its way.
      if (sent === 1) await s.make().decide(false, "terminal");
    };
    await s.service.tick();
    expect(sent).toBe(1);
    await s.service.deletePending();
    expect(s.rows()).toEqual([]);
  });

  test("telemetry_the_word_of_a_region_holds_for_every_process_and_runs_out", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    s.setRuns([run({ at: T0 + 1000, end: T0 + 60_000 })]);
    s.place.country = "RU";
    s.clock.now = T0 + 120_000;
    await s.service.tick();
    const calls = s.net.calls.length;
    expect((await s.make().status()).blocked).toBe("region");
    expect(await s.make().sendOwn(crypto.randomUUID(), [])).toBe("stop");
    expect(s.net.calls.length).toBe(calls);
    s.place.country = undefined;
    s.clock.now += 25 * 3_600_000;
    await s.make().tick();
    expect((await s.make().status()).blocked).toBeUndefined();
    // Nothing was lost to it: the first run is told after it.
    expect(s.rows().map((r) => r.name)).toContain("first_run_finished");
  });

  test("telemetry_the_first_run_is_told_only_when_there_was_none_before", async () => {
    const s = stand();
    s.setRuns([], true);
    await s.service.decide(true, "terminal");
    s.setRuns([run({ at: T0 + 1000, end: T0 + 60_000 })], true);
    s.clock.now = T0 + 120_000;
    await s.service.tick();
    expect(s.rows()).toEqual([]);
    expect(firstRun([run({ at: T0, end: T0 + 60_000 })])).toEqual({
      outcome: "completed",
      duration: "1m_5m",
      engine: "claude",
      code: "CHECK_FAILED",
    });
  });

  test("telemetry_a_summary_that_could_not_be_sent_is_sent_later_and_not_after_a_week", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    s.net.down = true;
    s.clock.now = T0 + 2 * DAY;
    await s.service.tick();
    s.net.down = false;
    await s.service.tick();
    expect(s.rows()).toEqual([]);
    s.clock.now = T0 + 20 * DAY;
    await s.service.tick();
    expect(s.rows().map((r) => JSON.parse(r.props).day)).toEqual([
      "2027-01-09",
      "2027-01-10",
      "2027-01-11",
      "2027-01-12",
      "2027-01-13",
      "2027-01-14",
    ]);
  });

  test("telemetry_the_node_passes_a_browser_on_under_its_own_id_and_names_its_release", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    const own = crypto.randomUUID();
    expect(await s.service.relay(browserBatch(own))).toBe("ok");
    const [row] = s.rows();
    expect(row?.install_id).toBe(own);
    expect(JSON.parse(row?.context ?? "")).toMatchObject({
      client: "web",
      app_version: "0.5.0-beta.1",
      channel: "beta",
    });
    expect(JSON.stringify(row)).not.toContain("acme");
    expect(await s.service.relay({ v: 1, events: "x" })).toBe("drop");
    await s.service.forget(own);
    await s.service.deletePending();
    expect(s.rows()).toEqual([]);
    expect(await s.service.forget("../../x")).toBe(false);
  });

  test("telemetry_the_desktop_app_sends_under_the_id_of_the_machine", async () => {
    const s = stand();
    const { install_id } = await s.service.decide(true, "desktop app");
    const { events } = browserBatch(crypto.randomUUID());
    expect(await s.service.sendOwn(crypto.randomUUID(), events)).toBe("ok");
    expect(s.rows()[0]?.install_id).toBe(install_id as string);
    expect(JSON.parse(s.rows()[0]?.context ?? "")).toMatchObject({
      client: "desktop",
      arch: "arm64",
    });
  });

  test("telemetry_a_machine_that_says_no_is_never_asked_and_can_still_delete", async () => {
    const saysNo: Record<string, string>[] = [
      { DO_NOT_TRACK: "1" },
      { KODEL_TELEMETRY: "0" },
      { CI: "true" },
    ];
    for (const env of saysNo) {
      const s = stand({ env });
      expect((await s.service.status()).blocked).toBe("env");
      await expect(s.service.decide(true, "terminal")).rejects.toThrow(KodelError);
      await s.service.forget(crypto.randomUUID());
      await s.service.deletePending();
      expect(s.net.calls).toContain("https://telemetry.kodel.ai/v1/delete");
    }
    expect(blockedByEnv({ DO_NOT_TRACK: "0", CI: "false", KODEL_TELEMETRY: "1" })).toBe(false);
  });

  test("telemetry_a_local_build_sends_nothing", async () => {
    for (const over of [{ release: false }, { version: "0.5.0-dev.12.gabc" }]) {
      const s = stand(over);
      expect((await s.service.status()).blocked).toBe("build");
      await expect(s.service.decide(true, "terminal")).rejects.toThrow("local build");
      expect(s.net.calls).toEqual([]);
    }
  });

  test("telemetry_where_nothing_is_collected_it_stops_after_the_config_says_so", async () => {
    const s = stand({ country: "RU" });
    await s.service.decide(true, "terminal");
    expect(await s.service.relay(browserBatch(crypto.randomUUID()))).toBe("stop");
    expect((await s.service.status()).blocked).toBe("region");
    expect(s.net.calls).toEqual(["https://telemetry.kodel.ai/v1/config"]);
  });

  test("telemetry_a_changed_text_is_asked_again_and_nothing_goes_until_then", async () => {
    const s = stand();
    await s.service.decide(true, "terminal");
    await changeTelemetryState(s.base, (old) => ({ ...old, consent_v: 0 }));
    expect((await s.service.status()).consent).toBe("undecided");
    s.clock.now = T0 + DAY;
    await s.service.tick();
    expect(s.net.calls).toEqual([]);
  });

  test("telemetry_only_an_address_of_this_machine_replaces_the_receiver", () => {
    expect(localReceiver({ KODEL_TELEMETRY_URL: LOCAL })).toBe(LOCAL);
    for (const url of ["https://evil.com", "http://evil.com", "http://127.0.0.1.evil.com", "x"])
      expect(localReceiver({ KODEL_TELEMETRY_URL: url })).toBeUndefined();
  });
});

describe("usage data: settings and format", () => {
  test("telemetry_the_answer_is_a_setting_only_the_node_writes", async () => {
    const s = stand();
    const settings = nodeSettingsService({ base: s.base, telemetry: s.service });
    const change = (from: unknown, to: unknown) =>
      settings.change({
        scope: "node",
        values: [{ setting: "node.telemetry.runs", from, to }],
        by: "Chrome on macOS",
        via: "settings",
      } as Parameters<typeof settings.change>[0]);
    await change(null, true);
    expect(await s.service.status()).toMatchObject({
      consent: "on",
      decided: { by: "Chrome on macOS" },
    });
    await change(true, false);
    expect((await s.service.status()).consent).toBe("off");
    const reader = nodeSettingsService({ base: s.base });
    await expect(
      reader.change({
        scope: "node",
        values: [{ setting: "node.telemetry.runs", from: false, to: true }],
        by: "x",
        via: "settings",
      } as Parameters<typeof reader.change>[0]),
    ).rejects.toThrow("only the node");
  });

  test("telemetry_a_manager_proposes_the_consent_only_on_its_own", async () => {
    const s = stand();
    const settings = nodeSettingsService({ base: s.base });
    const propose = (lines: { setting: string; to: unknown }[]) =>
      settings.propose({
        scope: "node",
        title: "Usage data",
        summary: "",
        lines,
        by: { session: "km-1" },
      } as Parameters<typeof settings.propose>[0]);
    await expect(
      propose([
        { setting: "node.telemetry.runs", to: true },
        { setting: "node.mcp.enabled", to: true },
      ]),
    ).rejects.toThrow("on its own");
    await propose([
      { setting: "node.telemetry.runs", to: true },
      { setting: "app.telemetry.activity", to: true },
    ]);
    expect(existsSync(telemetryFile(s.base))).toBe(false);
  });

  test("telemetry_every_version_of_the_state_has_a_fixture_that_reads_and_writes_back", () => {
    const root = join(import.meta.dir, "../../../fixtures/telemetry-formats");
    const versions = readdirSync(root).filter((n) => n.startsWith("v"));
    expect(versions).toEqual(["v1"]);
    for (const name of readdirSync(join(root, "v1"))) {
      const raw = JSON.parse(readFileSync(join(root, "v1", name), "utf8"));
      const decoded = decodeTelemetryState({ ...raw, unknown_field: 1 });
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(JSON.parse(encodeTelemetryState(decoded.state))).toEqual(raw);
    }
    expect(decodeTelemetryState({ v: 2 })).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    expect(decodeTelemetryState({ v: 1, deletes: [], install_id: "me" })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
    expect(() =>
      encodeTelemetryState({ v: 1, deletes: [], extra: 1 } as unknown as TelemetryState),
    ).toThrow();
  });

  test("telemetry_a_summary_is_a_whole_event_of_the_schema", () => {
    const node = {
      projects: 0,
      features: [],
      plugins: [],
      automations: [],
      agents: [],
      tasks: [],
      engines: { found: [], signedOut: [] },
    };
    expect(cleanProps("daily_summary", daySummary("2026-12-26", [], node))).toBeDefined();
  });
});
