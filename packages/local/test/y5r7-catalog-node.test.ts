/**
 * The node's copy of the plugin catalog (TASK-Y5R7, task 2): a bad answer never replaces the copy, the copy says how
 * old it is, a file is served only by a hash the index names; and the git source checks out the same bytes whatever
 * the person's global git config says.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CatalogStore, fetchGitSource, hashTree, NodeCatalog, PluginStore } from "../src";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/registry-formats/v1/", import.meta.url));
const URL_BASE = "https://catalog.test/plugins/v1/";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "kodel-y5r7-node-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A catalog server over the fixture folder; `mode` makes it fail the way a network does. */
function server(opts: { mode?: "up" | "down" | "500" | "newer" | "huge"; asked?: string[] } = {}) {
  return async (url: string): Promise<Response> => {
    opts.asked?.push(url);
    const mode = opts.mode ?? "up";
    if (mode === "down") throw new TypeError("fetch failed");
    if (mode === "500") return new Response("oops", { status: 500 });
    if (!url.startsWith(URL_BASE)) return new Response("", { status: 404 });
    const name = url.slice(URL_BASE.length);
    if (name === "index.json" && mode === "newer")
      return new Response(JSON.stringify({ v: 2, plugins: "elsewhere" }));
    if (name === "index.json" && mode === "huge") return new Response("x".repeat(6 * 1024 * 1024));
    try {
      return new Response(readFileSync(join(FIXTURE, name)));
    } catch {
      return new Response("", { status: 404 });
    }
  };
}

const at = (iso: string) => () => new Date(iso);
const storeIn = async (
  name: string,
  fetch: ReturnType<typeof server>,
  now = at("2026-12-18T10:00:00Z"),
) =>
  new CatalogStore({
    base: await mkdtemp(join(work, `${name}-`)),
    environment: { KODEL_CATALOG_URL: `${URL_BASE}index.json` },
    fetch,
    now,
  });

