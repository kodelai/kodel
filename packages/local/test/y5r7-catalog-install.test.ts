/**
 * Installing a plugin from the catalog (TASK-Y5R7, task 4): one decision of the person writes one record, trusted,
 * marked `catalog:kodel` and turned on in the projects ticked. The catalog is built from local git repositories that
 * its `https://github.com/…` addresses are rewritten to (`url.<base>.insteadOf` in a global git config of the test's
 * own): no network. No plugin process is started but where a test lists tools.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { KodelError } from "@kodel-ai/pipeline-core";
import { permissionLines } from "@kodel-ai/pipeline-core/plugins";
import {
  CATALOG_REF,
  type CatalogIndex,
  type CatalogPlugin,
  shownKey,
} from "@kodel-ai/pipeline-core/registry";
import {
  addSourceLine,
  buildCatalog,
  type CatalogInstallInput,
  checkInstalledUpdate,
  checkInstalledUpdates,
  checkPluginUpdate,
  connectorPlace,
  fetchGitSource,
  InstalledPlugins,
  installFromCatalog,
  installPlugin,
  isCatalogRecord,
  oneInstalled,
  type PluginPlace,
  PluginStore,
  pluginPlace,
  readProjectSettings,
  refuseCatalogRefetch,
  trustInstalled,
  untrustInstalled,
  updateInstalled,
  writeCatalog,
} from "../src";
import { trackerSource, writePlugin } from "./helpers/plugins";

let work: string;
let repos: string;
let savedGlobal: string | undefined;
const NOW = new Date("2026-12-19T10:00:00Z");

/** A PNG of one colour, `w`×`h`: the icon the catalog asks for. */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = (crcTable[(c ^ x) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], {
    cwd,
    encoding: "utf8",
  }).trim();

const META = {
  description: "A plugin of the catalog.",
  license: "Apache-2.0",
  icon: "icon.png",
};

/** Jira-like: tasks, a network host named by a node option. */
function jira(dir: string, version: string, extra: Record<string, unknown> = {}) {
  writePlugin(dir, "jira", trackerSource("return { tasks: [], truncated: false, problems: [] };"), {
    version,
    api: 2,
    title: "Jira",
    permissions: { network: [{ option: "url" }] },
    options: {
      type: "object",
      properties: {
        url: { type: "string", title: "Jira address", pattern: "^https://" },
        space: { type: "string", title: "Space", scope: "project" },
        timeout: { type: "integer", title: "Timeout" },
        token: { type: "string", secret: true },
      },
      required: ["url"],
    },
    ...META,
    ...extra,
  });
  writeFileSync(join(dir, "icon.png"), png(64, 64));
}

/** Community, with a command it may run: a permission in red. */
function linter(dir: string, version: string) {
  writePlugin(
    dir,
    "linter",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      version,
      api: 2,
      title: "Linter",
      author: { name: "Someone" },
      permissions: { exec: ["make lint"] },
      ...META,
    },
  );
  writeFileSync(join(dir, "icon.png"), png(64, 64));
}

/** Tools for agents, nothing else. */
function sums(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.mjs"),
    'export default { setup(host) { host.tools.handle("add", async ({ a, b }) => ({ sum: a + b })); } };\n',
  );
  writeFileSync(
    join(dir, "kodel-plugin.json"),
    JSON.stringify({
      id: "sums",
      version: "1.0.0",
      api: 2,
      entry: "plugin.mjs",
      title: "Sums",
      ...META,
      tools: [
        {
          name: "add",
          description: "Add two numbers.",
          read_only: true,
          input: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          },
        },
      ],
    }),
  );
  writeFileSync(join(dir, "icon.png"), png(64, 64));
}

/** A repository named `owner/name` under the rewritten base, with one more commit; its commit. */
function repo(owner: string, name: string, write: (dir: string) => void): string {
  const dir = join(repos, owner, name);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, ".git"))) git(dir, "init", "-q", "-b", "main");
  write(dir);
  // The catalog asks for the repository in the manifest: the one the plugin is in.
  const file = join(dir, "kodel-plugin.json");
  const m = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...m, repository: `https://github.com/${owner}/${name}` }));
  git(dir, "add", ".");
  git(dir, "commit", "-q", "--allow-empty", "-m", "release");
  return git(dir, "rev-parse", "HEAD");
}

