/**
 * TASK-Y5R7, the plugin's card: what the card says of a plugin is built from what the node reads in its manifest
 * (the trust summary), and its settings are reached from it, not drawn on it (docs/plans/plugin_card_plan.md).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InstalledPluginView, PluginSummaryView, PluginView } from "@kodel-ai/node-client";
import { parseManifest, trustSummary } from "@kodel-ai/pipeline-core/plugins";
import { projectMenu, projectRowOf } from "../../ui/src/installed-model";
import {
  features,
  permissionGroups,
  signInWords,
  versionsWay,
} from "../../ui/src/plugin-screen-model";
import { NODE_SECTIONS, PROJECT_SECTIONS } from "../../ui/src/settings-menu";

const hashes = { tree: "a".repeat(64), manifest: "b".repeat(64), config: "c".repeat(64) };

const githubSummary = (): PluginSummaryView => {
  const manifest = parseManifest(
    readFileSync(join(import.meta.dir, "../../../plugins/github/kodel-plugin.json"), "utf8"),
    { bundled: true },
  );
  return trustSummary({
    manifest,
    from: "builtin:github",
    options: {},
    source: {},
    hashes,
    files: 1,
    bytes: 1,
  });
};

const record = (over: Partial<InstalledPluginView> = {}): InstalledPluginView => ({
  plugin: "github",
  title: "GitHub",
  version: "0.1.0",
  from: "builtin:github",
  state: "bundled",
  parts: ["tasks", "tools", "steps", "code"],
  off: [],
  options: {},
  projects: [
    {
      project: "projects/kodel",
      id: "kodel",
      name: "kodel",
      parts: { tasks: { on: true }, code: { on: true } },
      config: "c1",
      own_network: false,
    },
    {
      project: "projects/app",
      id: "app",
      name: "app",
      parts: {},
      config: "c2",
      own_network: false,
    },
    {
      project: "checkouts/x",
      name: "x",
      parts: { tasks: { on: true } },
      config: "c3",
      own_network: false,
    },
  ],
  ...over,
});

describe("y5r7 the plugin's card", () => {
  test("y5r7_card_summary_carries_the_manifests_words_tools_and_steps", () => {
    const s = githubSummary();
    expect(s.title).toBe("GitHub");
    expect(s.description).toBeString();
    expect(s.tools).toContain("pr_open");
    expect(s.steps?.map((x) => x.name)).toEqual(["pr"]);
    expect(s.steps?.[0]?.title).toBe("Pull request");
  });

  test("y5r7_card_features_name_every_part_in_words_and_lose_no_step", () => {
    const list = features("github", githubSummary());
    expect(list.map((f) => f.name)).toEqual([
      "Tasks",
      "Pull requests",
      "Tools for agents",
      "Step github.pr",
      "Window",
    ]);
    const text = list.map((f) => f.text).join(" ");
    // No key of the manifest reaches the person: "runs (attach)" is a sentence.
    expect(text).not.toContain("(attach)");
    expect(text).toContain("A run is linked to its issue.");
    expect(list.find((f) => f.name === "Tools for agents")?.names).toContain("ci_logs");
    expect(list.find((f) => f.name === "Pull requests")?.text).toContain("github.com");
    expect(features("x", undefined)).toEqual([]);
  });

  test("y5r7_card_permissions_are_read_only_groups", () => {
    const p: Pick<PluginView, "permissions" | "summary"> = {
      permissions: [
        { key: "network:a", kind: "network", text: "Talks to a", risk: "normal" },
        { key: "push", kind: "push", text: "Pushes the branch of a run", risk: "high" },
        { key: "sign_in:github", kind: "sign_in", text: "As the node", risk: "high", off: true },
      ],
    };
    expect(permissionGroups(p).map((g) => [g.title, g.lines.map((l) => l.key)])).toEqual([
      ["Reads and talks to", ["network:a"]],
      ["Can do", ["push", "sign_in:github"]],
    ]);
    expect(permissionGroups({})).toEqual([]);
  });

  test("y5r7_card_project_settings_menu_lists_the_nodes_projects", () => {
    expect(projectMenu(record(), "kodel")).toEqual([
      { id: "app", name: "app", on: "off" },
      { id: "kodel", name: "kodel", on: "Tasks, Code" },
    ]);
    // An older node keeps no record: the menu has the project at hand only.
    expect(projectMenu(null, "kodel")).toEqual([{ id: "kodel", name: "kodel", on: "" }]);
    expect(projectRowOf(record(), "app")?.word).toBe("Not used");
    expect(projectRowOf(record(), "nope")).toBeUndefined();
  });

  test("y5r7_card_github_sign_in_says_it_is_the_nodes", () => {
    const s = {
      name: "github",
      provider: "github",
      required: true,
      signed_in: false,
      flows: [],
      hosts: ["api.github.com"],
      client_overridden: false,
      client_secret_set: false,
    } as const;
    expect(signInWords({ ...s, flows: [...s.flows], hosts: [...s.hosts] }, 0)).toBe(
      "The node is not signed in to GitHub",
    );
  });

  test("y5r7_card_settings_have_a_plugins_section_for_the_node_and_each_project", () => {
    expect(NODE_SECTIONS.some((s) => s.id === "plugins")).toBe(true);
    expect(PROJECT_SECTIONS.some((s) => s.id === "plugins")).toBe(true);
  });

  test("y5r7_card_catalog_plugin_has_no_git_fetch", () => {
    const git =
      "git:https://github.com/kodelai/kodel-jira#56cdbfde95cfe7f390768c61e228049b7c9dce77";
    const jira = record({ plugin: "jira", from: git, state: "trusted", ref: "catalog:kodel" });
    // A plugin of the catalog follows the catalog's versions: Installed, never Fetch the latest.
    expect(versionsWay(git, jira)).toBe("catalog");
    // One added from git, by a branch or with no ref, keeps Fetch the latest.
    expect(versionsWay(git, record({ plugin: "jira", from: git, ref: "main" }))).toBe("git");
    expect(versionsWay(git, record({ plugin: "jira", from: git }))).toBe("git");
    // A project's own git plugin, which the node keeps no record of, too.
    expect(versionsWay(git, null)).toBe("git");
    // Bundled and folder plugins have neither.
    expect(versionsWay("builtin:github", record())).toBe("none");
    expect(versionsWay("path:/x/plugin", null)).toBe("none");
  });
});
