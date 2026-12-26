/**
 * Stage 8 of docs/plans/browser_design.md: a second screen plugin, not a browser, on the same capabilities with no
 * change of the core. A "slides" plugin casts its own pictures while someone watches, switches them on the person's
 * click while they drive, refuses its agent's tool that touches the screen meanwhile, and asks the person for the
 * screen; every guarantee is the core's (the hub, the lease, the refusals), none the plugin's.
 */
import { afterAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry } from "@kodel-ai/pipeline-core";
import {
  connectToolsPlugin,
  inspectToolsPlugin,
  pluginConfigHash,
  screenHub,
  stopSidecars,
} from "../src";
import { PluginProcessPool } from "../src/plugins/pool";
import { noneSandbox } from "../src/sandbox";
import { describe25, test25 } from "./helpers/node25";

const top = realpathSync(mkdtempSync(join(tmpdir(), "slides-")));
afterAll(async () => {
  await stopSidecars().catch(() => undefined);
  rmSync(top, { recursive: true, force: true });
});

// A JPEG of one pixel: the core never looks into a frame.
const PIXEL =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const SIDECAR = `
let slide = 0;
let cast = null;
let clicks = 0;
export default {
  setup(host) {
    const frame = () => {
      if (cast === null) return;
      host.screen.frame({ jpeg: host.blob(Buffer.from("${PIXEL}", "base64")), w: 640, h: 480 });
    };
    const pages = () => host.screen.pages([{ id: "s" + slide, title: "Slide " + slide }], "s" + slide);
    host.screen.on("cast", (c) => { cast = c; pages(); frame(); });
    host.screen.on("frame.ack", () => {});
    host.screen.on("input", (e) => { if (e.kind === "click") { clicks += 1; slide += 1; pages(); frame(); } });
    host.tools.handle("next", async () => { slide += 1; pages(); frame(); return { slide }; });
    host.tools.handle("where", async () => ({ slide, clicks }));
    host.tools.handle("ask", async (input, ctx) => ctx.screen.handoff({ reason: input.reason }));
  },
};
`;

const manifest = {
  id: "slides",
  version: "1.0.0",
  api: 1,
  permissions: { sidecar: true, screen: true },
  tools: [
    {
      name: "next",
      description: "Show the next slide.",
      runs_in: "sidecar",
      input: { type: "object", properties: {} },
    },
    {
      name: "where",
      description: "Which slide is shown.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
    {
      name: "ask",
      description: "Ask the person.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
    },
  ],
  run_sections: [{ name: "screen", title: "Slides", builtin: "live_screen" }],
  sidecar: { entry: "sidecar.mjs", sandbox: { none: {} } },
};

describe25("browser a second screen on the same core", () => {
  test25(
    "browser_a_screen_plugin_that_is_not_a_browser_needs_no_change_of_the_core",
    async () => {
      const plugin = join(top, "plugin");
      const base = join(top, "state");
      mkdirSync(plugin, { recursive: true });
      mkdirSync(base, { recursive: true });
      writeFileSync(join(plugin, "kodel-plugin.json"), JSON.stringify(manifest));
      writeFileSync(join(plugin, "sidecar.mjs"), SIDECAR);
      const entry: CatalogEntry = { transport: { kind: "plugin", from: plugin, options: {} } };
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("slides", entry.transport, base);
      const seen: { t: string; [k: string]: unknown }[] = [];
      screenHub.connect({ sink: (p, msg) => p === "slides" && seen.push(msg as never) });
      const c = await connectToolsPlugin({
        id: "slides",
        entry,
        base,
        approved: pluginConfigHash(entry, inspected),
        project: "p",
        sandbox: () => noneSandbox,
        pool: new PluginProcessPool(),
        sidecar: { session: "kx-slides", workspace: top, inRun: false },
      });
      const call = { signal: new AbortController().signal, timeoutMs: 30_000 };
      const data = (r: { content?: unknown[] }) =>
        JSON.parse((r.content?.[0] as { text?: string } | undefined)?.text ?? "null");
      const textOf = (r: { content?: unknown[] }) =>
        (r.content?.[0] as { text?: string } | undefined)?.text ?? "";
      expect(data(await c.callTool("next", {}, call))).toEqual({ slide: 1 });
      // Nobody watches: no frame went anywhere.
      expect(seen.filter((m) => m.t === "frame")).toEqual([]);
      screenHub.fromWindow("slides", "v1", { t: "watch", profile: "full" });
      await new Promise((r) => setTimeout(r, 300));
      expect(seen.some((m) => m.t === "frame")).toBe(true);
      expect(seen.filter((m) => m.t === "pages").at(-1)).toMatchObject({ active: "s1" });
      // The person drives: the plugin's tool that touches the screen is refused by the core, the others pass.
      screenHub.fromWindow("slides", "v1", { t: "take" });
      const refused = await c.callTool("next", {}, call);
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("SCREEN_HELD_BY_PERSON");
      screenHub.fromWindow("slides", "v1", {
        t: "input",
        e: { kind: "click", x: 5, y: 5, button: "left", count: 1 },
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(data(await c.callTool("where", {}, call))).toEqual({ slide: 2, clicks: 1 });
      screenHub.fromWindow("slides", "v1", { t: "give" });
      // Input after the screen went back reaches nothing.
      screenHub.fromWindow("slides", "v1", {
        t: "input",
        e: { kind: "click", x: 5, y: 5, button: "left", count: 1 },
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(data(await c.callTool("where", {}, call))).toEqual({ slide: 2, clicks: 1 });
      // It asks the person for its screen the browser's way.
      expect(textOf(await c.callTool("ask", { reason: "Pick the cover" }, call))).toContain(
        "Pick the cover",
      );
      expect(seen.filter((m) => m.t === "handoff").at(-1)).toEqual({
        t: "handoff",
        reason: "Pick the cover",
      });
      screenHub.fromWindow("slides", "v1", { t: "watch", profile: "off" });
      await stopSidecars();
    },
    60_000,
  );
});