const entry = (id: string, repository: string, versions: [string, string][]) =>
  `id: ${id}\nrepository: ${repository}\nversions:\n${versions
    .map(([tag, commit]) => `  - tag: ${tag}\n    commit: ${commit}\n`)
    .join("")}`;

/** The catalog built from `plugins/<id>.yaml` files, kept as the node's copy under `state`. */
async function catalog(state: string, files: Record<string, string>): Promise<CatalogIndex> {
  const dir = await mkdtemp(join(work, "catalog-"));
  mkdirSync(join(dir, "plugins"));
  for (const [id, text] of Object.entries(files))
    writeFileSync(join(dir, "plugins", `${id}.yaml`), text);
  const build = await buildCatalog({ dir, now: NOW });
  await writeCatalog(build, join(state, "registries", "kodel"));
  return build.index;
}

const pluginOf = (index: CatalogIndex, id: string): CatalogPlugin => {
  const p = index.plugins.find((x) => x.id === id);
  if (p === undefined) throw new Error(`no ${id}`);
  return p;
};
const latestOf = (p: CatalogPlugin) => p.versions.find((v) => v.version === p.latest);
/** What the window sends as `shown`: the key of the lines it showed, those of the catalog. */
const shownOf = (p: CatalogPlugin) => shownKey(latestOf(p)?.permissions ?? []);

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    if (e instanceof KodelError) return e;
    throw e;
  }
  throw new Error("did not fail");
}

let state: string;
let rootA: string;
let rootB: string;
let a: PluginPlace;
let b: PluginPlace;

const input = (
  plugin: CatalogPlugin,
  more: Partial<CatalogInstallInput> = {},
): CatalogInstallInput => ({
  plugin,
  version: plugin.latest,
  kodel: "0.9.0",
  shown: shownOf(plugin),
  confirmed: false,
  options: {},
  projects: [{ place: a }],
  replace: false,
  via: { kind: "device", device: "dev_1" },
  by: "device dev_1",
  now: NOW,
  ...more,
});

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "kodel-y5r7-install-"));
  repos = join(work, "repos");
  const gitconfig = join(work, "gitconfig");
  writeFileSync(gitconfig, `[url "${repos}/"]\n\tinsteadOf = https://github.com/\n`);
  savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
});
afterAll(async () => {
  if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
  await rm(work, { recursive: true, force: true });
});

let n = 0;
beforeEach(async () => {
  n++;
  state = join(work, `state-${n}`);
  rootA = join(work, `a-${n}`);
  rootB = join(work, `b-${n}`);
  for (const r of [state, join(rootA, ".kodel"), join(rootB, ".kodel")])
    mkdirSync(r, { recursive: true });
  const env = { ...process.env, KODEL_STATE_DIR: state };
  a = await pluginPlace(rootA, env);
  b = await pluginPlace(rootB, env);
});

/** A fresh repository per test: `owner/name-<n>`. */
const name = (base: string) => `${base}-${n}`;

