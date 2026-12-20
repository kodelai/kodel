// E2E F20: a gate of a run whose task's earlier work was merged. The node's note about that work reaches the gate's
// list of files, and a run with no file of its own says so instead of an empty list.
import { describe, expect, test } from "bun:test";
import type { ChangeSummary } from "@kodel-ai/node-client";
import { runChangesOf } from "../../ui/src/task-feed-model";

type Detail = Parameters<typeof runChangesOf>[0];
const detailWith = (changes: ChangeSummary): Detail => ({ changes }) as unknown as Detail;

describe("e2e_f20 the gate of a run whose earlier work was merged", () => {
  test("e2e_f20_the_nodes_note_reaches_the_gate_with_no_files", () => {
    const changes = runChangesOf(
      detailWith({
        kind: "none",
        note: "the earlier run of task GH-3 left its work on branch kodel/r_1, and main already holds it (merged)",
      }),
    );
    expect(changes?.files).toEqual([]);
    expect(changes?.note).toContain("already holds it (merged)");
    expect(changes?.unreadable).toBeUndefined();
  });

  test("e2e_f20_changes_that_cannot_be_read_are_not_nothing_changed", () => {
    const changes = runChangesOf(detailWith({ kind: "unavailable", reason: "git failed" }));
    expect(changes?.files).toEqual([]);
    expect(changes?.unreadable).toBe(true);
  });

  test("e2e_f20_the_gate_says_a_run_changed_nothing_of_its_own", async () => {
    const src = await Bun.file(new URL("../../ui/src/task-feed.tsx", import.meta.url)).text();
    expect(src).toContain(
      "This run changed no file of its own: there is nothing new in it to approve.",
    );
    expect(src).toContain('data-note="earlier-work"');
    // The run's own list, its note and whether it could be read go to the gate's files.
    const model = await Bun.file(new URL("../../ui/src/review-model.ts", import.meta.url)).text();
    expect(model).toContain("runInfo?.unreadable === true");
  });
});
