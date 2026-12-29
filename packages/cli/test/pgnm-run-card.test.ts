import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Deadline, GitSnapshotter, LocalHost, type LocalRun } from "@kodel-ai/local";
import { defaultHistory, defaultRegistry, parsePipeline } from "@kodel-ai/pipeline-core";
import { type GateRun, type GateSource, loadRunCard } from "../src/tui/gate";

setDefaultTimeout(60_000);

// TASK-PGNM: the card of a run is read in one load that shares its reads, with the same answer.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

class CountingSnapshotter extends GitSnapshotter {
  taken = 0;
  override snapshot(deadline?: Deadline): Promise<string> {
    this.taken += 1;
    return super.snapshot(deadline);
  }
}

const SPEC = parsePipeline(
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

let run: LocalRun;
let snap: CountingSnapshotter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-pgnm-card-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(dir, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  snap = new CountingSnapshotter(dir);
  const host = new LocalHost(SPEC, { root: dir, heartbeatMs: 0, snapshotter: snap });
  ({ run } = await host.start("t", {
    history: { ...defaultHistory(), changes: { enabled: true, exclude: [], max_kb: 512 } },
  }));
  await writeFile(join(dir, "work.txt"), "work\n");
  expect((await run.completeStep("write", 1)).ok).toBe(true);
  await run.waitForRest(20_000);
  await writeFile(join(dir, "late.txt"), "late\n");
});

afterEach(async () => {
  await run.settle().catch(() => undefined);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

/** The run as the card had it before TASK-PGNM: every read on its own. */
const unshared = (r: LocalRun): GateRun =>
  new Proxy(r as unknown as GateRun, {
    get: (target, key) => {
      if (key === "shareReads") return undefined;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

test("pgnm_run_card_takes_the_files_once_with_the_same_answer", async () => {
  let opened = 0;
  const source = (r: GateRun): GateSource => ({
    open: async () => {
      opened += 1;
      return r;
    },
  });
  snap.taken = 0;
  const before = await loadRunCard(source(unshared(run)), run.runId, NOW);
  // The changes since the start, those since the gate, the freshness and what the approval ends with (G-04).
  expect(snap.taken).toBe(4);
  snap.taken = 0;
  opened = 0;
  const after = await loadRunCard(source(run), run.runId, NOW);
  expect(snap.taken).toBe(1);
  expect(opened).toBe(1);
  expect(after).toEqual(before);
  expect(after?.kind).toBe("gate");
  expect(after?.changedAfterChecks).toEqual(["late.txt"]);
  expect(after?.freshness).toBe("outdated");
});

test("pgnm_run_card_of_a_paused_pick_opens_the_run_once", async () => {
  let opened = 0;
  const source: GateSource = {
    open: async () => {
      opened += 1;
      return run;
    },
  };
  const card = await loadRunCard(source, run.runId, NOW, {
    kind: "pause",
    node: "approve",
    prompt: "",
    command: "kodel resume",
  });
  expect(opened).toBe(1);
  expect(card?.kind).toBe("running");
});
