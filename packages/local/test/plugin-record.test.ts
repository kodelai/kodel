/**
 * The one record of an installed plugin on disk and the view of a project's plugins through it (TASK-Y5R7, task 6).
 * Nothing on disk is written by the readers: a node without records reads its plugins through the migration in memory.
 * No plugin process is started here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_SETTINGS_RECORD_VERSION } from "@kodel-ai/pipeline-core/node";
import type { PluginRecord } from "@kodel-ai/pipeline-core/plugins";
import {
  addPluginSource,
  disableInstalled,
  InstalledPlugins,
  openCodeHost,
  openTaskService,
  pluginPartsOf,
  pluginPlace,
  pluginStamp,
  projectKeyOf,
  readProjectSettings,
  trustPluginSource,
  writeProjectSettings,
} from "../src";
import { HOST_SCRIPT, writePlugin } from "./helpers/plugins";

let dir: string;
let base: string;
let root: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7-")));
  base = join(dir, "state");
  root = join(dir, "root");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  mkdirSync(base);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = () => ({ ...process.env, KODEL_STATE_DIR: base });
const H = (c: string) => c.repeat(64);

const record = (
  project: string,
  parts: PluginRecord["projects"][string]["parts"],
): PluginRecord => ({
  v: 1,
  plugin: "my-gh",
  source: { from: join(dir, "plugins", "my-gh") },
  trust: {
    trusted_at: "2026-12-18T10:00:00.000Z",
    via: { kind: "terminal" },
    version: "0.1.0",
    hashes: { tree: H("a"), manifest: H("b"), config: H("c") },
  },
  projects: { [project]: { parts } },
});

/** A tracker plugin of the project as the person added it, trusted when `trust`. */
async function addTracker(trust: boolean) {
  const place = await pluginPlace(root, env());
  const folder = writePlugin(join(dir, "plugins", "rp"), "rp", "export default { setup() {} };\n");
  await addPluginSource(place, { folder, prefix: "RP" });
  if (trust) await trustPluginSource(place, "rp", { kind: "terminal" }, new Date());
  return place;
}

/** The project's settings of version 4, with a source of `my-gh` that names no code (it lives in the record). */
async function writeV4() {
  const place = await pluginPlace(root, env());
  writePlugin(join(dir, "plugins", "my-gh"), "my-gh", "export default { setup() {} };\n", {
    tasks: undefined,
    code: { hosts: ["github.com"] },
  });
  const settings = await readProjectSettings(place.home);
  await writeProjectSettings(place.home, {
    ...settings,
    version: PROJECT_SETTINGS_RECORD_VERSION,
    tasks: {
      ...settings.tasks,
      sources: [
        ...settings.tasks.sources,
        {
          kind: "plugin:my-gh",
          name: "my-gh",
          prefix: "MG",
          options: {},
          create: "person",
          transition: "person",
        },
      ],
    },
  });
  return place;
}

