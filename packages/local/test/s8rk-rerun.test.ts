import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHistory,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
} from "@kodel-ai/pipeline-core";
import { LocalHost, type LocalRun } from "../src";

// git is slow to start on some systems, and these tests start it many times
setDefaultTimeout(60_000);

// TASK-S8RK, step 3: results run again at a gate, on the files as they are now, by the host that runs the run. The
// pipeline is like `dev.yaml` where it matters: an agent step with a `diff` and a `command` check, then the command
// steps `verify` and `build`, then the gate.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const TREE = /^[0-9a-f]{40}$/;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-rerun-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(dir, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
const started: LocalRun[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((run) => run.settle().catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

const DEV_LIKE = parsePipeline(
  yaml([
    "name: s8rk-rerun",
    "nodes:",
    "  - slug: impl",
    "    kind: agent",
    "    prompt: write it",
    "    checks:",
    "      - { kind: diff, since: run, paths: ['*.txt'] }",
    "      - { kind: command, command: 'test -f work.txt' }",
    "  - { slug: verify, kind: command, command: 'test -f work.txt' }",
    "  - { slug: build, kind: command, command: 'test ! -f broken.txt' }",
    "  - { slug: final-approval, kind: human, prompt: ok? }",
    "edges:",
    "  - { from: impl, to: verify }",
    "  - { from: verify, to: build }",
    "  - { from: verify, to: impl, when: failed }",
    "  - { from: build, to: final-approval }",
    "  - { from: build, to: impl, when: failed }",
    "  - { from: final-approval, to: impl, when: rejected }",
  ]),
);

async function atGate(spec: PipelineSpec = DEV_LIKE) {
  const host = new LocalHost(spec, { root: dir, heartbeatMs: 0 });
  const { run } = await host.start("t", {
    history: {
      ...defaultHistory(),
      changes: { enabled: true, exclude: [], max_kb: 512 },
      output: { enabled: true, max_kb: 64 },
    },
  });
  started.push(run);
  await writeFile(join(dir, "work.txt"), "work\n");
  expect((await run.completeStep("impl", 1)).ok).toBe(true);
  await run.waitForRest(30_000);
  expect((await run.state()).active.map((v) => v.node)).toEqual(["final-approval"]);
  return { host, run };
}

const records = async (host: LocalHost, run: LocalRun, event: string) =>
  (await host.store.readJournal(run.runId)).filter((r: JournalRecord) => r.event === event);

describe("s8rk a re-run at a gate, on the host", () => {
  test("s8rk_rerun_at_gate_keeps_route_on_the_host", async () => {
    const { host, run } = await atGate();
    await writeFile(join(dir, "work.txt"), "edited at the gate\n");
    const before = await run.freshness();
    expect(before.state).toBe("outdated");
    const checks = (await records(host, run, "check_finished")).length;
    const decided = await run.rerun({
      items: [
        { node: "impl", check_id: "impl/diff#1" },
        { node: "impl", check_id: "impl/command#1" },
      ],
      source: { via: "local" },
    });
    expect(decided).toMatchObject({ ok: true, gate: "final-approval" });
    await run.waitForRest(30_000, "final-approval");
    const results = await records(host, run, "rerun_finished");
    expect(results.map((r) => [r.node, r.check_id, r.passed])).toEqual([
      ["impl", "impl/diff#1", true],
      ["impl", "impl/command#1", true],
    ]);
    // The command check ran on the files as they are now, not on the step's hand-in.
    const now = await run.currentTree();
    expect(now.kind).toBe("tree");
    expect(results[1]?.tree).toMatch(TREE);
    expect(results[1]?.tree).toBe(now.kind === "tree" ? now.tree : "");
    expect(results[1]?.tree_after).toBe(results[1]?.tree);
    // Not checks of the attempt, and the run still waits at its gate.
    expect((await records(host, run, "check_finished")).length).toBe(checks);
    expect((await run.state()).active.map((v) => [v.node, v.phase])).toEqual([
      ["final-approval", "human"],
    ]);
    // What ran again is fresh; the command steps were not asked for and stay outdated.
    const after = await run.freshness();
    expect(after.state).toBe("outdated");
    expect(after.state !== "no_repo" && after.outdated.map((r) => r.node)).toEqual([
      "verify",
      "build",
    ]);
  });

  test("s8rk_rerun_command_node_at_gate_on_the_host", async () => {
    const { host, run } = await atGate();
    await writeFile(join(dir, "broken.txt"), "an edit that breaks the build\n");
    const decided = await run.rerun({ items: [{ node: "verify" }, { node: "build" }] });
    expect(decided.ok).toBe(true);
    await run.waitForRest(30_000, "final-approval");
    const results = await records(host, run, "rerun_finished");
    expect(results.map((r) => [r.node, r.passed, r.exit])).toEqual([
      ["verify", true, 0],
      ["build", false, 1],
    ]);
    // The failure keeps its output apart from the step's own.
    const output = results[1]?.output as { ref: string } | undefined;
    expect(output?.ref).toMatch(/^artifacts\/build-1-command-g\d+r1i1\.txt$/);
    expect(await readFile(join(host.store.runDir(run.runId), output?.ref ?? ""), "utf8")).toBe("");
    // A failed re-run is listed; the passing one is fresh.
    const found = await run.freshness();
    expect(found.state !== "no_repo" && found.outdated.map((r) => [r.node, r.failed])).toEqual([
      ["impl", undefined],
      ["impl", undefined],
      ["build", true],
    ]);
    // The gate is decided as before.
    expect(
      (await run.decideHuman({ node: "final-approval", attempt: 1 }, "rejected", "fix the build"))
        .ok,
    ).toBe(true);
  });

  test("s8rk_gate_waits_for_rerun_on_the_host", async () => {
    const slow = parsePipeline(
      yaml([
        "name: s8rk-slow",
        "nodes:",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: write it",
        "  - { slug: wait, kind: command, command: 'test ! -f slow.txt || sleep 2' }",
        "  - { slug: final-approval, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: impl, to: wait }",
        "  - { from: wait, to: final-approval }",
        "  - { from: wait, to: impl, when: failed }",
        "  - { from: final-approval, to: impl, when: rejected }",
      ]),
    );
    const { host, run } = await atGate(slow);
    await writeFile(join(dir, "slow.txt"), "slow now\n");
    expect((await run.rerun({ items: [{ node: "wait" }] })).ok).toBe(true);
    const refused = await run.decideHuman({ node: "final-approval", attempt: 1 }, "approved");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("GATE_RERUN_RUNNING");
    await run.waitForRest(30_000, "final-approval");
    expect((await records(host, run, "rerun_finished")).map((r) => r.passed)).toEqual([true]);
    expect((await run.decideHuman({ node: "final-approval", attempt: 1 }, "approved")).ok).toBe(
      true,
    );
  });

  test("s8rk_interrupted_rerun_does_not_hold_the_gate", async () => {
    const slow = parsePipeline(
      yaml([
        "name: s8rk-stuck",
        "nodes:",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: write it",
        "  - { slug: wait, kind: command, command: 'test ! -f slow.txt || sleep 30' }",
        "  - { slug: final-approval, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: impl, to: wait }",
        "  - { from: wait, to: final-approval }",
        "  - { from: wait, to: impl, when: failed }",
        "  - { from: final-approval, to: impl, when: rejected }",
      ]),
    );
    const { run } = await atGate(slow);
    await writeFile(join(dir, "slow.txt"), "slow now\n");
    expect((await run.rerun({ items: [{ node: "wait" }] })).ok).toBe(true);
    // The process running the re-run dies (a `kodel gate rerun` stopped hard): its work stops, nothing is reported.
    run.stop();
    await run.settle();
    // Another process, which sees the first one gone.
    const owner = (await run.state()).active[0]?.owner;
    expect(owner).toBeDefined();
    const other = new LocalHost(slow, {
      root: dir,
      heartbeatMs: 0,
      ownerId: "other-process",
      isOwnerAlive: (o) => o !== owner,
    });
    const again = await other.open(run.runId);
    started.push(again);
    // The person's approval ends the re-run nobody runs and says so, instead of a refusal for good.
    const first = await again.decideHuman({ node: "final-approval", attempt: 1 }, "approved");
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe("GATE_RERUN_RUNNING");
      expect(first.error.message).toContain("was interrupted");
    }
    const state = await again.state();
    expect(state.active[0]?.rerun).toBeUndefined();
    const ended = (await other.store.readJournal(run.runId)).filter(
      (r: JournalRecord) => r.event === "rerun_finished",
    );
    expect(ended.map((r) => [r.node, r.passed])).toEqual([["wait", false]]);
    // The failed result is now shown to the person, who can decide past it.
    const seen = await again.freshness();
    expect(seen.state !== "no_repo" && seen.outdated.map((r) => [r.node, r.failed])).toEqual([
      ["wait", true],
    ]);
    expect((await again.decideHuman({ node: "final-approval", attempt: 1 }, "approved")).ok).toBe(
      true,
    );
  });

  test("s8rk_new_rerun_ends_an_interrupted_one", async () => {
    const slow = parsePipeline(
      yaml([
        "name: s8rk-stuck2",
        "nodes:",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: write it",
        "  - { slug: wait, kind: command, command: 'test ! -f slow.txt || sleep 30' }",
        "  - { slug: final-approval, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: impl, to: wait }",
        "  - { from: wait, to: final-approval }",
        "  - { from: wait, to: impl, when: failed }",
        "  - { from: final-approval, to: impl, when: rejected }",
      ]),
    );
    const { host, run } = await atGate(slow);
    await writeFile(join(dir, "slow.txt"), "slow now\n");
    expect((await run.rerun({ items: [{ node: "wait" }] })).ok).toBe(true);
    // The person stops `kodel gate rerun`: this process's work stops and the re-run ends at once.
    expect(await run.stopRerun("final-approval")).toBe(true);
    await run.settle();
    expect((await run.state()).active[0]?.rerun).toBeUndefined();
    await rm(join(dir, "slow.txt"));
    expect((await run.rerun({ items: [{ node: "wait" }] })).ok).toBe(true);
    await run.waitForRest(30_000, "final-approval");
    expect((await records(host, run, "rerun_finished")).map((r) => r.passed)).toEqual([
      false,
      true,
    ]);
    expect((await run.freshness()).state).toBe("fresh");
  });
});
