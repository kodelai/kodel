import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHistory,
  defaultRegistry,
  type HistoryConfig,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
  withAttachmentKinds,
} from "@kodel-ai/pipeline-core";
import { GitSnapshotter, LocalHost, type LocalRun } from "../src";

// git is slow to start on some systems, and these tests start it many times
setDefaultTimeout(60_000);

// TASK-S8RK, step 1: every result knows the tree it ran on, and the run says what became outdated since.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const TREE = /^[0-9a-f]{40}$/;

async function repo(): Promise<void> {
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(dir, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-"));
});
const started: LocalRun[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((run) => run.settle().catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const WRITES_COVERAGE = `node -e "require('fs').writeFileSync('coverage.txt', String(Date.now()))"`;

/** `write` (an agent step with checks), `verify` (a command step with a check), then a gate. */
const pipeline = (checks: string[], extra: string[] = []): PipelineSpec =>
  parsePipeline(
    [
      "name: s8rk",
      "nodes:",
      "  - slug: write",
      "    kind: agent",
      "    prompt: write it",
      "    checks:",
      ...checks.map((c) => `      - ${c}`),
      "  - slug: verify",
      "    kind: command",
      "    command: node -e 0",
      "    checks:",
      "      - { kind: command, command: 'node -e 0' }",
      ...extra,
      "  - slug: approve",
      "    kind: human",
      "    prompt: ok?",
      "edges:",
      "  - { from: write, to: verify }",
      "  - { from: verify, to: approve }",
      "  - { from: verify, to: write, when: failed }",
      "  - { from: approve, to: write, when: rejected }",
      "",
    ].join("\n"),
    { registry: withAttachmentKinds(defaultRegistry()) },
  );

const history = (enabled: boolean): HistoryConfig => ({
  ...defaultHistory(),
  changes: { enabled, exclude: [], max_kb: 512 },
});

async function begin(spec: PipelineSpec, over: Record<string, unknown> = {}, changes = true) {
  const host = new LocalHost(spec, { root: dir, heartbeatMs: 0, ...over });
  const { run } = await host.start("t", { history: history(changes) });
  started.push(run);
  return { host, run };
}

const records = async (host: LocalHost, run: LocalRun, event: string) =>
  (await host.store.readJournal(run.runId)).filter((r: JournalRecord) => r.event === event);

/** Hand the step in and let the checks, the command step and its checks run up to the gate. */
async function toGate(run: LocalRun): Promise<void> {
  const done = await run.completeStep("write", 1);
  expect(done.ok).toBe(true);
  await run.waitForRest(20_000);
  expect((await run.state()).active.map((v) => v.node)).toEqual(["approve"]);
}

const CMD = (command: string) => `{ kind: command, command: '${command.replaceAll("'", "''")}' }`;

describe("results record the tree they ran on", () => {
  beforeEach(repo);

  test("s8rk_results_record_tree", async () => {
    const { host, run } = await begin(pipeline([CMD("node -e 0"), CMD("node -e 0")]));
    await writeFile(join(dir, "work.txt"), "work\n");
    await toGate(run);

    const checks = await records(host, run, "check_finished");
    expect(checks.map((c) => [c.node, c.index])).toEqual([
      ["write", 0],
      ["write", 1],
      ["verify", 0],
    ]);
    for (const c of checks) expect(c.tree).toMatch(TREE);
    // The tree a check leaves is taken only where the phase may end with it: after the last check.
    expect(checks[0]?.tree_after).toBeUndefined();
    expect(checks[1]?.tree_after).toMatch(TREE);

    const [command] = await records(host, run, "command_finished");
    expect(command?.tree).toMatch(TREE);
    // Its check takes the tree after it: the command does not take one itself.
    expect(command?.tree_after).toBeUndefined();

    const settled = await records(host, run, "checks_settled");
    expect(settled.map((r) => [r.node, r.attempt])).toEqual([
      ["write", 1],
      ["verify", 1],
    ]);
    for (const r of settled) expect(r.tree).toMatch(TREE);
    expect(settled.some((r) => r.wrote_files === true)).toBe(false);
    // Nothing changed since: every result is fresh.
    const fresh = await run.freshness();
    expect(fresh).toMatchObject({ state: "fresh", outdated: [], unknown: [] });
  });

  test("s8rk_gate_decision_records_tree", async () => {
    const { host, run } = await begin(pipeline([CMD("node -e 0")]));
    await toGate(run);
    const done = await run.decideHuman({ node: "approve", attempt: 1 }, "approved");
    expect(done.ok).toBe(true);
    const [decided] = await records(host, run, "gate_decided");
    expect(decided?.tree).toMatch(TREE);
    // The files did not change since the checks: the decision is made on the tree they ended with.
    const settled = await records(host, run, "checks_settled");
    expect(decided?.tree).toBe(settled.at(-1)?.tree);
  });

  test("s8rk_first_check_takes_its_own_tree", async () => {
    // The first check takes the tree itself rather than reuse the hand-in's (a fork, an agent still editing): with
    // no change between them they are the same, and the phase says it wrote nothing.
    const { host, run } = await begin(pipeline([CMD("node -e 0"), CMD("node -e 0")]));
    await writeFile(join(dir, "work.txt"), "work\n");
    await toGate(run);
    const [handIn] = await records(host, run, "agent_completed");
    const [first] = await records(host, run, "check_finished");
    expect(handIn?.tree).toMatch(TREE);
    expect(first?.tree).toBe(handIn?.tree);
    const [settled] = await records(host, run, "checks_settled");
    expect(settled?.wrote_files).toBeUndefined();
  });

  test("s8rk_check_tree_without_hand_in_tree", async () => {
    const { host, run } = await begin(pipeline([CMD("node -e 0")]), {}, false);
    await writeFile(join(dir, "work.txt"), "work\n");
    await toGate(run);
    const [handIn] = await records(host, run, "agent_completed");
    expect(handIn?.tree).toBeUndefined();
    const [first] = await records(host, run, "check_finished");
    expect(first?.tree).toMatch(TREE);
    expect((await run.freshness()).state).toBe("fresh");
  });
});

describe("what became outdated", () => {
  beforeEach(repo);

  test("s8rk_check_writing_files_not_outdated", async () => {
    const { host, run } = await begin(pipeline([CMD(WRITES_COVERAGE), CMD("node -e 0")]));
    await toGate(run);
    const settled = await records(host, run, "checks_settled");
    // The step's checks changed the files: the author of the pipeline is told so.
    expect(settled.find((r) => r.node === "write")?.wrote_files).toBe(true);
    // The check that wrote the file, and its neighbour, stand on the tree their phase ended with.
    expect(await run.freshness()).toMatchObject({ state: "fresh", outdated: [] });

    // An edit at the gate outdates every result bound to the tree (D-7).
    await writeFile(join(dir, "base.txt"), "edited at the gate\n");
    const found = await run.freshness();
    expect(found.state).toBe("outdated");
    if (found.state === "no_repo") throw new Error("unreachable");
    expect(found.outdated.map((r) => [r.node, r.index ?? "work"])).toEqual([
      ["write", 0],
      ["write", 1],
      ["verify", "work"],
      ["verify", 0],
    ]);
  });

  test("s8rk_attachment_check_records_version", async () => {
    const spec = pipeline(["{ kind: attachment, name: plan.md }", CMD("node -e 0")]);
    const { host, run } = await begin(spec);
    await run.writeAttachment({ node: "write", attempt: 1, name: "plan.md", content: "# plan\n" });
    await toGate(run);
    const [stamped] = (await records(host, run, "check_finished")).filter(
      (r) => r.kind === "attachment",
    );
    expect(stamped?.attachment).toMatchObject({
      name: "plan.md",
      version: 1,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // An attachment check takes no tree.
    expect(stamped && "tree" in stamped).toBe(false);
    expect((await run.freshness()).state).toBe("fresh");
  });

  test("s8rk_freshness_unknown_over_the_limit", async () => {
    // A tree that does not fit the limit (its own, not the 10 s of a snapshot under the lock) cannot be told.
    class Hangs extends GitSnapshotter {
      hang = false;
      override async snapshot(deadline?: Parameters<GitSnapshotter["snapshot"]>[0]) {
        if (this.hang) return new Promise<string>(() => undefined);
        return super.snapshot(deadline);
      }
    }
    const snapshotter = new Hangs(dir);
    const { run } = await begin(pipeline([CMD("node -e 0")]), {
      snapshotter,
      workSnapshotDeadlineMs: 200,
    });
    await toGate(run);
    snapshotter.hang = true;
    const found = await run.freshness();
    expect(found).toMatchObject({ state: "unknown", reason: expect.stringContaining("longer") });
  });

  test("s8rk_freshness_unknown_when_git_fails", async () => {
    class Fails extends GitSnapshotter {
      override async snapshot(): Promise<string> {
        throw new Error("git failed on purpose");
      }
    }
    // Without patches: a run that records them refuses to start on a git that fails.
    const failing = await begin(
      pipeline([CMD("node -e 0")]),
      { snapshotter: new Fails(dir) },
      false,
    );
    await toGate(failing.run);
    const checks = await records(failing.host, failing.run, "check_finished");
    // The hand-in took no tree either: the checks say they could not take one.
    expect(checks.every((c) => c.tree === null)).toBe(true);
    const settled = await records(failing.host, failing.run, "checks_settled");
    expect(settled.every((r) => r.tree === null)).toBe(true);
    expect((await failing.run.freshness()).state).toBe("unknown");
  });
});

describe("a run outside a repository", () => {
  test("s8rk_freshness_no_repo", async () => {
    // A folder that is not in a repository: nothing to tell, and no tree on any result.
    const { host, run } = await begin(pipeline([CMD("node -e 0")]), {}, false);
    await toGate(run);
    expect(await run.freshness()).toEqual({ state: "no_repo" });
    for (const c of await records(host, run, "check_finished")) expect("tree" in c).toBe(false);
    expect(await records(host, run, "checks_settled")).toEqual([]);
  });
});
