/**
 * The reports of an agent step on the local host (PSCR-B): only a recommendation. A step that keeps none of its
 * reports still passes on its checks.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost, localRegistry } from "../src";

let tmp: string;
let dir: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-step-reports-")));
  dir = join(tmp, "repo");
  await mkdir(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const SOURCE = [
  "name: reports",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: write the plan",
  "    reports:",
  '      - { name: plan.md, format: "# <title>\\n## TL;DR\\n" }',
  "  - { slug: approval, kind: human, prompt: fine? }",
  "edges:",
  "  - { from: plan, to: approval }",
  "  - { from: approval, to: plan, when: rejected }",
  "",
].join("\n");

describe("pscr_b reports on the local host", () => {
  test("pscr_b_reports_do_not_hold_the_step", async () => {
    const spec = parsePipeline(SOURCE, { registry: localRegistry() });
    const host = new LocalHost(spec, {
      root: dir,
      heartbeatMs: 0,
      integrityDir: join(tmp, "integrity"),
      source: SOURCE,
    });
    const { run } = await host.start("t");
    const done = await run.completeStep("plan", 1);
    if (!done.ok) throw done.error;
    await run.settle();
    expect((await run.state()).nodes.plan?.status).toBe("passed");
    expect(await run.listAttachments({ name: "plan.md" })).toEqual([]);
  });
});
