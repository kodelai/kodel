import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunTaskLink,
  PipelineService,
  type RunState,
  type RunTaskLink,
  summarizeRun,
  type Task,
  type TaskAdapter,
  TaskService,
} from "@kodel-ai/pipeline-core";
import { registerPipelineTools } from "@kodel-ai/pipeline-core/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  fileQueuePort,
  holdTurnedDownTask,
  LocalPipelineHost,
  LocalTaskAdapter,
  MERGE_WATCH_DAYS,
  mergeWatchBackOff,
  newMergeWatchMemory,
  openTaskService,
  queueFile,
  settleMergedRuns,
} from "../src";
import { writeTaskSettings } from "./helpers/task-settings";

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const ONE_STEP = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "",
].join("\n");
const WITH_GATE = [
  "name: gated",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "  - slug: review",
  "    kind: human",
  "    prompt: look at it",
  "edges:",
  "  - { from: write, to: review }",
  "  - { from: review, to: write, when: rejected }",
  "",
].join("\n");

async function config(mode: string | undefined) {
  const lines = ["worktree:", "  mode: off"];
  if (mode !== undefined) lines.push("tasks:", "  on_run:", `    mode: ${mode}`);
  await writeFile(join(dir, ".kodel", "config.yaml"), `${lines.join("\n")}\n`);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-runtask-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), ONE_STEP);
  await writeFile(join(dir, ".kodel", "pipelines", "gated.yaml"), WITH_GATE);
  await config(undefined);
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  await writeTaskSettings(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const storeRoot = () => join(dir, ".kodel");

/** An MCP client on a host; `link` replaces the tie the config asks for. */
async function connect(
  options: { link?: RunTaskLink; taskKey?: boolean; warn?: (line: string) => void } = {},
) {
  const host = new LocalPipelineHost({
    root: dir,
    heartbeatMs: 0,
    ...(options.link === undefined ? {} : { runTaskLink: options.link }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
  });
  const server = new McpServer({ name: "kodel-test", version: "0.0.0" });
  registerPipelineTools(server, new PipelineService(host, { waitBudgetMs: 10_000 }), {
    taskLink: options.taskKey !== false,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse(((result.content as { text: string }[])[0] as { text: string }).text);
    return { body, isError: result.isError === true };
  };
  const tools = async () => (await client.listTools()).tools;
  return { host, call, tools, close: () => Promise.all([client.close(), server.close()]) };
}

async function tasks() {
  const opened = await openTaskService({ storeRoot: storeRoot() });
  const { service } = opened;
  const create = async (title = "a task") => {
    const made = await service.create({ title });
    if (!made.ok) throw new Error(JSON.stringify(made));
    return (made.task as Task).key;
  };
  const get = async (key: string) => {
    const got = await service.get({ key });
    if (!got.ok) throw new Error(JSON.stringify(got));
    return got.task as Task;
  };
  return { service, create, get, link: opened.runLink };
}

const stateOf = async (runId: string) =>
  JSON.parse(await readFile(join(dir, ".kodel", "runs", runId, "state.json"), "utf8")) as RunState;
const journalOf = async (runId: string) =>
  (await readFile(join(dir, ".kodel", "runs", runId, "journal.jsonl"), "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { event: string; [k: string]: unknown });
const taskNotes = async (runId: string) =>
  (await journalOf(runId)).filter((r) => r.event === "task_link");

async function finish(
  c: Awaited<ReturnType<typeof connect>>,
  runId: string,
  node = "write",
): Promise<void> {
  const done = await c.call("pipeline_complete_step", {
    run_id: runId,
    node_slug: node,
    attempt: 1,
  });
  expect(done.body.ok).toBe(true);
  await (await c.host.open(runId))?.waitForRest(10_000);
}

/** The local adapter with some calls made to fail. */
function flaky(fail: { get?: boolean; update?: boolean }): TaskAdapter {
  const real = new LocalTaskAdapter({
    storeRoot: storeRoot(),
    prefix: "KDL",
    clock: Date.now,
    random: Math.random,
  });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if ((prop === "get" && fail.get) || (prop === "update" && fail.update)) {
        return async () => {
          throw new Error("the tracker is down");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("a run tied to a task", () => {
  test("run_task_auto_links_and_sets_progress_at_start", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const started = await c.call("pipeline_start", {
      task: "work on it",
      pipeline: "demo",
      task_key: key,
    });
    expect(started.body).toMatchObject({ ok: true, task: { key } });
    const runId = started.body.run_id as string;

    const task = await t.get(key);
    expect(task.state).toBe("progress");
    expect(task.runs).toEqual([runId]);
    expect((await stateOf(runId)).taskKey).toBe(key);
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked"]);
    await c.close();
  });

  test("f22_a_run_of_a_task_keeps_the_tasks_title_with_it", async () => {
    const t = await tasks();
    const key = await t.create("Add truncate(text, max)");
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "work on it", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    const meta = JSON.parse(
      await readFile(join(dir, ".kodel", "runs", runId, "meta.json"), "utf8"),
    ) as { taskTitle?: string; slug?: string };
    expect(meta.taskTitle).toBe("Add truncate(text, max)");
    expect(meta.slug).toBe("work-on-it");
    // A run with no task has no task title.
    const free = (await c.call("pipeline_start", { task: "other work", pipeline: "demo" })).body
      .run_id as string;
    const freeMeta = JSON.parse(
      await readFile(join(dir, ".kodel", "runs", free, "meta.json"), "utf8"),
    ) as { taskTitle?: string };
    expect(freeMeta.taskTitle).toBeUndefined();
    await c.close();
  });

  test("f22_a_secret_in_the_tasks_title_is_masked_in_the_runs_meta", async () => {
    // A tracker gives a task's title as its source keeps it (an issue written on GitHub): the adapter, not the
    // service that would redact a title it creates, makes this one.
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const adapter = new LocalTaskAdapter({
      storeRoot: storeRoot(),
      prefix: "KDL",
      clock: Date.now,
      random: Math.random,
    });
    const key = (await adapter.create({ title: `Rotate ${token} now` })).key;
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "rotate it", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    const raw = await readFile(join(dir, ".kodel", "runs", runId, "meta.json"), "utf8");
    expect(raw).not.toContain(token);
    const meta = JSON.parse(raw) as { taskTitle?: string };
    expect(meta.taskTitle).toMatch(/^Rotate .+ now$/);
    await c.close();
  });

  test("run_task_auto_closes_task_when_run_completes", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await finish(c, runId);

    const task = await t.get(key);
    expect(task.state).toBe("done");
    expect(task.comment).toContain(runId);
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "closed"]);
    await c.close();
  });

  test("run_task_auto_closes_when_person_approves_the_last_gate_in_cli", async () => {
    const t = await tasks();
    const key = await t.create();
    const agent = await connect();
    const runId = (
      await agent.call("pipeline_start", { task: "gated work", pipeline: "gated", task_key: key })
    ).body.run_id as string;
    await finish(agent, runId);
    expect((await t.get(key)).state).toBe("progress");

    // The person decides in the CLI: another process, another host, no MCP.
    const cli = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const run = await cli.open(runId);
    const decision = await run?.decideHuman({ node: "review", attempt: 1 }, "approved");
    expect(decision?.ok).toBe(true);

    expect((await t.get(key)).state).toBe("done");
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "closed"]);
    await agent.close();
  });

  test("run_task_f10_a_canceled_run_gives_its_task_back_to_the_backlog", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await (await c.host.open(runId))?.cancel();

    // F10 of the GitHub e2e: the task is back in the Backlog, ready to start again, not "in progress".
    const task = await t.get(key);
    expect(task.state).toBe("todo");
    expect(task.comment).toContain("canceled: the task is open again");
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "commented"]);
    await c.close();
  });

  test("run_task_ask_links_at_start_and_hints_at_done_without_closing", async () => {
    await config("ask");
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    expect((await t.get(key)).state).toBe("progress");
    await finish(c, runId);

    expect((await t.get(key)).state).toBe("progress");
    const next = await c.call("pipeline_next_step", { run_id: runId });
    expect(next.body.next?.done ?? next.body.done).toBeDefined();
    expect(JSON.stringify(next.body)).toContain(`task ${key}`);
    expect(JSON.stringify(next.body)).toContain("task_update");
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "hinted"]);
    await c.close();
  });

  test("run_task_disabled_has_no_task_key_and_touches_nothing", async () => {
    await config("disabled");
    const t = await tasks();
    expect(t.link).toBeUndefined();
    const key = await t.create();
    const c = await connect({ taskKey: false });
    const start = (await c.tools()).find((tool) => tool.name === "pipeline_start");
    expect(Object.keys(start?.inputSchema.properties ?? {})).not.toContain("task_key");

    // A host that is asked anyway refuses, instead of silently not tying.
    const direct = await c.host
      .start({ pipeline: "demo", task: "work", restart: false, task_key: key })
      .catch((error: { code: string }) => error);
    expect((direct as { code: string }).code).toBe("INVALID_ARGUMENTS");
    expect((await t.get(key)).state).toBe("todo");
    await c.close();
  });

  test("run_task_key_is_offered_only_when_the_server_can_tie_runs", async () => {
    const withLink = await connect();
    const offered = (await withLink.tools()).find((tool) => tool.name === "pipeline_start");
    expect(Object.keys(offered?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["task_key", "restart_task"]),
    );
    await withLink.close();
  });

  test("run_task_start_without_task_key_changes_nothing", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const started = await c.call("pipeline_start", { task: "plain", pipeline: "demo" });
    expect(started.body.task).toBeUndefined();
    const runId = started.body.run_id as string;
    await finish(c, runId);
    expect((await stateOf(runId)).taskKey).toBeUndefined();
    expect(await taskNotes(runId)).toEqual([]);
    expect((await t.get(key)).state).toBe("todo");
    await c.close();
  });

  test("run_task_unknown_task_fails_and_leaves_no_run", async () => {
    await tasks();
    const c = await connect();
    const started = await c.call("pipeline_start", {
      task: "work",
      pipeline: "demo",
      task_key: "KDL-ZZZZ",
    });
    expect(started.body).toMatchObject({ ok: false, code: "TASK_NOT_FOUND" });
    expect(await readdir(join(dir, ".kodel", "runs")).catch(() => [])).toEqual([]);
    await c.close();
  });
});

