/**
 * The routes of the automations and the event that keeps the page in step (`docs/automations.md`): the real service and
 * its files, with a session that never starts. What needs a socket is skipped with its reason where none can be bound.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proposeAutomation, writeArtifact } from "@kodel-ai/local";
import type { AutomationStartDetail, AutomationView } from "@kodel-ai/node-client";
import {
  type AutomationSpec,
  DEFAULT_AUTOMATION_LIMITS,
} from "@kodel-ai/pipeline-core/automations";
import {
  type AutomationPorts,
  type AutomationsService,
  createAutomations,
} from "../src/node/automations";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebResponse } from "../src/web/handler";
import { startNodeWeb } from "../src/web/node-web";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "", js: "", css: "" };
let base: string;
let service: AutomationsService;
let cookie: string;
let devices: DeviceStore;

const ports: AutomationPorts = {
  check: async () => ({}),
  held: () => undefined,
  room: async () => true,
  start: async () => ({ ok: false, reason: "no engine here" }),
  find: async () => undefined,
  look: async () => undefined,
  tell: async () => false,
  stop: async () => {},
  changes: async () => undefined,
  states: async (created) => created.map(() => undefined),
  noSandbox: () => false,
  serves: () => true,
  project: (id) => ({ id }),
};
const spec: AutomationSpec = {
  name: "Audit",
  on: [{ id: "t-main", trigger: "schedule", settings: { repeat: "hourly", time_zone: "UTC" } }],
  run: { as: "worker", project: { id: "shop" }, prompt: "look around" },
  limits: { ...DEFAULT_AUTOMATION_LIMITS, budget_start: 1, budget_day: 5 },
};

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "auto-web-"));
  service = await createAutomations({
    base,
    ports,
    now: Date.now,
    timeZone: "UTC",
    redact: (t) => t,
    log: () => {},
  });
  devices = new DeviceStore(join(base, "web"));
  cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
});
afterEach(async () => {
  await service.close();
  await rm(base, { recursive: true, force: true });
});

const calls = (automations = true) => {
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    ...(automations ? { automations: { service, base } } : {}),
  });
  const call = (method: string, path: string, body: unknown = {}, signedIn = true) => {
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers: {
        host: HOST,
        ...(signedIn ? { cookie: `${COOKIE}=${cookie}` } : {}),
        ...(method === "GET"
          ? {}
          : { origin: `http://${HOST}`, "content-type": "application/json" }),
      },
      body: JSON.stringify(body),
      ip: "10.0.0.1",
    });
  };
  return { call, audit };
};
interface Answer {
  automation: AutomationView;
  automations: AutomationView[];
  start: AutomationStartDetail;
}
const read = (r: WebResponse) => JSON.parse(String(r.body)) as Answer;

describe("the routes of the automations", () => {
  test("auto1_the_routes_are_a_paired_devices_only", async () => {
    const { call } = calls();
    for (const [method, path] of [
      ["GET", "/v1/automations"],
      ["POST", "/v1/automations"],
      ["DELETE", "/v1/automations/a-12345678"],
      ["POST", "/v1/automations/a-12345678/run"],
    ] as const) {
      expect((await call(method, path, {}, false)).status).toBe(401);
    }
    expect((await calls(false).call("GET", "/v1/automations")).status).toBe(404);
  });

  test("auto1_an_automation_is_made_changed_started_and_deleted_over_the_routes", async () => {
    const { call, audit } = calls();
    const made = read(await call("POST", "/v1/automations", { spec, enabled: false })).automation;
    expect(made).toMatchObject({ name: "Audit", rev: 1, enabled: false });
    const at = `/v1/automations/${made.id}`;
    expect((await call("POST", at, { spec, rev: 7 })).status).toBe(409);
    const changed = await call("POST", at, { spec: { ...spec, name: "Audit 2" }, rev: 1 });
    expect(read(changed).automation).toMatchObject({ name: "Audit 2", rev: 2 });
    expect(read(await call("POST", `${at}/enabled`, { enabled: true })).automation.enabled).toBe(
      true,
    );
    const start = read(await call("POST", `${at}/run`)).start;
    expect(start.state).toBe("starting");
    await service.tick();
    const detail = read(await call("GET", `${at}/starts/${start.id}`)).start;
    expect(detail).toMatchObject({ outcome: "skipped", reason: "no engine here" });
    expect(read(await call("GET", "/v1/automations")).automations).toHaveLength(1);
    expect((await call("DELETE", at)).status).toBe(200);
    expect(read(await call("GET", "/v1/automations")).automations).toEqual([]);
    expect(audit.join("\n")).toContain(`deleted the automation ${made.id}`);
  });

  test("auto2_a_proposal_is_read_and_decided_by_a_paired_device_only", async () => {
    const { call, audit } = calls();
    const propose = async (name: string) =>
      (
        await proposeAutomation(
          {
            base,
            now: Date.now(),
            timeZone: "UTC",
            project: (id) => ({ id }),
            everyProject: true,
          },
          {
            kind: "create",
            reason: "you asked",
            by: { session: "km-1" },
            fields: {
              name,
              schedule: { repeat: "hourly" },
              as: "worker",
              project: "shop",
              prompt: "look",
              budget_start: 1,
              budget_day: 2,
            },
          },
        )
      ).proposal.id;
    const id = await propose("Look");
    const at = `/v1/automation-proposals/${id}`;
    for (const [method, path] of [
      ["GET", at],
      ["POST", `${at}/accept`],
      ["POST", `${at}/discard`],
    ] as const) {
      expect((await call(method, path, {}, false)).status).toBe(401);
    }
    expect(JSON.parse(String((await call("GET", at)).body)).proposal).toMatchObject({
      id,
      state: "waits",
      spec: { name: "Look" },
    });
    expect((await call("POST", `${at}/accept`, { enabled: true, extra: 1 })).status).toBe(400);
    expect((await call("POST", `${at}/accept`, { enabled: true })).status).toBe(200);
    expect((await call("POST", `${at}/accept`, { enabled: true })).status).toBe(409);
    expect(read(await call("GET", "/v1/automations")).automations).toHaveLength(1);
    const other = await propose("Other");
    const discard = await call("POST", `/v1/automation-proposals/${other}/discard`);
    expect(discard.status).toBe(200);
    expect(read(await call("GET", "/v1/automations")).automations).toHaveLength(1);
    expect(audit.join("\n")).toContain(id);
    expect((await call("GET", "/v1/automation-proposals/..%2F..%2Fx")).status).toBe(404);
    expect((await call("GET", "/v1/automation-proposals/aup_000000000000")).status).toBe(404);
  });

  test("auto1_a_body_or_an_id_that_is_not_one_is_refused", async () => {
    const { call } = calls();
    expect((await call("POST", "/v1/automations", { spec, enabled: true, extra: 1 })).status).toBe(
      400,
    );
    expect(
      (await call("POST", "/v1/automations", { spec: { ...spec, on: [] }, enabled: true })).status,
    ).toBe(400);
    expect((await call("GET", "/v1/automations/..%2F..%2Fsecrets")).status).toBe(404);
    expect((await call("GET", "/v1/automations/a-00000000")).status).toBe(404);
  });

  test("auto1_a_file_is_given_in_pieces_and_never_as_a_page", async () => {
    const { call } = calls();
    const { id } = await service.create(spec, false, "d");
    const start = (await service.run(id)).id;
    const html = "<script>alert(1)</script>";
    const file = await writeArtifact({
      base,
      automation: id,
      start,
      name: "page.html",
      from: { content: html },
      redact: (t) => t,
      now: 1,
      freeBytes: async () => 1e12,
    });
    const at = `/v1/automations/${id}/starts/${start}/artifacts/${file.id}/content`;
    const whole = await call("GET", at);
    expect(Buffer.from(whole.body as Uint8Array).toString()).toBe(html);
    expect(whole.headers).toMatchObject({
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    const piece = await call("GET", `${at}?offset=1&bytes=6`);
    expect(Buffer.from(piece.body as Uint8Array).toString()).toBe("script");
    expect((await call("GET", `${at}?version=2`)).status).toBe(404);
    expect((await call("GET", `${at}?offset=x`)).status).toBe(400);
  });
});

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) => resolve(error.message));
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the event of the automations: ${loopback}`);

test.skipIf(loopback !== undefined)(
  "auto1_the_page_hears_of_a_change_with_no_reload",
  async () => {
    const web = await startNodeWeb(
      { out: () => undefined, err: () => undefined, interactive: false },
      {
        source: sourceOf([]),
        base,
        host: "127.0.0.1",
        port: 0,
        mcp: false,
        automations: { service, base },
        pollMs: 20,
        keepAliveMs: 60_000,
        assets: ASSETS,
      },
    );
    try {
      const answer = await fetch(`${web.url}/v1/events`, {
        headers: { cookie: `${COOKIE}=${cookie}` },
      });
      const reader = answer.body?.getReader();
      let text = "";
      const until = async (word: string) => {
        while (!text.includes(word)) {
          const next = await reader?.read();
          if (next === undefined || next.done) throw new Error(`the stream ended before ${word}`);
          text += new TextDecoder().decode(next.value);
        }
      };
      await until("event: automations");
      await service.create(spec, false, "d");
      await until('"name":"Audit"');
      await reader?.cancel();
    } finally {
      await web.close(100);
    }
  },
  10_000,
);
