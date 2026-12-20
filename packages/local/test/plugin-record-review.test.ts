/**
 * The fixes of the review of the one plugin record (TASK-Y5R7, task 6, part 3): the secrets merged once, a record
 * made only once the plugin is moved, a part turned off kept off, a write cut short repaired, one bad value or record
 * that does not stop the migration, and a project's cuts never widened.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROJECT_SETTINGS_RECORD_VERSION,
  PROJECT_SETTINGS_VERSION,
} from "@kodel-ai/pipeline-core/node";
import { type PluginRecord, parseFrom } from "@kodel-ai/pipeline-core/plugins";
import { parse, stringify } from "yaml";
import {
  addPluginSource,
  type ConnectorPlace,
  connectorPlace,
  grantConnector,
  InstalledPlugins,
  inputStamp,
  inspectPlugin,
  PluginAuthStore,
  pluginPartsOf,
  pluginPlace,
  readProjectSettings,
  recordCode,
  recordConfigHash,
  removePluginSource,
  trustPluginSource,
  writeMigration,
  writeProjectSettings,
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7r-")));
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

/** A tracker plugin added and trusted in the project at `at` by an older kodel: a line with its code and a trust file. */
async function oldTracker(at = root, id = "rp", folder = join(dir, "src", id)) {
  const pp = await pluginPlace(at, env());
  if (!existsSync(folder)) writePlugin(folder, id, "export default { setup() {} };\n");
  await addPluginSource(pp, { folder, prefix: "RP" });
  await trustPluginSource(pp, id, { kind: "terminal" }, new Date());
  return pp;
}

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

const secret = (value: string, at: number) => ({ value, set_by: "local", set_at: at });

describe("y5r7 review: the secrets", () => {
  test("y5r7_secret_merge_runs_once_never_resurrects", async () => {
    await new InstalledPlugins(state).change("github", () => ({
      v: 1,
      plugin: "github",
      source: { from: "builtin:github" },
      projects: {},
      migrated: { at: "2026-12-18T00:00:00.000Z", from: ["connector:github"] },
    }));
    const own = new PluginAuthStore(state, "github", "builtin:github");
    const old = new PluginAuthStore(
      state,
      "github",
      `folder:${join(bundledPluginsDir(), "github")}`,
    );
    await old.changeSecrets((r) => {
      r.node.token = secret("old-token", 1);
      return { value: undefined, write: true };
    });
    await writeMigration(state);
    expect((await own.readSecrets()).node.token?.value).toBe("old-token");
    expect(
      (await new InstalledPlugins(state).read("github"))?.migrated?.secrets_merged,
    ).toBeDefined();
    // the person removes it; the next start does not bring it back from the old place
    await own.changeSecrets((r) => {
      delete r.node.token;
      return { value: undefined, write: true };
    });
    await writeMigration(state);
    expect((await own.readSecrets()).node.token).toBeUndefined();
  });
});

describe("y5r7 review: a record is made once the plugin is moved", () => {
  test("y5r7_add_refused_until_the_plugin_is_moved_then_keeps_other_projects_trust", async () => {
    const r = await oldTracker(other);
    const pp = await pluginPlace(root, env());
    const settings = await readProjectSettings(pp.home);
    await writeProjectSettings(pp.home, { ...settings, version: PROJECT_SETTINGS_RECORD_VERSION });
    const folder = join(dir, "src", "rp");
    await expect(addPluginSource(pp, { folder, prefix: "RP" })).rejects.toThrow(
      "kodel plugin migrate",
    );
    // the other project's trusted source is where it was
    expect(existsSync(r.store.trustFile(r.project, "rp"))).toBe(true);
    await writeMigration(state);
    await addPluginSource(pp, { folder, prefix: "RP" });
    const record = await new InstalledPlugins(state).read("rp");
    expect(record?.trust).toBeDefined();
    expect(record?.projects[r.project]?.parts.tasks).toEqual({ on: true });
    expect(record?.projects[pp.project]?.parts.tasks).toEqual({ on: true });
    expect(record?.projects[pp.project]?.config).toBeDefined();
  });

  test("y5r7_add_with_options_to_another_host_stays_off_until_shown", async () => {
    const folder = join(dir, "src", "net");
    writePlugin(folder, "net", "export default { setup() {} };\n", {
      api: 2,
      options: {
        type: "object",
        properties: { url: { type: "string", default: "https://a.example.com" } },
      },
      permissions: { network: [{ option: "url" }] },
    });
    const first = await oldTracker(other, "net", folder);
    await writeMigration(state);
    expect(
      (await new InstalledPlugins(state).read("net"))?.projects[first.project]?.parts.tasks,
    ).toEqual({
      on: true,
    });
    const pp = await pluginPlace(root, env());
    await addPluginSource(pp, {
      folder,
      prefix: "NT",
      options: { url: "https://b.example.com" },
    });
    const part = (await new InstalledPlugins(state).read("net"))?.projects[pp.project]?.parts.tasks;
    expect(part?.on).toBe(false);
    expect(part?.reason).toContain("another host");
  });

  test("y5r7_part_on_without_its_config_is_refused", async () => {
    const pp = await oldTracker();
    await writeMigration(state);
    const installed = new InstalledPlugins(state);
    const record = (await installed.read("rp")) as PluginRecord;
    const { config: _c, ...here } = record.projects[pp.project] as PluginRecord["projects"][string];
    const bare = { ...record, projects: { [pp.project]: here } };
    const code = await recordCode(state, bare, { project: pp.project, part: "tasks" });
    expect(code.ok).toBe(false);
    expect(code.ok ? "" : code.reason).toContain("turn it on again");
  });
});

