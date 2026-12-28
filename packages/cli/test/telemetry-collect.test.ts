import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalTaskAdapter, nodeProjectFolder, sessionPlace } from "@kodel-ai/local";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { nodeCollector } from "../src/telemetry/collect";
import { agentEnd, runResult } from "../src/telemetry/result";
import type { JournalLine } from "../src/telemetry/summary";

const T0 = Date.parse("2026-12-26T10:00:00.000Z");
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const feed = (...events: Record<string, unknown>[]): SessionEvent[] =>
  events.map((e, i) => ({ v: 2, id: "x", seq: i + 1, ts: T0, turn: 1, ...e }) as never);
const end = { event: "run_finished", ts: T0, status: "completed" };

describe("usage data: what a run left", () => {
  const of = (...journal: Record<string, unknown>[]) =>
    runResult(journal as unknown as JournalLine[], new Map([["land", "merge"]]));

  test("telemetry_a_result_is_the_furthest_the_run_got", () => {
    const changed = (bytes: number) => ({ event: "changes_recorded", changes: { bytes } });
    const pr = { event: "command_finished", result: { number: 7, url: "acme-secret" } };
    expect(of(end)).toBe("unknown");
    expect(of(end, changed(0))).toBe("no_changes");
    expect(of(end, changed(9))).toBe("uncommitted");
    expect(of({ ...end, commits: ["a"] }, changed(9))).toBe("committed");
    expect(of({ ...end, repos: { api: { commits: ["a"] } } })).toBe("committed");
    expect(of(pr, { ...end, commits: ["a"] })).toBe("pull_request");
    expect(of(pr, { event: "node_finished", node: "land", outcome: "passed" }, end)).toBe("merged");
    expect(of(pr, { event: "node_finished", node: "land", outcome: "conflicts" }, end)).toBe(
      "pull_request",
    );
  });

  test("telemetry_a_merge_the_node_saw_after_the_end_counts_and_one_closed_task_alone_does_not", () => {
    const closed = { event: "task_link", what: "closed" };
    expect(of({ ...end, commits: ["a"] }, { ...closed, prs: [{ number: 7 }] })).toBe("merged");
    expect(of({ ...end, commits: ["a"] }, closed)).toBe("committed");
  });
});

describe("usage data: how an agent ended", () => {
  const started = { type: "turn.started", origin: "engine" };
  const over = { state: "exited", exitCode: 1, since: T0 } as const;

  test("telemetry_an_end_is_told_by_its_record_and_the_engines_own_errors", () => {
    expect(agentEnd({ ...over, exitCode: 0 }, [])).toBe("done");
    expect(agentEnd(over, [])).toBe("failed");
    expect(agentEnd({ state: "lost" }, [])).toBe("lost");
    expect(agentEnd({ state: "killed", stoppedBy: "person" }, [])).toBe("stopped");
    expect(agentEnd({ state: "killed", stoppedBy: "finish" }, [])).toBe("done");
    const error = (message: string) => feed(started, { type: "error", message });
    expect(agentEnd(over, error("Claude AI usage limit reached|1798300000"))).toBe("limit");
    expect(agentEnd(over, error("Invalid API key · Please run /login"))).toBe("signed_out");
  });

  test("telemetry_what_an_agent_wrote_is_no_sign_in_error", () => {
    const said = { type: "message.completed", text: "The test expects 'not logged in'." };
    const events = feed(started, said, { type: "turn.completed", status: "ok" });
    expect(agentEnd({ ...over, exitCode: 0 }, events)).toBe("done");
  });
});

test("telemetry_the_collector_reads_tasks_agents_and_engines_since_the_answer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-collect-")));
  made.push(dir);
  const base = join(dir, "base");
  const root = join(dir, "project");
  mkdirSync(root);
  const folder = nodeProjectFolder(base, "acme");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(base, "projects.yaml"),
    `version: 3\nprojects:\n  - id: acme\n    uuid: 00000000-0000-7000-8000-000000000001\n    path: ${root}\n`,
  );
  const task = async (at: number, by?: "agent") => {
    const tasks = new LocalTaskAdapter({ storeRoot: folder, clock: () => at, random: Math.random });
    return tasks.create({ title: "acme-secret", ...(by === undefined ? {} : { created_by: by }) });
  };
  await task(T0 - 1000);
  await task(T0 + 1000);
  await task(T0 + 2000, "agent");
  const session = (at: number) => {
    const id = `a_${at.toString(36).padStart(9, "0")}_0000`;
    const place = join(sessionPlace({ base, root }).dir, id);
    mkdirSync(place, { recursive: true });
    const write = (name: string, record: object) =>
      writeFileSync(join(place, name), JSON.stringify({ v: 2, ...record }));
    const spec = { argv: ["x"], cwd: root, mode: "sdk", envNames: [] };
    write("session.json", { id, mode: "sdk", spec, started: at, root, epoch: 1 });
    write("agent.json", { engine: "claude" });
    write("status.json", { state: "exited", by: "holder", exitCode: 1, since: at + 1 });
  };
  session(T0 - 1000);
  session(T0 + 1000);
  const collect = nodeCollector({
    base,
    env: {},
    engines: async () => ({
      claude: { installed: true, signed_in: "no" },
      codex: { installed: false, signed_in: "unknown" },
      opencode: { installed: true, signed_in: "unknown" },
    }),
  });
  const node = await collect.node(T0, T0 - 5000);
  expect(node.tasks.map((t) => t.what).sort()).toEqual(["agent", "person"]);
  expect(node.agents).toEqual([{ at: T0 + 1001, end: "failed" }]);
  expect(node.engines).toEqual({ found: ["claude", "opencode"], signedOut: ["claude"] });
});
