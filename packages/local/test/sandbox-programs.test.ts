/**
 * F37: a program the person configured (the Node of the plugins, `KODEL_NODE`, a connector's command) that lives in a
 * folder the sandbox hides (~/.local, nvm, asdf on Linux; the home on macOS) is shown to the process read-only, a Node
 * with its install folder; a start that still cannot run it says which program and why instead of a bare exit code.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginProcess } from "../src/plugins/process";
import {
  configuredProgramPaths,
  DiskSandbox,
  detectDiskBackend,
  resolveProgram,
} from "../src/sandbox";
import { HOST_SCRIPT } from "./helpers/plugins";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const fixture = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "f37-programs-")));
  roots.push(root);
  const home = join(root, "home");
  const state = join(root, "state");
  const area = join(root, "area");
  for (const d of [home, state, area]) mkdirSync(d, { recursive: true });
  return { root, home, state, area };
};

/** A Node install as a tarball, nvm or asdf leaves it: `<prefix>/bin/node` beside `<prefix>/include/node`. */
const nodeInstall = (prefix: string, binary?: string): string => {
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(join(prefix, "include", "node"), { recursive: true });
  mkdirSync(join(prefix, "lib", "node_modules"), { recursive: true });
  // What a prefix such as ~/.local also holds, and must never be opened with the Node.
  mkdirSync(join(prefix, "share", "keyrings"), { recursive: true });
  mkdirSync(join(prefix, "etc"), { recursive: true });
  const node = join(prefix, "bin", "node");
  if (binary === undefined) writeFileSync(node, "#!/bin/sh\n");
  else copyFileSync(binary, node);
  chmodSync(node, 0o755);
  return node;
};

const fakeBwrap = { ok: true, kind: "bwrap", platform: "linux" } as const;

