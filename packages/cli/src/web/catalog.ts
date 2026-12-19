/**
 * The plugin catalog as the window reads it (TASK-Y5R7, task 2): the node's side of `/v1/node/catalog…`. It answers
 * from the node's copy at once; a copy older than an hour is refreshed in the background (`NodeCatalog.get`). It only
 * reads: installing from the catalog is the person's change of the plugin's record (`web/installed.ts`).
 */
import { InstalledPlugins, isCatalogRecord, type NodeCatalog } from "@kodel-ai/local";
import type {
  CatalogCardView,
  CatalogInstalledView,
  CatalogListView,
  CatalogPluginView,
} from "@kodel-ai/node-client";
import { compareSemver } from "@kodel-ai/pipeline-core/plugins";
import type { CatalogPlugin } from "@kodel-ai/pipeline-core/registry";
import type { AdminResult } from "./admin";

export interface NodeCatalogApi {
  list(): Promise<AdminResult<CatalogListView>>;
  plugin(id: string): Promise<AdminResult<CatalogPluginView>>;
  text(
    id: string,
    file: string | null,
    version: string | null,
  ): Promise<AdminResult<{ markdown: string }>>;
  image(sha256: string): Promise<AdminResult<{ png_base64: string }>>;
}

const card = (p: CatalogPlugin): CatalogCardView => {
  const latest = p.versions.find((v) => v.version === p.latest) ?? p.versions[0];
  return {
    id: p.id,
    title: p.title,
    description: p.description,
    ...(p.author === undefined ? {} : { author: p.author }),
    official: p.official,
    repository: p.repository,
    ...(p.homepage === undefined ? {} : { homepage: p.homepage }),
    license: p.license,
    categories: p.categories,
    keywords: p.keywords,
    icon: p.icon,
    latest: p.latest,
    ...(latest?.requires_kodel === undefined ? {} : { requires_kodel: latest.requires_kodel }),
    can: latest?.can ?? {},
    published_at: latest?.published_at ?? "",
  };
};

const notFound = (what: string) =>
  ({
    ok: false,
    status: 404,
    code: "not_found",
    message: `${what} is not in the plugin catalog.`,
  }) as const;

export function nodeCatalogApi(deps: {
  catalog: NodeCatalog;
  kodel: string;
  /** The node's state base, where the plugins' records are: a card says what is installed. */
  base?: string;
}): NodeCatalogApi {
  const { catalog, kodel } = deps;
  /** The node's records by plugin id, as a card shows them; nothing when they cannot be read. */
  const records = async (plugins: readonly CatalogPlugin[]) => {
    const out = new Map<string, CatalogInstalledView>();
    if (deps.base === undefined) return out;
    const installed = new InstalledPlugins(deps.base);
    const list = await installed.list().catch(() => []);
    for (const r of list) {
      const entry = plugins.find((p) => p.id === r.plugin);
      if (entry === undefined) continue;
      const catalog = isCatalogRecord(r, entry);
      const offer = catalog
        ? await installed.readOffer(r.plugin).catch(() => undefined)
        : undefined;
      out.set(r.plugin, {
        from: r.source.from,
        catalog,
        ...(r.trust === undefined ? {} : { version: r.trust.version }),
        // An offer says Update only above the version trusted now: one left behind by an update says nothing.
        ...(offer !== undefined &&
        r.trust !== undefined &&
        (compareSemver(offer.version, r.trust.version) ?? 0) > 0
          ? { update: offer.version }
          : {}),
      });
    }
    return out;
  };
  const copyOf = (view: { copy_at?: string }) =>
    view.copy_at === undefined ? {} : { copy_at: view.copy_at };
  return {
    async list() {
      const view = await catalog.get();
      const installed = await records(view.index?.plugins ?? []);
      return {
        ok: true,
        state: view.state,
        ...copyOf(view),
        ...(view.error === undefined ? {} : { error: view.error }),
        kodel,
        plugins: (view.index?.plugins ?? []).map((p) => {
          const has = installed.get(p.id);
          return has === undefined ? card(p) : { ...card(p), installed: has };
        }),
      };
    },
    async plugin(id) {
      const view = await catalog.get();
      const plugin = view.index?.plugins.find((p) => p.id === id);
      if (plugin === undefined) return notFound(`The plugin ${id}`);
      const has = (await records([plugin])).get(id);
      return {
        ok: true,
        state: view.state,
        ...copyOf(view),
        kodel,
        plugin,
        ...(has === undefined ? {} : { installed: has }),
      };
    },
    async text(id, file, version) {
      if (file !== "readme" && file !== "changelog") {
        return {
          ok: false,
          status: 400,
          code: "bad_request",
          message: "Ask for file=readme or file=changelog.",
        };
      }
      const view = await catalog.store.read();
      const plugin = view.index?.plugins.find((p) => p.id === id);
      if (plugin === undefined) return notFound(`The plugin ${id}`);
      let name: string | undefined;
      if (file === "readme") name = plugin.readme;
      else {
        const v = plugin.versions.find((x) => x.version === (version ?? plugin.latest));
        if (v === undefined) return notFound(`The version ${version} of ${id}`);
        name = v.changelog;
      }
      const hash = name === undefined ? undefined : /^a\/([0-9a-f]{64})\.md$/.exec(name)?.[1];
      const data = hash === undefined ? undefined : await catalog.store.asset(hash, "md");
      if (data === undefined) return notFound(`The ${file} of ${id}`);
      return { ok: true, markdown: new TextDecoder().decode(data) };
    },
    async image(sha256) {
      if (!/^[0-9a-f]{64}$/.test(sha256)) return notFound("This picture");
      const data = await catalog.store.asset(sha256, "png");
      if (data === undefined) return notFound("This picture");
      return { ok: true, png_base64: Buffer.from(data).toString("base64") };
    },
  };
}
