/**
 * G-01: a template that ends at an open pull request, first where the repository is on GitHub, and a start that says
 * GitHub is not connected before a run is made. The code host is a fake: nothing reaches GitHub.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalHost,
  LocalPipelineHost,
  localRegistry,
  pinOrigin,
  projectHome,
  type RunHostOp,
  writeGitHubCredential,
} from "@kodel-ai/local";
import { type KodelError, parsePipeline } from "@kodel-ai/pipeline-core";
import { githubFixedHere, needsLink, needsShort } from "../../ui/src/connector-needs";
import { TEMPLATES, templatesFor } from "../../ui/src/pipelines-model";

const template = TEMPLATES.find((t) => t.github === true);
const yaml = template?.yaml ?? "";

let dir: string;
let state: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-g01-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-g01-state-")));
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
});
afterEach(async () => {
  for (const d of [dir, state]) await rm(d, { recursive: true, force: true });
});

describe("G-01: the template", () => {
  test("g01_it_is_offered_first_only_where_the_repository_is_on_github", () => {
    expect(templatesFor(true).map((t) => t.name)).toEqual([
      "pull-request",
      "feature",
      "hotfix",
      "review-only",
    ]);
    expect(templatesFor(false)[0]?.name).toBe("feature");
    expect(template?.ends).toBe("Ends with a pull request");
    expect(TEMPLATES.filter((t) => t.ends === "").length).toBe(0);
  });

  test("g01_a_run_of_it_ends_at_an_open_pull_request_and_merges_nothing", async () => {
    const spec = parsePipeline(yaml.replace('"npm test"', '"true"'), { registry: localRegistry() });
    const ops: string[] = [];
    const runHostOp: RunHostOp = async (effect) => {
      ops.push(effect.op);
      const head_sha = git("rev-parse", "HEAD");
      return effect.op === "pr"
        ? {
            outcome: "passed",
            result: { number: 7, url: "https://github.com/a/b/pull/7", head_sha, draft: true },
          }
        : { outcome: "no_ci", result: { head_sha, checks: [], reruns: 0 } };
    };
    const host = new LocalHost(spec, {
      root: dir,
      heartbeatMs: 0,
      runHostOp,
      engine: { registry: localRegistry() },
    });
    const { run } = await host.start("fix it");
    const plan = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    await run.writeAttachment({ node: "plan", attempt: 1, name: "plan.md", content: plan });
    await run.completeStep("plan", 1);
    await run.settle();
    await run.decideHuman({ node: "plan-approval", attempt: 1 }, "approved");
    await run.completeStep("impl", 1);
    await run.settle();
    await run.reportResult("review", 1, { completeness: "complete", rows: [] });
    await run.completeStep("review", 1);
    await run.settle();
    // The person's last look comes after the pull request and its checks.
    expect((await run.state()).active.map((v) => v.node)).toEqual(["final-approval"]);
    await run.decideHuman({ node: "final-approval", attempt: 1 }, "approved");
    await run.settle();
    expect((await run.state()).status).toBe("completed");
    expect(ops).toEqual(["pr", "ci"]);
  });
});

describe("G-01: a start without GitHub", () => {
  const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
  const start = () =>
    new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env() })
      .start({ pipeline: "pull-request", task: "t", restart: false })
      .then(
        () => undefined,
        (e: KodelError) => e,
      );
  const project = async (origin: string) => {
    git("remote", "add", "origin", origin);
    // As `project add` records it.
    await pinOrigin(dir, (await projectHome(dir, env())).folder);
    await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
    await writeFile(
      join(dir, ".kodel", "config.yaml"),
      "worktree:\n  mode: off\nhistory:\n  changes:\n    enabled: false\n",
    );
    await writeFile(join(dir, ".kodel", "pipelines", "pull-request.yaml"), yaml);
  };

  test("g01_a_start_is_refused_until_the_node_is_signed_in", async () => {
    await project("https://github.com/acme/locin-cli.git");
    const refused = await start();
    expect(refused?.code).toBe("CONNECTOR_UNAVAILABLE");
    const needs = [{ name: "github", status: "needs_auth" }];
    expect(refused?.details).toEqual({ connectors: needs });
    // In the window's words, with the way to the sign-in.
    expect(needsShort(needs)).toBe("GitHub is not connected");
    expect(needsLink(needs, "p")).toEqual({ href: "#/node/github", label: "Connect GitHub" });
    // Mended on the sheet; what a sign-in does not mend keeps its own words and way.
    expect(githubFixedHere(needs)).toBe(true);
    expect(githubFixedHere([{ name: "github", status: "plugin_off" }])).toBe(true);
    expect(githubFixedHere([{ name: "github", status: "not_granted" }])).toBe(false);

    const sign = { token: "t", login: "gleb", scope: "repo", set_by: "local", set_at: 1 };
    await writeGitHubCredential(state, { ...sign, refused_at: 2, refused: "token" });
    expect((await start())?.code).toBe("CONNECTOR_UNAVAILABLE");
    await writeGitHubCredential(state, sign);
    expect(await start()).toBeUndefined();
  });

  test("g01_a_repository_elsewhere_is_not_asked_for_github", async () => {
    await project("https://git.example.com/acme/locin-cli.git");
    expect(await start()).toBeUndefined();
  });
});
