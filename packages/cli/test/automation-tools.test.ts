import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStart, readCreated, readEnd, writeStart } from "@kodel-ai/local";
import {
  AGENT_ACTION_TOOLS,
  AUTOMATION_MANAGER_TOOLS,
  AUTOMATION_TOOLS,
  DECISION_TOOLS,
  QUEUE_ACTION_TOOLS,
} from "@kodel-ai/pipeline-core";
import { type AutomationStart, START_VERSION } from "@kodel-ai/pipeline-core/automations";
import { type AutomationServer, callAutomationTool, recordCreated } from "../src/automation-tools";
import { callManagerNodeTool, MANAGER_NODE_TOOL_NAMES } from "../src/manager-node-server";

const REF = { id: "a-abcdefgh", start: "m-0abcdefgh-0001" };
let base: string;
let cwd: string;
let server: AutomationServer;
let alive: boolean;

const start = (id = REF.start, more: Partial<AutomationStart> = {}): AutomationStart => ({
  v: START_VERSION,
  id,
  automation: REF.id,
  by: { kind: "person" },
  asked_at: 1000,
  state: "running",
  run: { as: "worker", project: { id: "shop" }, prompt: "look" },
  message: "look",
  time_minutes: 60,
  ...more,
});

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "auto-tools-"));
  cwd = mkdtempSync(join(tmpdir(), "auto-cwd-"));
  alive = true;
  await createStart(base, start());
  server = {
    base,
    ref: REF,
    own: () => ({ ok: true, session: "a_x", cwd, alive: () => alive }),
    paths: true,
    redact: (t) => t.replaceAll("s3cret", "***"),
    now: () => 5000,
  };
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("the tools of a start", () => {
  test("auto1_finish_is_accepted_once_and_closes_the_files", async () => {
    await callAutomationTool(server, "artifact_write", { name: "audit.md", content: "# A" });
    const done = await callAutomationTool(server, "automation_finish", {
      outcome: "done",
      summary: "3 findings\nwith s3cret",
      main: "audit.md",
      links: [{ title: "PR", url: "https://example.com/pr/1" }],
    });
    expect(done.ok).toBe(true);
    expect(await readEnd(base, REF.id, REF.start)).toMatchObject({
      by: "agent",
      outcome: "done",
      summary: "3 findings with ***",
      main: "audit.md",
      links: [{ title: "PR", url: "https://example.com/pr/1" }],
    });
    const again = await callAutomationTool(server, "automation_finish", {
      outcome: "failed",
      summary: "no",
    });
    expect(again.ok).toBe(false);
    const late = await callAutomationTool(server, "artifact_write", { name: "b.md", content: "x" });
    expect(late.ok).toBe(false);
  });

  test("auto1_finish_refuses_what_is_not_a_result", async () => {
    for (const args of [
      { outcome: "skipped", summary: "x" },
      { outcome: "done", summary: "  " },
      { outcome: "done", summary: "x", needs_person: true },
      { outcome: "done", summary: "x", main: "none.md" },
      { outcome: "done", summary: "x", links: [{ title: "x", url: "javascript:alert(1)" }] },
      { outcome: "done", summary: "x", links: [{ title: "x", url: "https://me@example.com/" }] },
    ]) {
      expect((await callAutomationTool(server, "automation_finish", args)).ok).toBe(false);
    }
    expect(await readEnd(base, REF.id, REF.start)).toBeUndefined();
  });

  test("auto1_a_long_summary_is_cut_to_a_line", async () => {
    await callAutomationTool(server, "automation_finish", {
      outcome: "done",
      summary: "🙂".repeat(400),
    });
    const end = await readEnd(base, REF.id, REF.start);
    expect(end?.summary?.length).toBeLessThanOrEqual(300);
    expect(end?.summary?.endsWith("🙂…")).toBe(true);
  });

  test("auto1_a_session_that_is_over_or_another_is_refused", async () => {
    alive = false;
    expect((await callAutomationTool(server, "artifact_list", {})).ok).toBe(false);
    server.own = () => ({ ok: false, reason: "not this start" });
    expect(
      (await callAutomationTool(server, "automation_finish", { outcome: "done", summary: "x" })).ok,
    ).toBe(false);
  });

  test("auto1_a_manager_names_no_path", async () => {
    writeFileSync(join(cwd, "a.txt"), "x");
    server.paths = false;
    expect(
      (await callAutomationTool(server, "artifact_write", { name: "a.txt", path: "a.txt" })).ok,
    ).toBe(false);
    expect(
      (await callAutomationTool(server, "artifact_write", { name: "a.txt", content: "x" })).ok,
    ).toBe(true);
  });

  test("auto1_files_of_an_earlier_start_can_be_read_a_binary_only_named", async () => {
    const earlier = "m-0abcdefga-0001";
    await createStart(base, start(earlier, { asked_at: 500 }));
    const before = { ...server, ref: { ...REF, start: earlier } };
    await callAutomationTool(before, "artifact_write", {
      name: "old.md",
      content: `${"line\n".repeat(20_000)}end`,
    });
    writeFileSync(
      join(cwd, "a.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
    );
    await callAutomationTool(before, "artifact_write", { name: "a.png", path: "a.png" });
    await writeStart(
      base,
      start(earlier, { asked_at: 500, state: "closed", outcome: "done", closed_at: 600 }),
    );
    const list = (await callAutomationTool(server, "artifact_list", {})) as unknown as {
      earlier: { start: string; artifacts: string[] }[];
    };
    expect(list.earlier).toMatchObject([{ start: earlier, artifacts: ["old.md", "a.png"] }]);
    let text = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const part = (await callAutomationTool(server, "artifact_read", {
        name: "old.md",
        start: earlier,
        offset,
      })) as unknown as { text: string; next_offset?: number };
      text += part.text;
      offset = part.next_offset;
    }
    expect(text).toBe(`${"line\n".repeat(20_000)}end`);
    const png = (await callAutomationTool(server, "artifact_read", {
      name: "a.png",
      start: earlier,
    })) as Record<string, unknown>;
    expect(png.ok).toBe(true);
    expect(png.text).toBeUndefined();
  });

  test("auto1_what_kodels_tools_created_is_kept_with_the_start", async () => {
    type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
    const tools = new Map<string, Handler>();
    const fake = { registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) };
    recordCreated(fake as never, server, "shop");
    const say = (value: unknown) => async () => ({
      content: [{ type: "text", text: JSON.stringify(value) }],
    });
    fake.registerTool(
      "task_create",
      {},
      say({ ok: true, task: { key: "T-1", title: "Fix s3cret" } }) as never,
    );
    fake.registerTool("skill_propose_change", {}, say({ ok: false, proposal: "sp_1" }) as never);
    fake.registerTool("task_list", {}, say({ ok: true, task: { key: "T-2" } }) as never);
    for (const h of tools.values()) await h({}, {});
    expect(await readCreated(base, REF.id, REF.start)).toMatchObject([
      { kind: "task", id: "T-1", project: "shop", title: "Fix ***" },
    ]);
  });
});

