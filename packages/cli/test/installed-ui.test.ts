/**
 * TASK-Y5R7, task 6: the Projects section of a plugin's panel and the Installed list (`packages/ui/src/installed-model.ts`):
 * each project of the node with a box per part, a part off with its reason, the record's tools as a plugin's row.
 */
import { describe, expect, test } from "bun:test";
import type { InstalledPluginView, NodeConnectorView } from "@kodel-ai/node-client";
import { catalogBadge, projectBadge, reachLine } from "../../ui/src/connectors-model";
import {
  installedGroups,
  installedSource,
  installedState,
  mayTurnOn,
  ownSettingsText,
  projectRows,
  rowLine,
  sourceText,
  updateButton,
  updateModel,
  versionsNewestFirst,
} from "../../ui/src/installed-model";

const view = (over: Partial<InstalledPluginView> = {}): InstalledPluginView => ({
  plugin: "jira",
  title: "Jira",
  version: "1.2.0",
  from: "git:https://github.com/acme/kodel-jira#3f9c",
  ref: "v1.2.0",
  state: "trusted",
  parts: ["tasks", "tools", "steps"],
  off: [],
  options: { url: "https://acme.atlassian.net" },
  projects: [
    {
      project: "projects/web",
      id: "web",
      name: "web",
      parts: {
        tasks: { on: true },
        tools: {
          on: false,
          reason: "the connector's settings differ from the task source's here: url",
        },
      },
      options: { url: "https://other.atlassian.net" },
      config: "c1",
      own_network: true,
    },
    {
      project: "projects/api",
      id: "api",
      name: "api",
      parts: {},
      config: "c0",
      own_network: false,
    },
    { project: "checkouts/k1", parts: {}, config: "c0", own_network: false },
    { project: "checkouts/k2", parts: { tasks: { on: true } }, config: "c0", own_network: false },
  ],
  ...over,
});

describe("y5r7 the Projects section", () => {
  test("y5r7_projects_panel_rows_show_parts_state_and_reason", () => {
    const rows = projectRows(view());
    // The node's projects by name, then those outside its registry that the record names; a stranger never.
    expect(rows.map((r) => r.id ?? r.key)).toEqual(["api", "web", "checkouts/k2"]);
    const web = rows.find((r) => r.id === "web");
    expect(web?.cells.map((c) => [c.part, c.state])).toEqual([
      ["tasks", "on"],
      ["tools", "off"],
      ["steps", "none"],
    ]);
    expect(web?.cells[1]?.reason).toContain("settings differ");
    expect(web?.word).toBe("Partly on");
    expect(rows.find((r) => r.id === "api")?.word).toBe("Not used");
    expect(web?.ownNetwork).toBe(true);
    expect(web === undefined ? "" : ownSettingsText(web)).toBe("url = https://other.atlassian.net");
  });

  test("y5r7_projects_panel_turns_on_only_a_trusted_plugin", () => {
    expect(mayTurnOn(view())).toBe(true);
    expect(mayTurnOn(view({ state: "untrusted" }))).toBe(false);
    expect(mayTurnOn(view({ state: "changed" }))).toBe(false);
    expect(mayTurnOn(view({ state: "bundled" }))).toBe(true);
    expect(installedSource(view())).toBe("https://github.com/acme/kodel-jira · v1.2.0");
    expect(installedSource(view({ from: "builtin:github", ref: undefined }))).toBe(
      "Built into Kodel",
    );
  });

  test("y5r7_connectors_show_a_records_tools_as_the_plugins", () => {
    const c: NodeConnectorView = {
      id: "jira",
      entry: { transport: { kind: "plugin", from: "git:x#1" } },
      secrets: [],
      config: "",
      plugin: "jira",
    };
    expect(catalogBadge(c)).toEqual({ tone: "done", text: "Plugin" });
    expect(reachLine(c)).toContain("turned on in its panel");
    const untrusted = {
      id: "jira",
      transport: "plugin",
      source: "local",
      facts: { id: "jira", state: "untrusted" as const, tools: [], grant: undefined },
    };
    expect(projectBadge(untrusted, "jira").text).toBe("Off");
    expect(
      projectBadge({ ...untrusted, facts: { ...untrusted.facts, grant: "all" } }, "jira").text,
    ).toBe("Not trusted");
    expect(projectBadge(untrusted).text).toBe("Not approved on the node");
  });
});