describe("a task that is already done", () => {
  async function doneTask() {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const first = (
      await c.call("pipeline_start", { task: "first go", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await finish(c, first);
    expect((await t.get(key)).state).toBe("done");
    return { t, key, c, first };
  }

  test("run_task_already_done_fails_and_leaves_no_new_run", async () => {
    const { t, key, c, first } = await doneTask();
    const again = await c.call("pipeline_start", {
      task: "second go",
      pipeline: "demo",
      task_key: key,
    });
    expect(again.body).toMatchObject({ ok: false, code: "TASK_ALREADY_DONE" });
    expect(again.body.message).toContain(key);
    expect(again.body.message).toContain(first);
    expect(again.body.message).toContain("restart_task");
    expect(await readdir(join(dir, ".kodel", "runs"))).toEqual([first]);
    expect((await t.get(key)).state).toBe("done");
    await c.close();
  });

  test("run_task_restart_task_moves_back_to_progress_and_keeps_old_runs", async () => {
    const { t, key, c, first } = await doneTask();
    const again = await c.call("pipeline_start", {
      task: "second go",
      pipeline: "demo",
      task_key: key,
      restart_task: true,
    });
    expect(again.body).toMatchObject({ ok: true, task: { key, restarted: true } });
    const second = again.body.run_id as string;
    const task = await t.get(key);
    expect(task.state).toBe("progress");
    expect(task.runs).toEqual([first, second]);
    expect(task.comment).toContain(`restarted by run ${second}`);
    expect((await taskNotes(second)).map((r) => r.what)).toEqual(["restarted"]);
    // A person reading the report sees that the task had been done before.
    const report = summarizeRun(await stateOf(second), (await journalOf(second)) as never);
    expect(report.tracker_task).toEqual({ key, restarted: true });
    await c.close();
  });

  test("run_task_restart_task_starts_a_new_run_even_for_the_same_task_text", async () => {
    const { key, c, first } = await doneTask();
    const again = await c.call("pipeline_start", {
      task: "first go",
      pipeline: "demo",
      task_key: key,
      restart_task: true,
    });
    expect(again.body.ok).toBe(true);
    expect(again.body.run_id).not.toBe(first);
    expect(again.body.terminal).toBe(false);
    await c.close();
  });

  test("run_task_declined_is_blocked_like_done", async () => {
    const t = await tasks();
    const key = await t.create();
    const declined = await t.service.update({ key, status: "declined", comment: "not needed" });
    expect(declined.ok).toBe(true);
    const c = await connect();
    const started = await c.call("pipeline_start", {
      task: "work",
      pipeline: "demo",
      task_key: key,
    });
    expect(started.body).toMatchObject({ ok: false, code: "TASK_ALREADY_DONE" });
    await c.close();
  });
});

describe("a tracker that fails", () => {
  test("run_task_adapter_failure_at_start_is_a_warning_and_the_run_goes_on", async () => {
    const t = await tasks();
    const key = await t.create();
    const link = createRunTaskLink(new TaskService(flaky({ update: true })), "auto");
    const c = await connect({ link });
    const started = await c.call("pipeline_start", {
      task: "work",
      pipeline: "demo",
      task_key: key,
    });
    expect(started.body.ok).toBe(true);
    expect(started.body.task.warning).toContain("the tracker is down");
    expect(started.body.next.node.slug).toBe("write");
    const runId = started.body.run_id as string;
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["failed"]);
    await c.close();
  });

  test("run_task_adapter_failure_at_the_end_does_not_change_how_the_run_ended", async () => {
    const t = await tasks();
    const key = await t.create();
    const ok = createRunTaskLink(new TaskService(flaky({})), "auto");
    const c1 = await connect({ link: ok });
    const runId = (
      await c1.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await c1.close();

    const down = createRunTaskLink(new TaskService(flaky({ get: true })), "auto");
    const c2 = await connect({ link: down });
    await finish(c2, runId);
    expect((await stateOf(runId)).status).toBe("completed");
    expect((await t.get(key)).state).toBe("progress");
    const notes = await taskNotes(runId);
    expect(notes.at(-1)).toMatchObject({ what: "failed" });
    expect(String(notes.at(-1)?.note)).toContain("the tracker is down");
    await c2.close();
  });
});

describe("a run that leaves its pull request open (F13 of the GitHub e2e)", () => {
  const PR = {
    host: "github.com",
    repo: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
  };

  const PR2 = { ...PR, number: 8, url: "https://github.com/acme/app/pull/8" };

  /** A run whose code-host tool opened draft pull requests, completed. */
  async function completedWithPr(
    t: Awaited<ReturnType<typeof tasks>>,
    prs = [PR],
    options: Parameters<typeof connect>[0] = {},
  ) {
    const key = await t.create();
    const c = await connect(options);
    const runId = (
      await c.call("pipeline_start", { task: `work on ${key}`, pipeline: "demo", task_key: key })
    ).body.run_id as string;
    const run = await c.host.open(runId);
    for (const pr of prs) {
      await run?.notePluginToolCall({
        node: "write",
        attempt: 1,
        plugin: "github",
        tool: "pr_open",
        ok: true,
        durationMs: 5,
        effects: { methods: [], wrote: false, pushed: true },
        result: { pull_request: { ...pr, draft: true } },
      });
    }
    await finish(c, runId);
    return { key, runId, c };
  }

  /** The watch's input on a host, with the code host's answers given by `state`; counts what it asked. */
  function watchOf(
    c: Awaited<ReturnType<typeof connect>>,
    state: (pr: { number: number }) => "open" | "merged" | "closed" | undefined,
    now = Date.now,
  ) {
    const counts = { readers: 0, closed: 0, asked: 0 };
    const input = {
      runSummaries: () => c.host.runSummaries(),
      open: async (id: string) => (await c.host.open(id)) ?? undefined,
      reader: async () => {
        counts.readers += 1;
        return {
          read: async (pr: { number: number }) => {
            counts.asked += 1;
            return state(pr);
          },
          close: async () => {
            counts.closed += 1;
          },
        };
      },
      now,
    };
    return { input, counts };
  }

  test("f13_a_completed_run_with_an_open_pull_request_leaves_the_task_in_progress", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    expect((await stateOf(runId)).status).toBe("completed");
    const task = await t.get(key);
    expect(task.state).toBe("progress");
    expect(task.comment).toContain("the task closes when it merges");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "awaits_merge", prs: [PR] });
    await c.close();
  });

  test("f13_the_merge_of_the_pull_request_closes_the_task", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    // Still open, or the host cannot say: nothing changes, and the next look asks again.
    expect(await settleMergedRuns(watchOf(c, () => "open").input)).toEqual([]);
    expect(await settleMergedRuns(watchOf(c, () => undefined).input)).toEqual([]);
    expect((await t.get(key)).state).toBe("progress");
    const lines = await settleMergedRuns(watchOf(c, () => "merged").input);
    expect(lines).toEqual([
      `task ${key}: the pull request of run ${runId} merged; the task is closed`,
    ]);
    const task = await t.get(key);
    expect(task.state).toBe("done");
    expect(task.comment).toContain("pull request merged");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "closed" });
    // Settled: never asked again.
    const again = watchOf(c, () => "merged");
    await settleMergedRuns(again.input);
    expect(again.counts.asked).toBe(0);
    expect(again.counts.readers).toBe(0);
    expect((await stateOf(runId)).status).toBe("completed");
    expect(await (await c.host.open(runId))?.sealStatus()).toBe("sealed");
    await c.close();
  });

  test("f13_pull_requests_all_closed_without_a_merge_give_the_task_back_to_the_backlog", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    // F25: the node holds the task in its Queue (the real file and lock) before it gives it back.
    const queueBase = join(dir, "node-base");
    const queue = fileQueuePort(queueBase, async () => "projects/p");
    const lines = await settleMergedRuns({
      ...watchOf(c, () => "closed").input,
      hold: (k, r) => holdTurnedDownTask(queue, k, r),
    });
    const record = JSON.parse(await readFile(queueFile(queueBase, "projects/p"), "utf8"));
    expect(record.hold).toEqual([expect.objectContaining({ key, why: "pr_closed", run: runId })]);
    expect(lines).toEqual([
      `task ${key}: the pull requests of run ${runId} were closed without merging; the task is open again`,
    ]);
    const task = await t.get(key);
    expect(task.state).toBe("todo");
    expect(task.comment).toContain("closed without merging");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "commented", prs: [PR] });
    await c.close();
  });

  test("f25_a_hold_that_fails_leaves_the_run_unsettled_and_the_next_look_tries_again", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    const failing = await settleMergedRuns({
      ...watchOf(c, () => "closed").input,
      hold: async () => {
        throw new Error("the queue is locked");
      },
    });
    expect(failing).toEqual([
      `task ${key}: the pull requests of run ${runId} were closed without merging, but the task could not be held (the queue is locked); tried again later`,
    ]);
    // Nothing given back unheld: the task is still in progress and the run still waits for its pull request.
    expect((await t.get(key)).state).toBe("progress");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "awaits_merge" });
    const held: string[] = [];
    await settleMergedRuns({
      ...watchOf(c, () => "closed").input,
      hold: async (k, r) => {
        held.push(`${k} ${r}`);
      },
    });
    expect(held).toEqual([`${key} ${runId}`]);
    expect((await t.get(key)).state).toBe("todo");
    await c.close();
  });

  test("f29_a_server_that_leaves_waits_for_the_note_of_the_end_of_its_run", async () => {
    const t = await tasks();
    const real = t.link;
    if (real === undefined) throw new Error("no tie to the tracker");
    // The tracker answers slowly, as GitHub does: the server is told to leave while the end is being told.
    let release = () => {};
    const told = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = () => {};
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const link: RunTaskLink = {
      ...real,
      end: async (...args) => {
        asked();
        await told;
        return real.end(...args);
      },
    };
    const key = await t.create();
    const c = await connect({ link });
    const runId = (
      await c.call("pipeline_start", { task: `work on ${key}`, pipeline: "demo", task_key: key })
    ).body.run_id as string;
    const run = await c.host.open(runId);
    await run?.notePluginToolCall({
      node: "write",
      attempt: 1,
      plugin: "github",
      tool: "pr_open",
      ok: true,
      durationMs: 5,
      effects: { methods: [], wrote: false, pushed: true },
      result: { pull_request: { ...PR, draft: true } },
    });
    const ending = c.call("pipeline_complete_step", {
      run_id: runId,
      node_slug: "write",
      attempt: 1,
    });
    await reached;
    expect((await stateOf(runId)).status).toBe("completed");
    // The patch of the run is written by then: only the tracker is still being told.
    for (let i = 0; i < 100; i++) {
      if ((await journalOf(runId)).some((r) => r.event === "changes_recorded")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // What `kodel mcp` does when its agent goes: it waits for the end of the run, then exits.
    const leaving = c.host.settle(10_000);
    setTimeout(release, 300);
    await leaving;
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "awaits_merge", prs: [PR] });
    await ending;
    await c.close();
  });

  test("f29_a_lost_note_of_the_end_is_said_and_the_watch_finds_the_pull_request_itself", async () => {
    const t = await tasks();
    const real = t.link;
    if (real === undefined) throw new Error("no tie to the tracker");
    // The tracker is told, and then the note cannot be written (the process is gone, in the e2e).
    const link: RunTaskLink = {
      ...real,
      end: async (...args) => {
        await real.end(...args);
        throw new Error("the note could not be written");
      },
    };
    const warned: string[] = [];
    const { key, runId, c } = await completedWithPr(t, [PR], {
      link,
      warn: (line) => warned.push(line),
    });
    expect(warned).toEqual([
      `the end of run ${runId} was not noted for task ${key}: the note could not be written`,
    ]);
    expect((await t.get(key)).comment).toContain("the task closes when it merges");
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked"]);
    // Right after the end the note may still be on its way: the watch does not guess yet.
    const early = watchOf(c, () => "merged");
    expect(await settleMergedRuns(early.input)).toEqual([]);
    expect(early.counts.asked).toBe(0);
    // Later the journal's own pull request, open when the run ended, is what the task waits for.
    const ended = (await stateOf(runId)).finishedAt ?? 0;
    const late = watchOf(
      c,
      () => "merged",
      () => ended + 3 * 60_000,
    );
    expect(await settleMergedRuns(late.input)).toEqual([
      `task ${key}: the pull request of run ${runId} merged; the task is closed`,
    ]);
    expect((await t.get(key)).state).toBe("done");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "closed", prs: [PR] });
    await c.close();
  });

  test("f29_a_lost_note_is_not_replaced_where_the_task_would_not_have_waited_for_the_merge", async () => {
    const t = await tasks();
    const real = t.link;
    if (real === undefined) throw new Error("no tie to the tracker");
    // `on_run.mode: ask` leaves the task to the person at the end: a lost note there named no pull request.
    const link: RunTaskLink = {
      ...real,
      mode: "ask",
      end: async () => {
        throw new Error("gone");
      },
    };
    const { runId, c } = await completedWithPr(t, [PR], { link });
    const ended = (await stateOf(runId)).finishedAt ?? 0;
    const late = watchOf(
      c,
      () => "closed",
      () => ended + 3 * 60_000,
    );
    const held: string[] = [];
    expect(await settleMergedRuns({ ...late.input, hold: async (k) => void held.push(k) })).toEqual(
      [],
    );
    expect(late.counts.asked).toBe(0);
    expect(held).toEqual([]);
    await c.close();
  });

  test("f29_a_note_that_comes_after_the_watch_settled_the_run_is_not_written", async () => {
    const t = await tasks();
    const real = t.link;
    if (real === undefined) throw new Error("no tie to the tracker");
    let release = () => {};
    const told = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = () => {};
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const link: RunTaskLink = {
      ...real,
      end: async (...args) => {
        asked();
        await told;
        return real.end(...args);
      },
    };
    const key = await t.create();
    const c = await connect({ link });
    const runId = (
      await c.call("pipeline_start", { task: `work on ${key}`, pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await (await c.host.open(runId))?.notePluginToolCall({
      node: "write",
      attempt: 1,
      plugin: "github",
      tool: "pr_open",
      ok: true,
      durationMs: 5,
      effects: { methods: [], wrote: false, pushed: true },
      result: { pull_request: { ...PR, draft: true } },
    });
    const ending = c.call("pipeline_complete_step", {
      run_id: runId,
      node_slug: "write",
      attempt: 1,
    });
    await reached;
    // The tracker is slow past the grace: the watch takes the pull request from the journal and closes the task.
    const ended = (await stateOf(runId)).finishedAt ?? 0;
    const late = watchOf(
      c,
      () => "merged",
      () => ended + 3 * 60_000,
    );
    expect(await settleMergedRuns(late.input)).toHaveLength(1);
    release();
    await ending;
    await (await c.host.open(runId))?.waitForRest(10_000);
    await c.host.settle(10_000);
    // The late end writes no `awaits_merge` after the watch's note, so a later look never settles the run again.
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "closed"]);
    expect((await t.get(key)).state).toBe("done");
    await c.close();
  });

  test("f29_a_run_whose_end_was_noted_is_never_read_from_its_journal_again", async () => {
    const t = await tasks();
    const { runId, c } = await completedWithPr(t);
    const ended = (await stateOf(runId)).finishedAt ?? 0;
    const first = watchOf(
      c,
      () => "merged",
      () => ended + 3 * 60_000,
    );
    expect(await settleMergedRuns(first.input)).toHaveLength(1);
    // Settled: its last `task_link` is after the end, so the pull request is not taken from the journal again.
    const again = watchOf(
      c,
      () => "merged",
      () => ended + 4 * 60_000,
    );
    expect(await settleMergedRuns(again.input)).toEqual([]);
    expect(again.counts.asked).toBe(0);
    await c.close();
  });

  test("f13_a_closed_pull_request_beside_an_open_one_keeps_the_run_watched", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t, [PR, PR2]);
    // #7 closed, #8 still open: the run is not settled; a reopened #7 would be read again too.
    expect(
      await settleMergedRuns(watchOf(c, (pr) => (pr.number === 7 ? "closed" : "open")).input),
    ).toEqual([]);
    expect((await t.get(key)).state).toBe("progress");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "awaits_merge" });
    const lines = await settleMergedRuns(
      watchOf(c, (pr) => (pr.number === 7 ? "closed" : "merged")).input,
    );
    expect(lines).toEqual([
      `task ${key}: the pull request of run ${runId} merged; the task is closed`,
    ]);
    const task = await t.get(key);
    expect(task.state).toBe("done");
    expect(task.comment).toContain("closed without merging: https://github.com/acme/app/pull/7");
    await c.close();
  });

  test("f13_a_merge_leaves_the_task_to_the_person_when_on_run_mode_is_ask", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    await c.close();
    await config("ask");
    const asking = await connect();
    const lines = await settleMergedRuns(watchOf(asking, () => "merged").input);
    expect(lines).toEqual([
      `task ${key}: the pull request of run ${runId} merged; the task is left to the person`,
    ]);
    const task = await t.get(key);
    expect(task.state).toBe("progress");
    expect(task.comment).toContain("pull request merged");
    expect((await taskNotes(runId)).at(-1)).toMatchObject({ what: "hinted" });
    await asking.close();
  });

  test("f13_one_look_opens_one_reader_and_older_runs_are_asked_less_often", async () => {
    const t = await tasks();
    const first = await completedWithPr(t);
    await first.c.close();
    const { c } = await completedWithPr(t, [PR2]);
    const memory = newMergeWatchMemory();
    let now = Date.now();
    const look = watchOf(
      c,
      () => "open",
      () => now,
    );
    await settleMergedRuns({ ...look.input, memory });
    expect(look.counts).toEqual({ readers: 1, closed: 1, asked: 2 });
    // Within the back-off nothing is read; after it, both runs are asked again.
    now += 30_000;
    await settleMergedRuns({ ...look.input, memory });
    expect(look.counts.asked).toBe(2);
    now += 31_000;
    await settleMergedRuns({ ...look.input, memory });
    expect(look.counts.asked).toBe(4);
    expect(mergeWatchBackOff(0)).toBe(60_000);
    expect(mergeWatchBackOff(2 * 3_600_000)).toBe(5 * 60_000);
    expect(mergeWatchBackOff(2 * 86_400_000)).toBe(30 * 60_000);
    await c.close();
  });

  test("f13_a_run_past_the_watch_says_in_its_journal_that_it_is_not_watched_any_more", async () => {
    const t = await tasks();
    const { key, runId, c } = await completedWithPr(t);
    const later = Date.now() + (MERGE_WATCH_DAYS + 1) * 86_400_000;
    const look = watchOf(
      c,
      () => "merged",
      () => later,
    );
    const lines = await settleMergedRuns(look.input);
    expect(lines).toEqual([
      `task ${key}: stopped watching the pull requests of run ${runId} after ${MERGE_WATCH_DAYS} days; the task is left as it is`,
    ]);
    expect(look.counts.asked).toBe(0);
    expect((await t.get(key)).state).toBe("progress");
    const note = (await taskNotes(runId)).at(-1);
    expect(note).toMatchObject({ what: "commented", prs: [PR] });
    expect(String(note?.note)).toContain("stopped watching the pull requests");
    // Not watched any more: the next look does not even ask.
    const next = watchOf(
      c,
      () => "merged",
      () => later,
    );
    expect(await settleMergedRuns(next.input)).toEqual([]);
    expect(next.counts.readers).toBe(0);
    await c.close();
  });

  test("f13_a_run_whose_pull_request_merged_in_the_run_closes_the_task_at_its_end", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = (
      await c.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    await (await c.host.open(runId))?.notePluginToolCall({
      node: "write",
      attempt: 1,
      plugin: "github",
      tool: "pr_status",
      ok: true,
      durationMs: 5,
      effects: { methods: [], wrote: false, pushed: false },
      result: { pull_request: { ...PR, state: "merged" } },
    });
    await finish(c, runId);
    expect((await t.get(key)).state).toBe("done");
    await c.close();
  });
});

