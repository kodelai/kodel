/**
 * `kodel plugin test` for a plugin (section 14 of the plugin guide): one tool, the list of tools, a check, the
 * hooks of a kind of step or the tracker's reads, without an agent and without installing anything.
 *
 * The folder is copied (without `node_modules` and `.git`) into a temporary area with the node's own copy of
 * `@kodel-ai/plugin-api`, and run by `kodel-plugin-test-runner` on Node under `--permission`: it reads the area, writes
 * a scratch folder and has no network, child process or worker. Its requests and the actions of `ctx.run` come here:
 *
 * - a request answers from `--mock-fetch` when one matches, goes to loopback as it is, and goes out only with
 *   `--allow-net` (after the plugin's `permissions.network` allowed it, as in the runtime);
 * - `ctx.run.*` act on a temporary copy of `--workdir`; a command runs only with `--allow-exec`; nothing is pushed.
 *
 * Nothing is trusted, installed or recorded. The plugin runtime of the node replaces the runner when it comes.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  MANIFEST_FILE,
  normalizePath,
  parseManifest,
  processEntry,
} from "@kodel-ai/pipeline-core/plugins";
import { realPath } from "../real-path";
import { BASE_ENV, findNode, MIN_NODE_TEST } from "./process";

/** What the test does. */
export type PluginTestMode =
  | { kind: "tool"; name: string; args?: Record<string, unknown> }
  | { kind: "tools" }
  | { kind: "check"; name: string; params?: Record<string, unknown> }
  | {
      kind: "step";
      name: string;
      settings?: Record<string, unknown>;
      failures?: { kind: string; reason: string; facts?: unknown }[];
    }
  | { kind: "tasks" };

/** One answer of `--mock-fetch`: the file's JSON is the body of every request, or `{ "responses": [...] }`. */
export interface MockFile {
  file: string;
  text: string;
}

