/**
 * The sidecar of a plugin in the `docker` sandbox (docs/plans/browser_design.md, stage 5): a container of its own,
 * from the plugin's image pinned by its digest, in the network of the agent's container (the agent's dev server on the
 * loopback is its), with the agent's working copy; the agent's processes and environment are not its, and it stops
 * with the session. Real Docker only (`KODEL_REQUIRE_DOCKER=1` makes a skip a failure); the image is `node:22-alpine`
 * by its digest, pulled first.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  DOCKER_SANDBOX_DEFAULTS,
  type ProcessSandbox,
} from "@kodel-ai/pipeline-core";
import {
  bundledPluginsDir,
  connectToolsPlugin,
  inspectToolsPlugin,
  pluginConfigHash,
  stopSidecars,
} from "../src";
import { PluginProcessPool } from "../src/plugins/pool";
import { createDockerSandbox, detectDockerBackend, ownerLabel } from "../src/sandbox";

const TAG = "node:22-alpine";
const digest = (): string | undefined => {
  const r = spawnSync("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", TAG], {
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim() : undefined;
};
const IMAGE = digest();
const settings = { image: TAG, ...DOCKER_SANDBOX_DEFAULTS };
const ready = detectDockerBackend(settings);
const skip = !ready.ok
  ? `docker is not usable here: ${ready.reason}`
  : IMAGE === undefined
    ? `${TAG} is not pulled`
    : undefined;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_DOCKER === "1")
    throw new Error(`sidecar docker tests cannot run: ${skip}`);
  console.log(`sidecar docker tests skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

const SIDECAR = `
import { readdirSync, readFileSync } from "node:fs";
import { get } from "node:http";
export default {
  setup(host) {
    host.tools.handle("look", async () => {
      // Its programs reach the network as a browser does, not through kodel's fetch (the plugin's own is checked).
      const page = await new Promise((done) => {
        get("http://127.0.0.1:47411/", (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => done(b)); })
          .on("error", (e) => done("unreachable: " + e.message));
      });
      const cmdlines = readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).map((p) => {
        try { return readFileSync("/proc/" + p + "/cmdline", "utf8").replaceAll("\\0", " "); } catch { return ""; }
      });
      return {
        page,
        seesAgentServer: cmdlines.some((c) => c.includes("47411")),
        agentSecret: process.env.AGENT_SECRET ?? null,
        workspace: readdirSync(host.place.workspaceDir).includes("README.md"),
      };
    });
  },
};
`;

describe("browser a sidecar in the docker sandbox", () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "scd-")));
  const home = join(top, "home");
  const state = join(home, ".kodel");
  const area = join(home, "code", "repo");
  const plugin = join(top, "plugin");
  let sandbox: ProcessSandbox | undefined;
  let server: ChildProcess | undefined;
  afterAll(async () => {
    server?.kill();
    await stopSidecars().catch(() => undefined);
    await sandbox?.release(area).catch(() => {});
    rmSync(top, { recursive: true, force: true });
  });

  real(
    "browser_docker_sidecar_runs_in_the_agents_network_and_nothing_else_of_it",
    async () => {
      for (const dir of [area, state, plugin]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(area, "README.md"), "the agent's working copy\n");
      writeFileSync(
        join(plugin, "kodel-plugin.json"),
        JSON.stringify({
          id: "acme",
          version: "1.0.0",
          api: 1,
          permissions: { sidecar: true },
          tools: [
            {
              name: "look",
              description: "What the sidecar sees.",
              runs_in: "sidecar",
              screen: false,
              input: { type: "object", properties: {} },
            },
          ],
          sidecar: { entry: "sidecar.mjs", sandbox: { docker: { image: IMAGE } } },
        }),
      );
      writeFileSync(join(plugin, "sidecar.mjs"), SIDECAR);
      sandbox = createDockerSandbox({ stateBase: state, settings, homeDir: home });
      // The agent's dev server, on its container's loopback only, with a secret in its environment.
      const wrapped = sandbox.wrap({
        argv: [
          "node",
          "-e",
          'require("node:http").createServer((q,s)=>s.end("agent dev server")).listen(47411,"127.0.0.1")',
        ],
        cwd: area,
        env: { AGENT_SECRET: "agent-only" },
        area,
      });
      server = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        stdio: "ignore",
      });
      await new Promise((r) => setTimeout(r, 3_000));
      const entry: CatalogEntry = { transport: { kind: "plugin", from: plugin, options: {} } };
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("acme", entry.transport, state);
      const c = await connectToolsPlugin({
        id: "acme",
        entry,
        base: state,
        approved: pluginConfigHash(entry, inspected),
        project: "p",
        sandbox: () => sandbox as ProcessSandbox,
        pool: new PluginProcessPool(),
        sidecar: { session: "kx-dock", workspace: area, inRun: false },
      });
      const r = await c.callTool(
        "look",
        {},
        { signal: new AbortController().signal, timeoutMs: 180_000 },
      );
      const text = (r.content?.[0] as { text?: string } | undefined)?.text ?? "";
      expect(r.isError, text).not.toBe(true);
      const seen = JSON.parse(text);
      expect(seen).toEqual({
        page: "agent dev server",
        seesAgentServer: false,
        agentSecret: null,
        workspace: true,
      });
      // The node's containers: the agent's and the sidecar's, two of them.
      const containers = () =>
        spawnSync("docker", ["ps", "-q", "--filter", `label=kodel.node=${ownerLabel(state)}`], {
          encoding: "utf8",
        })
          .stdout.split("\n")
          .filter((l) => l !== "").length;
      expect(containers()).toBe(2);
      await stopSidecars();
      await new Promise((r) => setTimeout(r, 2_000));
      // The sidecar's stopped with the session; the agent's goes on.
      expect(containers()).toBe(1);
    },
    300_000,
  );
});

/** The browser's image, built from plugins/browser/Dockerfile and pushed where its digest is known (a person's job). */
const BROWSER_IMAGE = process.env.KODEL_TEST_BROWSER_IMAGE;
const browserReal = test.skipIf(skip !== undefined || BROWSER_IMAGE === undefined);

