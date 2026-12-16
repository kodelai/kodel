/**
 * The commands of a plugin's author (plugin api 2, section 14 of the plugin guide): `kodel plugin new`, `types`,
 * `permissions`, `test` and `dev <folder>`. They read a plugin folder and run it only in a test process of their own;
 * none trusts, installs or records anything, so they are the agent's as much as the person's.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  installedPluginManifest,
  type PluginTestMode,
  type PluginTestResult,
  pluginTypesText,
  runPluginTest,
  TYPES_FILE,
  tryPluginTool,
  writeAuthorPlugin,
  writeToolsPlugin,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  checkPermission,
  MANIFEST_FILE,
  type PermissionRequest,
  parseManifest,
} from "@kodel-ai/pipeline-core/plugins";
import type { Command } from "commander";
import type { PluginContext } from "./plugin-commands";

const collect = (value: string, previous: string[] = []) => [...previous, value];

type OptionsOf = (
  pairs: string[] | undefined,
  fail: (m: string) => never,
) => Record<string, unknown> | undefined;

export function registerAuthorCommands(
  plugin: Command,
  ctx: PluginContext,
  optionsOf: OptionsOf,
): void {
  const here = (p: string) => resolve(ctx.cwd ?? process.cwd(), p);
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof KodelError) ctx.fail(e.message);
      throw e;
    }
  };
  const json = (flag: string, text: string | undefined): Record<string, unknown> | undefined => {
    if (text === undefined) return undefined;
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      ctx.fail(`${flag} takes a JSON object`);
    }
    if (v === null || typeof v !== "object" || Array.isArray(v))
      ctx.fail(`${flag} takes a JSON object`);
    return v as Record<string, unknown>;
  };
  const jsonFile = async (flag: string, file: string | undefined) => {
    if (file === undefined) return undefined;
    const text = await readFile(here(file), "utf8").catch(() =>
      ctx.fail(`${flag}: cannot read ${file}`),
    );
    return json(`${flag} ${file}`, text);
  };

  // ------------------------------------------------------------------------------------------ new

  plugin
    .command("new <id>")
    .description(
      "Write a new plugin to start from (api 2: a tool, a host it may reach, a secret token, types, a test) into ./<id>, or --dir; it runs and trusts nothing",
    )
    .option("--tools", "a plugin of tools an agent may call (the kind this command writes)")
    .option("--dir <folder>", "where to write it (a folder that does not exist or is empty)")
    .option("--description <text>", "one line on what its tools are for")
    .option("--tool <name>", "the name of its first tool", "hello")
    .option(
      "--api <n>",
      "1: the plugin of tools of plugin api 1, in .kodel/plugins/<id> (what the node runs before api 2)",
      "2",
    )
    .action(
      async (
        id: string,
        opts: { tools?: boolean; dir?: string; description?: string; tool: string; api: string },
      ) => {
        if (opts.tools !== true)
          ctx.fail("give --tools: a plugin of tools is the kind this command writes");
        if (opts.api === "1") {
          const dir =
            opts.dir === undefined
              ? join(await ctx.root(), ".kodel", "plugins", id)
              : here(opts.dir);
          const files = await guard(() => writeToolsPlugin(dir, id, opts.description));
          ctx.out(
            `wrote ${files.join(", ")} in ${dir}\ntry it: kodel plugin test ${dir} --tool hello --args '{"name":"Ann"}'\nturn it on (the person): kodel connector add ${id} --plugin ${dir}, then approve and grant it\n`,
          );
          return;
        }
        if (opts.api !== "2") ctx.fail(`--api is 1 or 2, not ${opts.api}`);
        const dir = here(opts.dir ?? id);
        const files = await guard(() =>
          writeAuthorPlugin(dir, id, {
            tool: opts.tool,
            ...(opts.description === undefined ? {} : { description: opts.description }),
          }),
        );
        ctx.out(
          [
            `wrote ${files.join(", ")} in ${dir}`,
            `try it:  kodel plugin test ${dir} --tool ${opts.tool} --args '{"name":"Ann"}' --option token=test-123 --mock-fetch ${join(dir, "fixtures", `${opts.tool}.json`)}`,
            `types:   kodel plugin types ${dir}   (again after each change of kodel-plugin.json)`,
            "unit tests: npm install, then npm test (types and createTestHost of @kodel-ai/plugin-api)",
            "",
          ].join("\n"),
        );
      },
    );

  // ------------------------------------------------------------------------------------------ types

  plugin
    .command("types [folder]")
    .description(
      "Write kodel-plugin.d.ts from the manifest: KodelPlugin<typeof manifest> then types the handlers by name, input and options",
    )
    .action(async (folder: string | undefined) => {
      const dir = here(folder ?? ".");
      const text = await readFile(join(dir, MANIFEST_FILE), "utf8").catch(() =>
        ctx.fail(`${dir} has no ${MANIFEST_FILE}`),
      );
      const types = await guard(async () => pluginTypesText(text));
      const m = parseManifest(text);
      await writeFile(join(dir, TYPES_FILE), types);
      const list = (what: string, names: string[] | undefined) =>
        names && names.length > 0 ? [`${what}: ${names.join(", ")}`] : [];
      const parts = [
        ...list(
          "tools",
          m.tools?.map((t) => t.name),
        ),
        ...list(
          "checks",
          m.checks?.map((c) => c.name),
        ),
        ...list(
          "steps",
          m.steps?.map((s) => s.name),
        ),
        ...list("options", Object.keys(m.options?.properties ?? {})),
      ];
      ctx.out(
        `wrote ${join(dir, TYPES_FILE)}${parts.length > 0 ? ` (${parts.join("; ")})` : ""}\n`,
      );
    });

  // ------------------------------------------------------------------------------------------ permissions

  plugin
    .command("permissions [folder]")
    .description(
      "Whether an action fits a plugin's permissions, by the code the node runs: by the manifest in the folder, or --plugin <id> of this project",
    )
    .option("--network <url>", "a request to this url (repeat for more)", collect)
    .option("--read <path>", "reading a file of the run's working copy (repeat)", collect)
    .option("--write <path>", "writing a file of the run's working copy (repeat)", collect)
    .option(
      "--exec <command>",
      "a command, split as a shell splits words, without a shell (repeat)",
      collect,
    )
    .option("--push", "pushing the run's branch")
    .option("--plugin <id>", "the plugin of this project instead of a folder")
    .option(
      "--option <name=value>",
      "an option a { option } entry of network reads (repeat)",
      collect,
    )
    .option("--json", "the decisions as JSON")
    .action(
      async (
        folder: string | undefined,
        opts: {
          network?: string[];
          read?: string[];
          write?: string[];
          exec?: string[];
          push?: boolean;
          plugin?: string;
          option?: string[];
          json?: boolean;
        },
      ) => {
        const asked: PermissionRequest[] = [
          ...(opts.network ?? []).map((network) => ({ network })),
          ...(opts.read ?? []).map((read) => ({ read })),
          ...(opts.write ?? []).map((write) => ({ write })),
          ...(opts.exec ?? []).map((exec) => ({ exec })),
          ...(opts.push ? [{ push: true as const }] : []),
        ];
        if (asked.length === 0)
          ctx.fail("name an action: --network, --read, --write, --exec or --push");
        let manifestText: string;
        let options: Record<string, unknown> = {};
        if (opts.plugin !== undefined) {
          if (folder !== undefined) ctx.fail("give a folder or --plugin, not both");
          const id = opts.plugin;
          const got = await guard(async () =>
            installedPluginManifest(await ctx.root(), id, ctx.environment),
          );
          manifestText = got.manifestText;
          options = got.options;
        } else {
          const dir = here(folder ?? ".");
          manifestText = await readFile(join(dir, MANIFEST_FILE), "utf8").catch(() =>
            ctx.fail(`${dir} has no ${MANIFEST_FILE}`),
          );
        }
        const m = await guard(async () => parseManifest(manifestText));
        if (m.api < 2) ctx.fail(`plugin "${m.id}" is api ${m.api}: permissions are a key of api 2`);
        Object.assign(options, optionsOf(opts.option, ctx.fail) ?? {});
        const decisions = asked.flatMap(
          (r) => checkPermission(m.permissions, r, { options }).decisions,
        );
        if (opts.json) ctx.out(`${JSON.stringify({ plugin: m.id, decisions }, null, 2)}\n`);
        else
          for (const d of decisions) ctx.out(`${d.allowed ? "allowed" : "denied"}: ${d.reason}\n`);
        const denied = decisions.filter((d) => !d.allowed).length;
        if (denied > 0) ctx.fail(`${denied} of ${decisions.length} not allowed`);
      },
    );

  // ------------------------------------------------------------------------------------------ test

  plugin
    .command("test <folder>")
    .description(
      "Try one thing of a plugin folder without an agent and without installing it: a tool, the list of tools, a check, the hooks of a step, the tracker. No network but --mock-fetch and loopback, no command, unless --allow-net, --allow-exec",
    )
    .option("--tool <name>", "call this tool")
    .option("--args <json>", "the tool's arguments, as a JSON object", "{}")
    .option("--tools", "list the tools the plugin gives (dynamic ones too)")
    .option("--check <name>", "run this check")
    .option("--params <json>", "the check's params, as a JSON object")
    .option("--step <name>", "call the hooks of this kind of step")
    .option("--settings <json>", "the step's settings, as a JSON object")
    .option("--failures <json>", "the failed checks onFail gets, as a JSON list")
    .option("--tasks", "the tracker's reads: verify, schema, list, get, resolveKey")
    .option("--prefix <PREFIX>", "the tracker's key prefix (ABC of ABC-12)", "TEST")
    .option("--ui <view>", "open a view in a browser with the run's data")
    .option("--run <file>", "the run of the call (fixtures/run.json)")
    .option("--workdir <folder>", "the run's working copy for ctx.run: a temporary copy is used")
    .option("--option <name=value>", "an option of the plugin, secrets too (repeat)", collect)
    .option("--options <file>", "the options as a JSON file")
    .option("--mock-fetch <file>", "answers of requests from a JSON file (repeat)", collect)
    .option(
      "--allow-net",
      "let requests no mock answers go out (the manifest's network still applies)",
    )
    .option("--allow-exec", "let ctx.run.exec run commands in the temporary copy")
    .option("--trace-permissions", "print each decision on a permission")
    .option(
      "--env-file <file>",
      "api 1 only: NAME=value lines for the variables its manifest declares (test values)",
    )
    .option("--json", "print the answer as JSON")
    .action(async (folder: string, opts: TestOptions) => {
      const dir = here(folder);
      const text = await readFile(join(dir, MANIFEST_FILE), "utf8").catch(() =>
        ctx.fail(`${dir} has no ${MANIFEST_FILE}`),
      );
      const m = await guard(async () => parseManifest(text));
      if (m.api < 2) return await testApi1(ctx, dir, opts, optionsOf);
      const modes = [opts.tool, opts.tools, opts.check, opts.step, opts.tasks, opts.ui].filter(
        (x) => x !== undefined,
      );
      if (modes.length !== 1)
        ctx.fail("give one of --tool, --tools, --check, --step, --tasks or --ui");
      if (opts.ui !== undefined)
        ctx.fail(
          "--ui is not there yet: the views of a plugin come with the plugin UI of api 2 (part 10 of the plugin API)",
        );
      const options = {
        ...((await jsonFile("--options", opts.options)) ?? {}),
        ...(optionsOf(opts.option, ctx.fail) ?? {}),
      };
      const run = await jsonFile("--run", opts.run);
      let mode: PluginTestMode;
      if (opts.tool !== undefined)
        mode = { kind: "tool", name: opts.tool, args: json("--args", opts.args) ?? {} };
      else if (opts.tools) mode = { kind: "tools" };
      else if (opts.check !== undefined)
        mode = { kind: "check", name: opts.check, params: json("--params", opts.params) ?? {} };
      else if (opts.step !== undefined) {
        let failures: unknown;
        if (opts.failures !== undefined) {
          try {
            failures = JSON.parse(opts.failures);
          } catch {
            ctx.fail("--failures takes a JSON list");
          }
          if (!Array.isArray(failures)) ctx.fail("--failures takes a JSON list");
        }
        const settings =
          json("--settings", opts.settings) ??
          (run?.step as { settings?: Record<string, unknown> } | undefined)?.settings;
        mode = {
          kind: "step",
          name: opts.step,
          ...(settings === undefined ? {} : { settings }),
          ...(failures === undefined ? {} : { failures: failures as never }),
        };
      } else mode = { kind: "tasks" };
      const mocks = await Promise.all(
        (opts.mockFetch ?? []).map(async (file) => ({
          file,
          text: await readFile(here(file), "utf8").catch(() =>
            ctx.fail(`--mock-fetch: cannot read ${file}`),
          ),
        })),
      );
      // A check and a step work inside a run; with --workdir and no --run file, a run is made up for them.
      const effectiveRun =
        run ??
        (opts.workdir !== undefined || mode.kind === "check" || mode.kind === "step"
          ? {}
          : undefined);
      const r = await guard(() =>
        runPluginTest({
          folder: dir,
          mode,
          options,
          mocks,
          ...(effectiveRun === undefined ? {} : { run: effectiveRun }),
          ...(opts.workdir === undefined ? {} : { workdir: here(opts.workdir) }),
          allowNet: opts.allowNet === true,
          allowExec: opts.allowExec === true,
          prefix: opts.prefix,
          hostEnv: ctx.environment,
        }),
      );
      if (opts.json) ctx.out(`${JSON.stringify(r, null, 2)}\n`);
      else ctx.out(testText(r, mode, opts.tracePermissions === true));
      if (!r.ok) ctx.fail(`${r.error?.code}: ${r.error?.message}`);
      const res = r.result as { isError?: boolean; passed?: boolean; ok?: boolean } | undefined;
      if (mode.kind === "tool" && res?.isError === true)
        ctx.fail("the tool answered with an error");
      if (mode.kind === "step" && res?.ok === false) ctx.fail("Kodel would not start the step");
    });
}

interface TestOptions {
  tool?: string;
  args: string;
  tools?: boolean;
  check?: string;
  params?: string;
  step?: string;
  settings?: string;
  failures?: string;
  tasks?: boolean;
  prefix: string;
  ui?: string;
  run?: string;
  workdir?: string;
  option?: string[];
  options?: string;
  mockFetch?: string[];
  allowNet?: boolean;
  allowExec?: boolean;
  tracePermissions?: boolean;
  envFile?: string;
  json?: boolean;
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/** What `kodel plugin test` prints: the answer first, then where each request went (and each decision, asked). */
export function testText(r: PluginTestResult, mode: PluginTestMode, trace: boolean): string {
  const lines: string[] = [];
  const name = "name" in mode ? `${r.plugin}.${mode.name}` : r.plugin;
  const ms = `${r.ms} ms`;
  if (!r.ok) {
    lines.push(`${mode.kind} ${name}  failed  ${ms}`, `${r.error?.code}: ${r.error?.message}`);
    const issues = (r.error?.details as { issues?: string[] } | undefined)?.issues;
    if (issues) for (const i of issues) lines.push(`  - ${i}`);
  } else if (mode.kind === "tool") {
    const res = r.result as { content: { type?: string; text?: string }[]; isError?: boolean };
    lines.push(`tool ${name}  ${res.isError ? "error" : "ok"}  ${ms}`);
    for (const c of res.content) {
      if (c.type !== "text") {
        lines.push(pretty(c));
        continue;
      }
      try {
        lines.push(pretty(JSON.parse(c.text ?? "")));
      } catch {
        lines.push(c.text ?? "");
      }
    }
  } else if (mode.kind === "tools") {
    const res = r.result as {
      tools: { name: string; description: string; read_only?: boolean; explicit?: boolean }[];
      dynamic?: {
        tools: { name: string; given?: string; description: string }[];
        refused: { name: string; reason: string }[];
      };
    };
    lines.push(`tools of ${r.plugin}  ${ms}`);
    for (const t of res.tools)
      lines.push(
        `  ${r.plugin}.${t.name}${t.read_only ? "  read_only" : ""}${t.explicit ? "  explicit" : ""}  ${t.description}`,
      );
    if (res.dynamic) {
      for (const t of res.dynamic.tools)
        lines.push(
          `  ${r.plugin}.${t.name}  dynamic${t.given ? ` (given as ${t.given})` : ""}  ${t.description}`,
        );
      for (const t of res.dynamic.refused) lines.push(`  refused: ${t.name}: ${t.reason}`);
    }
    if (res.tools.length === 0 && (res.dynamic?.tools.length ?? 0) === 0)
      lines.push("  (no tools)");
  } else if (mode.kind === "check") {
    const c = r.result as {
      passed: boolean;
      reason?: string;
      facts?: unknown;
      details?: unknown;
      retry_after_s?: number;
      ignored: string[];
      problems: string[];
    };
    lines.push(`check ${name}  ${c.passed ? "passed" : "not passed"}  ${ms}`);
    if (c.reason !== undefined) lines.push(`reason: ${c.reason}`);
    if (c.retry_after_s !== undefined)
      lines.push(`ask again in ${c.retry_after_s} s (the round is not spent)`);
    if (c.facts !== undefined) lines.push(`facts: ${pretty(c.facts)}`);
    if (c.details !== undefined) lines.push(`details (for the person): ${pretty(c.details)}`);
    if (c.ignored.length > 0)
      lines.push(`passed over (Kodel does not read): ${c.ignored.join(", ")}`);
    for (const p of c.problems) lines.push(`problem: ${p}`);
  } else if (mode.kind === "step") {
    const s = r.result as {
      ok: boolean;
      problems: string[];
      prompt?: string;
      checks?: unknown[];
      onFail?: string;
    };
    lines.push(
      `step ${name}  ${s.ok ? "ok" : "refused: Kodel would not start the attempt"}  ${ms}`,
    );
    lines.push(`prompt: ${s.prompt ?? "(the pipeline author's)"}`);
    lines.push(`checks: ${s.checks === undefined ? "(the pipeline author's)" : pretty(s.checks)}`);
    if (s.onFail !== undefined) lines.push(`onFail: ${s.onFail}`);
    for (const p of s.problems) lines.push(`problem: ${p}`);
  } else if (mode.kind === "tasks") {
    const t = r.result as {
      steps: {
        method: string;
        ok: boolean;
        ms: number;
        value?: unknown;
        code?: string;
        message?: string;
      }[];
    };
    lines.push(`tracker ${r.plugin}  ${ms}`);
    for (const s of t.steps) {
      if (!s.ok && s.message?.includes("has no method")) {
        lines.push(`  ${s.method}  not provided`);
        continue;
      }
      lines.push(`  ${s.method}  ${s.ok ? "ok" : `failed: ${s.code}: ${s.message}`}  ${s.ms} ms`);
      if (s.ok && s.value !== undefined) lines.push(`    ${JSON.stringify(s.value).slice(0, 300)}`);
    }
  }
  for (const e of r.events) {
    if (e.kind === "fetch" || e.kind === "run") lines.push(e.line);
    else if (e.kind === "permission" && trace) lines.push(`permission ${e.line}`);
    else if (e.kind === "log") lines.push(`log  ${e.line}`);
  }
  return `${lines.join("\n")}\n`;
}

