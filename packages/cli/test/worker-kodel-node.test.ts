/**
 * The Node of the plugins reaches the worker's server: an agent's environment has no `KODEL_*`, so the server a
 * worker's engine starts gets the node's `KODEL_NODE` through `--mcp-config`, as it gets `KODEL_STATE_DIR`. Without it
 * the server ran the plugin of a step (a `github.pr`) on `node` of `PATH`, an older Node, and refused the step.
 */
import { describe, expect, test } from "bun:test";
import type { UnattendedEngines } from "@kodel-ai/local";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import { type Exec, workerMcpConfig } from "../src/claude-worker";
import { createSessionWorkerLauncher } from "../src/worker-launcher-session";

const RUN = "r_0mwwhh8jl_8hsz";
const NODE = "/opt/node-v26.15.0-linux-x64/bin/node";

const serverEnv = (config: string): unknown => JSON.parse(config).mcpServers.kodel.env;

function launcher(adapter: ScriptedSessionAdapter, environment: Record<string, string>) {
  const exec: Exec = async (file) =>
    file === "claude"
      ? { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 }
      : { stdout: "[]", stderr: "", code: 0 };
  return createSessionWorkerLauncher({
    adapter,
    self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
    root: "/proj",
    stateBase: "/home/u/.kodel",
    environment: { PATH: "/usr/bin:/bin", HOME: "/home/u", ...environment },
    rules: [],
    servedTools: ["pipeline_next_step", "pipeline_complete_step"],
    which: async (name) => (name === "claude" ? "/usr/bin/claude" : undefined),
    exec,
    platform: "darwin",
    clock: () => 1_000,
    uuid: () => "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c",
    engines: async (): Promise<UnattendedEngines> => ({
      ok: true,
      engines: { claude: { worker: "sdk" } },
    }),
    ptyProbe: () => ({ ok: true }),
  });
}

describe("the worker's server gets the node's KODEL_NODE", () => {
  test("kodel_node_worker_mcp_config_carries_it_beside_the_state_base", () => {
    const base = { exec: "node", args: ["kodel.js"], root: "/p" };
    expect(serverEnv(workerMcpConfig({ ...base, node: NODE }))).toEqual({ KODEL_NODE: NODE });
    expect(serverEnv(workerMcpConfig({ ...base, stateDir: "/s", node: NODE }))).toEqual({
      KODEL_STATE_DIR: "/s",
      KODEL_NODE: NODE,
    });
    expect(serverEnv(workerMcpConfig(base))).toBeUndefined();
  });

  test("kodel_node_sdk_agent_of_a_run_serves_its_server_with_it", async () => {
    const adapter = new ScriptedSessionAdapter();
    await launcher(adapter, { KODEL_NODE: NODE, KODEL_STATE_DIR: "/home/u/state" }).start({
      runId: RUN,
      workdir: "/proj/.kodel/worktrees/x",
      title: "Add a flag",
    });
    const spec = adapter.specs[0];
    expect(spec?.mode).toBe("sdk");
    expect(spec?.sdk?.mcp?.env).toMatchObject({
      KODEL_NODE: NODE,
      KODEL_STATE_DIR: "/home/u/state",
    });
    // The agent's own environment stays without kodel's variables.
    expect(Object.keys(spec?.env ?? {}).filter((k) => k === "KODEL_NODE")).toEqual([]);
  });

  test("kodel_node_unset_or_empty_adds_nothing", async () => {
    const adapter = new ScriptedSessionAdapter();
    await launcher(adapter, { KODEL_NODE: "" }).start({
      runId: RUN,
      workdir: "/proj/.kodel/worktrees/x",
      title: "Add a flag",
    });
    expect(adapter.specs[0]?.sdk?.mcp?.env ?? {}).not.toHaveProperty("KODEL_NODE");
  });
});
