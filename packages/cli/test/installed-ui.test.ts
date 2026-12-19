/**
 * TASK-Y5R7, task 6: the Projects section of a plugin's panel and the Installed list (`packages/ui/src/installed-model.ts`):
 * each project of the node with a box per part, a part off with its reason, the record's tools as a plugin's row.
 */
import { describe, expect, test } from "bun:test";
import type { InstalledPluginView, NodeConnectorView } from "@kodel-ai/node-client";
import { catalogBadge, projectBadge, reachLine } from "../../ui/src/connectors-model";
import {
  installedBadge,
  installedSource,
  mayTurnOn,
  ownSettingsText,
  projectRows,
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
    expect(installedBadge(view())).toEqual({ tone: "done", text: "2 projects" });
    expect(installedBadge(view({ state: "untrusted" })).text).toBe("Not trusted");
    expect(installedBadge(view({ projects: [] })).text).toBe("Unused");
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
