/**
 * TASK-S8RK, step 4, from the window: `POST R/override/check` says what the override would do and hands a flow to
 * that device for that run and check; `POST R/override` with the flow and a reason overrides it. The answers are held
 * to the contract.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OverrideCheck } from "@kodel-ai/local";
import type { RunOverrideView } from "@kodel-ai/node-client";
import { runOverrideCheckSchema, runOverrideSchema } from "@kodel-ai/node-client/contract-check";
import type { Decider, OverridePin } from "@kodel-ai/pipeline-core";
import type { OverrideAsk } from "../src/override-run";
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
  dir = await mkdtemp(join(tmpdir(), "kodel-web-override-"));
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

const AT_PAUSE: OverrideCheck = {
  ok: true,
  check: "review/agent#1",
  node: "review",
  attempt: 4,
  at: "pause",
  pause: "consecutive",
  pin: { at: "pause", attempt: 4, pause: "consecutive" },
  targets: ["review/agent#1"],
};

async function setup(writable = true) {
  const asked: OverrideAsk[] = [];
  const done: { runId: string; check: string; reason: string; source?: Decider }[] = [];
  const pins: (OverridePin | undefined)[] = [];
  /** The attempt the run is paused after now; another device may move it on between the check and the confirm. */
  const now = { attempt: 4 };
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    ...(writable
      ? {
          overrideCheck: async (runId: string, ask: OverrideAsk) => {
            asked.push(ask);
            if (runId !== "r_1") return undefined;
            if ("pause" in ask || ask.check === "review/agent#1") return AT_PAUSE;
            return {
              ok: false,
              check: ask.check,
              targets: ["review/agent#1"],
              error: { code: "INVALID_ARGUMENTS", message: "not the check the run is paused at" },
            } satisfies OverrideCheck;
          },
          override: async (
            runId: string,
            check: string,
            reason: string,
            source?: Decider,
            expect?: OverridePin,
          ): Promise<RunOverrideView> => {
            pins.push(expect);
            if (expect !== undefined && expect.attempt !== now.attempt) {
              return {
                status: "refused",
                code: "OVERRIDE_STALE",
                reason: "the run moved on since you looked; look again",
              };
            }
            if (reason.includes("ghp_")) {
              return {
                status: "refused",
                code: "SECRET_IN_RECORD",
                reason: "the reason holds a token",
              };
            }
            done.push({ runId, check, reason, ...(source === undefined ? {} : { source }) });
            return { status: "overridden", run_id: runId, check, at: "pause" };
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
    handler.handle(request("POST", at("p", `/runs/${runId}/override/check`), cookie, body));
  const override = (cookie: string, runId: string, body: unknown) =>
    handler.handle(request("POST", at("p", `/runs/${runId}/override`), cookie, body));
  const me = (cookie: string) => handler.handle(request("GET", at("p", "/me"), cookie));
  return { asked, done, pins, now, audit, pair, check, override, me };
}

describe("s8rk: an override from the window", () => {
  test("s8rk_web_override_checks_first_then_overrides_with_the_reason", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    expect(bodyOf(await t.me(phone)).canOverride).toBe(true);

    // The pin knows the pause, not the check: the check is asked by the pause's node.
    const checked = await t.check(phone, "r_1", { pause: "review" });
    expect(checked.status).toBe(200);
    const view = bodyOf(checked).check as Record<string, unknown>;
    expect(runOverrideCheckSchema.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({ ok: true, check: "review/agent#1", at: "pause", attempt: 4 });
    expect(t.asked).toEqual([{ pause: "review" }]);
    const flow = view.flow as number;

    // Another device, another run: refused, nothing overridden.
    const laptop = await t.pair("laptop");
    expect((await t.override(laptop, "r_1", { flow, reason: "x" })).status).toBe(409);
    expect((await t.override(phone, "r_2", { flow, reason: "x" })).status).toBe(409);
    expect(t.done).toEqual([]);

    // A fresh check: an empty reason asks for one; a credential is refused and the check stands.
    const again = bodyOf(await t.check(phone, "r_1", { check: "review/agent#1" })).check as {
      flow: number;
    };
    expect((await t.override(phone, "r_1", { flow: again.flow, reason: "  " })).status).toBe(400);
    const secret = bodyOf(
      await t.override(phone, "r_1", { flow: again.flow, reason: `use ghp_${"a".repeat(36)}` }),
    );
    expect(secret.result).toMatchObject({ status: "refused", code: "SECRET_IN_RECORD" });
    const ok = await t.override(phone, "r_1", { flow: again.flow, reason: "tracked in KOD-60" });
    expect(ok.status).toBe(200);
    const result = bodyOf(ok).result;
    expect(runOverrideSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual({
      status: "overridden",
      run_id: "r_1",
      check: "review/agent#1",
      at: "pause",
    });
    expect(t.done).toMatchObject([
      {
        runId: "r_1",
        check: "review/agent#1",
        reason: "tracked in KOD-60",
        source: { via: "web" },
      },
    ]);
    // The override is of what the person was shown: the flow gives the pin back.
    expect(t.pins.at(-1)).toEqual({ at: "pause", attempt: 4, pause: "consecutive" });
    expect(
      t.audit.some((l) =>
        l.includes("overrode review/agent#1 in r_1 at the pause (reason: tracked in KOD-60)"),
      ),
    ).toBe(true);
    // A flow is used once.
    expect((await t.override(phone, "r_1", { flow: again.flow, reason: "again" })).status).toBe(
      409,
    );
  });

  test("s8rk_web_override_refusals", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    const wrong = bodyOf(await t.check(phone, "r_1", { check: "build/command#1" })).check;
    expect(runOverrideCheckSchema.safeParse(wrong).success).toBe(true);
    expect(wrong).toMatchObject({ ok: false, targets: ["review/agent#1"] });
    expect(wrong).not.toHaveProperty("flow");
    expect((await t.check(phone, "r_1", {})).status).toBe(400);
    expect((await t.check(phone, "r_1", { check: "a", pause: "b" })).status).toBe(400);
    expect((await t.check(phone, "r_9", { check: "review/agent#1" })).status).toBe(404);

    const off = await setup(false);
    const other = await off.pair("phone");
    expect(bodyOf(await off.me(other)).canOverride).toBe(false);
    expect((await off.check(other, "r_1", { check: "x/command#1" })).status).toBe(403);
    expect((await off.override(other, "r_1", { flow: 1, reason: "x" })).status).toBe(403);
  });

  test("s8rk_web_override_refused_when_the_pause_moved_on", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    const view = bodyOf(await t.check(phone, "r_1", { pause: "review" })).check as {
      flow: number;
      attempt: number;
    };
    expect(view.attempt).toBe(4);
    // Another device resumes; the step pauses again after a later attempt before this one confirms.
    t.now.attempt = 5;
    const stale = await t.override(phone, "r_1", { flow: view.flow, reason: "flaky" });
    expect(stale.status).toBe(200);
    const result = bodyOf(stale).result;
    expect(runOverrideSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ status: "refused", code: "OVERRIDE_STALE" });
    expect(t.pins).toEqual([{ at: "pause", attempt: 4, pause: "consecutive" }]);
    expect(t.done).toEqual([]);
    expect(t.audit.some((l) => l.includes("refused (OVERRIDE_STALE)"))).toBe(true);
    // The flow is spent: the person looks again.
    expect((await t.override(phone, "r_1", { flow: view.flow, reason: "flaky" })).status).toBe(409);
  });
});
