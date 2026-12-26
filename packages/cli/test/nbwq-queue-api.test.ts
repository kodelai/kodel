/**
 * TASK-NBWQ: a project's Queue from the window (`GET/POST /v1/projects/{id}/queue`) and from a terminal (`kodel queue`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { createQueueService } from "../src/node/queue-service";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { matchRoute, SCOPE } from "../src/web/scope";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let state: string;
let root: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-nbwq-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-nbwq-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const env = () => ({
  KODEL_STATE_DIR: state,
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
});

async function setup(open: Record<string, boolean | undefined> = { "T-1": true, "T-2": true }) {
  const audit: string[] = [];
  const woken: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const queue = createQueueService({
    base: state,
    env: env(),
    wake: (id) => woken.push(id),
    projects: () => [{ id: "a", root, isOpen: async (key) => open[key] ?? false }],
  });
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    queue,
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (method: string, path: string, body?: unknown, signedIn = true) => {
    const headers: WebRequest["headers"] = { host: HOST };
    if (signedIn) headers.cookie = `kodel_device=${cookie}`;
    if (method !== "GET") {
      headers.origin = `http://${HOST}`;
      headers["content-type"] = "application/json";
    }
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  };
  return { call, audit, woken };
}

async function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: true,
    environment: env(),
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => "",
  });
  return { code, out, err };
}

describe("nbwq the Queue from the window", () => {
  test("nbwq_queue_routes_are_device_only", () => {
    expect(matchRoute("GET", "/v1/projects/a/queue")).toMatchObject({ found: true });
    expect(matchRoute("POST", "/v1/projects/a/queue")).toMatchObject({ found: true });
    for (const route of SCOPE.filter((r) => r.path.endsWith("/queue"))) {
      expect(route.auth).toBe("device");
    }
  });

  test("nbwq_route_queue_post_changes_audits_and_wakes_the_node", async () => {
    const { call, audit, woken } = await setup();
    expect(
      (await call("POST", "/v1/projects/a/queue", { op: "add", keys: ["T-1"] }, false)).status,
    ).toBe(401);
    const added = await call("POST", "/v1/projects/a/queue", { op: "pin_next", keys: ["T-1"] });
    expect(added.status).toBe(200);
    const queue = bodyOf(added).queue as {
      record: { entries: { key: string; by: string }[]; pins: string[] };
    };
    expect(queue.record.entries.map((e) => [e.key, e.by])).toEqual([["T-1", "person"]]);
    expect(queue.record.pins).toEqual(["T-1"]);
    expect(audit.some((l) => l.includes("changed the queue: pin_next T-1"))).toBe(true);
    expect(woken).toEqual(["a"]);
    const read = bodyOf(await call("GET", "/v1/projects/a/queue")).queue as { version: string };
    expect(read.version).toMatch(/^[0-9a-f]{16}$/);
  });

  test("nbwq_route_queue_post_refuses_stale_expect", async () => {
    const { call } = await setup();
    const first = bodyOf(await call("GET", "/v1/projects/a/queue")).queue as { version: string };
    await call("POST", "/v1/projects/a/queue", { op: "add", keys: ["T-1"] });
    const stale = await call("POST", "/v1/projects/a/queue", {
      op: "add",
      keys: ["T-2"],
      expect: first.version,
    });
    expect(stale.status).toBe(409);
    expect(bodyOf(stale)).toMatchObject({ code: "queue_changed" });
  });

  test("nbwq_route_queue_add_refuses_unknown_or_closed_task", async () => {
    const { call } = await setup({ "T-1": true, "T-DONE": false });
    const refused = await call("POST", "/v1/projects/a/queue", { op: "add", keys: ["T-DONE"] });
    expect(refused.status).toBe(409);
    // Holding one needs no read of the task.
    expect(
      (await call("POST", "/v1/projects/a/queue", { op: "hold", keys: ["T-DONE"] })).status,
    ).toBe(200);
  });

  test("nbwq_route_queue_changes_autostart_and_hold_new", async () => {
    const { call } = await setup();
    const off = bodyOf(
      await call("POST", "/v1/projects/a/queue", {
        autostart: { enabled: false, size: 4, min: 2 },
      }),
    ).queue as { autostart: { enabled: boolean; size: number; min: number } };
    expect(off.autostart).toMatchObject({ enabled: false, size: 4, min: 2 });
    expect((await call("POST", "/v1/projects/a/queue", { autostart: { min: 9 } })).status).toBe(
      409,
    );
    const held = bodyOf(await call("POST", "/v1/projects/a/queue", { hold_new: true })).queue as {
      record: { hold_new: boolean };
    };
    expect(held.record.hold_new).toBe(true);
  });

  test("nbwq_route_queue_a_person_starts_past_an_engines_limit_and_a_manager_cannot", async () => {
    const { call, audit, woken } = await setup();
    const before = Date.now();
    const passed = await call("POST", "/v1/projects/a/queue", { pass_limit: true });
    expect(passed.status).toBe(200);
    const record = (bodyOf(passed).queue as { record: { limits_passed_at?: number } }).record;
    expect(record.limits_passed_at).toBeGreaterThanOrEqual(before);
    expect(audit.some((l) => l.includes("said to start past the engine's limit"))).toBe(true);
    expect(woken).toEqual(["a"]);
    // Only this shape, and never with another change beside it.
    expect((await call("POST", "/v1/projects/a/queue", { pass_limit: false })).status).toBe(400);
    expect(
      (await call("POST", "/v1/projects/a/queue", { pass_limit: true, hold_new: true })).status,
    ).toBe(400);
    // The same change asked by a manager's session is refused: it is the person's word.
    const service = createQueueService({
      base: state,
      env: env(),
      wake: () => {},
      projects: () => [{ id: "a", root, isOpen: async () => true }],
    });
    await expect(
      service.change("a", { pass_limit: true }, { by: "manager", who: "m" }),
    ).rejects.toThrow(/only a person/);
  });
});

describe("nbwq the Queue from a terminal", () => {
  test("nbwq_queue_command_shows_and_a_person_changes_it", async () => {
    const shown = await cli(["queue"]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("autostart:   on, size 10, min 5");
    expect(shown.out).toContain("queue:       empty");
    const added = await cli(["queue", "add", "T-1", "T-2"]);
    expect(added.code).toBe(0);
    expect(added.out).toContain("T-1: in the queue");
    expect((await cli(["queue", "pin", "T-2"])).code).toBe(0);
    const again = await cli(["queue"]);
    expect(again.out).toContain("  1. T-2 (pinned), by person");
    expect(again.out).toContain("  2. T-1, by person");
    expect((await cli(["queue", "autostart", "min", "3"])).out).toContain("min 3");
    expect((await cli(["queue", "hold-new", "on"])).out).toContain("hold new tasks: on");
  });
});
