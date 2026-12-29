/**
 * G-26 (and F38): the bundled GitHub has one switch in a project, over its tools, its steps and its code host. Its
 * panel, the project's Plugins and the project's Connectors read it from the node's one record.
 */
import { describe, expect, test } from "bun:test";
import type {
  InstalledPluginView,
  InstalledProjectView,
  NodeConnectorView,
} from "@kodel-ai/node-client";
import { TURNED_OFF } from "../../local/src/plugins/admin";
import {
  type GithubSwitchClient,
  projectRowOf,
  saysWhy,
  switchGithub,
} from "../../ui/src/installed-model";
import {
  githubNameTaken,
  panelPluginOf,
  pendingSource,
  whereItWorks,
} from "../../ui/src/plugin-screen-model";

type Parts = InstalledProjectView["parts"];
const on = { on: true };
const off = { on: false, reason: "turned off by the person" };
const record = (parts: Parts, over: Partial<InstalledPluginView> = {}): InstalledPluginView => ({
  plugin: "github",
  title: "GitHub",
  from: "builtin:github",
  state: "bundled",
  parts: ["tasks", "tools", "steps", "code"],
  off: [],
  options: {},
  projects: [
    { project: "projects/app", id: "app", name: "app", parts, config: "c1", own_network: false },
  ],
  ...over,
});

/** A node that answers as the real one would, and writes down every call. */
function fakeNode(calls: string[], kept?: InstalledPluginView): GithubSwitchClient {
  let now = kept;
  return {
    installedPlugin: async (id) => {
      calls.push(`read ${id}`);
      if (now === undefined) throw new Error("not installed");
      return now;
    },
    installPlugin: async (body) => {
      calls.push(`install ${body.folder}`);
      now = record({});
      return now;
    },
    enableInstalled: async (id, project, body) => {
      calls.push(
        `on ${id} ${project} ${body.parts.join(",")} ${body.shown_config} ${body.allow?.length}`,
      );
      return record({ tools: on, steps: on, code: on });
    },
    disableInstalled: async (id, project, parts) => {
      calls.push(`off ${id} ${project} ${parts?.join(",")}`);
      return record({ tools: off, steps: off, code: off });
    },
  };
}

