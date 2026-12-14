/**
 * TASK-NBWQ: a manager sees and changes a project's Queue; the Dispatcher's rules only with the person's words, kept
 * in a history; a worker never gets these tools.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { projectHome, readDispatcherSettings, readQueue } from "@kodel-ai/local";
import { ROLE_TOOLS } from "@kodel-ai/pipeline-core";
import { managerPorts } from "../src/manager-ports";

let state: string;
let root: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-nbwq-mgr-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-nbwq-mgr-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const env = () => ({
  KODEL_STATE_DIR: state,
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
});
const host = () =>
  managerPorts({ root, environment: env(), launcher: { exec: "x", args: [] }, platform: "darwin" });
const folder = async () => relative(state, (await projectHome(root, env())).folder);

describe("nbwq the manager and the Queue", () => {
  test("nbwq_manager_queue_change_does_window_ops_and_marks_manager", async () => {
    const h = host();
    const changed = await h.queueChange?.({ op: "pin_next", keys: ["T-1"] });
    expect(changed?.members).toEqual([{ key: "T-1", by: "manager", pinned: true }]);
    await h.queueChange?.({ op: "remove", keys: ["T-1"] });
    const record = await readQueue(state, await folder());
    expect(record.hold).toMatchObject([{ key: "T-1", why: "manager" }]);
    await h.queueChange?.({ autostart: { size: 4, min: 2 } });
    const read = await h.queue?.();
    expect(read?.autostart).toMatchObject({ size: 4, min: 2, changed_by: "manager" });
  });

  test("nbwq_manager_settings_change_needs_instruction_and_keeps_history", async () => {
    const h = host();
    await expect(h.queueChange?.({ dispatcher: { model: "opus" } })).rejects.toThrow(
      /person's words/,
    );
    await h.queueChange?.({
      dispatcher: { model: "opus", prompt: "Bugs first." },
      instruction: "use opus and put bugs first",
    });
    const settings = await readDispatcherSettings(state, await folder());
    expect(settings).toMatchObject({ model: "opus", prompt: "Bugs first.", changed_by: "manager" });
    const history = await readFile(
      join(state, "trust", ...(await folder()).split("/"), "dispatcher", "history.jsonl"),
      "utf8",
    );
    expect(JSON.parse(history.trim())).toMatchObject({
      by: "manager",
      instruction: "use opus and put bugs first",
      before: { engine: "claude", model: "sonnet" },
      after: { model: "opus", prompt: "Bugs first." },
    });
    // The switches need no words: turning it off is the person's ordinary ask.
    await h.queueChange?.({ dispatcher: { enabled: false } });
    expect((await readDispatcherSettings(state, await folder())).enabled).toBe(false);
  });

  test("nbwq_worker_has_no_queue_tools", () => {
    for (const name of ["manager_queue", "manager_queue_change", "manager_dispatcher_rules"]) {
      expect(ROLE_TOOLS.worker).not.toContain(name);
      expect(ROLE_TOOLS.manager).toContain(name);
    }
  });
});