describe("y5r7 review: parts turned off", () => {
  test("y5r7_code_part_without_task_line_is_read_from_the_record", async () => {
    const pp = await oldTracker();
    await writeMigration(state);
    const from = parseFrom(join(dir, "src", "rp"));
    const manifest = (await inspectPlugin(join(dir, "src", "rp"), "rp")).manifest;
    await new InstalledPlugins(state).change("rp", (r) =>
      r === undefined
        ? r
        : {
            ...r,
            projects: {
              ...r.projects,
              [pp.project]: {
                parts: {
                  tasks: { on: false, reason: "turned off by the person" },
                  code: { on: false, reason: "turned off by the person" },
                },
                config: recordConfigHash(from, {}, manifest),
              },
            },
          },
    );
    // no line of the task source: the code part is still the project's, off with the reason
    const settings = await readProjectSettings(pp.home);
    await writeProjectSettings(pp.home, {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.filter((s) => s.kind !== "plugin:rp"),
      },
    });
    const views = await pluginPartsOf(state, pp.home);
    expect(views.map((v) => [v.plugin, v.part, v.state])).toEqual([
      ["rp", "tasks", { on: false, reason: "turned off by the person" }],
      ["rp", "code", { on: false, reason: "turned off by the person" }],
    ]);
  });

  test("y5r7_remove_task_source_turns_tasks_off_keeps_tools", async () => {
    const pp = await oldTracker();
    await writeMigration(state);
    const installed = new InstalledPlugins(state);
    await installed.change("rp", (r) =>
      r === undefined
        ? r
        : {
            ...r,
            projects: {
              ...r.projects,
              [pp.project]: {
                ...(r.projects[pp.project] as PluginRecord["projects"][string]),
                parts: {
                  ...(r.projects[pp.project]?.parts ?? {}),
                  tools: { on: true, allow: ["go"] },
                },
              },
            },
          },
    );
    await removePluginSource(pp, "rp");
    const parts = (await installed.read("rp"))?.projects[pp.project]?.parts;
    expect(parts?.tasks).toEqual({ on: false, reason: "turned off by the person" });
    expect(parts?.tools).toEqual({ on: true, allow: ["go"] });
  });
});

