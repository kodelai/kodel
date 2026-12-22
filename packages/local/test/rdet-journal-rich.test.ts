/** TASK-RDET part 4: rich text in the journal is redacted on its plain text (Г4). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src";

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
});
