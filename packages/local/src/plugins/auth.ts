/**
 * The sign-ins of a plugin of api 2 as the runtime asks for them (part 3 calls, part 2 implements): the header a
 * `fetch(url, { auth })` carries, and `ctx.auth.status` / `ctx.auth.token`. The plugin never sees a token of the node's
 * own sign-ins (`provider: github`): the node sets the header itself, and only for that provider's hosts.
 *
 * Until part 2 lands the node refuses every sign-in (`refusingPluginAuth`), so a plugin that asks for one fails with a
 * clear code instead of sending a request without it.
 */
import { KodelError } from "@kodel-ai/pipeline-core";

export interface PluginAuthStatus {
  signed_in: boolean;
  account?: string;
  expires_at?: string;
  scopes?: string[];
}

export interface PluginAuth {
  /**
   * The header for `fetch(url, { auth: name })`, asked for every hop after the url passed `permissions.network`.
   * Throws `PLUGIN_SIGNED_OUT` (nobody signed in), `PLUGIN_PERMISSION_DENIED` (a name the manifest does not declare, a
   * host the sign-in is not for).
   */
  header(
    plugin: string,
    project: string,
    name: string,
    url: string,
  ): Promise<{ name: string; value: string }>;
  status(plugin: string, project: string, name: string): Promise<PluginAuthStatus>;
  token(
    plugin: string,
    project: string,
    name: string,
    opts?: Record<string, unknown>,
  ): Promise<string>;
}

const unsupported = (plugin: string) =>
  new KodelError(
    "PLUGIN_UNSUPPORTED",
    `${plugin}: this kodel has no sign-ins for plugins yet`,
    undefined,
    { plugin },
  );

/** The node's answer until sign-ins exist: every one is refused. */
export const refusingPluginAuth: PluginAuth = {
  async header(plugin) {
    throw unsupported(plugin);
  },
  async status(plugin) {
    throw unsupported(plugin);
  },
  async token(plugin) {
    throw unsupported(plugin);
  },
};
