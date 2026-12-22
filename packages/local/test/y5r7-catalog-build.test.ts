/**
 * Building the plugin catalog (TASK-Y5R7, task 1.2): every version is fetched and read as a node reads it, so the
 * tree hash of the index is the one the node pins at trust. The repositories are local git repositories that the
 * catalog's `https://github.com/…` addresses are rewritten to (`url.<base>.insteadOf` in a global git config of the
 * test's own): no network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { parseCatalogIndex } from "@kodel-ai/pipeline-core/registry";
import {
  addPluginSource,
  buildCatalog,
  pluginPlace,
  readPreviousIndex,
  trustPluginSource,
  writeCatalog,
} from "../src";
import { trackerSource, writePlugin } from "./helpers/plugins";

let work: string;
let repos: string;
let state: string;
let savedGlobal: string | undefined;
const NOW = new Date("2026-12-18T10:00:00Z");

/** A PNG of one colour, `w`×`h`. */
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
  title: "Weather",
  description: "Tasks from the weather service.",
  license: "Apache-2.0",
  repository: "https://github.com/kodelai/weather",
  icon: "icon.png",
};

/** A plugin of api 2 in `dir`, with what the catalog asks for unless `extra` takes it away. */
function plugin(dir: string, id: string, version: string, extra: Record<string, unknown> = {}) {
  writePlugin(dir, id, trackerSource("return { tasks: [], truncated: false, problems: [] };"), {
    version,
    api: 1,
    permissions: { network: [{ option: "api_url" }] },
    options: {
      type: "object",
      properties: {
        api_url: { type: "string", title: "Service address" },
        token: { type: "string", secret: true },
      },
    },
    ...META,
    ...extra,
  });
  writeFileSync(join(dir, "icon.png"), png(64, 64));
}

/** A repository named `owner/name` under the rewritten base, with one commit; its commit. */
function repo(owner: string, name: string, write: (dir: string) => void): string {
  const dir = join(repos, owner, name);
  mkdirSync(dir, { recursive: true });
  if (!execFileSync("ls", ["-A", dir], { encoding: "utf8" }).includes(".git"))
    git(dir, "init", "-q", "-b", "main");
  write(dir);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "--allow-empty", "-m", "release");
  return git(dir, "rev-parse", "HEAD");
}

/** A catalog repository with the given `plugins/<id>.yaml` files. */
async function catalogDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(work, "catalog-"));
  await mkdir(join(dir, "plugins"));
  for (const [id, text] of Object.entries(files))
    writeFileSync(join(dir, "plugins", `${id}.yaml`), text);
  return dir;
}

const entry = (id: string, repository: string, versions: [string, string][], path = "") =>
  `id: ${id}\nrepository: ${repository}\npath: "${path}"\nversions:\n${versions
    .map(([tag, commit]) => `  - tag: ${tag}\n    commit: ${commit}\n`)
    .join("")}`;

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "kodel-y5r7-build-"));
  repos = join(work, "repos");
  state = join(work, "state");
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

