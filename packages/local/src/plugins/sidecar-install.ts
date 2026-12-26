/**
 * The install of a plugin's sidecar (`sidecar.install` in the manifest): what the sidecar needs on the node's machine
 * in the `none` and `disk` sandboxes (a browser), installed by the person (`kodel plugin sidecar install <id>`), never
 * by an agent and never at a call.
 *
 * - It goes to `<state base>/plugins/install/<plugin>/<code>-<platform>`: one install per version of the plugin's code
 *   and platform, in the state base, which no agent's sandbox opens; the sidecar's own sandbox opens it read only.
 * - The installer runs in the node's sandbox, in a fresh folder of its own under the temporary folder, with a copy of
 *   the plugin's files; what it leaves is moved into place only when every file of `outputs` for this platform is
 *   there with its sha256. A marker (`installed.json`) says so; a sidecar runs only with it.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import type { PluginSidecarDecl } from "@kodel-ai/pipeline-core/plugins";
import { killTree } from "../command";
import { dockerClientEnv } from "../sandbox/docker";
import { startEgressProxy } from "./egress-proxy";
import { findNode } from "./process";

/** This machine's platform as `sidecar.install.outputs` names it. */
export const sidecarPlatform = (): string => `${process.platform}-${process.arch}`;

/** The install folder of a plugin's code on this platform. */
export const sidecarInstallDir = (
  base: string,
  plugin: string,
  code: string,
  platform: string = sidecarPlatform(),
): string => join(base, "plugins", "install", plugin, `${code.slice(0, 16)}-${platform}`);

const MARKER = "installed.json";
const MARKER_V = 1;
/** How long an installer may run. */
export const SIDECAR_INSTALL_TIMEOUT_MS = 20 * 60_000;

interface Marker {
  v: number;
  plugin: string;
  code: string;
  platform: string;
  outputs: { path: string; sha256: string; size: number }[];
  at: string;
}

const outputsOf = (decl: PluginSidecarDecl, platform: string) => decl.install?.outputs[platform];

/** Why a plugin's sidecar cannot run here for lack of its install; undefined when it has one (or needs none). */
export async function sidecarInstallProblem(input: {
  base: string;
  plugin: string;
  code: string;
  decl: PluginSidecarDecl;
  platform?: string;
}): Promise<string | undefined> {
  const platform = input.platform ?? sidecarPlatform();
  if (input.decl.install === undefined) return undefined;
  const outputs = outputsOf(input.decl, platform);
  if (outputs === undefined) return `it has no install for this platform (${platform})`;
  const dir = sidecarInstallDir(input.base, input.plugin, input.code, platform);
  let marker: Marker;
  try {
    marker = JSON.parse(await readFile(join(dir, MARKER), "utf8")) as Marker;
  } catch {
    return `it is not installed: the person installs it (kodel plugin sidecar install ${input.plugin})`;
  }
  if (marker.v !== MARKER_V || marker.code !== input.code || marker.platform !== platform) {
    return `its install is of another version: the person installs it again (kodel plugin sidecar install ${input.plugin})`;
  }
  // The files were hashed when installed; a file whose size changed since is a broken install.
  for (const want of outputs) {
    const kept = marker.outputs.find((o) => o.path === want.path && o.sha256 === want.sha256);
    const st = await lstat(join(dir, want.path)).catch(() => undefined);
    if (kept === undefined || st === undefined || !st.isFile() || st.size !== kept.size) {
      return `its install is broken (${want.path}): the person installs it again (kodel plugin sidecar install ${input.plugin})`;
    }
  }
  return undefined;
}

const sha256Of = (path: string): Promise<string> =>
  new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", fail)
      .on("end", () => done(hash.digest("hex")));
  });

/** A path of `outputs`, inside the folder: never `..`, never absolute. */
function inside(dir: string, path: string): string {
  const full = resolve(dir, path);
  const rel = relative(dir, full);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `sidecar.install.outputs: ${path} is not inside the install folder`,
    );
  }
  return full;
}

/** Each file of `outputs` with its size, or the first that is missing or differs. */
async function checkOutputs(
  dir: string,
  outputs: { path: string; sha256: string }[],
): Promise<{ ok: true; files: Marker["outputs"] } | { ok: false; problem: string }> {
  const files: Marker["outputs"] = [];
  for (const want of outputs) {
    const full = inside(dir, want.path);
    const st = await lstat(full).catch(() => undefined);
    if (st === undefined || !st.isFile())
      return { ok: false, problem: `${want.path} is not there` };
    const got = await sha256Of(full);
    if (got !== want.sha256) {
      return {
        ok: false,
        problem: `${want.path} is not the file the plugin names (sha256 ${got})`,
      };
    }
    files.push({ path: want.path, sha256: want.sha256, size: st.size });
  }
  return { ok: true, files };
}

