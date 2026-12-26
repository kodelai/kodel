/**
 * The change of a run's pipeline that waits (the agent's proposal, or an edit of the file), shown and decided from the
 * web UI as `kodel pipeline changes` does: only a paired device decides, only what was shown is decided, and what
 * redaction would hide is not accepted from here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PipelineChangeView } from "@kodel-ai/node-client";
import type { Decider } from "@kodel-ai/pipeline-core";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-pipeline-change-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

function request(method: string, path: string, cookie: string, body?: unknown): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://${HOST}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ip: "10.0.0.1",
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

const CHANGE: PipelineChangeView = {
  source: "proposal",
  summary: "Replace the agent step with an engine step",
  pipeline: "dev",
  changes: [{ slug: "pr", changes: ["work", "checks"] }],
  total: 6,
  redo: ["the checks of pr run again"],
  hash: "h1",
  standing: "s1",
  yaml: "name: dev\n",
  base_yaml: "name: dev\n# old\n",
  file_edited: false,
  file_hash: "f1",
};

async function setup(change: PipelineChangeView | null = CHANGE, withApi = true) {
  const decided: {
    action: string;
    source: string;
    hash: string;
    standing?: string;
    fileHash?: string;
    decider: Decider;
  }[] = [];
  let outcome: { ok: true } | { ok: false; code: string; message: string } = { ok: true };
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    ...(withApi
      ? {
          pipelineChange: {
            look: async (runId) =>
              runId === "r_gone"
                ? { kind: "missing" as const }
                : change === null
                  ? { kind: "none" as const }
                  : { kind: "found" as const, change },
            decide: async (_runId, input) => {
              decided.push(input);
              return outcome;
            },
          },
        }
      : {}),
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([
      { api, redact: (text) => text.replace(/sk-[A-Za-z0-9]{10,}/g, "[REDACTED]") },
    ]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  if (!paired) throw new Error("no pairing");
  const cookie = paired.credential;
  const path = (run: string, tail = "") => at("p", `/runs/${run}/pipeline-change${tail}`);
  return {
    audit,
    decided,
    setOutcome: (o: typeof outcome) => {
      outcome = o;
    },
    look: (run = "r_1") => handler.handle(request("GET", path(run), cookie)),
    accept: (body: unknown, run = "r_1") =>
      handler.handle(request("POST", path(run, "/accept"), cookie, body)),
    discard: (body: unknown, run = "r_1") =>
      handler.handle(request("POST", path(run, "/discard"), cookie, body)),
    strangers: () => ({
      look: handler.handle(request("GET", path("r_1"), "not-a-device")),
      accept: handler.handle(
        request("POST", path("r_1", "/accept"), "not-a-device", {
          source: "proposal",
          hash: "h1",
          standing: "s1",
        }),
      ),
    }),
  };
}

const SHOWN = { source: "proposal", hash: "h1", standing: "s1", file_hash: "f1" };

describe("the change of a run's pipeline in the window", () => {
  test("web_run_pipeline_change_shows_proposal", async () => {
    const t = await setup();
    const answer = await t.look();
    expect(answer.status).toBe(200);
    expect(bodyOf(answer).change).toMatchObject({
      source: "proposal",
      pipeline: "dev",
      hash: "h1",
      standing: "s1",
      file_edited: false,
    });
  });

  test("web_run_pipeline_change_none_is_404", async () => {
    const t = await setup(null);
    expect((await t.look()).status).toBe(404);
    expect(bodyOf(await t.look())).toMatchObject({ code: "not_found" });
    expect((await t.look("r_gone")).status).toBe(404);
  });

  test("web_run_pipeline_change_needs_device", async () => {
    const t = await setup();
    const strangers = t.strangers();
    expect([(await strangers.look).status, (await strangers.accept).status]).toEqual([401, 401]);
    expect(t.decided).toEqual([]);
  });

  test("web_run_pipeline_change_accept_records_decider", async () => {
    const t = await setup();
    const answer = await t.accept(SHOWN);
    expect(answer.status).toBe(200);
    expect(t.decided).toHaveLength(1);
    expect(t.decided[0]).toMatchObject({
      action: "accept",
      source: "proposal",
      hash: "h1",
      standing: "s1",
      fileHash: "f1",
      decider: { via: "web" },
    });
    expect(t.audit.join("\n")).toContain("accepted the change of the pipeline of r_1");
  });

  test("web_run_pipeline_change_accept_refuses_stale", async () => {
    const t = await setup();
    t.setOutcome({ ok: false, code: "modified", message: "The change was modified." });
    const answer = await t.accept(SHOWN);
    expect(answer.status).toBe(409);
    expect(bodyOf(answer)).toMatchObject({ code: "modified" });
  });

  test("web_run_pipeline_change_refused_not_acceptable", async () => {
    const t = await setup({ ...CHANGE, refused: "the step pr was already run" });
    expect(bodyOf(await t.look()).change).toMatchObject({ refused: "the step pr was already run" });
    t.setOutcome({ ok: false, code: "refused", message: "the step pr was already run" });
    const answer = await t.accept(SHOWN);
    expect(answer.status).toBe(409);
    expect(bodyOf(answer)).toMatchObject({ code: "refused" });
  });

  test("web_run_pipeline_change_discard", async () => {
    const t = await setup();
    expect((await t.discard({ source: "proposal", hash: "h1" })).status).toBe(200);
    expect(t.decided[0]).toMatchObject({ action: "discard", source: "proposal", hash: "h1" });
    expect(t.audit.join("\n")).toContain("dropped the proposed change");
    t.setOutcome({ ok: false, code: "not_found", message: "none" });
    expect((await t.discard({ source: "file", hash: "h1" })).status).toBe(404);
    expect(t.audit.join("\n")).toContain("put back the pipeline file");
  });

  test("web_run_pipeline_change_discard_refuses_stale", async () => {
    const t = await setup();
    t.setOutcome({ ok: false, code: "modified", message: "not the one that was shown" });
    const answer = await t.discard({ source: "file", hash: "h-old" });
    expect(answer.status).toBe(409);
    expect(bodyOf(answer)).toMatchObject({ code: "modified" });
  });

  test("web_run_pipeline_change_a_body_that_names_nothing_is_refused", async () => {
    const t = await setup();
    expect((await t.accept({ source: "proposal" })).status).toBe(400);
    expect((await t.discard({ hash: "h1" })).status).toBe(400);
    expect(t.decided).toEqual([]);
  });

  test("web_run_pipeline_change_redacted_text_is_not_accepted_from_here", async () => {
    const t = await setup({ ...CHANGE, yaml: "name: dev # sk-abcdefghijklmnop\n" });
    const shown = bodyOf(await t.look()).change as { yaml: string; redacted?: boolean };
    expect(shown.redacted).toBe(true);
    expect(shown.yaml).not.toContain("sk-abcdefghijklmnop");
    const answer = await t.accept(SHOWN);
    expect(answer.status).toBe(409);
    expect(bodyOf(answer)).toMatchObject({ code: "redacted" });
    expect(t.decided).toEqual([]);
  });

  test("web_run_pipeline_change_read_only_node_has_no_decision", async () => {
    const t = await setup(CHANGE, false);
    expect((await t.look()).status).toBe(403);
    expect((await t.accept(SHOWN)).status).toBe(403);
    expect((await t.discard({ source: "proposal", hash: "h1" })).status).toBe(403);
  });
});