describe("F37 programs the person configured, in the policy", () => {
  test("f37_a_hidden_node_opens_its_install_folder_and_a_lone_program_only_itself", () => {
    const f = fixture();
    const node = nodeInstall(join(f.home, ".local", "node-v26.15.0-linux-x64"));
    const tool = join(f.home, ".local", "tools", "mcp-tool");
    mkdirSync(join(f.home, ".local", "tools"));
    writeFileSync(tool, "#!/bin/sh\n");
    const opened = configuredProgramPaths([node, tool, "/bin/sh", "relative/node"], {
      home: f.home,
      platform: "linux",
    });
    expect(opened).toEqual([
      node,
      join(f.home, ".local", "node-v26.15.0-linux-x64", "lib", "node_modules"),
      tool,
    ]);
  });

  test("f37_a_node_installed_with_prefix_dot_local_never_opens_dot_local", () => {
    const f = fixture();
    const node = nodeInstall(join(f.home, ".local"));
    expect(configuredProgramPaths([node], { home: f.home, platform: "linux" })).toEqual([
      node,
      join(f.home, ".local", "lib", "node_modules"),
    ]);
  });

  test("f37_a_link_opens_where_it_leads_and_a_shim_never_its_folder", () => {
    const f = fixture();
    const node = nodeInstall(join(f.home, ".nvm", "versions", "node", "v26.15.0"));
    mkdirSync(join(f.home, ".local", "bin"), { recursive: true });
    const link = join(f.home, ".local", "bin", "node");
    symlinkSync(node, link);
    // An asdf or Volta shim is a script named node with no include/node beside it: only the file.
    const shim = join(f.home, ".asdf", "shims", "node");
    mkdirSync(join(f.home, ".asdf", "shims"), { recursive: true });
    writeFileSync(shim, '#!/bin/sh\nexec asdf exec node "$@"\n');
    expect(configuredProgramPaths([link, shim], { home: f.home, platform: "linux" })).toEqual([
      node,
      join(f.home, ".nvm", "versions", "node", "v26.15.0", "lib", "node_modules"),
      shim,
    ]);
    // A Node right in the home (`~/bin/node`) never opens the home.
    const own = nodeInstall(f.home);
    expect(configuredProgramPaths([own], { home: f.home, platform: "linux" })).toEqual([
      own,
      join(f.home, "lib", "node_modules"),
    ]);
  });

  test("f37_a_program_the_sandbox_shows_anyway_opens_nothing", () => {
    const f = fixture();
    const node = nodeInstall(join(f.root, "opt-like"));
    // On macOS only the home is closed: a Node outside it is seen as it is.
    expect(configuredProgramPaths([node], { home: f.home, platform: "darwin" })).toEqual([]);
    expect(configuredProgramPaths(["/usr/bin/env"], { home: f.home, platform: "linux" })).toEqual(
      [],
    );
  });

  test("f37_a_bare_name_is_found_on_path", () => {
    const f = fixture();
    const node = nodeInstall(join(f.home, "n"));
    expect(resolveProgram("node", `/nonexistent:${join(f.home, "n", "bin")}`)).toBe(node);
    expect(resolveProgram(node, undefined)).toBe(node);
    expect(resolveProgram("node", "/nonexistent")).toBeUndefined();
    expect(resolveProgram("../node", join(f.home, "n", "bin"))).toBeUndefined();
  });

  test("f37_bwrap_mounts_the_install_and_starts_the_real_path", () => {
    const f = fixture();
    const prefix = join(f.home, ".local", "node-v26.15.0-linux-x64");
    const node = nodeInstall(prefix);
    mkdirSync(join(f.home, ".local", "bin"));
    const link = join(f.home, ".local", "bin", "node");
    symlinkSync(node, link);
    const sandbox = new DiskSandbox({
      stateBase: f.state,
      homeDir: f.home,
      backend: fakeBwrap,
      pathEnv: "/usr/bin:/bin",
      selfNode: "/usr/bin/env",
    });
    const spec = { argv: [link, "-e", "1"], cwd: f.area, env: {}, area: f.area };
    const without = sandbox.wrap(spec).argv;
    expect(without.join(" ")).not.toContain(prefix);
    expect(without.slice(without.indexOf("--"))).toContain(link);
    const withIt = sandbox.wrap({ ...spec, programs: [link] }).argv;
    for (const opened of [node, join(prefix, "lib", "node_modules")]) {
      const at = withIt.indexOf(opened);
      expect(withIt[at - 1]).toBe("--ro-bind-try");
      expect(withIt[at + 1]).toBe(opened);
    }
    expect(withIt).not.toContain(prefix);
    expect(withIt).not.toContain(join(prefix, "share"));
    // The link's folder stays hidden: the process is started by the real path.
    expect(withIt.slice(withIt.indexOf("--"))).toContain(node);
    expect(withIt.slice(withIt.indexOf("--"))).not.toContain(link);
    // A program not named in `programs` is never opened, whatever argv[0] says.
    const named = sandbox.wrap({ ...spec, programs: ["/usr/bin/env"] }).argv;
    expect(named.join(" ")).not.toContain(prefix);
    // A bare name that `programs` resolves is started where the sandbox shows it.
    const bare = sandbox.wrap({ ...spec, argv: ["node", "-e", "1"], programs: [link] }).argv;
    expect(bare.slice(bare.indexOf("--"))).toContain(node);
  });

  test("f37_a_multi_call_shim_keeps_the_name_it_is_started_under", () => {
    const f = fixture();
    // Volta and mise: `node` is a link to one binary that picks its tool by argv[0].
    const shimBin = join(f.home, ".volta", "bin");
    mkdirSync(shimBin, { recursive: true });
    const shim = join(shimBin, "volta-shim");
    writeFileSync(shim, "#!/bin/sh\n");
    chmodSync(shim, 0o755);
    const link = join(shimBin, "node");
    symlinkSync(shim, link);
    const sandbox = new DiskSandbox({
      stateBase: f.state,
      homeDir: f.home,
      backend: fakeBwrap,
      pathEnv: "/usr/bin:/bin",
      selfNode: "/usr/bin/env",
    });
    const argv = sandbox.wrap({
      argv: [link, "-e", "1"],
      cwd: f.area,
      env: {},
      area: f.area,
      programs: [link],
    }).argv;
    expect(argv.slice(argv.indexOf("--"))).toContain(link);
    expect(argv.slice(argv.indexOf("--"))).not.toContain(shim);
  });
});

