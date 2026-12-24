/**
 * The plugins installed on the node, each with its one record (TASK-Y5R7, task 6): the node's side of
 * `/v1/node/plugins/installed…`. A paired device has the rights of a call from this machine (TASK-PSBC): it installs,
 * trusts and turns a plugin on in a project as `kodel plugin install|trust|enable` does at a terminal, and the trust
 * names the device. Every change moves the plugins of an older kodel into their records first, as the node does at
 * its start, so what changes is always the record.
 */
import {
  actorOf,
  disableInstalled,
  enableInstalled,
  type InstalledView,
  installFromCatalog,
  installPlugin,
  isCatalogRecord,
  listInstalled,
  oneInstalled,
  pluginPlace,
  pluginPool,
  removeInstalled,
  setInstalledOff,
  setInstalledOptions,
  trustInstalled,
  untrustInstalled,
  updateInstalled,
  writeMigration,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import { PROJECT_ID_PATTERN } from "@kodel-ai/pipeline-core/node";
import type { PluginPart, TrustVia } from "@kodel-ai/pipeline-core/plugins";
import type { CatalogIndex } from "@kodel-ai/pipeline-core/registry";
import { z } from "zod/v3";
import type { SidecarState } from "../sidecar-setup";
import type { AdminResult } from "./admin";
import type { Caller } from "./plugins";
import { type SidecarJobView, sidecarJobs, type sidecarStartBody } from "./sidecar-jobs";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const shownBody = z.object({ tree: hash, manifest: hash, config: hash }).strict();
const partBody = z.enum(["tasks", "tools", "steps", "code"]);

export const installBody = z
  .object({
    git: z
      .object({
        url: z.string().min(1).max(2_000),
        ref: z.string().min(1).max(250).optional(),
        path: z.string().min(1).max(500).optional(),
      })
      .strict()
      .optional(),
    folder: z.string().min(1).max(2_000).optional(),
  })
  .strict()
  .refine((b) => (b.git === undefined) !== (b.folder === undefined));
/** Install from the plugin catalog: what the person saw and ticked on the plaque (TASK-Y5R7, task 4). */
export const catalogInstallBody = z
  .object({
    version: z.string().min(1).max(100),
    /** `shownKey` of the permission lines shown. */
    shown: hash,
    confirmed: z.boolean(),
    /** The node's options (`scope: node`). */
    options: z.record(z.unknown()),
    projects: z
      .array(
        z
          .object({
            project: z.string().regex(PROJECT_ID_PATTERN),
            options: z.record(z.unknown()).optional(),
          })
          .strict(),
      )
      .max(200),
    replace: z.boolean(),
  })
  .strict();
export const installedTrustBody = z
  .object({ shown: shownBody, off: z.array(z.string().min(1).max(600)).max(200).optional() })
  .strict();
export const installedUpdateBody = z
  .object({
    shown: shownBody,
    /** The permissions the update adds that the person ticked Allow for; every other one stays off. */
    allow: z.array(z.string().min(1).max(600)).max(200).optional(),
  })
  .strict();
export const installedOffBody = z
  .object({ off: z.array(z.string().min(1).max(600)).max(200) })
  .strict();
export const installedOptionsBody = z.object({ options: z.record(z.unknown()) }).strict();
export const installedEnableBody = z
  .object({
    parts: z.array(partBody).min(1).max(4),
    options: z.record(z.unknown()).optional(),
    allow: z.array(z.string().min(1).max(200)).max(64).optional(),
    shown_config: z.string().max(64),
  })
  .strict();

export interface NodeInstalled {
  list(): Promise<AdminResult<{ plugins: DressedView[] }>>;
  one(id: string): Promise<AdminResult<{ plugin: DressedView }>>;
  install(
    body: z.infer<typeof installBody>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  trust(
    id: string,
    body: z.infer<typeof installedTrustBody>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  untrust(id: string, caller: Caller): Promise<AdminResult<{ plugin: InstalledView }>>;
  permissions(
    id: string,
    off: string[],
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  options(
    id: string,
    options: Record<string, unknown>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  update(
    id: string,
    body: z.infer<typeof installedUpdateBody>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: DressedView }>>;
  enable(
    id: string,
    project: string,
    body: z.infer<typeof installedEnableBody>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  disable(
    id: string,
    project: string,
    parts: PluginPart[] | undefined,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
  remove(id: string, caller: Caller): Promise<AdminResult<{ removed: true }>>;
  /** What the install of its sidecar does here, whether the node has it, and the install the window started. */
  sidecar(id: string): Promise<AdminResult<{ sidecar: SidecarState; job?: SidecarJobView }>>;
  /** The window's Download: the plan as shown, sent back; it runs in the background. */
  sidecarStart(
    id: string,
    body: z.infer<typeof sidecarStartBody>,
    caller: Caller,
  ): Promise<AdminResult<{ job: SidecarJobView }>>;
  sidecarCancel(id: string): Promise<AdminResult<{ cancelled: boolean }>>;
  /** Install a plugin of the catalog, trusted and turned on in the projects ticked. */
  fromCatalog(
    id: string,
    body: z.infer<typeof catalogInstallBody>,
    caller: Caller,
  ): Promise<AdminResult<{ plugin: InstalledView }>>;
}

export interface NodeInstalledOptions {
  base: string;
  env: Record<string, string | undefined>;
  /** The checkout of a project of the registry, or undefined for an id it does not have. */
  rootOf(project: string): Promise<string | undefined>;
  now?: () => Date;
  /** After a change of what a project runs: the variables withheld from agents are read again. */
  changed?: () => Promise<void>;
  /** The version of this node's kodel. */
  kodel?: string;
  /** The node's copy of the plugin catalog; absent where the node keeps none. */
  catalog?: () => Promise<CatalogIndex | undefined>;
  /** The journal of the node: the end of an install the window started (its start is the route's line). */
  audit?: (line: string) => void;
}

const STATUS: Partial<Record<string, number>> = {
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_INVALID: 422,
  PLUGIN_UNTRUSTED: 409,
  PLUGIN_UNSUPPORTED: 404,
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

/** Where a plugin comes from, as Installed groups it: kodel's own, a plugin of the catalog, or one from elsewhere. */
export type InstalledGroup = "kodel" | "community" | "outside";

/**
 * A record as the window lists it: its group, and for a plugin of the catalog what the catalog says of it (its icon,
 * its description, its versions with their dates). A plugin that only shares an id with an entry is outside it.
 */
export type DressedView = InstalledView & {
  group: InstalledGroup;
  catalog?: {
    title: string;
    description: string;
    icon: string;
    official: boolean;
    versions: { version: string; published_at: string }[];
  };
};

export function dressInstalled(view: InstalledView, index: CatalogIndex | undefined): DressedView {
  if (view.from.startsWith("builtin:")) return { ...view, group: "kodel" };
  const entry = index?.plugins.find((p) => p.id === view.plugin);
  if (
    entry === undefined ||
    !isCatalogRecord(
      {
        v: 1,
        plugin: view.plugin,
        source: { from: view.from, ...(view.ref === undefined ? {} : { ref: view.ref }) },
        projects: {},
      },
      entry,
    )
  ) {
    return { ...view, group: "outside" };
  }
  return {
    ...view,
    group: entry.official ? "kodel" : "community",
    catalog: {
      title: entry.title,
      description: entry.description,
      icon: entry.icon,
      official: entry.official,
      versions: entry.versions.map((v) => ({ version: v.version, published_at: v.published_at })),
    },
  };
}

const viaOf = (caller: Caller): TrustVia =>
  caller.local ? { kind: "local" } : { kind: "device", device: caller.device };

export function nodeInstalled(o: NodeInstalledOptions): NodeInstalled {
  const now = () => o.now?.() ?? new Date();
  const jobs = sidecarJobs({ base: o.base, env: o.env, ...(o.audit ? { audit: o.audit } : {}) });
  const unknownProject = {
    ok: false as const,
    status: 404,
    code: "unknown_project",
    message: "No project is registered under this id.",
  };
  const guarded = async <T>(work: () => Promise<AdminResult<T>>): Promise<AdminResult<T>> => {
    try {
      return await work();
    } catch (e) {
      return failure(e);
    }
  };
  /**
   * A person's change: the plugins of an older kodel move into their records first. A change that takes access away
   * (`reducing`) is made even when that move fails: a file of another plugin never holds back what is taken away.
   */
  const changing = async <T>(
    caller: Caller,
    work: (by: ReturnType<typeof actorOf>) => Promise<AdminResult<T>>,
    reducing = false,
  ): Promise<AdminResult<T>> =>
    guarded(async () => {
      const by = actorOf(viaOf(caller));
      try {
        await writeMigration(o.base, { by });
      } catch (error) {
        if (!reducing) throw error;
      }
      const r = await work(by);
      await o.changed?.().catch(() => undefined);
      return r;
    });
  /** What runs of the plugin stops: the next start reads the record as it is now. */
  const stop = async (id: string) => {
    const view = await oneInstalled(o.base, id).catch(() => undefined);
    for (const name of new Set([id, view?.connector?.name ?? id])) {
      await pluginPool.close(name, undefined, { revoked: true }).catch(() => undefined);
    }
  };
  const placeOf = async (project: string) => {
    const root = await o.rootOf(project);
    return root === undefined ? undefined : pluginPlace(root, o.env);
  };

  return {
    list: () =>
      guarded(async () => {
        const index = await o.catalog?.().catch(() => undefined);
        return {
          ok: true,
          plugins: (await listInstalled(o.base)).map((v) => dressInstalled(v, index)),
        };
      }),
    one: (id) =>
      guarded(async () => {
        const index = await o.catalog?.().catch(() => undefined);
        return { ok: true, plugin: dressInstalled(await oneInstalled(o.base, id), index) };
      }),
    install: (body, caller) =>
      changing(caller, async (by) => ({
        ok: true,
        plugin: await installPlugin(o.base, {
          ...(body.git === undefined
            ? { folder: body.folder as string }
            : {
                git: {
                  url: body.git.url,
                  ref: body.git.ref ?? "HEAD",
                  ...(body.git.path === undefined ? {} : { subdir: body.git.path }),
                },
              }),
          by,
          now: now(),
        }),
      })),
    trust: (id, body, caller) =>
      changing(caller, async (by) => {
        const plugin = await trustInstalled(o.base, id, {
          shown: body.shown,
          ...(body.off === undefined ? {} : { off: body.off }),
          via: viaOf(caller),
          by,
          now: now(),
        });
        await stop(id);
        return { ok: true, plugin };
      }),
    untrust: (id, caller) =>
      changing(
        caller,
        async (by) => {
          const plugin = await untrustInstalled(o.base, id, { by, now: now() });
          await stop(id);
          return { ok: true, plugin };
        },
        true,
      ),
    permissions: (id, off, caller) =>
      changing(caller, async (by) => {
        const plugin = await setInstalledOff(o.base, id, { off, by, now: now() });
        await stop(id);
        return { ok: true, plugin };
      }),
    options: (id, options, caller) =>
      changing(caller, async (by) => {
        const plugin = await setInstalledOptions(o.base, id, { options, by, now: now() });
        await stop(id);
        return { ok: true, plugin };
      }),
    update: (id, body, caller) =>
      changing(caller, async (by) => {
        // A plugin of the catalog is checked against the node's copy again, as at its install.
        const index = await o.catalog?.().catch(() => undefined);
        const plugin = await updateInstalled(o.base, id, {
          shown: body.shown,
          ...(body.allow === undefined ? {} : { allow: body.allow }),
          ...(index === undefined ? {} : { catalog: { index, kodel: o.kodel ?? "0.0.0" } }),
          via: viaOf(caller),
          by,
          now: now(),
        });
        await stop(id);
        return { ok: true, plugin: dressInstalled(plugin, index) };
      }),
    enable: (id, project, body, caller) =>
      changing(caller, async (by) => {
        const p = await placeOf(project);
        if (p === undefined) return unknownProject;
        const plugin = await enableInstalled(o.base, id, p, {
          parts: body.parts,
          ...(body.options === undefined ? {} : { options: body.options }),
          ...(body.allow === undefined ? {} : { allow: body.allow }),
          shown_config: body.shown_config,
          by,
          now: now(),
        });
        await stop(id);
        return { ok: true, plugin };
      }),
    disable: (id, project, parts, caller) =>
      changing(
        caller,
        async (by) => {
          const p = await placeOf(project);
          if (p === undefined) return unknownProject;
          const plugin = await disableInstalled(o.base, id, p, {
            ...(parts === undefined ? {} : { parts }),
            by,
            now: now(),
          });
          await stop(id);
          return { ok: true, plugin };
        },
        true,
      ),
    fromCatalog: (id, body, caller) =>
      changing(caller, async (by) => {
        const index = await o.catalog?.();
        if (index === undefined) {
          return {
            ok: false,
            status: 409,
            code: "no_catalog",
            message: "This node has no copy of the plugin catalog.",
          };
        }
        const plugin = index.plugins.find((p) => p.id === id);
        if (plugin === undefined) {
          return {
            ok: false,
            status: 404,
            code: "not_found",
            message: `The plugin ${id} is not in the plugin catalog.`,
          };
        }
        const projects = [];
        for (const p of body.projects) {
          const place = await placeOf(p.project);
          if (place === undefined) return unknownProject;
          projects.push({ place, ...(p.options === undefined ? {} : { options: p.options }) });
        }
        const view = await installFromCatalog(o.base, {
          plugin,
          version: body.version,
          kodel: o.kodel ?? "0.0.0",
          shown: body.shown,
          confirmed: body.confirmed,
          options: body.options,
          projects,
          replace: body.replace,
          placeOf: async (folder) =>
            folder.startsWith("projects/") ? placeOf(folder.slice("projects/".length)) : undefined,
          via: viaOf(caller),
          by,
          now: now(),
        });
        await stop(id);
        return { ok: true, plugin: view };
      }),
    remove: (id, caller) =>
      changing(
        caller,
        async (by) => {
          await stop(id);
          await removeInstalled(o.base, id, { by, now: now() });
          return { ok: true, removed: true as const };
        },
        true,
      ),
    sidecar: (id) => guarded(async () => ({ ok: true as const, ...(await jobs.view(id)) })),
    sidecarStart: (id, body, caller) =>
      guarded<{ job: SidecarJobView }>(async () => {
        const by = caller.device === "local" ? "local" : `device ${caller.device}`;
        const r = await jobs.start(id, body.plan, by);
        if (!r.ok) {
          return {
            ok: false as const,
            status: 409,
            code: "install_running",
            message: `The install of plugin ${id} runs already.`,
          };
        }
        return { ok: true as const, job: r.job };
      }),
    sidecarCancel: (id) => guarded(async () => ({ ok: true as const, cancelled: jobs.cancel(id) })),
  };
}
