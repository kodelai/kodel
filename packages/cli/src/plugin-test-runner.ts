/**
 * `kodel-plugin-test-runner`: the process `kodel plugin test` runs a plugin of api 2 in (section 14 of the plugin
 * guide). Kodel starts it on Node under `--permission` (it reads its own folder only, writes the plugin's scratch
 * folder, has no network, child process or worker), and it loads the plugin through `createTestHost` of
 * `@kodel-ai/plugin-api/testing`. The network and the working copy are Kodel's: each request and each action of
 * `ctx.run` goes to the parent over stdout, one JSON message per line, and comes back on stdin.
 *
 * It imports nothing but `node:` modules and uses only erasable TypeScript, so Node runs this file as it is in
 * development and the build bundles it as `dist/kodel-plugin-test-runner.js`. Replaced by the api 2 runtime when it
 * comes (part 3 of the plugin API).
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

type Json = Record<string, unknown>;

const out = process.stdout.write.bind(process.stdout);
const toErr = (...args: unknown[]): void => {
  process.stderr.write(
    `${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`,
  );
};
console.log = toErr;
console.info = toErr;
console.debug = toErr;
console.warn = toErr;
console.error = toErr;
(process.stdout as { write: unknown }).write = ((chunk: unknown, ...rest: unknown[]) =>
  process.stderr.write(chunk as string, ...(rest as []))) as unknown;

const send = (m: Json): void => {
  out(`${JSON.stringify(m)}\n`);
};

const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
let nextId = 1;
let jobLine: ((line: string) => void) | undefined;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (jobLine) {
    const take = jobLine;
    jobLine = undefined;
    take(line);
    return;
  }
  let m: Json;
  try {
    m = JSON.parse(line) as Json;
  } catch {
    return;
  }
  const p = pending.get(m.id as number);
  if (!p) return;
  pending.delete(m.id as number);
  if (m.error) p.reject(m.error);
  else p.resolve(m.result);
});

function ask(method: string, params: unknown): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

const b64 = (bytes: ArrayBuffer): string => Buffer.from(bytes).toString("base64");

interface Job {
  testing: string;
  entry: string;
  manifest: string;
  options?: Json;
  run?: Json & { repos?: unknown };
  storage: string;
  prefix?: string;
  auth?: Json;
  mode: Json & { kind: string };
}

async function main(): Promise<void> {
  const job = (await new Promise<Job>((resolve) => {
    jobLine = (line) => resolve(JSON.parse(line) as Job);
  })) as Job;
  type Testing = {
    createTestHost: (
      plugin: unknown,
      o: unknown,
    ) => Promise<Record<string, (...a: unknown[]) => unknown>>;
    asToolContent: (v: unknown) => unknown;
  };
  const testing = (await import(pathToFileURL(job.testing).href)) as Testing;
  const raise = (e: unknown): never => {
    const err = (e ?? {}) as { code?: string; message?: string; details?: unknown };
    throw Object.assign(new Error(err.message ?? String(e)), {
      name: "PluginError",
      code: err.code ?? "PLUGIN_FAILED",
      ...(err.details === undefined ? {} : { details: err.details }),
    });
  };
  const forward = (method: string) => (params: unknown) => ask(method, params).catch(raise);
  const runOps = {
    read: (path: string, o: Json) => forward("run.read")({ path, repo: o.repo }),
    files: (glob: string, o: Json) => forward("run.files")({ glob, repo: o.repo }),
    diff: (o: Json) => forward("run.diff")({ repo: o.repo }),
    exec: (argv: string[], o: Json) => forward("run.exec")({ argv, repo: o.repo, stdin: o.stdin }),
    write: (path: string, text: string, o: Json) =>
      forward("run.write")({ path, text, repo: o.repo }),
    apply: (patch: string, paths: string[], o: Json) =>
      forward("run.apply")({ patch, paths, repo: o.repo }),
    push: (o: Json) => forward("run.push")({ repo: o.repo }),
    head: (o: Json) => forward("run.head")({ repo: o.repo }),
    fetchBase: (o: Json) => forward("run.fetchBase")({ repo: o.repo }),
  };
  const loopback = (url: URL) =>
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  const mod = (await import(pathToFileURL(job.entry).href)) as { default?: unknown };
  const host = await testing.createTestHost(mod.default, {
    manifest: job.manifest,
    options: job.options ?? {},
    storageDir: job.storage,
    ...(job.prefix === undefined ? {} : { prefix: job.prefix }),
    ...(job.auth === undefined ? {} : { auth: job.auth }),
    ...(job.run === undefined ? {} : { run: { ...job.run, ops: runOps } }),
    allowRequest: loopback,
    onPermission: (d: unknown) => send({ trace: d }),
    onLog: (line: string) => send({ log: line }),
    async fetch(request: Request) {
      const body = request.body === null ? undefined : b64(await request.arrayBuffer());
      const r = (await ask("fetch", {
        url: request.url,
        method: request.method,
        headers: headerPairs(request.headers),
        ...(body === undefined ? {} : { body }),
      }).catch(raise)) as { status: number; headers: [string, string][]; body: string };
      return new Response(r.body === "" ? null : Buffer.from(r.body, "base64"), {
        status: r.status,
        headers: r.headers,
      });
    },
  });
  const call = (name: string, ...args: unknown[]) =>
    (host[name] as (...a: unknown[]) => unknown)(...args);
  const m = job.mode;
  let result: unknown;
  try {
    switch (m.kind) {
      case "tool":
        result = testing.asToolContent(await call("callTool", m.name, m.args ?? {}));
        break;
      case "tools": {
        const manifest = host.manifest as unknown as { tools?: Json[]; dynamic_tools?: boolean };
        result = {
          tools: manifest.tools ?? [],
          dynamic: manifest.dynamic_tools ? await call("dynamicTools") : undefined,
        };
        break;
      }
      case "check":
        result = await call("callCheck", m.name, m.params ?? {});
        break;
      case "step":
        result = await call("callStep", m.name, {
          ...(m.settings === undefined ? {} : { settings: m.settings }),
          ...(m.failures === undefined ? {} : { failures: m.failures }),
        });
        break;
      case "tasks": {
        const steps: Json[] = [];
        const tryOne = async (method: string, ...args: unknown[]) => {
          const started = Date.now();
          try {
            const value = await call("callTasks", method, ...args);
            steps.push({ method, ok: true, ms: Date.now() - started, value });
            return value;
          } catch (e) {
            const err = e as { code?: string; message?: string };
            steps.push({
              method,
              ok: false,
              ms: Date.now() - started,
              code: err.code,
              message: err.message,
            });
            return undefined;
          }
        };
        const tracker = (host.manifest as unknown as { tasks?: unknown }).tasks;
        if (tracker === undefined)
          throw Object.assign(new Error("the manifest declares no tasks"), {
            code: "PLUGIN_INVALID",
          });
        await tryOne("verify");
        await tryOne("schema", {});
        const listed = (await tryOne("list", { state: ["todo", "progress"], limit: 5 })) as
          | { tasks?: { key?: string }[] }
          | undefined;
        const key = listed?.tasks?.[0]?.key;
        if (key !== undefined) {
          await tryOne("get", key);
          await tryOne("resolveKey", key);
        }
        result = { steps };
        break;
      }
      default:
        throw new Error(`unknown mode ${m.kind}`);
    }
  } finally {
    (host.close as () => void)();
  }
  send({ done: { ok: true, result } });
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    const err = (e ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
    send({
      done: {
        ok: false,
        error: {
          code: typeof err.code === "string" ? err.code : "PLUGIN_FAILED",
          message: typeof err.message === "string" ? err.message : String(e),
          ...(err.details === undefined ? {} : { details: err.details }),
        },
      },
    });
    process.exit(1);
  },
);

function headerPairs(h: Headers): [string, string][] {
  const out: [string, string][] = [];
  h.forEach((value, name) => {
    out.push([name, value]);
  });
  return out;
}
