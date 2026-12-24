/**
 * What a sidecar stands on (docs/plans/browser_design.md, stage 1): its install, checked by sha256 and kept in the
 * state base; its area in the state base, closed to every agent's sandbox (a browser's profile and what a person typed
 * in it are never an agent's to read); a plugin that runs only beside the agent; and an answer's image given to the
 * agent as it is, never broken by redaction. The real-backend checks run where the disk sandbox works.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginSidecarDecl } from "@kodel-ai/pipeline-core/plugins";
import {
  buildDiskPolicy,
  DiskSandbox,
  detectDiskBackend,
  exceptBinary,
  imagesOf,
  inspectPlugin,
  installSidecar,
  isSidecarArea,
  sidecarInstallDir,
  sidecarInstallProblem,
  sidecarPlatform,
  sweepSidecarAreas,
  sweepSidecarInstallWork,
} from "../src";
import { noneSandbox } from "../src/sandbox";
import { NODE25 } from "./helpers/node25";

const top = realpathSync(mkdtempSync(join(tmpdir(), "sidecar-install-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const platform = sidecarPlatform();

function plugin(name: string, script: string) {
  const dir = join(top, name, "plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "install.mjs"), script);
  return { dir, base: join(top, name, "state") };
}

const WRITES = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.KODEL_INSTALL_DIR;
mkdirSync(join(dir, "bin"), { recursive: true });
writeFileSync(join(dir, "bin", "tool"), "the tool");
console.log("installed");
`;

const declOf = (outputs: { path: string; sha256: string }[], command = ["node", "install.mjs"]) =>
  ({
    entry: "sidecar.mjs",
    sandbox: { none: {}, disk: {} },
    install: { label: "Install it", command, network: [], outputs: { [platform]: outputs } },
  }) as PluginSidecarDecl;

describe.skipIf(NODE25 === undefined && process.env.KODEL_NODE === undefined)(
  "a sidecar's install",
  () => {
    test("sidecar_install_is_kept_only_when_every_output_has_its_sha256", async () => {
      const p = plugin("ok", WRITES);
      const decl = declOf([{ path: "bin/tool", sha256: sha("the tool") }]);
      expect(
        await sidecarInstallProblem({ base: p.base, plugin: "acme", code: "c1", decl }),
      ).toMatch(/not installed: the person installs it \(kodel plugin sidecar install acme\)/);
      const lines: string[] = [];
      const dir = await installSidecar({
        base: p.base,
        plugin: "acme",
        code: "c1",
        root: p.dir,
        decl,
        sandbox: noneSandbox,
        onLine: (l) => lines.push(l),
      });
      expect(dir).toBe(sidecarInstallDir(p.base, "acme", "c1"));
      expect(lines).toContain("installed");
      expect(
        await sidecarInstallProblem({ base: p.base, plugin: "acme", code: "c1", decl }),
      ).toBeUndefined();
      // Another version of the code needs its own install.
      expect(
        await sidecarInstallProblem({ base: p.base, plugin: "acme", code: "c2", decl }),
      ).toMatch(/not installed/);
      // A file changed since is a broken install.
      truncateSync(join(dir, "bin", "tool"), 2);
      expect(
        await sidecarInstallProblem({ base: p.base, plugin: "acme", code: "c1", decl }),
      ).toMatch(/broken/);
    });

    test("sidecar_install_that_leaves_another_file_is_refused_and_kept_nowhere", async () => {
      const p = plugin("bad", WRITES);
      const decl = declOf([{ path: "bin/tool", sha256: sha("another tool") }]);
      await expect(
        installSidecar({
          base: p.base,
          plugin: "acme",
          code: "c1",
          root: p.dir,
          decl,
          sandbox: noneSandbox,
        }),
      ).rejects.toThrow(/bin\/tool is not the file the plugin names/);
      expect(
        await sidecarInstallProblem({ base: p.base, plugin: "acme", code: "c1", decl }),
      ).toMatch(/not installed/);
    });

    test("sidecar_install_runs_only_a_script_of_the_plugin_and_checks_only_its_folder", async () => {
      const p = plugin("argv", WRITES);
      for (const command of [["sh", "-c", "true"], ["node"], ["/usr/bin/node", "install.mjs"]]) {
        await expect(
          installSidecar({
            base: p.base,
            plugin: "acme",
            code: "c1",
            root: p.dir,
            decl: declOf([], command),
            sandbox: noneSandbox,
          }),
        ).rejects.toThrow(/sidecar.install.command must be/);
      }
      await expect(
        installSidecar({
          base: p.base,
          plugin: "acme",
          code: "c1",
          root: p.dir,
          decl: declOf([], ["node", "../../outside.mjs"]),
          sandbox: noneSandbox,
        }),
      ).rejects.toThrow(/not inside the install folder/);
      await expect(
        installSidecar({
          base: p.base,
          plugin: "acme",
          code: "c1",
          root: p.dir,
          decl: declOf([{ path: "../../../etc/passwd", sha256: sha("x") }]),
          sandbox: noneSandbox,
        }),
      ).rejects.toThrow(/not inside the install folder/);
    });

    test("sidecar_only_plugin_needs_no_entry_but_its_sidecar_entry", async () => {
      const dir = join(top, "only", "plugin");
      mkdirSync(dir, { recursive: true });
      const manifest = {
        id: "only",
        version: "1.0.0",
        api: 1,
        permissions: { sidecar: true },
        tools: [
          {
            name: "look",
            description: "Looks.",
            runs_in: "sidecar",
            input: { type: "object", properties: {} },
          },
        ],
        sidecar: { entry: "sidecar.mjs", sandbox: { none: {} } },
      };
      writeFileSync(join(dir, "kodel-plugin.json"), JSON.stringify(manifest));
      await expect(inspectPlugin(dir, "only")).rejects.toThrow(
        /the sidecar's entry sidecar.mjs is not in the folder/,
      );
      writeFileSync(join(dir, "sidecar.mjs"), "export default { setup() {} };");
      expect((await inspectPlugin(dir, "only")).manifest.entry).toBeUndefined();
    });

    test("wsbr_the_installer_reaches_only_the_hosts_its_manifest_names", async () => {
      // It is told the proxy, and the proxy refuses a host the manifest does not name.
      const p = plugin(
        "net",
        `${WRITES}
import { request } from "node:http";
console.log("proxy " + (process.env.HTTPS_PROXY ? "set" : "unset"));
const u = new URL(process.env.HTTP_PROXY);
await new Promise((done) => {
  const r = request({ host: u.hostname, port: u.port, method: "CONNECT", path: "not-named.example:443" });
  r.on("connect", (res) => { console.log("connect " + res.statusCode); done(); });
  r.on("response", (res) => { console.log("connect " + res.statusCode); done(); });
  r.on("error", (e) => { console.log("connect error " + e.message); done(); });
  r.end();
});
`,
      );
      const decl = declOf([{ path: "bin/tool", sha256: sha("the tool") }]);
      const named = {
        ...decl,
        install: {
          ...(decl.install as NonNullable<typeof decl.install>),
          network: ["example.org"],
        },
      } as PluginSidecarDecl;
      const lines: string[] = [];
      await installSidecar({
        base: p.base,
        plugin: "acme",
        code: "c1",
        root: p.dir,
        decl: named,
        sandbox: noneSandbox,
        onLine: (l) => lines.push(l),
      });
      expect(lines).toContain("proxy set");
      expect(lines.some((l) => /^connect (403|407|502)/.test(l))).toBe(true);
      expect(lines.some((l) => l.startsWith("refused: not-named.example:443"))).toBe(true);
    });

    test("wsbr_what_a_cut_off_install_left_is_swept", () => {
      const root = join(top, "tmp-sweep");
      mkdirSync(root, { recursive: true });
      const dead = join(root, "kodel-sidecar-install-acme-dead");
      const live = join(root, "kodel-sidecar-install-acme-live");
      const fresh = join(root, "kodel-sidecar-install-acme-fresh");
      const other = join(root, "something-else");
      for (const d of [dead, live, fresh, other]) mkdirSync(d, { recursive: true });
      // A process that is gone: one that exited a moment ago.
      const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
      writeFileSync(join(dead, ".kodel-owner"), JSON.stringify({ pid: gone }));
      writeFileSync(join(live, ".kodel-owner"), JSON.stringify({ pid: process.pid }));
      expect(sweepSidecarInstallWork(root)).toEqual([dead]);
      expect(existsSync(dead)).toBe(false);
      // A running install's folder, one not marked yet and one not of an install stay.
      for (const d of [live, fresh, other]) expect(existsSync(d)).toBe(true);
    });
  },
);

describe("a sidecar's area and install in the disk sandbox: the policy", () => {
  const p = process.platform === "darwin" ? "darwin" : "linux";
  const state = join(top, "policy", "state");
  const home = join(top, "policy", "home");
  const area = join(state, "sidecars", "kodel-plugins", "browser-0123456789ab");
  const install = join(state, "plugins", "install", "browser", "abc-darwin-arm64");
  beforeAll(() => {
    mkdirSync(area, { recursive: true });
    mkdirSync(install, { recursive: true });
    mkdirSync(home, { recursive: true });
  });

  test("sidecar_area_is_the_one_folder_of_its_kind_in_the_state_base", () => {
    expect(isSidecarArea(state, area)).toBe(true);
    const policy = buildDiskPolicy({
      platform: p,
      stateBase: state,
      homeDir: home,
      area,
      installPaths: [install],
    });
    expect(policy.allowReadWrite).toContain(area);
    expect(policy.allowRead).toContain(install);
    expect(policy.allowReadWrite).not.toContain(install);
    expect(policy.denyRead).toContain(state);
    for (const bad of [
      join(state, "sidecars"),
      join(state, "sidecars", "kodel-plugins"),
      join(area, "code"),
      join(state, "sidecars", "kodel-plugins", "browser-short"),
      join(state, "sidecars", "other", "browser-0123456789ab"),
    ]) {
      expect(() =>
        buildDiskPolicy({ platform: p, stateBase: state, homeDir: home, area: bad }),
      ).toThrow(/overlaps the state base/);
    }
  });

  test("sidecar_install_read_is_only_an_install_folder", () => {
    const work = join(top, "policy", "work");
    mkdirSync(work, { recursive: true });
    for (const bad of [join(state, "secrets"), join(state, "plugins", "install"), state, home]) {
      expect(() =>
        buildDiskPolicy({
          platform: p,
          stateBase: state,
          homeDir: home,
          area: work,
          installPaths: [bad],
        }),
      ).toThrow(/not a sidecar's install folder/);
    }
  });
});

const backend = detectDiskBackend();
const real = test.skipIf(!backend.ok);
if (!backend.ok) console.log(`sidecar area sandbox skipped: ${backend.reason}`);

describe("a sidecar's area in the disk sandbox: on the real backend", () => {
  const state = join(top, "real", "state");
  const home = join(top, "real", "home");
  const work = join(top, "real", "work");
  const area = join(state, "sidecars", "kodel-plugins", "browser-0123456789ab");
  const install = join(state, "plugins", "install", "browser", "abc-x");
  beforeAll(() => {
    for (const d of [area, install, home, work]) mkdirSync(d, { recursive: true });
    writeFileSync(join(area, "cookies"), "PERSON_COOKIE");
    writeFileSync(join(install, "chromium"), "BINARY");
  });
  const run = (spawnArea: string, line: string, installs?: string[]) => {
    const sandbox = new DiskSandbox({ stateBase: state, homeDir: home, backend: backend as never });
    const w = sandbox.wrap({
      argv: ["/bin/sh", "-c", line],
      cwd: spawnArea,
      env: { PATH: "/usr/bin:/bin" },
      area: spawnArea,
      ...(installs === undefined ? {} : { installs }),
    });
    const r = spawnSync(w.argv[0] as string, w.argv.slice(1), {
      cwd: w.cwd,
      env: w.env,
      encoding: "utf8",
      timeout: 20_000,
    });
    return `${r.stdout ?? ""}${r.stderr ?? ""}`;
  };

  real("sidecar_area_is_never_read_by_an_agent", () => {
    // The agent works in its own working copy: the sidecar's area, in the state base, is closed to it.
    const out = run(
      work,
      `cat '${join(area, "cookies")}'; cat '${join(install, "chromium")}'; echo DONE`,
    );
    expect(out).toContain("DONE");
    expect(out).not.toContain("PERSON_COOKIE");
    expect(out).not.toContain("BINARY");
  });

  real("sidecar_reads_its_install_and_writes_only_its_area", () => {
    const out = run(
      area,
      `cat '${join(install, "chromium")}'; echo x > '${join(install, "planted")}' || echo REFUSED; echo ok > '${join(area, "made")}' && echo WROTE`,
      [install],
    );
    expect(out).toContain("BINARY");
    expect(out).toContain("REFUSED");
    expect(out).toContain("WROTE");
  });
});

test("binary_parts_of_an_answer_are_given_as_they_are", () => {
  const image = { type: "image", data: "AAAAc2VjcmV0bGlrZQ==", mimeType: "image/png" };
  const answer = { content: [{ type: "text", text: "c2VjcmV0bGlrZQ" }, image] };
  const out = exceptBinary(answer, (v) =>
    JSON.parse(JSON.stringify(v).replaceAll("c2VjcmV0bGlrZQ", "***")),
  );
  expect(out.content[0]).toEqual({ type: "text", text: "***" });
  expect(out.content[1]).toEqual(image);
  // Text under an image's name, or an image of no such type, is redacted like any text.
  for (const fake of [
    { type: "image", data: "secret-like plain text", mimeType: "image/png" },
    { type: "image", data: "AAAAsecret-like", mimeType: "text/plain" },
  ]) {
    const redacted = exceptBinary({ content: [fake] }, (v) =>
      JSON.parse(JSON.stringify(v).replaceAll("secret-like", "***")),
    );
    expect(JSON.stringify(redacted)).not.toContain("secret-like");
  }
});

test("browser_the_images_of_an_answer_are_found_for_the_step", () => {
  expect(
    imagesOf({
      content: [
        { type: "text", text: "x" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "image", data: 3, mimeType: "image/png" },
        { type: "image", data: "BBBB", mimeType: "image/jpeg" },
      ],
    }),
  ).toEqual([
    { mime: "image/png", data: "AAAA" },
    { mime: "image/jpeg", data: "BBBB" },
  ]);
  expect(imagesOf({})).toEqual([]);
  expect(imagesOf(undefined)).toEqual([]);
});

test("sidecar_areas_no_live_process_holds_are_swept", () => {
  const state = join(top, "sweep", "state");
  const areas = join(state, "sidecars", "kodel-plugins");
  const old = new Date(Date.now() - 10 * 60_000);
  const make = (name: string, pid: number) => {
    const dir = join(areas, name);
    mkdirSync(join(dir, ".holders"), { recursive: true });
    writeFileSync(join(dir, ".holders", String(pid)), "");
    writeFileSync(join(dir, "cookies"), "x");
    utimesSync(dir, old, old);
    return dir;
  };
  const dead = make("browser-aaaaaaaaaaaa", 2 ** 22 + 12345);
  const live = make("browser-bbbbbbbbbbbb", process.pid);
  expect(sweepSidecarAreas(state)).toBe(1);
  expect(existsSync(dead)).toBe(false);
  expect(existsSync(live)).toBe(true);
});
