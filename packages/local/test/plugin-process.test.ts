import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { PluginProcess, pluginArea } from "../src/plugins/process";
import { noneSandbox } from "../src/sandbox";
import { describe25 } from "./helpers/node25";
import { HOST_SCRIPT, trackerSource, writeMemoryTracker, writePlugin } from "./helpers/plugins";

const dirs: string[] = [];
const procs: PluginProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-plugin-"));
  dirs.push(d);
  return d;
};

function start(root: string, extra: Partial<ConstructorParameters<typeof PluginProcess>[0]> = {}) {
  const storage = join(root, "..", "storage");
  mkdirSync(storage, { recursive: true });
  const logs: string[] = [];
  const p = new PluginProcess({
    plugin: "t",
    hostScript: HOST_SCRIPT,
    root,
    entry: join(root, "plugin.mjs"),
    storageDir: storage,
    options: {},
    surfaces: ["tasks"],
    project: { id: "p", repos: [] },
    sandbox: noneSandbox,
    onLog: (l) => logs.push(l),
    ...extra,
  });
  procs.push(p);
  return { p, logs };
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe25("plugin process", () => {
  test("pc62_tracker_answers_through_the_process_under_permission", async () => {
    const root = await writeMemoryTracker(join(tmp(), "mem"));
    const { p } = start(root);
    await p.start();
    expect(p.provides.tasks).toContain("list");
    const created = (await p.call(
      "tasks.create",
      { args: [{ title: "hello" }] },
      { timeoutMs: 5_000 },
    )) as {
      key: string;
    };
    const got = (await p.call("tasks.get", { args: [created.key] }, { timeoutMs: 5_000 })) as {
      task: { title: string };
    };
    expect(got.task.title).toBe("hello");
  });

  test("pc62_stdout_noise_kills_plugin_not_server", async () => {
    const root = writePlugin(
      join(tmp(), "noisy"),
      "noisy",
      trackerSource(
        `process.stdout.write("hi\\n"); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p, logs } = start(root);
    await p.start();
    // process.stdout of the plugin is sent to stderr by the host shim, so the call still answers.
    const r = (await p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 })) as {
      tasks: unknown[];
    };
    expect(r.tasks).toEqual([]);
    expect(logs).toContain("hi");
  });

  test("pc62_console_log_goes_to_the_plugin_log", async () => {
    const root = writePlugin(
      join(tmp(), "logs"),
      "logs",
      trackerSource(
        `console.log("listing", 3); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p, logs } = start(root);
    await p.start();
    await p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 });
    expect(logs).toContain("listing 3");
  });

  test("pc62_crashing_plugin_fails_its_calls_only", async () => {
    const root = writePlugin(join(tmp(), "crash"), "crash", trackerSource("process.exit(3);"));
    const { p } = start(root);
    await p.start();
    const e = await failure(p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 }));
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("code 3");
  });

  test("pc62_plugin_error_code_kept_or_mapped", async () => {
    const root = writePlugin(
      join(tmp(), "err"),
      "err",
      trackerSource(`if (f.status === "auth") throw Object.assign(new Error("bad token"), { code: "TASK_AUTH_FAILED" });
        throw Object.assign(new Error("boom"), { code: "STATE_LOCKED" });`),
    );
    const { p } = start(root);
    await p.start();
    const auth = await failure(
      p.call("tasks.list", { args: [{ status: "auth" }] }, { timeoutMs: 5_000 }),
    );
    // The process passes the plugin's code on; the surface maps it (`surfaceError` of the tracker).
    expect(auth.code).toBe("TASK_AUTH_FAILED");
    expect(auth.message).toBe("bad token");
    const other = await failure(p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 }));
    expect(other.code).toBe("STATE_LOCKED");
  });

  test("pc62_handler_without_declaration_refused", async () => {
    const root = writePlugin(
      join(tmp(), "half"),
      "half",
      `export default { setup(host) { host.tasks.provide({ list: async () => ({ tasks: [] }) }); } };`,
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("does not provide");
  });

  test("pc62_plugin_that_does_not_start_is_ended", async () => {
    const root = writePlugin(
      join(tmp(), "refuses"),
      "refuses",
      `export default { setup() { throw new Error("no start"); } };`,
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.message).toContain("no start");
    expect(p.alive).toBe(false);
    const { child } = p as unknown as {
      child: { exitCode: number | null; signalCode: string | null };
    };
    // The process is gone, not left waiting on its input for a caller that has no handle on it.
    for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(child.signalCode ?? child.exitCode).not.toBeNull();
  });

  test("pc62_class_tracker_and_source_prefix", async () => {
    const root = writePlugin(
      join(tmp(), "cls"),
      "cls",
      `class Tracker {
  constructor() { this.client = { secret: 1 }; }
  async resolveKey(i, ctx) { return \`\${ctx.prefix}-\${i}\`; }
  async schema() { return { statuses: [], fields: [] }; }
  async create() { return undefined; }
  async get() { return undefined; }
  async list() { return { tasks: [], truncated: false, problems: [] }; }
  async update() { return undefined; }
}
export default { setup(host) { host.tasks.provide(new Tracker()); } };`,
    );
    const { p } = start(root, { prefix: "GH" });
    await p.start();
    expect(p.provides.tasks).toContain("resolveKey");
    expect(await p.call("tasks.resolveKey", { args: ["12"] }, { timeoutMs: 5_000 })).toBe("GH-12");
  });

  test("pc62_misspelt_tracker_method_refused", async () => {
    const root = writePlugin(
      join(tmp(), "typo"),
      "typo",
      trackerSource("return { tasks: [] };").replace(
        "list: async",
        "lsit: async () => [], list: async",
      ),
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("tasks.lsit");
  });

  test("pc62_plugin_cannot_read_outside_its_folder", async () => {
    const base = tmp();
    const root = writePlugin(
      join(base, "reader"),
      "reader",
      trackerSource(
        `const fs = await import("node:fs"); return { tasks: [], truncated: false, problems: [{ message: fs.readFileSync(${JSON.stringify(join(base, "secret.txt"))}, "utf8") }] };`,
      ),
    );
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(base, "secret.txt"), "s3cret");
    const { p } = start(root);
    await p.start();
    const e = await failure(p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 }));
    expect(e.message).toContain("Access to this API has been restricted");
  });

  test("pc62_plugin_gets_only_declared_variables", async () => {
    process.env.PC62_OTHER = "leak";
    const root = writePlugin(
      join(tmp(), "env"),
      "env",
      trackerSource(
        `return { tasks: [], truncated: false, problems: [{ message: String(process.env.MEM_TOKEN) + "/" + String(process.env.PC62_OTHER) }] };`,
      ),
    );
    process.env.MEM_TOKEN = "good";
    const { p } = start(root);
    await p.start();
    const r = (await p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 })) as {
      problems: { message: string }[];
    };
    // A plugin gets no variable of the node's: its secrets are options.
    expect(r.problems[0]?.message).toBe("undefined/undefined");
    delete process.env.PC62_OTHER;
    delete process.env.MEM_TOKEN;
  });

  test("pc62_cancel_reaches_the_plugin", async () => {
    const root = writePlugin(
      join(tmp(), "cancel"),
      "cancel",
      trackerSource(
        `await new Promise((r) => o.signal.addEventListener("abort", r)); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p } = start(root);
    await p.start();
    const c = new AbortController();
    const work = p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000, signal: c.signal });
    c.abort();
    const e = await failure(work);
    expect(e.message).toContain("cancelled");
    expect(p.alive).toBe(true);
  });
});

describe25("plugin process: what a plugin writes cannot fill the node", () => {
  test("papi3_a_line_without_end_is_cut_by_the_node", async () => {
    const root = writePlugin(
      join(tmp(), "long"),
      "long",
      trackerSource(
        `process.stdout.write("x".repeat(5 * 1024 * 1024)); process.stdout.write("\\n"); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p, logs } = start(root);
    await p.start();
    // its stdout goes to the log, cut to the log's line
    const r = (await p.call("tasks.list", { args: [{}] }, { timeoutMs: 10_000 })) as {
      tasks: unknown[];
    };
    expect(r.tasks).toEqual([]);
    expect(logs.some((l) => l.length === 4_000)).toBe(true);
    expect(logs.every((l) => l.length <= 4_000)).toBe(true);
  });

  test("papi3_a_protocol_line_past_the_limit_ends_the_plugin", async () => {
    const root = writePlugin(
      join(tmp(), "flood"),
      "flood",
      trackerSource(
        `const fs = await import("node:fs"); const chunk = Buffer.alloc(64 * 1024, 120); let sent = 0; while (sent < 5 * 1024 * 1024) { try { sent += fs.writeSync(1, chunk); } catch { await new Promise((r) => setTimeout(r, 1)); } } return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p } = start(root);
    await p.start();
    const e = await failure(p.call("tasks.list", { args: [{}] }, { timeoutMs: 10_000 }));
    expect(e.message).toContain("longer than the protocol allows");
  });

  test("papi3_a_call_cancelled_before_it_goes_out_never_reaches_the_plugin", async () => {
    const root = await writeMemoryTracker(join(tmp(), "mem"));
    const { p } = start(root);
    await p.start();
    const c = new AbortController();
    c.abort();
    const e = await failure(
      p.call(
        "tasks.create",
        { args: [{ title: "never" }] },
        { timeoutMs: 5_000, signal: c.signal },
      ),
    );
    expect(e.message).toContain("cancelled");
    const r = (await p.call("tasks.list", { args: [{}] }, { timeoutMs: 5_000 })) as {
      tasks: unknown[];
    };
    expect(r.tasks).toEqual([]);
    expect(p.alive).toBe(true);
  });
});

describe("the area of a process in the sandbox", () => {
  test("papi3_processes_of_one_plugin_and_project_keep_their_own_code_and_share_the_storage", async () => {
    const base = tmp();
    const code = join(base, "src");
    mkdirSync(code);
    writeFileSync(join(code, "plugin.mjs"), "export default {};");
    const hostScript = join(base, "host.js");
    writeFileSync(hostScript, "// host");
    const released: string[] = [];
    const sandbox = { release: async (area: string) => void released.push(area) } as never;
    const a = await pluginArea({ plugin: "w", project: "p", root: code, hostScript, base });
    const b = await pluginArea({ plugin: "w", project: "p", root: code, hostScript, base });
    expect(a.area).toBe(b.area);
    expect(a.storageDir).toBe(b.storageDir);
    expect(a.root).not.toBe(b.root);
    expect(existsSync(join(b.root, "plugin.mjs"))).toBe(true);
    // the old process ends while the new one runs: its own copy goes, the area and the new copy stay
    await a.release(sandbox);
    expect(existsSync(a.root)).toBe(false);
    expect(existsSync(join(b.root, "plugin.mjs"))).toBe(true);
    expect(released).toEqual([]);
    await b.release(sandbox);
    expect(released).toEqual([b.area]);
    // a folder of another's, or open to others, is not used
    chmodSync(join(base, "kodel-plugins"), 0o777);
    await expect(
      pluginArea({ plugin: "w", project: "p", root: code, hostScript, base }),
    ).rejects.toThrow("closed to others");
  });
});

describe25("a one-shot command", () => {
  test("pc62_stop_keeps_the_caller_alive_until_the_plugin_ends", async () => {
    const root = await writeMemoryTracker(join(tmp(), "stop"));
    const storage = join(root, "..", "storage");
    mkdirSync(storage, { recursive: true });
    const script = join(root, "..", "run.ts");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      script,
      `import { PluginProcess } from ${JSON.stringify(join(import.meta.dir, "../src/plugins/process.ts"))};
import { noneSandbox } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/index.ts"))};
const p = new PluginProcess({ plugin: "t", hostScript: ${JSON.stringify(HOST_SCRIPT)}, root: ${JSON.stringify(root)}, entry: ${JSON.stringify(join(root, "plugin.mjs"))}, storageDir: ${JSON.stringify(storage)}, options: {}, surfaces: ["tasks"], project: { id: "p", repos: [] }, sandbox: noneSandbox });
await p.start();
await p.call("tasks.list", { args: [{ state: ["todo"], limit: 1 }] }, { timeoutMs: 5000 });
await p.stop();
console.log("stopped");
`,
    );
    const out = Bun.spawnSync([process.execPath, script], {
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    expect(out.stdout.toString()).toContain("stopped");
    expect(out.exitCode).toBe(0);
  });
});
