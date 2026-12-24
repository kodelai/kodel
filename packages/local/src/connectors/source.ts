/**
 * The `local` source of connectors (TASK-YX58): the node's catalog, the person's approvals, the projects' grants and
 * the secrets of the project and of the node. It implements `ConnectorSource`: what a scope may see and call, and a
 * channel for the calls. A connector is served only when it is in the catalog, approved as it stands, granted to the
 * scope, and its secrets are set; then only the tools the person approved whose definition the server still gives
 * the same way (a changed tool is not served until the person approves it again).
 *
 * The tools of a plugin with one record (TASK-Y5R7, task 6) are served under the record's connector name: trusted
 * with the plugin (no approval of their own), turned on in a project by its `tools` part with the part's masks, for
 * the manager by its grant of that name; the record's masks hold everywhere. Its code is read again and checked
 * against the record before it is served.
 */

import {
  type CallOptions,
  type CatalogEntry,
  CONNECTOR_APPROVAL_VERSION,
  type ConnectorApproval,
  type ConnectorChannel,
  type ConnectorFacts,
  type ConnectorGrant,
  type ConnectorInfo,
  type ConnectorScope,
  type ConnectorSource,
  type ConnectorTool,
  DEFAULT_CONNECTOR_TIMEOUT_S,
  diffTools,
  filterTools,
  KodelError,
  type ProcessSandbox,
  servedToolNameProblem,
  toolSourceKindOf,
} from "@kodel-ai/pipeline-core";
import { effectiveOptions, type PluginRecord } from "@kodel-ai/pipeline-core/plugins";
import { type DynamicToolsKeeper, dynamicTools } from "../plugins/dynamic-tools";
import { InstalledPlugins } from "../plugins/installed-store";
import {
  type RecordCode,
  recordCode,
  recordFolder,
  recordProjectKey,
  recordSourceKey,
  recordStamp,
} from "../plugins/record-code";
import type { PluginRunResolver } from "../plugins/run-context";
import type { Sidecar, SidecarSession } from "../plugins/sidecar";
import { sidecarInstallProblem } from "../plugins/sidecar-install";
import type { ProjectSecrets } from "../project-secrets";
import { noneSandbox } from "../sandbox";
import { connectMcp, type McpConnection, scrubSecrets } from "./client";
import {
  connectToolsPlugin,
  dynamicConnectorTools,
  inspectToolsPlugin,
  pluginConfigHash,
  pluginTools,
} from "./plugin";
import { recordConnectors } from "./records";
import type { ConnectorStore } from "./store";

export interface LocalConnectorSourceInput {
  store: ConnectorStore;
  /** The person's grants to a scope (a project's settings; the manager's block of the registry). */
  grants(scope: ConnectorScope): Promise<Readonly<Record<string, ConnectorGrant>>>;
  /** Where the scope's secrets are looked up, in order (the project's, then the node's). */
  secrets(scope: ConnectorScope): readonly ProjectSecrets[];
  /** For a stdio connector's `PATH`, `HOME`, `LANG` and `TMPDIR`. */
  env?: Record<string, string | undefined>;
  /** Opens a connection; the MCP SDK's client by default (tests give a fake). */
  connect?: typeof connectMcp;
  /** The node's sandbox a stdio connector starts in (TASK-M4CA); absent: none. */
  sandbox?: () => ProcessSandbox;
  /** The dynamic tool lists of the plugins' processes (part 8); the module's own by default. */
  dynamic?: DynamicToolsKeeper;
  /** The run of a plugin's call made on a run's step (its `ctx.run`); absent where no run is served. */
  pluginRuns?: PluginRunResolver;
  /** The agent's session the server serves, where the plugins' sidecars run; absent where it serves none. */
  sidecar?: SidecarSession;
}

/** How long a plugin that could not give its first dynamic list is left before it is started again to ask. */
const DYNAMIC_RETRY_MS = 60_000;

/** The process key of a scope: a project's id, or `@manager` (no project id starts with `@`). */
const processProject = (scope: ConnectorScope): string =>
  scope.kind === "project" ? scope.project : "@manager";

/** The tools of an approval the entry's own masks let through and an engine can name. */
export function servedTools(
  id: string,
  entry: CatalogEntry,
  approval: ConnectorApproval,
): ConnectorTool[] {
  const allowed = new Set(
    filterTools(
      approval.tools.map((t) => t.name),
      entry.tools?.allow,
    ),
  );
  const kind = toolSourceKindOf(entry.transport.kind);
  return approval.tools.filter(
    (t) => allowed.has(t.name) && servedToolNameProblem(kind, id, t.name) === undefined,
  );
}

