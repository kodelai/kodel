/**
 * The Queue's record against its golden files (`fixtures/queue-formats/`): read and written back as it was, and a
 * hold whose reason this kodel does not know is read as a hold instead of refusing the whole Queue (F25 review).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decodeQueueRecord, encodeQueueRecord } from "../src/queue";

const FIXTURES = new URL("../../../fixtures/queue-formats/", import.meta.url).pathname;
const read = (name: string): string => readFileSync(`${FIXTURES}${name}`, "utf8");

describe("the Queue's record (fixtures/queue-formats)", () => {
  test("f25_queue_v1_is_read_and_written_back_as_it_was", () => {
    const text = read("v1/queue.json");
    const got = decodeQueueRecord(JSON.parse(text));
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.record.hold.map((h) => h.why)).toEqual(["person", "run_failed", "pr_closed"]);
    // Written back field for field (the file's layout is the formatter's).
    expect(JSON.parse(encodeQueueRecord(got.record))).toEqual(JSON.parse(text));
  });

  test("f25_a_hold_of_a_kind_this_kodel_does_not_know_keeps_the_task_held_and_the_queue_readable", () => {
    const got = decodeQueueRecord(JSON.parse(read("v1/queue-newer-hold.json")));
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.record.hold.find((h) => h.key === "TASK-E")).toMatchObject({
      why: "run_ended_open",
      run: "r_000000002_0002",
    });
    expect(got.record.entries.map((e) => e.key)).toEqual(["TASK-A", "TASK-B"]);
    // What is not a reason at all is still refused.
    const broken = JSON.parse(read("v1/queue.json"));
    broken.hold[0].why = 7;
    expect(decodeQueueRecord(broken)).toMatchObject({ ok: false, code: "CANNOT_READ" });
  });
});
