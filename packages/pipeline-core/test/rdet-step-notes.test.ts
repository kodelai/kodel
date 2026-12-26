/** TASK-RDET part 4: what plugins set on a run's steps, as the journal keeps it — folded, deduped, budgeted. */
import { describe, expect, test } from "bun:test";
import type { JournalRecord, RunEvent } from "../src";
import {
  PLUGIN_NOTE_BUDGET,
  pluginNoteKept,
  pluginNotesSpent,
  runStatusOf,
  stepFactsOf,
  stepStatusOf,
} from "../src/plugins";

let seq = 0;
const rec = (event: string, fields: Record<string, unknown>): JournalRecord => ({
  v: 3,
  id: `id${++seq}`,
  epoch: 1,
  seq,
  ts: seq,
  event,
  ...fields,
});
const entered = (attempt: number, visit: number) =>
  rec("node_entered", { node: "pr", attempt, visit });
const facts = (attempt: number, plugin: string, set: Record<string, unknown>) =>
  rec("step_facts", { node: "pr", attempt, plugin, set, from: "tool" });
const status = (plugin: string, text: string, of?: "run") =>
  rec("step_status", { node: "pr", attempt: 1, plugin, text, ...(of === undefined ? {} : { of }) });

describe("rdet step notes", () => {
  test("rdet_facts_are_per_plugin_and_folded_over_the_visit", () => {
    const journal = [
      entered(1, 1),
      facts(1, "gh", { pr: { n: 1 }, ci: 1 }),
      facts(1, "other", { pr: "theirs" }),
      entered(2, 1),
      facts(2, "gh", { ci: null }),
      entered(3, 2),
      facts(3, "gh", { pr: { n: 2 } }),
    ];
    // Plugin B's `pr` never overwrites the owner's.
    expect(stepFactsOf(journal, "pr", "gh", 2)).toEqual({ pr: { n: 1 } });
    expect(stepFactsOf(journal, "pr", "other", 2)).toEqual({ pr: "theirs" });
    // A new visit starts with nothing of the old one.
    expect(stepFactsOf(journal, "pr", "gh")).toEqual({ pr: { n: 2 } });
  });

  test("rdet_only_changed_keys_are_journaled_and_null_removes", () => {
    const journal = [entered(1, 1), facts(1, "gh", { pr: { n: 1, a: [1, 2] } })];
    const ev = (set: Record<string, unknown>): RunEvent => ({
      type: "plugin_facts",
      node: "pr",
      attempt: 1,
      plugin: "gh",
      set,
      from: "tool",
    });
    expect(pluginNoteKept(journal, ev({ pr: { a: [1, 2], n: 1 } }))).toBeUndefined();
    expect(pluginNoteKept(journal, ev({ pr: { n: 1, a: [1, 2] }, ci: 3 }))).toMatchObject({
      set: { ci: 3 },
    });
    expect(pluginNoteKept(journal, ev({ missing: null }))).toBeUndefined();
    expect(pluginNoteKept(journal, ev({ pr: null }))).toMatchObject({ set: { pr: null } });
  });

  test("rdet_a_status_is_kept_only_when_it_changed_and_within_the_plugins_budget", () => {
    const ev = (plugin: string, text: string): RunEvent => ({
      type: "plugin_status",
      node: "pr",
      attempt: 1,
      plugin,
      of: "step",
      status: { text },
    });
    const journal = [status("gh", "A")];
    expect(pluginNoteKept(journal, ev("gh", "A"))).toBeUndefined();
    expect(pluginNoteKept(journal, ev("gh", "B"))).toBeDefined();
    // A/B/A: the last one decides, so going back is a change.
    expect(pluginNoteKept([...journal, status("gh", "B")], ev("gh", "A"))).toBeDefined();
    const big = Array.from({ length: 300 }, (_, i) => status("x", `${"y".repeat(1000)}${i}`));
    expect(pluginNoteKept(big, ev("x", "new"))).toBeUndefined();
    // One plugin's budget never touches another's.
    expect(pluginNoteKept(big, ev("gh", "new"))).toBeDefined();
    expect(pluginNotesSpent(big, "x")).toEqual(["status"]);
    expect(PLUGIN_NOTE_BUDGET.status).toBe(256 * 1024);
  });

  test("rdet_the_run_status_is_the_owners_newest", () => {
    const journal = [
      status("gh", "step A"),
      status("other", "foreign", "run"),
      status("gh", "run B", "run"),
      status("gh", "step C"),
    ];
    const owner = (_node: string, plugin: string) => plugin === "gh";
    expect(runStatusOf(journal, owner)).toEqual({ plugin: "gh", status: { text: "run B" } });
    expect(runStatusOf([status("gh", "step A")], owner)?.status.text).toBe("step A");
    expect(stepStatusOf(journal, "pr", "gh")?.text).toBe("step C");
    expect(runStatusOf([status("other", "x", "run")], owner)).toBeUndefined();
  });
});