/** A connector as one scope has it now. */
interface Item {
  entry: CatalogEntry;
  /** What the person trusted of it: the approval, or the trust of its plugin's record; undefined for none. */
  approval: ConnectorApproval | undefined;
  /** Whether that holds for the entry and its code as they are now. */
  fits: boolean;
  /** Served from a plugin's record: its code as checked, or why it does not hold in this scope. */
  record?: { record: PluginRecord; code: RecordCode };
}

export class LocalConnectorSource implements ConnectorSource {
  readonly kind = "local";
  /** Whether the plugin an approval pins declares `dynamic_tools`, by the approval's config hash (it pins the manifest). */
  private readonly dynamicByConfig = new Map<string, boolean>();
  /** When a plugin last failed to give a first list, by process key: it is not started again for every call. */
  private readonly dynamicFailedAt = new Map<string, number>();

  constructor(private readonly input: LocalConnectorSourceInput) {}

  private get keeper(): DynamicToolsKeeper {
    return this.input.dynamic ?? dynamicTools;
  }

  private get base(): string {
    return this.input.store.base;
  }

  /** The connectors of the catalog and of the records, by name: a record's name hides a catalog entry of it. */
  private async names(): Promise<{
    catalog: Record<string, CatalogEntry>;
    records: Map<string, PluginRecord>;
  }> {
    const catalog = { ...(await this.input.store.readCatalog()).connectors };
    const records = await recordConnectors(this.base);
    for (const name of records.keys()) delete catalog[name];
    return { catalog, records };
  }

  private async itemOf(
    id: string,
    scope: ConnectorScope,
    names?: Awaited<ReturnType<LocalConnectorSource["names"]>>,
  ): Promise<Item | undefined> {
    const { catalog, records } = names ?? (await this.names());
    const record = records.get(id);
    if (record !== undefined) return this.recordItem(id, record, scope);
    const entry = catalog[id];
    if (entry === undefined) return undefined;
    const approval = await this.input.store.readApproval(id).catch(() => undefined);
    return { entry, approval, fits: await this.input.store.fits(id, entry, approval) };
  }

  /** A record's tools as the scope has them: its part in the project (none for the manager), its code checked. */
  private async recordItem(id: string, record: PluginRecord, scope: ConnectorScope): Promise<Item> {
    const at =
      scope.kind === "project" ? { project: scope.project, part: "tools" as const } : undefined;
    const code = await recordCode(this.base, record, at);
    const source = record.source.from;
    const transportFrom =
      source.startsWith("builtin:") || source.startsWith("plugin:")
        ? source
        : recordFolder(this.base, record);
    const c = record.connector;
    const entry: CatalogEntry = {
      transport: {
        kind: "plugin",
        from: transportFrom,
        options: at === undefined ? (record.options ?? {}) : effectiveOptions(record, at.project),
      },
      ...(c?.title === undefined ? {} : { title: c.title }),
      ...(c?.timeout_s === undefined ? {} : { timeout_s: c.timeout_s }),
      ...(c?.log === undefined ? {} : { log: c.log }),
      ...(c?.allow === undefined ? {} : { tools: { allow: c.allow } }),
    };
    if (!code.ok) return { entry, approval: undefined, fits: false, record: { record, code } };
    const approval: ConnectorApproval = {
      v: CONNECTOR_APPROVAL_VERSION,
      connector: id,
      config: pluginConfigHash(entry, code.inspected),
      transport: entry.transport,
      tools: pluginTools(code.inspected.manifest),
      approved_at: record.trust?.trusted_at ?? new Date(0).toISOString(),
      via: record.trust?.via ?? { kind: "local" },
    };
    return { entry, approval, fits: true, record: { record, code } };
  }

  /** The grants of a scope: a record's name is turned on in a project by its `tools` part, never by a grant. */
  private async grantsOf(
    scope: ConnectorScope,
    records: Map<string, PluginRecord>,
  ): Promise<Readonly<Record<string, ConnectorGrant>>> {
    const grants = { ...(await this.input.grants(scope)) };
    if (scope.kind !== "project") return grants;
    for (const [name, record] of records) {
      delete grants[name];
      const part = record.projects[scope.project]?.parts.tools;
      if (part?.on === true) grants[name] = part.allow === undefined ? {} : { tools: part.allow };
    }
    return grants;
  }

