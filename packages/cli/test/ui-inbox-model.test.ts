import { describe, expect, test } from "bun:test";
import type { InboxView } from "@kodel-ai/node-client";
import { inboxProjectsOf, inboxRowOf, inboxRowsOf } from "@kodel-ai/ui/inbox-model";

const entry = (over: Partial<InboxView> & Record<string, unknown>): InboxView =>
  ({ project: "etude", kind: "gate", ...over }) as InboxView;

describe("the Inbox screen (TASK-36SQ)", () => {
  test("36sq_an_inbox_entry_is_a_row_of_the_card_with_its_id_and_time", () => {
    const r = inboxRowOf(
      entry({
        id: "ev_1",
        run_id: "r_0mx5swnx9_j0ck",
        key: "TASK-1",
        title: "Review the cache",
        node_slug: "review",
        attempt: 2,
        at: "2026-12-24T10:00:00.000Z",
        command: "kodel gate …",
      }),
    );
    expect(r).toEqual({
      key: "ev_1",
      project: "etude",
      row: {
        kind: "gate",
        id: "ev_1",
        run_id: "r_0mx5swnx9_j0ck",
        task_key: "TASK-1",
        title: "Review the cache",
        node_slug: "review",
        attempt: 2,
        at: "2026-12-24T10:00:00.000Z",
      },
    });
    // That the node starts tasks on its own is its state, not a thing to do.
    expect(inboxRowOf(entry({ kind: "node_serving" }))).toBeUndefined();
  });

  test("36sq_the_inbox_lists_what_waited_longest_first_and_names_its_projects", () => {
    const rows = inboxRowsOf([
      entry({ id: "a", at: "2026-12-24T12:00:00.000Z" }),
      entry({ id: "b", project: "site", kind: "run_failed", at: "2026-12-24T09:00:00.000Z" }),
      entry({ id: "c", kind: "task_approval" }),
      entry({ id: "d", kind: "node_serving" }),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["b", "a", "c"]);
    expect(inboxProjectsOf(rows, ["etude", "site"])).toEqual([
      { project: "etude", count: 2 },
      { project: "site", count: 1 },
    ]);
  });
});
