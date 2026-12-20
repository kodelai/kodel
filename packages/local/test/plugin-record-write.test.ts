/**
 * The migration of a node's plugins written to disk (TASK-Y5R7, task 6, part 3): the records, the settings of version
 * 4 and the catalog of version 2, written only by the node and the person's commands; what a record holds is never
 * written over by the old files; the person's first decision removes the old trust; the secrets of the same code meet
 * in the record's place. No plugin process is started but where a test says so.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONNECTOR_CATALOG_RECORD_VERSION,
  CONNECTOR_CATALOG_VERSION,
} from "@kodel-ai/pipeline-core";
import {
  PROJECT_SETTINGS_RECORD_VERSION,
  PROJECT_SETTINGS_VERSION,
} from "@kodel-ai/pipeline-core/node";
import { type PluginRecord, pluginSourceKey } from "@kodel-ai/pipeline-core/plugins";
import { parse } from "yaml";
import {
  addPluginSource,
  type ConnectorPlace,
  connectorPlace,
  grantConnector,
  InstalledPlugins,
  inputStamp,
  mergeRecordSecrets,
  PluginAuthStore,
  pluginPartsOf,
  pluginPlace,
  pluginStatuses,
  readProjectSettings,
  trustPluginSource,
  untrustPluginSource,
  writeMigration,
  writeRoots,
} from "../src";
import { bundledPluginsDir } from "../src/plugins/bundled";
import { writePlugin } from "./helpers/plugins";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");
const o = () => ({ signal: AbortSignal.timeout(60_000) });

let dir: string;
let state: string;
let root: string;
let other: string;
let tools: string;
let place: ConnectorPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7w-")));
  state = join(dir, "state");
  root = join(dir, "root");
  other = join(dir, "other");
  tools = join(dir, "src", "mytools");
  for (const r of [root, other]) mkdirSync(join(r, ".kodel"), { recursive: true });
  mkdirSync(state);
  cpSync(FIXTURE, tools, { recursive: true });
  place = await connectorPlace(root, env());
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const approve = async (id: string) => {
  const entry = (await place.store.readCatalog()).connectors[id];
  if (entry === undefined) throw new Error("no entry");
  const listed = await place.source.probe(id, place.scope, o());
  await place.store.approve(
    id,
    { config: await place.store.configHash(id, entry), tools: listed },
    { kind: "terminal" },
    new Date(),
  );
};

/** A tracker plugin added and trusted in the project at `at` by an older kodel: a line with its code and a trust file. */
async function oldTracker(at = root, id = "rp", folder = join(dir, "src", id)) {
  const pp = await pluginPlace(at, env());
  if (!existsSync(folder)) writePlugin(folder, id, "export default { setup() {} };\n");
  await addPluginSource(pp, { folder, prefix: "RP" });
  await trustPluginSource(pp, id, { kind: "terminal" }, new Date());
  return pp;
}

/** The connector of the tools plugin in the catalog, approved and granted to the project, as an older kodel left it. */
async function oldConnector() {
  await place.store.put("mytools", {
    transport: { kind: "plugin", from: tools, options: { greeting: "Yo" } },
    tools: { allow: ["add", "greet"] },
  });
  await approve("mytools");
  await grantConnector(place, "mytools", { tools: ["add"] });
}

const catalogText = () => parse(readFileSync(join(state, "connectors", "catalog.yaml"), "utf8"));

