/**
 * TASK-RDET part 6: an error of the environment thrown by a plugin's check (`ENV_*`) pauses the run for the person as
 * an environment's pause, not as a reviewer that could not judge: the pause names the plugin and the code, the check's
 * record keeps the plugin's words and link for the step's card, and the person's resume runs the check again.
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
    checks: [{ name: "ci", description: "CI is green." }],
    steps: [{ name: "pr", base: "agent" }],
  }),
);

let signedIn = false;
let asked = 0;
const steps: PluginSteps = {
  manifests: [manifest],
  manifest: (id) => (id === "hub" ? manifest : undefined),
  async call(_p, method) {
    if (method === "steps.prompt") return { value: "Open it." };
    if (method === "steps.checks") return { value: [{ kind: "hub.ci" }] };
    if (method === "steps.onFail") return { none: true };
    if (method === "checks.run") {
      asked += 1;
      if (signedIn) return { passed: true };
      throw Object.assign(new Error("The GitHub sign-in expired; connect GitHub again"), {
        code: "ENV_AUTH_EXPIRED",
        details: { link: "https://github.com/settings/connections" },
      });
    }
    throw new Error(method);
  },
  runSandbox: () => ({}) as ProcessSandbox,
};

let dir: string;
let state: string;
beforeEach(async () => {
  signedIn = false;
  asked = 0;
  dir = await realpath(await mkdtemp(join(tmpdir(), "rdet-check-env-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "rdet-check-env-state-")));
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

describe("rdet an error of the environment from a plugin's check", () => {
  test("rdet_check_env_error_pauses_for_the_environment_and_a_resume_runs_the_check_again", async () => {
    const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, pluginSteps: steps });
    const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
    const run = (await host().open(first.runId)) as LocalRun;
    await run.nextStep({});
    await run.completeStep("pr", 1, "opened the pull request");
    await run.settle();

    // An environment's pause, naming the plugin and the code; never "the reviewer could not judge".
    const held = await run.state();
    expect(held.status).toBe("paused");
    expect(held.pauses).toMatchObject([
      { reason: "environment", node: "pr", env: { code: "ENV_AUTH_EXPIRED", plugin: "hub" } },
    ]);
    const [pause] = held.pauses;
    if (pause === undefined) throw new Error("no pause");
    const waiting = await run.nextStep({});
    const prompt = "waiting" in waiting ? waiting.waiting.prompt : "";
    expect(prompt).toContain("the plugin hub needs you to fix its environment (ENV_AUTH_EXPIRED)");
    expect(prompt).not.toContain("reviewer");
    expect(prompt).not.toContain("```");
    // No check failed: nothing to override; Resume (or a skip) is the person's way on.
    expect(overrideTargetOf(pause, held, { nodes: [] } as never)).toBeUndefined();
    expect(skipTargetOf(pause)).toBe("pr");

    // The check's record keeps the plugin's words and link for the step's card; the pause carries them too.
    const journal = await run.journal();
    const finished = journal.find((r) => r.event === "check_finished" && r.node === "pr");
    expect(finished?.env).toMatchObject({
      code: "ENV_AUTH_EXPIRED",
      plugin: "hub",
      message: "The GitHub sign-in expired; connect GitHub again",
      link: "https://github.com/settings/connections",
    });
    expect(journal.filter((r) => r.event === "run_paused")).toMatchObject([
      { reason: "environment", node: "pr", env: { code: "ENV_AUTH_EXPIRED" } },
    ]);
    expect(journal.some((r) => r.event === "check_round")).toBe(false);

    // The person signs in again and resumes: the check runs again on the same attempt and closes the step.
    signedIn = true;
    const before = asked;
    expect((await run.resume(undefined, { via: "local" })).ok).toBe(true);
    await run.settle();
    const after = await run.state();
    expect(asked).toBe(before + 1);
    expect(after.pauses).toEqual([]);
    expect(after.nodes.pr?.status).toBe("passed");
    expect(after.nodes.pr?.attempt).toBe(1);
    expect(after.active.map((v) => v.node)).toEqual(["after"]);
    await run.settle().catch(() => undefined);
  }, 30_000);
});