describe("y5r7 the records on disk", () => {
  test("y5r7_record_store_private_files_and_lock", async () => {
    const store = new InstalledPlugins(base);
    expect(await store.read("my-gh")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    // two changes at once both land
    await Promise.all(
      ["projects/a", "projects/b"].map((p) =>
        store.change("my-gh", (now) => {
          const r = now ?? record(p, {});
          return { ...r, projects: { ...r.projects, [p]: { parts: { tasks: { on: true } } } } };
        }),
      ),
    );
    const read = await store.read("my-gh");
    expect(Object.keys(read?.projects ?? {}).sort()).toEqual(["projects/a", "projects/b"]);
    expect(statSync(store.file("my-gh")).mode & 0o777).toBe(0o600);
    expect(statSync(store.dir).mode & 0o777).toBe(0o700);
    // a record of a newer kodel is refused, never read as something else
    writeFileSync(
      store.file("jira"),
      JSON.stringify({ ...record("projects/a", {}), plugin: "jira", v: 2 }),
    );
    await expect(store.read("jira")).rejects.toThrow(/upgrade kodel/);
    await expect(store.change("my-gh", () => undefined)).resolves.toBeUndefined();
    expect(existsSync(store.file("my-gh"))).toBe(false);
    await store.audit({
      at: "2026-12-18T00:00:00.000Z",
      plugin: "rp",
      action: "enable",
      by: "terminal",
      project: "projects/a",
      parts: ["tasks"],
    });
    expect((await store.readAudit("rp"))[0]?.parts).toEqual(["tasks"]);
  });
});

describe("y5r7 a project's plugins through the record", () => {
  test("y5r7_view_entry_equals_line_for_on_parts", async () => {
    const place = await addTracker(true);
    const views = await pluginPartsOf(base, place.home);
    expect(views.map((v) => [v.plugin, v.part, v.state])).toEqual([["rp", "tasks", { on: true }]]);
    const line = (await readProjectSettings(place.home)).tasks.sources.find(
      (s) => s.kind === "plugin:rp",
    );
    expect(views[0]?.entry).toEqual(line as unknown as (typeof views)[0]["entry"]);
    expect(views[0]?.record.source.from).toBe(line?.from as string);
    expect(views[0]?.record.trust?.hashes.tree).toMatch(/^[0-9a-f]{64}$/);
    // the migration in memory writes nothing
    expect(existsSync(join(base, "plugins", "installed"))).toBe(false);
  });

  test("y5r7_migrate_without_node_from_checkout", async () => {
    // a project the node does not serve keeps its settings in checkouts/<key>: the view finds it all the same
    const place = await addTracker(false);
    expect(projectKeyOf(base, place.home)).toMatch(/^checkouts\//);
    const views = await pluginPartsOf(base, place.home);
    expect(views.map((v) => [v.part, v.state])).toEqual([
      ["tasks", { on: false, reason: "not trusted" }],
    ]);
    expect(existsSync(join(base, "plugins", "installed"))).toBe(false);
  });

  test("y5r7_code_host_part_off_does_not_fall_back_to_bundled", async () => {
    const place = await writeV4();
    await new InstalledPlugins(base).change("my-gh", () =>
      record(place.project, {
        tasks: { on: true },
        code: {
          on: false,
          reason: "the plugin came from /old (0.0.9) here; turn it on to use the new one",
        },
      }),
    );
    const got = await openCodeHost({
      base,
      projectRoot: root,
      remoteUrl: "git@github.com:acme/app.git",
      env: env(),
      hostScript: HOST_SCRIPT,
    }).then(
      (h) => h,
      (x: unknown) => x,
    );
    const plugin = (got as { plugin?: string } | undefined)?.plugin;
    if (plugin !== undefined) await (got as { close(): Promise<void> }).close();
    expect(plugin).toBeUndefined();
    expect((got as { code?: string }).code).toBe("PLUGIN_UNTRUSTED");
    expect((got as Error).message).toContain("turn it on to use the new one");
  });

  test("y5r7_code_host_absent_part_uses_bundled", async () => {
    const place = await writeV4();
    await new InstalledPlugins(base).change("my-gh", () =>
      record(place.project, { tasks: { on: true } }),
    );
    const host = await openCodeHost({
      base,
      projectRoot: root,
      remoteUrl: "git@github.com:acme/app.git",
      env: env(),
      hostScript: HOST_SCRIPT,
    });
    try {
      expect(host?.plugin).toBe("github");
    } finally {
      await host?.close();
    }
  });

  describe("g34 the bundled GitHub plugin with a record of its own", () => {
    const open = () =>
      openCodeHost({
        base,
        projectRoot: root,
        remoteUrl: "git@github.com:acme/app.git",
        env: env(),
        hostScript: HOST_SCRIPT,
      });
    const github = async (parts: PluginRecord["projects"][string]["parts"]) => {
      const place = await pluginPlace(root, env());
      // What the approval of its tools in the window writes: a plugin of kodel, no word of `code`.
      await new InstalledPlugins(base).change("github", () => ({
        v: 1,
        plugin: "github",
        source: { from: "builtin:github" },
        connector: { name: "github" },
        projects: Object.keys(parts).length === 0 ? {} : { [place.project]: { parts } },
      }));
      return place;
    };

    test("g34_serves_github_when_nobody_spoke_of_code", async () => {
      for (const parts of [{}, { tools: { on: true }, steps: { on: true } }]) {
        await github(parts);
        const host = await open();
        expect(host?.plugin).toBe("github");
        await host?.close();
      }
    });

    test("g34_code_turned_off_by_the_person_refuses", async () => {
      await github({
        tools: { on: true },
        code: { on: false, reason: "turned off by the person" },
      });
      await expect(open()).rejects.toThrow(/turned off by the person/);
    });

    test("g34_the_whole_plugin_turned_off_refuses_too", async () => {
      const place = await github({ tools: { on: true }, steps: { on: true } });
      await disableInstalled(base, "github", place, { parts: ["tools"], by: "terminal" });
      const host = await open();
      expect(host?.plugin).toBe("github");
      await host?.close();
      await disableInstalled(base, "github", place, { by: "terminal" });
      await expect(open()).rejects.toThrow(/turned off/);
    });
  });

  test("y5r7_v4_source_runs_only_with_its_part_on", async () => {
    const place = await writeV4();
    const open = () =>
      openTaskService({ storeRoot: join(root, ".kodel"), root, env: env() }).then(
        (o) => o,
        (x: unknown) => x as Error & { code?: string },
      );
    const missing = await open();
    expect((missing as { code?: string }).code).toBe("PLUGIN_UNTRUSTED");
    expect((missing as Error).message).toContain("not installed on this node");
    await new InstalledPlugins(base).change("my-gh", () =>
      record(place.project, { tasks: { on: false, reason: "turned off by the person" } }),
    );
    const off = await open();
    expect((off as Error).message).toContain("turned off by the person");
  });
});

describe("y5r7 the project's stamp", () => {
  test("y5r7_stamp_ignores_offer_and_ref", async () => {
    const store = new InstalledPlugins(base);
    expect(await pluginStamp(base, "projects/a")).toBe("none");
    await store.change("my-gh", () => record("projects/a", { tasks: { on: true } }));
    const one = await pluginStamp(base, "projects/a");
    await store.change("my-gh", (r) =>
      r === undefined
        ? undefined
        : {
            ...r,
            source: { ...r.source, ref: "main" },
            migrated: { at: "2026-12-18T00:00:00.000Z", from: ["tasks:projects/a"] },
          },
    );
    writeFileSync(join(store.dir, "my-gh.offer.json"), "{}");
    await store.audit({ at: "x", plugin: "my-gh", action: "trust", by: "terminal" });
    expect(await pluginStamp(base, "projects/a")).toBe(one);
    // another project's record changes nothing here
    expect(await pluginStamp(base, "projects/b")).toBe("none");
  });

  test("y5r7_stamp_changes_on_enable", async () => {
    const store = new InstalledPlugins(base);
    await store.change("my-gh", () => record("projects/a", { tasks: { on: true } }));
    const one = await pluginStamp(base, "projects/a");
    await store.change("my-gh", (r) =>
      r === undefined
        ? undefined
        : {
            ...r,
            projects: { "projects/a": { parts: { tasks: { on: true }, code: { on: true } } } },
          },
    );
    expect(await pluginStamp(base, "projects/a")).not.toBe(one);
  });
});
