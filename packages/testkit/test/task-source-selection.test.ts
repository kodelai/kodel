/**
 * TASK-NXKZ: the selection of a task source (`select`: conditions and order) through the core. The settings keep it,
 * the trust hash leaves it out, the service applies it to the open tasks of the source and fails closed per source.
 */
import { describe, expect, test } from "bun:test";
import {
  checkConditions,
  checkOrder,
  KodelError,
  type SourceSelection,
  TASK_LIMITS,
  TaskService,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import { MemoryTaskAdapter, type MemoryTaskOptions } from "../src";

const o = () => ({ signal: new AbortController().signal });

const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    return error instanceof KodelError ? error.code : "other";
  }
  return undefined;
};
const messageOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
};

const manifest = (capabilities: Record<string, unknown>) => ({
  id: "acme-tracker",
  version: "0.1.0",
  api: 1,
  entry: "plugin.ts",
  tasks: {
    capabilities: {
      subtasks: false,
      runs: "none",
      comment: "none",
      fields: false,
      priority: false,
      types: false,
      ...capabilities,
    },
  },
});

/** A service over one tracker with filters, with `select`, beside a local-like second source. */
async function serviceWith(select: SourceSelection | undefined, options: MemoryTaskOptions = {}) {
  const tracker = new MemoryTaskAdapter({
    capabilities: { query: true },
    me: "octodev",
    ...options,
  });
  const other = new MemoryTaskAdapter({ keyPrefix: "OTH" });
  const service = new TaskService([
    { name: "tracker", adapter: tracker, prefix: "MEM", ...(select ? { select } : {}) },
    { name: "other", adapter: other, prefix: "OTH" },
  ]);
  return { service, tracker, other };
}

const keysOf = (answer: unknown): string[] =>
  ((answer as { tasks?: TaskSummary[] }).tasks ?? []).map((t) => `${t.source}:${t.title}`);