describe("a manager started by an automation", () => {
  test("auto1_its_tools_start_decide_and_execute_nothing", () => {
    const closed = new Set<string>([
      ...AGENT_ACTION_TOOLS,
      ...DECISION_TOOLS,
      ...QUEUE_ACTION_TOOLS,
      "manager_run_command",
      "manager_exec",
      "manager_wake",
      "pipeline_start",
      "task_publish",
    ]);
    expect(AUTOMATION_MANAGER_TOOLS.filter((t) => closed.has(t))).toEqual([]);
    // Every one is a tool of the node's manager: a name misspelled would serve nothing.
    expect(
      AUTOMATION_MANAGER_TOOLS.filter(
        (t) => !(MANAGER_NODE_TOOL_NAMES as readonly string[]).includes(t),
      ),
    ).toEqual([]);
    expect(
      AUTOMATION_MANAGER_TOOLS.some((t) => (AUTOMATION_TOOLS as readonly string[]).includes(t)),
    ).toBe(false);
  });

  test("auto1_a_call_past_the_list_is_refused_whatever_the_project_allows", async () => {
    const deps = {
      refusal: () => undefined,
      projects: async () => [{ id: "shop" }, { id: "docs" }],
      automation: { ...server, paths: false, project: "shop" },
    } as never;
    for (const name of [
      "manager_start_task",
      "manager_exec",
      "manager_run_command",
      "pipeline_decide_gate",
    ]) {
      expect(await callManagerNodeTool(deps, name, { project: "shop" })).toMatchObject({
        ok: false,
      });
    }
    const listed = await callManagerNodeTool(deps, "manager_projects", {});
    expect(listed).toMatchObject({ ok: true, projects: [{ project: "shop" }] });
    expect(await callManagerNodeTool(deps, "task_list", { project: "docs" })).toMatchObject({
      ok: false,
    });
  });
});