describe("how the end of a run is told to the task", () => {
  test("run_task_the_tracker_is_called_outside_the_lock_and_the_run_stays_sealed", async () => {
    const t = await tasks();
    const key = await t.create();
    const real = createRunTaskLink(t.service, "auto");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const inEnd = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const slow: RunTaskLink = {
      mode: real.mode,
      prepare: real.prepare,
      begin: real.begin,
      resolve: real.resolve,
      attach: real.attach,
      end: async (...args) => {
        reached();
        await gate;
        return real.end(...args);
      },
    };
    const c = await connect({ link: slow });
    const runId = (
      await c.call("pipeline_start", { task: "work", pipeline: "demo", task_key: key })
    ).body.run_id as string;
    const completing = c.call("pipeline_complete_step", {
      run_id: runId,
      node_slug: "write",
      attempt: 1,
    });
    await inEnd;

    // The tracker is still busy, and the run is already over, sealed and free for other readers.
    const run = await c.host.open(runId);
    expect((await run?.state())?.status).toBe("completed");
    expect(await run?.sealStatus()).toBe("sealed");
    expect((await t.get(key)).state).toBe("progress");

    release();
    await completing;
    expect((await t.get(key)).state).toBe("done");
    expect((await taskNotes(runId)).map((r) => r.what)).toEqual(["linked", "closed"]);
    expect(await run?.sealStatus()).toBe("sealed");
    expect(await run?.integrityStatus()).toBe("ok");
    await c.close();
  });
});

