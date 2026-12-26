/**
 * The plugins of the node's connectors as their secrets and sign-ins see them (parts 2 and 4 of the plugin api): a plugin
 * of tools served as a connector is no task source of a project, yet the person sets its secrets and signs it in with
 * `kodel plugin options <id>` and the node's API, which find a plugin by its manifest's id.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import { PLUGIN_VERSION_REF, parseFrom, pluginSourceKey } from "@kodel-ai/pipeline-core/plugins";
import type { AuthPlugin } from "../plugins/auth-service";
import { InstalledPlugins } from "../plugins/installed-store";
import { recordCode, recordSourceKey } from "../plugins/record-code";
import { inspectToolsPlugin, pluginConfigHash, pluginFolderOf } from "./plugin";
import { ConnectorStore } from "./store";

/**
 * The plugin `plugin` (its manifest's id) of a connector of the node, as the person approved it; undefined when no
 * connector serves it. Refused with `PLUGIN_UNTRUSTED` when the connectors that serve it are not approved as they are.
 */
export async function connectorPluginOf(
  base: string,
  plugin: string,
): Promise<AuthPlugin | undefined> {
  // A plugin with one record keeps its secrets by the record's source, whatever served its tools before.
  const record = await new InstalledPlugins(base).read(plugin).catch(() => undefined);
  if (record !== undefined) {
    const code = await recordCode(base, record);
    if (!code.ok) {
      throw new KodelError("PLUGIN_UNTRUSTED", `plugin "${plugin}": ${code.reason}`, undefined, {
        plugin,
      });
    }
    return { manifest: code.inspected.manifest, source: recordSourceKey(record) };
  }
  const store = new ConnectorStore(base);
  const catalog = await store.readCatalog().catch(() => undefined);
  if (catalog === undefined) return undefined;
  let unapproved: string | undefined;
  for (const [id, entry] of Object.entries(catalog.connectors).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const t = entry.transport;
    if (t.kind !== "plugin") continue;
    let inspected: Awaited<ReturnType<typeof inspectToolsPlugin>>;
    try {
      inspected = await inspectToolsPlugin(id, t, base);
    } catch {
      continue;
    }
    if (inspected.manifest.id !== plugin) continue;
    const approval = await store.readApproval(id).catch(() => undefined);
    if (approval === undefined || approval.config !== pluginConfigHash(entry, inspected)) {
      unapproved = id;
      continue;
    }
    const from =
      PLUGIN_VERSION_REF.exec(t.from) === null
        ? { kind: "folder" as const, path: pluginFolderOf(t) }
        : parseFrom(t.from);
    return { manifest: inspected.manifest, source: pluginSourceKey(from) };
  }
  if (unapproved !== undefined) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `the connector "${unapproved}" of plugin "${plugin}" is not approved as it is: kodel connector approve ${unapproved}`,
      undefined,
      { plugin, command: `kodel connector approve ${unapproved}` },
    );
  }
  return undefined;
}
