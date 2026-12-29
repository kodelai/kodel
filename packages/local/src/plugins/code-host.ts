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
  type ConnectorAccess,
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
import { githubSignInState, readGitHubCredential } from "../github-credential";
import { projectBoundRepos } from "../project-remote";
import { projectHome, readProjectSettings } from "../project-settings";
import { commandSandbox } from "../sandbox";
import { runtimeAuthOf } from "./auth-service";
import { BUNDLED_CODE_HOST, GITHUB_API_ENV } from "./bundled";
import { defaultPluginHost } from "./host-script";
import { hostEntryOf, PluginProcess, permissionsOf } from "./process";
import { pluginPartsOf } from "./record-view";
import { type PluginEntry, PluginStore, type PreparedPlugin } from "./store";
import { surfaceError } from "./tracker";
import { TrustGuard } from "./trust-guard";

export interface PluginCodeHostOptions {
  id: string;
  /** The project's folder relative to the state base (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  entry: PluginEntry;
  store: PluginStore;
  hostScript: string;
  /** The project's checkout: its git remotes are the plugin's `host.project.repos`. */
  projectRoot?: string;
  /** The hard deadline of one call: past it the process is killed. */
  timeoutMs?: number;
  rules?: RedactRule[];
  env?: NodeJS.ProcessEnv;
  /** For tests: the node's GitHub sign-in, in place of its own in the state base. */
  credential?: (name: string) => Promise<string | undefined>;
  /** For tests: run without `--permission`. */
  noPermission?: boolean;
  /** The node's sandbox: a plugin runs only in it. */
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
  const prepared = await o.store.prepare(o.project, o.id, o.entry, "code");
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
      this.secretValues = [];
      const api = (this.o.env ?? process.env)[GITHUB_API_ENV];
      const env: Record<string, string> = this.p.bundled && api ? { [GITHUB_API_ENV]: api } : {};
      const extra = this.p.bundled ? hostEntryOf(api) : undefined;
      // The repository the node knows (the catalog, else the pinned origin), never the checkout's remotes as they are now:
      // a run's agent shares `.git/config` with the main checkout and may have re-pointed `origin` (F18).
      const repos = this.o.projectRoot
        ? await projectBoundRepos(this.o.projectRoot, this.o.env ?? process.env)
        : [];
      const given = (value: string) => {
        if (!this.secretValues.includes(value)) this.secretValues = [...this.secretValues, value];
      };
      // Its secrets and sign-ins, kept by the node; it does not start while a required one is missing.
      const runtime = await runtimeAuthOf({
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
      });
      const proc = new PluginProcess({
        plugin: this.o.id,
        permissions: permissionsOf(this.p.manifest, extra === undefined ? [] : [extra]),
        optionDefaults: optionDefaultsOf(this.p.manifest.options),
        project: {
          id: this.o.project,
          repos: [{ name: "main", remotes: repos.map((r) => r.url) }],
        },
        ...(this.o.sandbox === undefined ? {} : { sandbox: this.o.sandbox() }),
        nodeEnv: { ...process.env, ...(this.o.env ?? {}) },
        auth: runtime.auth,
        role: "code",
        // Its setup handles its tools and defines its steps too: they are named so that it may, and served by the
        // processes of its connector (`connectors/plugin.ts`, `steps.ts`).
        tools: (this.p.manifest.tools ?? []).map((t) => t.name),
        checks: (this.p.manifest.checks ?? []).map((c) => c.name),
        steps: (this.p.manifest.steps ?? []).map((x) => x.name),
        hostScript: this.o.hostScript,
        root: this.p.root,
        entry: this.p.entry,
        storageDir: this.p.storageDir,
        env,
        options: runtime.options,
        surfaces: manifestSurfaces(this.p.manifest),
        serve: ["code"],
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
        this.p = await this.o.store.prepare(this.o.project, this.o.id, this.o.entry, "code");
        if (this.p.record === undefined) throw new Error("it has no trust record now");
        return this.p.record;
      },
    });
    const proc = await this.process();
    const timeoutMs = this.o.timeoutMs ?? 60_000;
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
  from: BUNDLED_CODE_HOST,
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
    hostScript: o.hostScript ?? defaultPluginHost(env),
    projectRoot: home.root,
    env,
    sandbox: () => commandSandbox({ stateBase: o.base, env })(),
    ...(o.credential ? { credential: o.credential } : {}),
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    ...(o.noPermission ? { noPermission: true } : {}),
  };
  // The `code` part of each plugin of the project (TASK-Y5R7): on, it serves; off with a reason, it refuses with it;
  // absent, the bundled GitHub plugin serves github.com. A part turned off is the person's choice of code host too.
  for (const view of await pluginPartsOf(o.base, home, { store })) {
    if (view.part !== "code" || !view.codeHosts.includes(remote.host)) continue;
    // A source refused as a whole (a link in its folder, an import that leaves it) whose manifest still names the
    // host is the person's choice of code host: its reason is the answer, never the bundled plugin in its place.
    if (view.problem !== undefined) throw view.problem;
    if (!view.state.on && !view.fromLine) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${view.plugin}" serves ${remote.host} as the code host of this project, but it is off here: ${view.state.reason ?? "turned off"}`,
        undefined,
        { plugin: view.plugin },
      );
    }
    return pluginCodeHost({ ...common, id: view.plugin, entry: view.entry });
  }
  if (remote.host === "github.com") {
    return pluginCodeHost({ ...common, id: "github", entry: BUNDLED_GITHUB_ENTRY });
  }
  return undefined;
}

/**
 * Why the steps of the code host (`pr`, `ci`, `merge`) could not do their work in this project now, as a start asks
 * before a run is made (G-01): the plugin that serves the remote is off here, or the node is not signed in to GitHub.
 * Undefined when they could, and when it cannot be told: a remote nothing serves is the step's own refusal.
 */
export async function codeHostNeed(o: {
  base: string;
  projectRoot: string;
  remoteUrl: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** Only the node's sign-in: the steps are the plugin's own, whose part is asked for with its tools. */
  signInOnly?: boolean;
}): Promise<ConnectorAccess | undefined> {
  const remote = parseRemoteUrl(o.remoteUrl);
  if (!remote) return undefined;
  const need = (name: string, status: ConnectorAccess["status"]): ConnectorAccess => ({
    name,
    kind: "plugin",
    required: true,
    status,
    tools: [],
  });
  const views =
    o.signInOnly === true
      ? []
      : await pluginPartsOf(o.base, await projectHome(o.projectRoot, o.env ?? process.env), {
          store: new PluginStore(o.base),
        });
  for (const view of views) {
    if (view.part !== "code" || !view.codeHosts.includes(remote.host)) continue;
    if (view.problem !== undefined) return undefined;
    if (!view.state.on && !view.fromLine) return need(view.plugin, "plugin_off");
    // Another plugin than the bundled one keeps its own sign-in.
    if (view.entry.from !== BUNDLED_CODE_HOST) return undefined;
    break;
  }
  if (remote.host !== "github.com") return undefined;
  const kept = await readGitHubCredential(o.base).catch(() => undefined);
  const signedIn = kept !== undefined && githubSignInState(kept, (o.now ?? Date.now)()) === "ok";
  return signedIn ? undefined : need("github", "needs_auth");
}