describe("y5r7 review: the migration holds", () => {
  test("y5r7_write_cut_short_is_repaired", async () => {
    await place.store.put("mytools", {
      transport: { kind: "plugin", from: tools, options: { greeting: "Yo" } },
      tools: { allow: ["add", "greet"] },
    });
    await approve("mytools");
    await grantConnector(place, "mytools", { tools: ["add"] });
    const catalogFile = join(state, "connectors", "catalog.yaml");
    const before = readFileSync(catalogFile, "utf8");
    await writeMigration(state);
    expect((await new InstalledPlugins(state).read("mytools"))?.connector?.name).toBe("mytools");
    // the write stopped after the record: the catalog still lists the connector it took in
    writeFileSync(catalogFile, before);
    await writeMigration(state);
    const catalog = parse(readFileSync(catalogFile, "utf8")) as { connectors: object };
    expect(Object.keys(catalog.connectors)).toEqual([]);
  });

  test("y5r7_long_reason_does_not_fail_the_migration", async () => {
    const pp = await oldTracker();
    await oldTracker(other);
    const long = join(dir, "src2", "a".repeat(200), "b".repeat(200), "c".repeat(200), "rp");
    writePlugin(long, "rp", "export default { setup(){ } };\n");
    const third = join(dir, "third");
    mkdirSync(join(third, ".kodel"), { recursive: true });
    const t = await oldTracker(third, "rp", long);
    const written = await writeMigration(state);
    expect(written.records).toEqual(["rp"]);
    const record = await new InstalledPlugins(state).read("rp");
    expect(record?.projects[pp.project]?.parts.tasks).toEqual({ on: true });
    const reason = record?.projects[t.project]?.parts.tasks?.reason ?? "";
    expect(reason.length).toBeLessThanOrEqual(600);
    expect(reason).toContain("the plugin came from");
  });

  test("y5r7_unreadable_record_is_left_alone", async () => {
    const pp = await oldTracker();
    const installed = new InstalledPlugins(state);
    mkdirSync(installed.dir, { recursive: true });
    const newer = `${JSON.stringify({ v: 2, plugin: "rp", source: { from: "x" }, projects: {} })}\n`;
    writeFileSync(installed.file("rp"), newer);
    await writeMigration(state);
    expect(readFileSync(installed.file("rp"), "utf8")).toBe(newer);
    expect((await readProjectSettings(pp.home)).version).toBe(PROJECT_SETTINGS_VERSION);
    expect(await installed.list()).toEqual([]);
    expect((await installed.scan()).unreadable.map((u) => u.plugin)).toEqual(["rp"]);
  });

  test("y5r7_joined_project_keeps_its_cuts", async () => {
    const pp = await oldTracker();
    await writeMigration(state);
    // an older kodel trusts the same code in another project with a permission turned off
    const folder = join(dir, "src", "rp");
    const r = await pluginPlace(other, env());
    const line = { kind: "plugin:rp", name: "rp", prefix: "RP", from: folder, options: {} };
    const settings = await readProjectSettings(r.home);
    await writeProjectSettings(r.home, {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: [...settings.tasks.sources, line] as typeof settings.tasks.sources,
      },
    });
    const c = await r.store.inspect(r.project, "rp", line, { projectTrust: true });
    mkdirSync(join(state, "trust", ...r.project.split("/")), { recursive: true });
    writeFileSync(
      r.store.trustFile(r.project, "rp"),
      JSON.stringify({
        v: 1,
        project: r.project,
        plugin: "rp",
        trusted_at: new Date().toISOString(),
        via: { kind: "terminal" },
        hashes: c.hashes,
        version: c.manifest.version,
        from: folder,
        off: ["network:api.example.com"],
      }),
    );
    await writeMigration(state);
    const record = await new InstalledPlugins(state).read("rp");
    expect(record?.projects[pp.project]?.parts.tasks).toEqual({ on: true });
    const joined = record?.projects[r.project]?.parts.tasks;
    expect(joined?.on).toBe(false);
    expect(joined?.reason).toContain("permissions were turned off here");
  });

  test("y5r7_stamp_sees_develop_acceptances", async () => {
    const before = await inputStamp(state);
    mkdirSync(join(state, "trust", "plugins", "dev"), { recursive: true });
    writeFileSync(join(state, "trust", "plugins", "dev", "v1.json"), "{}");
    expect(await inputStamp(state)).not.toBe(before);
  });

  test("y5r7_registry_folder_names_kept_out_of_records", async () => {
    await writeRoots(state, [{ id: "p1", path: root }]);
    // a folder under checkouts no record can name does not stop the migration
    mkdirSync(join(state, "checkouts", "x".repeat(240)), { recursive: true });
    await oldTracker();
    writeFileSync(
      join(state, "checkouts", "x".repeat(240), "settings.yaml"),
      stringify({
        version: 3,
        tasks: {
          sources: [
            {
              kind: "plugin:rp",
              name: "rp",
              prefix: "RP",
              from: join(dir, "src", "rp"),
              options: {},
            },
          ],
        },
      }),
    );
    const written = await writeMigration(state);
    expect(written.records).toEqual(["rp"]);
  });
});