/** `kodel plugin test` of a plugin of api 1: one tool, the variables from this environment or `--env-file`. */
async function testApi1(
  ctx: PluginContext,
  folder: string,
  opts: TestOptions,
  optionsOf: OptionsOf,
): Promise<void> {
  if (opts.tool === undefined)
    ctx.fail("a plugin of api 1 is tried one tool at a time: give --tool");
  let args: unknown;
  try {
    args = JSON.parse(opts.args);
  } catch {
    ctx.fail("--args takes a JSON object");
  }
  if (args === null || typeof args !== "object" || Array.isArray(args))
    ctx.fail("--args takes a JSON object");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.environment)) if (v !== undefined) env[k] = v;
  if (opts.envFile !== undefined) {
    for (const line of (await readFile(opts.envFile, "utf8")).split("\n")) {
      const at = line.indexOf("=");
      if (at > 0 && !line.trimStart().startsWith("#"))
        env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  const options = optionsOf(opts.option, ctx.fail);
  let tried: Awaited<ReturnType<typeof tryPluginTool>>;
  try {
    tried = await tryPluginTool({
      folder,
      tool: opts.tool,
      args: args as Record<string, unknown>,
      ...(options ? { options } : {}),
      env,
      hostEnv: ctx.environment,
    });
  } catch (e) {
    if (e instanceof KodelError) ctx.fail(e.message);
    throw e;
  }
  if (opts.json) {
    ctx.out(`${JSON.stringify(tried, null, 2)}\n`);
  } else {
    for (const line of tried.log) ctx.out(`log  ${line}\n`);
    if (tried.ok) {
      const parts = (tried.result?.content ?? []) as { type?: string; text?: string }[];
      const text = parts.map((p) => (p.type === "text" ? p.text : JSON.stringify(p))).join("\n");
      ctx.out(`${tried.result?.isError ? "error" : "ok"} in ${tried.ms} ms\n${text}\n`);
    } else {
      ctx.out(`failed in ${tried.ms} ms: ${tried.problem}\n`);
    }
  }
  if (!tried.ok) ctx.fail(`the tool did not answer: ${tried.problem ?? "unknown"}`);
  if (tried.result?.isError === true) ctx.fail("the tool answered with an error");
}

/**
 * `kodel plugin dev <folder> --project <id>` (section 14): the plugin of the folder as if installed and granted to the
 * project, for as long as the command runs. Serving it to the project's agents needs the api 2 runtime on the node
 * (part 3 of the plugin API): until it is there, the command checks the folder the way the start would (the manifest,
 * the code against it, the tools an agent would see) and says so.
 */
export function registerDevRun(dev: Command, ctx: PluginContext): void {
  dev
    .argument("[folder]", "a plugin folder of api 2 to run for --project")
    .option("--project <id>", "the project whose agents get the plugin while the command runs")
    .option(
      "--option <name=value>",
      "an option of the plugin, secrets too, for this session (repeat)",
      collect,
    )
    .action(async (folder: string | undefined, opts: { project?: string; option?: string[] }) => {
      if (folder === undefined) {
        dev.outputHelp();
        return;
      }
      if (opts.project === undefined)
        ctx.fail("give --project <id>: the project whose agents get the plugin");
      const dir = resolve(ctx.cwd ?? process.cwd(), folder);
      const text = await readFile(join(dir, MANIFEST_FILE), "utf8").catch(() =>
        ctx.fail(`${dir} has no ${MANIFEST_FILE}`),
      );
      let m: ReturnType<typeof parseManifest>;
      try {
        m = parseManifest(text);
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
      if (m.api < 2)
        ctx.fail(
          `plugin dev runs plugins of api 2; "${m.id}" is api ${m.api} (kodel plugin test tries it)`,
        );
      const options: Record<string, unknown> = {};
      for (const pair of opts.option ?? []) {
        const at = pair.indexOf("=");
        if (at < 1) ctx.fail(`--option takes name=value, not "${pair}"`);
        options[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const r = await runPluginTest({
        folder: dir,
        mode: { kind: "tools" },
        options,
        hostEnv: ctx.environment,
      }).catch((e: unknown) => {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      });
      ctx.out(testText(r, { kind: "tools" }, false).replaceAll(`  ${m.id}.`, `  (dev) ${m.id}.`));
      if (!r.ok) ctx.fail(`${r.error?.code}: ${r.error?.message}`);
      ctx.fail(
        `the folder starts and matches its manifest, but plugin dev cannot serve it to the agents of ${opts.project} yet: that needs the api 2 runtime on the node (part 3 of the plugin API). Until then: kodel plugin test ${folder}`,
      );
    });
}
