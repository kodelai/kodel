/**
 * TASK-RDET part 6: an error of the environment from a tool of the plugin that owns the step pauses the run (the
 * agent's next call waits); from another plugin it never does; the person's resume goes on with no attempt spent.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideTargetOf, type ProcessSandbox, skipTargetOf } from "@kodel-ai/pipeline-core";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { LocalPipelineHost, type LocalRun } from "../src";
import type { PluginSteps } from "../src/plugins/steps";

const manifest = parseManifest(
  JSON.stringify({
    id: "hub",
    version: "1.0.0",
    api: 1,
    entry: "plugin.mjs",
    checks: [{ name: "ok", description: "Fine." }],
    steps: [{ name: "pr", base: "agent" }],
  }),
);
const steps: PluginSteps = {
  manifests: [manifest],
  manifest: (id) => (id === "hub" ? manifest : undefined),
  async call(_p, method) {
    if (method === "steps.prompt") return { value: "Open it." };
    if (method === "steps.checks") return { value: [{ kind: "hub.ok" }] };
    if (method === "steps.onFail") return { none: true };
    if (method === "checks.run") return { passed: true };
    throw new Error(method);
  },
  runSandbox: () => ({}) as ProcessSandbox,
};

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "rdet-env-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "rdet-env-state-")));
  process.env.KODEL_STATE_DIR = state;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(
    join(dir, ".kodel", "pipelines", "demo.yaml"),
    "name: demo\nnodes:\n  - slug: pr\n    kind: hub.pr\n  - { slug: after, kind: agent, prompt: go on }\nedges:\n  - { from: pr, to: after }\n",
  );
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(async () => {
  delete process.env.KODEL_STATE_DIR;
  for (const d of [dir, state]) await rm(d, { recursive: true, force: true });
});

const env = { code: "ENV_AUTH_EXPIRED", plugin: "hub", message: "GitHub sign-in expired." };

describe("rdet a pause of the environment", () => {
  test("rdet_env_code_from_the_owners_tool_pauses_and_a_resume_goes_on", async () => {
    const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, pluginSteps: steps });
    const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
    const run = (await host().open(first.runId)) as LocalRun;
    await run.nextStep({});
    // Another plugin's tool on the step: nothing.
    await run
      .notePluginEvent({
        type: "plugin_env_pause",
        node: "pr",
        attempt: 1,
        plugin: "other",
        env: { ...env, plugin: "other" },
      })
      .catch(() => undefined);
    expect((await run.state()).pauses).toEqual([]);
    await run.notePluginEvent({
      type: "plugin_env_pause",
      node: "pr",
      attempt: 1,
      plugin: "hub",
      env,
    });
    expect((await run.state()).pauses).toMatchObject([{ reason: "environment", node: "pr" }]);
    const waiting = await run.nextStep({});
    expect("node" in waiting).toBe(false);
    expect((await run.resume(undefined, { via: "local" })).ok).toBe(true);
    const back = await run.nextStep({});
    expect("node" in back ? back.node.slug : undefined).toBe("pr");
    expect("node" in back ? back.node.attempt : undefined).toBe(1);
    await run.settle().catch(() => undefined);
  }, 30_000);

  test("rdet_a_stale_repeated_or_malformed_env_pause_is_not_kept", async () => {
    const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, pluginSteps: steps });
    const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
    const run = (await host().open(first.runId)) as LocalRun;
    await run.nextStep({});
    const note = (over: Record<string, unknown>) =>
      run
        .notePluginEvent({
          type: "plugin_env_pause",
          node: "pr",
          attempt: 1,
          plugin: "hub",
          env,
          ...over,
        } as never)
        .catch(() => undefined);
    // An attempt that is not the step's, a step that is not open, a plugin that only shares a prefix.
    await note({ attempt: 2 });
    await note({ node: "nope" });
    await note({ plugin: "hu" });
    // A code that is not an environment's, a plugin that is no id: no pause.
    for (const code of [
      "AUTH_EXPIRED",
      "ENV_",
      "env_auth_expired",
      "PLUGIN_FAILED",
      `ENV_${"A".repeat(33)}`,
    ])
      await note({ env: { ...env, code } });
    await note({ env: { ...env, plugin: "Hub!" } });
    expect((await run.state()).pauses).toEqual([]);
    // The owner's pause, then the same again: kept once.
    await note({
      env: {
        ...env,
        message: "m".repeat(5_000),
        link: "http://github.com/login",
        retry_at: "2026-12-23T10:00:00Z",
      },
    });
    await note({});
    expect((await run.state()).pauses).toHaveLength(1);
    const paused = (await run.journal()).filter((r) => r.event === "run_paused");
    expect(paused).toHaveLength(1);
    const kept = paused[0]?.env as Record<string, unknown>;
    expect(kept).toMatchObject({
      code: "ENV_AUTH_EXPIRED",
      plugin: "hub",
      retry_at: "2026-12-23T10:00:00Z",
    });
    // Only an https link is kept, and the message is bounded.
    expect(kept.link).toBeUndefined();
    expect(String(kept.message).length).toBeLessThan(5_000);
    await run.settle().catch(() => undefined);
  }, 30_000);

  test("rdet_after_a_resume_the_owner_pauses_again_and_a_skip_lifts_an_env_pause", async () => {
    const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, pluginSteps: steps });
    const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
    const run = (await host().open(first.runId)) as LocalRun;
    await run.nextStep({});
    const pause = () =>
      run.notePluginEvent({ type: "plugin_env_pause", node: "pr", attempt: 1, plugin: "hub", env });
    await pause();
    expect((await run.resume(undefined, { via: "local" })).ok).toBe(true);
    expect((await run.state()).pauses).toEqual([]);
    await pause();
    const state = await run.state();
    const [held] = state.pauses;
    expect(held).toMatchObject({ reason: "environment", node: "pr" });
    if (held === undefined) throw new Error("no pause");
    // No check failed: nothing to override; the step itself may be skipped.
    expect(overrideTargetOf(held, state, { nodes: [] } as never)).toBeUndefined();
    expect(skipTargetOf(held)).toBe("pr");
    const skipped = await run.skip("pr", "GitHub is down today", { via: "local" });
    expect(skipped.ok ? "ok" : skipped.error.message).toBe("ok");
    const after = await run.state();
    expect(after.pauses).toEqual([]);
    expect(after.active.map((v) => v.node)).toEqual(["after"]);
    await run.settle().catch(() => undefined);
  }, 30_000);
});
