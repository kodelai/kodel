import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHistory,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
} from "@kodel-ai/pipeline-core";
import { freshnessSeen, LocalHost, type LocalRun } from "../src";

// git is slow to start on some systems, and these tests start it many times
setDefaultTimeout(60_000);

// TASK-S8RK, step 2: an edit at a gate. The decision records what was outdated and why the person went past it, an
// agent's approval past it is refused by the engine, and the agent's turn at the gate is recorded with the trees.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const TREE = /^[0-9a-f]{40}$/;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-edit-"));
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

/** An agent step with a check, then a gate. */
const STEP_THEN_GATE = parsePipeline(
  yaml([
    "name: s8rk-edit",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: write it",
    "    checks:",
    "      - { kind: command, command: 'node -e 0' }",
    "  - { slug: approve, kind: human, prompt: ok? }",
    "edges:",
    "  - { from: write, to: approve }",
    "  - { from: approve, to: write, when: rejected }",
  ]),
);

/** A fork: a gate in one branch, an agent at work in the other. */
const GATE_BESIDE_WORK = parsePipeline(
  yaml([
    "name: s8rk-fork",
    "nodes:",
    "  - { slug: plan, kind: agent, prompt: plan }",
    "  - { slug: fix, kind: agent, prompt: fix }",
    "  - { slug: look, kind: human, prompt: ok? }",
    "  - { slug: build, kind: agent, prompt: build }",
    "  - { slug: merge, kind: agent, prompt: merge, join: all }",
    "edges:",
    "  - { from: plan, to: fix }",
    "  - { from: fix, to: look }",
    "  - { from: plan, to: build }",
    "  - { from: look, to: merge }",
    "  - { from: build, to: merge }",
    "  - { from: look, to: fix, when: rejected }",
  ]),
);

async function begin(spec: PipelineSpec) {
  const host = new LocalHost(spec, { root: dir, heartbeatMs: 0 });
  const { run } = await host.start("t", {
    history: { ...defaultHistory(), changes: { enabled: true, exclude: [], max_kb: 512 } },
  });
  started.push(run);
  return { host, run };
}

const records = async (host: LocalHost, run: LocalRun, event: string) =>
  (await host.store.readJournal(run.runId)).filter((r: JournalRecord) => r.event === event);

/** The step handed in, its check run, the gate reached; then the person's edit at the gate. */
async function editedAtGate(spec = STEP_THEN_GATE) {
  const { host, run } = await begin(spec);
  await writeFile(join(dir, "work.txt"), "work\n");
  expect((await run.completeStep("write", 1)).ok).toBe(true);
  await run.waitForRest(20_000);
  expect((await run.state()).active.map((v) => v.node)).toEqual(["approve"]);
  await writeFile(join(dir, "work.txt"), "edited at the gate\n");
  return { host, run };
}

describe("s8rk a gate decision past outdated results", () => {
  test("s8rk_gate_decision_records_outdated_in_the_journal", async () => {
    const { host, run } = await editedAtGate();
    const found = await run.freshness();
    expect(found.state).toBe("outdated");
    const decided = await run.decideHuman(
      "approve",
      "approved",
      "two-line rename, tested by hand",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      freshnessSeen(found),
    );
    expect(decided.ok).toBe(true);
    const [record] = await records(host, run, "gate_decided");
    expect(record).toMatchObject({
      node: "approve",
      decision: "approved",
      reason: "two-line rename, tested by hand",
      freshness: "known",
      outdated: [{ node: "write", check_id: expect.any(String), params_hash: expect.any(String) }],
    });
    // The tree the decision stands on is the one the person was shown the list against.
    expect(record?.tree).toBe(found.state === "no_repo" ? undefined : found.tree);
  });

  test("s8rk_agent_approval_past_outdated_is_refused_by_the_engine", async () => {
    const { host, run } = await editedAtGate();
    const by = { instruction: "approve it" };
    const approved = await run.decideHuman("approve", "approved", undefined, by);
    expect(approved.ok).toBe(false);
    if (!approved.ok) expect(approved.error.code).toBe("GATE_OUTDATED");
    expect(await records(host, run, "gate_decided")).toEqual([]);
    // Sending it back is the agent's to do when the person said so: it approves nothing.
    const rejected = await run.decideHuman("approve", "rejected", "redo", by);
    expect(rejected.ok).toBe(true);
  });
});

describe("s8rk the agent's turn at a gate", () => {
  test("s8rk_gate_turn_records_the_trees_and_what_it_cost", async () => {
    const { host, run } = await begin(STEP_THEN_GATE);
    expect((await run.completeStep("write", 1)).ok).toBe(true);
    await run.waitForRest(20_000);
    const before = await run.currentTree();
    expect(before.kind).toBe("tree");
    const treeBefore = before.kind === "tree" ? before.tree : null;

    // A turn that changed nothing: one record, no edit beside work.
    await run.recordGateTurn({ node: "approve", attempt: 1, treeBefore });
    await writeFile(join(dir, "work.txt"), "edited\n");
    await run.recordGateTurn({
      node: "approve",
      attempt: 1,
      treeBefore,
      usage: { input_tokens: 120, output_tokens: 30, usd: 0.01 },
    });
    const turns = await records(host, run, "gate_turn");
    expect(turns).toHaveLength(2);
    expect(turns[0]?.tree_after).toBe(treeBefore);
    expect(turns[1]).toMatchObject({
      node: "approve",
      attempt: 1,
      tree_before: treeBefore,
      usage: { input_tokens: 120, output_tokens: 30, usd: 0.01 },
    });
    expect(turns[1]?.tree_after).toMatch(TREE);
    expect(turns[1]?.tree_after).not.toBe(treeBefore);
    expect(await records(host, run, "edited_while_running")).toEqual([]);

    // A gate that no longer waits at that attempt records nothing.
    await run.decideHuman("approve", "rejected", "redo");
    await run.recordGateTurn({ node: "approve", attempt: 1, treeBefore });
    expect(await records(host, run, "gate_turn")).toHaveLength(2);
  });

  test("s8rk_edit_at_gate_while_branch_writes", async () => {
    const { host, run } = await begin(GATE_BESIDE_WORK);
    expect((await run.completeStep("plan", 1)).ok).toBe(true);
    expect((await run.completeStep("fix", 1)).ok).toBe(true);
    const state = await run.state();
    expect(state.active.map((v) => `${v.node}:${v.phase}`).sort()).toEqual([
      "build:agent",
      "look:human",
    ]);
    const before = await run.currentTree();
    const treeBefore = before.kind === "tree" ? before.tree : null;
    const busyBefore = await run.branchesAtWork("look");
    expect(busyBefore).toEqual([{ node: "build", attempt: 1 }]);

    await writeFile(join(dir, "gate-edit.txt"), "the person's edit\n");
    await run.recordGateTurn({ node: "look", attempt: 1, treeBefore, busyBefore });
    const [edited] = await records(host, run, "edited_while_running");
    expect(edited).toMatchObject({
      gate: "look",
      branches: [{ node: "build", attempt: 1 }],
      tree_before: treeBefore,
    });
    expect(edited?.tree_after).toMatch(TREE);
    expect(edited?.tree_after).not.toBe(treeBefore);
  });
});