interface MockRoute {
  file: string;
  method?: string;
  url?: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PluginTestInput {
  folder: string;
  mode: PluginTestMode;
  options?: Record<string, unknown>;
  mocks?: MockFile[];
  /** `fixtures/run.json`: the run of the call. */
  run?: Record<string, unknown>;
  /** The working copy of `ctx.run.*`: copied, never changed. */
  workdir?: string;
  allowNet?: boolean;
  allowExec?: boolean;
  /** The sign-ins for the test: `{ name: { token } }`. */
  auth?: Record<string, unknown>;
  prefix?: string;
  /** The variables Node and the runner are found by (`KODEL_NODE`, `KODEL_PLUGIN_TEST_RUNNER`, ...). */
  hostEnv?: Record<string, string | undefined>;
  /** Kills the test past this; 15 minutes when absent. */
  timeoutMs?: number;
}

export interface PluginTestEvent {
  kind: "fetch" | "permission" | "run" | "log";
  line: string;
}

export interface PluginTestResult {
  ok: boolean;
  plugin: string;
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
  /** In order: each request and where it went, each decision on a permission, each action on the copy, each log line. */
  events: PluginTestEvent[];
  ms: number;
}

// ----------------------------------------------------------------------------------- where things are

const here = dirname(fileURLToPath(import.meta.url));

/** The runner: beside the built `kodel.js`, or its source in this repository. */
export function defaultTestRunner(env: Record<string, string | undefined> = process.env): string {
  if (env.KODEL_PLUGIN_TEST_RUNNER) return env.KODEL_PLUGIN_TEST_RUNNER;
  const built = join(here, "kodel-plugin-test-runner.js");
  if (existsSync(built)) return built;
  return fileURLToPath(new URL("../../../cli/src/plugin-test-runner.ts", import.meta.url));
}

/**
 * The node's copy of `@kodel-ai/plugin-api`: the main entry and `/testing`, each one ESM file with nothing to import
 * but `node:` modules. Beside the built `kodel.js`; in development, built from the source with Bun into `into`.
 */
export async function pluginApiFiles(
  into: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ main: string; testing: string }> {
  const dir = env.KODEL_PLUGIN_API_DIR ?? here;
  const main = join(dir, "kodel-plugin-api.mjs");
  const testing = join(dir, "kodel-plugin-api-testing.mjs");
  if (existsSync(main) && existsSync(testing)) return { main, testing };
  const bun = (
    globalThis as { Bun?: { build(o: unknown): Promise<{ success: boolean; logs: unknown[] }> } }
  ).Bun;
  const src = fileURLToPath(new URL("../../../plugin-api/src/", import.meta.url));
  if (bun === undefined || !existsSync(src)) {
    throw new KodelError(
      "PLUGIN_FAILED",
      "kodel's copy of @kodel-ai/plugin-api is missing (kodel-plugin-api.mjs beside kodel.js): build kodel again",
    );
  }
  const built = await bun.build({
    entrypoints: [join(src, "index.ts"), join(src, "testing.ts")],
    outdir: into,
    target: "node",
    format: "esm",
    naming: "[name].mjs",
  });
  if (!built.success)
    throw new KodelError(
      "PLUGIN_FAILED",
      `@kodel-ai/plugin-api does not build: ${String(built.logs[0])}`,
    );
  return { main: join(into, "index.mjs"), testing: join(into, "testing.mjs") };
}

// ----------------------------------------------------------------------------------- mocks

function readMocks(files: MockFile[]): MockRoute[] {
  const routes: MockRoute[] = [];
  for (const f of files) {
    let json: unknown;
    try {
      json = JSON.parse(f.text);
    } catch {
      throw new KodelError("INVALID_ARGUMENTS", `--mock-fetch ${f.file} is not JSON`);
    }
    const list =
      json !== null &&
      typeof json === "object" &&
      Array.isArray((json as { responses?: unknown }).responses)
        ? ((json as { responses: unknown[] }).responses as Record<string, unknown>[])
        : undefined;
    if (list === undefined) {
      routes.push({
        file: f.file,
        status: 200,
        headers: { "content-type": "application/json" },
        body: f.text,
      });
      continue;
    }
    for (const r of list) {
      const body =
        r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
      routes.push({
        file: f.file,
        ...(typeof r.method === "string" ? { method: r.method.toUpperCase() } : {}),
        ...(typeof r.url === "string" ? { url: r.url } : {}),
        status: typeof r.status === "number" ? r.status : 200,
        headers: {
          ...(typeof r.body === "string" ? {} : { "content-type": "application/json" }),
          ...((r.headers as Record<string, string> | undefined) ?? {}),
        },
        body,
      });
    }
  }
  return routes;
}

/** A route's `url` matches the start of the request's url, or the whole of it with `*` for any text. */
const mockMatches = (r: MockRoute, method: string, url: string) => {
  if (r.method !== undefined && r.method !== method) return false;
  if (r.url === undefined) return true;
  if (!r.url.includes("*")) return url.startsWith(r.url);
  const re = new RegExp(
    `^${r.url
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return re.test(url);
};

// ----------------------------------------------------------------------------------- the copy

async function copyPlugin(from: string, to: string): Promise<void> {
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(from, rel), { withFileTypes: true })) {
      if (rel === "" && (e.name === ".git" || e.name === "node_modules")) continue;
      const r = rel === "" ? e.name : join(rel, e.name);
      const st = await lstat(join(from, r));
      if (st.isSymbolicLink())
        throw new KodelError("PLUGIN_INVALID", `${r}: a symbolic link is not allowed in a plugin`);
      if (st.isDirectory()) {
        await mkdir(join(to, r), { recursive: true });
        await walk(r);
      } else if (st.isFile()) {
        await mkdir(dirname(join(to, r)), { recursive: true });
        await writeFile(join(to, r), await readFile(join(from, r)));
      }
    }
  };
  await mkdir(to, { recursive: true });
  await walk("");
}

/** A path of the copy, refused if a part of it is a link: the plugin never leaves the copy. */
async function inCopy(work: string, path: string): Promise<string> {
  const n = normalizePath(path);
  if ("problem" in n)
    throw Object.assign(new Error(`${path}: ${n.problem}`), { code: "PLUGIN_PERMISSION_DENIED" });
  let at = work;
  for (const part of n.path.split("/")) {
    at = join(at, part);
    const st = await lstat(at).catch(() => undefined);
    if (st?.isSymbolicLink())
      throw Object.assign(new Error(`${path}: a symbolic link is never followed`), {
        code: "PLUGIN_PERMISSION_DENIED",
      });
  }
  return at;
}

const git = (cwd: string, args: string[], input?: string) =>
  spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 60_000,
  });

function walkFiles(dir: string, rel = ""): Promise<string[]> {
  return readdir(join(dir, rel), { withFileTypes: true }).then(async (entries) => {
    const out: string[] = [];
    for (const e of entries) {
      if (e.name === ".git") continue;
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) out.push(...(await walkFiles(dir, r)));
      else if (e.isFile()) out.push(r);
    }
    return out;
  });
}

// ----------------------------------------------------------------------------------- the test

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function runPluginTest(input: PluginTestInput): Promise<PluginTestResult> {
  const started = Date.now();
  const events: PluginTestEvent[] = [];
  const event = (kind: PluginTestEvent["kind"], line: string) => events.push({ kind, line });
  const manifestText = await readFile(join(input.folder, MANIFEST_FILE), "utf8").catch(() => {
    throw new KodelError("PLUGIN_INVALID", `${input.folder} has no ${MANIFEST_FILE}`);
  });
  const manifest = parseManifest(manifestText);
  const mocks = readMocks(input.mocks ?? []);
  const env = input.hostEnv ?? process.env;
  const area = await realPath(await mkdtemp(join(tmpdir(), `kodel-test-${manifest.id}-`)));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const root = join(area, "plugin");
    await copyPlugin(input.folder, root);
    const api = await pluginApiFiles(join(area, "build"), env);
    const pkg = join(area, "node_modules", "@kodel-ai", "plugin-api");
    await mkdir(pkg, { recursive: true });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "@kodel-ai/plugin-api",
        type: "module",
        exports: { ".": "./index.mjs", "./testing": "./testing.mjs" },
      }),
    );
    await writeFile(join(pkg, "index.mjs"), await readFile(api.main));
    await writeFile(join(pkg, "testing.mjs"), await readFile(api.testing));
    const runnerSrc = defaultTestRunner(env);
    const runner = join(area, "runner", runnerSrc.endsWith(".ts") ? "runner.mts" : "runner.mjs");
    await mkdir(dirname(runner), { recursive: true });
    await writeFile(runner, await readFile(runnerSrc));
    const storage = join(area, "storage");
    await mkdir(storage, { recursive: true, mode: 0o700 });

    // The working copy: outside what the runner may read; it reaches it only through the messages below.
    let work: string | undefined;
    if (input.workdir !== undefined) {
      work = join(area, "work");
      await cp(input.workdir, work, { recursive: true, verbatimSymlinks: true });
    }
    const runRepos = Array.isArray(input.run?.repos)
      ? (input.run.repos as { name?: string; base?: string; branch?: string }[])
      : [];
    const repoOf = (repo: unknown) => {
      if (repo !== undefined && repo !== (runRepos[0]?.name ?? repo))
        throw Object.assign(
          new Error(`plugin test has one working copy (--workdir); "${String(repo)}" is not it`),
          { code: "PLUGIN_PERMISSION_DENIED" },
        );
      if (work === undefined)
        throw Object.assign(new Error("no working copy in this test: give --workdir"), {
          code: "PLUGIN_NO_RUN",
        });
      return work;
    };
    const isGit = () => work !== undefined && existsSync(join(work, ".git"));

    const handlers: Record<string, (p: Record<string, unknown>) => Promise<unknown>> = {
      async fetch(p) {
        const url = String(p.url);
        const method = String(p.method ?? "GET");
        const route = mocks.find((r) => mockMatches(r, method, url));
        if (route !== undefined) {
          event("fetch", `fetch ${method} ${url}  -> mock ${route.file}`);
          return {
            status: route.status,
            headers: Object.entries(route.headers),
            body: Buffer.from(route.body).toString("base64"),
          };
        }
        const host = new URL(url).hostname;
        if (!LOOPBACK.has(host) && input.allowNet !== true) {
          event(
            "fetch",
            `fetch ${method} ${url}  -> refused: no --mock-fetch matches and --allow-net is not given`,
          );
          throw Object.assign(
            new Error(
              `plugin test sends no request out (${url}): give --mock-fetch, or --allow-net`,
            ),
            { code: "PLUGIN_NETWORK_DENIED" },
          );
        }
        const res = await fetch(url, {
          method,
          headers: p.headers as [string, string][],
          ...(typeof p.body === "string" ? { body: Buffer.from(p.body, "base64") } : {}),
          redirect: "manual",
        });
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > 10 * 1024 * 1024)
          throw Object.assign(new Error(`the answer of ${url} is over 10 MB`), {
            code: "PLUGIN_RESPONSE_TOO_LARGE",
          });
        event(
          "fetch",
          `fetch ${method} ${url}  -> ${res.status}${LOOPBACK.has(host) ? " (loopback)" : ""}`,
        );
        return {
          status: res.status,
          headers: headerPairs(res.headers),
          body: bytes.toString("base64"),
        };
      },
      async "run.read"(p) {
        const file = await inCopy(repoOf(p.repo), String(p.path));
        event("run", `read ${String(p.path)}`);
        return await readFile(file, "utf8").catch(() => {
          throw Object.assign(new Error(`${String(p.path)}: no such file in the run`), {
            code: "PLUGIN_FAILED",
          });
        });
      },
      async "run.files"(p) {
        const w = repoOf(p.repo);
        event("run", `files ${String(p.glob)}`);
        return (await walkFiles(w)).sort();
      },
      async "run.diff"(p) {
        const w = repoOf(p.repo);
        const base = runRepos[0]?.base;
        event("run", `diff${base ? ` against ${base}` : ""}`);
        if (!isGit()) return "";
        const r = git(w, base ? ["diff", base] : ["diff", "HEAD"]);
        if (r.status !== 0)
          throw Object.assign(new Error(`git diff: ${r.stderr.trim()}`), { code: "PLUGIN_FAILED" });
        return r.stdout;
      },
      async "run.exec"(p) {
        const w = repoOf(p.repo);
        const argv = (p.argv as string[]) ?? [];
        if (input.allowExec !== true) {
          event("run", `exec ${argv.join(" ")}  -> not run: give --allow-exec`);
          throw Object.assign(new Error("plugin test runs no command: give --allow-exec"), {
            code: "PLUGIN_PERMISSION_DENIED",
          });
        }
        event("run", `exec ${argv.join(" ")}`);
        const childEnv: Record<string, string> = {};
        for (const n of BASE_ENV) if (env[n] !== undefined) childEnv[n] = env[n] as string;
        const r = spawnSync(argv[0] as string, argv.slice(1), {
          cwd: w,
          env: childEnv,
          encoding: "utf8",
          input: typeof p.stdin === "string" ? p.stdin : "",
          timeout: 600_000,
          maxBuffer: 1024 * 1024,
          shell: false,
        });
        return {
          code: r.status ?? -1,
          stdout: r.stdout ?? "",
          stderr: r.stderr ?? r.error?.message ?? "",
        };
      },
      async "run.write"(p) {
        const file = await inCopy(repoOf(p.repo), String(p.path));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, String(p.text));
        event("run", `write ${String(p.path)} (in the temporary copy)`);
        return null;
      },
      async "run.apply"(p) {
        const w = repoOf(p.repo);
        if (!isGit())
          throw Object.assign(new Error("apply needs a git working copy (--workdir)"), {
            code: "PLUGIN_UNSUPPORTED",
          });
        const r = git(w, ["apply", "--whitespace=nowarn", "-"], String(p.patch));
        if (r.status !== 0)
          throw Object.assign(new Error(`the patch does not apply: ${r.stderr.trim()}`), {
            code: "PLUGIN_FAILED",
          });
        event("run", `apply ${(p.paths as string[]).join(", ")} (in the temporary copy)`);
        return null;
      },
      async "run.push"() {
        const branch = runRepos[0]?.branch ?? "kodel/test";
        event("run", `push ${branch}  -> not pushed: plugin test never pushes`);
        return { pushed: branch };
      },
      async "run.fetchBase"(p) {
        const w = repoOf(p.repo);
        const head = isGit() ? git(w, ["rev-parse", "HEAD"]).stdout.trim() : "";
        event("run", "fetchBase -> not fetched: plugin test never reaches the remote");
        return { branch: "main", tip: head, merged: true, behind: 0 };
      },
      async "run.head"(p) {
        const w = repoOf(p.repo);
        if (!isGit()) return { head: "", clean: true };
        const head = git(w, ["rev-parse", "HEAD"]).stdout.trim();
        const clean = git(w, ["status", "--porcelain"]).stdout.trim() === "";
        return { head, clean };
      },
    };

    const node = findNode(env as NodeJS.ProcessEnv, MIN_NODE_TEST);
    const childEnv: Record<string, string> = {};
    for (const n of BASE_ENV) if (env[n] !== undefined) childEnv[n] = env[n] as string;
    child = spawn(
      node.path,
      [
        "--permission",
        `--allow-fs-read=${area}`,
        `--allow-fs-write=${storage}`,
        "--disable-warning=ExperimentalWarning",
        runner,
      ],
      {
        cwd: root,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    const proc = child;
    const send = (m: unknown) => proc.stdin?.write(`${JSON.stringify(m)}\n`);
    proc.stdin?.on("error", () => {});
    createInterface({ input: proc.stderr as NodeJS.ReadableStream, crlfDelay: Infinity }).on(
      "line",
      (l) => event("log", l.slice(0, 4_000)),
    );
    const done = await new Promise<{
      ok: boolean;
      result?: unknown;
      error?: PluginTestResult["error"];
    }>((resolve) => {
      const timer = setTimeout(
        () => {
          proc.kill("SIGKILL");
          resolve({
            ok: false,
            error: { code: "PLUGIN_TIMEOUT", message: "the test did not end in time" },
          });
        },
        input.timeoutMs ?? 15 * 60_000,
      );
      proc.on("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({
          ok: false,
          error: {
            code: "PLUGIN_FAILED",
            message: `the plugin's process ended (${signal ?? `code ${code}`}) before it answered`,
          },
        });
      });
      createInterface({ input: proc.stdout as NodeJS.ReadableStream, crlfDelay: Infinity }).on(
        "line",
        (line) => {
          let m: Record<string, unknown>;
          try {
            m = JSON.parse(line) as Record<string, unknown>;
          } catch {
            event("log", `(not the protocol) ${line.slice(0, 4_000)}`);
            return;
          }
          if (m.done !== undefined) {
            clearTimeout(timer);
            resolve(m.done as { ok: boolean });
            return;
          }
          if (m.log !== undefined) return void event("log", String(m.log));
          if (m.trace !== undefined) {
            const d = m.trace as { allowed?: boolean; reason?: string; asked?: string };
            return void event(
              "permission",
              `${d.allowed ? "allowed" : "denied"}: ${d.reason ?? d.asked ?? ""}`,
            );
          }
          const handler = handlers[String(m.method)];
          if (handler === undefined)
            return void send({
              id: m.id,
              error: { code: "PLUGIN_UNSUPPORTED", message: `unknown ${String(m.method)}` },
            });
          handler((m.params ?? {}) as Record<string, unknown>).then(
            (result) => send({ id: m.id, result: result ?? null }),
            (e: { code?: string; message?: string }) =>
              send({
                id: m.id,
                error: { code: e.code ?? "PLUGIN_FAILED", message: e.message ?? String(e) },
              }),
          );
        },
      );
      send({
        testing: join(pkg, "testing.mjs"),
        entry: join(root, ...processEntry(manifest).split("/")),
        manifest: manifestText,
        options: input.options ?? {},
        storage,
        ...(input.run === undefined ? {} : { run: input.run }),
        ...(input.auth === undefined ? {} : { auth: input.auth }),
        ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
        mode: input.mode,
      });
    });
    return {
      ok: done.ok,
      plugin: manifest.id,
      ...(done.ok
        ? { result: done.result }
        : { error: done.error ?? { code: "PLUGIN_FAILED", message: "no answer" } }),
      events,
      ms: Date.now() - started,
    };
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await rm(area, { recursive: true, force: true });
  }
}

function headerPairs(h: Headers): [string, string][] {
  const out: [string, string][] = [];
  h.forEach((value, name) => {
    out.push([name, value]);
  });
  return out;
}
