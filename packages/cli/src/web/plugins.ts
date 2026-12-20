/**
 * The plugins of a project as the window manages them (TASK-PC62, docs/plans/plugin_design.md,
 * "Installing from the window"): the node's side of `/v1/projects/{id}/plugins…`. Adding, updating,
 * options and secrets change only data on the node; trust is the one step that lets code run. A paired
 * device has the rights of a call from this machine (TASK-PSBC), so it may do all of them; the trust
 * record and the audit name the device.
 */

import {
  type AuthPlugin,
  actorOf,
  addPluginSource,
  applyPluginUpdate,
  checkPluginUpdate,
  closeTaskService,
  connectorPluginOf,
  createPluginAuth,
  locateProject,
  type NodePluginAuth,
  NodeSecrets,
  openDraftTaskService,
  openTaskService,
  type PluginDoctorReport,
  type PluginPlace,
  type PluginStatus,
  type PluginUpdateChoice,
  parseFromSafe,
  pluginAuthValues,
  pluginDoctor,
  pluginPlace,
  pluginPool,
  pluginStatuses,
  projectStamp,
  readGitHubCredential,
  readRegistry,
  refuseCatalogRefetch,
  registryPasswords,
  removePluginSource,
  type SecretView,
  type SourcePolicyView,
  secretNameProblem,
  secretValuesOf,
  setPluginOptions,
  setPluginPermissions,
  setSourceSelection,
  setSuppliedVariables,
  setTaskSourcePolicies,
  setWithheldVariables,
  sourcePolicyViews,
  suppliedValuesOf,
  trustedManifestOf,
  trustPluginSource,
  untrustPluginSource,
  VoiceSecrets,
  withheldRulesOf,
  writeMigration,
} from "@kodel-ai/local";
import {
  canonicalSelection,
  checkConditions,
  checkOrder,
  KodelError,
  type QueryFields,
  selectionProblems,
  setKnownSecrets,
  type TaskService,
  type ToolResult,
} from "@kodel-ai/pipeline-core";
import {
  type StoredSelection,
  selectionOf,
  type TaskSourcePolicy,
} from "@kodel-ai/pipeline-core/node";
import type { TrustHashes, TrustVia } from "@kodel-ai/pipeline-core/plugins";
import type { AdminResult } from "./admin";

/** Who makes a call: this machine (`local`) or a paired device. */
export interface Caller {
  local: boolean;
  device: string;
}

const viaOf = (caller: Caller | undefined): TrustVia =>
  caller === undefined || caller.local
    ? { kind: "local" }
    : { kind: "device", device: caller.device };

export interface PluginsView {
  plugins: PluginStatus[];
  /** Every task source of the project with its policies, the local one included. */
  sources: SourcePolicyView[];
}

/** A person's change of a source's policies; only the keys given change. */
export interface PolicyBody {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: unknown;
}

export interface AddPluginBody {
  git?: { url: string; ref?: string; path?: string };
  folder?: string;
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  /** The selection the source starts with (TASK-NXKZ): written with it, in one write of the settings. */
  select?: StoredSelection;
}

/** Which source a question of the form is about: one of the project's, or the bundled one being added. */
export type SourceQueryTarget =
  | { source: string }
  | { draft: { kind: string; from: string; options?: Record<string, unknown> } };

/** What a source's selection may filter and sort by, and who `@me` is. */
export type SourceFieldsView = QueryFields;

export interface SourceCountView {
  matched: number;
  total: number;
  exact: boolean;
}

/** A secret of a project as the window shows it (TASK-PSBC): never its value. */
export interface ProjectSecretView {
  name: string;
  set: boolean;
  /** It stands for the node's sign-in of that name, read when it is used, in place of a value. */
  link?: "github";
  set_by?: string;
  set_at?: number;
  expires_at?: number;
  /** Given to the project's agents and to the command steps of its runs. */
  agents: boolean;
  /** Who uses it, by its name: `plugin:<id>` for a plugin that reads it, `agents`. */
  used_by: string[];
}

export interface SecretInput {
  name: string;
  value?: string;
  /** In place of `value`: a link to the node's GitHub sign-in, read when it is used (`docs/daemon.md`, "Connect GitHub"). */
  from?: "github";
  expires_at?: number | null;
  agents?: boolean;
}