describe("y5r7 the migration written", () => {
  test("y5r7_migrate_writes_records_and_readers_see_the_same", async () => {
    const pp = await oldTracker();
    await oldConnector();
    const before = (await pluginStatuses(pp)).map((s) => [s.id, s.state]);
    const [factsBefore] = await place.source.facts(["mytools"], place.scope, o());
    const moved = await writeMigration(state, { by: "local" });
    expect(moved.records.sort()).toEqual(["mytools", "rp"]);
    expect(moved.settings).toEqual([pp.project]);
    expect(moved.catalog).toBe(true);
    // the records hold the code; the files of the older kodel name only the plugin
    const installed = new InstalledPlugins(state);
    expect((await installed.read("rp"))?.projects[pp.project]?.parts.tasks).toEqual({ on: true });
    expect((await installed.read("mytools"))?.projects[pp.project]?.parts.tools).toEqual({
      on: true,
      allow: ["add"],
    });
    const settings = await readProjectSettings(pp.home);
    expect(settings.version).toBe(PROJECT_SETTINGS_RECORD_VERSION);
    expect(settings.tasks.sources.find((s) => s.kind === "plugin:rp")?.from).toBeUndefined();
    expect(settings.connectors?.mytools).toBeUndefined();
    expect(catalogText()).toEqual({ version: CONNECTOR_CATALOG_RECORD_VERSION, connectors: {} });
    // what ran before runs the same (never more)
    expect((await pluginStatuses(pp)).map((s) => [s.id, s.state])).toEqual(before);
    const [factsAfter] = await place.source.facts(["mytools"], place.scope, o());
    expect(factsAfter?.state).toBe(factsBefore?.state);
    expect(factsAfter?.grant).toEqual(factsBefore?.grant);
    expect(factsAfter?.tools).toEqual(factsBefore?.tools);
    const audit = await installed.readAudit();
    expect(
      audit
        .filter((l) => l.action === "migrate")
        .map((l) => l.plugin)
        .sort(),
    ).toEqual(["mytools", "rp"]);
    // written again: nothing more to do
    const again = await writeMigration(state);
    expect(again).toEqual({ records: [], settings: [], catalog: false, secrets: [] });
  });

  test("y5r7_migrate_bumps_only_touched_settings", async () => {
    const pp = await oldTracker();
    const untouched = await pluginPlace(other, env());
    await addPluginSource(untouched, { folder: join(dir, "src", "rp"), prefix: "RP" });
    // a project with no plugin at all keeps its file as it is
    const plain = join(dir, "plain");
    mkdirSync(join(plain, ".kodel"), { recursive: true });
    const quiet = await pluginPlace(plain, env());
    await import("../src").then((m) =>
      m.updateProjectSettings(quiet.home, (s) => ({ ...s, tasks: { ...s.tasks } })),
    );
    await writeMigration(state);
    expect((await readProjectSettings(pp.home)).version).toBe(PROJECT_SETTINGS_RECORD_VERSION);
    expect((await readProjectSettings(untouched.home)).version).toBe(
      PROJECT_SETTINGS_RECORD_VERSION,
    );
    expect((await readProjectSettings(quiet.home)).version).toBe(PROJECT_SETTINGS_VERSION);
    // the untrusted project's part is off, with why
    const r = await new InstalledPlugins(state).read("rp");
    expect(r?.projects[untouched.project]?.parts.tasks).toEqual({
      on: false,
      reason: "not trusted",
    });
  });

  test("y5r7_catalog_v2_only_after_migration_removed_plugin", async () => {
    await place.store.put("web", { transport: { kind: "http", url: "https://x.example.com/mcp" } });
    await grantConnector(place, "web", {});
    await writeMigration(state);
    expect(catalogText().version).toBe(CONNECTOR_CATALOG_VERSION);
    await oldConnector();
    await writeMigration(state);
    expect(catalogText().version).toBe(CONNECTOR_CATALOG_RECORD_VERSION);
    expect(Object.keys(catalogText().connectors)).toEqual(["web"]);
    // a later change of the catalog keeps its version
    await place.store.put("web2", {
      transport: { kind: "http", url: "https://y.example.com/mcp" },
    });
    expect(catalogText().version).toBe(CONNECTOR_CATALOG_RECORD_VERSION);
  });

  test("y5r7_migrate_compare_and_swap_recomputes_on_change", async () => {
    const pp = await oldTracker();
    const stamp = await inputStamp(state);
    const seenAttempts: number[] = [];
    const moved = await writeMigration(state, {
      planned: async (attempt) => {
        seenAttempts.push(attempt);
        // between the plan and the locks a person adds a second plugin: the plan is made again
        if (attempt === 0) await oldTracker(other, "rq");
      },
    });
    expect(seenAttempts).toEqual([0, 1]);
    expect(moved.records.sort()).toEqual(["rp", "rq"]);
    expect(await inputStamp(state)).not.toBe(stamp);
    expect((await readProjectSettings(pp.home)).version).toBe(PROJECT_SETTINGS_RECORD_VERSION);
  });

  test("y5r7_migrate_project_folder_links_seen_once", async () => {
    // A node kept links in its project folders: one to a project folder of its own (an older id of the same project),
    // one to a folder outside the base. One settings file is moved and locked once, and nothing outside is written.
    const pp = await oldTracker();
    const [kind, key] = pp.project.split("/") as [string, string];
    symlinkSync(key, join(state, kind, `${key}-old`));
    const outside = join(dir, "outside");
    mkdirSync(outside);
    const outsideText = readFileSync(pp.home.file, "utf8");
    writeFileSync(join(outside, "settings.yaml"), outsideText);
    mkdirSync(join(state, "projects"), { recursive: true });
    symlinkSync(outside, join(state, "projects", "elsewhere"));
    const moved = await writeMigration(state, { by: "local" });
    expect(moved.records).toEqual(["rp"]);
    expect(moved.settings).toEqual([pp.project]);
    expect(Object.keys((await new InstalledPlugins(state).read("rp"))?.projects ?? {})).toEqual([
      pp.project,
    ]);
    expect((await readProjectSettings(pp.home)).version).toBe(PROJECT_SETTINGS_RECORD_VERSION);
    expect(readFileSync(join(outside, "settings.yaml"), "utf8")).toBe(outsideText);
    // a person's later action migrates first, and finds nothing left to move
    expect(await writeMigration(state)).toEqual({
      records: [],
      settings: [],
      catalog: false,
      secrets: [],
    });
  });

  test("y5r7_migrate_without_node_from_checkout_writes_nothing", async () => {
    const pp = await oldTracker();
    expect(pp.project.startsWith("checkouts/")).toBe(true);
    const parts = await pluginPartsOf(state, pp.home);
    expect(parts.map((p) => [p.plugin, p.part, p.state.on])).toEqual([["rp", "tasks", true]]);
    expect(existsSync(join(state, "plugins", "installed"))).toBe(false);
    expect((await readProjectSettings(pp.home)).version).toBe(PROJECT_SETTINGS_VERSION);
  });
});

