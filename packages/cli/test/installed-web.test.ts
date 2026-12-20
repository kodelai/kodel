/** TASK-Y5R7, task 6: the node's side of `/v1/node/plugins/installed…` (`web/installed.ts`), on a real state base. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminResult } from "../src/web/admin";
import { nodeConnectors } from "../src/web/connectors";
import { dressInstalled, nodeInstalled } from "../src/web/installed";

const FIXTURE = join(import.meta.dir, "../../local/test/fixtures/connector/tools-plugin");

let base: string;
let root: string;
let tools: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-instweb-"));
  root = await mkdtemp(join(tmpdir(), "kodel-instweb-root-"));
  tools = join(base, "src", "mytools");
  await mkdir(join(root, ".kodel"), { recursive: true });
  await cp(FIXTURE, tools, { recursive: true });
});
afterEach(async () => {
  for (const d of [base, root]) await rm(d, { recursive: true, force: true });
});

const env = () => ({ ...process.env, KODEL_STATE_DIR: base });
const port = () =>
  nodeInstalled({
    base,
    env: env(),
    rootOf: async (id) => (id === "app" ? root : undefined),
    now: () => new Date("2026-12-19T10:00:00Z"),
  });
const device = { local: false, device: "d1" };

const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};

describe("y5r7 the installed plugins routes of the node", () => {
  test("y5r7_window_installs_trusts_and_turns_tools_on", async () => {
    const p = port();
    const installed = ok(await p.install({ folder: tools }, device)).plugin;
    expect(installed).toMatchObject({ plugin: "mytools", state: "untrusted", parts: ["tools"] });
    expect(ok(await p.list()).plugins.map((v) => v.plugin)).toEqual(["mytools"]);
    expect(await p.one("nope")).toMatchObject({ ok: false, status: 404 });

    // Turning it on before the trust, and a trust of what was not shown, are refused.
    const shown = installed.shown;
    if (shown === undefined) throw new Error("not read");
    expect(
      await p.enable("mytools", "app", { parts: ["tools"], shown_config: shown.config }, device),
    ).toMatchObject({ ok: false, status: 409 });
    expect(
      await p.trust("mytools", { shown: { ...shown, manifest: "1".repeat(64) } }, device),
    ).toMatchObject({ ok: false, status: 409 });

    const trusted = ok(await p.trust("mytools", { shown }, device)).plugin;
    expect(trusted.state).toBe("trusted");
    const record = JSON.parse(
      await readFile(join(base, "plugins", "installed", "mytools.json"), "utf8"),
    );
    expect(record.trust.via).toEqual({ kind: "device", device: "d1" });

    expect(
      await p.enable("mytools", "nope", { parts: ["tools"], shown_config: shown.config }, device),
    ).toMatchObject({ ok: false, code: "unknown_project" });
    expect(
      await p.enable("mytools", "app", { parts: ["tasks"], shown_config: shown.config }, device),
    ).toMatchObject({ ok: false, status: 400 });
    const on = ok(
      await p.enable(
        "mytools",
        "app",
        { parts: ["tools"], allow: ["add"], shown_config: shown.config },
        device,
      ),
    ).plugin;
    const here = on.projects.find((x) => Object.keys(x.parts).length > 0);
    expect(here?.parts.tools).toEqual({ on: true, allow: ["add"] });

    // The node's connectors list the record's tools as the plugin's, never to approve.
    const connectors = nodeConnectors({ base, env: env(), rootOf: async () => root });
    const listed = ok(await connectors.list()).connectors;
    expect(listed.find((c) => c.id === "mytools")).toMatchObject({ plugin: "mytools" });
    expect(
      await connectors.approve(
        "mytools",
        { config: "x", tools_hash: "y" },
        { local: true, device: "local" },
      ),
    ).toMatchObject({ ok: false });

    const off = ok(await p.disable("mytools", "app", ["tools"], device)).plugin;
    expect(
      off.projects.every((x) =>
        Object.values(x.parts).every((part) => part?.on === false && part.reason !== undefined),
      ),
    ).toBe(true);
    ok(await p.remove("mytools", device));
    expect(ok(await p.list()).plugins).toEqual([]);
    const audit = (await readFile(join(base, "plugins", "installed", "audit.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { action: string; by: string });
    expect(audit.map((l) => l.action)).toEqual(["install", "trust", "enable", "disable", "remove"]);
    expect(new Set(audit.map((l) => l.by))).toEqual(new Set(["device d1"]));
  });

  test("y5r7_window_actions_go_on_with_a_linked_project_folder", async () => {
    // As on a node that kept an older id of a project as a link to its folder: the plugin line of an older kodel is
    // moved once, and the window's actions, which move first, are not refused for a lock they took themselves.
    const folder = join(base, "projects", "shop");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "settings.yaml"),
      "version: 3\ntasks:\n  sources:\n    - kind: local\n    - kind: plugin:github\n      prefix: GH\n      from: builtin:github\n",
    );
    await symlink("shop", join(base, "projects", "shop-old"));
    const p = port();
    const installed = ok(await p.install({ folder: tools }, device)).plugin;
    const shown = installed.shown;
    if (shown === undefined) throw new Error("not read");
    expect(ok(await p.trust("mytools", { shown }, device)).plugin.state).toBe("trusted");
    const github = ok(await p.one("github")).plugin;
    expect(github.projects.map((x) => x.project)).toEqual(["projects/shop"]);
    expect(await readFile(join(folder, "settings.yaml"), "utf8")).toStartWith("version: 4\n");
  });
});

describe("y5r7 the Installed tab's groups", () => {
  const view = (plugin: string, from: string, ref?: string) =>
    ({
      plugin,
      from,
      ...(ref === undefined ? {} : { ref }),
      state: "trusted",
      parts: [],
      off: [],
      options: {},
      projects: [],
    }) as Parameters<typeof dressInstalled>[0];
  const entry = (id: string, repository: string, official: boolean) => ({
    id,
    repository,
    official,
    title: id,
    description: `${id} of the catalog`,
    icon: "a/icon.png",
    versions: [{ version: "1.0.0", published_at: "2026-12-01T00:00:00Z" }],
  });
  const index = {
    plugins: [
      entry("jira", "https://github.com/kodelai/kodel-jira", true),
      entry("linter", "https://github.com/someone/linter", false),
    ],
  } as unknown as Parameters<typeof dressInstalled>[1];

  test("y5r7_installed_groups_by_source", () => {
    expect(dressInstalled(view("github", "builtin:github"), index).group).toBe("kodel");
    const jira = dressInstalled(
      view(
        "jira",
        "git:https://github.com/kodelai/kodel-jira#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "catalog:kodel",
      ),
      index,
    );
    expect(jira.group).toBe("kodel");
    expect(jira.catalog?.versions).toEqual([
      { version: "1.0.0", published_at: "2026-12-01T00:00:00Z" },
    ]);
    expect(
      dressInstalled(
        view(
          "linter",
          "git:https://github.com/someone/linter#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "catalog:kodel",
        ),
        index,
      ).group,
    ).toBe("community");
    // The same id from elsewhere, or the catalog's repository without the mark: outside the catalog.
    const fork = dressInstalled(
      view(
        "jira",
        "git:https://github.com/acme/jira#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "catalog:kodel",
      ),
      index,
    );
    expect(fork.group).toBe("outside");
    expect(fork.catalog).toBeUndefined();
    expect(
      dressInstalled(
        view(
          "jira",
          "git:https://github.com/kodelai/kodel-jira#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "main",
        ),
        index,
      ).group,
    ).toBe("outside");
    expect(dressInstalled(view("mytools", "/src/mytools"), undefined).group).toBe("outside");
  });
});