describe("y5r7 the Installed tab", () => {
  const offer = {
    version: "1.3.0",
    from: "git:https://github.com/acme/kodel-jira#4a0b",
    ref: "catalog:kodel",
    shown: { tree: "t", manifest: "m", config: "c" },
    permissions: [
      {
        key: "network:url",
        kind: "network" as const,
        text: "Talks to the Jira address",
        risk: "normal" as const,
      },
      {
        key: "exec:make sync",
        kind: "exec" as const,
        text: "Runs make sync",
        risk: "high" as const,
        need: "the sync step",
        off: true,
      },
      { key: "tool:sync", kind: "tools" as const, text: "A tool: sync", risk: "normal" as const },
    ],
  };
  const withPerms = (over: Partial<InstalledPluginView> = {}) =>
    view({
      permissions: [
        { key: "network:url", kind: "network", text: "Talks to the Jira address", risk: "normal" },
      ],
      ...over,
    });

  test("y5r7_installed_rows_state_and_one_action", () => {
    expect(installedState(view())).toEqual({ tone: "done", word: "Working" });
    expect(installedState(view({ state: "untrusted" })).action?.kind).toBe("trust");
    expect(installedState(view({ state: "changed" })).action?.label).toBe("Review and trust");
    expect(installedState(view({ projects: [] }))).toMatchObject({
      word: "Not used",
      action: { kind: "projects", label: "Add to projects" },
    });
    expect(installedState(withPerms({ offer }))).toMatchObject({
      tone: "run",
      word: "Update available",
      action: { kind: "update", label: "Update" },
    });
    // An offer that cannot be read is no update to press.
    expect(installedState(withPerms({ offer: { ...offer, problem: "gone" } })).word).toBe(
      "Working",
    );
    expect(rowLine(view({ group: "kodel" }))).toBe(
      "From the Kodel catalog · used in checkouts/k2, web",
    );
    expect(rowLine(view({ from: "builtin:github", projects: [] }))).toBe(
      "Comes with Kodel · not used in any project",
    );
    expect(rowLine(view({ group: "outside" }))).toBe(
      "https://github.com/acme/kodel-jira · v1.2.0 · used in checkouts/k2, web",
    );
  });

  test("y5r7_installed_tab_groups_github_by_kodel", () => {
    const groups = installedGroups([
      view({ plugin: "weather", title: "Weather", group: "community" }),
      view({ plugin: "github", title: "GitHub", from: "builtin:github" }),
      view({ plugin: "docs", title: "Docs", from: "git:https://example.com/docs#1" }),
      view({ plugin: "jira", title: "Jira", group: "kodel" }),
    ]);
    expect(groups.map((g) => [g.label, g.plugins.map((p) => p.plugin)])).toEqual([
      ["By Kodel", ["github", "jira"]],
      ["Community", ["weather"]],
      ["Outside the catalog", ["docs"]],
    ]);
  });

  test("y5r7_update_asks_for_each_added_permission", () => {
    const u = updateModel(withPerms({ offer }));
    expect(u?.from).toBe("1.2.0");
    expect(u?.added.map((l) => l.key)).toEqual(["exec:make sync"]);
    // A tool comes with the update: nothing to allow, and no box that would do nothing.
    expect(u?.comes.map((l) => l.key)).toEqual(["tool:sync"]);
    if (u === undefined) throw new Error("no update");
    expect(updateButton(u, 0)).toBe("Update to 1.3.0 without it");
    expect(updateButton(u, 1)).toBe("Update to 1.3.0 and allow it");
    expect(updateButton({ ...u, added: [] }, 0)).toBe("Update to 1.3.0");
  });

  test("y5r7_installed_panel_versions_newest_first_and_source", () => {
    expect(
      versionsNewestFirst([
        { version: "1.2.0" },
        { version: "1.10.0" },
        { version: "1.10.0-rc.1" },
        { version: "1.9.3" },
      ]).map((v) => v.version),
    ).toEqual(["1.10.0", "1.10.0-rc.1", "1.9.3", "1.2.0"]);
    expect(
      sourceText(
        view({
          group: "kodel",
          from: "git:https://github.com/kodelai/kodel-jira#3f9c",
          ref: "catalog:kodel",
        }),
      ),
    ).toBe("https://github.com/kodelai/kodel-jira");
    expect(sourceText(view({ from: "builtin:github" }))).toBe("Comes with Kodel");
  });
});
