/**
 * G-26: the bundled GitHub on a clean state base, turned on in each way the window and the commands have. After any
 * of them a run with the step `github.pr` is accepted (nothing is withheld), and the record says the same as the
 * window. The approval needs the plugin's tools listed, so its processes run on Node 25.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
  pluginPlace,
  readProjectSettings,
  revokeConnector,
  updateProjectSettings,
  writeMigration,
} from "../src";
import { codeHostNeed } from "../src/plugins/code-host";
import { loadPluginSteps } from "../src/plugins/steps";
import { test25 } from "./helpers/node25";

let dir: string;
let state: string;
let root: string;
let place: ConnectorPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-g26-")));
  state = join(dir, "state");
  root = join(dir, "root");
  mkdirSync(state);
  mkdirSync(join(root, ".kodel"), { recursive: true });
  place = await connectorPlace(root, env());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const installed = () => new InstalledPlugins(state);
const github = async () => {
  const record = await installed().read("github");
  if (record === undefined) throw new Error("no record of github");
  return record;
};
/** Why a run with `github.pr` is refused here; undefined when it starts. */
const refusal = async () => (await loadPluginSteps({ root, env: env() }))?.withheld?.("github");
const given = async () =>
  (await loadPluginSteps({ root, env: env() }))?.manifest("github") !== undefined;

const add = () =>
  place.store.put("github", { transport: { kind: "plugin", from: "builtin:github" } });
const approve = async () => {
  const entry = (await place.store.readCatalog()).connectors.github;
  if (entry === undefined) throw new Error("no entry");
  const tools = await place.source.probe("github", place.scope, {
    signal: AbortSignal.timeout(60_000),
  });
  await place.store.approve(
    "github",
    { config: await place.store.configHash("github", entry), tools },
    { kind: "terminal" },
    new Date(),
  );
};
const turnOn = async () => {
  const pp = await pluginPlace(root, env());
  const view = await installPlugin(state, { folder: "builtin:github", by: "t" }).catch(
    () => undefined,
  );
  const shown = view ?? (await oneInstalled(state, "github"));
  return enableInstalled(state, "github", pp, {
    parts: ["tools", "steps", "code"],
    shown_config: shown.shown?.config ?? "",
    by: "t",
  });
};
/** The record there was on Gleb's node: made while the catalog held an unapproved `github`, so named beside it. */
const besideTheCatalog = () =>
  installed().change("github", () => ({
    v: 1,
    plugin: "github",
    source: { from: "builtin:github" },
    connector: { name: "github-plugin" },
    projects: {},
  }));

