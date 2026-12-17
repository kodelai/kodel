/**
 * A plugin's `code` surface as a `CodeHost` (the code host contract, `@kodel-ai/pipeline-core` `code.ts`): every
 * method is one call to the plugin's process, and every answer is read by the contract's readers, so a plugin that
 * answers something else fails closed with `CODE_ADAPTER_FAILED`. `openCodeHost` picks the plugin that serves the
 * host of a remote: a trusted plugin source of the project whose manifest names it, else the bundled GitHub plugin
 * for `github.com`.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  type CallOptions,
  CODE_CONTRACT,
  type CodeHost,
  KodelError,
  type MergeMethod,
  type MergeResult,
  type NewPullRequest,
  type ProcessSandbox,
  type PullRequest,
  type PullRequestPatch,
  parseRemoteUrl,
  type RedactRule,
  type RepoRef,
  readChecks,
  readFailedLogs,
  readMergeResult,
  readPullRequest,
  readRepoRef,
  redactText,
} from "@kodel-ai/pipeline-core";
import {
  checkApi,
  MANIFEST_FILE,
  manifestSurfaces,
  optionDefaultsOf,
  PLUGIN_CODE_CODES,
  parseFrom,
  parseManifest,
} from "@kodel-ai/pipeline-core/plugins";
import { githubToken } from "../github-credential";
import { projectBoundRepos } from "../project-remote";
import { ProjectSecrets } from "../project-secrets";
import { projectHome, readProjectSettings } from "../project-settings";
import { commandSandbox } from "../sandbox";
import { runtimeAuthOf } from "./auth-service";
import { GITHUB_API_ENV } from "./bundled";
import { defaultPluginHost } from "./host-script";
import { hostEntryOf, PluginProcess, permissionsOf } from "./process";
import { type PluginEntry, PluginStore, type PreparedPlugin, pluginEntriesOf } from "./store";
import { surfaceError } from "./tracker";
import { TrustGuard } from "./trust-guard";

export interface PluginCodeHostOptions {
  id: string;
  /** The project's folder relative to the state base (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  entry: PluginEntry;
  store: PluginStore;
  secrets: ProjectSecrets;
  hostScript: string;
  /** The project's checkout: its git remotes are the plugin's `host.project.repos`. */
  projectRoot?: string;
  /** The hard deadline of one call: past it the process is killed. */
  timeoutMs?: number;
  rules?: RedactRule[];
  env?: NodeJS.ProcessEnv;
  /** The node's sign-in of a name the manifest declares, read at each call; the node's GitHub sign-in by default. */
  credential?: (name: string) => Promise<string | undefined>;
  /** For tests: run without `--permission`. */
  noPermission?: boolean;
  /** The node's sandbox: a plugin of api 2 runs only in it. */
  sandbox?: () => ProcessSandbox;
}

export type OpenedCodeHost = CodeHost & {
  /** The plugin that serves it. */
  readonly plugin: string;
  close(): Promise<void>;
};

/**
 * The code host of a plugin source. Refuses with the reason (`PLUGIN_UNTRUSTED`, `PLUGIN_INVALID`, …) when the
 * plugin cannot run or provides no code host; the process starts on the first call.
 */
export async function pluginCodeHost(o: PluginCodeHostOptions): Promise<OpenedCodeHost> {
  const prepared = await o.store.prepare(o.project, o.id, o.entry);
  if (!prepared.manifest.code) {
    throw new KodelError("PLUGIN_INVALID", `plugin "${o.id}" provides no code host`, undefined, {
      plugin: o.id,
    });
  }
  return new PluginCodeHostAdapter(o, prepared);
}

class PluginCodeHostAdapter implements OpenedCodeHost {
  readonly contract = CODE_CONTRACT;
  readonly plugin: string;
  private proc: PluginProcess | undefined;
  private starting: Promise<PluginProcess> | undefined;
  private secretValues: string[] = [];
  /** The person's trust the process runs under; none for a plugin bundled with kodel or accepted on the node. */
  private readonly guard: TrustGuard | undefined;

