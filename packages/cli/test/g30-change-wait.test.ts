/**
 * G-30: the holder of an sdk agent (`kodel wait --json`) hears of a decision about a change of the pipeline that waited
 * beside an open step, so that it wakes the agent at once.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import { runCli } from "../src/cli";

let dir: string;
const PIPELINE = [
  "name: p",
  "nodes:",
  "  - { slug: impl, kind: agent, prompt: do it }",
  "  - { slug: gate, kind: human, prompt: fine? }",
  "edges:",
  "  - { from: impl, to: gate }",
  "  - { from: gate, to: impl, when: rejected }",
  "",
].join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-g30-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "p.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("g30_the_holder_wakes_on_a_decision_about_a_change_beside_the_open_step", async () => {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const run = (await host.start({ pipeline: "p", task: "t", restart: false })).run as LocalRun;
  const proposed = await run.proposeChange({
    yaml: PIPELINE.replace("do it }", "do it, push: true }"),
    summary: "push",
  });
  expect(proposed.ok).toBe(true);
  let watching: () => void = () => {};
  const watched = new Promise<void>((resolve) => {
    watching = resolve;
  });
  let out = "";
  const waited = runCli(["wait", run.runId, "--json", "--timeout", "20"], {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    interactive: false,
    environment: {},
    pollMs: 10,
    onWatching: () => watching(),
    select: async () => [],
    confirm: async () => true,
  });
  await Promise.race([watched, waited]);
  expect(out).toBe("");
  expect(await run.discardProposal()).toBe(true);
  expect(await waited).toBe(0);
  // The holder tells its agent only of a decision it is given: the drop has to be one.
  expect(JSON.parse(out).last_decision.what).toBe("change dropped");
});

test("g30_a_change_of_the_file_a_person_drops_gives_the_step_back_too", async () => {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const run = (await host.start({ pipeline: "p", task: "t", restart: false })).run as LocalRun;
  const file = join(dir, ".kodel", "pipelines", "p.yaml");
  await writeFile(file, PIPELINE.replace("do it }", "do it, push: true }"));
  const found = await run.pendingChange(await run.state(), "file");
  if (found === undefined) throw new Error("the change is seen");
  const done = await run.decideChange({ action: "discard", source: "file", hash: found.hash });
  expect(done.ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe(PIPELINE);
  expect((await run.state()).active[0]?.changes_decided).toBe(1);
  // Written back with nothing to drop, it decides nothing.
  await run.restoreFile();
  expect((await run.state()).active[0]?.changes_decided).toBe(1);
});
