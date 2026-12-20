/**
 * The connectors of the node as the window manages them (TASK-YX58, `docs/connectors.md`): the node's side of
 * `/v1/node/connectors…`, `/v1/node/secrets…` and `/v1/projects/{id}/connectors…`. A paired device has the rights of
 * a call from this machine (TASK-PSBC), so it may do what `kodel connector` does at a terminal; the approval names
 * the device. Listing a stdio connector's tools starts its program: the window asks the person first, and the node
 * starts it again at the approval, which records only what the person was shown.
 */
import { createHash } from "node:crypto";
import {
  type ConnectorPlace,
  ConnectorStore,
  commandSandbox,
  connectorPlace,
  connectorStatuses,
  grantConnector,
  inspectToolsPlugin,
  LocalConnectorSource,
  NodeSecrets,
  pluginConfigHash,
  pluginPool,
  readRegistry,
  recordConnectors,
  recordNamed,
  revokeConnector,
  secretNameProblem,
  servedTools,
  setManagerConnectorGrant,
  writeMigration,
} from "@kodel-ai/local";
import {
  type CatalogEntry,
  type ConnectorInfo,
  type ConnectorScope,
  type ConnectorTool,
  diffTools,
  KodelError,
  servedToolNameProblem,
  stableJson,
  type ToolsDiff,
  toolSourceKindOf,
} from "@kodel-ai/pipeline-core";
import {
  networkHosts,
  type PermissionLine,
  permissionLines,
  type TrustVia,
} from "@kodel-ai/pipeline-core/plugins";
import { z } from "zod/v3";
import type { AdminResult } from "./admin";

/**
 * What `POST /v1/node/connectors` takes: an entry as written, or a plugin kodel ships by its name (`{id: "github",
 * plugin: "builtin:github"}`), as `kodel connector add <id> --plugin builtin:<name>` (F38). Only a bundled plugin is
 * named this way: its code comes with kodel, so nothing on the node's disk is pointed at from afar.
 */
export const connectorPutBody = z.union([
  z.object({ id: z.string().min(1).max(64), entry: z.record(z.unknown()) }).strict(),
  z
    .object({
      id: z.string().min(1).max(64),
      plugin: z.string().regex(/^builtin:[a-z0-9-]{1,64}$/),
      title: z.string().min(1).max(200).optional(),
    })
    .strict(),
]);

/** The entry a put names: the one written, or that of `kodel connector add <id> --plugin builtin:<name>`. */
export const entryOfPutBody = (body: z.infer<typeof connectorPutBody>): Record<string, unknown> =>
  "entry" in body
    ? body.entry
    : {
        ...(body.title === undefined ? {} : { title: body.title }),
        transport: { kind: "plugin", from: body.plugin },
      };

/** A connector of the node's catalog as the window shows it: its entry (secrets by name only) and its approval. */
export interface NodeConnectorView {
  id: string;
  entry: CatalogEntry;
  /** The secrets it reads, and whether the node has each (a project may set its own). */
  secrets: { name: string; node: boolean }[];
  approval?: {
    at: string;
    /** `terminal`, `local`, or `device <id>`. */
    by: string;
    /** Whether it is of the entry as it stands; false after a change of how it is reached. */
    fits: boolean;
    tools: number;
    /** The tools served at most (approved, allowed by the entry, nameable by an engine). */
    served: string[];
  };
  config: string;
  /** The grant to the node's manager sessions: masks, or `all`; absent when it has none. */
  manager?: string[] | "all";
  /** The tools of a plugin's one record (TASK-Y5R7): trusted and turned on in its panel, never approved here. */
  plugin?: string;
}

/** What `probe` found: the tools as the server lists them now, against the last approval. */
export interface ConnectorProbeView {
  config: string;
  tools: (ConnectorTool & { problem?: string })[];
  /** The hash the window sends back with the approval: what the person saw. */
  tools_hash: string;
  diff?: ToolsDiff;
  /** A plugin's: where it talks, and with api 2 what else it may do, as `kodel connector approve` shows them. */
  plugin?: { talks_to: string[]; permissions?: PermissionLine[] };
}

export interface NodeSecretView {
  name: string;
  set_by: string;
  set_at: number;
  expires_at?: number;
}

