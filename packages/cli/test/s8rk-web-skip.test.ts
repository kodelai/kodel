/**
 * TASK-S8RK, step 5, from the window: `POST R/skip/check` says what the skip would do and hands a flow to that device
 * for that run and step; `POST R/skip` with the flow and a reason skips it. The answers are held to the contract.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkipCheck, SkipMarkCheck } from "@kodel-ai/local";
import type { RunSkipView } from "@kodel-ai/node-client";
import {
  runSkipCheckSchema,
  runSkipMarkCheckSchema,
  runSkipSchema,
} from "@kodel-ai/node-client/contract-check";
import type { Decider } from "@kodel-ai/pipeline-core";
import type { SkipAsk } from "../src/skip-run";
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
  dir = await mkdtemp(join(tmpdir(), "kodel-web-skip-"));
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
    body: body === undefined ? "" : JSON.stringify(body),
    ip: "10.0.0.1",
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

const PLAN: SkipCheck = {
  ok: true,
  node: "plan",
  targets: ["plan"],
  pause: "consecutive",
  label: "passed",
  next: "build",
  attempt: 3,
  dependents: { attachments: ["plan.md"], readers: [{ node: "build", reads: ["plan.md"] }] },
};

async function setup(skippable = true) {
  const marks: { runId: string; node: string; change: unknown; source?: Decider }[] = [];
  const asked: SkipAsk[] = [];
  const skipped: { runId: string; node: string; reason: string; source?: Decider }[] = [];
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    ...(skippable
      ? {
          skipCheck: async (runId: string, ask: SkipAsk): Promise<SkipCheck | undefined> => {
            asked.push(ask);
            if (runId !== "r_1") return undefined;
            if ("pause" in ask || ask.node === "plan") return PLAN;
            return {
              ok: false,
              node: ask.node,
              targets: ["plan"],
              dependents: { attachments: [], readers: [] },
              error: {
                code: "INVALID_ARGUMENTS",
                message: "a step of kind human cannot be skipped",
              },
            };
          },
          skip: async (
            runId: string,
            node: string,
            reason: string,
            source?: Decider,
          ): Promise<RunSkipView> => {
            if (reason.includes("ghp_")) {
              return {
                status: "refused",
                code: "SECRET_IN_RECORD",
                reason: "the reason holds a token",
              };
            }
            skipped.push({ runId, node, reason, ...(source === undefined ? {} : { source }) });
            return { status: "skipped", run_id: runId, node };
          },
          skipMarkCheck: async (
            runId: string,
            node: string,
          ): Promise<SkipMarkCheck | undefined> => {
            if (runId !== "r_1") return undefined;
            const dependents = { attachments: [], readers: [] };
            if (node === "gate") {
              return {
                ok: false,
                node,
                marked: [],
                dependents,
                error: {
                  code: "INVALID_ARGUMENTS",
                  message: "a step of kind human cannot be skipped",
                },
              };
            }
            return {
              ok: true,
              node,
              marked: [],
              dependents,
              label: "passed",
              next: "gate",
              already: false,
            };
          },
          skipMark: async (
            runId: string,
            node: string,
            change: { mark: string } | { clear: true },
            source?: Decider,
          ): Promise<RunSkipView> => {
            marks.push({ runId, node, change, ...(source === undefined ? {} : { source }) });
            return { status: "mark" in change ? "marked" : "cleared", run_id: runId, node };
          },
        }
      : {}),
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ api, redact: (text) => text }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const pair = async (name: string) => {
    const paired = await devices.redeemPairing((await devices.createPairing()).code, name);
    if (!paired) throw new Error("no pairing");
    return paired.credential;
  };
  const check = (cookie: string, runId: string, body: unknown) =>
    handler.handle(request("POST", at("p", `/runs/${runId}/skip/check`), cookie, body));
  const skip = (cookie: string, runId: string, body: unknown) =>
    handler.handle(request("POST", at("p", `/runs/${runId}/skip`), cookie, body));
  const me = (cookie: string) => handler.handle(request("GET", at("p", "/me"), cookie));
  return { asked, skipped, marks, audit, pair, check, skip, me };
}

describe("s8rk: a skip from the window", () => {
  test("s8rk_web_skip_checks_first_then_skips_with_the_reason", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    expect(bodyOf(await t.me(phone)).canSkip).toBe(true);

    // The pin knows the pause, not the step: the check is asked by the pause's node.
    const checked = await t.check(phone, "r_1", { pause: "plan" });
    expect(checked.status).toBe(200);
    const view = bodyOf(checked).check as Record<string, unknown>;
    expect(runSkipCheckSchema.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({
      ok: true,
      node: "plan",
      next: "build",
      attempt: 3,
      attachments: ["plan.md"],
      readers: [{ node: "build", reads: ["plan.md"] }],
    });
    expect(t.asked).toEqual([{ pause: "plan" }]);
    const flow = view.flow as number;

    // Another device, another run: refused, nothing skipped.
    const laptop = await t.pair("laptop");
    expect((await t.skip(laptop, "r_1", { flow, reason: "x" })).status).toBe(409);
    expect((await t.skip(phone, "r_2", { flow, reason: "x" })).status).toBe(409);
    expect(t.skipped).toEqual([]);

    // Fresh check: an empty or too long reason asks again; a credential is refused and the check stands.
    const again = bodyOf(await t.check(phone, "r_1", { node: "plan" })).check as { flow: number };
    expect((await t.skip(phone, "r_1", { flow: again.flow, reason: "  " })).status).toBe(400);
    const long = await t.skip(phone, "r_1", { flow: again.flow, reason: "x".repeat(2_001) });
    expect(long.status).toBe(400);
    expect(bodyOf(long)).toMatchObject({ code: "bad_reason" });
    const secret = bodyOf(
      await t.skip(phone, "r_1", { flow: again.flow, reason: `use ghp_${"a".repeat(36)}` }),
    );
    expect(secret.result).toMatchObject({ status: "refused", code: "SECRET_IN_RECORD" });
    const done = await t.skip(phone, "r_1", { flow: again.flow, reason: "checked by hand" });
    expect(done.status).toBe(200);
    const result = bodyOf(done).result;
    expect(runSkipSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual({ status: "skipped", run_id: "r_1", node: "plan" });
    expect(t.skipped).toMatchObject([
      { runId: "r_1", node: "plan", reason: "checked by hand", source: { via: "web" } },
    ]);
    expect(t.audit.some((l) => l.includes("skipped plan in r_1 (reason: checked by hand)"))).toBe(
      true,
    );
    // A flow is used once.
    expect((await t.skip(phone, "r_1", { flow: again.flow, reason: "again" })).status).toBe(409);
  });

  test("s8rk_web_skip_refusals", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    // A step that cannot be skipped: the check says why, and hands no flow.
    const gate = bodyOf(await t.check(phone, "r_1", { node: "gate" })).check;
    expect(runSkipCheckSchema.safeParse(gate).success).toBe(true);
    expect(gate).toMatchObject({ ok: false, reason: "a step of kind human cannot be skipped" });
    expect(gate).not.toHaveProperty("flow");
    // Neither a step nor a pause, or both: not understood.
    expect((await t.check(phone, "r_1", {})).status).toBe(400);
    expect((await t.check(phone, "r_1", { node: "a", pause: "b" })).status).toBe(400);
    expect((await t.check(phone, "r_9", { node: "plan" })).status).toBe(404);

    const off = await setup(false);
    const other = await off.pair("phone");
    expect(bodyOf(await off.me(other)).canSkip).toBe(false);
    expect((await off.check(other, "r_1", { node: "plan" })).status).toBe(403);
    expect((await off.skip(other, "r_1", { flow: 1, reason: "x" })).status).toBe(403);
  });
});

describe("s8rk: a skip in advance from the window", () => {
  test("s8rk_web_skip_mark_and_clear", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    expect(bodyOf(await t.me(phone)).canMarkSkip).toBe(true);
    const checked = bodyOf(await t.check(phone, "r_1", { node: "build", mark: true })).check;
    expect(runSkipMarkCheckSchema.safeParse(checked).success).toBe(true);
    expect(checked).toMatchObject({ ok: true, node: "build", next: "gate" });
    const { flow } = checked as { flow: number };
    // A mark without a step is not understood.
    expect((await t.check(phone, "r_1", { pause: "build", mark: true })).status).toBe(400);
    const refused = bodyOf(await t.check(phone, "r_1", { node: "gate", mark: true })).check;
    expect(runSkipMarkCheckSchema.safeParse(refused).success).toBe(true);
    expect(refused).not.toHaveProperty("flow");

    const marked = bodyOf(await t.skip(phone, "r_1", { flow, reason: "one-line fix" })).result;
    expect(runSkipSchema.safeParse(marked).success).toBe(true);
    expect(marked).toEqual({ status: "marked", run_id: "r_1", node: "build" });
    // The flow was a mark's: nothing was skipped at a pause.
    expect(t.skipped).toEqual([]);
    expect((await t.skip(phone, "r_1", { flow, reason: "again" })).status).toBe(409);

    const cleared = bodyOf(await t.skip(phone, "r_1", { node: "build", clear: true })).result;
    expect(runSkipSchema.safeParse(cleared).success).toBe(true);
    expect(cleared).toEqual({ status: "cleared", run_id: "r_1", node: "build" });
    expect(t.marks).toMatchObject([
      { runId: "r_1", node: "build", change: { mark: "one-line fix" }, source: { via: "web" } },
      { runId: "r_1", node: "build", change: { clear: true }, source: { via: "web" } },
    ]);
    expect(
      t.audit.some((l) => l.includes("marked build to skip in r_1 (reason: one-line fix)")),
    ).toBe(true);
    expect(t.audit.some((l) => l.includes("lifted the mark to skip build in r_1"))).toBe(true);

    const off = await setup(false);
    const other = await off.pair("phone");
    expect(bodyOf(await off.me(other)).canMarkSkip).toBe(false);
    expect((await off.check(other, "r_1", { node: "build", mark: true })).status).toBe(403);
  });
});
