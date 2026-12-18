/**
 * Building the plugin catalog (TASK-Y5R7, `kodel plugin catalog build`): from the catalog repository's
 * `plugins/<id>.yaml` files to `index.json` and the files beside it (`a/<sha256>.png|md`).
 *
 * Every version is fetched the way a node fetches a git plugin (`fetchGitSource`: no hooks, no links, no submodules)
 * and read the way a node reads it before trusting (`inspectPlugin`: the strict manifest, the self-contained checks,
 * `hashTree`), so the `tree` of the index is the hash the node pins at install. No plugin code runs. A plugin that
 * would not install, or misses what the catalog shows, fails the whole build with a plain reason.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  checkApi,
  compareSemver,
  networkOptionNames,
  type PluginManifest,
  permissionLines,
  secretFields,
} from "@kodel-ai/pipeline-core/plugins";
import {
  CATALOG_INDEX_VERSION,
  CATALOG_LIMITS,
  type CatalogEntry,
  type CatalogIndex,
  type CatalogOption,
  type CatalogPlugin,
  type CatalogVersion,
  catalogIndexText,
  isOfficialRepository,
  parseCatalogEntry,
  parseCatalogIndex,
} from "@kodel-ai/pipeline-core/registry";
import { fetchGitSource } from "../plugins/git-source";
import { PluginStore } from "../plugins/store";
import { inspectPlugin } from "../plugins/tree";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface CatalogBuildInput {
  /** The catalog repository: its `plugins/<id>.yaml` files are read. */
  dir: string;
  /**
   * The previous `index.json`, when there is one: a version keeps the date it entered the catalog (`published_at`).
   */
  previous?: CatalogIndex;
  now?: Date;
}

