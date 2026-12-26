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
import { FRAME_CSP, FRAME_HOST_JS, FRAME_HTML } from "../src/web/frame-host";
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
    // The host's script is inline (WebKit runs no script of a sandboxed document's own origin) and nothing else is.
    expect(String(frame.body)).toBe(FRAME_HTML);
    expect(FRAME_HTML).toContain(`<script>${FRAME_HOST_JS}</script>`);
    expect(FRAME_HTML).not.toContain("src=");
    expect(FRAME_CSP).toContain("script-src 'unsafe-inline';");
    expect((await get("/frame-host.js")).status).not.toBe(200);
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

  test("rdet_a_place_or_plugin_that_is_a_path_or_unknown_never_reaches_the_plugins", async () => {
    const reached: string[] = [];
    const base = await demoApi(Date.now());
    const { call, dir } = await placeRoutes({
      ...base,
      placePage: async (_r, ...a) => {
        reached.push(`page ${a.join(" ")}`);
        return undefined;
      },
      placeData: async (_r, ...a) => {
        reached.push(`data ${a.join(" ")}`);
        return undefined;
      },
      placeCall: async (_r, plugin) => {
        reached.push(`call ${plugin}`);
        return { data: {} };
      },
    });
    const run = "r_0mwwhh8jl_abcd";
    const bad: [string, string, string][] = [
      ["..", "run_sections", "prs"],
      ["../gh", "run_sections", "prs"],
      ["gh/../gh", "run_sections", "prs"],
      ["GH", "run_sections", "prs"],
      ["g", "run_sections", "prs"],
      ["gh", "ui", "prs"],
      ["gh", "Run_Sections", "prs"],
      ["gh", "run_sections", "../prs"],
      ["gh", "run_sections", "a__b"],
      ["gh", "run_sections", "Prs"],
      ["gh", "run_sections", "x".repeat(33)],
      ["gh", "run_sections", ""],
    ];
    for (const [plugin, place, name] of bad) {
      const path = `/runs/${run}/places/${encodeURIComponent(plugin)}/${encodeURIComponent(place)}/${encodeURIComponent(name)}`;
      expect([path, (await call("GET", path)).status]).toEqual([path, 404]);
      expect([path, (await call("GET", `${path}/data`)).status]).toEqual([path, 404]);
    }
    for (const plugin of ["..", "../gh", "GH", "g", "a".repeat(32)]) {
      const path = `/runs/${run}/places/${encodeURIComponent(plugin)}/call`;
      const answer = await call("POST", path, { tool: "x", args: {}, frame: "f1" });
      expect([plugin, answer.status]).toEqual([plugin, 404]);
    }
    expect(reached).toEqual([]);
    // A known shape the plugin does not have reaches it and is not found there.
    expect((await call("GET", `/runs/${run}/places/gh/panels/prs`)).status).toBe(404);
    expect(reached).toEqual(["page gh panels prs"]);
    await rm(dir, { recursive: true, force: true });
  });

  test("rdet_a_call_of_a_page_is_refused_when_its_body_is_not_the_contract", async () => {
    const calls: unknown[] = [];
    const base = await demoApi(Date.now());
    const { call, dir } = await placeRoutes({
      ...base,
      placeCall: async (_r, _p, body) => {
        calls.push(body);
        return { data: {} };
      },
    });
    const path = "/runs/r_0mwwhh8jl_abcd/places/gh/call";
    const bodies: unknown[] = [
      { tool: "x", args: {} },
      { tool: "x", frame: "f1" },
      { args: {}, frame: "f1" },
      { tool: "x", args: {}, frame: "f1", extra: 1 },
      { tool: "x", args: [], frame: "f1" },
      { tool: "X", args: {}, frame: "f1" },
      { tool: "x".repeat(65), args: {}, frame: "f1" },
      { tool: "x", args: {}, frame: "f 1" },
      { tool: "x", args: {}, frame: "f".repeat(65) },
      { tool: "x", args: {}, frame: "f1", step: "s".repeat(129) },
      "not an object",
    ];
    for (const body of bodies) {
      expect([body, (await call("POST", path, body)).status]).toEqual([body, 400]);
    }
    expect(calls).toEqual([]);
    expect(
      (await call("POST", path, { tool: "x", args: {}, frame: "f1", step: "build" })).status,
    ).toBe(200);
    expect(calls).toHaveLength(1);
    await rm(dir, { recursive: true, force: true });
  });

  test("rdet_place_routes_need_a_paired_device_and_a_node_that_offers_calls", async () => {
    const base = await demoApi(Date.now());
    const { call, anonymous, dir } = await placeRoutes({ ...base, placeCall: undefined });
    const run = "r_0mwwhh8jl_abcd";
    expect((await anonymous("GET", `/runs/${run}/places`)).status).toBe(401);
    expect((await anonymous("GET", `/runs/${run}/places/gh/run_sections/prs/data`)).status).toBe(
      401,
    );
    expect(
      (await anonymous("POST", `/runs/${run}/places/gh/call`, { tool: "x", args: {}, frame: "f1" }))
        .status,
    ).toBe(401);
    const refused = await call("POST", `/runs/${run}/places/gh/call`, {
      tool: "x",
      args: {},
      frame: "f1",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("read_only");
    // A node that keeps no places lists none and serves no page.
    const none = await placeRoutes({
      ...base,
      runPlaces: undefined,
      placePage: undefined,
      placeData: undefined,
    });
    expect((await none.call("GET", `/runs/${run}/places`)).body.places).toEqual([]);
    expect((await none.call("GET", `/runs/${run}/places/gh/run_sections/prs`)).status).toBe(404);
    expect((await none.call("GET", `/runs/${run}/places/gh/run_sections/prs/data`)).status).toBe(
      404,
    );
    await rm(dir, { recursive: true, force: true });
    await rm(none.dir, { recursive: true, force: true });
  });
});

