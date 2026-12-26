import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHistory,
  defaultRegistry,
  type PipelineSpec,
  parsePipeline,
} from "@kodel-ai/pipeline-core";
import { type Deadline, GitSnapshotter, LocalHost, type LocalRun } from "../src";

setDefaultTimeout(60_000);

// TASK-PGNM: one load of a run's card takes the files once and reads the state and the journal once.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

class CountingSnapshotter extends GitSnapshotter {
  taken = 0;
  override snapshot(deadline?: Deadline): Promise<string> {
    this.taken += 1;
    return super.snapshot(deadline);
  }
}

const SPEC: PipelineSpec = parsePipeline(
  [
    "name: pgnm",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: write it",
    "    checks:",
    "      - { kind: command, command: 'node -e 0' }",
    "  - slug: approve",
    "    kind: human",
    "    prompt: ok?",
    "edges:",
    "  - { from: write, to: approve }",
    "  - { from: approve, to: write, when: rejected }",
    "",
  ].join("\n"),
  { registry: defaultRegistry() },
);

let host: LocalHost;
let run: LocalRun;
let snap: CountingSnapshotter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-pgnm-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(dir, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  snap = new CountingSnapshotter(dir);
  host = new LocalHost(SPEC, { root: dir, heartbeatMs: 0, snapshotter: snap });
  ({ run } = await host.start("t", {
    history: { ...defaultHistory(), changes: { enabled: true, exclude: [], max_kb: 512 } },
  }));
  await writeFile(join(dir, "work.txt"), "work\n");
  expect((await run.completeStep("write", 1)).ok).toBe(true);
  await run.waitForRest(20_000);
  expect((await run.state()).active.map((v) => v.node)).toEqual(["approve"]);
  // Changed after the checks: seen since the start and since the gate.
  await writeFile(join(dir, "late.txt"), "late\n");
});

afterEach(async () => {
  await run.settle().catch(() => undefined);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** What the card reads of the run, all at once as the card does. */
const readAll = () =>
  Promise.all([
    run.changesSinceStart(),
    run.changesSinceGate("approve"),
    run.freshness(),
    run.journal(),
    run.state(),
    run.report(),
    run.rerunProgress("approve"),
  ]);

describe("one load shares its reads", () => {
  test("pgnm_one_load_takes_the_files_once", async () => {
    snap.taken = 0;
    await readAll();
    expect(snap.taken).toBe(3);
    snap.taken = 0;
    await run.shareReads(readAll);
    expect(snap.taken).toBe(1);
  });

  test("pgnm_one_load_reads_the_journal_and_state_once", async () => {
    const store = host.store;
    const counts = { journal: 0, state: 0 };
    const readJournal = store.readJournal.bind(store);
    const readState = store.readState.bind(store);
    store.readJournal = (id) => {
      counts.journal += 1;
      return readJournal(id);
    };
    store.readState = (id) => {
      counts.state += 1;
      return readState(id);
    };
    await run.shareReads(readAll);
    expect(counts).toEqual({ journal: 1, state: 1 });
  });

  test("pgnm_shared_answers_equal_separate_ones", async () => {
    const separate = await readAll();
    const shared = await run.shareReads(readAll);
    expect(shared).toEqual(separate);
    const [start, gate, fresh] = shared;
    expect(start.kind === "changes" && Object.keys(start.files).sort()).toEqual([
      "late.txt",
      "work.txt",
    ]);
    expect(gate.kind === "changes" && Object.keys(gate.files)).toEqual(["late.txt"]);
    expect(fresh.state).toBe("outdated");
  });

  test("pgnm_a_file_changed_between_two_loads_is_seen", async () => {
    const first = await run.shareReads(() => run.changesSinceGate("approve"));
    await writeFile(join(dir, "later.txt"), "later\n");
    const second = await run.shareReads(() => run.changesSinceGate("approve"));
    expect(first.kind === "changes" && Object.keys(first.files)).toEqual(["late.txt"]);
    expect(second.kind === "changes" && Object.keys(second.files).sort()).toEqual([
      "late.txt",
      "later.txt",
    ]);
  });

  test("pgnm_nothing_is_shared_after_the_load", async () => {
    let later: Promise<unknown> | undefined;
    await run.shareReads(async () => {
      await run.changesSinceStart();
      // Work the load starts and leaves running reads afresh once the load has ended.
      later = new Promise((resolve) => setTimeout(resolve, 10)).then(async () => {
        snap.taken = 0;
        await writeFile(join(dir, "after.txt"), "after\n");
        return run.changesSinceStart();
      });
    });
    const found = await later;
    expect(snap.taken).toBe(1);
    expect(found).toMatchObject({ kind: "changes", files: { "after.txt": 1 } });
  });
});