export interface NodeConnectors {
  list(): Promise<AdminResult<{ connectors: NodeConnectorView[] }>>;
  put(id: string, entry: CatalogEntry): Promise<AdminResult<{ connector: NodeConnectorView }>>;
  remove(id: string): Promise<AdminResult<{ removed: boolean }>>;
  /** `project`: whose secrets to use besides the node's. */
  probe(id: string, project?: string): Promise<AdminResult<{ probe: ConnectorProbeView }>>;
  approve(
    id: string,
    shown: { config: string; tools_hash: string },
    caller: { local: boolean; device: string },
    project?: string,
  ): Promise<AdminResult<{ connector: NodeConnectorView }>>;
  unapprove(id: string): Promise<AdminResult<{ removed: boolean }>>;
  secrets(): Promise<AdminResult<{ secrets: NodeSecretView[] }>>;
  setSecret(
    input: { name: string; value: string; expires_at?: number | null },
    by: string,
  ): Promise<AdminResult<{ secret: NodeSecretView }>>;
  removeSecret(name: string): Promise<AdminResult<{ removed: boolean }>>;
  /** Grant a connector to the node's manager sessions (`manager.connectors` of the registry); `null` takes it away. */
  setManager(
    id: string,
    tools: string[] | undefined | null,
  ): Promise<AdminResult<{ connector: NodeConnectorView }>>;
  /** The connectors as one project sees them: each with its facts there, its grant included. */
  ofProject(project: string): Promise<AdminResult<{ connectors: ConnectorInfo[] }>>;
  /** `by`: who grants it, as a plugin's record names them (`local`, `device <id>`). */
  grant(
    project: string,
    id: string,
    tools?: string[],
    by?: string,
  ): Promise<AdminResult<{ connectors: ConnectorInfo[] }>>;
  revoke(
    project: string,
    id: string,
    by?: string,
  ): Promise<AdminResult<{ connectors: ConnectorInfo[] }>>;
}

export interface NodeConnectorsOptions {
  base: string;
  env: Record<string, string | undefined>;
  rootOf(project: string): Promise<string | undefined>;
  now?: () => Date;
  /** After a change of a secret: the node's redaction takes the new value at once. */
  secretsChanged?: () => Promise<void>;
}