describe("F37 a plugin's Node in a hidden folder, in the real sandbox", () => {
  const disk = detectDiskBackend();
  const required = process.env.KODEL_REQUIRE_SANDBOX === "1";
  if (!disk.ok && required) throw new Error(`KODEL_REQUIRE_SANDBOX=1: ${disk.reason}`);
  const real = disk.ok ? test : test.skip;
  if (!disk.ok) console.log(`f37 sandbox tests skipped: ${disk.reason}`);

  real("f37_a_node_installed_in_the_home_runs_only_when_named", () => {
    if (!disk.ok) return;
    const f = fixture();
    // Any binary will do for the check of what the sandbox shows: this test's own runtime, copied into a folder of the
    // home, where a Node of nvm or of ~/.local lives (closed on macOS and on Linux alike).
    const node = nodeInstall(join(f.home, ".local", "node-test"), process.execPath);
    const sandbox = new DiskSandbox({ stateBase: f.state, homeDir: f.home, backend: disk });
    const run = (programs?: string[]) => {
      const w = sandbox.wrap({
        argv: [node, "-e", "console.log('f37 ok')"],
        cwd: f.area,
        env: { PATH: "/usr/bin:/bin" },
        area: f.area,
        ...(programs === undefined ? {} : { programs }),
      });
      return spawnSync(w.argv[0] as string, w.argv.slice(1), {
        cwd: w.cwd,
        env: w.env,
        encoding: "utf8",
        timeout: 30_000,
      });
    };
    // bubblewrap mounts no file of the home at all: `/usr/bin/env` finds nothing and exits 127 (Seatbelt lets a file of
    // a closed folder be executed, and closes only what it reads).
    if (disk.kind === "bwrap") expect(run().status).toBe(127);
    const shown = run([node]);
    expect(shown.stderr).toBe("");
    expect(shown.stdout.trim()).toBe("f37 ok");
  });
});

describe("F37 a plugin process the sandbox cannot start", () => {
  test("f37_exit_127_before_initialize_names_the_program", async () => {
    const f = fixture();
    mkdirSync(join(f.area, "plugin"));
    mkdirSync(join(f.area, "storage"));
    writeFileSync(join(f.area, "plugin", "plugin.mjs"), "export default { setup() {} };");
    const missing = join(f.home, ".local", "node-v26", "bin", "node");
    const p = new PluginProcess({
      plugin: "f37",
      node: { path: missing, version: "v26.15.0" },
      hostScript: HOST_SCRIPT,
      root: join(f.area, "plugin"),
      entry: join(f.area, "plugin", "plugin.mjs"),
      storageDir: join(f.area, "storage"),
      env: {},
      options: {},
      surfaces: ["tools"],
      noPermission: true,
      startTimeoutMs: 10_000,
      // What `/usr/bin/env` does in bwrap when it cannot find the program: exit 127.
      wrap: (spawn) => {
        expect(spawn.programs).toEqual([missing]);
        // The argv keeps the Node as it was named: the docker sandbox finds its own in the image.
        expect(spawn.argv[0]).toBe(missing);
        return { argv: ["/bin/sh", "-c", "exit 127"], cwd: spawn.cwd, env: spawn.env };
      },
    });
    let message = "";
    try {
      await p.start();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`to run "${missing}"`);
    expect(message).toContain("exited with code 127");
    expect(message).toContain("KODEL_NODE");
  });
});
