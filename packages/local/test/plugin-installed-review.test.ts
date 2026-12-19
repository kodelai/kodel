/**
 * The fixes of the review of the one plugin record (TASK-Y5R7, task 6, part 4): what an install takes from the
 * person's input, an update's new permissions, a manager's grant from before, a part turned off by the person.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_ID } from "@kodel-ai/pipeline-core/plugins";
import {
  disableInstalled,
  enableInstalled,
  InstalledPlugins,
  installPlugin,
  oneInstalled,
  type PluginPlace,
  pluginPartsOf,
  pluginPlace,
  setManagerConnectorGrant,
  trustInstalled,
  updateInstalled,
} from "../src";
import { writePlugin } from "./helpers/plugins";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");

let dir: string;
let state: string;
let root: string;
let tools: string;
let plugins: PluginPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7v-")));
  state = join(dir, "state");
  root = join(dir, "root");
  tools = join(dir, "src", "mytools");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  mkdirSync(state);
  cpSync(FIXTURE, tools, { recursive: true });
  plugins = await pluginPlace(root, env());
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const trusted = async (id: string) => {
  const v = await oneInstalled(state, id);
  if (v.shown === undefined) throw new Error("not read");
  return trustInstalled(state, id, { shown: v.shown, via: { kind: "terminal" }, by: "terminal" });
};

describe("y5r7 review: install", () => {
  test("y5r7_install_refuses_a_folder_outside_the_repository_and_tokens_in_the_url", async () => {
    // refused before anything is fetched: no network is used
    for (const git of [
      { url: "https://example.com/acme/plugins.git", ref: "main", subdir: "../outside" },
      { url: "https://example.com/acme/plugins.git?private_token=abc123", ref: "main" },
      { url: "deploy:s3cr3t@example.com:acme/plugins.git", ref: "main" },
    ]) {
      await expect(installPlugin(state, { git, by: "terminal" })).rejects.toThrow(
        /inside it|query|token/,
      );
    }
    expect(existsSync(join(state, "plugins", "git"))).toBe(false);
    // where a git source waits is a name no plugin can have
    expect(PLUGIN_ID.test(".incoming")).toBe(false);
  });
});

describe("y5r7 review: update", () => {
  test("y5r7_update_new_permissions_start_off", async () => {
    const v1 = join(dir, "src", "net1");
    const v2 = join(dir, "src", "net2");
    writePlugin(v1, "net", "export default { setup() {} };\n", {
      api: 2,
      permissions: { network: ["a.example.com"] },
    });
    writePlugin(v2, "net", "export default { setup() {} };\n", {
      api: 2,
      version: "0.2.0",
      permissions: { network: ["a.example.com", "b.example.com"] },
    });
    await installPlugin(state, { folder: v1, by: "terminal" });
    await trusted("net");
    await new InstalledPlugins(state).writeOffer({
      v: 1,
      plugin: "net",
      version: "0.2.0",
      from: v2,
      commit: "0".repeat(40),
      ref: "main",
      found_at: new Date().toISOString(),
    });
    const view = await oneInstalled(state, "net");
    const offer = view.offer;
    if (offer?.shown === undefined) throw new Error(`offer not read: ${offer?.problem}`);
    expect(offer.off?.some((k) => k.includes("b.example.com"))).toBe(true);
    expect(offer.off?.some((k) => k.includes("a.example.com"))).toBe(false);
    await updateInstalled(state, "net", {
      shown: offer.shown,
      via: { kind: "terminal" },
      by: "terminal",
    });
    const record = await new InstalledPlugins(state).read("net");
    expect(record?.source.from).toBe(v2);
    expect(record?.off?.some((k) => k.includes("b.example.com"))).toBe(true);
  });
});

describe("y5r7 review: names and parts", () => {
  test("y5r7_manager_grant_from_before_blocks_tools_until_revoked", async () => {
    await setManagerConnectorGrant(state, "mytools", {});
    await installPlugin(state, { folder: tools, by: "terminal" });
    await trusted("mytools");
    const config = (await oneInstalled(state, "mytools")).shown?.config as string;
    await expect(
      enableInstalled(state, "mytools", plugins, {
        parts: ["tools"],
        shown_config: config,
        by: "terminal",
      }),
    ).rejects.toThrow(/manager has a grant named mytools/);
    await setManagerConnectorGrant(state, "mytools", undefined);
    await enableInstalled(state, "mytools", plugins, {
      parts: ["tools"],
      shown_config: config,
      by: "terminal",
    });
  });

  test("y5r7_disabled_code_part_stays_off_with_the_reason", async () => {
    const folder = join(dir, "src", "hosty");
    writePlugin(folder, "hosty", "export default { setup() {} };\n", {
      api: 2,
      code: { hosts: ["git.example.com"] },
    });
    await installPlugin(state, { folder, by: "terminal" });
    await trusted("hosty");
    const config = (await oneInstalled(state, "hosty")).shown?.config as string;
    const parts = (await oneInstalled(state, "hosty")).parts;
    expect(parts).toContain("code");
    await enableInstalled(state, "hosty", plugins, {
      parts: ["code"],
      shown_config: config,
      by: "terminal",
    });
    await disableInstalled(state, "hosty", plugins, { parts: ["code"], by: "terminal" });
    const views = await pluginPartsOf(state, plugins.home);
    expect(views.map((v) => [v.plugin, v.part, v.state])).toEqual([
      ["hosty", "code", { on: false, reason: "turned off by the person" }],
    ]);
    expect(views[0]?.codeHosts).toEqual(["git.example.com"]);
  });
});