describe("y5r7 after the record is there", () => {
  test("y5r7_migrate_after_untrust_does_not_trust_again", async () => {
    const pp = await oldTracker();
    // an old trust file the migration does not remove (only the person's decision does)
    const oldFile = pp.store.trustFile(pp.project, "rp");
    const oldText = readFileSync(oldFile, "utf8");
    await writeMigration(state);
    expect(existsSync(oldFile)).toBe(true);
    expect(await untrustPluginSource(pp, "rp")).toBe(true);
    expect((await new InstalledPlugins(state).read("rp"))?.trust).toBeUndefined();
    // the first decision removed the old trust; put it back as an older kodel would have it: nothing changes
    expect(existsSync(oldFile)).toBe(false);
    writeFileSync(oldFile, oldText);
    await writeMigration(state);
    expect((await new InstalledPlugins(state).read("rp"))?.trust).toBeUndefined();
    expect((await pluginStatuses(pp)).find((s) => s.id === "rp")?.state).toBe("untrusted");
  });

  test("y5r7_leftover_trust_ignored_after_v4", async () => {
    const pp = await oldTracker();
    const oldText = readFileSync(pp.store.trustFile(pp.project, "rp"), "utf8");
    await writeMigration(state);
    await untrustPluginSource(pp, "rp");
    // a trust file that trusts the code, left beside settings of version 4: the record decides
    writeFileSync(pp.store.trustFile(pp.project, "rp"), oldText);
    const entry = { kind: "plugin:rp", from: join(dir, "src", "rp") };
    await expect(pp.store.prepare(pp.project, "rp", entry)).rejects.toThrow("not trusted");
    expect((await pluginStatuses(pp)).find((s) => s.id === "rp")?.state).toBe("untrusted");
  });

  test("y5r7_first_decision_removes_old_trust_and_stops_old_guard", async () => {
    const tracker = writePlugin(join(dir, "src", "rp"), "rp", "export default { setup() {} };\n");
    const pp = await oldTracker(root, "rp", tracker);
    const otherPlace = await oldTracker(other, "rp", tracker);
    await writeMigration(state);
    const files = [pp, otherPlace].map((p) => p.store.trustFile(p.project, "rp"));
    for (const f of files) expect(existsSync(f)).toBe(true);
    // a person's decision in this kodel: the trust files of every project go, so an older kodel's guard stops
    await trustPluginSource(pp, "rp", { kind: "terminal" }, new Date());
    for (const f of files) expect(existsSync(f)).toBe(false);
    const status = (await pluginStatuses(otherPlace)).find((s) => s.id === "rp");
    expect(status?.state).toBe("trusted");
  });

  test("y5r7_joined_project_parts_only_with_the_records_code", async () => {
    const pp = await oldTracker();
    await writeMigration(state);
    // an older kodel adds the same code in another project, and other code in a third
    const same = await oldTracker(other, "rp", join(dir, "src", "rp"));
    const third = join(dir, "third");
    mkdirSync(join(third, ".kodel"), { recursive: true });
    const elsewhere = writePlugin(
      join(dir, "src2", "rp"),
      "rp",
      "export default { setup(){ } };\n",
    );
    const odd = await oldTrackerPlace(third, elsewhere);
    // version 3 lines with code next to a record: the record keeps what it holds
    await writeMigration(state);
    const r = await new InstalledPlugins(state).read("rp");
    expect(r?.source.from).toBe(join(dir, "src", "rp"));
    expect(r?.projects[pp.project]?.parts.tasks).toEqual({ on: true });
    expect(r?.projects[same.project]?.parts.tasks).toEqual({ on: true });
    expect(r?.projects[odd]?.parts.tasks?.on).toBe(false);
    expect(r?.projects[odd]?.parts.tasks?.reason).toContain("turn it on to use");
  });
});