describe("g26 the bundled GitHub turned on", () => {
  test("g26_the_switch_makes_the_step_start_and_stop", async () => {
    await turnOn();
    expect(await given()).toBe(true);
    expect(await refusal()).toBeUndefined();
    await disableInstalled(state, "github", await pluginPlace(root, env()), {
      parts: ["tools", "steps", "code"],
      by: "t",
    });
    expect(await given()).toBe(false);
    expect(await refusal()).toContain("turned off");
  });

  test("g01_the_code_host_off_stops_the_engines_steps_and_not_the_plugins_own", async () => {
    await turnOn();
    await disableInstalled(state, "github", await pluginPlace(root, env()), {
      parts: ["code"],
      by: "t",
    });
    const need = (signInOnly: boolean) =>
      codeHostNeed({
        base: state,
        projectRoot: root,
        remoteUrl: "https://github.com/acme/x.git",
        env: env(),
        signInOnly,
      });
    expect((await need(false))?.status).toBe("plugin_off");
    expect((await need(true))?.status).toBe("needs_auth");
  });

  test("g26_an_unapproved_connector_of_it_does_not_hold_its_name", async () => {
    await add();
    await besideTheCatalog();
    await turnOn();
    expect((await github()).connector?.name).toBe("github");
    expect((await place.store.readCatalog()).connectors.github).toBeUndefined();
    expect(await given()).toBe(true);
  });

  test("g26_turned_off_with_no_code_part_its_code_host_is_off_too", async () => {
    await turnOn();
    // As a record made from an approved connector is: it says nothing of the code host.
    await installed().change("github", (r) => {
      if (r === undefined) return undefined;
      const here = r.projects[place.project];
      if (here === undefined) return r;
      const { code: _, ...parts } = here.parts;
      return { ...r, projects: { ...r.projects, [place.project]: { ...here, parts } } };
    });
    await disableInstalled(state, "github", await pluginPlace(root, env()), {
      parts: ["tools", "steps", "code"],
      by: "t",
    });
    expect((await github()).projects[place.project]?.parts.code?.on).toBe(false);
  });

  test("g26_the_switch_widens_a_grant_of_some_tools", async () => {
    await turnOn();
    const pp = await pluginPlace(root, env());
    const shown_config = (await oneInstalled(state, "github")).shown?.config ?? "";
    const set = (allow: string[]) =>
      enableInstalled(state, "github", pp, { parts: ["tools"], allow, shown_config, by: "t" });
    await set(["pr_list"]);
    const tools = async () => (await github()).projects[place.project]?.parts.tools;
    expect(await tools()).toEqual({ on: true, allow: ["pr_list"] });
    await set([]);
    expect(await tools()).toEqual({ on: true });
  });

  test("g26_what_a_withheld_plugin_needs_is_told_apart", async () => {
    const need = async () =>
      (await loadPluginSteps({ root, env: env() }))?.withheldNeed?.("github");
    await turnOn();
    await disableInstalled(state, "github", await pluginPlace(root, env()), { by: "t" });
    expect(await need()).toBe("plugin_off");
    await turnOn();
    expect(await need()).toBeUndefined();
    // Its options are no longer the ones it was turned on with: it is on, and not run.
    await installed().change("github", (r) =>
      r === undefined ? undefined : { ...r, options: { api_url: "https://ghe.acme.dev" } },
    );
    expect(await need()).toBe("plugin_untrusted");
  });

  test("g26_a_foreign_connector_named_github_refuses_the_switch", async () => {
    await place.store.put("github", {
      transport: { kind: "http", url: "https://mcp.example.com" },
    });
    await expect(turnOn()).rejects.toThrow(/github/);
    // Nor is the person's connector taken away for it.
    expect((await place.store.readCatalog()).connectors.github).toBeDefined();
    await besideTheCatalog();
    await expect(turnOn()).rejects.toThrow(/another connector is named "github"/);
  });
});

describe("g26 the bundled GitHub added, approved and granted as a connector", () => {
  test25("g26_added_approved_granted_then_the_step_starts", async () => {
    await add();
    await besideTheCatalog();
    await approve();
    await grantConnector(place, "github", {});
    expect(await refusal()).toBeUndefined();
    expect(await given()).toBe(true);
    const parts = (await github()).projects[place.project]?.parts;
    expect(parts?.tools?.on).toBe(true);
    expect(parts?.steps?.on).toBe(true);
    expect((await readProjectSettings(place.home)).connectors?.github).toBeUndefined();
    expect(await revokeConnector(place, "github")).toBe(true);
    expect(await given()).toBe(false);
  });

  test25("g26_the_switch_takes_an_approved_connector_in_or_leaves_it", async () => {
    await add();
    await besideTheCatalog();
    await approve();
    await turnOn();
    // Into the record, not away: the approval is kept as its history.
    expect((await github()).migrated?.from).toContain("connector:github");
    expect(await given()).toBe(true);

    await installed().change("github", () => undefined);
    await place.store.put("github", {
      transport: {
        kind: "plugin",
        from: "builtin:github",
        options: { api_url: "https://ghe.acme.dev" },
      },
    });
    await besideTheCatalog();
    await approve();
    // Approved with options of its own: it is the person's, and the switch says so.
    await expect(turnOn()).rejects.toThrow(/another connector is named "github"/);
    expect((await place.store.readCatalog()).connectors.github).toBeDefined();
    expect(await place.store.readApproval("github")).toBeDefined();
  });

  test25("g26_a_node_already_in_that_state_is_mended_at_its_start", async () => {
    await add();
    await besideTheCatalog();
    await approve();
    // What the older kodel wrote: the grant in the project's settings, and nothing in the record.
    await updateProjectSettings(place.home, (s) => ({ ...s, connectors: { github: {} } }));
    expect(await given()).toBe(false);
    await writeMigration(state, { by: "local" });
    expect(await given()).toBe(true);
    expect((await github()).connector?.name).toBe("github");
    expect((await place.store.readCatalog()).connectors.github).toBeUndefined();
    // Once: what the person turns off later stays off.
    await revokeConnector(place, "github");
    await writeMigration(state, { by: "local" });
    expect(await given()).toBe(false);
  });
});