  /**
   * Why an installed plugin whose tools all run in its sidecar cannot run it on this node: the sandbox mode it says
   * nothing of (or `docker`, not supported yet), or its install missing. Undefined when it can, or when it is not such
   * a plugin.
   */
  private async sidecarProblem(id: string, item: Item): Promise<string | undefined> {
    const code = item.record?.code;
    if (code?.ok !== true) return undefined;
    const manifest = code.inspected.manifest;
    const decl = manifest.sidecar;
    const tools = manifest.tools ?? [];
    if (decl === undefined || tools.length === 0 || tools.some((t) => t.runs_in !== "sidecar")) {
      return undefined;
    }
    if (code.off.includes("sidecar")) return "its permission sidecar is turned off (Plugins)";
    let mode: string;
    try {
      mode = (this.input.sandbox?.() ?? noneSandbox).mode;
    } catch (error) {
      return `the node's sandbox is not available: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (mode === "docker") return "its sidecar does not run in the docker sandbox yet";
    if (decl.sandbox[mode as "none" | "disk"] === undefined) {
      return `its sidecar says nothing of the ${mode} sandbox`;
    }
    return sidecarInstallProblem({
      base: this.base,
      plugin: code.record.plugin,
      code: code.inspected.tree.hash,
      decl,
    });
  }

  /** Whether a plugin connector, as approved, gives dynamic tools. */
  private async isDynamic(id: string, item: Item, approval: ConnectorApproval): Promise<boolean> {
    if (item.entry.transport.kind !== "plugin") return false;
    const code = item.record?.code;
    if (code?.ok === true) {
      return code.inspected.manifest.dynamic_tools === true;
    }
    const known = this.dynamicByConfig.get(approval.config);
    if (known !== undefined) return known;
    const inspected = await inspectToolsPlugin(id, item.entry.transport, this.base).catch(
      () => undefined,
    );
    // A plugin that cannot be read is taken as not dynamic for this approval (not read again at every call).
    if (inspected === undefined) {
      this.dynamicByConfig.set(approval.config, false);
      return false;
    }
    const dynamic = inspected.manifest.dynamic_tools === true;
    this.dynamicByConfig.set(approval.config, dynamic);
    return dynamic;
  }

  /** The secrets an item reads, by name: the entry's (a plugin's secrets are options the node keeps, not these). */
  private async secretNames(id: string, item: Item): Promise<string[]> {
    if (item.record?.code?.ok === true) return [];
    return this.input.store.secretNames(id, item.entry);
  }

  /**
   * The dynamic tools of a ready plugin connector for a scope, as the entry's own masks let them through: the list the
   * node keeps, or, when it has none yet and `start` (never for the facts, which every call reads), the list its
   * process gives now, which starts it. None when it cannot start.
   */
  private async dynamicToolsOf(
    id: string,
    item: Item,
    scope: ConnectorScope,
    values: Record<string, string>,
    start: boolean,
  ): Promise<ConnectorTool[]> {
    const key = { plugin: id, project: processProject(scope) };
    let list = this.keeper.current(key);
    if (list === undefined && !start) return [];
    const failedKey = `${key.plugin}\u0000${key.project}`;
    const failed = this.dynamicFailedAt.get(failedKey);
    if (list === undefined && (failed === undefined || Date.now() - failed > DYNAMIC_RETRY_MS)) {
      const connection = await this.connection(id, item, scope, values).catch(() => undefined);
      await connection?.listTools().catch(() => undefined);
      await connection?.close().catch(() => undefined);
      list = this.keeper.current(key);
      if (list === undefined) this.dynamicFailedAt.set(failedKey, Date.now());
      else this.dynamicFailedAt.delete(failedKey);
    }
    const tools = dynamicConnectorTools(list?.tools ?? []);
    const allowed = new Set(
      filterTools(
        tools.map((t) => t.name),
        item.entry.tools?.allow,
      ),
    );
    return tools.filter((t) => allowed.has(t.name));
  }

  private async secretValues(
    scope: ConnectorScope,
    names: readonly string[],
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const store of this.input.secrets(scope)) {
      const missing = names.filter((n) => out[n] === undefined);
      if (missing.length === 0) break;
      // `{}`: never the node's environment; a connector's secret is kept by the node.
      Object.assign(out, await store.valuesFor(missing, {}));
    }
    return out;
  }

  private async factsOf(
    id: string,
    item: Item,
    scope: ConnectorScope,
    grants: Readonly<Record<string, ConnectorGrant>>,
  ): Promise<ConnectorFacts> {
    const grant = grants[id];
    const granted = grant === undefined ? undefined : (grant.tools ?? "all");
    const approval = item.approval;
    if (!item.fits || approval === undefined) {
      const code = item.record?.code;
      return {
        id,
        state: "untrusted",
        tools: [],
        grant: granted,
        detail:
          code !== undefined && !code.ok
            ? code.reason
            : `the person approves it: kodel connector approve ${id}`,
      };
    }
    const served = servedTools(id, item.entry, approval);
    const tools = served.map((t) => t.name);
    const kind = toolSourceKindOf(item.entry.transport.kind);
    const explicit = served.filter((t) => t.explicit === true).map((t) => t.name);
    const more = { kind, ...(explicit.length === 0 ? {} : { explicit }) };
    const names = await this.secretNames(id, item);
    const values = await this.secretValues(scope, names);
    const missing = names.filter((n) => values[n] === undefined);
    if (missing.length > 0) {
      return {
        id,
        state: "needs_secret",
        tools,
        grant: granted,
        detail: `not set: ${missing.join(", ")} (kodel secret set ${missing[0]})`,
        ...more,
      };
    }
    // A plugin whose tools all run beside the agent cannot serve one until its sidecar can run on this node: a run that
    // needs it does not start (`CONNECTOR_UNAVAILABLE`), and the person reads what to do.
    const sidecar = await this.sidecarProblem(id, item);
    if (sidecar !== undefined) {
      return { id, state: "unavailable", tools, grant: granted, detail: sidecar, ...more };
    }
    // Dynamic tools (part 8) are not approved one by one: trusting the plugin agreed to them. A scope it is not granted
    // to never starts it to list them.
    if (await this.isDynamic(id, item, approval)) {
      if (granted !== undefined) {
        for (const t of await this.dynamicToolsOf(id, item, scope, values, false))
          if (!tools.includes(t.name)) tools.push(t.name);
      }
      return { id, state: "ready", tools, grant: granted, ...more, dynamic: true };
    }
    return { id, state: "ready", tools, grant: granted, ...more };
  }

  async list(scope: ConnectorScope, _o: CallOptions): Promise<ConnectorInfo[]> {
    const names = await this.names();
    const grants = await this.grantsOf(scope, names.records);
    const out: ConnectorInfo[] = [];
    for (const id of [...Object.keys(names.catalog), ...names.records.keys()]) {
      const item = await this.itemOf(id, scope, names);
      if (item === undefined) continue;
      out.push({
        id,
        ...(item.entry.title === undefined ? {} : { title: item.entry.title }),
        transport: item.entry.transport.kind,
        source: this.kind,
        facts: await this.factsOf(id, item, scope, grants),
      });
    }
    return out;
  }

  async facts(
    ids: readonly string[],
    scope: ConnectorScope,
    _o: CallOptions,
  ): Promise<ConnectorFacts[]> {
    const names = await this.names();
    const grants = await this.grantsOf(scope, names.records);
    const out: ConnectorFacts[] = [];
    for (const id of ids) {
      const item = await this.itemOf(id, scope, names);
      if (item !== undefined) out.push(await this.factsOf(id, item, scope, grants));
    }
    return out;
  }

  async tools(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorTool[]> {
    const names = await this.names();
    const item = await this.itemOf(id, scope, names);
    const approval = item?.approval;
    if (item === undefined || approval === undefined || !item.fits) return [];
    const grant = (await this.grantsOf(scope, names.records))[id];
    if (grant === undefined) return [];
    const names2 = new Set(
      filterTools(
        servedTools(id, item.entry, approval).map((t) => t.name),
        grant.tools,
      ),
    );
    const approved = approval.tools.filter((t) => names2.has(t.name));
    if (!(await this.isDynamic(id, item, approval))) return approved;
    const [facts] = await this.facts([id], scope, o);
    if (facts?.state !== "ready") return approved;
    const values = await this.secretValues(scope, await this.secretNames(id, item));
    const dynamic = await this.dynamicToolsOf(id, item, scope, values, true);
    const granted = new Set(
      filterTools(
        dynamic.map((t) => t.name),
        grant.tools,
      ),
    );
    return [...approved, ...dynamic.filter((t) => granted.has(t.name) && !names2.has(t.name))];
  }

  /**
   * A connection for one scope: refused (`CONNECTOR_UNAVAILABLE`) unless the connector is ready and granted. The
   * tools it serves are those of `tools` whose definition the server gives now as it did at the approval.
   */
  /**
   * The sidecar of a plugin connector that the host of a workspace runs (`scope: "workspace"`), with the checks of
   * `open`: granted here, ready, approved.
   */
  async workspaceSidecar(id: string, scope: ConnectorScope, o: CallOptions): Promise<Sidecar> {
    const item = await this.itemOf(id, scope);
    const [facts] = await this.facts([id], scope, o);
    if (item === undefined || facts === undefined) {
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" is not in the node's catalog`,
      );
    }
    if (facts.grant === undefined || facts.state !== "ready") {
      const why =
        facts.grant === undefined ? "is not granted here" : `is ${facts.state.replace("_", " ")}`;
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" ${why}${facts.detail === undefined ? "" : ` (${facts.detail})`}`,
      );
    }
    const values = await this.secretValues(scope, await this.secretNames(id, item));
    const connection = (await this.connection(id, item, scope, values)) as Partial<{
      workspaceSidecar(): Promise<Sidecar>;
    }>;
    if (connection.workspaceSidecar === undefined) {
      throw new KodelError("CONNECTOR_UNAVAILABLE", `connector "${id}" has no sidecar`);
    }
    return connection.workspaceSidecar();
  }

  async open(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorChannel> {
    const item = await this.itemOf(id, scope);
    const [facts] = await this.facts([id], scope, o);
    if (item === undefined || facts === undefined) {
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" is not in the node's catalog`,
      );
    }
    if (facts.grant === undefined || facts.state !== "ready") {
      const why =
        facts.grant === undefined ? "is not granted here" : `is ${facts.state.replace("_", " ")}`;
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" ${why}${facts.detail === undefined ? "" : ` (${facts.detail})`}`,
      );
    }
    const entry = item.entry;
    const approval = item.approval;
    const allowed = await this.tools(id, scope, o);
    const values = await this.secretValues(scope, await this.secretNames(id, item));
    const connection = await this.connection(id, item, scope, values);
    // A dynamic tool is served while the plugin's current list has it and the entry's masks and the grant let it
    // through; which of the approved tools are served is settled here, once.
    const grant = facts.grant;
    const dynamicNow =
      approval !== undefined &&
      connection.servesNow !== undefined &&
      (await this.isDynamic(id, item, approval))
        ? (tool: string) =>
            connection.servesNow?.(tool) === true &&
            filterTools([tool], entry.tools?.allow).length === 1 &&
            filterTools([tool], grant === "all" ? undefined : grant).length === 1
        : undefined;
    let served: Set<string>;
    try {
      const live = await connection.listTools(o.signal);
      const same = new Set(
        diffTools(
          allowed,
          live.filter((t) => allowed.some((a) => a.name === t.name)),
        ).same,
      );
      served = new Set(allowed.filter((t) => same.has(t.name)).map((t) => t.name));
    } catch (error) {
      await connection.close();
      throw error;
    }
    return channelOf(
      id,
      connection,
      dynamicNow === undefined
        ? served
        : { has: (tool: string) => served.has(tool) || dynamicNow(tool) },
      (entry.timeout_s ?? DEFAULT_CONNECTOR_TIMEOUT_S) * 1000,
      values,
    );
  }

  /** A connection to the connector: a plugin's process, or an MCP server reached over HTTP or started over stdio. */
  private async connection(
    id: string,
    item: Item,
    scope: ConnectorScope,
    values: Record<string, string>,
  ): Promise<McpConnection> {
    const entry = item.entry;
    if (entry.transport.kind === "plugin") {
      const shared = {
        id,
        entry,
        dynamic: this.keeper,
        base: this.base,
        // No project id starts with "@": the manager never shares a project's process.
        project: processProject(scope),
        ...(this.input.sandbox === undefined ? {} : { sandbox: this.input.sandbox }),
        ...(this.input.env === undefined ? {} : { env: this.input.env }),
        ...(this.input.pluginRuns === undefined ? {} : { runs: this.input.pluginRuns }),
        ...(this.input.sidecar === undefined ? {} : { sidecar: this.input.sidecar }),
      };
      const code = item.record?.code;
      if (code !== undefined) {
        if (!code.ok || item.approval === undefined) {
          throw new KodelError(
            "CONNECTOR_UNAVAILABLE",
            `connector "${id}": ${code.ok ? "not trusted" : code.reason}`,
          );
        }
        const record = code.record;
        const at =
          scope.kind === "project" ? { project: scope.project, part: "tools" as const } : undefined;
        const stamp = recordStamp(record, at);
        const installed = new InstalledPlugins(this.base);
        return connectToolsPlugin({
          ...shared,
          approved: item.approval.config,
          // Taking the trust away, turning the part off or changing the record stops its process at once.
          stillApproved: async () => {
            const now = await installed.read(record.plugin).catch(() => undefined);
            return now !== undefined && recordStamp(now, at) === stamp;
          },
          record: {
            plugin: record.plugin,
            off: code.off,
            source: recordSourceKey(record),
            project: at === undefined ? "@manager" : await recordProjectKey(this.base, at.project),
          },
        });
      }
      const approval = await this.input.store.readApproval(id).catch(() => undefined);
      if (approval === undefined) {
        throw new KodelError("CONNECTOR_UNAVAILABLE", `connector "${id}" is not approved`);
      }
      return connectToolsPlugin({
        ...shared,
        approved: approval.config,
        // Taking the approval away (or removing the connector) stops its process at once (part 4).
        stillApproved: async () =>
          (await this.input.store.readApproval(id))?.config === approval.config,
      });
    }
    return (this.input.connect ?? connectMcp)({
      id,
      entry,
      secrets: values,
      runDir: this.input.store.runDir(id),
      ...(this.input.sandbox === undefined ? {} : { sandbox: this.input.sandbox }),
      ...(this.input.env === undefined ? {} : { env: this.input.env }),
    });
  }

  /** For the person's `approve` and `doctor`: connect with the scope's secrets (granted or not) and list the tools as they are. */
  async probe(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorTool[]> {
    const item = await this.itemOf(id, scope);
    if (item === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `no connector "${id}" in the catalog (kodel connector ls)`,
      );
    }
    const entry = item.entry;
    // A plugin's tools are its manifest's: nothing of it runs to list them.
    if (entry.transport.kind === "plugin") {
      const code = item.record?.code;
      if (code !== undefined) {
        if (!code.ok)
          throw new KodelError("CONNECTOR_UNAVAILABLE", `connector "${id}": ${code.reason}`);
        return pluginTools(code.inspected.manifest);
      }
      return pluginTools((await inspectToolsPlugin(id, entry.transport, this.base)).manifest);
    }
    const names = await this.secretNames(id, item);
    const values = await this.secretValues(scope, names);
    const missing = names.filter((n) => values[n] === undefined);
    if (missing.length > 0) {
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" needs secrets that are not set: ${missing.join(", ")} (kodel secret set ${missing[0]})`,
      );
    }
    const connection = await this.connection(id, item, scope, values);
    try {
      return await connection.listTools(o.signal);
    } finally {
      await connection.close();
    }
  }
}

function channelOf(
  id: string,
  connection: McpConnection,
  served: { has(tool: string): boolean },
  timeoutMs: number,
  secrets: Readonly<Record<string, string>>,
): ConnectorChannel {
  return {
    async call(tool, args, o) {
      if (!served.has(tool)) {
        throw new KodelError(
          "CONNECTOR_UNAVAILABLE",
          `tool "${tool}" of connector "${id}" is not served: not approved, not granted, or changed since the approval`,
          undefined,
          { connector: id, tool },
        );
      }
      const result = await connection.callTool(tool, args, {
        signal: o.signal,
        timeoutMs,
        ...(o.run === undefined ? {} : { run: o.run }),
      });
      // A server that echoes its own credential never hands it to the agent.
      return JSON.parse(
        scrubSecrets(JSON.stringify(result), jsonEscaped(secrets)),
      ) as typeof result;
    },
    close: () => connection.close(),
  };
}

/** The values, and each as it is written inside a JSON string, so a value with a quote or a backslash is found too. */
function jsonEscaped(secrets: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    out[name] = value;
    out[`${name}#json`] = JSON.stringify(value).slice(1, -1);
  }
  return out;
}