describe("starting with a task key", () => {
  test("run_task_restart_task_without_task_key_is_refused_and_forces_nothing", async () => {
    const c = await connect();
    const first = (await c.call("pipeline_start", { task: "same text", pipeline: "demo" })).body
      .run_id as string;
    await finish(c, first);
    const refused = await c.call("pipeline_start", {
      task: "same text",
      pipeline: "demo",
      restart_task: true,
    });
    expect(refused.body).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(await readdir(join(dir, ".kodel", "runs"))).toEqual([first]);
    await c.close();
  });

  test("run_task_a_run_that_was_already_there_is_not_reported_as_tied", async () => {
    const t = await tasks();
    const key = await t.create();
    const other = await t.create("another");
    const c = await connect();
    const first = await c.call("pipeline_start", {
      task: "same text",
      pipeline: "demo",
      task_key: key,
    });
    const again = await c.call("pipeline_start", {
      task: "same text",
      pipeline: "demo",
      task_key: other,
    });
    expect(again.body.reused).toBe(true);
    expect(again.body.task.warning).toContain("was not tied");
    expect((await t.get(other)).runs).toEqual([]);
    expect((await t.get(other)).state).toBe("todo");
    expect((await stateOf(first.body.run_id)).taskKey).toBe(key);
    await c.close();
  });

  test("run_task_a_restart_is_marked_in_the_report_even_when_the_tracker_failed", async () => {
    const t = await tasks();
    const key = await t.create();
    const c1 = await connect();
    const first = (await c1.call("pipeline_start", { task: "go", pipeline: "demo", task_key: key }))
      .body.run_id as string;
    await finish(c1, first);
    await c1.close();

    const link = createRunTaskLink(new TaskService(flaky({ update: true })), "auto");
    const c2 = await connect({ link });
    const again = await c2.call("pipeline_start", {
      task: "go again",
      pipeline: "demo",
      task_key: key,
      restart_task: true,
    });
    expect(again.body.ok).toBe(true);
    const second = again.body.run_id as string;
    expect((await taskNotes(second)).map((r) => r.what)).toEqual(["failed"]);
    const report = summarizeRun(await stateOf(second), (await journalOf(second)) as never);
    expect(report.tracker_task).toEqual({ key, restarted: true });
    await c2.close();
  });
});