export interface CatalogBuild {
  index: CatalogIndex;
  /** The files beside the index, by their name in it (`a/<sha256>.png`). */
  assets: Map<string, Buffer>;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const fail = (where: string, message: string): never => {
  throw new KodelError("PLUGIN_INVALID", `${where}: ${message}`, undefined, { where });
};

/** The width and height of a PNG, from its header; undefined when the bytes are not a PNG. */
export function pngSize(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 24 || !Buffer.from(data.subarray(0, 8)).equals(PNG_SIGNATURE)) return undefined;
  if (Buffer.from(data.subarray(12, 16)).toString("latin1") !== "IHDR") return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const readIfThere = async (file: string): Promise<Buffer | undefined> => {
  try {
    if (!(await stat(file)).isFile()) return undefined;
    return await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

/** One version as the node would see it at install. */
interface ReadVersion {
  manifest: PluginManifest;
  version: CatalogVersion;
  icon: string;
  screenshots: string[];
  readme?: string;
}

class Assets {
  readonly files = new Map<string, Buffer>();
  add(data: Buffer, ext: "png" | "md"): string {
    const name = `a/${sha256(data)}.${ext}`;
    this.files.set(name, data);
    return name;
  }
  png(where: string, data: Buffer | undefined, opts: { icon?: boolean }): string {
    if (data === undefined) return fail(where, "the file is not in the plugin's folder");
    const size = pngSize(data);
    if (size === undefined) return fail(where, "only PNG images go into the catalog");
    if (data.length > CATALOG_LIMITS.pngBytes)
      return fail(where, `larger than ${CATALOG_LIMITS.pngBytes / 1024} KB`);
    if (
      opts.icon &&
      (size.width > CATALOG_LIMITS.iconPixels || size.height > CATALOG_LIMITS.iconPixels)
    ) {
      return fail(
        where,
        `an icon is at most ${CATALOG_LIMITS.iconPixels}×${CATALOG_LIMITS.iconPixels} pixels, this one is ${size.width}×${size.height}`,
      );
    }
    return this.add(data, "png");
  }
  markdown(where: string, data: Buffer | undefined): string | undefined {
    if (data === undefined) return undefined;
    if (data.length > CATALOG_LIMITS.markdownBytes)
      return fail(where, `larger than ${CATALOG_LIMITS.markdownBytes / 1024} KB`);
    return this.add(data, "md");
  }
}

/** The options a person sets before the trust can be written: required ones and those the network names. */
function trustOptions(manifest: PluginManifest): CatalogOption[] {
  const schema = manifest.options;
  if (schema === undefined) return [];
  const secrets = new Set(secretFields(schema));
  const network = new Set(networkOptionNames(manifest));
  const required = new Set(schema.required ?? []);
  const out: CatalogOption[] = [];
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (secrets.has(name) || !(required.has(name) || network.has(name))) continue;
    out.push({
      name,
      ...(prop.title === undefined ? {} : { title: prop.title }),
      ...(required.has(name) ? { required: true } : {}),
      ...(network.has(name) ? { network: true } : {}),
      scope: prop.scope ?? "node",
    });
  }
  return out;
}

async function readVersion(
  store: PluginStore,
  entry: CatalogEntry,
  v: CatalogEntry["versions"][number],
  assets: Assets,
  previous: CatalogPlugin | undefined,
  now: Date,
): Promise<ReadVersion> {
  const where = `${entry.id} ${v.tag}`;
  let commit: string;
  try {
    commit = await fetchGitSource(store, entry.id, entry.repository, v.commit);
  } catch (e) {
    return fail(where, (e as Error).message);
  }
  if (commit !== v.commit) return fail(where, `git gave the commit ${commit}, not ${v.commit}`);
  const subdir = entry.path === undefined || entry.path === "" ? {} : { subdir: entry.path };
  const root = store.sourceDir(entry.id, {
    kind: "git",
    url: entry.repository,
    commit,
    ...subdir,
  });
  let inspected: Awaited<ReturnType<typeof inspectPlugin>>;
  try {
    inspected = await inspectPlugin(root, entry.id);
    checkApi(inspected.manifest);
  } catch (e) {
    return fail(where, `it would not install: ${(e as Error).message}`);
  }
  const m = inspected.manifest;
  if (m.api !== 2)
    return fail(where, `the catalog takes plugins of api 2 only, this one is api ${m.api}`);
  const meta = m.meta ?? {};
  const missing = [
    m.title === undefined ? "title" : "",
    m.description === undefined ? "description" : "",
    meta.license === undefined ? "license" : "",
    meta.repository === undefined ? "repository" : "",
    meta.icon === undefined ? "icon" : "",
  ].filter((x) => x !== "");
  if (missing.length > 0)
    return fail(where, `the manifest must have ${missing.join(", ")} to go into the catalog`);
  const file = (rel: string) => join(root, ...rel.split("/"));
  const icon = assets.png(
    `${where}: icon ${meta.icon}`,
    await readIfThere(file(meta.icon as string)),
    {
      icon: true,
    },
  );
  const screenshots: string[] = [];
  for (const s of meta.screenshots ?? []) {
    screenshots.push(assets.png(`${where}: screenshot ${s}`, await readIfThere(file(s)), {}));
  }
  const readme = assets.markdown(`${where}: README.md`, await readIfThere(file("README.md")));
  const changelog = assets.markdown(
    `${where}: CHANGELOG.md`,
    await readIfThere(file("CHANGELOG.md")),
  );
  const was = previous?.versions.find((p) => p.commit === commit);
  const options = trustOptions(m);
  const version: CatalogVersion = {
    version: m.version,
    commit,
    tree: inspected.tree.hash,
    tag: v.tag,
    published_at: was?.published_at ?? now.toISOString().slice(0, 10),
    ...(m.requires?.kodel === undefined ? {} : { requires_kodel: m.requires.kodel }),
    ...(changelog === undefined ? {} : { changelog }),
    permissions: permissionLines(m).map(({ off: _off, ...line }) => line),
    secrets: secretFields(m.options),
    ...(options.length === 0 ? {} : { options }),
    can: {
      ...(m.tasks === undefined ? {} : { tasks: true }),
      ...(m.code === undefined ? {} : { code: true }),
      ...((m.tools ?? []).length === 0 ? {} : { tools: (m.tools ?? []).map((t) => t.name) }),
      ...((m.steps ?? []).length === 0 ? {} : { steps: (m.steps ?? []).map((s) => s.name) }),
      ...((m.checks ?? []).length === 0 ? {} : { checks: (m.checks ?? []).map((c) => c.name) }),
    },
  };
  return { manifest: m, version, icon, screenshots, ...(readme === undefined ? {} : { readme }) };
}

/** The entries of the catalog repository, one `plugins/<id>.yaml` each, sorted by id. */
export async function readCatalogEntries(dir: string): Promise<CatalogEntry[]> {
  const folder = join(dir, "plugins");
  let names: string[];
  try {
    names = (await readdir(folder)).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new KodelError("CONFIG_INVALID", `no plugins/ folder in ${dir}`);
    throw e;
  }
  const entries: CatalogEntry[] = [];
  for (const name of names) {
    const file = `plugins/${name}`;
    const entry = parseCatalogEntry(await readFile(join(folder, name), "utf8"), file);
    if (name.replace(/\.ya?ml$/, "") !== entry.id)
      throw new KodelError(
        "CONFIG_INVALID",
        `${file}: the file is named for "${entry.id}", its id`,
      );
    entries.push(entry);
  }
  if (entries.length > CATALOG_LIMITS.plugins)
    throw new KodelError("CONFIG_INVALID", `more than ${CATALOG_LIMITS.plugins} plugins`);
  return entries;
}

/** Build the index and its files in memory; nothing is written. */
export async function buildCatalog(input: CatalogBuildInput): Promise<CatalogBuild> {
  const now = input.now ?? new Date();
  const entries = await readCatalogEntries(input.dir);
  const work = await mkdtemp(join(tmpdir(), "kodel-catalog-"));
  const assets = new Assets();
  const plugins: CatalogPlugin[] = [];
  try {
    const store = new PluginStore(work);
    for (const entry of entries) {
      const previous = input.previous?.plugins.find((p) => p.id === entry.id);
      const read: ReadVersion[] = [];
      for (const v of entry.versions) {
        read.push(await readVersion(store, entry, v, assets, previous, now));
      }
      const seen = new Set<string>();
      for (const r of read) {
        if (seen.has(r.version.version))
          fail(entry.id, `two commits are the version ${r.version.version}`);
        seen.add(r.version.version);
      }
      read.sort((a, b) => compareSemver(b.version.version, a.version.version) ?? 0);
      const latest = read[0] as ReadVersion;
      const m = latest.manifest;
      const meta = m.meta ?? {};
      plugins.push({
        id: entry.id,
        title: m.title as string,
        description: m.description as string,
        ...(meta.author === undefined ? {} : { author: meta.author.name }),
        official: isOfficialRepository(entry.repository),
        repository: entry.repository,
        ...(entry.path === undefined || entry.path === "" ? {} : { path: entry.path }),
        ...(meta.homepage === undefined ? {} : { homepage: meta.homepage }),
        license: meta.license as string,
        categories: meta.categories ?? [],
        keywords: meta.keywords ?? [],
        icon: latest.icon,
        screenshots: latest.screenshots,
        ...(latest.readme === undefined ? {} : { readme: latest.readme }),
        latest: latest.version.version,
        versions: read.map((r) => r.version),
      });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const index: CatalogIndex = {
    v: CATALOG_INDEX_VERSION,
    generated_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    plugins,
  };
  // What a node reads is what is written: the index goes through the node's own parser.
  const parsed = parseCatalogIndex(catalogIndexText(index));
  return { index: parsed, assets: assets.files };
}

/** The index the output folder holds from the last build, if any: its dates are kept. */
export async function readPreviousIndex(out: string): Promise<CatalogIndex | undefined> {
  const text = await readIfThere(join(out, "index.json"));
  if (text === undefined) return undefined;
  try {
    return parseCatalogIndex(text.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Write a build to `out`: its files first, the index last, each through a file beside it and a rename. */
export async function writeCatalog(build: CatalogBuild, out: string): Promise<void> {
  await mkdir(join(out, "a"), { recursive: true });
  for (const [name, data] of build.assets) {
    const dest = join(out, ...name.split("/"));
    if ((await readIfThere(dest))?.equals(data)) continue;
    await writeFile(`${dest}.tmp`, data);
    await rename(`${dest}.tmp`, dest);
  }
  const index = join(out, "index.json");
  await writeFile(`${index}.tmp`, catalogIndexText(build.index));
  await rename(`${index}.tmp`, index);
}