describe("y5r7 catalog on the node", () => {
  test("y5r7_catalog_kept_when_fetch_fails", async () => {
    const base = await mkdtemp(join(work, "kept-"));
    const make = (mode: "up" | "down" | "500" | "newer" | "huge") =>
      new CatalogStore({
        base,
        environment: { KODEL_CATALOG_URL: `${URL_BASE}index.json` },
        fetch: server({ mode }),
        now: at("2026-12-18T10:00:00Z"),
      });
    const first = await make("up").refresh();
    expect(first.state).toBe("fresh");
    expect(first.index?.plugins.map((p) => p.id)).toEqual(["jira", "semgrep", "sentry"]);
    for (const mode of ["down", "500", "huge"] as const) {
      const view = await make(mode).refresh();
      expect(view.state).toBe("stale");
      expect(view.index?.plugins).toHaveLength(3);
      expect(view.copy_at).toBe("2026-12-18T10:00:00.000Z");
    }
    // A catalog in a newer format keeps the copy and says to upgrade.
    const newer = await make("newer").refresh();
    expect(newer.state).toBe("needs_upgrade");
    expect(newer.error).toBe("the plugin catalog needs a newer kodel");
    expect(newer.index?.plugins).toHaveLength(3);
    // The next good download clears it.
    expect((await make("up").refresh()).state).toBe("fresh");
  });

  test("y5r7_catalog_stale_after_offline", async () => {
    const asked: string[] = [];
    let now = "2026-12-15T09:00:00Z";
    const clock = () => new Date(now);
    let mode: "up" | "down" = "up";
    const store = await storeIn("stale", async (url) => server({ mode, asked })(url), clock);
    const catalog = new NodeCatalog(store);
    expect((await store.read()).state).toBe("none");
    await store.refresh();
    // Every file of the index came with it, each once.
    expect(asked.filter((u) => u.includes("/a/"))).toHaveLength(7);
    asked.length = 0;
    // Within the hour the copy is answered as it is, nothing is asked.
    now = "2026-12-15T09:30:00Z";
    expect((await catalog.get()).state).toBe("fresh");
    expect(asked).toEqual([]);
    // Three days later and offline: the window gets the copy at once, with its date; the refresh runs behind.
    mode = "down";
    now = "2026-12-18T09:00:00Z";
    const offline = await catalog.get();
    expect(offline.state).toBe("fresh");
    await store.refresh();
    const after = await catalog.get();
    expect(after.state).toBe("stale");
    expect(after.copy_at).toBe("2026-12-15T09:00:00.000Z");
    expect(after.error).toBe("fetch failed");
    // A store with no copy and no network has none.
    const empty = await storeIn("none", server({ mode: "down" }));
    expect((await empty.refresh()).state).toBe("none");
  });

  test("y5r7_background_pass_after_each_download_that_worked", async () => {
    const mode: { now: "up" | "down" } = { now: "up" };
    const up = server();
    const down = server({ mode: "down" });
    const store = await storeIn("pass", (url) => (mode.now === "up" ? up(url) : down(url)));
    const seen: string[] = [];
    const catalog = new NodeCatalog(store, async (view) => {
      seen.push(view.state);
    });
    await catalog.refresh();
    expect(seen).toEqual(["fresh"]);
    // No network: the copy stays, and no plugin is looked at against a catalog that was not read again.
    mode.now = "down";
    await catalog.refresh();
    expect(seen).toEqual(["fresh"]);
    mode.now = "up";
    await catalog.refresh();
    expect(seen).toEqual(["fresh", "fresh"]);
  });

  test("y5r7_background_pass_one_at_a_time_and_never_throws", async () => {
    const store = await storeIn("once", server());
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const catalog = new NodeCatalog(store, async () => {
      calls++;
      await gate;
      throw new Error("a plugin could not be checked");
    });
    const first = catalog.refresh();
    // Wait until the first pass runs, then refresh again while it does.
    while (calls === 0) await new Promise((r) => setTimeout(r, 5));
    await catalog.refresh();
    expect(calls).toBe(1);
    release();
    expect((await first)?.state).toBe("fresh");
    // The copy that came while the pass ran is looked at once it ended, not hours later.
    expect(calls).toBe(2);
  });

  test("y5r7_catalog_asset_only_by_known_hash", async () => {
    const store = await storeIn("assets", server());
    const view = await store.refresh();
    const jira = view.index?.plugins.find((p) => p.id === "jira");
    const hash = /^a\/([0-9a-f]{64})\.png$/.exec(jira?.icon ?? "")?.[1] ?? "";
    const png = await store.asset(hash, "png");
    expect(png?.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    // A file put beside the copy that the index does not name is not served, nor a hash of another kind.
    const stray = "f".repeat(64);
    writeFileSync(store.assetFile(`a/${stray}.png`), readFileSync(join(FIXTURE, jira?.icon ?? "")));
    expect(await store.asset(stray, "png")).toBeUndefined();
    expect(await store.asset(hash, "md")).toBeUndefined();
    // A file of the index whose bytes changed on disk is not served either.
    writeFileSync(store.assetFile(jira?.icon ?? ""), "changed");
    expect(await store.asset(hash, "png")).toBeUndefined();
    // A file whose bytes are not the ones the index names is not kept.
    const lying = await storeIn("lying", async (url) =>
      url.includes("/a/") ? new Response("not the bytes") : server()(url),
    );
    const lied = await lying.refresh();
    expect(lied.error).toContain("could not be downloaded");
    expect(await lying.asset(hash, "png")).toBeUndefined();
  });

  test("y5r7_git_source_ignores_autocrlf", async () => {
    const repo = join(work, "crlf-repo");
    await mkdir(repo, { recursive: true });
    const git = (...a: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.autocrlf=false", ...a],
        { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      ).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "lf.txt"), "one\ntwo\n");
    writeFileSync(join(repo, "crlf.txt"), "one\r\ntwo\r\n");
    git("add", ".");
    git("commit", "-q", "-m", "files");
    const commit = git("rev-parse", "HEAD");
    const hashWith = async (config: string) => {
      const file = join(work, `gitconfig-${Math.random().toString(16).slice(2)}`);
      writeFileSync(file, config);
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = file;
      try {
        const store = new PluginStore(await mkdtemp(join(work, "git-")));
        const got = await fetchGitSource(store, "p", repo, commit);
        return (await hashTree(store.gitDir("p", got))).hash;
      } finally {
        if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = saved;
      }
    };
    const plain = await hashWith("");
    expect(await hashWith("[core]\n\tautocrlf = true\n\teol = crlf\n")).toBe(plain);
    expect(
      await hashWith('[filter "lfs"]\n\tsmudge = false\n\tprocess = false\n\trequired = true\n'),
    ).toBe(plain);
  });
});
