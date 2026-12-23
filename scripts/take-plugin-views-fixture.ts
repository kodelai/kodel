// The run of `fixtures/formats/v3-plugin-views/` (TASK-RDET part 4): a plugin's step whose calls set a status and facts,
// a tool's row, a check's verdict for the person. Drives `LocalPipelineHost` with nothing replaced but the plugin's
// process (its answers are played here, as `papi7-steps-host.test.ts` plays them) and the agent.
//
//   bun scripts/take-plugin-views-fixture.ts            # prints the run's directory
//   node scripts/take-format-fixture.mjs v3-plugin-views <that directory>
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "../packages/local/src";
import type { PluginStepCall, PluginSteps } from "../packages/local/src/plugins/steps";
import type { ProcessSandbox } from "../packages/pipeline-core/src";
import { parseManifest } from "../packages/pipeline-core/src/plugins";

const manifest = parseManifest(
  JSON.stringify({
    id: "hub",
    version: "1.0.0",
    api: 1,
    entry: "plugin.mjs",
    permissions: { links: [{ host: "github.com", any_path: true }] },
    tools: [
      {
        name: "pr_open",
        explicit: true,
        description: "Open it.",
        input: { type: "object", properties: {} },
      },
    ],
    checks: [{ name: "ci_green", description: "CI is green." }],
    steps: [{ name: "pr", base: "agent" }],
  }),
);

const PIPELINE = [
  "name: demo",
  "nodes:",
  "  - slug: pr",
  "    kind: hub.pr",
  "    max_rounds: 3",
  "",
].join("\n");
const link = (n: number) => ({
  k: "link" as const,
  href: `https://github.com/acme/app/pull/${n}`,
  c: [`#${n}`],
});
let green = false;
const steps: PluginSteps = {
  manifests: [manifest],
  manifest: (id) => (id === "hub" ? manifest : undefined),
  async call(_plugin: string, method: string, _params: Record<string, unknown>, o: PluginStepCall) {
    if (method === "steps.prompt") return { value: "Open the pull request, then complete." };
    if (method === "steps.checks") return { value: [{ kind: "hub.ci_green" }] };
    if (method === "steps.onFail") return { none: true };
    if (method === "checks.run") {
      o.onNotice?.({ kind: "facts", key: "ci", value: { done: green ? 3 : 2, total: 3 } });
      o.onNotice?.({
        kind: "status",
        of: "step",
        text: {
          v: 1,
          nodes: [
            link(7),
            " · CI ",
            { k: "badge", tone: green ? "ok" : "bad", c: [green ? "green" : "1 failed"] },
          ],
        },
      });
      return green
        ? {
            passed: true,
            summary: { v: 1, nodes: ["3 checks passed"] },
            facts: { ci: { done: 3, total: 3 } },
          }
        : {
            passed: false,
            reason: "CI failed: lint. Read the logs with ci_logs.",
            summary: { v: 1, nodes: ["1 failed: ", { k: "code", c: ["lint"] }] },
            facts: { ci: { done: 2, total: 3, failed: ["lint"] } },
          };
    }
    throw new Error(method);
  },
  runSandbox: () => ({}) as ProcessSandbox,
};

// Nothing of the session that runs the script goes into the fixture: no agent's session id, no state base of a person.
for (const name of Object.keys(process.env))
  if (name.startsWith("CLAUDE")) delete process.env[name];
const dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-plugin-views-")));
process.env.KODEL_STATE_DIR = await realpath(
  await mkdtemp(join(tmpdir(), "kodel-plugin-views-state-")),
);
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
git("init", "-q");
git("config", "user.email", "fixture@example.com");
git("config", "user.name", "Kodel Fixture");
await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), PIPELINE);

await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
git("add", "-A");
git("commit", "-q", "-m", "initial");

const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, pluginSteps: steps });
const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
const run = (await host().open(first.runId)) as LocalRun;
await run.nextStep({});
// The agent's tool on the step: its row in the feed, the facts and the status it set.
await run.notePluginToolCall({
  node: "pr",
  attempt: 1,
  plugin: "hub",
  tool: "pr_open",
  ok: true,
  durationMs: 812,
  effects: { methods: ["POST"], wrote: false, pushed: true },
  result: { number: 7 },
  display: {
    tree: { v: 1, nodes: ["Opened ", link(7), " into ", { k: "code", c: ["main"] }] },
    text: "Opened #7 into main",
    icon: "git-pull-request",
  },
});
await run.notePluginEvent({
  type: "plugin_facts",
  node: "pr",
  attempt: 1,
  plugin: "hub",
  set: { pr: { number: 7, state: "open" } },
  from: "tool",
  call: "pr_open",
});
await run.notePluginEvent({
  type: "plugin_status",
  node: "pr",
  attempt: 1,
  plugin: "hub",
  of: "step",
  status: {
    tree: { v: 1, nodes: [link(7), " into ", { k: "code", c: ["main"] }] },
    text: "#7 into main",
  },
});
// The same facts again change nothing; the run's status is the owner's.
await run.notePluginEvent({
  type: "plugin_facts",
  node: "pr",
  attempt: 1,
  plugin: "hub",
  set: { pr: { number: 7, state: "open" } },
  from: "tool",
  call: "pr_open",
});
await new Promise((r) => setTimeout(r, 5_100));
await run.notePluginEvent({
  type: "plugin_status",
  node: "pr",
  attempt: 1,
  plugin: "hub",
  of: "run",
  status: { text: "PR #7 open" },
});
await run.completeStep("pr", 1, "opened");
await run.settle();
await new Promise((r) => setTimeout(r, 5_100));
await run.nextStep({});
green = true;
await run.completeStep("pr", 2, "fixed lint");
await run.settle();
await new Promise((r) => setTimeout(r, 5_200));
console.log(join(dir, ".kodel", "runs", run.runId));
