/**
 * A tracker plugin as a task source (TASK-PC62, docs/plans/plugin_design.md, "1. A task tracker"): a
 * `TaskAdapter` of kind `plugin:<id>` whose every method is one call to the plugin's process. The
 * capabilities come from the manifest, so the service knows them without starting anything.
 *
 * A source that is not trusted, missing or broken is still an adapter: a stand-in that answers every
 * call with the reason (`PLUGIN_UNTRUSTED`, `PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`). So the local
 * tracker and the other sources keep working beside it.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type CallOptions,
  KodelError,
  type NewTask,
  type ProcessSandbox,
  type RedactRule,
  redactText,
  type SubtaskRef,
  TASK_CONTRACT,
  type Task,
  type TaskAdapter,
  type TaskAdapterCapabilities,
  type TaskFilter,
  type TaskPatch,
  type TaskProblem,
  type TaskSchema,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import {
  checkApi,
  manifestSurfaces,
  optionDefaultsOf,
  PLUGIN_TASK_CODES,
  pluginKind,
} from "@kodel-ai/pipeline-core/plugins";
import { githubToken } from "../github-credential";
import { projectBoundRepos } from "../project-remote";
import type { ProjectSecrets } from "../project-secrets";
import { runtimeAuthOf } from "./auth-service";
import { GITHUB_API_ENV } from "./bundled";
import { hostEntryOf, PluginCallError, PluginProcess, permissionsOf } from "./process";
import type { PluginEntry, PluginStore } from "./store";
import { TrustGuard } from "./trust-guard";

/** What a source allows of creating tasks and moving their status (`off` refuses before any call). */
export type SourcePolicy = "off" | "person" | "agent";

export interface PluginTrackerOptions {
  id: string;
  /** The project's folder relative to the state base (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  entry: PluginEntry;
  store: PluginStore;
  /** The project's secrets: the plugin reads the names of its manifest's `env` from there (TASK-PSBC). */
  secrets: ProjectSecrets;
  hostScript: string;
  /** The project's checkout: its git remotes are the plugin's `host.project.repos`. */
  projectRoot?: string;
  /** The hard deadline of one call: past it the process is killed. */
  timeoutMs?: number;
  /** The project's redaction rules, besides the built-in ones. */
  rules?: RedactRule[];
  /** The node's environment, for the declared variables the secret store does not hold. */
  env?: NodeJS.ProcessEnv;
  /**
   * The node's sign-in of a name the manifest declares in `credentials`, read at each call. By default the node's own
   * GitHub sign-in in the state base (`github-credential.ts`).
   */
  credential?: (name: string) => Promise<string | undefined>;
  /** For tests: run without `--permission`. */
  noPermission?: boolean;
  /** The node's sandbox: a plugin of api 2 runs only in it. */
  sandbox?: () => ProcessSandbox;
  /**
   * Who may create and move tasks here, as the node keeps it (`policies.ts`); the entry's own values without it.
   * Given apart from the entry: the entry is what the trust pins.
   */
  policies?: { create: SourcePolicy; transition: SourcePolicy };
}

/** After this many crashes in a row the plugin is not started again in this process. */
export const MAX_CRASHES = 3;

const NO_CAPABILITIES: TaskAdapterCapabilities = {
  subtasks: false,
  runs: "none",
  comment: "none",
  fields: false,
  priority: false,
  types: false,
};

const policyOf = (v: unknown): SourcePolicy => (v === "person" || v === "agent" ? v : "off");

/** Build the adapter of a plugin source. Reads data only; the process starts on the first call. */
export async function pluginTracker(o: PluginTrackerOptions): Promise<TaskAdapter> {
  try {
    const prepared = await o.store.prepare(o.project, o.id, o.entry);
    if (!prepared.manifest.tasks) {
      return standIn(
        o.id,
        new KodelError("PLUGIN_INVALID", `plugin "${o.id}" provides no tracker`, undefined, {
          plugin: o.id,
        }),
        NO_CAPABILITIES,
        prefixOf(o.entry),
      );
    }
    return new PluginTrackerAdapter(o, prepared);
  } catch (e) {
    if (e instanceof KodelError)
      return standIn(o.id, e, await capabilitiesIfReadable(o), prefixOf(o.entry));
    throw e;
  }
}

async function capabilitiesIfReadable(o: PluginTrackerOptions): Promise<TaskAdapterCapabilities> {
  try {
    const c = await o.store.inspect(o.project, o.id, o.entry);
    return c.manifest.tasks?.capabilities ?? NO_CAPABILITIES;
  } catch {
    return NO_CAPABILITIES;
  }
}

