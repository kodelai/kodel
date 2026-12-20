/**
 * The node's inbox asks its projects side by side (TASK-PGNM): a slow project does not hold the others back,
 * and the list keeps the order of the projects.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText } from "@kodel-ai/pipeline-core";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebRequest } from "../src/web/handler";
import { fixedSource, type NodeInboxEntry, type NodeWebProject } from "../src/web/node-web";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-pgnm-inbox-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

const get = (path: string, cookie: string): WebRequest => ({
  method: "GET",
  path,
  query: new URLSearchParams(),
  headers: { host: HOST, cookie: `${COOKIE}=${cookie}` },
  body: "",
  ip: "10.0.0.1",
});

test("pgnm_web_inbox_asks_the_projects_side_by_side_and_keeps_their_order", async () => {
  const asked: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const firstMayAnswer = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const api = await demoApi(Date.now());
  const projectOf = (id: string, answer: () => Promise<NodeInboxEntry[]>): NodeWebProject => ({
    id,
    api,
    redact: (text) => redactText(text),
    inbox: async () => {
      asked.push(id);
      return answer();
    },
  });
  const projects = [
    // The first project answers only once the second was asked: asked one after the other, it would wait
    // out its fallback.
    projectOf("a", async () => {
      await Promise.race([firstMayAnswer, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      return [{ kind: "gate", run_id: "r_a", command: "kodel gate r_a" }];
    }),
    projectOf("b", async () => {
      releaseFirst();
      return [{ kind: "task_approval", key: "T-7" }];
    }),
    projectOf("c", async () => {
      throw new Error("the runs cannot be read");
    }),
  ];
  const devices = new DeviceStore(join(dir, "web"));
  const handler = createHandler({
    source: fixedSource(projects),
    devices,
    assets: { html: "<html></html>", js: "app()", css: "body{}" },
    secureCookie: false,
    audit: () => undefined,
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";

  const started = Date.now();
  const answer = await handler.handle(get("/v1/inbox", cookie));
  expect(Date.now() - started).toBeLessThan(1_500);
  expect(asked).toEqual(["a", "b", "c"]);
  expect(JSON.parse(String(answer.body))).toEqual({
    ok: true,
    entries: [
      { project: "a", kind: "gate", run_id: "r_a", command: "kodel gate r_a" },
      { project: "b", kind: "task_approval", key: "T-7" },
    ],
  });
});

test("pgnm_a_task_written_through_the_node_makes_the_next_inbox_read_the_tracker", async () => {
  const base = await demoApi(Date.now());
  let created = 0;
  const api = {
    ...base,
    tasks: base.tasks ?? (async () => ({ status: "error" as const, message: "none" })),
    task: base.task ?? (async () => ({ status: "loading" as const })),
    createTask: async () => {
      created += 1;
      if (created > 1) throw new Error("the tracker refused it");
      return { key: "TASK-NEW1" };
    },
  };
  let changed = 0;
  const project: NodeWebProject = {
    id: "kodel",
    api,
    redact: (text) => redactText(text),
    inbox: async () => [],
    tasksChanged: () => {
      changed += 1;
    },
  };
  const devices = new DeviceStore(join(dir, "web"));
  const handler = createHandler({
    source: fixedSource([project]),
    devices,
    assets: { html: "<html></html>", js: "app()", css: "body{}" },
    secureCookie: false,
    audit: () => undefined,
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  const post = (path: string, body: unknown): WebRequest => ({
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      origin: `http://${HOST}`,
      "content-type": "application/json",
      cookie: `${COOKIE}=${cookie}`,
    },
    body: JSON.stringify(body),
    ip: "10.0.0.1",
  });
  // a read is no write
  await handler.handle(get("/v1/projects/kodel/tasks", cookie));
  expect(changed).toBe(0);
  const made = await handler.handle(post("/v1/projects/kodel/tasks", { title: "A new one" }));
  expect(made.status).toBe(200);
  expect(changed).toBe(1);
  // a write the tracker refused changed nothing
  const refused = await handler.handle(post("/v1/projects/kodel/tasks", { title: "Another" }));
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(changed).toBe(1);
});