describe("y5r7 install from the catalog", () => {
  test("y5r7_install_with_network_option", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    const view = await installFromCatalog(
      state,
      input(plugin, {
        options: { url: "https://acme.atlassian.net", timeout: "30" },
        projects: [{ place: a, options: { space: "ENG" } }],
      }),
    );
    expect(view.state).toBe("trusted");
    expect(view.changed).toBeUndefined();
    expect(view.ref).toBe(CATALOG_REF);
    const record = await new InstalledPlugins(state).read("jira");
    expect(record?.source.ref).toBe(CATALOG_REF);
    // A number typed on the plaque is kept as the number the manifest asks for.
    expect(record?.options).toEqual({ url: "https://acme.atlassian.net", timeout: 30 });
    expect(record?.trust?.via).toEqual({ kind: "device", device: "dev_1" });
    expect(record?.projects[a.project]?.parts).toEqual({ tasks: { on: true } });
    expect(record?.projects[a.project]?.options).toEqual({ space: "ENG" });
    expect(isCatalogRecord(record as never, plugin)).toBe(true);
    const settings = await readProjectSettings(a.home);
    expect(settings.tasks.sources.some((s) => s.kind === "plugin:jira")).toBe(true);
  });

  test("y5r7_install_refuses_tree_mismatch", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    const forged: CatalogPlugin = {
      ...plugin,
      versions: plugin.versions.map((v) => ({ ...v, tree: "0".repeat(64) })),
    };
    const e = await failure(
      installFromCatalog(state, input(forged, { options: { url: "https://x.example.com" } })),
    );
    expect(e.message).toBe("The plugin's code is not what the catalog lists");
    expect(await new InstalledPlugins(state).read("jira")).toBeUndefined();
    const settings = await readProjectSettings(a.home);
    expect(settings.tasks.sources.some((s) => s.kind === "plugin:jira")).toBe(false);
  });

  test("y5r7_install_refuses_grown_summary", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    // A catalog whose lines say less than the code asks for: the person saw those, and they are not enough.
    const less: CatalogPlugin = {
      ...plugin,
      versions: plugin.versions.map((v) => ({ ...v, permissions: [] })),
    };
    const e = await failure(
      installFromCatalog(
        state,
        input(less, { shown: shownKey([]), options: { url: "https://x.example.com" } }),
      ),
    );
    expect(e.message).toBe("The plugin asks for more than the catalog showed");
    const details = e.details as { permissions?: { key: string }[] };
    expect(details.permissions?.length).toBeGreaterThan(0);
    expect(await new InstalledPlugins(state).read("jira")).toBeUndefined();
  });

  test("y5r7_install_refuses_what_was_not_shown_before_fetching", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    let fetches = 0;
    const e = await failure(
      installFromCatalog(
        state,
        input(pluginOf(index, "jira"), {
          shown: shownKey([]),
          options: { url: "https://x.example.com" },
          fetch: async () => {
            fetches++;
            return "";
          },
        }),
      ),
    );
    expect(e.message).toMatch(/changed since plugin "jira" was shown/);
    expect(fetches).toBe(0);
  });

  test("y5r7_install_needs_confirm_for_risky_community", async () => {
    const commit = repo("someone", name("linter"), (d) => linter(d, "0.3.0"));
    const index = await catalog(state, {
      linter: entry("linter", `https://github.com/someone/${name("linter")}`, [["v0.3.0", commit]]),
    });
    const plugin = pluginOf(index, "linter");
    expect(plugin.official).toBe(false);
    const e = await failure(installFromCatalog(state, input(plugin)));
    expect(e.message).toMatch(/can do what is in red: confirm it/);
    expect(await new InstalledPlugins(state).read("linter")).toBeUndefined();
    const view = await installFromCatalog(state, input(plugin, { confirmed: true }));
    expect(view.state).toBe("trusted");
  });

  test("y5r7_install_refuses_bad_options_before_writing", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    for (const bad of [
      { options: {} },
      { options: { url: "http://plain.example.com" } },
      { options: { url: "https://x.example.com", token: "abc" } },
      { options: { url: "https://x.example.com", space: "ENG" } },
    ] as const) {
      const e = await failure(installFromCatalog(state, input(plugin, bad)));
      expect(e.code).toBe("CONFIG_INVALID");
    }
    expect(await new InstalledPlugins(state).read("jira")).toBeUndefined();
    const settings = await readProjectSettings(a.home);
    expect(settings.tasks.sources.some((s) => s.kind === "plugin:jira")).toBe(false);
    expect(existsSync(join(state, "verified"))).toBe(false);
  });

  test("y5r7_install_refuses_replace_without_flag", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const url = `https://github.com/kodelai/${name("jira")}`;
    const index = await catalog(state, { jira: entry("jira", url, [["v1.2.0", commit]]) });
    const plugin = pluginOf(index, "jira");
    // The same code, installed by its git URL: not the catalog's (no mark).
    await installPlugin(state, { git: { url, ref: "main" }, by: "terminal" });
    await new InstalledPlugins(state).change("jira", (r) =>
      r === undefined ? r : { ...r, projects: { [b.project]: { parts: { tasks: { on: true } } } } },
    );
    const old = await new InstalledPlugins(state).read("jira");
    const { parseFrom } = await import("@kodel-ai/pipeline-core/plugins");
    await addSourceLine(b, "jira", parseFrom(old?.source.from ?? ""), { by: "terminal", now: NOW });
    const options = { url: "https://x.example.com" };
    const e = await failure(installFromCatalog(state, input(plugin, { options })));
    expect(e.message).toMatch(/tick Replace/);
    expect((await new InstalledPlugins(state).read("jira"))?.source.ref).toBe("main");
    await installFromCatalog(
      state,
      input(plugin, {
        options,
        replace: true,
        placeOf: async (folder) => (folder === b.project ? b : undefined),
      }),
    );
    const record = await new InstalledPlugins(state).read("jira");
    // Its task source's line leaves that project with it.
    const inB = await readProjectSettings(b.home);
    expect(inB.tasks.sources.some((s) => s.kind === "plugin:jira")).toBe(false);
    expect(record?.source.ref).toBe(CATALOG_REF);
    expect(record?.projects[a.project]?.parts.tasks?.on).toBe(true);
    // A project of the replaced source keeps nothing on: the new code runs there only when the person says so.
    expect(record?.projects[b.project]?.parts.tasks?.on).toBe(false);
    // Installed from the catalog already: Install is not the way to change it.
    const again = await failure(
      installFromCatalog(state, input(plugin, { options, replace: true })),
    );
    expect(again.message).toMatch(/from the plugin catalog already/);
  });

  test("y5r7_install_one_record_enabled_in_projects", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    let fetches = 0;
    const fetch: typeof fetchGitSource = (...args) => {
      fetches++;
      return fetchGitSource(...args);
    };
    const view = await installFromCatalog(
      state,
      input(plugin, {
        options: { url: "https://x.example.com" },
        projects: [{ place: a, options: { space: "A" } }, { place: b }],
        fetch,
      }),
    );
    expect(fetches).toBe(1);
    expect((await new InstalledPlugins(state).list()).map((r) => r.plugin)).toEqual(["jira"]);
    for (const p of [a, b]) {
      expect(view.projects.find((x) => x.project === p.project)?.parts.tasks?.on).toBe(true);
      const settings = await readProjectSettings(p.home);
      expect(settings.tasks.sources.some((s) => s.kind === "plugin:jira")).toBe(true);
    }
  });

  test("y5r7_install_runs_no_plugin_code", async () => {
    const marker = join(work, `ran-${n}`);
    const commit = repo("kodelai", name("jira"), (d) => {
      jira(d, "1.2.0");
      const entry = join(d, "plugin.mjs");
      writeFileSync(
        entry,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n${readFileSync(entry, "utf8")}`,
      );
    });
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    await installFromCatalog(
      state,
      input(pluginOf(index, "jira"), { options: { url: "https://x.example.com" } }),
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("y5r7_install_tools_plugin_serves_tools", async () => {
    const commit = repo("kodelai", name("sums"), (d) => sums(d));
    const index = await catalog(state, {
      sums: entry("sums", `https://github.com/kodelai/${name("sums")}`, [["v1.0.0", commit]]),
    });
    await installFromCatalog(state, input(pluginOf(index, "sums")));
    const place = await connectorPlace(rootA, { ...process.env, KODEL_STATE_DIR: state });
    const listed = await place.source.list(place.scope, { signal: AbortSignal.timeout(60_000) });
    expect(listed.map((c) => c.id)).toContain("sums");
    const record = await new InstalledPlugins(state).read("sums");
    expect(record?.connector?.name).toBe("sums");
    expect(record?.projects[a.project]?.parts).toEqual({ tools: { on: true } });
    expect(record?.projects[b.project]).toBeUndefined();
  });
});