describe("browser the bundled browser in the docker sandbox", () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "scb-")));
  const home = join(top, "home");
  const state = join(home, ".kodel");
  const area = join(home, "code", "repo");
  let sandbox: ProcessSandbox | undefined;
  let server: ChildProcess | undefined;
  afterAll(async () => {
    server?.kill();
    await stopSidecars().catch(() => undefined);
    await sandbox?.release(area).catch(() => {});
    rmSync(top, { recursive: true, force: true });
  });

  browserReal(
    "browser_docker_drives_the_agents_dev_server_from_its_image",
    async () => {
      mkdirSync(area, { recursive: true });
      mkdirSync(state, { recursive: true });
      // A copy of the bundled plugin whose manifest pins the image built here.
      const plugin = join(top, "browser");
      cpSync(join(bundledPluginsDir(), "browser"), plugin, { recursive: true });
      const file = join(plugin, "kodel-plugin.json");
      const m = JSON.parse(readFileSync(file, "utf8"));
      m.sidecar.sandbox.docker = { image: BROWSER_IMAGE };
      writeFileSync(file, JSON.stringify(m));
      sandbox = createDockerSandbox({ stateBase: state, settings, homeDir: home });
      const wrapped = sandbox.wrap({
        argv: [
          "node",
          "-e",
          'require("node:http").createServer((q,s)=>{s.setHeader("content-type","text/html");s.end("<title>Dev</title><h1>Inside the agent container</h1>")}).listen(47412,"127.0.0.1")',
        ],
        cwd: area,
        env: {},
        area,
      });
      server = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        stdio: "ignore",
      });
      await new Promise((r) => setTimeout(r, 3_000));
      const entry: CatalogEntry = { transport: { kind: "plugin", from: plugin, options: {} } };
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("browser", entry.transport, state);
      const c = await connectToolsPlugin({
        id: "browser",
        entry,
        base: state,
        approved: pluginConfigHash(entry, inspected),
        project: "p",
        sandbox: () => sandbox as ProcessSandbox,
        pool: new PluginProcessPool(),
        sidecar: { session: "kx-dockb", workspace: area, inRun: false },
      });
      const call = { signal: new AbortController().signal, timeoutMs: 180_000 };
      const r = await c.callTool("navigate", { url: "http://127.0.0.1:47412/" }, call);
      const text = (r.content ?? []).map((p) => (p as { text?: string }).text ?? "").join("\n");
      expect(r.isError, text).not.toBe(true);
      expect(text).toContain("Inside the agent container");
      await stopSidecars();
    },
    300_000,
  );
});