const prefixOf = (entry: PluginEntry): string | undefined =>
  typeof entry.prefix === "string" ? entry.prefix : undefined;

/** An adapter that only says why the source cannot be used. */
export function standIn(
  id: string,
  reason: KodelError,
  capabilities: TaskAdapterCapabilities = NO_CAPABILITIES,
  prefix?: string,
): TaskAdapter & { reason: KodelError } {
  const fail = async (): Promise<never> => {
    throw reason;
  };
  return {
    contract: TASK_CONTRACT,
    kind: pluginKind(id),
    capabilities,
    reason,
    // A key with this source's prefix gets the reason; any other key is not this source's, so the other
    // sources still resolve theirs.
    resolveKey: async (input: string) => {
      if (prefix !== undefined && input.trim().toUpperCase().startsWith(`${prefix.toUpperCase()}-`))
        throw reason;
      return undefined;
    },
    schema: fail,
    create: fail,
    get: fail,
    list: fail,
    update: fail,
    verify: async () => [{ message: reason.message }],
  };
}

type Prepared = Awaited<ReturnType<PluginStore["prepare"]>>;

class PluginTrackerAdapter implements TaskAdapter {
  readonly contract = TASK_CONTRACT;
  readonly kind: string;
  readonly capabilities: TaskAdapterCapabilities;
  readonly approve?: TaskAdapter["approve"];
  readonly queryFields?: TaskAdapter["queryFields"];
  readonly queryValues?: TaskAdapter["queryValues"];
  readonly count?: TaskAdapter["count"];
  private proc: PluginProcess | undefined;
  private starting: Promise<PluginProcess> | undefined;
  private crashes = 0;
  private disabled: KodelError | undefined;
  private secretValues: string[] = [];
  /** The person's trust the process runs under; none for a plugin bundled with kodel or accepted on the node. */
  private readonly guard: TrustGuard | undefined;
  private readonly create_: SourcePolicy;
  private readonly transition: SourcePolicy;

  constructor(
    private readonly o: PluginTrackerOptions,
    private p: Prepared,
  ) {
    this.kind = pluginKind(o.id);
    this.guard = p.record ? new TrustGuard(o.store, o.project, o.id, p.record) : undefined;
    this.capabilities = (
      p.manifest.tasks as { capabilities: TaskAdapterCapabilities }
    ).capabilities;
    this.create_ = policyOf(o.policies?.create ?? o.entry.create);
    this.transition = policyOf(o.policies?.transition ?? o.entry.transition);
    if (this.capabilities.provenance) {
      this.approve = (key, seen, opts) =>
        this.call("approve", [key, seen], opts) as Promise<Task | undefined>;
    }
    if (this.capabilities.query) {
      this.queryFields = (opts) =>
        this.call("queryFields", [], opts) as ReturnType<NonNullable<TaskAdapter["queryFields"]>>;
      this.queryValues = (query, opts) =>
        this.call("queryValues", [query], opts) as ReturnType<
          NonNullable<TaskAdapter["queryValues"]>
        >;
      this.count = (query, opts) =>
        this.call("count", [query], opts) as ReturnType<NonNullable<TaskAdapter["count"]>>;
    }
  }

  private rules(): RedactRule[] {
    const literal: RedactRule[] = this.secretValues
      .filter((v) => v.length >= 4)
      .map((v, i) => ({
        name: `plugin_secret_${i}`,
        pattern: new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
      }));
    return [...(this.o.rules ?? []), ...literal];
  }

