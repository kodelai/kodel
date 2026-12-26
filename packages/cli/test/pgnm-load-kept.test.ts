import { describe, expect, test } from "bun:test";
import type { JournalRecord, NextStep, RunState } from "@kodel-ai/pipeline-core";
import { ENDED_KEPT_MS, loadSessions, type SessionSource } from "../src/tui/load";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MIN = 60_000;

const record = (seq: number, event: string, rest: Record<string, unknown> = {}): JournalRecord => ({
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts: NOW - 10 * MIN + seq * 1_000,
  event,
  ...rest,
});

function stateOf(over: Partial<RunState>): RunState {
  return {
    v: 3,
    runId: "r_1",
    epoch: 1,
    task: "fix the wait timeout",
    specHash: "h",
    status: "completed",
    startedAt: NOW - 30 * MIN,
    finishedAt: NOW - 5 * MIN,
    nodes: { implement: { slug: "implement", status: "passed", outcome: "ok", attempt: 1 } },
    active: [],
    trail: ["implement"],
    nextVisitId: 1,
    seq: 2,
    ...over,
  } as unknown as RunState;
}

/** A run on a disk the test changes, and how often each of its files was read. */
function disk(initial: { state: RunState; journal: JournalRecord[] }) {
  const now = { ...initial, seal: "sealed" as "sealed" | "modified" };
  const reads = { open: 0, journal: 0, seal: 0, inspect: 0 };
  const source: SessionSource = {
    runSummaries: async () => [
      {
        meta: { runId: "r_1", pipeline: "dev", task: "fix", createdAt: NOW - 30 * MIN },
        state: structuredClone(now.state),
      },
    ],
    open: async () => {
      reads.open++;
      return {
        integrityStatus: async () => "ok",
        sealStatus: async () => {
          reads.seal++;
          return now.state.status === "running" ? "open" : now.seal;
        },
        inspect: async () => {
          reads.inspect++;
          return { node: {} } as unknown as NextStep;
        },
        journal: async () => {
          reads.journal++;
          return [...now.journal];
        },
      };
    },
    pipelineProposals: async () => [],
  };
  return { source, now, reads };
}

describe("pgnm the list of runs reads what changed", () => {
  test("pgnm_an_unchanged_ended_run_is_not_opened_again_at_the_next_tick", async () => {
    const { source, reads } = disk({
      state: stateOf({}),
      journal: [record(1, "run_started"), record(2, "run_finished")],
    });
    const first = await loadSessions(source, NOW);
    const second = await loadSessions(source, NOW + 2_000);
    expect(reads).toEqual({ open: 1, journal: 1, seal: 1, inspect: 0 });
    expect(second.sessions).toEqual(first.sessions);
    expect(second.sessions[0]?.status).toBe("done");
  });

  test("pgnm_a_changed_ended_run_is_seen_at_the_next_tick", async () => {
    const { source, now, reads } = disk({
      state: stateOf({ status: "failed" }),
      journal: [record(1, "run_started"), record(2, "run_finished", { reason: "first" })],
    });
    expect((await loadSessions(source, NOW)).sessions[0]?.reason).toBe("first");
    // A note after the end: the state is written again, and its journal line with it.
    now.state = stateOf({ status: "failed", seq: 3 });
    now.journal = [...now.journal, record(3, "run_finished", { reason: "second" })];
    expect((await loadSessions(source, NOW + 2_000)).sessions[0]?.reason).toBe("second");
    expect(reads.open).toBe(2);
  });

  test("pgnm_an_ended_run_is_looked_at_again_after_the_time_it_is_kept", async () => {
    const { source, now, reads } = disk({
      state: stateOf({}),
      journal: [record(1, "run_started"), record(2, "run_finished")],
    });
    await loadSessions(source, NOW);
    // Changed by hand, its state untouched: the seal says so once the card is no longer kept.
    now.seal = "modified";
    expect((await loadSessions(source, NOW + 2_000)).sessions[0]?.need).toBeUndefined();
    const later = await loadSessions(source, NOW + ENDED_KEPT_MS + 1);
    expect(later.sessions[0]?.need).toBe("hand_edit");
    expect(reads.seal).toBe(2);
    // A card that waits for the person is never kept: their acceptance shows at the next tick.
    now.seal = "sealed";
    expect((await loadSessions(source, NOW + ENDED_KEPT_MS + 2_000)).sessions[0]?.status).toBe(
      "done",
    );
  });

  test("pgnm_an_ended_run_whose_journal_is_behind_its_state_is_read_again", async () => {
    const { source, now, reads } = disk({
      state: stateOf({ seq: 3 }),
      journal: [record(1, "run_started"), record(2, "node_finished")],
    });
    await loadSessions(source, NOW);
    now.journal = [...now.journal, record(3, "run_finished")];
    await loadSessions(source, NOW + 2_000);
    await loadSessions(source, NOW + 4_000);
    expect(reads.journal).toBe(2);
  });

  test("pgnm_an_open_run_reads_its_journal_again_only_when_its_state_names_a_newer_record", async () => {
    const { source, now, reads } = disk({
      state: stateOf({ status: "running", finishedAt: undefined, seq: 2 }),
      journal: [record(1, "run_started"), record(2, "step_served")],
    });
    await loadSessions(source, NOW);
    const quiet = await loadSessions(source, NOW + 2_000);
    expect(reads.journal).toBe(1);
    // An open run is still worked out at every tick: what it waits for and how long it has been quiet.
    expect(reads.inspect).toBe(2);
    expect(quiet.sessions[0]?.status).toBe("running");
    now.state = stateOf({ status: "running", finishedAt: undefined, seq: 3 });
    now.journal = [...now.journal, record(3, "agent_completed")];
    const moved = await loadSessions(source, NOW + 4_000);
    expect(reads.journal).toBe(2);
    expect(moved.sessions[0]?.log.at(-1)).toContain("agent_completed");
  });
});
