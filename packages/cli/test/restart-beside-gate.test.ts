/**
 * A run in a fork whose gate waits for the person while the agent of the other branch is gone (seen on a run of
 * `dev`: `final-approval` waits, `ci-fix` is open, the agent was killed by its timeout). The step it left waits for no
 * decision: the list of runs names the end, the run's window pins it, and Restart agent starts it again. The answer of
 * the run is the engine's own (`nextStep`), so the fork is read here as it is in a project.
 */
import { describe, expect, test } from "bun:test";
import {
  type JournalRecord,
  type NextStep,
  nextStep,
  parsePipeline,
  type RunState,
} from "@kodel-ai/pipeline-core";
import type { RunStep, RunView } from "@kodel-ai/run-feed";
import { stoppedAgentStep } from "../../ui/src/task-feed-model";
import { agentExitedOf, type RunAgents, workBesideWait } from "../src/agent-exited";
import { type ManualRestartHost, restartRunAgent } from "../src/manual-restart";
import { loadSessions, type SessionSource } from "../src/tui/load";
import type { WorkerStatus } from "../src/worker-launcher";
import { FakeLauncher } from "./fake-launcher";

const RUN = "r_0mwwhh8jl_8hsz";
const NOW = 10_000_000;

const SPEC = parsePipeline(`
version: 1
name: dev
nodes:
  - { slug: pr, kind: agent, prompt: Open the pull request. }
  - { slug: ci-fix, kind: agent, prompt: Repair CI. }
  - { slug: final-approval, kind: human, prompt: Try the change. }
  - { slug: settle, kind: agent, join: all, prompt: Settle. }
edges:
  - { from: pr, to: ci-fix }
  - { from: pr, to: final-approval }
  - { from: ci-fix, to: settle }
  - { from: final-approval, to: settle, when: approved }
  - { from: final-approval, to: settle, when: rejected }
`);

const gate = { node: "final-approval", attempt: 1, phase: "human" };
const fix = { node: "ci-fix", attempt: 2, phase: "agent" };

const stateOf = (active: object[]): RunState =>
  ({
    v: 3,
    runId: RUN,
    epoch: 1,
    task: "bind the panels",
    specHash: "h",
    status: "running",
    startedAt: NOW - 10_000,
    nodes: Object.fromEntries(
      (active as { node: string; attempt: number }[]).map((a) => [
        a.node,
        { slug: a.node, status: "running", outcome: null, attempt: a.attempt },
      ]),
    ),
    active,
    pauses: [],
    forks: [],
    trail: ["pr"],
    nextVisitId: 5,
    seq: 3,
  }) as unknown as RunState;

const answer = (active: object[]): NextStep => nextStep(SPEC, stateOf(active), NOW);

const record = (event: string, seq: number, ts: number): JournalRecord => ({
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts,
  event,
});
const journal = [
  record("run_started", 1, NOW - 10_000),
  record("gate_waiting", 2, NOW - 8_000),
  record("step_served", 3, NOW - 7_000),
];

const killed = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "killed",
  label: "killed (timeout)",
  endedBy: "timeout",
  started: NOW - 9_000,
  since: NOW - 1_000,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  staysAtWait: true,
  engine: "claude",
  ...over,
});

const restart = async (next: NextStep, worker = killed()) => {
  const launcher = new FakeLauncher();
  launcher.statusMap.set(RUN, worker);
  const host: ManualRestartHost = {
    runSummaries: async () => [
      { meta: { runId: RUN, task: "bind the panels" }, state: { status: "running" } },
    ],
    open: async () => ({
      inspect: async () => next,
      journal: async () => journal,
      location: async () => ({ path: "/proj/wt" }),
      inProject: async (path: string) => path,
    }),
    list: async () => ({ pipelines: [{ name: "dev" }] }),
    withWorkerStartLock: async (fn) => fn(),
  };
  const result = await restartRunAgent(
    { host, launcher, dialog: false, root: "/proj" },
    { runId: RUN, via: "web" },
  );
  return { result, restarts: launcher.restarts.length };
};

describe("an agent gone from its step beside a gate", () => {
  test("restart_beside_gate_the_agent_is_started_again", async () => {
    expect(await restart(answer([gate, fix]))).toMatchObject({
      result: { status: "restarted", run_id: RUN },
      restarts: 1,
    });
  });

  test("restart_beside_gate_only_the_gate_open_is_still_the_decision_s", async () => {
    expect(await restart(answer([gate]))).toMatchObject({
      result: { status: "refused", why: "waiting" },
      restarts: 0,
    });
  });

  test("restart_beside_gate_a_live_agent_is_not_doubled", async () => {
    const live = killed({ state: "running", label: "running", since: undefined });
    expect(await restart(answer([gate, fix]), live)).toMatchObject({
      result: { status: "refused", why: "alive" },
      restarts: 0,
    });
  });

  test("restart_beside_gate_a_step_held_for_the_person_is_not_work_left", () => {
    const next = answer([gate, fix]);
    if (!("node" in next)) throw new Error("the open step is not handed out");
    expect(next.node.slug).toBe("ci-fix");
    expect(workBesideWait(next)).toBe(true);
    expect(workBesideWait(answer([fix]))).toBe(false);
    const held = (more: object) =>
      workBesideWait({ node: { ...next.node, ...more } } as unknown as NextStep);
    expect(held({ intervention: { reason: "let me" } })).toBe(false);
    expect(held({ pipeline_change: { apply: "x" } })).toBe(false);
    expect(held({ pipeline_change: { apply: "x", refused: "no" } })).toBe(true);
    // Without the open step the wait explains the end, as before.
    expect(agentExitedOf(RUN, journal, killed())).toBeUndefined();
  });

  test("restart_beside_gate_the_list_of_runs_names_the_end", async () => {
    const source: SessionSource = {
      runSummaries: async () => [
        {
          meta: { runId: RUN, pipeline: "dev", task: "bind the panels", createdAt: NOW - 10_000 },
          state: stateOf([gate, fix]),
        },
      ],
      open: async () => ({
        integrityStatus: async () => "ok",
        sealStatus: async () => "sealed",
        inspect: async () => answer([gate, fix]),
        journal: async () => journal,
      }),
      pipelineProposals: async () => [],
    };
    const agents: RunAgents = {
      statuses: async () => new Map([[RUN, killed()]]),
      lastError: async () => undefined,
    };
    const { sessions } = await loadSessions(source, NOW, agents);
    expect(sessions[0]?.agentExited).toMatchObject({
      agent: `kw-${RUN}`,
      label: "killed (timeout)",
    });
  });

  test("restart_beside_gate_the_window_pins_the_step_the_agent_left", () => {
    const step = (slug: string, status: string, kind: string): RunStep =>
      ({ slug, status, attempt: 1, holder: { kind } }) as unknown as RunStep;
    const view = (...steps: RunStep[]): RunView =>
      ({ status: "running", steps }) as unknown as RunView;
    const waits = step("final-approval", "waiting", "human");
    const open = step("ci-fix", "running", "agent");
    const gone = { state: "killed" };
    expect(stoppedAgentStep(view(waits, open), gone)).toBe(open);
    expect(stoppedAgentStep(view(open, waits), gone)).toBe(open);
    expect(stoppedAgentStep(view(waits), gone)).toBeNull();
    expect(stoppedAgentStep(view(waits, open), { state: "running" })).toBeNull();
    // The engine's own work beside the gate is nobody's to restart.
    expect(stoppedAgentStep(view(waits, step("ci", "running", "platform")), gone)).toBeNull();
  });
});