  private log(line: string): void {
    const dir = join(this.o.store.base, "plugins", "logs");
    const text = `${new Date().toISOString()} ${redactText(line, this.rules())}\n`;
    void mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(dir, `${this.o.id}.log`), text, { mode: 0o600 }))
      .catch(() => {});
  }

  private async process(): Promise<PluginProcess> {
    if (this.disabled) throw this.disabled;
    if (this.proc?.alive) return this.proc;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      checkApi(this.p.manifest);
      const env = await this.o.secrets.valuesFor(this.p.manifest.env, this.o.env);
      this.secretValues = Object.values(env);
      // The bundled GitHub plugin may be pointed at another API (a fake one in tests); a url, never a secret.
      const api = (this.o.env ?? process.env)[GITHUB_API_ENV];
      if (this.p.bundled && api) env[GITHUB_API_ENV] = api;
      const extra = this.p.bundled ? hostEntryOf(api) : undefined;
      const v2 = this.p.manifest.api === 2;
      // The repository the node knows (the catalog, else the pinned origin), never the checkout's remotes as they are now:
      // a run's agent shares `.git/config` with the main checkout and may have re-pointed `origin` (F18).
      const repos = this.o.projectRoot
        ? await projectBoundRepos(this.o.projectRoot, this.o.env ?? process.env)
        : [];
      const given = (value: string) => {
        if (!this.secretValues.includes(value)) this.secretValues = [...this.secretValues, value];
      };
      // Api 2: its secrets and sign-ins, kept by the node; it does not start while a required one is missing.
      const runtime = v2
        ? await runtimeAuthOf({
            store: this.o.store,
            id: this.o.id,
            project: this.o.project,
            entry: this.o.entry,
            manifest: this.p.manifest,
            options: this.p.options,
            given,
            // A test's sign-in and fake GitHub (`credential`, `KODEL_GITHUB_API`): the bundled plugin's only.
            ...(this.o.credential === undefined
              ? {}
              : {
                  github: {
                    token: () =>
                      (this.o.credential as (n: string) => Promise<string | undefined>)("github"),
                  },
                }),
            ...(this.p.bundled && api ? { githubApi: api } : {}),
          })
        : undefined;
      const proc = new PluginProcess({
        plugin: this.o.id,
        permissions: permissionsOf(this.p.manifest, extra === undefined ? [] : [extra]),
        optionDefaults: optionDefaultsOf(this.p.manifest.options),
        ...(v2
          ? {
              api: 2 as const,
              project: {
                id: this.o.project,
                repos: [{ name: "main", remotes: repos.map((r) => r.url) }],
              },
              ...(this.o.sandbox === undefined ? {} : { sandbox: this.o.sandbox() }),
              nodeEnv: { ...process.env, ...(this.o.env ?? {}) },
              ...(runtime === undefined ? {} : { auth: runtime.auth, features: ["auth"] }),
              // Its setup handles its tools and defines its steps too: they are named so that it may, and served by
              // the processes of its connector (`connectors/plugin.ts`, `steps.ts`).
              tools: (this.p.manifest.tools ?? []).map((t) => t.name),
              checks: (this.p.manifest.checks ?? []).map((c) => c.name),
              steps: (this.p.manifest.steps ?? []).map((x) => x.name),
            }
          : {}),
        hostScript: this.o.hostScript,
        root: this.p.root,
        entry: this.p.entry,
        storageDir: this.p.storageDir,
        env,
        options: runtime?.options ?? this.p.options,
        surfaces: manifestSurfaces(this.p.manifest),
        serve: ["tasks"],
        repos,
        credentials: this.p.manifest.credentials,
        credential: async (name) => {
          const token = await (this.o.credential
            ? this.o.credential(name)
            : name === "github"
              ? githubToken(this.o.store.base)
              : Promise.resolve(undefined));
          // What the plugin is given is redacted from what it logs, like its variables.
          if (token !== undefined && !this.secretValues.includes(token)) {
            this.secretValues = [...this.secretValues, token];
          }
          return token;
        },
        ...(() => {
          const prefix = prefixOf(this.o.entry);
          return prefix === undefined ? {} : { prefix };
        })(),
        onLog: (line) => this.log(line),
        onExit: (reason) => {
          if (reason === "test over" || reason === "closed") return;
          this.log(`kodel: the plugin process ended: ${reason}`);
        },
        ...(this.o.noPermission ? { noPermission: true } : {}),
      });
      await proc.start();
      this.proc = proc;
      this.guard?.watch(() => this.revoked());
      return proc;
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async call(method: string, args: unknown[], opts: CallOptions): Promise<unknown> {
    await this.guard?.check({
      stop: () => this.revoked(),
      reload: async () => {
        // The person changed the grant or trusted it again: the next process runs under the record as it is now.
        this.p = await this.o.store.prepare(this.o.project, this.o.id, this.o.entry);
        if (this.p.record === undefined) throw new Error("it has no trust record now");
        return this.p.record;
      },
    });
    let proc: PluginProcess;
    try {
      proc = await this.process();
    } catch (e) {
      // A plugin that does not start counts as one that crashed: it is not started again at every call for ever. One
      // that waits for a secret or a sign-in of the person did not crash: it starts once they are set.
      if (!(e instanceof KodelError && e.details?.waits !== undefined)) this.crash();
      throw e;
    }
    try {
      const timeoutMs = this.o.timeoutMs ?? 30_000;
      const result =
        this.p.manifest.api === 2
          ? await proc
              .call(
                `tasks.${method}`,
                { args },
                { timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) },
              )
              .catch((e) => {
                throw surfaceError(e, PLUGIN_TASK_CODES, "TASK_ADAPTER_FAILED", this.o.id);
              })
          : await proc.request(`tasks.${method}`, { args }, timeoutMs, opts.signal);
      this.crashes = 0;
      return result;
    } catch (e) {
      // A process the person's change of trust stopped did not crash.
      if (!proc.alive && this.proc === proc) this.crash();
      throw e;
    }
  }

  private crash(): void {
    if (this.disabled) return;
    this.crashes += 1;
    if (this.crashes >= MAX_CRASHES) {
      this.disabled = new KodelError(
        "PLUGIN_FAILED",
        `plugin "${this.o.id}" failed ${MAX_CRASHES} times in a row and is off until kodel starts again; kodel plugin doctor ${this.o.id} shows why`,
        undefined,
        { plugin: this.o.id },
      );
    }
  }

  /** Close the process (the node lets the project go, a one-shot command ends). */
  async close(): Promise<void> {
    this.guard?.halt();
    await this.proc?.stop();
  }

  /** The person took the trust away: the process stops at once, with the calls it has. */
  private revoked(): void {
    const proc = this.proc;
    this.proc = undefined;
    proc?.kill("the person took its trust away or changed it");
  }

  async resolveKey(input: string, o: CallOptions): Promise<string | undefined> {
    const r = await this.call("resolveKey", [input], o);
    return typeof r === "string" ? r : undefined;
  }

  async schema(query: { key?: string; type?: string }, o: CallOptions): Promise<TaskSchema> {
    return (await this.call("schema", [query], o)) as TaskSchema;
  }

  async create(input: NewTask, o: CallOptions): Promise<Task> {
    if (this.create_ === "off") {
      throw new KodelError(
        "INVALID_TASK",
        `tasks are not created in the source plugin:${this.o.id} (create: off, a policy of the source the node keeps; the person changes it with kodel plugin policy)`,
        undefined,
        { plugin: this.o.id, setting: "create" },
      );
    }
    return (await this.call("create", [input], o)) as Task;
  }

  async get(
    key: string,
    o: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined> {
    return ((await this.call("get", [key], o)) ?? undefined) as Awaited<
      ReturnType<TaskAdapter["get"]>
    >;
  }

  async list(
    filter: TaskFilter,
    o: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }> {
    return (await this.call("list", [filter], o)) as Awaited<ReturnType<TaskAdapter["list"]>>;
  }

  async update(
    key: string,
    patch: TaskPatch,
    o: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined> {
    if (patch.status !== undefined && this.transition === "off") {
      throw new KodelError(
        "TASK_TRANSITION_REFUSED",
        `the status of ${key} is not moved from kodel (transition: off for the source plugin:${this.o.id}, a policy the node keeps; the person changes it with kodel plugin policy)`,
        undefined,
        { plugin: this.o.id, setting: "transition" },
      );
    }
    return ((await this.call("update", [key, patch], o)) ?? undefined) as Awaited<
      ReturnType<TaskAdapter["update"]>
    >;
  }

  async verify(o: CallOptions): Promise<TaskProblem[]> {
    const r = await this.call("verify", [], o).catch((e: unknown) => {
      if (e instanceof KodelError && /verify is not provided/.test(e.message)) return [];
      throw e;
    });
    return Array.isArray(r) ? (r as TaskProblem[]) : [];
  }
}

/**
 * A failure a plugin of api 2 answered a call of a surface with, as the surface's contract says: a code of the surface
 * passes (`TASK_RATE_LIMITED`), anything else is the adapter's failure with the plugin's code kept.
 */
export function surfaceError(
  e: unknown,
  codes: readonly string[],
  fallback: "TASK_ADAPTER_FAILED" | "CODE_ADAPTER_FAILED",
  plugin: string,
): unknown {
  if (!(e instanceof PluginCallError)) return e;
  if (codes.includes(e.code)) {
    return new KodelError(e.code as KodelError["code"], e.message, undefined, {
      ...(e.details ?? {}),
      plugin,
    });
  }
  return new KodelError(fallback, `plugin "${plugin}": ${e.message}`, undefined, {
    plugin,
    plugin_code: e.code,
  });
}
