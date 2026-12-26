/**
 * Part 8 of the plugin api: kodel's server and dynamic tools. The server declares `tools.listChanged`, adds and removes a
 * plugin's tools when its list changes and tells the client; the engines' allow lists name such a plugin whole.
 */
import { describe, expect, test } from "bun:test";
import type { GatewayTool } from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { KODEL_SERVER_RULE, WORKER_DENIED, workerAllowlist } from "../src/claude-worker";
import { connectorInstructions } from "../src/connector-tools";
import { claudeManagerArgv, claudeManagerArgvProblem } from "../src/manager-claude";
import { createServer, noProjectHost } from "../src/mcp-server";
import { opencodeAllowlist } from "../src/opencode-worker";

const schema = (prop: string): Record<string, unknown> => ({
  type: "object",
  properties: { [prop]: { type: "string" } },
});

const toolOf = (name: string, extra: Partial<GatewayTool> = {}): GatewayTool => ({
  name: `acme__${name}`,
  kind: "plugin",
  connector: "acme",
  tool: name,
  description: `[plugin acme] ${name}.`,
  input_schema: schema(name),
  dynamic: true,
  ...extra,
});

async function connected(first: GatewayTool[]) {
  let tools = first;
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const server = createServer(
    noProjectHost(new KodelError("NO_PROJECT", "none")),
    "0.0.0",
    undefined,
    undefined,
    {
      role: "worker",
      connectors: {
        tools: first,
        gateway: {
          call: async (name) => {
            calls.push(name);
            return { content: [{ type: "text", text: `called ${name}` }] };
          },
        },
        changes: {
          on: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          tools: async () => tools,
        },
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  let notified = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    notified += 1;
  });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    calls,
    notified: () => notified,
    listeners,
    change: async (next: GatewayTool[]) => {
      tools = next;
      for (const fn of listeners) fn();
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 5));
    },
  };
}

const connectorTools = async (client: Client) =>
  (await client.listTools()).tools.filter((t) => t.name.startsWith("acme__"));

describe("papi8 kodel's server", () => {
  test("papi8_the_server_declares_list_changed", async () => {
    const { client } = await connected([toolOf("get_user")]);
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
  });

  test("papi8_a_changed_list_adds_and_removes_tools_and_tells_the_client", async () => {
    const s = await connected([toolOf("get_user"), toolOf("bump")]);
    expect((await connectorTools(s.client)).map((t) => t.name)).toEqual([
      "acme__get_user",
      "acme__bump",
    ]);
    await s.change([toolOf("get_user"), toolOf("extra_0")]);
    expect(s.notified()).toBeGreaterThan(0);
    const listed = await connectorTools(s.client);
    expect(listed.map((t) => t.name).sort()).toEqual(["acme__extra_0", "acme__get_user"]);
    // A new tool is listed with its own schema, and called through the gateway like the others.
    expect(listed.find((t) => t.name === "acme__extra_0")?.inputSchema as unknown).toEqual(
      schema("extra_0"),
    );
    const answer = await s.client.callTool({ name: "acme__extra_0", arguments: {} });
    expect(answer.content).toEqual([{ type: "text", text: "called acme__extra_0" }]);
    // A tool that is gone is not called.
    const gone = await s.client.callTool({ name: "acme__bump", arguments: {} });
    expect(gone.isError).toBe(true);
    expect(s.calls).toEqual(["acme__extra_0"]);
  });

  test("papi8_a_tool_described_otherwise_is_listed_as_it_is_now", async () => {
    const s = await connected([toolOf("get_user")]);
    await s.change([toolOf("get_user", { description: "[plugin acme] Get a user now." })]);
    const [listed] = await connectorTools(s.client);
    expect(listed?.description).toBe("[plugin acme] Get a user now.");
  });

  test("papi8_a_server_with_no_tool_yet_serves_the_ones_that_come", async () => {
    const s = await connected([]);
    expect(await connectorTools(s.client)).toEqual([]);
    await s.change([toolOf("late")]);
    expect((await connectorTools(s.client)).map((t) => t.name)).toEqual(["acme__late"]);
    expect((await connectorTools(s.client))[0]?.inputSchema as unknown).toEqual(schema("late"));
  });

  test("papi8_the_instructions_say_which_plugins_change_and_what_codex_sees", () => {
    const text = connectorInstructions([
      toolOf("get_user"),
      toolOf("x", { dynamic: undefined, connector: "wiki", name: "wiki__x" }),
    ]);
    expect(text).toContain("The tools of acme change while you work");
    expect(text).toContain("codex");
    expect(text).not.toContain("The tools of acme, wiki");
    expect(connectorInstructions([toolOf("x", { dynamic: undefined })])).not.toContain(
      "change while",
    );
  });
});

describe("papi8 the engines' allow lists", () => {
  test("papi8_claude_allows_the_whole_server_for_a_plugin_of_dynamic_tools", () => {
    expect(workerAllowlist(["pipeline_next_step", "wiki__search"])).toContain(
      "mcp__kodel__wiki__search",
    );
    const whole = workerAllowlist(["pipeline_next_step", "acme__*"]);
    expect(whole).toContain(KODEL_SERVER_RULE);
    expect(whole.some((rule) => rule.startsWith("mcp__kodel__"))).toBe(false);
    // The decision tools stay refused by the deny list, which claude reads before the allow list.
    expect(WORKER_DENIED).toContain("mcp__kodel__pipeline_decide_gate");
  });

  test("papi8_opencode_allows_the_plugin_by_its_mask", () => {
    expect(opencodeAllowlist(["acme__*"])).toContain("kodel_acme__* *");
  });

  test("papi8_a_manager_over_claude_takes_the_whole_server_only_for_a_plugin_of_dynamic_tools", () => {
    const argv = claudeManagerArgv({ mcpConfig: "{}", served: ["manager_inbox", "acme__*"] });
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe(KODEL_SERVER_RULE);
    expect(
      claudeManagerArgvProblem(argv, { program: "claude", served: ["manager_inbox", "acme__*"] }),
    ).toBeUndefined();
    // Without one, the whole server is not a manager's rule.
    expect(
      claudeManagerArgvProblem(argv, { program: "claude", served: ["manager_inbox"] }),
    ).toContain("is not a tool of the node's manager server");
  });
});
