/** The desktop asks about usage data before anything is set up, once, and records only after a yes (`docs/telemetry.md`). */
import "./setup-window.ts";
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");
const doc = globalThis.document as unknown as {
  documentElement?: unknown;
  addEventListener?: unknown;
};
doc.documentElement ??= { dataset: {} };
doc.addEventListener ??= () => undefined;

import { afterAll, expect, test } from "bun:test";
import { usage } from "@kodel-ai/ui";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { h, render } from "preact";
import { Shell } from "../src/shell.tsx";
import { USAGE_HOST } from "../src/usage-host.ts";

const root = body as unknown as Element;
async function until(what: string, ok: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterAll(() => {
  render(null, root);
  usage.tracker.stop();
  // `usage` is one object for every file of this process: with its host left in place, the next file that opens a node
  // would send `telemetry_relay` into the calls another test counts.
  Object.assign(usage, { state: undefined, host: undefined, client: undefined, first: undefined });
  clearMocks();
});

const context = { app_version: "0.5.0", channel: "stable", os: "macos" };

test("telemetry_the_first_run_asks_before_anything_and_records_after_a_yes", async () => {
  const asked: Record<string, unknown>[] = [];
  let consent = "undecided";
  mockIPC((cmd, args) => {
    if (cmd === "telemetry_relay") {
      const { request } = args as { request: Record<string, unknown> };
      asked.push(request);
      if (request.do === "send") return { ok: true, result: "ok" };
      if (request.do === "decide") consent = request.on === true ? "on" : "off";
      return { ok: true, usage: { consent, consent_v: 1, context } };
    }
    if (cmd === "node_config") return { socket: "/test/node.sock", canStart: true };
    if (cmd === "nodes_list")
      return {
        current: "local",
        nodes: [{ id: "local", kind: "local", name: "This node", address: "" }],
        setup: { local: "unknown", onboarding: true, canStart: true },
      };
    if (cmd === "node_fetch") throw { code: "NODE_UNREACHABLE", message: "nothing listens" };
    if (cmd === "kodel_version") return { version: "0.5.0" };
    if (cmd === "cli_command_status") return { state: "installed", path: "/usr/local/bin/kodel" };
    return null;
  });
  usage.init(USAGE_HOST);
  render(h(Shell, null), root);
  await until("the question", () => body.find("#usage-first") !== undefined);
  expect(body.find("#onboarding")).toBeUndefined();
  expect(usage.tracker.on).toBe(false);
  expect(asked.every((r) => r.do === "status")).toBe(true);

  body.all((e) => e.getAttribute("data-usage") === "yes")[0]?.fire("click");
  await until("the first run", () => body.find("#onboarding") !== undefined);
  expect(usage.tracker.on).toBe(true);
  await usage.tracker.flush();
  const sent = asked.filter((r) => r.do === "send").flatMap((r) => r.events as { name: string }[]);
  expect(sent.map((e) => e.name)).toContain("app_opened");
  expect(sent.map((e) => e.name)).toContain("onboarding_step");
});