describe("g26 one switch of the bundled GitHub", () => {
  test("g26_the_switch_says_on_only_when_a_step_would_start", () => {
    const state = (v: InstalledPluginView | null) =>
      whereItWorks(undefined, v, "app").find((r) => r.key === "pulls")?.state;
    expect(state(null)).toBe("Off");
    expect(state(record({}))).toBe("Off");
    // The issues alone (a task source) do not turn the pull requests on.
    expect(state(record({ tasks: on, code: on }))).toBe("Off");
    expect(state(record({ tools: on, steps: on, code: on }))).toBe("On");
    // A record that says nothing of the code host leaves github.com to it: the step works.
    expect(state(record({ tools: on, steps: on }))).toBe("On");
    expect(state(record({ tools: on }))).toBe("Partly on");
    expect(state(record({ tools: on, steps: on, code: off }))).toBe("Partly on");
    // Given some of its tools only, by an older kodel's grant: a step that needs another is refused.
    expect(state(record({ tools: { on: true, allow: ["pr_list"] }, steps: on, code: on }))).toBe(
      "Partly on",
    );
    expect(state(record({ tools: off, steps: off, code: off }))).toBe("Off");
    expect(state(record({ tools: on, steps: on, code: on }, { state: "changed" }))).toBe(
      "Not trusted",
    );
    expect(whereItWorks("github", null, "app")[0]).toMatchObject({ key: "tasks", state: "On" });
  });

  test("g26_a_project_shows_one_box_for_the_pull_requests", () => {
    const boxes = (v: InstalledPluginView) =>
      projectRowOf(v, "app")
        ?.cells.filter((c) => c.elsewhere !== true)
        .map((c) => [c.label, c.state, c.parts.join(",")]);
    expect(boxes(record({ tools: on, steps: on, code: on }))).toEqual([
      ["Pull requests", "on", "tools,steps,code"],
    ]);
    expect(boxes(record({ tools: off }))).toEqual([["Pull requests", "off", "tools,steps,code"]]);
    // Another plugin keeps a box per part.
    expect(boxes(record({ tools: on }, { from: "/p/jira", parts: ["tools", "steps"] }))).toEqual([
      ["Tools", "on", "tools"],
      ["Steps", "none", "steps"],
    ]);
  });

  test("g26_the_switch_turns_everything_on_and_off_together", async () => {
    const calls: string[] = [];
    await switchGithub(fakeNode(calls), "app", true);
    expect(calls).toEqual([
      "read github",
      "install builtin:github",
      "on github app tools,steps,code c1 0",
    ]);
    const kept: string[] = [];
    await switchGithub(fakeNode(kept, record({})), "app", true);
    expect(kept).toEqual(["read github", "on github app tools,steps,code c1 0"]);
    const gone: string[] = [];
    await switchGithub(fakeNode(gone, record({ tools: on })), "app", false);
    expect(gone).toEqual(["off github app tools,steps,code"]);
  });

  test("g26_settings_of_the_projects_own_are_asked_about_first", async () => {
    const own = record({});
    const p = own.projects[0] as InstalledProjectView;
    own.projects = [{ ...p, own_network: true, options: { api_url: "https://ghe.acme.dev" } }];
    const calls: string[] = [];
    expect(await switchGithub(fakeNode(calls, own), "app", true, () => false)).toBeUndefined();
    expect(calls).toEqual(["read github"]);
  });

  test("g26_a_foreign_connector_named_github_is_not_taken_for_it", () => {
    const c = (from: NodeConnectorView["entry"]["transport"]): NodeConnectorView => ({
      id: "github",
      entry: { transport: from },
      secrets: [],
      config: "",
    });
    expect(githubNameTaken([c({ kind: "http", url: "https://mcp.example" })])).toBe(true);
    expect(githubNameTaken([c({ kind: "plugin", from: "builtin:github" })])).toBe(false);
  });
});

describe("y5r7 GitHub's panel opened from its connector", () => {
  test("y5r7_panel_finds_bundled_github_by_source", () => {
    const plugins = [
      { id: "gh", from: "builtin:github" },
      { id: "jira", from: "/plugins/jira" },
    ];
    // The connector's "Plugin" opens `github`: the project's bundled GitHub, whatever its source is called, so its
    // sign-ins and its doctor are read by that id.
    expect(panelPluginOf(plugins, "github")?.id).toBe("gh");
    expect(panelPluginOf(plugins, "jira")?.id).toBe("jira");
    // A plugin of the project named `github` is itself, bundled or not.
    expect(panelPluginOf([{ id: "github", from: "/mine" }, ...plugins], "github")?.id).toBe(
      "github",
    );
    expect(panelPluginOf([{ id: "jira", from: "/plugins/jira" }], "github")).toBeUndefined();
  });

  test("y5r7_tasks_turn_on_opens_the_add_form", () => {
    // What the Task sources read from PENDING_SOURCE_KEY to open their add form (plugins.tsx).
    expect(pendingSource("app", "github")).toEqual({ project: "app", kind: "github" });
  });
});

test("g26_a_part_the_person_turned_off_gives_no_reason", () => {
  const cell = { part: "tools", parts: ["tools"], label: "Pull requests" } as const;
  const why = (state: "on" | "off" | "partly" | "none", reason?: string) =>
    saysWhy({ ...cell, parts: ["tools"], state, ...(reason === undefined ? {} : { reason }) });
  expect(why("off", TURNED_OFF)).toBe(false);
  expect(why("none")).toBe(false);
  expect(why("on")).toBe(false);
  expect(why("off", "its code changed")).toBe(true);
  expect(why("partly", TURNED_OFF)).toBe(true);
});