/** A node serving `api` to one paired device; `anonymous` asks without its cookie. */
async function placeRoutes(api: WebApi) {
  const dir = await mkdtemp(join(tmpdir(), "rdet-routes-"));
  const devices = new DeviceStore(join(dir, "web"));
  const web = createHandler({
    source: sourceOf([{ api, redact: (t) => t }]),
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
  const ask = (withCookie: boolean) => async (method: string, path: string, body?: unknown) => {
    const r = await web.handle({
      method,
      path: at(api.project, path),
      query: new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : ""),
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        ...(withCookie ? { cookie } : {}),
        "content-type": "application/json",
      },
      body: body === undefined ? "" : JSON.stringify(body),
      ip: "127.0.0.1",
    });
    return { status: r.status, body: JSON.parse(String(r.body)) as Record<string, unknown> };
  };
  return { call: ask(true), anonymous: ask(false), dir };
}

test("auto1_the_host_puts_an_agents_document_in_a_frame_that_runs_nothing", () => {
  // An empty sandbox: no script, no form, no window, an opaque origin. Never a token added to it.
  expect(FRAME_HOST_JS).toContain('inner.setAttribute("sandbox", "")');
  expect(FRAME_HOST_JS.match(/"sandbox"/g)).toHaveLength(1);
  const head = /inner\.srcdoc = ("(?:[^"\\]|\\.)*") \+ doc\.documentElement/.exec(
    FRAME_HOST_JS,
  )?.[1];
  const said = JSON.parse(head ?? '""') as string;
  expect(said).toContain("default-src 'none'; script-src 'none'");
  expect(said).not.toContain("http:");
  // The document gets neither the kit nor the bridge: it returns before the page of a plugin is made.
  expect(FRAME_HOST_JS.indexOf("inner.srcdoc")).toBeLessThan(
    FRAME_HOST_JS.indexOf("document.write"),
  );
});
