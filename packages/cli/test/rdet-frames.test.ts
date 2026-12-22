/**
 * TASK-RDET part 3: a plugin's page in the window. The node serves the frame host with its own policy and the page
 * only through the API; the window checks every message of a frame.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clampHeight,
  FRAME_LIMITS,
  FrameBudget,
  FramePace,
  framesOnlyOnOpen,
  frameTitle,
  readFrameMessage,
  viewsOff,
} from "../../ui/src/frames-model";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { FRAME_CSP, FRAME_HOST_JS } from "../src/web/frame-host";
import { createHandler, type WebApi } from "../src/web/handler";
import { at, sourceOf } from "./web-source";

describe("rdet the frame host", () => {
  test("rdet_the_frame_host_has_its_own_policy_and_the_window_frames_only_it", async () => {
    const web = createHandler({
      source: { projects: async () => [], api: async () => undefined } as never,
      devices: new DeviceStore(join(await mkdtemp(join(tmpdir(), "rdet-frames-")), "web")),
      assets: { html: "<html></html>", js: "", css: "" },
      secureCookie: false,
      audit: () => {},
    });
    const get = (path: string) =>
      web.handle({
        method: "GET",
        path,
        query: new URLSearchParams(),
        headers: { host: "127.0.0.1:1" },
        body: "",
        ip: "127.0.0.1",
      });
    const frame = await get("/frame.html");
    expect(frame.status).toBe(200);
    expect(frame.headers["content-security-policy"]).toBe(FRAME_CSP);
    expect(frame.headers["x-frame-options"]).toBe("SAMEORIGIN");
    for (const d of [
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'self'",
      "sandbox allow-scripts",
    ])
      expect(FRAME_CSP).toContain(d);
    expect(FRAME_CSP).not.toContain("allow-same-origin");
    const page = await get("/");
    expect(page.headers["content-security-policy"]).toContain("frame-src 'self'");
    expect(page.headers["x-frame-options"]).toBe("DENY");
    const host = await get("/frame-host.js");
    expect(String(host.body)).toBe(FRAME_HOST_JS);
    // The host takes the page from its parent once, and never by address.
    expect(FRAME_HOST_JS).toContain("e.source !== window.parent");
    expect(FRAME_HOST_JS).not.toMatch(/fetch\(|XMLHttpRequest|src=/);
  });

  test("rdet_the_window_reads_only_the_messages_of_the_bridge", () => {
    expect(readFrameMessage({ t: "call", id: 1, tool: "ci_logs", args: { since: 0 } })).toEqual({
      t: "call",
      id: 1,
      tool: "ci_logs",
      args: { since: 0 },
    });
    for (const bad of [
      null,
      "x",
      { t: "eval" },
      { t: "call", id: 1, tool: "../x", args: {} },
      { t: "call", id: "1", tool: "a", args: {} },
      { t: "resize", h: "1e9" },
    ])
      expect(readFrameMessage(bad)).toBeUndefined();
    expect(clampHeight("step_cards", 1e9)).toBe(480);
    expect(clampHeight("step_cards", -1)).toBe(24);
    expect(clampHeight("panels", Number.NaN)).toBe(24);
  });

  test("rdet_a_title_is_narrow_short_and_never_empty", () => {
    expect(frameTitle("CI log‮ · lint\n")).toBe("CI log · lint");
    expect(frameTitle("x".repeat(10_000))?.length).toBe(FRAME_LIMITS.title);
    expect(frameTitle("   ")).toBeUndefined();
  });

  test("rdet_a_flooding_frame_is_unloaded_and_at_most_12_live_at_once", () => {
    let now = 0;
    const pace = new FramePace(() => now);
    for (let i = 0; i < FRAME_LIMITS.messagesPerSecond; i++)
      expect(pace.ok({ t: "size", h: 1 })).toBe(true);
    expect(pace.ok({ t: "size", h: 1 })).toBe(false);
    now = 2_000;
    expect(pace.ok({ big: "x".repeat(FRAME_LIMITS.messageBytes) })).toBe(false);
    const b = new FrameBudget();
    const owners = Array.from({ length: 13 }, () => ({}));
    expect(owners.map((o) => b.take(o)).filter(Boolean).length).toBe(FRAME_LIMITS.live);
    b.give(owners[0] as object);
    expect(b.take(owners[12] as object)).toBe(true);
  });

  test("rdet_frames_on_webkit_only_when_opened_and_the_switch_turns_them_off", () => {
    expect(
      framesOnlyOnOpen("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15"),
    ).toBe(true);
    expect(framesOnlyOnOpen("Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0 Safari/537.36")).toBe(
      false,
    );
    expect(viewsOff({ getItem: () => "off" })).toBe(true);
    expect(viewsOff({ getItem: () => null })).toBe(false);
  });

  test("rdet_a_plugin_page_is_never_html_of_the_window", () => {
    for (const f of ["plugin-frame.tsx", "plugin-places.tsx", "frames-model.ts"]) {
      const src = readFileSync(new URL(`../../ui/src/${f}`, import.meta.url), "utf8");
      expect(src).not.toMatch(/innerHTML|dangerouslySetInnerHTML|allow-same-origin|srcdoc/);
    }
  });
});

describe("rdet place routes", () => {
  test("rdet_the_place_routes_answer_what_the_api_gives_redacted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rdet-routes-"));
    const calls: unknown[] = [];
    const base = await demoApi(Date.now());
    const api: WebApi = {
      ...base,
      runPlaces: async () => [
        {
          plugin: "gh",
          plugin_title: "GitHub",
          place: "run_sections",
          name: "prs",
          title: "PRs sk-secret",
          page: { kit: 1 },
        },
      ],
      placePage: async (_r, plugin) =>
        plugin === "gh"
          ? {
              html: "<p>x</p>",
              kit: 1,
              version: "1",
              title: "PRs",
              plugin_title: "GitHub",
              links: [],
              link_options: {},
            }
          : undefined,
      placeData: async (runId) => ({
        plugin: { id: "gh", version: "1" },
        run: { id: runId, status: "running", repos: [] },
        facts: { token: "sk-secret" },
        visit: [],
        options: {},
        tools: [],
      }),
      placeCall: async (_r, _p, body) => {
        calls.push(body);
        return { data: { tool: body.tool } };
      },
    };
    const devices = new DeviceStore(join(dir, "web"));
    const web = createHandler({
      source: sourceOf([{ api, redact: (t) => t.replaceAll("sk-secret", "[redacted]") }]),
      devices,
      assets: { html: "", js: "", css: "" },
      secureCookie: false,
      audit: () => {},
    });
    const HOST = "127.0.0.1:4317";
    const { code } = await devices.createPairing();
    const paired = await web.handle({
      method: "POST",
      path: "/v1/pair",
      query: new URLSearchParams(),
      headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
      body: JSON.stringify({ code, name: "phone" }),
      ip: "127.0.0.1",
    });
    const cookie = (paired.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await web.handle({
        method,
        path: at(api.project, path),
        query: new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : ""),
        headers: {
          host: HOST,
          origin: `http://${HOST}`,
          cookie,
          "content-type": "application/json",
        },
        body: body === undefined ? "" : JSON.stringify(body),
        ip: "127.0.0.1",
      });
      return { status: r.status, body: JSON.parse(String(r.body)) as Record<string, unknown> };
    };
    const run = "r_0mwwhh8jl_abcd";
    expect((await call("GET", `/runs/${run}/places`)).body.places).toEqual([
      {
        plugin: "gh",
        plugin_title: "GitHub",
        place: "run_sections",
        name: "prs",
        title: "PRs [redacted]",
        page: { kit: 1 },
      },
    ]);
    expect((await call("GET", `/runs/${run}/places/gh/run_sections/prs`)).body.page).toMatchObject({
      html: "<p>x</p>",
    });
    expect((await call("GET", `/runs/${run}/places/other/run_sections/prs`)).status).toBe(404);
    expect(
      (await call("GET", `/runs/${run}/places/gh/run_sections/prs/data`)).body.data,
    ).toMatchObject({
      facts: { token: "[redacted]" },
    });
    expect(
      (
        await call("POST", `/runs/${run}/places/gh/call`, {
          tool: "ci_logs",
          args: { since: 1 },
          frame: "f1",
        })
      ).body.answer,
    ).toEqual({
      data: { tool: "ci_logs" },
    });
    expect(
      (await call("POST", `/runs/${run}/places/gh/call`, { tool: "../x", args: {}, frame: "f1" }))
        .status,
    ).toBe(400);
    expect(
      (
        await call("POST", `/runs/${run}/places/gh/call`, {
          tool: "x",
          args: { a: "y".repeat(70_000) },
          frame: "f1",
        })
      ).status,
    ).toBe(400);
    expect(calls).toHaveLength(1);
    await rm(dir, { recursive: true, force: true });
  });
});
