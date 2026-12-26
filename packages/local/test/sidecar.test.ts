/**
 * The sidecar of a plugin (docs/plugins.md, "A sidecar"; docs/plans/browser_design.md, stage 1): the tools a plugin
 * runs beside an agent's session, in a process of their own per session, which begins each step of a run clean, serves
 * one step at a time, is started again once in a step and stops with the session. Real Node 25+; skipped without one.
 */
import { afterAll, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry } from "@kodel-ai/pipeline-core";
import {
  connectToolsPlugin,
  endSidecarSteps,
  inspectToolsPlugin,
  pluginConfigHash,
  Sidecar,
  type SidecarSession,
  stopSidecars,
} from "../src";
import { PluginProcessPool } from "../src/plugins/pool";
import { PluginProcess } from "../src/plugins/process";
import { noneSandbox } from "../src/sandbox";
import { describe25, test25 } from "./helpers/node25";

const top = realpathSync(mkdtempSync(join(tmpdir(), "sidecar-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));

const manifest = (sandbox: Record<string, unknown> = { none: {}, disk: {} }) => ({
  id: "acme",
  version: "1.0.0",
  api: 1,
  entry: "plugin.mjs",
  permissions: { sidecar: true },
  tools: [
    {
      name: "own",
      description: "Runs in the plugin's process.",
      input: { type: "object", properties: {} },
    },
    {
      name: "where",
      description: "Says where the sidecar runs.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
    {
      name: "bump",
      description: "Counts within a step.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
    {
      name: "slow",
      description: "Takes its time.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
    {
      name: "big",
      description: "Shows a large file.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
    {
      name: "die",
      description: "Ends its process.",
      runs_in: "sidecar",
      screen: false,
      input: { type: "object", properties: {} },
    },
  ],
  sidecar: { entry: "sidecar.mjs", sandbox },
});

const PLUGIN = `
export default { setup(host) { host.tools.handle("own", async () => ({ pid: process.pid, role: host.role })); } };
`;

// The marks file is named by an option: the sidecar writes what happened to it there.
const SIDECAR = `
import { appendFileSync } from "node:fs";
let count = 0;
export default {
  setup(host) {
    const mark = (line) => appendFileSync(host.place.tmpDir + "/../../marks.txt", line + "\\n");
    host.onStepStart(async (step) => { count = 0; mark("start " + step.step.slug + "@" + step.step.attempt); });
    host.onStepEnd(async (step) => {
      mark("end " + step.step.slug + "@" + step.step.attempt);
      await step.attach({ name: "end.txt", mime: "text/plain", bytes: new TextEncoder().encode("ended " + step.step.slug) }).catch(() => {});
    });
    host.onStop(async () => { mark("stop"); });
    host.tools.handle("where", async (_input, ctx) => ({
      pid: process.pid,
      role: host.role,
      caller: ctx.caller,
      session: host.place.agentSession,
      workspace: host.place.workspaceDir,
      tmp: host.place.tmpDir,
      stop_s: host.limits.stop_s,
    }));
    host.tools.handle("bump", async () => ({ count: ++count }));
    host.tools.handle("die", async () => { process.exit(3); });
    host.tools.handle("big", async (_input, ctx) => ctx.attach({ name: "big.bin", mime: "application/octet-stream", bytes: new Uint8Array(6 * 1024 * 1024).fill(7) }));
    host.tools.handle("slow", async () => { mark("slow begins"); await new Promise((r) => setTimeout(r, 700)); mark("slow ends"); return { ok: true }; });
  },
};
`;

function folder(name: string, sandbox?: Record<string, unknown>) {
  const dir = join(top, name);
  const plugin = join(dir, "plugin");
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "kodel-plugin.json"), JSON.stringify(manifest(sandbox)));
  writeFileSync(join(plugin, "plugin.mjs"), PLUGIN);
  writeFileSync(join(plugin, "sidecar.mjs"), SIDECAR);
  return { dir, plugin, base: join(dir, "state"), work: join(dir, "work") };
}

async function connect(
  name: string,
  o: { session?: SidecarSession; sandbox?: Record<string, unknown> } = {},
) {
  const f = folder(name, o.sandbox);
  const entry: CatalogEntry = { transport: { kind: "plugin", from: f.plugin, options: {} } };
  if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
  const inspected = await inspectToolsPlugin("acme", entry.transport, f.base);
  const pool = new PluginProcessPool();
  const connection = await connectToolsPlugin({
    id: "acme",
    entry,
    base: f.base,
    approved: pluginConfigHash(entry, inspected),
    project: "p",
    sandbox: () => noneSandbox,
    pool,
    ...(o.session === undefined ? {} : { sidecar: o.session }),
  });
  return { ...f, connection, pool };
}

const call = { signal: new AbortController().signal, timeoutMs: 30_000 };
type Answer = { content?: unknown[]; isError?: boolean };
const first = (r: Answer) => (r.content?.[0] as { text?: string } | undefined)?.text;
const textOf = (r: Answer) =>
  r.isError === true ? (first(r) ?? "") : `not an error: ${JSON.stringify(r)}`;
const dataOf = (r: Answer) => JSON.parse(first(r) ?? "null") as Record<string, unknown>;

describe25("the sidecar of a plugin", () => {
  test25(
    "sidecar_tools_run_beside_the_session_in_a_process_of_their_own",
    async () => {
      const c = await connect("own", {
        session: { session: "kx-abc", workspace: join(top, "own", "work"), inRun: false },
      });
      const own = dataOf(await c.connection.callTool("own", {}, call));
      const where = dataOf(await c.connection.callTool("where", {}, call));
      expect(where).toMatchObject({
        role: "sidecar",
        caller: "agent",
        session: "kx-abc",
        workspace: join(top, "own", "work"),
        stop_s: 10,
      });
      expect(where.pid).not.toBe(own.pid);
      expect(own.role).toBe("tools");
      // A key the manifest does not name never reaches the sidecar (a file name Playwright would write to).
      expect(textOf(await c.connection.callTool("where", { filename: "x" }, call))).toMatch(
        /^INVALID_ARGUMENTS: the arguments do not fit where/,
      );
      // The private folder exists while it runs and goes with it.
      expect(existsSync(where.tmp as string)).toBe(true);
      await stopSidecars();
      await c.pool.close();
      expect(
        readFileSync(
          join(c.base, "plugins", "storage", "acme", "p", "sidecar", "marks.txt"),
          "utf8",
        ),
      ).toBe("stop\n");
      expect(existsSync(where.tmp as string)).toBe(false);
    },
    60_000,
  );

  test25(
    "sidecar_is_unavailable_without_a_session_or_outside_the_sandboxes_it_names",
    async () => {
      const none = await connect("nosession");
      // The agent reads why.
      expect(textOf(await none.connection.callTool("where", {}, call))).toMatch(
        /^CONNECTOR_UNAVAILABLE: .*serves no such session/,
      );
      // Its own process is not started for a sidecar's tool, and still serves its own.
      expect(none.pool.size).toBe(0);
      expect(dataOf(await none.connection.callTool("own", {}, call)).role).toBe("tools");
      const diskOnly = await connect("diskonly", {
        sandbox: { disk: {} },
        session: { session: "kx-d", workspace: join(top, "diskonly", "work"), inRun: false },
      });
      expect(textOf(await diskOnly.connection.callTool("where", {}, call))).toMatch(
        /sidecar\.sandbox\.none/,
      );
      await none.pool.close();
      await diskOnly.pool.close();
    },
    60_000,
  );

  test25(
    "sidecar_in_a_run_needs_one_step_being_worked",
    async () => {
      const c = await connect("fork", {
        session: { session: "kw-r1", workspace: join(top, "fork", "work"), inRun: true },
      });
      // The gateway names no step when several are open: the sidecar cannot tell whose call it is.
      expect(textOf(await c.connection.callTool("where", {}, call))).toMatch(
        /^SIDECAR_IN_OTHER_STEP: /,
      );
      await stopSidecars();
      await c.pool.close();
    },
    60_000,
  );
});

/** A sidecar of the folder's plugin, driven by hand: its steps as the gateway names them. */
function sidecarOfFolder(name: string) {
  const f = folder(name);
  const storage = join(f.dir, "storage");
  const sidecar = new Sidecar({
    plugin: "acme",
    session: { session: "kw-r1", workspace: f.work, inRun: true },
    make: () =>
      new PluginProcess({
        plugin: "acme",
        hostScript: new URL("../../cli/src/plugin-host.ts", import.meta.url).pathname,
        root: f.plugin,
        entry: join(f.plugin, "sidecar.mjs"),
        storageDir: join(storage, "s"),
        options: {},
        permissions: { sidecar: true },
        surfaces: ["tools"],
        serve: ["tools"],
        tools: ["where", "bump", "die", "slow", "big"],
        sandbox: noneSandbox,
        role: "sidecar",
        sidecar: {
          session: "kw-r1",
          stateBase: join(f.dir, "state"),
          place: {
            agentSession: "kw-r1",
            workspaceDir: f.work,
            outputDir: join(f.work, ".kodel-sidecar", "acme"),
            installDir: join(storage, "install"),
            proxy: null,
          },
        },
      }),
  });
  const marks = () => readFileSync(join(storage, "marks.txt"), "utf8").trim().split("\n");
  const on = (step: string, attempt = 1) => ({
    ...call,
    run: { id: "r1", step, attempt },
    ctx: { run: { id: "r1", attempt, step: { slug: step } } } as never,
  });
  return { sidecar, marks, on };
}

describe25("a sidecar's steps", () => {
  test25(
    "sidecar_begins_each_step_clean_and_ends_the_one_before",
    async () => {
      const { sidecar, marks, on } = sidecarOfFolder("steps");
      const bump = async (step: string, attempt = 1) =>
        dataOf((await sidecar.call("bump", {}, on(step, attempt))) as never).count;
      expect(await bump("impl")).toBe(1);
      expect(await bump("impl")).toBe(2);
      // Another step, and the same step at its next attempt, each begin clean.
      expect(await bump("verify")).toBe(1);
      expect(await bump("verify", 2)).toBe(1);
      await sidecar.stop();
      expect(marks()).toEqual([
        "start impl@1",
        "end impl@1",
        "start verify@1",
        "end verify@1",
        "start verify@2",
        "end verify@2",
        "stop",
      ]);
      // A stopped sidecar starts nothing again.
      await expect(sidecar.call("bump", {}, on("verify", 2))).rejects.toMatchObject({
        code: "CONNECTOR_UNAVAILABLE",
      });
    },
    60_000,
  );

  test25(
    "sidecar_is_started_again_once_in_a_step",
    async () => {
      const { sidecar, marks, on } = sidecarOfFolder("restart");
      await expect(sidecar.call("die", {}, on("impl"))).rejects.toMatchObject({
        code: "PLUGIN_FAILED",
      });
      // Started again, and the step begins again in the new process.
      expect(dataOf((await sidecar.call("bump", {}, on("impl"))) as never).count).toBe(1);
      await expect(sidecar.call("die", {}, on("impl"))).rejects.toMatchObject({
        code: "PLUGIN_FAILED",
      });
      await expect(sidecar.call("bump", {}, on("impl"))).rejects.toMatchObject({
        code: "CONNECTOR_UNAVAILABLE",
      });
      // The next step has it again.
      expect(dataOf((await sidecar.call("bump", {}, on("verify"))) as never).count).toBe(1);
      await sidecar.stop();
      expect(marks()).toEqual([
        "start impl@1",
        "start impl@1",
        "start verify@1",
        "end verify@1",
        "stop",
      ]);
    },
    60_000,
  );

  test25(
    "sidecar_ends_a_step_only_once_its_calls_are_done",
    async () => {
      const { sidecar, marks, on } = sidecarOfFolder("drain");
      const slow = sidecar.call("slow", {}, on("impl"));
      await new Promise((r) => setTimeout(r, 200));
      await sidecar.call("bump", {}, on("verify"));
      await slow;
      await sidecar.stop();
      expect(marks()).toEqual([
        "start impl@1",
        "slow begins",
        "slow ends",
        "end impl@1",
        "start verify@1",
        "end verify@1",
        "stop",
      ]);
    },
    60_000,
  );

  test25(
    "sidecar_ends_a_handed_in_step_before_its_checks_and_keeps_its_files_with_it",
    async () => {
      const kept: { name: string; text: string; step?: string; attempt?: number }[] = [];
      const c = await connect("handin", {
        session: {
          session: "kw-h",
          workspace: join(top, "handin", "work"),
          inRun: true,
          attach: async (run, file) => {
            kept.push({
              name: file.name,
              text: new TextDecoder().decode(file.bytes),
              ...(run?.step === undefined ? {} : { step: run.step, attempt: run.attempt }),
            });
            return { id: `${file.name}@${kept.length}` };
          },
        },
      });
      const on = { ...call, run: { id: "r1", attempt: 1, step: "impl" } };
      expect(dataOf(await c.connection.callTool("bump", {}, on)).count).toBe(1);
      // Another step is handed in: this one goes on.
      await endSidecarSteps({ run_id: "r1", node_slug: "verify", attempt: 1 });
      expect(kept).toEqual([]);
      await endSidecarSteps({ run_id: "r1", node_slug: "impl", attempt: 1 });
      expect(kept).toEqual([{ name: "end.txt", text: "ended impl", step: "impl", attempt: 1 }]);
      // A call on the step after it was handed in (the hand-in was refused) begins it again, clean.
      expect(dataOf(await c.connection.callTool("bump", {}, on)).count).toBe(1);
      await stopSidecars();
      await c.pool.close();
      expect(kept.map((k) => k.name)).toEqual(["end.txt", "end.txt"]);
    },
    60_000,
  );

  test25(
    "sidecar_attach_is_refused_in_a_session_with_no_run",
    async () => {
      const c = await connect("norun", {
        session: { session: "kx-n", workspace: join(top, "norun", "work"), inRun: false },
      });
      await c.connection.callTool("bump", {}, call);
      await stopSidecars();
      await c.pool.close();
      // The sidecar's attach failed (no run keeps it) and was logged; the stop went on.
      expect(
        readFileSync(
          join(c.base, "plugins", "storage", "acme", "p", "sidecar", "marks.txt"),
          "utf8",
        ),
      ).toBe("stop\n");
    },
    60_000,
  );

  test25(
    "wsbr_a_file_larger_than_a_line_is_shown_by_reference",
    async () => {
      const got: { name: string; size: number; last?: number }[] = [];
      const c = await connect("big", {
        session: {
          session: "kx-b",
          workspace: join(top, "big", "work"),
          inRun: false,
          attach: async (_run, file) => {
            got.push({ name: file.name, size: file.bytes.length, last: file.bytes.at(-1) });
            return { id: file.name };
          },
        },
      });
      // 6 MB is more than one line of the protocol holds: it goes in parts, and the sidecar lives on.
      await c.connection.callTool("big", {}, call);
      expect(got).toEqual([{ name: "big.bin", size: 6 * 1024 * 1024, last: 7 }]);
      expect(dataOf(await c.connection.callTool("bump", {}, call)).count).toBe(1);
      await stopSidecars();
      await c.pool.close();
    },
    60_000,
  );
});