describe("y5r7 catalog build", () => {
  test("y5r7_build_tree_hash_matches_node_trust", async () => {
    const v1 = repo("kodelai", "weather", (d) => plugin(d, "weather", "1.0.0"));
    const v2 = repo("kodelai", "weather", (d) => {
      plugin(d, "weather", "1.1.0");
      writeFileSync(join(d, "README.md"), "# Weather\n\nTasks from the weather service.\n");
      writeFileSync(join(d, "CHANGELOG.md"), "## 1.1.0\n\n- Faster.\n");
    });
    const mono = repo("someone", "plugins", (d) => {
      writeFileSync(join(d, "README.md"), "not the plugin's\n");
      plugin(join(d, "plugins", "rain"), "rain", "0.2.0", {
        title: "Rain",
        author: { name: "Someone" },
        permissions: { network: ["api.rain.example.com"], exec: ["make lint"] },
        options: { type: "object", properties: {} },
      });
    });
    const dir = await catalogDir({
      weather: entry("weather", "https://github.com/kodelai/weather", [
        ["v1.0.0", v1],
        ["v1.1.0", v2],
      ]),
      rain: entry(
        "rain",
        "https://github.com/someone/plugins",
        [["rain-v0.2.0", mono]],
        "plugins/rain",
      ),
    });
    const out = join(work, "out");
    const build = await buildCatalog({ dir, now: NOW });
    await writeCatalog(build, out);
    const index = parseCatalogIndex(readFileSync(join(out, "index.json"), "utf8"));
    expect(index.plugins.map((p) => p.id)).toEqual(["rain", "weather"]);
    const weather = index.plugins[1];
    const rain = index.plugins[0];
    expect(weather?.official).toBe(true);
    expect(weather?.latest).toBe("1.1.0");
    expect(weather?.versions.map((v) => v.version)).toEqual(["1.1.0", "1.0.0"]);
    expect(weather?.readme).toMatch(/^a\/[0-9a-f]{64}\.md$/);
    expect(weather?.versions[0]?.changelog).toMatch(/\.md$/);
    expect(weather?.versions[0]?.options).toEqual([
      { name: "api_url", title: "Service address", network: true, scope: "node" },
    ]);
    expect(weather?.versions[0]?.secrets).toEqual(["token"]);
    expect(weather?.versions[0]?.can).toEqual({ tasks: true });
    expect(weather?.versions[0]?.published_at).toBe("2026-12-18");
    expect(rain?.official).toBe(false);
    expect(rain?.author).toBe("Someone");
    expect(rain?.path).toBe("plugins/rain");
    expect(rain?.readme).toBeUndefined();
    expect(rain?.versions[0]?.permissions.find((l) => l.kind === "exec")?.risk).toBe("high");
    for (const name of [weather?.icon, weather?.readme, rain?.icon]) {
      expect(readFileSync(join(out, name as string)).length).toBeGreaterThan(0);
    }

    // The node fetches the same commits and pins the same trees, the plugin in a folder included.
    for (const [id, url, commit, subdir, tree] of [
      ["weather", "https://github.com/kodelai/weather", v2, undefined, weather?.versions[0]?.tree],
      ["rain", "https://github.com/someone/plugins", mono, "plugins/rain", rain?.versions[0]?.tree],
    ] as const) {
      const root = await mkdtemp(join(work, `project-${id}-`));
      await mkdir(join(root, ".kodel"), { recursive: true });
      const place = await pluginPlace(root, { ...process.env, KODEL_STATE_DIR: state });
      await addPluginSource(place, {
        git: { url, ref: commit, ...(subdir === undefined ? {} : { subdir }) },
        options: id === "weather" ? { api_url: "https://w.example.com" } : {},
      });
      const record = await trustPluginSource(place, id, { kind: "terminal" }, NOW);
      expect(record.hashes.tree).toBe(tree as string);
    }

    // A later build keeps the date a version entered the catalog.
    const later = await buildCatalog({
      dir,
      now: new Date("2027-01-05T00:00:00Z"),
      ...{ previous: await readPreviousIndex(out) },
    });
    expect(later.index.plugins[1]?.versions[1]?.published_at).toBe("2026-12-18");
  });

  test("y5r7_build_refuses_plugin_that_would_not_install", async () => {
    const commit = repo("kodelai", "broken", (d) => {
      plugin(d, "broken", "1.0.0");
      // An import that leaves the plugin's folder: the node refuses it, so the catalog does too.
      writeFileSync(join(d, "plugin.mjs"), 'import "../elsewhere.mjs";\nexport default {};\n');
    });
    const dir = await catalogDir({
      broken: entry("broken", "https://github.com/kodelai/broken", [["v1.0.0", commit]]),
    });
    const e = await failure(buildCatalog({ dir, now: NOW }));
    expect(e.message).toContain("broken v1.0.0: it would not install");

    const bare = repo("kodelai", "bare", (d) => {
      plugin(d, "bare", "1.0.0", { license: undefined, icon: undefined });
    });
    const missing = await failure(
      buildCatalog({
        dir: await catalogDir({
          bare: entry("bare", "https://github.com/kodelai/bare", [["v1.0.0", bare]]),
        }),
        now: NOW,
      }),
    );
    expect(missing.message).toContain("must have license, icon");

    const other = repo("kodelai", "named", (d) => plugin(d, "other-id", "1.0.0"));
    const wrongId = await failure(
      buildCatalog({
        dir: await catalogDir({
          named: entry("named", "https://github.com/kodelai/named", [["v1.0.0", other]]),
        }),
        now: NOW,
      }),
    );
    expect(wrongId.message).toContain('the manifest\'s id is "other-id"');
  });

  test("y5r7_build_refuses_api_1", async () => {
    const commit = repo("kodelai", "old", (d) => {
      writePlugin(d, "old", trackerSource("return { tasks: [], truncated: false, problems: [] };"));
    });
    const dir = await catalogDir({
      old: entry("old", "https://github.com/kodelai/old", [["v0.1.0", commit]]),
    });
    const e = await failure(buildCatalog({ dir, now: NOW }));
    expect(e.message).toContain("the catalog takes plugins of api 2 only, this one is api 1");
  });

  test("y5r7_build_rejects_non_png_images", async () => {
    const svg = repo("kodelai", "svg", (d) => {
      plugin(d, "svg", "1.0.0", { icon: "icon.svg" });
      writeFileSync(join(d, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    });
    const e = await failure(
      buildCatalog({
        dir: await catalogDir({
          svg: entry("svg", "https://github.com/kodelai/svg", [["v1", svg]]),
        }),
        now: NOW,
      }),
    );
    expect(e.message).toContain("only PNG images go into the catalog");

    const fake = repo("kodelai", "fake", (d) => {
      plugin(d, "fake", "1.0.0", { screenshots: ["shot.png"] });
      writeFileSync(join(d, "shot.png"), "<html>not a picture</html>");
    });
    const e2 = await failure(
      buildCatalog({
        dir: await catalogDir({
          fake: entry("fake", "https://github.com/kodelai/fake", [["v1", fake]]),
        }),
        now: NOW,
      }),
    );
    expect(e2.message).toContain("screenshot shot.png: only PNG images go into the catalog");

    const huge = repo("kodelai", "huge", (d) => {
      plugin(d, "huge", "1.0.0");
      writeFileSync(join(d, "icon.png"), png(600, 600));
    });
    const e3 = await failure(
      buildCatalog({
        dir: await catalogDir({
          huge: entry("huge", "https://github.com/kodelai/huge", [["v1", huge]]),
        }),
        now: NOW,
      }),
    );
    expect(e3.message).toContain("an icon is at most 512×512 pixels, this one is 600×600");
  });
});
