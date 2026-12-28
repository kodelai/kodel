/**
 * The route that gives one call of a run's agent whole (TASK-PSJR, `GET R/calls/{body}`): the same access as the run's
 * feed (a paired device), redacted again on the way out, a body id that is not one refused.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallBody } from "@kodel-ai/pipeline-core";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi } from "../src/web/handler";
import { at, sourceOf } from "./web-source";

const RUN = "r_0mwwhh8jl_psjr";
const HOST = "127.0.0.1:4317";
const BODY = "00000000-0000-7000-8000-0000000000b1";
const SECRET = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-call-body-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const handler = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: () => undefined,
  });
  const { code } = await devices.createPairing();
  const answer = await handler.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  return (path: string, who = cookie) =>
    handler.handle({
      method: "GET",
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: { host: HOST, ...(who === "" ? {} : { cookie: who }) },
      ip: "127.0.0.1",
    });
}

describe("psjr: one call of a run's agent, whole", () => {
  test("psjr_call_body_route_answers_the_body_of_the_runs_session", async () => {
    const asked: [string, string][] = [];
    const body: CallBody = {
      v: 1,
      id: BODY,
      tool: "toolu_01",
      name: "Bash",
      input: '{"command":"ls"}',
      // a text this node's rules still catch is redacted on the way out
      output: `a.txt ${SECRET}`,
    };
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      source: "project",
      callBody: async (runId, id) => {
        asked.push([runId, id]);
        return runId === RUN && id === BODY ? body : undefined;
      },
    };
    const get = await paired(api);
    const found = await get(`/runs/${RUN}/calls/${BODY}`);
    expect(found.status).toBe(200);
    const answer = JSON.parse(String(found.body));
    expect(answer).toMatchObject({
      ok: true,
      call: { tool: "toolu_01", name: "Bash", input: '{"command":"ls"}', truncated: false },
    });
    expect(String(found.body)).not.toContain(SECRET);
    expect(answer.call.output).toStartWith("a.txt ");
    // another run's, or none kept: nothing
    expect((await get(`/runs/r_0mwwhh8jl_none/calls/${BODY}`)).status).toBe(404);
    // an id that is not one never reaches the sessions
    const before = asked.length;
    expect((await get(`/runs/${RUN}/calls/not-an-id`)).status).toBe(400);
    expect(asked.length).toBe(before);
    // a caller that is not paired
    expect((await get(`/runs/${RUN}/calls/${BODY}`, "")).status).toBe(401);
  });
});