  constructor(
    private readonly o: PluginCodeHostOptions,
    private p: PreparedPlugin,
  ) {
    this.plugin = o.id;
    this.guard = p.record ? new TrustGuard(o.store, o.project, o.id, p.record) : undefined;
  }

  private log(line: string): void {
    const literal: RedactRule[] = this.secretValues
      .filter((v) => v.length >= 4)
      .map((v, i) => ({
        name: `plugin_secret_${i}`,
        pattern: new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
      }));
    const dir = join(this.o.store.base, "plugins", "logs");
    const text = `${new Date().toISOString()} ${redactText(line, [...(this.o.rules ?? []), ...literal])}\n`;
    void mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(dir, `${this.o.id}.log`), text, { mode: 0o600 }))
      .catch(() => {});
  }

  private async process(): Promise<PluginProcess> {
    if (this.proc?.alive) return this.proc;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      checkApi(this.p.manifest);
      const env = await this.o.secrets.valuesFor(this.p.manifest.env, this.o.env);
      this.secretValues = Object.values(env);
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
        serve: ["code"],
        repos,
        credentials: this.p.manifest.credentials,
        credential: async (name) => {
          const token = await (this.o.credential
            ? this.o.credential(name)
            : name === "github"
              ? githubToken(this.o.store.base)
              : Promise.resolve(undefined));
          if (token !== undefined && !this.secretValues.includes(token)) {
            this.secretValues = [...this.secretValues, token];
          }
          return token;
        },
        onLog: (line) => this.log(line),
        onExit: (reason) => {
          if (reason === "closed") return;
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
    const proc = await this.process();
    const timeoutMs = this.o.timeoutMs ?? 60_000;
    if (this.p.manifest.api !== 2)
      return proc.request(`code.${method}`, { args }, timeoutMs, opts.signal);
    return proc
      .call(
        `code.${method}`,
        { args },
        {
          timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.reviews === true ? { ctx: { reviews: true } } : {}),
        },
      )
      .catch((e) => {
        throw surfaceError(e, PLUGIN_CODE_CODES, "CODE_ADAPTER_FAILED", this.plugin);
      });
  }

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

  async resolveRepo(remoteUrl: string, o: CallOptions): Promise<RepoRef | undefined> {
    return readRepoRef(await this.call("resolveRepo", [remoteUrl], o), this.plugin);
  }

  async defaultBranch(repo: RepoRef, o: CallOptions): Promise<string> {
    const r = await this.call("defaultBranch", [repo], o);
    if (typeof r !== "string" || r === "") {
      throw new KodelError(
        "CODE_ADAPTER_FAILED",
        `plugin "${this.plugin}": the code host answered no default branch`,
        undefined,
        { plugin: this.plugin },
      );
    }
    return r;
  }

  async findPr(repo: RepoRef, headRef: string, o: CallOptions): Promise<PullRequest | undefined> {
    const r = await this.call("findPr", [repo, headRef], o);
    return r === null || r === undefined ? undefined : readPullRequest(r, this.plugin);
  }

  async openPr(repo: RepoRef, input: NewPullRequest, o: CallOptions): Promise<PullRequest> {
    return readPullRequest(await this.call("openPr", [repo, input], o), this.plugin);
  }

  async getPr(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest | undefined> {
    const r = await this.call("getPr", [repo, number], o);
    return r === null || r === undefined ? undefined : readPullRequest(r, this.plugin);
  }

  async updatePr(
    repo: RepoRef,
    number: number,
    patch: PullRequestPatch,
    o: CallOptions,
  ): Promise<PullRequest> {
    return readPullRequest(await this.call("updatePr", [repo, number, patch], o), this.plugin);
  }

  async checks(repo: RepoRef, sha: string, o: CallOptions) {
    return readChecks(await this.call("checks", [repo, sha], o), this.plugin);
  }

  async failedLogs(repo: RepoRef, sha: string, o: CallOptions) {
    return readFailedLogs(await this.call("failedLogs", [repo, sha], o), this.plugin);
  }

  async rerunFailed(repo: RepoRef, sha: string, o: CallOptions): Promise<{ rerun: number }> {
    const r = (await this.call("rerunFailed", [repo, sha], o)) as { rerun?: unknown } | null;
    if (typeof r?.rerun !== "number" || !Number.isInteger(r.rerun) || r.rerun < 0) {
      throw new KodelError(
        "CODE_ADAPTER_FAILED",
        `plugin "${this.plugin}": the code host answered a rerun that cannot be read`,
        undefined,
        { plugin: this.plugin },
      );
    }
    return { rerun: r.rerun };
  }

  async ready(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest> {
    return readPullRequest(await this.call("ready", [repo, number], o), this.plugin);
  }

  async merge(
    repo: RepoRef,
    number: number,
    input: { expect_head_sha: string; method: MergeMethod },
    o: CallOptions,
  ): Promise<MergeResult> {
    return readMergeResult(await this.call("merge", [repo, number, input], o), this.plugin);
  }
}

/** The source entry that runs the bundled GitHub plugin as a code host. */
export const BUNDLED_GITHUB_ENTRY: PluginEntry = {
  kind: "plugin:github",
  from: "builtin:github",
  options: {},
};

export interface OpenCodeHostOptions {
  /** The state base (`resolveBase`). */
  base: string;
  /** The project's checkout. */
  projectRoot: string;
  /** The remote of the repository the run's branch goes to. */
  remoteUrl: string;
  /** The environment the project's home is found with (`KODEL_STATE_DIR`); this process's by default. */
  env?: NodeJS.ProcessEnv;
  hostScript?: string;
  credential?: (name: string) => Promise<string | undefined>;
  timeoutMs?: number;
  /** For tests: run without `--permission`. */
  noPermission?: boolean;
}

/**
 * The code host of a remote: the trusted plugin source of the project whose manifest's `code.hosts` holds the
 * remote's host, else the bundled GitHub plugin for `github.com`; undefined when nothing serves the host. A plugin
 * source that names the host but cannot run (not trusted, changed, broken) is refused with its reason rather than
 * passed over, so a person's choice of plugin is never silently replaced by the bundled one.
 */
export async function openCodeHost(o: OpenCodeHostOptions): Promise<OpenedCodeHost | undefined> {
  const remote = parseRemoteUrl(o.remoteUrl);
  if (!remote) return undefined;
  const env = o.env ?? process.env;
  const store = new PluginStore(o.base);
  const home = await projectHome(o.projectRoot, env);
  const project = relative(o.base, home.folder).split(sep).join("/");
  const common = {
    project,
    store,
    secrets: new ProjectSecrets(o.base, project),
    hostScript: o.hostScript ?? defaultPluginHost(env),
    projectRoot: home.root,
    env,
    sandbox: () => commandSandbox({ stateBase: o.base, env })(),
    ...(o.credential ? { credential: o.credential } : {}),
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    ...(o.noPermission ? { noPermission: true } : {}),
  };
  const settings = await readProjectSettings(home);
  for (const { id, entry } of pluginEntriesOf(settings)) {
    let hosts: string[] | undefined;
    try {
      hosts = (await store.inspect(project, id, entry)).manifest.code?.hosts;
    } catch (error) {
      // A source refused as a whole (a link in its folder, an import that leaves it) whose manifest still names the
      // host is the person's choice of code host: its reason is the answer, never the bundled plugin in its place.
      if (await namesHost(store, id, entry, remote.host)) throw error;
      continue; // a source that cannot be read is said by the task source and by doctor
    }
    if (hosts?.includes(remote.host)) return pluginCodeHost({ ...common, id, entry });
  }
  if (remote.host === "github.com") {
    return pluginCodeHost({ ...common, id: "github", entry: BUNDLED_GITHUB_ENTRY });
  }
  return undefined;
}

/** Whether the manifest of a source, read alone, names the host among its code hosts. */
async function namesHost(
  store: PluginStore,
  id: string,
  entry: PluginEntry,
  host: string,
): Promise<boolean> {
  try {
    const dir = store.sourceDir(id, parseFrom(entry.from));
    const manifest = parseManifest(await readFile(join(dir, MANIFEST_FILE), "utf8"));
    return manifest.code?.hosts.includes(host) === true;
  } catch {
    return false;
  }
}