const STATUS: Partial<Record<string, number>> = {
  INVALID_ARGUMENTS: 400,
  CONFIG_INVALID: 422,
  UNSUPPORTED_FORMAT: 422,
  CONNECTOR_UNAVAILABLE: 409,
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

/** The hash of a list of tools as shown: their definitions, in order of name. */
export const toolsHash = (tools: readonly ConnectorTool[]): string =>
  createHash("sha256")
    .update(stableJson([...tools].sort((a, b) => a.name.localeCompare(b.name))))
    .digest("hex");

const byOf = (via: TrustVia): string => (via.kind === "device" ? `device ${via.device}` : via.kind);

export function nodeConnectors(o: NodeConnectorsOptions): NodeConnectors {
  /**
   * A person's change of a connector moves the plugins of an older kodel into their records first (TASK-Y5R7), so a
   * name a record took in is the record's. One that takes access away goes on when the move fails.
   */
  const moved = async (reducing: boolean) => {
    try {
      await writeMigration(o.base, { by: "local" });
    } catch (error) {
      if (!reducing) throw error;
    }
  };
  const store = new ConnectorStore(o.base);
  const nodeSecrets = new NodeSecrets(o.base);
  // The node's own: its secrets only, granted nothing; a probe needs no grant.
  const nodeSource = new LocalConnectorSource({
    store,
    grants: async () => ({}),
    secrets: () => [nodeSecrets],
    env: o.env,
    sandbox: commandSandbox({ stateBase: o.base, env: o.env }),
  });
  const unknownProject = {
    ok: false as const,
    status: 404,
    code: "unknown_project",
    message: "No project is registered under this id.",
  };
  const notFound = (id: string) =>
    new KodelError("INVALID_ARGUMENTS", `no connector "${id}" in the node's catalog`);
  const timeout = () => ({ signal: AbortSignal.timeout(120_000) });

  const placeOf = async (project: string): Promise<ConnectorPlace | undefined> => {
    const root = await o.rootOf(project);
    return root === undefined ? undefined : connectorPlace(root, o.env);
  };
  const viewOf = async (id: string, entry: CatalogEntry): Promise<NodeConnectorView> => {
    const approval = await store.readApproval(id).catch(() => undefined);
    const names = await store.secretNames(id, entry);
    const set = await nodeSecrets.status(names);
    const managerGrant = (await readRegistry(o.base).catch(() => undefined))?.manager?.connectors?.[
      id
    ];
    return {
      id,
      entry,
      secrets: names.map((name) => ({ name, node: set[name] === true })),
      config: await store.configHash(id, entry).catch(() => ""),
      ...(managerGrant === undefined ? {} : { manager: managerGrant.tools ?? "all" }),
      ...(approval === undefined
        ? {}
        : {
            approval: {
              at: approval.approved_at,
              by: byOf(approval.via),
              fits: await store.fits(id, entry, approval),
              tools: approval.tools.length,
              served: servedTools(id, entry, approval).map((t) => t.name),
            },
          }),
    };
  };
  const one = async (id: string): Promise<NodeConnectorView> => {
    const entry = (await store.readCatalog()).connectors[id];
    if (entry === undefined) throw notFound(id);
    return viewOf(id, entry);
  };
  /** The source and scope a probe uses: a project's secrets then the node's, or the node's alone. */
  const sourceFor = async (
    project: string | undefined,
  ): Promise<{ source: LocalConnectorSource; scope: ConnectorScope } | undefined> => {
    if (project === undefined) return { source: nodeSource, scope: { kind: "manager" } };
    const p = await placeOf(project);
    return p === undefined ? undefined : { source: p.source, scope: p.scope };
  };
  const probeOf = async (
    id: string,
    project: string | undefined,
  ): Promise<ConnectorProbeView | undefined> => {
    const entry = (await store.readCatalog()).connectors[id];
    if (entry === undefined) throw notFound(id);
    const at = await sourceFor(project);
    if (at === undefined) return undefined;
    const tools = await at.source.probe(id, at.scope, timeout());
    const before = await store.readApproval(id).catch(() => undefined);
    const t = entry.transport;
    // One reading of a plugin gives both the hash an approval pins and what the person is shown of its code.
    const inspected = t.kind === "plugin" ? await inspectToolsPlugin(id, t, store.base) : undefined;
    const manifest = inspected?.manifest;
    return {
      config:
        inspected === undefined
          ? await store.configHash(id, entry)
          : pluginConfigHash(entry, inspected),
      ...(manifest === undefined
        ? {}
        : {
            plugin: {
              talks_to: networkHosts(manifest),
              ...(manifest.permissions === undefined
                ? {}
                : { permissions: permissionLines(manifest) }),
            },
          }),
      tools: tools.map((t) => {
        const problem = servedToolNameProblem(toolSourceKindOf(entry.transport.kind), id, t.name);
        return problem === undefined ? t : { ...t, problem };
      }),
      tools_hash: toolsHash(tools),
      ...(before === undefined ? {} : { diff: diffTools(before.tools, tools) }),
    };
  };
  const guarded = async <T>(work: () => Promise<AdminResult<T>>): Promise<AdminResult<T>> => {
    try {
      return await work();
    } catch (e) {
      return failure(e);
    }
  };
  const ofProject = async (
    project: string,
  ): Promise<AdminResult<{ connectors: ConnectorInfo[] }>> => {
    const p = await placeOf(project);
    if (p === undefined) return unknownProject;
    return { ok: true, connectors: await connectorStatuses(p) };
  };
  const secretView = async (name: string): Promise<NodeSecretView> => {
    const found = (await nodeSecrets.list()).find((s) => s.name === name);
    if (found === undefined) throw new KodelError("INVALID_ARGUMENTS", `${name} was not kept`);
    return {
      name: found.name,
      set_by: found.set_by,
      set_at: found.set_at,
      ...(found.expires_at === undefined ? {} : { expires_at: found.expires_at }),
    };
  };

  return {
    list: () =>
      guarded(async () => {
        const catalog = await store.readCatalog();
        const connectors: NodeConnectorView[] = [];
        for (const [id, entry] of Object.entries(catalog.connectors))
          connectors.push(await viewOf(id, entry));
        const managers = (await readRegistry(o.base).catch(() => undefined))?.manager?.connectors;
        for (const [name, record] of await recordConnectors(o.base)) {
          if (catalog.connectors[name] !== undefined) continue;
          const grant = managers?.[name];
          connectors.push({
            id: name,
            entry: {
              ...(record.connector?.title === undefined ? {} : { title: record.connector.title }),
              transport: { kind: "plugin", from: record.source.from },
            } as CatalogEntry,
            secrets: [],
            config: "",
            plugin: record.plugin,
            ...(grant === undefined ? {} : { manager: grant.tools ?? "all" }),
          });
        }
        return { ok: true, connectors };
      }),
    put: (id, entry) =>
      guarded(async () => {
        await moved(false);
        await store.put(id, entry);
        // A changed entry is no longer the one approved: what runs of it stops (part 4).
        await pluginPool.close(id, undefined, { revoked: true });
        return { ok: true, connector: await one(id) };
      }),
    remove: (id) =>
      guarded(async () => {
        await moved(true);
        const removed = await store.remove(id);
        await pluginPool.close(id, undefined, { revoked: true });
        return { ok: true, removed };
      }),
    probe: (id, project) =>
      guarded(async () => {
        const probe = await probeOf(id, project);
        return probe === undefined ? unknownProject : { ok: true, probe };
      }),
    approve: (id, shown, caller, project) =>
      guarded(async () => {
        await moved(false);
        // The node lists the tools again: what it records is what the person was shown, or nothing.
        const probe = await probeOf(id, project);
        if (probe === undefined) return unknownProject;
        if (probe.config !== shown.config || probe.tools_hash !== shown.tools_hash) {
          return {
            ok: false,
            status: 409,
            code: "connector_changed",
            message: `connector "${id}" or its tools changed since they were shown; look at them again before approving`,
          };
        }
        const via: TrustVia = caller.local
          ? { kind: "local" }
          : { kind: "device", device: caller.device };
        await store.approve(
          id,
          { config: probe.config, tools: probe.tools.map(({ problem: _p, ...t }) => t) },
          via,
          o.now?.() ?? new Date(),
        );
        return { ok: true, connector: await one(id) };
      }),
    unapprove: (id) =>
      guarded(async () => {
        await moved(true);
        const removed = await store.unapprove(id);
        // Its processes stop now, with the calls they have; no call starts them again (part 4).
        await pluginPool.close(id, undefined, { revoked: true });
        return { ok: true, removed };
      }),
    secrets: () =>
      guarded(async () => ({
        ok: true,
        secrets: (await nodeSecrets.list()).map((s) => ({
          name: s.name,
          set_by: s.set_by,
          set_at: s.set_at,
          ...(s.expires_at === undefined ? {} : { expires_at: s.expires_at }),
        })),
      })),
    setSecret: (input, by) =>
      guarded(async () => {
        const problem = secretNameProblem(input.name);
        if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
        await nodeSecrets.set(input.name, {
          value: input.value,
          ...(input.expires_at === undefined ? {} : { expires_at: input.expires_at }),
          by,
          at: (o.now?.() ?? new Date()).getTime(),
        });
        await o.secretsChanged?.();
        return { ok: true, secret: await secretView(input.name) };
      }),
    removeSecret: (name) =>
      guarded(async () => {
        const removed = await nodeSecrets.remove(name);
        await o.secretsChanged?.();
        return { ok: true, removed };
      }),
    setManager: (id, tools) =>
      guarded(async () => {
        await moved(false);
        // A plugin's tools go by its record's connector name (TASK-Y5R7): the manager is granted them by it too.
        const record = await recordNamed(o.base, id);
        if (record === undefined) await one(id);
        await setManagerConnectorGrant(
          o.base,
          id,
          tools === null ? undefined : tools === undefined || tools.length === 0 ? {} : { tools },
        );
        return {
          ok: true,
          connector:
            record === undefined
              ? await one(id)
              : {
                  id,
                  entry: {
                    transport: { kind: "plugin", from: record.source.from },
                  } as CatalogEntry,
                  secrets: [],
                  config: "",
                  ...(tools === null
                    ? {}
                    : { manager: tools === undefined || tools.length === 0 ? "all" : tools }),
                },
        };
      }),
    ofProject: (project) => guarded(() => ofProject(project)),
    grant: (project, id, tools, by) =>
      guarded(async () => {
        await moved(false);
        const p = await placeOf(project);
        if (p === undefined) return unknownProject;
        await grantConnector(p, id, tools === undefined || tools.length === 0 ? {} : { tools }, by);
        return ofProject(project);
      }),
    revoke: (project, id, by) =>
      guarded(async () => {
        await moved(true);
        const p = await placeOf(project);
        if (p === undefined) return unknownProject;
        await revokeConnector(p, id, by);
        // The project's process of it stops now (part 4); the grant is read again at its next call.
        await pluginPool.close(id, project, { revoked: true });
        return ofProject(project);
      }),
  };
}
