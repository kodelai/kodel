/** TASK-RDET, part 0.5: what an author writes against — codes of the environment, the tool result, the test host. */
import { describe, expect, test } from "bun:test";
import {
  ENV_ERROR_CODES,
  isEnvErrorCode,
  type KodelPlugin,
  PluginError,
  pluginErrorCodeProblem,
  toolResult,
} from "../src";
import { createTestHost } from "../src/testing";

const manifest = {
  id: "acme",
  version: "1.0.0",
  api: 1,
  entry: "plugin.ts",
  permissions: { links: [{ host: "acme.dev", any_path: true }] },
  tools: [{ name: "open", description: "Open it.", input: { type: "object", properties: {} } }],
  checks: [{ name: "ready", description: "It is ready." }],
};

describe("rdet plugin api", () => {
  test("rdet_env_codes_are_the_authors_and_an_unknown_env_code_is_plugin_failed", () => {
    expect(ENV_ERROR_CODES).toContain("ENV_AUTH_EXPIRED");
    expect(isEnvErrorCode("ENV_RATE_LIMITED")).toBe(true);
    expect(isEnvErrorCode("ENV_SOMETHING")).toBe(false);
    expect(new PluginError("ENV_NO_ACCESS", "no").code).toBe("ENV_NO_ACCESS");
    expect(pluginErrorCodeProblem("ENV_SOMETHING")).toContain("not a code of the environment");
    expect(new PluginError("ENV_SOMETHING", "no").code).toBe("PLUGIN_FAILED");
    expect(new PluginError("env_auth_expired", "no").code).toBe("PLUGIN_FAILED");
    expect(new PluginError("SPACE_NOT_FOUND", "no").code).toBe("SPACE_NOT_FOUND");
  });

  test("rdet_a_tool_result_carries_its_row_its_icon_and_the_data_of_a_view", () => {
    const r = toolResult({
      content: [{ type: "text", text: "{}" }],
      data: { next: 10 },
      display: "Opened #1",
      icon: "git-pull-request",
    });
    expect(r).toMatchObject({ data: { next: 10 }, display: "Opened #1", icon: "git-pull-request" });
  });

  test("rdet_ctx_has_the_caller_facts_status_and_the_run_apart_from_its_working_copy", async () => {
    const seen: Record<string, unknown> = {};
    const plugin: KodelPlugin = {
      setup(host) {
        expect(host.role).toBe("tools");
        expect((host as unknown as Record<string, unknown>).supports).toBeUndefined();
        host.tools.handle("open", async (_i, ctx) => {
          seen.caller = ctx.caller;
          seen.branch = ctx.run?.repos[0]?.branch;
          seen.workspace = ctx.run?.workspace !== undefined;
          ctx.facts.set("pr", { number: 1 });
          ctx.step.status("PR #1");
          ctx.run?.status("PR #1 open");
          return host.tools.result({
            content: [{ type: "text", text: "ok" }],
            display: "Opened #1",
          });
        });
        host.checks.handle("ready", async (_p, ctx) => {
          seen.check = {
            caller: ctx.caller,
            poll: ctx.check.poll,
            previous: ctx.check.previous_facts,
          };
          return { pending: true, waiting: "CI is running" };
        });
        host.refresh({ every_s: 30, facts: ["pr"] }, async (ctx) => ({
          pr: { ...(ctx.facts.pr as object), live: true },
        }));
      },
    };
    const t = await createTestHost(plugin, {
      manifest,
      run: { repos: [{ name: "app", branch: "kodel/x", base: "main" }] },
    });
    await t.callTool("open");
    expect(seen).toMatchObject({ caller: "agent", branch: "kodel/x", workspace: true });
    expect(t.facts).toEqual({ pr: { number: 1 } });
    expect(t.statuses).toEqual([
      { of: "step", text: "PR #1" },
      { of: "run", text: "PR #1 open" },
    ]);
    await t.callCheck("ready");
    expect(seen.check).toEqual({ caller: "engine", poll: 1, previous: { pr: { number: 1 } } });
    expect(await t.refresh()).toEqual([{ pr: { number: 1, live: true } }]);
    // A finished run: who it is stays, its working copy is gone.
    await t.callTool("open", {}, { run: { workspace: false } });
    expect(seen.workspace).toBe(false);
    t.close();
  });

  test("rdet_refresh_is_asked_at_most_every_30_seconds", async () => {
    const plugin: KodelPlugin = {
      setup(host) {
        host.tools.handle("open", () => "ok");
        host.checks.handle("ready", () => ({ passed: true }));
        host.refresh({ every_s: 5, facts: ["pr"] }, () => null);
      },
    };
    await expect(createTestHost(plugin, { manifest })).rejects.toThrow("every_s is at least 30");
  });
});