describe("y5r7 the mark of the catalog", () => {
  const jiraIn = async () => {
    const url = `https://github.com/kodelai/${name("jira")}`;
    const v1 = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, { jira: entry("jira", url, [["v1.2.0", v1]]) });
    await installFromCatalog(
      state,
      input(pluginOf(index, "jira"), { options: { url: "https://x.example.com" } }),
    );
    return { url, v1 };
  };

  test("y5r7_catalog_ref_survives_untrust", async () => {
    await jiraIn();
    await untrustInstalled(state, "jira", { by: "terminal" });
    const record = await new InstalledPlugins(state).read("jira");
    expect(record?.trust).toBeUndefined();
    expect(record?.source.ref).toBe(CATALOG_REF);
  });

  test("y5r7_catalog_ref_refuses_explicit_ref", async () => {
    const { url } = await jiraIn();
    const e = await failure(checkPluginUpdate(a, "jira", "main", NOW, "0.9.0"));
    expect(e.message).toMatch(/follows the catalog's versions, not a git ref/);
    const spoof = await failure(
      installPlugin(state, { git: { url, ref: CATALOG_REF }, by: "terminal" }),
    );
    expect(spoof.message).toMatch(/mark of a plugin from the catalog/);
    // Untrusted, it is never fetched again at a branch: its code stays the catalog's.
    await untrustInstalled(state, "jira", { by: "terminal" });
    expect((await failure(refuseCatalogRefetch(a, "jira"))).message).toMatch(
      /comes from the plugin catalog: trust it again/,
    );
  });

  test("y5r7_catalog_ref_kept_after_update", async () => {
    const { url, v1 } = await jiraIn();
    const v2 = repo("kodelai", name("jira"), (d) => jira(d, "1.3.0"));
    const v3 = repo("kodelai", name("jira"), (d) =>
      jira(d, "2.0.0", { requires: { kodel: "9.0" } }),
    );
    await catalog(state, {
      jira: entry("jira", url, [
        ["v1.2.0", v1],
        ["v1.3.0", v2],
        ["v2.0.0", v3],
      ]),
    });
    await checkPluginUpdate(a, "jira", undefined, NOW, "0.9.0");
    const offer = await new InstalledPlugins(state).readOffer("jira");
    // 2.0.0 needs a newer kodel than this node's: the newest it runs is offered.
    expect(offer?.version).toBe("1.3.0");
    expect(offer?.commit).toBe(v2);
    expect(offer?.ref).toBe(CATALOG_REF);
    const view = await oneInstalled(state, "jira");
    const index = JSON.parse(
      readFileSync(join(state, "registries", "kodel", "index.json"), "utf8"),
    ) as CatalogIndex;
    await updateInstalled(state, "jira", {
      shown: view.offer?.shown as never,
      catalog: { index, kodel: "0.9.0" },
      via: { kind: "terminal" },
      by: "terminal",
    });
    const record = await new InstalledPlugins(state).read("jira");
    expect(record?.source.ref).toBe(CATALOG_REF);
    expect(record?.source.from).toContain(v2);
    expect(record?.trust?.version).toBe("1.3.0");
  });

  test("y5r7_catalog_update_never_goes_back", async () => {
    const { url, v1 } = await jiraIn();
    // The catalog withdrew 1.2.0 and lists 1.1.0 only: nothing is offered.
    const older = repo("kodelai", name("jira"), (d) => jira(d, "1.1.0"));
    await catalog(state, { jira: entry("jira", url, [["v1.1.0", older]]) });
    await checkPluginUpdate(a, "jira", undefined, NOW, "0.9.0");
    expect(await new InstalledPlugins(state).readOffer("jira")).toBeUndefined();
    expect((await new InstalledPlugins(state).read("jira"))?.source.from).toContain(v1);
  });

  test("y5r7_catalog_ref_needs_matching_source", async () => {
    const { v1 } = await jiraIn();
    // The record points elsewhere while it keeps the mark: it is not a plugin of the catalog.
    const elsewhere = `https://github.com/someone/${name("jira-fork")}`;
    const fork = repo("someone", name("jira-fork"), (d) => jira(d, "1.2.0"));
    await new InstalledPlugins(state).change("jira", (r) =>
      r === undefined
        ? r
        : { ...r, source: { from: `git:${elsewhere}#${fork}`, ref: CATALOG_REF } },
    );
    const record = await new InstalledPlugins(state).read("jira");
    const index = JSON.parse(
      readFileSync(join(state, "registries", "kodel", "index.json"), "utf8"),
    ) as CatalogIndex;
    expect(isCatalogRecord(record as never, pluginOf(index, "jira"))).toBe(false);
    // The other way round: the record as installed, a catalog whose entry is now another repository.
    await new InstalledPlugins(state).change("jira", (r) =>
      r === undefined
        ? r
        : {
            ...r,
            source: {
              from: `git:https://github.com/kodelai/${name("jira")}#${v1}`,
              ref: CATALOG_REF,
            },
          },
    );
    await catalog(state, { jira: entry("jira", elsewhere, [["v1.2.0", fork]]) });
    const e = await failure(checkPluginUpdate(a, "jira", undefined, NOW, "0.9.0"));
    expect(e.message).toMatch(/not the one the plugin catalog lists/);
  });

  test("y5r7_shown_key_of_the_catalog_is_the_nodes", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    const plugin = pluginOf(index, "jira");
    const store = join(work, `probe-${n}`);
    const { inspectPlugin, PluginStore } = await import("../src");
    const s = new PluginStore(store);
    await fetchGitSource(s, "jira", plugin.repository, commit);
    const m = (
      await inspectPlugin(
        s.sourceDir("jira", { kind: "git", url: plugin.repository, commit }),
        "jira",
      )
    ).manifest;
    expect(shownKey(permissionLines(m))).toBe(shownOf(plugin));
  });
});

