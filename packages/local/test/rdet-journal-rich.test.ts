/** TASK-RDET part 4: rich text in the journal is redacted on its plain text (Г4). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src";
import { checkFactsEvent, noticeEvent } from "../src/plugins/notices";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rdet-journal-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

describe("rdet rich text in the journal", () => {
  test("rdet_a_secret_split_across_marks_is_redacted_and_only_the_text_kept", async () => {
    const store = new FileStore({ root: join(root, ".kodel") });
    const runId = "r_0mxzbmfga_bvnc";
    await mkdir(join(root, ".kodel", "runs", runId), { recursive: true });
    await store.appendJournal(runId, [
      {
        v: 3,
        id: "a",
        epoch: 1,
        seq: 1,
        ts: 1,
        event: "step_status",
        node: "pr",
        attempt: 1,
        plugin: "gh",
        tree: {
          v: 1,
          nodes: [
            { k: "b", c: [SECRET.slice(0, 12)] },
            { k: "i", c: [SECRET.slice(12)] },
          ],
        },
        text: SECRET,
      },
      {
        v: 3,
        id: "b",
        epoch: 1,
        seq: 2,
        ts: 2,
        event: "plugin_call",
        plugin: "gh",
        call: "tool",
        name: "pr_open",
        ok: true,
        duration_ms: 1,
        methods: [],
        action: false,
        display: {
          tree: { v: 1, nodes: ["Opened ", { k: "code", c: ["main"] }] },
          text: "Opened main",
          icon: "upload",
        },
      },
    ]);
    const [status, call] = await store.readJournal(runId);
    expect(status?.tree).toBeUndefined();
    expect(String(status?.text)).not.toContain(SECRET);
    expect(JSON.stringify(status)).not.toContain(SECRET.slice(12));
    // Nothing secret: the tree stays.
    expect(call?.display).toEqual({
      tree: { v: 1, nodes: ["Opened ", { k: "code", c: ["main"] }] },
      text: "Opened main",
      icon: "upload",
    });
  });

  test("rdet_a_secret_in_a_link_or_title_drops_the_link_and_the_title_and_keeps_the_rest", async () => {
    const store = new FileStore({ root: join(root, ".kodel") });
    const runId = "r_0mxzbmfga_bvnc";
    await mkdir(join(root, ".kodel", "runs", runId), { recursive: true });
    const base = { v: 3, epoch: 1, ts: 1, plugin: "gh" } as const;
    await store.appendJournal(runId, [
      {
        ...base,
        id: "a",
        seq: 1,
        event: "plugin_check",
        node: "pr",
        attempt: 1,
        summary: {
          tree: {
            v: 1,
            nodes: [
              { k: "link", href: `https://github.com/o/r?t=${SECRET}`, c: ["the run"] },
              " is ",
              { k: "b", title: SECRET, c: ["green"] },
            ],
          },
          text: "the run is green",
        },
      },
      {
        ...base,
        id: "b",
        seq: 2,
        event: "check_progress",
        node: "pr",
        attempt: 1,
        waiting: { tree: { v: 2, nodes: ["from a later kodel"] }, text: "from a later kodel" },
      },
      {
        ...base,
        id: "c",
        seq: 3,
        event: "plugin_call",
        call: "tool",
        name: "pr_open",
        ok: true,
        duration_ms: 1,
        methods: [],
        action: false,
        display: { tree: { v: 1, nodes: ["Opened"] }, text: `Opened ${SECRET}`, icon: "upload" },
      },
    ]);
    const [check, progress, call] = await store.readJournal(runId);
    expect(JSON.stringify([check, progress, call])).not.toContain(SECRET.slice(4, 20));
    // The text had no secret: the tree stays, without the link and the title that had one.
    expect(check?.summary).toEqual({
      tree: { v: 1, nodes: ["the run is ", { k: "b", c: ["green"] }] },
      text: "the run is green",
    });
    // A tree of a version this kodel does not read is not kept; its text is.
    expect(progress?.waiting).toEqual({ text: "from a later kodel" });
    // A secret in the text takes the whole tree away, whatever the tree says.
    expect(call?.display).toEqual({ text: "Opened [REDACTED:github-token]", icon: "upload" });
  });
});

describe("rdet notices of a call", () => {
  const at = { node: "pr", attempt: 2, plugin: "gh", from: "tool" as const, call: "pr_open" };
  const policy = { plugin: "gh", links: [{ host: "github.com", path: "/" }] };

  test("rdet_a_status_is_checked_rich_text_and_a_bad_one_is_passed_over_with_a_line", () => {
    const log: string[] = [];
    const c = { ...at, policy, log: (l: string) => log.push(l) };
    expect(noticeEvent({ kind: "status", of: "step", text: "Waiting for CI" }, c)).toEqual({
      type: "plugin_status",
      node: "pr",
      attempt: 2,
      plugin: "gh",
      of: "step",
      status: { text: "Waiting for CI" },
    });
    for (const text of [42, null, { v: 9, nodes: [] }, ["a"]]) {
      expect(noticeEvent({ kind: "status", of: "run", text }, c)).toBeUndefined();
    }
    expect(log.filter((l) => l.includes("passed over"))).toHaveLength(4);
    // Empty after what is taken out: no status at all, never an empty one.
    expect(noticeEvent({ kind: "status", of: "step", text: "" }, c)).toBeUndefined();
    // A link the plugin may not make is taken out, its text stays, and the log says so.
    const linked = noticeEvent(
      {
        kind: "status",
        of: "step",
        text: { v: 1, nodes: [{ k: "link", href: "https://evil.example/x", c: ["see"] }] },
      },
      c,
    );
    expect(linked).toMatchObject({ status: { text: "see" } });
    expect(JSON.stringify(linked)).not.toContain("evil.example");
    expect(log.some((l) => l.includes("taken out"))).toBe(true);
  });

  test("rdet_a_fact_needs_a_key_of_a_fact_and_json_of_at_most_16_kb", () => {
    const log: string[] = [];
    const c = { ...at, policy, log: (l: string) => log.push(l) };
    expect(noticeEvent({ kind: "facts", key: "pr", value: { n: 7 } }, c)).toEqual({
      type: "plugin_facts",
      node: "pr",
      attempt: 2,
      plugin: "gh",
      set: { pr: { n: 7 } },
      from: "tool",
      call: "pr_open",
    });
    // null is a value: it removes the fact.
    expect(noticeEvent({ kind: "facts", key: "pr", value: null }, c)).toMatchObject({
      set: { pr: null },
    });
    for (const key of ["", "Pr", "1pr", "set", "a-b", "x".repeat(33), 7, undefined, "__proto__"]) {
      expect([key, noticeEvent({ kind: "facts", key, value: 1 }, c)]).toEqual([key, undefined]);
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const value of [cyclic, undefined, () => 1, "x".repeat(16 * 1024), 10n]) {
      expect(noticeEvent({ kind: "facts", key: "big", value }, c)).toBeUndefined();
    }
    // Exactly 16 KB of JSON is kept.
    expect(
      noticeEvent({ kind: "facts", key: "edge", value: "x".repeat(16 * 1024 - 2) }, c),
    ).toBeDefined();
    expect(log.length).toBeGreaterThanOrEqual(14);
  });

  test("rdet_the_facts_of_a_check_are_facts_only_when_every_key_is_one", () => {
    const c = { node: "pr", attempt: 1, plugin: "gh", call: "ci_green" };
    expect(checkFactsEvent({ sha: "abc", runs: 3 }, c)).toEqual({
      type: "plugin_facts",
      node: "pr",
      attempt: 1,
      plugin: "gh",
      set: { sha: "abc", runs: 3 },
      from: "check",
      call: "ci_green",
    });
    for (const facts of [
      undefined,
      null,
      "text",
      [1, 2],
      {},
      { ok: 1, "Not-a-key": 2 },
      { set: 1 },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])),
    ]) {
      expect([facts, checkFactsEvent(facts, c)]).toEqual([facts, undefined]);
    }
    expect(
      checkFactsEvent(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, i])), c),
    ).toBeDefined();
  });
});