/** A project an older kodel gave a source of other code, written straight into its files (no record path). */
async function oldTrackerPlace(at: string, folder: string): Promise<string> {
  const pp = await pluginPlace(at, env());
  const { writeProjectSettings } = await import("../src");
  const settings = await readProjectSettings(pp.home);
  await writeProjectSettings(pp.home, {
    ...settings,
    tasks: {
      ...settings.tasks,
      sources: [
        ...settings.tasks.sources,
        { kind: "plugin:rp", name: "rp", prefix: "RQ", from: folder, options: {} },
      ] as typeof settings.tasks.sources,
    },
  });
  const c = await pp.store.inspect(
    pp.project,
    "rp",
    { kind: "plugin:rp", name: "rp", prefix: "RQ", from: folder, options: {} },
    { projectTrust: true },
  );
  mkdirSync(join(state, "trust", ...pp.project.split("/")), { recursive: true });
  writeFileSync(
    pp.store.trustFile(pp.project, "rp"),
    JSON.stringify({
      v: 1,
      project: pp.project,
      plugin: "rp",
      trusted_at: new Date().toISOString(),
      via: { kind: "terminal" },
      hashes: c.hashes,
      version: c.manifest.version,
      from: folder,
    }),
  );
  return pp.project;
}

describe("y5r7 the secrets meet in the record's place", () => {
  const sha16 = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 16);
  const secret = (value: string, at: number) => ({ value, set_by: "local", set_at: at });

  test("y5r7_migrate_merges_builtin_secret_folders_maps_project_keys", async () => {
    await writeRoots(state, [{ id: "p1", path: root }]);
    const record: PluginRecord = {
      v: 1,
      plugin: "github",
      source: { from: "builtin:github" },
      projects: { "projects/p1": { parts: { tasks: { on: true }, tools: { on: true } } } },
    };
    const own = new PluginAuthStore(state, "github", "builtin:github");
    const folderKey = pluginSourceKey({
      kind: "folder",
      path: join(bundledPluginsDir(), "github"),
    });
    const tools = new PluginAuthStore(state, "github", folderKey);
    await own.changeSecrets((r) => {
      r.node.token = secret("old-node", 1);
      r.projects.p1 = { api_key: secret("task-key", 5) };
      return { value: undefined, write: true };
    });
    await tools.changeSecrets((r) => {
      r.node.token = secret("new-node", 9);
      r.projects["projects/p1"] = { api_key: secret("tool-key", 2), other: secret("o", 3) };
      return { value: undefined, write: true };
    });
    const clashes = await mergeRecordSecrets(state, record);
    expect(clashes).toEqual(["api_key", "token"]);
    const merged = await own.readSecrets();
    expect(merged.node.token?.value).toBe("new-node");
    expect(merged.projects).toEqual({
      p1: { api_key: secret("task-key", 5), other: secret("o", 3) },
    });
    // the old folder stays; merging again changes nothing and says nothing
    expect(existsSync(tools.secretsFile)).toBe(true);
    expect(await mergeRecordSecrets(state, record)).toEqual([]);
    expect(own.dir.endsWith(sha16("builtin:github"))).toBe(true);
  });

  test("y5r7_migrate_does_not_merge_secrets_of_other_source", async () => {
    const record: PluginRecord = {
      v: 1,
      plugin: "rp",
      source: { from: join(dir, "src", "rp") },
      projects: {},
    };
    const elsewhere = new PluginAuthStore(
      state,
      "rp",
      pluginSourceKey({ kind: "folder", path: join(dir, "src2", "rp") }),
    );
    await elsewhere.changeSecrets((r) => {
      r.node.token = secret("not-yours", 1);
      return { value: undefined, write: true };
    });
    await mergeRecordSecrets(state, record);
    const own = new PluginAuthStore(
      state,
      "rp",
      pluginSourceKey({ kind: "folder", path: join(dir, "src", "rp") }),
    );
    expect((await own.readSecrets()).node).toEqual({});
  });
});