describe("the service applies the selection of a source", () => {
  test("nxkz_service_applies_selection_to_open_lists_only", async () => {
    const { service, tracker, other } = await serviceWith({
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    await tracker.create({ title: "high", priority: "High" }, o());
    await tracker.create({ title: "low", priority: "Low" }, o());
    const closed = await tracker.create({ title: "closed low", priority: "Low" }, o());
    await tracker.update(closed.key, { status: "Done" }, o());
    await other.create({ title: "other low", priority: "Low" }, o());
    const open = await service.list({ limit: 50 });
    expect(keysOf(open)).toEqual(["tracker:high", "other:other low"]);
    const all = await service.list({ state: ["todo", "progress", "done"], limit: 50 });
    expect(keysOf(all)).toContain("tracker:closed low");
    expect(keysOf(all)).not.toContain("tracker:low");
    const done = await service.list({ state: ["done"], limit: 50 });
    expect(keysOf(done)).toEqual(["tracker:closed low"]);
  });

  test("nxkz_service_get_by_key_ignores_selection", async () => {
    const { service, tracker } = await serviceWith({
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    const low = await tracker.create({ title: "low", priority: "Low" }, o());
    const got = await service.get({ key: low.key });
    expect(got.ok).toBe(true);
  });

  test("nxkz_internal_reads_skip_selection", async () => {
    const { service, tracker } = await serviceWith({
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    await tracker.create({ title: "low", priority: "Low" }, o());
    expect(keysOf(await service.list({ source: "tracker", limit: 50 }))).toEqual([]);
    expect(keysOf(await service.list({ source: "tracker", limit: 50, select: false }))).toEqual([
      "tracker:low",
    ]);
  });

  test("nxkz_unknown_field_lists_nothing_with_problem", async () => {
    const { service, tracker, other } = await serviceWith({
      where: [{ field: "effort", op: "is", values: ["S"] }],
    });
    await tracker.create({ title: "any" }, o());
    await other.create({ title: "other" }, o());
    const answer = (await service.list({ limit: 50 })) as unknown as {
      tasks: TaskSummary[];
      problems: { message: string; source?: string }[];
    };
    expect(keysOf(answer)).toEqual(["other:other"]);
    expect(answer.problems).toHaveLength(1);
    expect(answer.problems[0]?.source).toBe("tracker");
    expect(answer.problems[0]?.message).toContain('"effort"');
  });

  test("nxkz_me_without_sign_in_lists_nothing_with_problem", async () => {
    const tracker = new MemoryTaskAdapter({ capabilities: { query: true } });
    const service = new TaskService([
      {
        name: "tracker",
        adapter: tracker,
        select: { where: [{ field: "assignee", op: "is", values: ["@me"] }] },
      },
    ]);
    await tracker.create({ title: "mine?" }, o());
    const answer = (await service.list({ limit: 50 })) as unknown as {
      tasks: TaskSummary[];
      problems: { message: string }[];
    };
    expect(answer.tasks).toEqual([]);
    expect(answer.problems[0]?.message).toContain("nobody is signed in");
  });

  test("nxkz_fields_without_sign_in_are_not_cached", async () => {
    // A sign-in that failed once (or one made since) must not hide the source's open tasks until the cache expires.
    const options: MemoryTaskOptions = { capabilities: { query: true } };
    const tracker = new MemoryTaskAdapter(options);
    let clock = 0;
    const service = new TaskService(
      [
        {
          name: "tracker",
          adapter: tracker,
          select: { where: [{ field: "assignee", op: "is", values: ["@me"] }] },
        },
      ],
      { now: () => clock },
    );
    await tracker.create({ title: "mine" }, o());
    expect(keysOf(await service.list({ limit: 50 }))).toEqual([]);
    options.me = "octodev";
    clock += 1000;
    expect(keysOf(await service.list({ limit: 50 }))).toEqual(["tracker:mine"]);
  });

  test("nxkz_cursor_of_a_removed_selection_refused", async () => {
    const first = await serviceWith({ order: [{ field: "priority", dir: "desc" }] });
    for (const n of [1, 2, 3]) await first.tracker.create({ title: `t${n}` }, o());
    const page = (await first.service.list({ source: "tracker", limit: 1 })) as unknown as {
      next?: string;
    };
    const plain = new TaskService([
      { name: "tracker", adapter: first.tracker, prefix: "MEM" },
      { name: "other", adapter: first.other, prefix: "OTH" },
    ]);
    const refused = await plain.list({ source: "tracker", limit: 1, cursor: page.next as string });
    expect(refused.ok).toBe(false);
    expect((refused as { message?: string }).message).toContain("another selection");
    // And the other way: a cursor made with no selection is not taken under one.
    const bare = (await plain.list({ source: "tracker", limit: 1 })) as unknown as {
      next?: string;
    };
    const back = await first.service.list({
      source: "tracker",
      limit: 1,
      cursor: bare.next as string,
    });
    expect(back.ok).toBe(false);
  });

  test("nxkz_me_lists_the_tasks_of_the_signed_in_user", async () => {
    const { service, tracker } = await serviceWith({
      where: [{ field: "assignee", op: "is", values: ["@me"] }],
    });
    await tracker.create({ title: "first (mine)" }, o());
    await tracker.create({ title: "second" }, o());
    expect(keysOf(await service.list({ source: "tracker", limit: 50 }))).toEqual([
      "tracker:first (mine)",
    ]);
  });

  test("nxkz_source_without_query_refuses_select", async () => {
    const plain = new MemoryTaskAdapter({});
    const service = new TaskService([
      {
        name: "plain",
        adapter: plain,
        select: { where: [{ field: "priority", op: "is", values: ["High"] }] },
      },
    ]);
    const made = await plain.create({ title: "open" }, o());
    const closed = await plain.create({ title: "closed" }, o());
    await plain.update(closed.key, { status: "Done" }, o());
    const answer = (await service.list({
      state: ["todo", "progress", "done"],
      limit: 50,
    })) as unknown as { tasks: TaskSummary[]; problems: { message: string }[] };
    expect(answer.tasks.map((t) => t.key)).toEqual([closed.key]);
    expect(answer.tasks.map((t) => t.key)).not.toContain(made.key);
    expect(answer.problems[0]?.message).toContain("has no filters");
  });

  test("nxkz_core_rechecks_summary_fields", async () => {
    const { service, tracker } = await serviceWith({
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    await tracker.create({ title: "high", priority: "High" }, o());
    await tracker.create({ title: "low", priority: "Low" }, o());
    // A tracker that ignores the conditions it was given.
    const list = tracker.list.bind(tracker);
    tracker.list = (filter, opts) => list({ ...filter, where: [] }, opts);
    expect(keysOf(await service.list({ source: "tracker", limit: 50 }))).toEqual(["tracker:high"]);
  });

  test("nxkz_selection_orders_the_source", async () => {
    const { service, tracker } = await serviceWith({
      order: [{ field: "priority", dir: "desc" }],
    });
    await tracker.create({ title: "low", priority: "Low" }, o());
    await tracker.create({ title: "highest", priority: "Highest" }, o());
    await tracker.create({ title: "medium", priority: "Medium" }, o());
    expect(keysOf(await service.list({ source: "tracker", limit: 50 }))).toEqual([
      "tracker:highest",
      "tracker:medium",
      "tracker:low",
    ]);
  });

  test("nxkz_cursor_of_another_selection_refused", async () => {
    const first = await serviceWith({ order: [{ field: "priority", dir: "desc" }] });
    for (const n of [1, 2, 3]) await first.tracker.create({ title: `t${n}` }, o());
    const page = (await first.service.list({ source: "tracker", limit: 1 })) as unknown as {
      next?: string;
    };
    expect(page.next).toBeDefined();
    const second = new TaskService([
      {
        name: "tracker",
        adapter: first.tracker,
        prefix: "MEM",
        select: { order: [{ field: "created", dir: "asc" }] },
      },
      { name: "other", adapter: first.other, prefix: "OTH" },
    ]);
    const refused = await second.list({
      source: "tracker",
      limit: 1,
      cursor: page.next as string,
    });
    expect(refused.ok).toBe(false);
    expect((refused as { message?: string }).message).toContain("another selection");
    const go = await first.service.list({
      source: "tracker",
      limit: 1,
      cursor: page.next as string,
    });
    expect(keysOf(go)).toHaveLength(1);
  });

  test("nxkz_list_marks_narrowed_by", async () => {
    const { service } = await serviceWith({
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    const answer = (await service.list({ limit: 50 })) as unknown as {
      narrowed_by?: { source: string; conditions: number }[];
      problems: unknown[];
    };
    expect(answer.narrowed_by).toEqual([{ source: "tracker", conditions: 1 }]);
    expect(answer.problems).toEqual([]);
  });

  test("nxkz_service_counts_and_describes_fields", async () => {
    const { service, tracker } = await serviceWith(undefined);
    await tracker.create({ title: "high", priority: "High" }, o());
    await tracker.create({ title: "low", priority: "Low" }, o());
    const fields = (await service.queryFields({ source: "tracker" })) as unknown as {
      ok: boolean;
      fields: { id: string }[];
      me?: { id: string };
    };
    expect(fields.ok).toBe(true);
    expect(fields.fields.map((f) => f.id)).toContain("priority");
    expect(fields.me?.id).toBe("octodev");
    const counted = await service.count({
      source: "tracker",
      where: [{ field: "priority", op: "is", values: ["High"] }],
    });
    expect(counted).toMatchObject({ ok: true, matched: 1, total: 2, exact: true });
    const refused = await service.queryFields({ source: "other" });
    expect(refused).toMatchObject({ ok: false, code: "TASK_UNSUPPORTED" });
  });
});