describe("y5r7 updates of the plugins of the catalog", () => {
  const copyOf = () =>
    JSON.parse(
      readFileSync(join(state, "registries", "kodel", "index.json"), "utf8"),
    ) as CatalogIndex;
  const jiraAt = async (versions: [string, (d: string) => void][]) => {
    const url = `https://github.com/kodelai/${name("jira")}`;
    const commits: [string, string][] = [];
    for (const [tag, write] of versions) commits.push([tag, repo("kodelai", name("jira"), write)]);
    const first = commits[0] as [string, string];
    const index = await catalog(state, { jira: entry("jira", url, [first]) });
    await installFromCatalog(
      state,
      input(pluginOf(index, "jira"), { options: { url: "https://x.example.com" } }),
    );
    await catalog(state, { jira: entry("jira", url, commits) });
    return { url, commits, index: copyOf() };
  };
  const update = (index: CatalogIndex, more: { allow?: string[] } = {}) =>
    oneInstalled(state, "jira").then((v) =>
      updateInstalled(state, "jira", {
        shown: v.offer?.shown as never,
        catalog: { index, kodel: "0.9.0" },
        via: { kind: "device", device: "dev_1" },
        by: "device dev_1",
        ...more,
      }),
    );

  test("y5r7_background_check_offers_and_never_updates", async () => {
    const { commits, index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      ["v1.3.0", (d) => jira(d, "1.3.0")],
    ]);
    const found = await checkInstalledUpdates(state, { index, kodel: "0.9.0", now: NOW });
    expect(found).toEqual([{ plugin: "jira", offered: "1.3.0" }]);
    const offer = await new InstalledPlugins(state).readOffer("jira");
    expect(offer?.ref).toBe(CATALOG_REF);
    expect(offer?.commit).toBe(commits[1]?.[1]);
    // Offered, not applied: the record still runs 1.2.0, trusted as it was.
    const record = await new InstalledPlugins(state).read("jira");
    expect(record?.trust?.version).toBe("1.2.0");
    expect(record?.source.from).toContain(commits[0]?.[1]);
    expect((await oneInstalled(state, "jira")).offer?.version).toBe("1.3.0");
  });

  test("y5r7_background_check_goes_on_after_refusal", async () => {
    const lintUrl = `https://github.com/someone/${name("linter")}`;
    const l1 = repo("someone", name("linter"), (d) => linter(d, "0.3.0"));
    const jUrl = `https://github.com/kodelai/${name("jira")}`;
    const j1 = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    let index = await catalog(state, {
      jira: entry("jira", jUrl, [["v1.2.0", j1]]),
      linter: entry("linter", lintUrl, [["v0.3.0", l1]]),
    });
    await installFromCatalog(
      state,
      input(pluginOf(index, "jira"), { options: { url: "https://x.example.com" } }),
    );
    await installFromCatalog(state, input(pluginOf(index, "linter"), { confirmed: true }));
    // Jira is not trusted any more: its look for an update is refused, and the linter's goes on after it.
    await untrustInstalled(state, "jira", { by: "terminal" });
    const j2 = repo("kodelai", name("jira"), (d) => jira(d, "1.3.0"));
    const l2 = repo("someone", name("linter"), (d) => linter(d, "0.4.0"));
    index = await catalog(state, {
      jira: entry("jira", jUrl, [
        ["v1.2.0", j1],
        ["v1.3.0", j2],
      ]),
      linter: entry("linter", lintUrl, [
        ["v0.3.0", l1],
        ["v0.4.0", l2],
      ]),
    });
    const found = await checkInstalledUpdates(state, { index, kodel: "0.9.0", now: NOW });
    const byId = Object.fromEntries(found.map((r) => [r.plugin, r]));
    expect(byId.jira?.error).toMatch(/not trusted as it is/);
    expect(byId.linter?.offered).toBe("0.4.0");
    expect(await new InstalledPlugins(state).readOffer("jira")).toBeUndefined();
  });

  test("y5r7_background_check_skips_plugins_outside_the_catalog", async () => {
    const commit = repo("kodelai", name("jira"), (d) => jira(d, "1.2.0"));
    // Installed by git URL: the same id as the catalog's, but not marked: it is not looked at.
    await installPlugin(state, {
      git: { url: `https://github.com/kodelai/${name("jira")}`, ref: "main" },
      by: "terminal",
    });
    const index = await catalog(state, {
      jira: entry("jira", `https://github.com/kodelai/${name("jira")}`, [["v1.2.0", commit]]),
    });
    expect(await checkInstalledUpdates(state, { index, kodel: "0.9.0", now: NOW })).toEqual([]);
    const e = await failure(checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0" }));
    expect(e.message).toMatch(/not the one the plugin catalog lists/);
  });

  test("y5r7_update_rechecks_tree_against_catalog", async () => {
    const { index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      ["v1.3.0", (d) => jira(d, "1.3.0")],
    ]);
    await checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0", now: NOW });
    // The copy of the catalog now lists another tree for 1.3.0: the code offered is not the catalog's.
    const changed = structuredClone(index);
    const v = pluginOf(changed, "jira").versions.find((x) => x.version === "1.3.0");
    if (v === undefined) throw new Error("no 1.3.0");
    v.tree = "0".repeat(64);
    const e = await failure(update(changed));
    expect(e.message).toMatch(/not what the catalog lists/);
    expect((await new InstalledPlugins(state).read("jira"))?.trust?.version).toBe("1.2.0");
    // Without a copy of the catalog a plugin of the catalog is not updated at all.
    const none = await failure(
      oneInstalled(state, "jira").then((x) =>
        updateInstalled(state, "jira", {
          shown: x.offer?.shown as never,
          via: { kind: "terminal" },
          by: "terminal",
        }),
      ),
    );
    expect(none.message).toMatch(/No copy of the plugin catalog/);
    // The background never keeps code that is not the catalog's.
    await new InstalledPlugins(state).removeOffer("jira");
    const bad = await failure(
      checkInstalledUpdate(state, "jira", { index: changed, kodel: "0.9.0" }),
    );
    expect(bad.message).toMatch(/not what the catalog lists/);
    expect(existsSync(new PluginStore(state).gitDir("jira", v.commit))).toBe(false);
    expect(await new InstalledPlugins(state).readOffer("jira")).toBeUndefined();
  });

  test("y5r7_update_refuses_permissions_past_the_catalog", async () => {
    const { index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      [
        "v1.3.0",
        (d) =>
          jira(d, "1.3.0", { permissions: { network: [{ option: "url" }], exec: ["make sync"] } }),
      ],
    ]);
    await checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0", now: NOW });
    const shown = structuredClone(index);
    const v = pluginOf(shown, "jira").versions.find((x) => x.version === "1.3.0");
    if (v === undefined) throw new Error("no 1.3.0");
    v.permissions = v.permissions.filter((l) => l.kind !== "exec");
    const e = await failure(update(shown));
    expect(e.message).toMatch(/asks for more than the catalog showed/);
    expect((await new InstalledPlugins(state).read("jira"))?.trust?.version).toBe("1.2.0");
  });

  test("y5r7_update_added_permission_off_unless_allowed", async () => {
    const { index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      [
        "v1.3.0",
        (d) =>
          jira(d, "1.3.0", { permissions: { network: [{ option: "url" }], exec: ["make sync"] } }),
      ],
    ]);
    await checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0", now: NOW });
    const offered = await oneInstalled(state, "jira");
    const added = (offered.offer?.permissions ?? []).filter(
      (l) => !(offered.permissions ?? []).some((x) => x.key === l.key),
    );
    expect(added.map((l) => l.kind)).toEqual(["exec"]);
    const key = added[0]?.key as string;
    // A key the update does not add is no permission to allow.
    const stray = await failure(update(index, { allow: ["network:elsewhere"] }));
    expect(stray.message).toMatch(/adds no permission/);
    const updated = await update(index, { allow: [key] });
    expect(updated.version).toBe("1.3.0");
    expect(updated.off).not.toContain(key);
  });

  test("y5r7_update_without_allow_leaves_added_off", async () => {
    const { index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      [
        "v1.3.0",
        (d) =>
          jira(d, "1.3.0", { permissions: { network: [{ option: "url" }], exec: ["make sync"] } }),
      ],
    ]);
    await checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0", now: NOW });
    const updated = await update(index);
    const exec = (updated.permissions ?? []).find((l) => l.kind === "exec");
    expect(exec?.off).toBe(true);
    expect(updated.off).toContain(exec?.key as string);
  });

  test("y5r7_update_never_goes_back", async () => {
    const { url, commits, index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      ["v1.1.0", (d) => jira(d, "1.1.0")],
    ]);
    // An offer of an older version the catalog lists, as a stale or crafted file would name it.
    const older = commits[1]?.[1] as string;
    await fetchGitSource(new PluginStore(state), "jira", url, older);
    await new InstalledPlugins(state).writeOffer({
      v: 1,
      plugin: "jira",
      from: `git:${url}#${older}`,
      version: "1.1.0",
      commit: older,
      ref: CATALOG_REF,
      found_at: NOW.toISOString(),
    });
    const e = await failure(update(index));
    expect(e.message).toMatch(/never updates back/);
    expect((await new InstalledPlugins(state).read("jira"))?.trust?.version).toBe("1.2.0");
  });

  test("y5r7_update_allow_needs_the_code_in_use", async () => {
    const { commits, index } = await jiraAt([
      ["v1.2.0", (d) => jira(d, "1.2.0")],
      [
        "v1.3.0",
        (d) =>
          jira(d, "1.3.0", { permissions: { network: [{ option: "url" }], exec: ["make sync"] } }),
      ],
    ]);
    await checkInstalledUpdate(state, "jira", { index, kodel: "0.9.0", now: NOW });
    const offered = await oneInstalled(state, "jira");
    const key = (offered.offer?.permissions ?? []).find((l) => l.kind === "exec")?.key as string;
    // Followed by a branch, not the catalog: the update is checked against the code in use alone.
    const installed = new InstalledPlugins(state);
    const offer = await installed.readOffer("jira");
    if (offer === undefined) throw new Error("no offer");
    await installed.writeOffer({ ...offer, ref: "main" });
    await installed.change("jira", (r) =>
      r === undefined ? r : { ...r, source: { ...r.source, ref: "main" } },
    );
    // The code in use is gone: what the update adds cannot be told, so nothing is allowed by name.
    await rm(new PluginStore(state).gitDir("jira", commits[0]?.[1] as string), {
      recursive: true,
      force: true,
    });
    const e = await failure(update(index, { allow: [key] }));
    expect(e.message).toMatch(/cannot be read/);
  });
});