export interface SidecarInstallInput {
  base: string;
  plugin: string;
  /** The hash of the plugin's code: the install is of it. */
  code: string;
  /** The plugin's files (its verified copy): the installer reads a copy of them. */
  root: string;
  decl: PluginSidecarDecl;
  /** The node's sandbox the installer runs in. */
  sandbox: ProcessSandbox;
  env?: NodeJS.ProcessEnv;
  /** Each line the installer prints. */
  onLine?: (line: string) => void;
  timeoutMs?: number;
  platform?: string;
  /** The person cancels it (the window's Cancel): the installer is stopped and nothing is kept. */
  signal?: AbortSignal;
}

/** The temporary folders of installs: `kodel-sidecar-install-<plugin>-…` under the temporary folder. */
const WORK_PREFIX = "kodel-sidecar-install-";
/** In each, who made it: an install whose process is gone left it behind. */
const OWNER = ".kodel-owner";
/** The folders of the installs this process runs: removed as it exits, whatever stops it. */
const working = new Set<string>();
let exitHooked = false;
function holdWork(dir: string): void {
  working.add(dir);
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => {
    for (const d of working) rmSync(d, { recursive: true, force: true });
  });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Removes what installs that were cut off left (a node killed mid-download): a folder of ours whose process is gone.
 * Exported for the tests.
 */
export function sweepSidecarInstallWork(root: string = realpathSync(tmpdir())): string[] {
  const gone: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return gone;
  }
  for (const name of names) {
    if (!name.startsWith(WORK_PREFIX)) continue;
    const dir = join(root, name);
    if (working.has(dir)) continue;
    let pid: number | undefined;
    try {
      pid = Number(JSON.parse(readFileSync(join(dir, OWNER), "utf8")).pid);
    } catch {
      pid = undefined;
    }
    // A folder without its owner is one being made this moment, or not ours to judge: left as it is.
    if (pid === undefined || !Number.isInteger(pid) || alive(pid)) continue;
    rmSync(dir, { recursive: true, force: true });
    gone.push(dir);
  }
  return gone;
}

/** Install a plugin's sidecar for this platform. Returns the install folder; throws with what went wrong. */
export async function installSidecar(input: SidecarInstallInput): Promise<string> {
  const platform = input.platform ?? sidecarPlatform();
  const install = input.decl.install;
  if (install === undefined) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `plugin "${input.plugin}" has nothing to install (sidecar.install)`,
    );
  }
  const outputs = outputsOf(input.decl, platform);
  if (outputs === undefined) {
    throw new KodelError(
      "PLUGIN_UNSUPPORTED",
      `plugin "${input.plugin}" has no install for this platform (${platform})`,
    );
  }
  const cancelled = () => input.signal?.aborted === true;
  const [program, ...args] = install.command;
  // The installer is a script of the plugin run by the Node of the plugins: never a program a plugin names.
  if (program !== "node" || args[0] === undefined) {
    throw new KodelError(
      "PLUGIN_INVALID",
      'sidecar.install.command must be ["node", "<script of the plugin>", ...]',
    );
  }
  const env = input.env ?? process.env;
  const node = findNode(env);
  // A folder made for this install alone (0700, ours): never one another user of the machine could have made first.
  sweepSidecarInstallWork();
  const work = await mkdtemp(join(realpathSync(tmpdir()), `${WORK_PREFIX}${input.plugin}-`));
  holdWork(work);
  await writeFile(join(work, OWNER), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  const area = join(work, "install");
  const pluginCopy = join(work, "install", ".kodel-plugin");
  // Its way out: an egress proxy that lets it reach only the hosts the manifest names (`sidecar.install.network`),
  // never an internal address, as a sidecar's; npm, Playwright and Node's own fetch go through it.
  const proxy = await startEgressProxy({
    rules: install.network,
    loopback: false,
    onRefused: (r) => input.onLine?.(`refused: ${r.host}:${r.port} (${r.reason})`),
  });
  try {
    await mkdir(area, { recursive: true, mode: 0o700 });
    await cp(input.root, pluginCopy, { recursive: true, verbatimSymlinks: true });
    inside(pluginCopy, args[0]);
    const base = {
      PATH: env.PATH ?? "/usr/bin:/bin",
      ...(env.LANG === undefined ? {} : { LANG: env.LANG }),
      KODEL_INSTALL_DIR: area,
      KODEL_PLUGIN_DIR: pluginCopy,
      HTTPS_PROXY: proxy.url,
      HTTP_PROXY: proxy.url,
      https_proxy: proxy.url,
      http_proxy: proxy.url,
      npm_config_proxy: proxy.url,
      npm_config_https_proxy: proxy.url,
      NODE_USE_ENV_PROXY: "1",
    };
    const started = input.sandbox.wrap({
      argv: [node.path, join(pluginCopy, args[0]), ...args.slice(1)],
      cwd: area,
      env: { HOME: area, TMPDIR: join(area, ".tmp"), ...base },
      area,
      programs: [node.path],
    });
    await mkdir(join(area, ".tmp"), { recursive: true });
    const result = await run(
      started,
      input.timeoutMs ?? SIDECAR_INSTALL_TIMEOUT_MS,
      input.onLine,
      input.signal,
    );
    if (cancelled()) {
      throw new KodelError(
        "PLUGIN_CANCELLED",
        `the install of plugin "${input.plugin}" was cancelled`,
      );
    }
    if (result.exit !== 0) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `the installer of plugin "${input.plugin}" ${result.timedOut ? "ran out of time" : `exited with code ${result.exit}`}`,
        undefined,
        { plugin: input.plugin },
      );
    }
    await rm(pluginCopy, { recursive: true, force: true });
    await rm(join(area, ".tmp"), { recursive: true, force: true });
    const checked = await checkOutputs(area, outputs);
    // a Cancel while it was checked still keeps nothing
    if (cancelled()) {
      throw new KodelError(
        "PLUGIN_CANCELLED",
        `the install of plugin "${input.plugin}" was cancelled`,
      );
    }
    if (!checked.ok) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `the install of plugin "${input.plugin}": ${checked.problem}`,
        undefined,
        {
          plugin: input.plugin,
        },
      );
    }
    // Into place: the old install of this version goes, the new one comes, then it is checked where it lies.
    const dir = sidecarInstallDir(input.base, input.plugin, input.code, platform);
    await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
    const old = `${dir}.old-${randomUUID()}`;
    await rename(dir, old).catch(() => undefined);
    try {
      await rename(area, dir);
    } catch {
      await cp(area, dir, { recursive: true, verbatimSymlinks: true });
    }
    await rm(old, { recursive: true, force: true });
    const placed = await checkOutputs(dir, outputs);
    if (!placed.ok) {
      await rm(dir, { recursive: true, force: true });
      throw new KodelError(
        "PLUGIN_FAILED",
        `the install of plugin "${input.plugin}": ${placed.problem}`,
      );
    }
    const marker: Marker = {
      v: MARKER_V,
      plugin: input.plugin,
      code: input.code,
      platform,
      outputs: placed.files,
      at: new Date().toISOString(),
    };
    await writeFile(join(dir, MARKER), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
    return dir;
  } finally {
    await proxy.close().catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
    working.delete(work);
  }
}