export interface NodePlugins {
  list(project: string): Promise<AdminResult<PluginsView>>;
  add(project: string, body: AddPluginBody): Promise<AdminResult<{ plugin: PluginStatus }>>;
  update(
    project: string,
    plugin: string,
    ref?: string,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  remove(
    project: string,
    plugin: string,
    caller?: Caller,
  ): Promise<AdminResult<Record<never, never>>>;
  options(
    project: string,
    plugin: string,
    options: Record<string, unknown>,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  /** The project's secrets, set or needed by a plugin, without their values. */
  secrets(project: string): Promise<AdminResult<{ secrets: ProjectSecretView[] }>>;
  /** `by`: who sets it, `local` or `device <id>`. */
  setSecret(
    project: string,
    input: SecretInput,
    by: string,
  ): Promise<AdminResult<{ secret: ProjectSecretView }>>;
  removeSecret(project: string, name: string): Promise<AdminResult<{ removed: boolean }>>;
  /** `local`: the call comes from this machine. `off`: api 2, the permissions the person turns off as they trust it. */
  trust(
    project: string,
    plugin: string,
    hashes: TrustHashes,
    caller: Caller,
    off?: string[],
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  untrust(
    project: string,
    plugin: string,
    caller?: Caller,
  ): Promise<AdminResult<Record<never, never>>>;
  /** Api 2 (part 4): which permissions of a trusted plugin are off; `off` names every key that is off now. */
  permissions(
    project: string,
    plugin: string,
    off: string[],
    caller: Caller,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  /** Api 2 (part 4): update to the version the node offers, with the added permissions the person allows. */
  updateTo(
    project: string,
    plugin: string,
    choice: PluginUpdateChoice,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  /** What `kodel plugin doctor` says, for the board's banner: trust, options, secrets, the sign-in, verify. */
  doctor(project: string): Promise<AdminResult<{ doctor: PluginDoctorReport }>>;
  /** A person's change of the policies of a task source; `by`: `local` or `device <id>`. */
  policies(
    project: string,
    source: string,
    body: PolicyBody,
    by: string,
  ): Promise<AdminResult<{ source: SourcePolicyView }>>;
  /** The fields a selection of the source may filter and sort by (TASK-NXKZ). */
  queryFields(
    project: string,
    target: SourceQueryTarget,
  ): Promise<AdminResult<{ fields: SourceFieldsView }>>;
  /** The values of a field with a long list (users, labels), those whose name has `q`. */
  queryValues(
    project: string,
    target: SourceQueryTarget,
    field: string,
    q: string,
  ): Promise<AdminResult<{ values: { id: string; name: string; description?: string }[] }>>;
  /** How many open tasks meet `where`, of how many open ones; kept a minute per source and conditions. */
  count(
    project: string,
    target: SourceQueryTarget,
    where: unknown,
  ): Promise<AdminResult<{ count: SourceCountView }>>;
  /** A person's change of the selection of a source, checked against its fields; `undefined` takes it away. */
  selection(
    project: string,
    source: string,
    selection: StoredSelection | undefined,
  ): Promise<AdminResult<{ source: SourcePolicyView }>>;
  /**
   * The secrets and sign-ins of the plugins of api 2 (docs/plans/plugin_api_design.md, sections 5 and 6): the
   * person's calls (`view`, `setSecret`, `signIn`, …) and what the runtime asks while a plugin works.
   */
  auth: NodePluginAuth;
}

/** How long a count of the form is kept, and how many are kept at most. */
const COUNT_TTL_MS = 60_000;
const COUNT_KEPT = 200;
/** How long the task service of a project stays open between two questions of its form. */
const SERVICE_IDLE_MS = 120_000;
/** The longest a project's task service is kept, however often it is asked. */
const SERVICE_MAX_MS = 600_000;

/** Refuse a selection that does not fit its tracker's fields; the settings check its shape when it is written. */
export function checkSelectionAgainst(selection: StoredSelection, fields: QueryFields): void {
  const problems = selectionProblems(selectionOf(selection) ?? {}, fields);
  if (problems.length > 0) throw new KodelError("INVALID_ARGUMENTS", problems.join("; "));
}

const STATUS: Partial<Record<string, number>> = {
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_INVALID: 422,
  PLUGIN_UNTRUSTED: 409,
  CONFIG_INVALID: 422,
  INVALID_ARGUMENTS: 400,
  UNSUPPORTED_FORMAT: 422,
};

const failure = (e: unknown) => {
  if (e instanceof KodelError) {
    return {
      ok: false as const,
      status: STATUS[e.code] ?? 400,
      code: e.code.toLowerCase(),
      message: e.message,
    };
  }
  throw e;
};

export interface NodePluginsOptions {
  base: string;
  env: Record<string, string | undefined>;
  /** The checkout of a project of the registry, or undefined for an id it does not have. */
  rootOf(project: string): Promise<string | undefined>;
  now?: () => Date;
  /** This node's kodel: an update from the plugin catalog skips a version that needs a newer one. */
  kodel?: string;
}

/**
 * The variables of the trusted plugins of every project of the node, withheld from every agent it starts (decision
 * 3); the secrets each project gives its agents; and every secret value, which the node redacts from all it writes
 * (TASK-PSBC). Called when the node starts and after every change of a plugin or a secret.
 */
export async function refreshWithheldVariables(
  base: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const registry = await readRegistry(base).catch(() => undefined);
  const places: PluginPlace[] = [];
  for (const p of registry?.projects ?? []) {
    try {
      places.push(await pluginPlace(p.path, env));
    } catch {
      // a project whose settings cannot be read has no plugin to withhold
    }
  }
  setWithheldVariables(await withheldRulesOf(places));
  setSuppliedVariables(await suppliedValuesOf(places));
  // The node's own GitHub token is redacted like every secret of a project.
  const github = await readGitHubCredential(base).catch(() => undefined);
  // And so are the node's own secrets, which its connectors read (docs/connectors.md).
  const node = await new NodeSecrets(base).values().catch(() => []);
  // And the keys of its voice providers (docs/voice.md).
  const voice = await new VoiceSecrets(base).values().catch(() => []);
  setKnownSecrets([
    ...(await secretValuesOf(places)),
    ...node,
    ...voice,
    ...(github === undefined ? [] : [github.token]),
    // And the passwords of the node's sign-ins to image registries (TASK-8K3T).
    ...(await registryPasswords(base)),
    // And the secrets and tokens of the plugins of api 2.
    ...(await pluginAuthValues(base)),
  ]);
}

/** The secrets of a project with who uses each: set ones, and names a plugin reads that are not set. */
async function secretViews(p: PluginPlace): Promise<ProjectSecretView[]> {
  const stored = await p.secrets.list();
  const readers = new Map<string, string[]>();
  for (const s of await pluginStatuses(p)) {
    for (const name of Object.keys(s.secrets ?? {})) {
      readers.set(name, [...(readers.get(name) ?? []), `plugin:${s.id}`]);
    }
  }
  const views: ProjectSecretView[] = stored.map((s: SecretView) => ({
    name: s.name,
    set: true,
    ...(s.link === undefined ? {} : { link: s.link }),
    set_by: s.set_by,
    set_at: s.set_at,
    ...(s.expires_at === undefined ? {} : { expires_at: s.expires_at }),
    agents: s.agents,
    used_by: [...(readers.get(s.name) ?? []), ...(s.agents ? ["agents"] : [])],
  }));
  for (const [name, by] of readers) {
    if (!stored.some((s) => s.name === name)) {
      views.push({ name, set: false, agents: false, used_by: by });
    }
  }
  return views.sort((a, b) => a.name.localeCompare(b.name));
}

export function nodePlugins(o: NodePluginsOptions): NodePlugins {
  const place = async (project: string): Promise<PluginPlace | undefined> => {
    const root = await o.rootOf(project);
    return root === undefined ? undefined : pluginPlace(root, o.env);
  };
  const unknown = {
    ok: false as const,
    status: 404,
    code: "unknown_project",
    message: "No project is registered under this id.",
  };
  const status = async (p: PluginPlace, id: string): Promise<PluginStatus> => {
    const s = (await pluginStatuses(p)).find((x) => x.id === id);
    if (!s)
      throw new KodelError(
        "PLUGIN_NOT_FOUND",
        `no task source of this project is the plugin "${id}"`,
      );
    return s;
  };
  interface HeldService {
    service: Promise<TaskService>;
    stamp: string | undefined;
    at: number;
    timer?: ReturnType<typeof setTimeout>;
  }
  const opened = new Map<string, HeldService>();
  const counts = new Map<string, { at: number; count: SourceCountView }>();
  /** Close the service of a project (its plugin processes); the next question opens it anew. */
  const drop = (project: string, only?: HeldService) => {
    const held = opened.get(project);
    if (held === undefined || (only !== undefined && held !== only)) return;
    opened.delete(project);
    if (held.timer !== undefined) clearTimeout(held.timer);
    void held.service.then(closeTaskService).catch(() => undefined);
    for (const key of counts.keys()) if (key.startsWith(`${project}\u0000`)) counts.delete(key);
  };
  /**
   * The project's task service, kept open a while: the form asks it again and again as the person edits. It is opened
   * again when the project's settings or trust records changed since (a plugin untrusted or removed at the command
   * line, a hand edit), and at the latest after `SERVICE_MAX_MS`, so a form that keeps asking never keeps a plugin the
   * person took away.
   */
  const serviceOf = async (project: string, p: PluginPlace): Promise<TaskService> => {
    const stamp = await projectStamp(p.root, o.base).catch(() => undefined);
    let held = opened.get(project);
    if (
      held !== undefined &&
      (stamp === undefined || held.stamp !== stamp || Date.now() - held.at >= SERVICE_MAX_MS)
    ) {
      drop(project);
      held = undefined;
    }
    if (held === undefined) {
      const service = (async () => {
        const located = await locateProject(p.root, { explicit: p.root, env: o.env });
        if (located === undefined)
          throw new KodelError("CONFIG_INVALID", "the project cannot be found");
        return (
          await openTaskService({ storeRoot: located.dataDir, root: located.root, env: o.env })
        ).service;
      })();
      const fresh: HeldService = { service, stamp, at: Date.now() };
      held = fresh;
      opened.set(project, fresh);
      // A service that failed to open is forgotten with its timer, and never closes one opened after it.
      service.catch(() => drop(project, fresh));
    }
    const current = held;
    if (current.timer !== undefined) clearTimeout(current.timer);
    current.timer = setTimeout(() => drop(project, current), SERVICE_IDLE_MS);
    current.timer.unref?.();
    return current.service;
  };
  /** The service and the source name of a target; a draft's service is the caller's to close. */
  const target = async (
    project: string,
    p: PluginPlace,
    t: SourceQueryTarget,
  ): Promise<{ service: TaskService; source: string; draft: boolean }> => {
    if ("source" in t)
      return { service: await serviceOf(project, p), source: t.source, draft: false };
    const service = await openDraftTaskService({ root: p.root, env: o.env, draft: t.draft });
    return { service, source: "draft", draft: true };
  };
  const ask = async <T>(
    project: string,
    t: SourceQueryTarget,
    work: (service: TaskService, source: string) => Promise<ToolResult>,
    pick: (answer: Record<string, unknown>) => T,
  ): Promise<AdminResult<T>> =>
    guarded(project, async (p) => {
      const { service, source, draft } = await target(project, p, t);
      try {
        const answer = await work(service, source);
        if (!answer.ok) {
          return {
            ok: false,
            status: answer.code === "TASK_RATE_LIMITED" ? 429 : 422,
            code: answer.code.toLowerCase(),
            message: answer.message,
          };
        }
        return { ok: true, ...pick(answer as unknown as Record<string, unknown>) };
      } finally {
        if (draft) await closeTaskService(service);
      }
    });
  const changed = () => refreshWithheldVariables(o.base, o.env).catch(() => undefined);
  /** A task source's plugin of the project as the person trusted it. */
  /** A task source's plugin of the project as the person trusted it, else the plugin of a connector of the node. */
  const manifestOf = async (plugin: string, project: string): Promise<AuthPlugin | undefined> => {
    const p = await place(project);
    if (p === undefined) return undefined;
    return (await trustedManifestOf(p, plugin)) ?? connectorPluginOf(o.base, plugin);
  };
  const auth = createPluginAuth({
    base: o.base,
    manifestOf,
    changed: async () => {
      await changed();
    },
  });
  /**
   * The processes of the plugin this node keeps for the project stop at once, with the calls they have (part 4): its
   * trust was taken away or changed. Other processes (an agent's server) stop at their next call (`TrustGuard`).
   */
  const stopped = async (project: string, plugin: string) => {
    await pluginPool.close(plugin, project, { revoked: true }).catch(() => undefined);
  };
  /**
   * A person's change of a project's plugin moves the plugins of an older kodel into their records first, as the
   * node's own routes do (TASK-Y5R7): what it changes is then the record. One that takes access away goes on when the
   * move fails.
   */
  const moved = async (reducing: boolean) => {
    try {
      await writeMigration(o.base, { by: "local" });
    } catch (error) {
      if (!reducing) throw error;
    }
  };
  /**
   * A source an older path added (a line with its code) moves into its record at once, and is answered as it reads
   * from there: what the person is shown to trust is what the trust then checks.
   */
  const afterMove = async (p: PluginPlace, added: PluginStatus): Promise<PluginStatus> => {
    await moved(false);
    return (await pluginStatuses(p)).find((x) => x.id === added.id) ?? added;
  };
  const guarded = async <T>(project: string, work: (p: PluginPlace) => Promise<AdminResult<T>>) => {
    try {
      const p = await place(project);
      if (!p) return unknown;
      return await work(p);
    } catch (e) {
      return failure(e);
    }
  };

  return {
    list: (project) =>
      guarded(project, async (p) => {
        return { ok: true, plugins: await pluginStatuses(p), sources: await sourcePolicyViews(p) };
      }),
    add: (project, body) =>
      guarded(project, async (p) => {
        await moved(false);
        const plugin = await addPluginSource(p, {
          ...(body.git
            ? {
                git: {
                  url: body.git.url,
                  ref: body.git.ref ?? "HEAD",
                  ...(body.git.path ? { subdir: body.git.path } : {}),
                },
              }
            : {}),
          ...(body.folder !== undefined ? { folder: body.folder } : {}),
          ...(body.prefix ? { prefix: body.prefix } : {}),
          ...(body.name ? { name: body.name } : {}),
          ...(body.options ? { options: body.options } : {}),
          ...(body.create ? { create: body.create } : {}),
          ...(body.transition ? { transition: body.transition } : {}),
          ...(body.select ? { select: body.select } : {}),
        });
        drop(project);
        await changed();
        return { ok: true, plugin: await afterMove(p, plugin) };
      }),
    update: (project, id, ref) =>
      guarded(project, async (p) => {
        await moved(false);
        const s = await status(p, id);
        // A trusted plugin of api 2 is updated by the person's choice (part 4): the node fetches what is newer and
        // offers it; nothing changes until the person updates to it.
        if (s.api === 2 && s.state === "trusted" && parseFromSafe(s.from)?.kind === "git") {
          return {
            ok: true,
            plugin: await checkPluginUpdate(p, id, ref, o.now?.() ?? new Date(), o.kodel),
          };
        }
        const from = parseFromSafe(s.from);
        if (from?.kind !== "git") {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `plugin "${id}" comes from a folder; it has no commit to move to`,
          );
        }
        await refuseCatalogRefetch(p, id);
        const prefix = s.summary?.source.prefix;
        if (typeof prefix !== "string")
          throw new KodelError("CONFIG_INVALID", `the source of "${id}" has no prefix`);
        const plugin = await addPluginSource(p, {
          git: {
            url: from.url,
            ref: ref ?? "HEAD",
            ...(from.subdir ? { subdir: from.subdir } : {}),
          },
          prefix,
        });
        drop(project);
        await changed();
        return { ok: true, plugin: await afterMove(p, plugin) };
      }),
    remove: (project, id, caller) =>
      guarded(project, async (p) => {
        await moved(true);
        const now = o.now?.() ?? new Date();
        await removePluginSource(p, id, actorOf(viaOf(caller)), now);
        await stopped(project, id);
        drop(project);
        await changed();
        return { ok: true };
      }),
    options: (project, id, options) =>
      guarded(project, async (p) => {
        await moved(false);
        const plugin = await setPluginOptions(p, id, options);
        drop(project);
        await changed();
        return { ok: true, plugin };
      }),
    secrets: (project) =>
      guarded(project, async (p) => ({ ok: true, secrets: await secretViews(p) })),
    setSecret: (project, input, by) =>
      guarded<{ secret: ProjectSecretView }>(project, async (p) => {
        const problem = secretNameProblem(input.name);
        if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
        if (input.from === "github") {
          // A link, not a copy: a copy dies when the person signs in again; the link is read each time it is used.
          const github = await readGitHubCredential(o.base);
          if (github === undefined) {
            return {
              ok: false,
              status: 409,
              code: "github_not_connected",
              message: "the node is not signed in to GitHub: connect GitHub in the node's settings",
            };
          }
        }
        const value = input.value;
        await p.secrets.set(input.name, {
          ...(value === undefined ? {} : { value }),
          ...(input.from === "github" ? { link: "github" as const } : {}),
          ...(input.expires_at === undefined ? {} : { expires_at: input.expires_at }),
          ...(input.agents === undefined ? {} : { agents: input.agents }),
          by,
          at: (o.now?.() ?? new Date()).getTime(),
        });
        // A plugin, the next agent and the node's redaction take it at once.
        drop(project);
        await changed();
        const secret = (await secretViews(p)).find((v) => v.name === input.name);
        if (!secret) throw new KodelError("INVALID_ARGUMENTS", `${input.name} was not kept`);
        return { ok: true, secret };
      }),
    removeSecret: (project, name) =>
      guarded(project, async (p) => {
        const removed = await p.secrets.remove(name);
        drop(project);
        await changed();
        return { ok: true, removed };
      }),
    trust: (project, id, hashes, caller, off) =>
      guarded(project, async (p) => {
        await moved(false);
        await trustPluginSource(p, id, viaOf(caller), o.now?.() ?? new Date(), hashes, off);
        // A process started under an older trust stops: the next one runs what the person trusted now.
        await stopped(project, id);
        drop(project);
        await changed();
        return { ok: true, plugin: await status(p, id) };
      }),
    untrust: (project, id, caller) =>
      guarded(project, async (p) => {
        await moved(true);
        await untrustPluginSource(p, id, actorOf(viaOf(caller)), o.now?.() ?? new Date());
        await stopped(project, id);
        drop(project);
        await changed();
        return { ok: true };
      }),
    permissions: (project, id, off, caller) =>
      guarded(project, async (p) => {
        await moved(false);
        const plugin = await setPluginPermissions(
          p,
          id,
          off,
          viaOf(caller),
          o.now?.() ?? new Date(),
        );
        await stopped(project, id);
        drop(project);
        await changed();
        return { ok: true, plugin };
      }),
    updateTo: (project, id, choice, caller) =>
      guarded(project, async (p) => {
        await moved(false);
        const plugin = await applyPluginUpdate(
          p,
          id,
          choice,
          viaOf(caller),
          o.now?.() ?? new Date(),
        );
        await stopped(project, id);
        drop(project);
        await changed();
        return { ok: true, plugin };
      }),
    queryFields: (project, t) =>
      ask(
        project,
        t,
        (service, source) => service.queryFields({ source }),
        ({ ok: _ok, source: _source, ...fields }) => ({
          fields: fields as unknown as SourceFieldsView,
        }),
      ),
    queryValues: (project, t, field, q) =>
      ask(
        project,
        t,
        (service, source) => service.queryValues({ source, field, q }),
        (a) => ({ values: a.values as { id: string; name: string; description?: string }[] }),
      ),
    count: async (project, t, where) => {
      let conditions: ReturnType<typeof checkConditions>;
      try {
        conditions = checkConditions("where", where);
      } catch (e) {
        return failure(e);
      }
      const key = `${project}\u0000${JSON.stringify(t)}\u0000${canonicalSelection({ where: conditions })}`;
      const hit = counts.get(key);
      const now = Date.now();
      if (hit !== undefined && now - hit.at < COUNT_TTL_MS) return { ok: true, count: hit.count };
      const r = await ask(
        project,
        t,
        (service, source) => service.count({ source, where: conditions }),
        (a) => ({
          count: {
            matched: a.matched as number,
            total: a.total as number,
            exact: a.exact === true,
          },
        }),
      );
      if (r.ok) {
        counts.set(key, { at: now, count: r.count });
        while (counts.size > COUNT_KEPT) counts.delete(counts.keys().next().value as string);
      }
      return r;
    },
    selection: (project, source, selection) =>
      guarded<{ source: SourcePolicyView }>(project, async (p) => {
        if (selection !== undefined) {
          if (selection.where !== undefined) checkConditions("where", selection.where);
          if (selection.order !== undefined) checkOrder("order", selection.order);
          const service = await serviceOf(project, p);
          const answer = await service.queryFields({ source });
          if (!answer.ok) {
            const empty = (selection.where?.length ?? 0) + (selection.order?.length ?? 0) === 0;
            if (!empty) {
              return {
                ok: false,
                status: 422,
                code: answer.code.toLowerCase(),
                message: answer.message,
              };
            }
          } else {
            checkSelectionAgainst(selection, answer as unknown as QueryFields);
          }
        }
        const view = await setSourceSelection(p, source, selection);
        drop(project);
        return { ok: true, source: view };
      }),
    doctor: (project) =>
      guarded(project, async (p) => ({ ok: true, doctor: await pluginDoctor(p, { env: o.env }) })),
    auth,
    policies: (project, source, body, by) =>
      guarded(project, async (p) => ({
        ok: true,
        source: await setTaskSourcePolicies(
          p,
          source,
          body,
          by === "local" ? "local" : (by as `device ${string}`),
          o.now?.() ?? new Date(),
        ),
      })),
  };
}
