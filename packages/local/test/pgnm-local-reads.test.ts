/**
 * TASK-PGNM: a list of the local tracker reads the whole folder; a file whose stamp has not changed since it was read is
 * not read and parsed again, and a file changed by the adapter or by hand is.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TaskFilter } from "@kodel-ai/pipeline-core";
import { LocalTaskAdapter, TASKS_DIR } from "../src";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kodel-pgnm-local-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ALL: TaskFilter["state"] = ["todo", "progress", "done"];
const signal = () => ({ signal: new AbortController().signal });

function counted() {
  const reads: string[] = [];
  let now = Date.UTC(2026, 11, 20);
  const adapter = new LocalTaskAdapter({
    storeRoot: root,
    prefix: "KDL",
    clock: () => {
      now += 1000;
      return now;
    },
    random: Math.random,
    readText: async (path) => {
      reads.push(basename(path));
      return readFile(path, "utf8");
    },
  });
  return { adapter, reads };
}

describe("pgnm the local tracker's reads", () => {
  test("pgnm_local_list_does_not_read_unchanged_files_again", async () => {
    const { adapter, reads } = counted();
    for (let i = 0; i < 5; i += 1) await adapter.create({ title: `t${i}` });
    reads.length = 0;
    const first = await adapter.list({ state: ALL, limit: 50 }, signal());
    expect(first.tasks).toHaveLength(5);
    expect(reads).toHaveLength(5);
    reads.length = 0;
    const again = await adapter.list({ state: ALL, limit: 50 }, signal());
    expect(again.tasks).toEqual(first.tasks);
    expect(reads).toEqual([]);
  });

  test("pgnm_local_a_file_changed_by_the_adapter_or_by_hand_is_read_again", async () => {
    const { adapter, reads } = counted();
    const a = await adapter.create({ title: "a" });
    const b = await adapter.create({ title: "b" });
    await adapter.list({ state: ALL, limit: 50 }, signal());
    reads.length = 0;
    await adapter.update(a.key, { title: "a2" }, signal());
    const afterUpdate = await adapter.list({ state: ALL, limit: 50 }, signal());
    expect(afterUpdate.tasks.find((t) => t.key === a.key)?.title).toBe("a2");
    // The written file is read back once (by the update's own answer); the other is not read at all.
    expect(reads).toEqual([`${a.key}.yaml`]);
    // By hand, as a merge of a branch would: the same size, another content.
    const file = join(root, TASKS_DIR, `${b.key}.yaml`);
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace("title: b", "title: c"));
    reads.length = 0;
    const afterHand = await adapter.list({ state: ALL, limit: 50 }, signal());
    expect(afterHand.tasks.find((t) => t.key === b.key)?.title).toBe("c");
    expect(reads).toEqual([`${b.key}.yaml`]);
  });

  test("pgnm_local_a_record_handed_out_is_a_copy", async () => {
    const { adapter } = counted();
    const a = await adapter.create({ title: "a", labels: ["x"] });
    const got = await adapter.get(a.key, signal());
    got?.task.labels?.push("changed");
    const again = await adapter.get(a.key, signal());
    expect(again?.task.labels).toEqual(["x"]);
  });

  test("pgnm_local_a_removed_file_leaves_the_list", async () => {
    const { adapter } = counted();
    const a = await adapter.create({ title: "a" });
    await adapter.create({ title: "b" });
    await adapter.list({ state: ALL, limit: 50 }, signal());
    await rm(join(root, TASKS_DIR, `${a.key}.yaml`));
    const after = await adapter.list({ state: ALL, limit: 50 }, signal());
    expect(after.tasks.map((t) => t.title)).toEqual(["b"]);
  });
});