/** The installer, its output line by line; past its deadline its process group is killed. */
function run(
  started: { argv: string[]; cwd: string; env: Record<string, string> },
  timeoutMs: number,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ exit: number; timedOut: boolean }> {
  return new Promise((done) => {
    if (signal?.aborted === true) {
      done({ exit: 130, timedOut: false });
      return;
    }
    const child = spawn(started.argv[0] as string, started.argv.slice(1), {
      cwd: started.cwd,
      env: started.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const stop = () => killTree(child);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", stop));
    let carry = "";
    const take = (chunk: Buffer) => {
      const text = carry + chunk.toString("utf8");
      const lines = text.split(/\r?\n|\r/);
      carry = lines.pop() ?? "";
      for (const line of lines) if (line !== "") onLine?.(line.slice(0, 4000));
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", () => {
      clearTimeout(timer);
      done({ exit: 127, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (carry !== "") onLine?.(carry.slice(0, 4000));
      done({ exit: code ?? (signal === null ? 1 : 128), timedOut });
    });
  });
}

/** Where a sidecar's image keeps what `sidecar.install` would make on a machine (`place.installDir` in docker). */
export const SIDECAR_IMAGE_INSTALL = "/opt/kodel-sidecar";

/**
 * Why a sidecar's image cannot run in the docker sandbox, or `undefined`: the node has it (pulled by the person, `kodel
 * plugin sidecar install <id>`), by the digest the manifest pins. Nothing is pulled here.
 */
export async function sidecarImageProblem(
  plugin: string,
  image: string,
  docker = "docker",
): Promise<string | undefined> {
  if (image === "") return "its manifest names no image for the docker sandbox";
  // Asked without holding the server's loop: a slow daemon must not stop its calls and frames.
  const status = await new Promise<number | null>((done) => {
    const child = spawn(docker, ["image", "inspect", "--format", "{{.Id}}", image], {
      env: dockerClientEnv(process.env),
      stdio: "ignore",
    });
    const timer = setTimeout(() => child.kill(), 15_000);
    child.on("error", () => done(null));
    child.on("exit", (code) => {
      clearTimeout(timer);
      done(code);
    });
  });
  if (status === 0) return undefined;
  return `its image is not on this node: the person pulls it (kodel plugin sidecar install ${plugin})`;
}

/** The person's install of a sidecar in the docker sandbox: the image by its digest, pulled; its lines told as they come. */
export async function pullSidecarImage(
  image: string,
  onLine: (line: string) => void,
  docker = "docker",
  signal?: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(docker, ["pull", image], {
      env: dockerClientEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      ...(signal === undefined ? {} : { signal }),
    });
    const lines = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/))
        if (line.trim() !== "") onLine(line);
    };
    child.stdout?.on("data", lines);
    child.stderr?.on("data", lines);
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`docker pull ${image} ended with code ${code}`)),
    );
  });
}
