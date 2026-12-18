/**
 * F38 (Task 0 of the plugin marketplace plan): the panel of the bundled GitHub says where it works in a project, its
 * task source and its connector, and turns each on from the window (`packages/ui/src/plugin-screen-model.ts`).
 */
import { describe, expect, test } from "bun:test";
import type {
  BuiltinConnectorBody,
  ConnectorProbeView,
  NodeConnectorView,
  ProjectConnectorView,
} from "@kodel-ai/node-client";
import {
  finishTools,
  githubConnectorBody,
  prepareTools,
  type ToolsClient,
  toolsState,
  turnOffTools,
  whereItWorks,
} from "../../ui/src/plugin-screen-model";

const github = (over: Partial<NodeConnectorView> = {}): NodeConnectorView => ({
  id: "github",
  entry: { title: "GitHub", transport: { kind: "plugin", from: "builtin:github" } },
  secrets: [],
  config: "c".repeat(64),
  ...over,
});
const approved = (fits = true): NodeConnectorView["approval"] => ({
  at: "2026-12-18T10:00:00Z",
  by: "device d1",
  fits,
  tools: 2,
  served: ["github__pr_open", "github__pr_status"],
});
const grantOf = (id: string, grant?: "all"): ProjectConnectorView => ({
  id,
  transport: "plugin",
  source: "local",
  facts: { id, state: "ready", tools: [], ...(grant === undefined ? {} : { grant }) },
});
const probe: ConnectorProbeView = {
  config: "c".repeat(64),
  tools: [{ name: "pr_open", input_schema: {} }],
  tools_hash: "t".repeat(64),
  plugin: { talks_to: ["api.github.com"] },
};

/** A node that answers as the real one would, and writes down every call. */
function fakeNode(calls: string[]): ToolsClient {
  return {
    addBuiltinConnector: async (body: BuiltinConnectorBody) => {
      calls.push(`add ${body.id} ${body.plugin}`);
      return github({ id: body.id });
    },
    probeConnector: async (id, project) => {
      calls.push(`probe ${id} ${project}`);
      return probe;
    },
    approveConnector: async (id, shown, project) => {
      calls.push(
        `approve ${id} ${shown.config.slice(0, 1)}${shown.tools_hash.slice(0, 1)} ${project}`,
      );
      return github({ id, approval: approved() });
    },
    grantConnector: async (project, id, tools) => {
      calls.push(`grant ${project} ${id}${tools === undefined ? "" : ` ${tools.join(",")}`}`);
      return [];
    },
    revokeConnector: async (project, id) => {
      calls.push(`revoke ${project} ${id}`);
      return [];
    },
  };
}

describe("y5r7 where the bundled GitHub works", () => {
  test("y5r7_where_it_works_rows", () => {
    const row = (
      source: string | undefined,
      node: NodeConnectorView[],
      of: ProjectConnectorView[],
    ) =>
      whereItWorks(source, toolsState(node, of)).map((r) => [
        r.key,
        r.state,
        r.actions.map((a) => `${a.kind}:${a.label}`).join(" "),
      ]);
    // Nothing yet: both rows offer to turn it on.
    expect(row(undefined, [], [])).toEqual([
      ["tasks", "Off", "add_source:Turn on"],
      ["tools", "Off", "tools_on:Turn on"],
    ]);
    // A source of issues, and the connector added but not approved.
    expect(row("github", [github()], [])).toEqual([
      ["tasks", "On", "sources:Task sources →"],
      ["tools", "Not approved", "tools_on:Approve"],
    ]);
    // Approved, then changed since: it waits for an approval again.
    expect(row("github", [github({ approval: approved(false) })], [])[1]).toEqual([
      "tools",
      "Changed, not approved",
      "tools_on:Approve",
    ]);
    // Approved on the node, not granted to this project.
    expect(row("github", [github({ approval: approved() })], [grantOf("github")])[1]).toEqual([
      "tools",
      "Off in this project",
      "tools_on:Turn on",
    ]);
    // Granted: a way to the Connectors and a way to take it off.
    expect(
      row("github", [github({ approval: approved() })], [grantOf("github", "all")])[1],
    ).toEqual(["tools", "On", "connectors:Connectors → tools_off:Turn off"]);
    // A connector of the person named `github` that is not the bundled one is not taken for it, nor overwritten.
    const theirs = github({ entry: { transport: { kind: "http", url: "https://mcp.example" } } });
    expect(toolsState([theirs], [])).toEqual({ kind: "none" });
    expect(githubConnectorBody([theirs])).toEqual({
      id: "kodel-github",
      plugin: "builtin:github",
      title: "GitHub",
    });
  });

  test("y5r7_turn_on_tools_adds_approves_grants", async () => {
    const calls: string[] = [];
    const api = fakeNode(calls);
    // From nothing: added, then what approving shows is read; nothing is approved before the person confirms.
    const ready = await prepareTools(api, "app", [], { kind: "none" });
    expect(ready).toEqual({ id: "github", probe });
    expect(calls).toEqual(["add github builtin:github", "probe github app"]);
    await finishTools(api, "app", ready.id, ready.probe);
    expect(calls.slice(2)).toEqual(["approve github ct app", "grant app github"]);

    // Approved already: no probe, no approval, only the grant.
    const again: string[] = [];
    const granted = await prepareTools(fakeNode(again), "app", [github({ approval: approved() })], {
      kind: "not_granted",
      id: "github",
    });
    expect(granted).toEqual({ id: "github" });
    await finishTools(fakeNode(again), "app", granted.id, granted.probe);
    expect(again).toEqual(["grant app github"]);

    // Changed since its approval: it is shown again, not added again.
    const changed: string[] = [];
    await prepareTools(fakeNode(changed), "app", [github({ approval: approved(false) })], {
      kind: "unapproved",
      id: "github",
      changed: true,
    });
    expect(changed).toEqual(["probe github app"]);
  });

  test("y5r7_turn_off_tools_revokes_grant_only", async () => {
    const calls: string[] = [];
    await turnOffTools(fakeNode(calls), "app", "github");
    // The connector and its approval stay for the other projects.
    expect(calls).toEqual(["revoke app github"]);
  });
});
