/**
 * TASK-9W9E: the node's manager reads the settings and their docs, and proposes a change the person decides in a
 * card. No tool of the manager applies a setting.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CardShow,
  checkCardShow,
  MCP_TOOL_RIGHTS,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
} from "@kodel-ai/pipeline-core";
import {
  callManagerNodeTool,
  MANAGER_NODE_TOOL_NAMES,
  type ManagerNodeDeps,
  managerNodeInstructions,
} from "../src/manager-node-server";
import { nodeSettingsService } from "../src/settings-node";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-st-"));
  await mkdir(join(base, "projects", "etude"), { recursive: true });
  await writeFile(
    join(base, "projects", "etude", "config.yaml"),
    "version: 1\nworktree:\n  mode: off\n",
  );
  await writeFile(
    join(base, "projects.yaml"),
    "version: 3\nprojects:\n  - id: etude\n    uuid: 0198f0a2-0000-7000-8000-000000000001\n    path: /p/etude\n",
  );
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const PROJECTS: NodeProjectRef[] = [{ id: "etude", path: "/p/etude" }];
const deps = (over: Partial<ManagerNodeDeps> = {}): ManagerNodeDeps => ({
  version: "0.0.0",
  projects: async () => PROJECTS,
  hostFor: async () => ({}),
  rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
  refusal: () => undefined,
  session: () => "km-1",
  settings: nodeSettingsService({ base, docker: async () => true }),
  ...over,
});

describe("TASK-9W9E settings tools of the manager", () => {
  test("9w9e_settings_docs_lists_topics_and_reads_one", async () => {
    const index = await callManagerNodeTool(deps(), "settings_docs", {});
    expect(index).toMatchObject({ ok: true });
    expect(
      (index as unknown as { topics: { topic: string }[] }).topics.map((t) => t.topic),
    ).toContain("isolation");
    const one = await callManagerNodeTool(deps(), "settings_docs", { topic: "isolation" });
    expect((one as unknown as { text: string }).text).toContain("Own worktree for each run");
    expect(await callManagerNodeTool(deps(), "settings_docs", { topic: "nope" })).toMatchObject({
      ok: false,
      code: "UNKNOWN_TOPIC",
    });
  });

  test("9w9e_settings_get_answers_isolation_with_values_and_sources", async () => {
    const answer = await callManagerNodeTool(deps(), "settings_get", {
      scope: "project",
      project: "etude",
      topic: "isolation",
    });
    const rows = (
      answer as unknown as { settings: { id: string; value?: unknown; source: string }[] }
    ).settings;
    expect(rows.find((r) => r.id === "project.worktree.mode")).toMatchObject({
      value: "off",
      source: "file",
    });
    expect(rows.find((r) => r.id === "node.sandbox.mode")).toMatchObject({
      value: "disk",
      source: "default",
    });
  });

  test("9w9e_a_token_limited_to_projects_cannot_read_or_propose_node_settings", async () => {
    const limited = deps({
      token: {
        snapshot: { rights: "all", projects: ["etude"] },
        current: async () => ({ rights: "all", projects: ["etude"] }),
      },
    });
    expect(await callManagerNodeTool(limited, "settings_get", { scope: "node" })).toMatchObject({
      ok: false,
    });
    expect(
      await callManagerNodeTool(limited, "settings_propose_change", {
        scope: "node",
        title: "t",
        summary: "",
        changes: [{ setting: "node.agents.max", to: 2 }],
      }),
    ).toMatchObject({ ok: false });
    expect(
      await callManagerNodeTool(limited, "settings_get", { scope: "project", project: "etude" }),
    ).toMatchObject({ ok: true });
    // Nor through the project: its ids, its topic, a line of the node in a project's proposal.
    expect(
      await callManagerNodeTool(limited, "settings_get", {
        scope: "project",
        project: "etude",
        ids: ["node.sandbox.mode"],
      }),
    ).toMatchObject({ ok: false });
    const topic = await callManagerNodeTool(limited, "settings_get", {
      scope: "project",
      project: "etude",
      topic: "isolation",
    });
    expect(JSON.stringify(topic)).not.toContain("node.sandbox.mode");
    expect(
      await callManagerNodeTool(limited, "settings_propose_change", {
        scope: "project",
        project: "etude",
        title: "t",
        summary: "",
        changes: [{ setting: "node.sandbox.mode", to: "none" }],
      }),
    ).toMatchObject({ ok: false });
  });

  test("9w9e_propose_keeps_a_proposal_and_shows_its_card", async () => {
    const shown: CardShow[] = [];
    const d = deps({ showCard: async (card) => void shown.push(card) });
    const answer = await callManagerNodeTool(d, "settings_propose_change", {
      scope: "project",
      project: "etude",
      title: "Isolate the runs of etude",
      summary: "you asked",
      changes: [
        { setting: "project.worktree.mode", to: "auto" },
        { setting: "node.sandbox.mode", to: "docker" },
        { setting: "node.sandbox.docker.image", to: "kodel/agent:1" },
      ],
    });
    expect(answer).toMatchObject({ ok: true, status: "proposed", card: "shown", lines: 3 });
    const card = shown[0] as CardShow;
    expect(checkCardShow(card).ok).toBe(true);
    const snapshot = card.snapshot as {
      groups: { section: string; rows: { setting: string; hint?: unknown }[] }[];
    };
    expect(snapshot.groups.map((g) => g.section)).toEqual(["runs", "sandbox"]);
    expect(snapshot.groups[1]?.rows[0]).toMatchObject({
      setting: "node.sandbox.mode",
      hint: { ok: true },
    });
  });

  test("9w9e_propose_refuses_a_credential_value_and_explains_the_line", async () => {
    const answer = await callManagerNodeTool(deps(), "settings_propose_change", {
      scope: "project",
      project: "etude",
      title: "t",
      summary: "",
      changes: [{ setting: "project.secrets.API_KEY", to: "s3cr3t" }],
    });
    expect(answer).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect((answer as { message: string }).message).toContain('stored: "set"');
  });

  test("9w9e_the_manager_has_no_tool_that_applies_settings", async () => {
    const appliers = MANAGER_NODE_TOOL_NAMES.filter((n) => /settings/.test(n));
    expect(appliers.sort()).toEqual([
      "settings_docs",
      "settings_get",
      "settings_propose_change",
      "show_settings_proposal",
    ]);
    expect(MCP_TOOL_RIGHTS.settings_propose_change).toBe("propose");
    expect(managerNodeInstructions()).toContain("you never apply settings");
    const answer = await callManagerNodeTool(deps(), "settings_propose_change", {
      scope: "project",
      project: "etude",
      title: "t",
      summary: "",
      changes: [{ setting: "project.worktree.mode", to: "auto" }],
    });
    expect(answer).toMatchObject({ ok: true });
    expect(await readFile(join(base, "projects", "etude", "config.yaml"), "utf8")).toContain(
      "mode: off",
    );
  });
});
