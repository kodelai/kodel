/**
 * The scenarios of the run feed (TASK-PSJR) and the steps of the fake `claude` they use: every pipeline parses with the
 * engine's parser, the fake plays every script, the new steps write what claude writes, and each scenario drives a
 * real run (the kodel server from source, over stdio) to where it means to stop.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import {
  type FakeClaudeStreamOptions,
  type FakeClaudeTurn,
  writeFakeClaudeStream,
} from "../src/fake-claude-stream";
import {
  FEED_SCENARIOS,
  type FeedScenario,
  feedScenario,
  scenarioFake,
  writeScenarioProject,
} from "../src/scenarios/feed";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const MAIN = join(REPO, "packages", "cli", "src", "main.ts");
const UUID = "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c";

const made: string[] = [];
const folder = (prefix = "kodel-feed-"): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hasNode = spawnSync("node", ["--version"]).status === 0;
const nodeTest = test.skipIf(!hasNode);
if (!hasNode) console.log("skipped: the fake claude runs on node, and node is not on PATH");

type Line = Record<string, unknown>;

/** Starts the fake as an sdk worker, writes `messages` one turn at a time; a process that exits ends it early. */
async function converse(
  options: Omit<FakeClaudeStreamOptions, "dir"> & { dir?: string },
  messages: string[],
  extra: { mcpConfig?: string; cwd?: string } = {},
) {
  const fake = writeFakeClaudeStream({ ...options, dir: folder("kodel-feed-bin-") });
  const child = spawn(
    fake.program,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--session-id",
      UUID,
      "--mcp-config",
      extra.mcpConfig ?? "{}",
      "--permission-mode",
      "dontAsk",
    ],
    {
      cwd: extra.cwd ?? process.cwd(),
      env: { PATH: process.env.PATH ?? "", KODEL_ENGINE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const lines: Line[] = [];
  let rest = "";
  let results = 0;
  let onResult: (() => void) | undefined;
  let exited = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    rest += chunk;
    let at = rest.indexOf("\n");
    while (at >= 0) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      try {
        const event = JSON.parse(line) as Line;
        lines.push(event);
        if (event.type === "result") {
          results++;
          onResult?.();
        }
      } catch {
        lines.push({ broken: line });
      }
      at = rest.indexOf("\n");
    }
  });
  const closed = new Promise<number | null>((done) =>
    child.on("close", (code) => {
      exited = true;
      onResult?.();
      done(code);
    }),
  );
  for (const [i, text] of messages.entries()) {
    if (exited) break;
    const ended = new Promise<void>((done) => {
      onResult = () => {
        if (results > i || exited) done();
      };
    });
    child.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: UUID })}\n`,
    );
    await ended;
  }
  if (!exited) child.stdin.end();
  const code = await closed;
  return { fake, lines, code };
}

const said = (lines: Line[]): string[] =>
  lines
    .filter((l) => l.type === "assistant")
    .flatMap((l) => (l.message as { content: { type: string; text?: string }[] }).content)
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "");

const toolUses = (lines: Line[]) =>
  lines
    .filter((l) => l.type === "assistant")
    .flatMap((l) =>
      (l.message as { content: { type: string; id?: string; name?: string }[] }).content
        .filter((c) => c.type === "tool_use")
        .map((c) => ({ id: c.id ?? "", name: c.name ?? "", parent: l.parent_tool_use_id })),
    );

describe("psjr the scenarios of the run feed", () => {
  test("psjr_every_feed_scenario_pipeline_parses_with_the_engine", () => {
    const names = FEED_SCENARIOS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of [
      "psjr",
      "question",
      "gate",
      "retry",
      "pause",
      "fork",
      "subagent",
      "gone",
      "denied",
      "stopped",
      "change",
      "all",
    ]) {
      expect(feedScenario(name)?.name).toBe(name);
    }
    for (const scenario of FEED_SCENARIOS) {
      const spec = parsePipeline(scenario.pipeline.yaml);
      expect(spec.name).toBe(scenario.pipeline.name);
      expect(scenario.covers.length).toBeGreaterThan(0);
      expect(scenario.guide.length).toBeGreaterThan(0);
      // A proposed pipeline is a whole pipeline too.
      const proposals = JSON.stringify(scenario.script).match(
        /"proposeChange":\{"pipeline":"((?:[^"\\]|\\.)*)"/g,
      );
      for (const found of proposals ?? []) {
        const yaml = JSON.parse(found.slice('"proposeChange":{"pipeline":'.length)) as string;
        expect(parsePipeline(yaml).name).toBe(scenario.pipeline.name);
      }
    }
  });

  nodeTest("psjr_the_fake_plays_every_scenario_script_without_a_server", async () => {
    for (const scenario of FEED_SCENARIOS) {
      const { lines, code } = await converse(
        { ...scenarioFake(scenario, { dir: "" }), mcp: false },
        [
          `Kodel run r_0abc123def_x1y2 exists for the task. Call pipeline_next_step.`,
          "how is it going?",
        ],
      );
      expect(code).toBe(0);
      expect(lines.filter((l) => l.type === "result")).toHaveLength(2);
      expect(lines.some((l) => "broken" in l)).toBe(false);
    }
  });

  nodeTest("psjr_fake_steps_subagent_pace_deny_fail_and_real_files", async () => {
    const work = folder("kodel-feed-work-");
    const turns: FakeClaudeTurn[] = [
      {
        pace: 5,
        steps: [
          { say: "one two three four five six seven" },
          {
            subagent: {
              title: "Explore",
              steps: [
                { say: "looking" },
                { tool: "Grep", input: { pattern: "x" }, output: "a:1:x" },
              ],
              result: "found it",
            },
          },
          { write: "out/a.txt", content: "first\n" },
          { edit: "out/a.txt", old: "first", new: "second" },
          { sh: "cat out/a.txt", description: "Show it" },
          { deny: "Bash", input: { command: "git push" } },
        ],
      },
      {
        match: "^fail",
        steps: [{ say: "trying" }, { fail: "the model is overloaded" }, { say: "never" }],
      },
      { match: "^(?!fail)", steps: [{ say: 'got "$MESSAGE"' }] },
    ];
    const { lines, code } = await converse({ turns }, ["go", "hello there", "fail now"], {
      cwd: work,
    });
    expect(code).toBe(0);
    // Paced text comes in pieces of a few words.
    const pieces = lines.filter((l) => l.type === "stream_event" && l.parent_tool_use_id === null);
    expect(pieces.length).toBeGreaterThan(2);
    // The subagent's events name its Task.
    const uses = toolUses(lines);
    const task = uses.find((u) => u.name === "Task");
    expect(task).toBeDefined();
    expect(uses.find((u) => u.name === "Grep")?.parent).toBe(task?.id);
    const results = lines.filter((l) => l.type === "result");
    expect(results).toHaveLength(3);
    // The file is real, and the Bash call shows its output.
    expect(readFileSync(join(work, "out", "a.txt"), "utf8")).toBe("second\n");
    expect(JSON.stringify(lines)).toContain('"content":"second"');
    // A refused tool is reported as claude reports it.
    expect(results[0]).toMatchObject({
      is_error: false,
      permission_denials: [expect.objectContaining({ tool_name: "Bash" })],
    });
    // Turns are chosen by their match: the person's message, then the failure.
    expect(said(lines)).toContain('got "hello there"');
    expect(results[2]).toMatchObject({ is_error: true, errors: ["the model is overloaded"] });
    expect(said(lines)).not.toContain("never");
  });
});

// ── a real run per scenario ─────────────────────────────────────────────────────

interface Played {
  calls: {
    name: string;
    key: string;
    answer: Record<string, unknown>;
    args: Record<string, unknown>;
  }[];
  lines: Line[];
  code: number | null;
  root: string;
}

/** The project of the scenario, a run started on it, then the scenario's agent told of the run, and `more` messages. */
async function playReal(scenario: FeedScenario, more: string[] = []): Promise<Played> {
  const root = folder("kodel-feed-project-");
  const state = folder("kodel-feed-state-");
  writeScenarioProject(root, scenario, { config: ["worktree:", "  mode: off"] });
  const mcpConfig = JSON.stringify({
    mcpServers: {
      kodel: {
        command: process.execPath,
        args: [MAIN, "--root", root, "mcp"],
        // The checks run outside an OS sandbox here, as in the other tests (`docs/sandbox.md`).
        env: { KODEL_STATE_DIR: state, KODEL_SANDBOX: "none" },
      },
    },
  });
  const options = scenarioFake(scenario, { dir: "" });
  const start: FakeClaudeTurn = {
    match: "^start",
    steps: [
      {
        kodel: "pipeline_start",
        args: { pipeline: scenario.pipeline.name, task: scenario.task.body, title: "greet" },
      },
    ],
  };
  const { fake, lines, code } = await converse(
    { ...options, turns: [start, ...(options.turns ?? [])] },
    ["start a run", "Kodel run $RUN exists: go.", ...more],
    { mcpConfig, cwd: root },
  );
  const calls = fake
    .events()
    .filter((e) => e.event === "kodel")
    .map((e) => {
      const answer = (e.answer ?? {}) as Record<string, unknown>;
      return {
        name: String(e.name),
        key: Object.keys(answer).filter((k) => k !== "ok")[0] ?? "",
        answer,
        args: (e.args ?? {}) as Record<string, unknown>,
      };
    });
  return { calls, lines, code, root };
}

const lastNext = (played: Played) =>
  played.calls.filter((c) => c.name === "pipeline_next_step").at(-1);
const reason = (played: Played) =>
  (lastNext(played)?.answer.waiting as { reason?: string } | undefined)?.reason;
const errors = (played: Played) => played.calls.filter((c) => c.answer.error !== undefined);
const scenario = (name: string): FeedScenario => {
  const found = feedScenario(name);
  if (found === undefined) throw new Error(`no scenario ${name}`);
  return found;
};

describe("psjr each scenario drives a real run", () => {
  // The run is not named in "Kodel run $RUN" above: the fake goes on with the run the start made.
  nodeTest(
    "psjr_scenario_question_asks_two_questions_and_waits",
    async () => {
      const played = await playReal(scenario("question"));
      expect(errors(played)).toEqual([]);
      const ask = played.calls.find((c) => c.name === "pipeline_ask");
      expect(ask?.args.questions as unknown[]).toHaveLength(2);
      expect(ask?.args.node_slug).toBe("design");
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_gate_stops_at_the_gate_and_answers_the_person",
    async () => {
      const played = await playReal(scenario("gate"), ["why keep hello()?"]);
      expect(errors(played)).toEqual([]);
      expect(reason(played)).toBe("gate");
      expect(said(played.lines).some((t) => t.includes('"why keep hello()?"'))).toBe(true);
      expect(readFileSync(join(played.root, "PLAN.md"), "utf8")).toContain(
        "Keep hello() as an alias",
      );
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_retry_fails_once_then_passes_to_the_end",
    async () => {
      const played = await playReal(scenario("retry"));
      const impl = played.calls.filter(
        (c) => c.name === "pipeline_complete_step" && c.args.node_slug === "impl",
      );
      expect(impl.map((c) => c.args.attempt)).toEqual([1, 2]);
      expect(lastNext(played)?.key).toBe("done");
    },
    90_000,
  );

  nodeTest(
    "psjr_scenario_pause_pauses_after_three_failures",
    async () => {
      const played = await playReal(scenario("pause"));
      const impl = played.calls.filter((c) => c.name === "pipeline_complete_step");
      expect(impl).toHaveLength(3);
      expect(reason(played)).toBe("paused");
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_fork_works_three_branches_by_workers_and_one_asks",
    async () => {
      const played = await playReal(scenario("fork"));
      expect(errors(played)).toEqual([]);
      const taken = played.calls.filter((c) => c.name === "pipeline_take_step");
      expect(taken.map((c) => c.args.node_slug).sort()).toEqual(["api", "docs", "ui"]);
      const ask = played.calls.find((c) => c.name === "pipeline_ask");
      expect(ask?.args.node_slug).toBe("ui");
      expect(typeof ask?.args.claim_token).toBe("string");
      // The workers' calls are under their Task.
      const tasks = toolUses(played.lines).filter((u) => u.name === "Task");
      expect(tasks).toHaveLength(3);
      const takes = toolUses(played.lines).filter((u) => u.name.endsWith("pipeline_take_step"));
      expect(takes.every((u) => tasks.some((t) => t.id === u.parent))).toBe(true);
      expect(reason(played)).toBe("question");
    },
    90_000,
  );

  nodeTest(
    "psjr_scenario_subagent_and_denied_finish_their_runs",
    async () => {
      for (const name of ["subagent", "denied"]) {
        const played = await playReal(scenario(name));
        expect(errors(played)).toEqual([]);
        expect(lastNext(played)?.key).toBe("done");
      }
    },
    90_000,
  );

  nodeTest(
    "psjr_scenario_stopped_leaves_the_step_then_hands_it_in_when_told",
    async () => {
      const played = await playReal(scenario("stopped"), ["go on"]);
      const completes = played.calls.filter((c) => c.name === "pipeline_complete_step");
      expect(completes).toHaveLength(1);
      // The first turn ended with no hand-in: the hand-in came in the turn of the person's message.
      const results = played.lines.filter((l) => l.type === "result");
      expect(results).toHaveLength(3);
      expect(lastNext(played)?.key).toBe("done");
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_change_proposes_and_the_run_waits",
    async () => {
      const played = await playReal(scenario("change"));
      expect(errors(played)).toEqual([]);
      expect(played.calls.some((c) => c.name === "pipeline_propose_change")).toBe(true);
      // The hand-in waits behind the change; the agent stops there and says so, without handing the step in again.
      const completes = played.calls.filter((c) => c.name === "pipeline_complete_step");
      expect(completes).toHaveLength(1);
      expect(completes[0]?.answer.next).toMatchObject({ waiting: { reason: "pipeline_changed" } });
      expect(said(played.lines).some((t) => t.includes("is at: waiting (pipeline_changed)"))).toBe(
        true,
      );
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_gone_exits_in_the_middle_of_the_step",
    async () => {
      const played = await playReal(scenario("gone"));
      expect(played.code).toBe(1);
      expect(played.calls.some((c) => c.name === "pipeline_complete_step")).toBe(false);
    },
    60_000,
  );

  nodeTest(
    "psjr_scenario_psjr_and_all_reach_their_first_gate",
    async () => {
      for (const name of ["psjr", "all"]) {
        const played = await playReal(scenario(name));
        expect(errors(played)).toEqual([]);
        expect(reason(played)).toBe("gate");
      }
    },
    120_000,
  );
});
