import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultHistory,
  GATE_TURN_LIMIT_MS,
  gateTurnInFlight,
  type JournalRecord,
  MAX_OUTDATED_MARKS,
  type PipelineSpec,
  parsePipeline,
} from "@kodel-ai/pipeline-core";
import { freshnessSeen, LocalHost, type LocalRun, MemoryIntegrity } from "../src";

// git is slow to start on some systems, and these tests start it many times
setDefaultTimeout(60_000);

// TASK-S8RK, step 2: an edit at a gate. The decision records what was outdated and why the person went past it, an
// agent's approval past it is refused by the engine, and the agent's turn at the gate is recorded with the trees.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const TREE = /^[0-9a-f]{40}$/;

// Some tests take the repository away: git must then find none, not one another test made in the shared temporary folder.
const ceiling = process.env.GIT_CEILING_DIRECTORIES;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-edit-"));
  process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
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
  if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = ceiling;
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
      { node: "approve", attempt: 1 },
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
    const approved = await run.decideHuman(
      { node: "approve", attempt: 1 },
      "approved",
      undefined,
      by,
    );
    expect(approved.ok).toBe(false);
    if (!approved.ok) expect(approved.error.code).toBe("GATE_OUTDATED");
    expect(await records(host, run, "gate_decided")).toEqual([]);
    // Sending it back is the agent's to do when the person said so: it approves nothing.
    const rejected = await run.decideHuman({ node: "approve", attempt: 1 }, "rejected", "redo", by);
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

    // A turn that ends after the gate was decided is recorded all the same, marked late: its edit came after.
    await run.decideHuman({ node: "approve", attempt: 1 }, "rejected", "redo");
    await run.recordGateTurn({ node: "approve", attempt: 1, treeBefore });
    const after = await records(host, run, "gate_turn");
    expect(after).toHaveLength(3);
    expect(after[2]).toMatchObject({ node: "approve", attempt: 1, late: true });
    expect(after[1]).not.toHaveProperty("late");
  });

  test("s8rk_agent_at_work_on_the_message_holds_an_approval", async () => {
    const { host, run } = await begin(STEP_THEN_GATE);
    expect((await run.completeStep("write", 1)).ok).toBe(true);
    await run.waitForRest(20_000);
    expect(await run.gateTurnBusy("approve", 1)).toBe(false);
    expect((await run.startGateTurn("approve", 1)).ok).toBe(true);
    expect(await records(host, run, "gate_turn_started")).toMatchObject([
      { node: "approve", attempt: 1 },
    ]);
    expect(await run.gateTurnBusy("approve", 1)).toBe(true);
    // D-21: an agent never approves while the turn on the person's message is not over.
    const by = { instruction: "approve it" };
    const held = await run.decideHuman({ node: "approve", attempt: 1 }, "approved", undefined, by);
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.error.code).toBe("GATE_OUTDATED");
      expect(held.error.message).toContain("still at work");
    }
    // The turn's end closes it.
    await run.recordGateTurn({ node: "approve", attempt: 1, treeBefore: null });
    expect(await run.gateTurnBusy("approve", 1)).toBe(false);
    expect(
      (await run.decideHuman({ node: "approve", attempt: 1 }, "approved", undefined, by)).ok,
    ).toBe(true);
  });

  test("s8rk_gate_turn_start_stops_counting_after_the_limit", () => {
    const journal = [
      { event: "gate_turn_started", node: "approve", attempt: 1, ts: 1_000 },
    ] as unknown as JournalRecord[];
    expect(gateTurnInFlight(journal, "approve", 1, 1_000 + GATE_TURN_LIMIT_MS - 1)).toBe(true);
    expect(gateTurnInFlight(journal, "approve", 1, 1_000 + GATE_TURN_LIMIT_MS)).toBe(false);
    expect(gateTurnInFlight(journal, "approve", 2, 1_000)).toBe(false);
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

describe("s8rk a repository that git no longer sees", () => {
  test("s8rk_broken_git_is_unknown_not_no_repo_for_d21", async () => {
    const { host, run } = await begin(STEP_THEN_GATE);
    await writeFile(join(dir, "work.txt"), "work\n");
    expect((await run.completeStep("write", 1)).ok).toBe(true);
    await run.waitForRest(20_000);
    expect((await run.freshness()).state).toBe("fresh");
    // What an agent with a shell could do: move `.git` away, approve, put it back.
    await rename(join(dir, ".git"), join(dir, ".git-away"));
    try {
      const found = await run.freshness();
      expect(found.state).toBe("unknown");
      if (found.state !== "no_repo") expect(found.reason).toContain("no longer");
      const approved = await run.decideHuman(
        { node: "approve", attempt: 1 },
        "approved",
        undefined,
        {
          instruction: "approve it",
        },
      );
      expect(approved.ok).toBe(false);
      if (!approved.ok) expect(approved.error.code).toBe("GATE_OUTDATED");
      expect(await records(host, run, "gate_decided")).toEqual([]);
    } finally {
      await rename(join(dir, ".git-away"), join(dir, ".git"));
    }
  });

  test("s8rk_a_run_that_never_had_git_stays_no_repo", async () => {
    // A folder of its own that git never touched: one whose `.git` was removed can still get files from git's own
    // background work (maintenance, a file monitor) after the removal.
    const plain = await mkdtemp(join(tmpdir(), "kodel-s8rk-plain-"));
    try {
      const found = (() => {
        try {
          return execFileSync("git", ["rev-parse", "--show-toplevel"], {
            cwd: plain,
            stdio: ["ignore", "pipe", "ignore"],
          })
            .toString()
            .trim();
        } catch {
          return undefined;
        }
      })();
      expect(found, "git must see no repository around the folder").toBeUndefined();
      const host = new LocalHost(STEP_THEN_GATE, { root: plain, heartbeatMs: 0 });
      const { run } = await host.start("t", {
        history: { ...defaultHistory(), changes: { enabled: false, exclude: [], max_kb: 512 } },
      });
      started.push(run);
      expect((await run.completeStep("write", 1)).ok).toBe(true);
      await run.waitForRest(20_000);
      expect((await run.freshness()).state).toBe("no_repo");
      await run.settle();
    } finally {
      await rm(plain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("s8rk a decision past a long list of outdated results", () => {
  test("s8rk_outdated_marks_past_the_limit_are_cut_and_counted", async () => {
    const { host, run } = await editedAtGate();
    const many = Array.from({ length: MAX_OUTDATED_MARKS + 5 }, (_, i) => ({
      node: "write",
      check_id: `c${i}`,
    }));
    const decided = await run.decideHuman(
      { node: "approve", attempt: 1 },
      "approved",
      "a generated suite",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { outdated: many, freshness: "known" },
    );
    expect(decided.ok).toBe(true);
    const [record] = await records(host, run, "gate_decided");
    expect(record?.outdated).toHaveLength(MAX_OUTDATED_MARKS);
    expect(record?.outdated_total).toBe(MAX_OUTDATED_MARKS + 5);
  });
});

describe("s8rk a journal changed outside kodel", () => {
  test("s8rk_forged_settled_tree_does_not_pass_d21", async () => {
    const integrity = new MemoryIntegrity();
    const host = new LocalHost(STEP_THEN_GATE, { root: dir, heartbeatMs: 0, integrity });
    const { run } = await host.start("t", {
      history: { ...defaultHistory(), changes: { enabled: true, exclude: [], max_kb: 512 } },
    });
    started.push(run);
    await writeFile(join(dir, "work.txt"), "work\n");
    expect((await run.completeStep("write", 1)).ok).toBe(true);
    await run.waitForRest(20_000);
    expect((await run.freshness({ verified: true })).state).toBe("fresh");
    // The agent edits at the gate, then rewrites the trees its checks ran on to the tree as it is now.
    await writeFile(join(dir, "work.txt"), "edited at the gate\n");
    const found = await run.freshness();
    if (found.state === "no_repo" || found.tree === undefined) throw new Error("no tree");
    expect(found.state).toBe("outdated");
    const file = join(host.store.runDir(run.runId), "journal.jsonl");
    const text = await readFile(file, "utf8");
    const old = [...new Set(text.match(/"tree":"[0-9a-f]{40}"/g) ?? [])];
    expect(old.length).toBeGreaterThan(0);
    let forged = text;
    for (const t of old) forged = forged.replaceAll(t, `"tree":"${found.tree}"`);
    await writeFile(file, forged);
    // Read as it is, the journal says fresh; read as kodel wrote it, it is not believed.
    expect((await run.freshness()).state).toBe("fresh");
    const verified = await run.freshness({ verified: true });
    expect(verified.state).toBe("unknown");
    if (verified.state !== "no_repo") expect(verified.reason).toContain("not as kodel wrote it");
    const approved = await run.decideHuman({ node: "approve", attempt: 1 }, "approved", undefined, {
      instruction: "approve it",
    });
    expect(approved.ok).toBe(false);
    if (!approved.ok) expect(approved.error.code).toBe("GATE_OUTDATED");
    expect(await records(host, run, "gate_decided")).toEqual([]);
    // The person decides: their approval is not held by the chain.
    const person = await run.decideHuman(
      { node: "approve", attempt: 1 },
      "approved",
      "checked by hand",
    );
    expect(person.ok).toBe(true);
  });

  test("s8rk_journal_chain_follows_every_commit", async () => {
    const integrity = new MemoryIntegrity();
    const host = new LocalHost(STEP_THEN_GATE, { root: dir, heartbeatMs: 0, integrity });
    const { run } = await host.start("t");
    started.push(run);
    expect((await run.completeStep("write", 1)).ok).toBe(true);
    await run.waitForRest(20_000);
    const chain = await host.store.journalChain(run.runId);
    expect(integrity.hashes.get(`${run.runId}.journal`)).toBe(chain);
    // A line appended by hand is not in it.
    const file = join(host.store.runDir(run.runId), "journal.jsonl");
    await writeFile(file, `${await readFile(file, "utf8")}${JSON.stringify({ event: "x" })}\n`);
    expect(
      await integrity.trusts(`${run.runId}.journal`, await host.store.journalChain(run.runId)),
    ).toBe(false);
  });
});
