/**
 * The person's decisions about a plugin's one record (TASK-Y5R7, task 6, part 4): install, trust as shown, turn parts
 * on in a project as its settings were shown, a connector's grant of the record's name, the refusals. No plugin
 * process is started but where a test lists tools.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConnectorPlace,
  connectorPlace,
  disableInstalled,
  enableInstalled,
  grantConnector,
  InstalledPlugins,
  installPlugin,
  oneInstalled,
  type PluginPlace,
  pluginPlace,
  revokeConnector,
  trustInstalled,
  untrustInstalled,
} from "../src";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");
const o = () => ({ signal: AbortSignal.timeout(60_000) });

let dir: string;
let state: string;
let root: string;
let tools: string;
let place: ConnectorPlace;
let plugins: PluginPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7i-")));
  state = join(dir, "state");
  root = join(dir, "root");
  tools = join(dir, "src", "mytools");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  mkdirSync(state);
  cpSync(FIXTURE, tools, { recursive: true });
  place = await connectorPlace(root, env());
  plugins = await pluginPlace(root, env());
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const install = () => installPlugin(state, { folder: tools, by: "terminal" });
const trust = async () => {
  const v = await oneInstalled(state, "mytools");
  if (v.shown === undefined) throw new Error("not read");
  return trustInstalled(state, "mytools", {
    shown: v.shown,
    via: { kind: "terminal" },
    by: "terminal",
  });
};
const nodeConfig = async () => {
  const v = await oneInstalled(state, "mytools");
  if (v.shown === undefined) throw new Error("not read");
  return v.shown.config;
};

describe("y5r7 the person's decisions about a record", () => {
  test("y5r7_install_writes_a_record_without_trust_or_project", async () => {
    const v = await install();
    expect(v.plugin).toBe("mytools");
    expect(v.state).toBe("untrusted");
    expect(v.parts).toEqual(["tools"]);
    const record = await new InstalledPlugins(state).read("mytools");
    expect(record?.trust).toBeUndefined();
    expect(record?.projects).toEqual({});
    await expect(install()).rejects.toThrow(/installed on this node already/);
  });

  test("y5r7_enable_refused_until_trusted", async () => {
    await install();
    await expect(
      enableInstalled(state, "mytools", plugins, {
        parts: ["tools"],
        shown_config: await nodeConfig(),
        by: "terminal",
      }),
    ).rejects.toThrow(/not trusted/);
  });

  test("y5r7_trust_refused_when_the_code_changed_since_shown", async () => {
    await install();
    const v = await oneInstalled(state, "mytools");
    if (v.shown === undefined) throw new Error("not read");
    await expect(
      trustInstalled(state, "mytools", {
        shown: { ...v.shown, tree: "0".repeat(64) },
        via: { kind: "terminal" },
        by: "terminal",
      }),
    ).rejects.toThrow(/changed since it was shown/);
    expect((await new InstalledPlugins(state).read("mytools"))?.trust).toBeUndefined();
  });

  test("y5r7_trusted_and_turned_on_serves_its_tools_here_only", async () => {
    await install();
    expect((await trust()).state).toBe("trusted");
    expect((await place.source.list(place.scope, o())).map((c) => c.id)).not.toContain("mytools");
    const v = await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      allow: ["add"],
      shown_config: await nodeConfig(),
      by: "terminal",
    });
    expect(v.projects.find((p) => p.project === plugins.project)?.parts.tools).toEqual({
      on: true,
      allow: ["add"],
    });
    const listed = await place.source.list(place.scope, o());
    expect(listed.map((c) => c.id)).toContain("mytools");
    const lines = await new InstalledPlugins(state).readAudit("mytools");
    expect(lines.map((l) => l.action)).toEqual(["install", "trust", "enable"]);
  });

  test("y5r7_project_network_option_change_needs_person", async () => {
    await install();
    await trust();
    // Api 1 pins every option: the project's own greeting is a config the person must have seen.
    await expect(
      enableInstalled(state, "mytools", plugins, {
        parts: ["tools"],
        options: { greeting: "Hi" },
        shown_config: await nodeConfig(),
        by: "terminal",
      }),
    ).rejects.toThrow(/changed since they were shown/);
    const record = await new InstalledPlugins(state).read("mytools");
    expect(record?.projects[plugins.project]).toBeUndefined();
  });

  test("y5r7_name_taken_by_a_connector_gives_no_tools", async () => {
    await place.store.put("mytools", {
      transport: { kind: "http", url: "https://example.com/mcp" },
    });
    await install();
    await trust();
    await expect(
      enableInstalled(state, "mytools", plugins, {
        parts: ["tools"],
        shown_config: await nodeConfig(),
        by: "terminal",
      }),
    ).rejects.toThrow(/The name mytools is taken by a connector/);
  });

  test("y5r7_grant_and_revoke_of_a_record_name_turn_its_tools_part", async () => {
    await install();
    await trust();
    await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      shown_config: await nodeConfig(),
      by: "terminal",
    });
    await revokeConnector(place, "mytools");
    expect(
      (await new InstalledPlugins(state).read("mytools"))?.projects[plugins.project]?.parts.tools,
    ).toEqual({ on: false, reason: "turned off by the person" });
    await grantConnector(place, "mytools", { tools: ["greet"] });
    expect(
      (await new InstalledPlugins(state).read("mytools"))?.projects[plugins.project]?.parts.tools,
    ).toEqual({ on: true, allow: ["greet"] });
  });

  test("y5r7_approve_refused_for_record_connector", async () => {
    await install();
    await trust();
    await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      shown_config: await nodeConfig(),
      by: "terminal",
    });
    await expect(
      place.store.approve("mytools", { config: "x", tools: [] }, { kind: "terminal" }, new Date()),
    ).rejects.toThrow(/kodel plugin trust mytools/);
    await expect(place.store.remove("mytools")).rejects.toThrow(/remove the plugin/);
  });

  test("y5r7_untrust_stops_the_tools_everywhere", async () => {
    await install();
    await trust();
    await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      shown_config: await nodeConfig(),
      by: "terminal",
    });
    const v = await untrustInstalled(state, "mytools", { by: "terminal" });
    expect(v.state).toBe("untrusted");
    const [facts] = await place.source.facts(["mytools"], place.scope, o());
    expect(facts?.state).toBe("untrusted");
  });

  test("y5r7_disable_keeps_the_part_off_with_the_persons_reason", async () => {
    await install();
    await trust();
    await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      shown_config: await nodeConfig(),
      by: "terminal",
    });
    await disableInstalled(state, "mytools", plugins, { parts: ["tools"], by: "terminal" });
    // off, not gone: the reason stays where the person sees it, and nothing of it is served here
    expect(
      (await new InstalledPlugins(state).read("mytools"))?.projects[plugins.project]?.parts,
    ).toEqual({ tools: { on: false, reason: "turned off by the person" } });
    const [facts] = await place.source.facts(["mytools"], place.scope, o());
    expect(facts?.grant).toBeUndefined();
    const served = await place.source.tools("mytools", place.scope, o()).catch(() => []);
    expect(served).toEqual([]);
    expect(facts?.state).not.toBe("ready");
  });
});
