/** TASK-NXKZ: the local tracker filters and orders by a selection, on its own files. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskService, type TaskSummary } from "@kodel-ai/pipeline-core";
import { LocalTaskAdapter } from "../src";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const o = () => ({ signal: new AbortController().signal });

async function local(): Promise<LocalTaskAdapter> {
  const root = await mkdtemp(join(tmpdir(), "kodel-nxkz-"));
  roots.push(root);
  let now = Date.UTC(2026, 11, 1);
  return new LocalTaskAdapter({
    storeRoot: root,
    prefix: "KDL",
    clock: () => {
      now += 1000;
      return now;
    },
    random: Math.random,
  });
}

const titles = (answer: unknown) =>
  ((answer as { tasks?: TaskSummary[] }).tasks ?? []).map((t) => t.title);

describe("the local tracker's selection", () => {
  test("nxkz_local_query_fields_list_status_priority_labels", async () => {
    const adapter = await local();
    expect(adapter.capabilities.query).toBe(true);
    await adapter.create({ title: "a", labels: ["ui", "kodel"] }, o());
    const fields = await adapter.queryFields(o());
    expect(fields.fields.filter((f) => f.ops.length > 0).map((f) => f.id)).toEqual([
      "status",
      "priority",
      "label",
    ]);
    expect(fields.fields.filter((f) => f.sort !== undefined).map((f) => f.id)).toEqual([
      "priority",
      "created",
      "updated",
    ]);
    expect(fields.me).toBeUndefined();
    expect(fields.total_hint).toBe(1);
    const labels = await adapter.queryValues({ field: "label", q: "u", limit: 10 }, o());
    expect(labels.map((v) => v.id)).toEqual(["ui"]);
  });

  test("nxkz_local_filters_and_orders_on_disk", async () => {
    const adapter = await local();
    await adapter.create({ title: "low ui", priority: "low", labels: ["ui"] }, o());
    await adapter.create({ title: "high ui", priority: "high", labels: ["ui"] }, o());
    await adapter.create({ title: "normal", priority: "normal" }, o());
    await adapter.create({ title: "high design", priority: "high", labels: ["design"] }, o());
    const service = new TaskService([
      {
        name: "local",
        adapter,
        prefix: "KDL",
        select: {
          where: [{ field: "label", op: "none_of", values: ["design"] }],
          order: [
            { field: "priority", dir: "asc" },
            { field: "created", dir: "desc" },
          ],
        },
      },
    ]);
    expect(titles(await service.list({ limit: 50 }))).toEqual(["low ui", "normal", "high ui"]);
    // Page by page in the same order.
    const first = (await service.list({ limit: 2 })) as unknown as { next?: string };
    expect(titles(first)).toEqual(["low ui", "normal"]);
    expect(titles(await service.list({ limit: 2, cursor: first.next as string }))).toEqual([
      "high ui",
    ]);
    const counted = await adapter.count(
      { where: [{ field: "label", op: "is", values: ["ui"] }] },
      o(),
    );
    expect(counted).toEqual({ matched: 2, total: 4, exact: true });
  });

  test("nxkz_local_without_select_lists_as_before", async () => {
    const adapter = await local();
    await adapter.create({ title: "low", priority: "low" }, o());
    await adapter.create({ title: "high", priority: "high" }, o());
    await adapter.create({ title: "normal" }, o());
    const service = new TaskService([{ name: "local", adapter, prefix: "KDL" }]);
    expect(titles(await service.list({ limit: 50 }))).toEqual(["high", "normal", "low"]);
  });
});
