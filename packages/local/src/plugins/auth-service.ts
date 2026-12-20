/**
 * The secrets and sign-ins of the plugins of api 2 on the node (docs/plans/plugin_api_design.md, sections 5, 6 and
 * 17): what the plugin runtime asks while a plugin works (`header`, `status`, `token`, `options`, `waits`), and what a
 * person does from the window or a terminal (set a secret, sign in, sign out, their own OAuth app).
 *
 * - A secret is an option field with `"secret": true`: one value for the node (`scope: node`, the default) or one per
 *   project (`scope: project`). The plugin gets it in `ctx.options`; its value is never shown back.
 * - A sign-in of `provider: oauth2` is run by the node with a flow it knows (the device flow today); the tokens are
 *   kept here and renewed before they expire. The plugin asks for a header (`fetch(url, { auth })`) or for the token
 *   itself (`ctx.auth.token`).
 * - A sign-in of `provider: github` is the node's own GitHub sign-in: the plugin never gets that token. The node adds
 *   the header to a request for a GitHub host and refuses any other.
 * - A required secret or sign-in that is not there keeps the plugin from starting (`waits`).
 *
 * The manifest is the one the person trusted, unchanged since (`trustedManifestOf`): a sign-in's addresses and hosts
 * are never read from a file someone changed afterwards. The values are kept per source of the plugin
 * (`pluginSourceKey`): a plugin of the same id from elsewhere never gets them.
 *
 * The values reach the node's redaction through `values`: the node calls `changed` after every write, and before a
 * value is given out that it was not told of (one a terminal wrote).
 */

import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type AuthWait,
  authWaits,
  isGitHubRequest,
  PLUGIN_SECRET_MAX,
  type PluginAuthDecl,
  type PluginManifest,
  type PluginSignInsRecord,
  parseFrom,
  pluginSourceKey,
  runnableFlows,
  type StoredSignIn,
  type StoredSignInClient,
  secretFields,
  secretScope,
  signInHosts,
  TOKEN_WORD,
} from "@kodel-ai/pipeline-core/plugins";
import { githubToken, readGitHubCredential } from "../github-credential";
import { nodeProjectOfFolder } from "../node-roots";
import { readProjectSettings } from "../project-settings";
import type { PluginPlace } from "./admin";
import type { PluginAuth } from "./auth";
import { PluginAuthStore, pluginAuthValues } from "./auth-store";
import {
  type OAuthClient,
  type OAuthNet,
  POLL_MIN_S,
  POLL_UNREACHABLE_MAX,
  pollDeviceToken,
  refreshToken,
  resolveHost,
  SLOW_DOWN_S,
  startDeviceFlow,
  type TokenGranted,
} from "./oauth";
import { pluginPartsOf } from "./record-view";
import type { PluginEntry, PluginStore } from "./store";

/** A token is renewed this long before it expires, so a call made with it has time to end. */
export const PLUGIN_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** After a renewal was tried (given or refused), the next waits this long while the token still works. */
export const PLUGIN_TOKEN_RENEW_PAUSE_MS = 60_000;

export interface AuthStatus {
  signed_in: boolean;
  account?: string;
  /** ISO 8601. */
  expires_at?: string;
  scopes?: string[];
}

export interface SignInFlowView {
  state: "waiting" | "done" | "expired" | "denied" | "failed";
  /** The plugin that asks and the host the person signs in at: the window shows both on the button. */
  plugin: string;
  host: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
  message?: string;
}

export interface SecretFieldView {
  field: string;
  title?: string;
  description?: string;
  scope: "node" | "project";
  required: boolean;
  set: boolean;
  set_by?: string;
  set_at?: number;
}

export interface SignInView {
  name: string;
  provider: string;
  title?: string;
  required: boolean;
  /** Why this kodel cannot use it (a provider it does not know). */
  disabled?: string;
  signed_in: boolean;
  account?: string;
  expires_at?: number;
  scopes?: string[];
  /** The flows of `flows` this kodel runs; empty: "signing in this way comes in a later version". */
  flows: string[];
  /** The hosts of the sign-in's addresses (for `github`, the hosts its header goes to). */
  hosts: string[];
  /** The client id a sign-in uses: the person's own, else the manifest's. */
  client_id?: string;
  client_overridden: boolean;
  client_secret_set: boolean;
  /** The person's own OAuth app was set for other addresses than the manifest names now: it is not used. */
  client_stale?: boolean;
  flow?: SignInFlowView;
}

export interface PluginAuthView {
  plugin: string;
  secrets: SecretFieldView[];
  sign_ins: SignInView[];
  /** What keeps the plugin from starting in this project. */
  waits: AuthWait[];
}

/** A refusal a person's call gets, in the shape of the node's answers. */
export interface AuthFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}
export type AuthResult<T> = ({ ok: true } & T) | AuthFailure;

/** A plugin as its secrets and sign-ins see it: the trusted manifest and where its code comes from. */
export interface AuthPlugin {
  manifest: PluginManifest;
  /** `pluginSourceKey` of its source. */
  source: string;
}

export interface PluginAuthOptions {
  base: string;
  /**
   * The plugin as it runs (or would run) in the project, trusted by the person and unchanged since; undefined when
   * the project has none. Throws `PLUGIN_UNTRUSTED` for one that is not.
   */
  manifestOf: (plugin: string, project: string) => Promise<AuthPlugin | undefined>;
  /** The fetch of the OAuth calls; the node's guarded fetch once the runtime gives one. */
  fetch?: typeof fetch;
  /** The addresses a host name resolves to (none may be internal); the system's resolver when absent. */
  resolve?: (host: string) => Promise<string[]>;
  /**
   * Whether this process renews tokens (default true). A process that is not the node (a terminal's `plugin options`)
   * passes false: it only reads, and the node, which redacts what it gets, is the one to ask for new tokens.
   */
  renew?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The node's GitHub sign-in; its own credential under `base` when absent. */
  github?: {
    token: () => Promise<string | undefined>;
    account?: () => Promise<string | undefined>;
  };
  /** GitHub Enterprise hosts the node's GitHub sign-in is for, besides github.com. */
  githubHosts?: readonly string[];
  /**
   * The fake GitHub of kodel's own tests (`KODEL_GITHUB_API`, given only to the bundled plugin): the sign-in goes to
   * this one origin too, over http on the loopback as it is served.
   */
  githubApi?: string;
  /** Called after every write of a secret or a token: the node redacts the new value at once. */
  changed?: () => Promise<void>;
}

/**
 * The node's secrets and sign-ins of plugins. It is part 3's `PluginAuth` (`auth.ts`, what the runtime calls for
 * `fetch(url, { auth })`, `host.auth.status` and `host.auth.token`) with the person's calls besides.
 */
export interface NodePluginAuth {
  /**
   * The header of a request of the plugin with its sign-in `name` (`fetch(url, { auth })`): `Authorization` with a
   * fresh token, to an https address only. Throws `PLUGIN_SIGNED_OUT`, `PLUGIN_PERMISSION_DENIED` (the node's GitHub
   * sign-in to a host that is not GitHub's, a token over plain http) or `PLUGIN_INVALID` (no such sign-in). Called for
   * every hop of redirects.
   */
  header(
    plugin: string,
    project: string,
    name: string,
    url: string,
  ): Promise<{ name: string; value: string }>;
  status(plugin: string, project: string, name: string): Promise<AuthStatus>;
  /** A fresh token of an `oauth2` sign-in (`ctx.auth.token`); `opts` is a place for later refinements. */
  token(
    plugin: string,
    project: string,
    name: string,
    opts?: Record<string, unknown>,
  ): Promise<string>;
  /** `ctx.options`: the stored options, any secret in them dropped, with the secret fields of the project added. */
  options(
    plugin: string,
    project: string,
    stored: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** What keeps the plugin from starting in the project; empty when it may start. */
  waits(plugin: string, project: string): Promise<AuthWait[]>;
  /** Every secret and token value kept for plugins: what the node redacts. */
  values(): Promise<string[]>;

  // A person's calls (the window, a terminal); `by`: `local`, `terminal` or `device <id>`.
  view(plugin: string, project: string): Promise<AuthResult<{ auth: PluginAuthView }>>;
  setSecret(
    plugin: string,
    project: string,
    field: string,
    value: string,
    by: string,
  ): Promise<AuthResult<{ secret: SecretFieldView }>>;
  removeSecret(
    plugin: string,
    project: string,
    field: string,
  ): Promise<AuthResult<{ removed: boolean }>>;
  signIn(
    plugin: string,
    project: string,
    name: string,
    by: string,
  ): Promise<AuthResult<{ flow: SignInFlowView }>>;
  signOut(plugin: string, project: string, name: string): Promise<AuthResult<{ removed: boolean }>>;
  /**
   * The person's own OAuth app for a sign-in; `null` for a key takes it away. It is kept with the sign-in's addresses
   * of now; a change of the client id ends the sign-in made with the other.
   */
  setClient(
    plugin: string,
    project: string,
    name: string,
    client: { client_id?: string | null; client_secret?: string | null },
    by: string,
  ): Promise<AuthResult<{ sign_in: SignInView }>>;
  /** Resolves when the sign-ins under way have ended; for tests. */
  settled(): Promise<void>;
}

const fail = (status: number, code: string, message: string): AuthFailure => ({
  ok: false,
  status,
  code,
  message,
});

const STATUS_OF_CODE: Record<string, number> = {
  PLUGIN_NOT_FOUND: 404,
  INVALID_ARGUMENTS: 422,
  PLUGIN_INVALID: 422,
  PLUGIN_API_UNSUPPORTED: 422,
  CONFIG_INVALID: 422,
  PLUGIN_PERMISSION_DENIED: 403,
  UNSUPPORTED_FORMAT: 409,
  PLUGIN_UNTRUSTED: 409,
};

/** The answer of a person's call for an error: a refusal with kodel's code, else the node's own words. */
function failure(e: unknown): AuthFailure {
  if (e instanceof KodelError) {
    return fail(STATUS_OF_CODE[e.code] ?? 502, e.code.toLowerCase(), e.message);
  }
  // A lock that waited too long, a file that could not be written: never the error's own text, which names paths.
  return fail(
    500,
    "internal",
    "the node could not keep the plugin's secrets and sign-ins now: try again",
  );
}

const signedOut = (plugin: string, decl: PluginAuthDecl) =>
  new KodelError(
    "PLUGIN_SIGNED_OUT",
    `plugin "${plugin}": sign in to ${decl.title ?? decl.name} on the plugin's screen`,
    undefined,
    { plugin, sign_in: decl.name },
  );

/** An entry of a record by a name, never one an object has of its own (`constructor`). */
const own = <T>(map: Record<string, T> | undefined, key: string): T | undefined =>
  map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

/** The person's own OAuth app, when it was set for the addresses the manifest names now. */
const ownClient = (
  decl: PluginAuthDecl,
  r: PluginSignInsRecord,
): { client: StoredSignInClient | undefined; stale: boolean } => {
  const kept = own(r.clients, decl.name);
  if (kept === undefined) return { client: undefined, stale: false };
  const same = kept.token_url === (decl.token_url ?? "") && kept.device_url === decl.device_url;
  return same ? { client: kept, stale: false } : { client: undefined, stale: true };
};

/** Those told when a process wrote a secret or a token with no `changed` of its own: the node redacts them. */
const authListeners = new Set<() => unknown>();

/** Be told of every write of a plugin's secret or token in this process (the node refreshes its redaction). */
export function onPluginAuthChanged(listener: () => unknown): () => void {
  authListeners.add(listener);
  return () => authListeners.delete(listener);
}

const notifyAuthChanged = async (): Promise<void> => {
  for (const listener of authListeners) await Promise.resolve(listener()).catch(() => undefined);
};

interface Flow {
  view: SignInFlowView;
  done: Promise<void>;
}

/**
 * Whether a url is of the origin of `api`, the fake GitHub of kodel's own tests: on the loopback only, so a variable
 * of the node's environment never sends the sign-in to another machine.
 */
export function sameOrigin(url: string, api: string | undefined): boolean {
  if (api === undefined || api === "") return false;
  try {
    const fake = new URL(api);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(fake.hostname)) return false;
    return new URL(url).origin === fake.origin;
  } catch {
    return false;
  }
}

export function createPluginAuth(o: PluginAuthOptions): NodePluginAuth {
  const net: OAuthNet = { fetch: o.fetch ?? fetch, resolve: o.resolve ?? resolveHost };
  const renews = o.renew !== false;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const github = o.github ?? {
    token: () => githubToken(o.base).catch(() => undefined),
    account: async () => (await readGitHubCredential(o.base).catch(() => undefined))?.login,
  };
  const githubHosts = ["github.com", ...(o.githubHosts ?? [])];
  const flows = new Map<string, Flow>();
  const starting = new Set<string>();
  const renewing = new Map<string, Promise<StoredSignIn | undefined>>();
  const triedAt = new Map<string, number>();
  const readKnown = async () => new Set(await pluginAuthValues(o.base).catch(() => []));
  /**
   * The values the node's redaction was last told of: those there were when this was made (the node redacts them at
   * its start), then those after each `changed`.
   */
  let known: Promise<Set<string>> = readKnown();
  const changed = async () => {
    await (o.changed ?? notifyAuthChanged)().catch(() => undefined);
    known = readKnown();
    await known;
  };
  /** Before a value is given out: the node redacts it, else it is told first. */
  const told = async (values: Iterable<string>): Promise<void> => {
    const seen = await known;
    for (const v of values) {
      if (!seen.has(v)) return changed();
    }
  };

  const pluginOf = async (plugin: string, project: string): Promise<AuthPlugin> => {
    const p = await o.manifestOf(plugin, project);
    if (p === undefined) {
      throw new KodelError("PLUGIN_NOT_FOUND", `the project has no plugin "${plugin}"`);
    }
    if (p.manifest.api < 2) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${plugin}" is of api 1: its secrets are the project's secrets by the names of its env`,
      );
    }
    return p;
  };
  const storeOf = (plugin: string, p: AuthPlugin) => new PluginAuthStore(o.base, plugin, p.source);
  const keyOf = (plugin: string, p: AuthPlugin, name: string) =>
    `${plugin}\u0000${p.source}\u0000${name}`;

  const declOf = (m: PluginManifest, name: string): PluginAuthDecl => {
    const decl = (m.auth ?? []).find((a) => a.name === name);
    if (decl === undefined) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${m.id}" declares no sign-in ${JSON.stringify(name)} in auth`,
        undefined,
        { plugin: m.id },
      );
    }
    if (decl.disabled !== undefined) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${m.id}": this kodel cannot use sign-in ${name}: ${decl.disabled}`,
        undefined,
        { plugin: m.id },
      );
    }
    return decl;
  };

  const clientOf = (decl: PluginAuthDecl, r: PluginSignInsRecord): OAuthClient | undefined => {
    const { client } = ownClient(decl, r);
    const id = client?.client_id ?? decl.client_id;
    if (id === undefined) return undefined;
    return {
      client_id: id,
      ...(client?.client_secret === undefined ? {} : { client_secret: client.client_secret }),
    };
  };

  const expired = (s: StoredSignIn, at: number) => s.expires_at !== undefined && at >= s.expires_at;
  const due = (s: StoredSignIn, at: number) =>
    s.expires_at !== undefined && at >= s.expires_at - PLUGIN_TOKEN_REFRESH_MARGIN_MS;

  const fromGrant = (
    t: TokenGranted,
    decl: PluginAuthDecl,
    client: OAuthClient,
    before: StoredSignIn | undefined,
    by: string,
    at: number,
  ): StoredSignIn => {
    const refresh = t.refresh_token ?? before?.refresh_token;
    return {
      access_token: t.access_token,
      token_type: t.token_type,
      ...(refresh === undefined ? {} : { refresh_token: refresh }),
      ...(t.expires_in === undefined ? {} : { expires_at: at + t.expires_in * 1000 }),
      scopes: t.scopes ?? before?.scopes ?? decl.scopes ?? [],
      ...(before?.account === undefined ? {} : { account: before.account }),
      client_id: client.client_id,
      token_url: decl.token_url ?? "",
      set_by: before?.set_by ?? by,
      set_at: before?.set_at ?? at,
    };
  };

  /** Renew the tokens under the file's lock; what is kept after it (undefined: signed out or expired for good). */
  const renew = async (
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
  ): Promise<StoredSignIn | undefined> => {
    let wrote = false;
    const result = await storeOf(plugin, p).changeSignIns(async (r) => {
      const kept = own(r.sign_ins, decl.name);
      if (kept === undefined) return { value: undefined, write: false };
      // Another process may have renewed it while this one waited for the lock.
      if (!due(kept, now())) return { value: kept, write: false };
      const client = clientOf(decl, r);
      const usable =
        kept.refresh_token !== undefined &&
        client !== undefined &&
        client.client_id === kept.client_id &&
        kept.token_url === decl.token_url;
      const renewed = usable
        ? await refreshToken(kept.token_url, client, kept.refresh_token as string, net)
        : undefined;
      if (renewed === undefined || client === undefined) {
        return { value: expired(kept, now()) ? undefined : kept, write: false };
      }
      const next = fromGrant(renewed, decl, client, kept, kept.set_by, now());
      r.sign_ins[decl.name] = next;
      wrote = true;
      return { value: next, write: true };
    });
    if (wrote) await changed();
    return result;
  };

  /**
   * The tokens of an `oauth2` sign-in, renewed first when they are about to expire (by the node only, and at most
   * once a `PLUGIN_TOKEN_RENEW_PAUSE_MS` while they still work); undefined: signed out.
   */
  const current = async (
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
  ): Promise<StoredSignIn | undefined> => {
    const kept = own((await storeOf(plugin, p).readSignIns()).sign_ins, decl.name);
    if (kept === undefined) return undefined;
    if (kept.token_url !== decl.token_url) return undefined; // the manifest now names another service
    const at = now();
    if (!due(kept, at)) return kept;
    const key = keyOf(plugin, p, decl.name);
    const paused =
      at - (triedAt.get(key) ?? Number.NEGATIVE_INFINITY) < PLUGIN_TOKEN_RENEW_PAUSE_MS;
    if (!renews || (paused && !expired(kept, at))) return expired(kept, at) ? undefined : kept;
    let running = renewing.get(key);
    if (running === undefined) {
      triedAt.set(key, at);
      running = renew(plugin, p, decl).finally(() => renewing.delete(key));
      renewing.set(key, running);
    }
    const after = await running;
    return after !== undefined && !expired(after, now()) ? after : undefined;
  };

  const tokenType = (t: string) => (t.toLowerCase() === "bearer" ? "Bearer" : t);

  const keptSecret = (
    r: Awaited<ReturnType<PluginAuthStore["readSecrets"]>>,
    m: PluginManifest,
    project: string,
    field: string,
  ) =>
    secretScope(m, field) === "project" ? own(own(r.projects, project), field) : own(r.node, field);

  const secretValues = async (
    plugin: string,
    project: string,
    p: AuthPlugin,
  ): Promise<Record<string, string>> => {
    const record = await storeOf(plugin, p).readSecrets();
    const out: Record<string, string> = {};
    for (const field of secretFields(p.manifest.options)) {
      const kept = keptSecret(record, p.manifest, project, field);
      if (kept !== undefined) out[field] = kept.value;
    }
    return out;
  };

  const signedInTo = async (
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
  ): Promise<boolean> => {
    if (decl.disabled !== undefined) return false;
    if (decl.provider === "github") return (await github.token()) !== undefined;
    if (decl.provider === "oauth2") return (await current(plugin, p, decl)) !== undefined;
    return false;
  };

  const waitsOf = async (plugin: string, project: string, p: AuthPlugin) => {
    const set = await secretValues(plugin, project, p);
    const signed = new Map<string, boolean>();
    for (const decl of p.manifest.auth ?? []) {
      if (decl.required) signed.set(decl.name, await signedInTo(plugin, p, decl));
    }
    return authWaits(p.manifest, {
      secretSet: (field) => Object.hasOwn(set, field),
      signedIn: (name) => signed.get(name) === true,
    });
  };

  const statusOf = async (
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
  ): Promise<AuthStatus & { expires_ms?: number }> => {
    if (decl.provider === "github") {
      const token = await github.token();
      if (token === undefined) return { signed_in: false };
      const account = await github.account?.();
      return { signed_in: true, ...(account === undefined ? {} : { account }) };
    }
    const kept = await current(plugin, p, decl);
    if (kept === undefined) return { signed_in: false };
    return {
      signed_in: true,
      ...(kept.account === undefined ? {} : { account: kept.account }),
      ...(kept.expires_at === undefined
        ? {}
        : { expires_at: new Date(kept.expires_at).toISOString(), expires_ms: kept.expires_at }),
      scopes: kept.scopes,
    };
  };

  const secretViews = async (
    plugin: string,
    project: string,
    p: AuthPlugin,
  ): Promise<SecretFieldView[]> => {
    const m = p.manifest;
    const record = await storeOf(plugin, p).readSecrets();
    const required = new Set(m.options?.required ?? []);
    return secretFields(m.options).map((field) => {
      const prop = own(m.options?.properties, field);
      const scope = secretScope(m, field) ?? "node";
      const kept = keptSecret(record, m, project, field);
      return {
        field,
        ...(prop?.title === undefined ? {} : { title: prop.title }),
        ...(prop?.description === undefined ? {} : { description: prop.description }),
        scope,
        required: required.has(field),
        set: kept !== undefined,
        ...(kept === undefined ? {} : { set_by: kept.set_by, set_at: kept.set_at }),
      };
    });
  };

  const signInView = async (
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
  ): Promise<SignInView> => {
    const flow = flows.get(keyOf(plugin, p, decl.name));
    const status = decl.disabled === undefined ? await statusOf(plugin, p, decl) : undefined;
    const record = await storeOf(plugin, p).readSignIns();
    const { client, stale } = ownClient(decl, record);
    const clientId = client?.client_id ?? decl.client_id;
    return {
      name: decl.name,
      provider: decl.provider,
      ...(decl.title === undefined ? {} : { title: decl.title }),
      required: decl.required,
      ...(decl.disabled === undefined ? {} : { disabled: decl.disabled }),
      signed_in: status?.signed_in === true,
      ...(status?.account === undefined ? {} : { account: status.account }),
      ...(status?.expires_ms === undefined ? {} : { expires_at: status.expires_ms }),
      ...(status?.scopes === undefined ? {} : { scopes: status.scopes }),
      flows: runnableFlows(decl),
      hosts: decl.provider === "github" ? githubHosts : signInHosts(decl),
      ...(decl.provider === "oauth2" && clientId !== undefined ? { client_id: clientId } : {}),
      client_overridden: client?.client_id !== undefined,
      client_secret_set: client?.client_secret !== undefined,
      ...(stale ? { client_stale: true } : {}),
      ...(flow === undefined ? {} : { flow: { ...flow.view } }),
    };
  };

  /** Poll until the service says yes or no, or the code expires; `view` says how it went. */
  async function poll(
    mine: Flow,
    key: string,
    plugin: string,
    p: AuthPlugin,
    decl: PluginAuthDecl,
    client: OAuthClient,
    deviceCode: string,
    first: number,
    by: string,
  ): Promise<void> {
    let interval = Math.max(first, POLL_MIN_S);
    let unreachable = 0;
    const live = () => flows.get(key) === mine;
    const end = (state: SignInFlowView["state"], message?: string) => {
      if (!live()) return;
      mine.view.state = state;
      if (message !== undefined) mine.view.message = message;
    };
    for (;;) {
      await sleep(interval * 1000);
      if (!live()) return;
      if (now() >= mine.view.expires_at) return end("expired", "the code expired: start again");
      const answer = await pollDeviceToken(decl, client, deviceCode, net);
      if (!live()) return;
      unreachable = answer.kind === "unreachable" ? unreachable + 1 : 0;
      switch (answer.kind) {
        case "pending":
          continue;
        case "unreachable":
          if (unreachable >= POLL_UNREACHABLE_MAX) {
            return end("failed", `the node could not reach ${hostOf(decl.token_url ?? "")}`);
          }
          continue;
        case "slow_down":
          // RFC 8628: a slow_down adds to the wait; a service never makes it shorter.
          interval = Math.max(interval + SLOW_DOWN_S, answer.interval ?? 0);
          continue;
        case "denied":
          return end("denied", "the sign-in was cancelled on the service");
        case "expired":
          return end("expired", "the code expired: start again");
        case "failed":
          return end("failed", answer.message);
        case "granted": {
          const at = now();
          await storeOf(plugin, p).changeSignIns((r) => {
            r.sign_ins[decl.name] = fromGrant(answer.token, decl, client, undefined, by, at);
            return { value: undefined, write: true };
          });
          await changed();
          return end("done");
        }
      }
    }
  }

  const guarded = async <T>(work: () => Promise<AuthResult<T>>): Promise<AuthResult<T>> => {
    try {
      return await work();
    } catch (e) {
      return failure(e);
    }
  };

  const fieldOf = (m: PluginManifest, field: string): "node" | "project" => {
    const scope = secretScope(m, field);
    if (scope === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${JSON.stringify(field)} is not a secret field of plugin "${m.id}"`,
      );
    }
    return scope;
  };

  return {
    async header(plugin, project, name, url) {
      const p = await pluginOf(plugin, project);
      const decl = declOf(p.manifest, name);
      if (decl.provider === "github") {
        if (!isGitHubRequest(url, o.githubHosts) && !sameOrigin(url, o.githubApi)) {
          throw new KodelError(
            "PLUGIN_PERMISSION_DENIED",
            `plugin "${plugin}": the node's GitHub sign-in goes to GitHub's hosts only, not to ${hostOf(url)}`,
            undefined,
            { plugin, sign_in: name },
          );
        }
        const token = await github.token();
        if (token === undefined) throw signedOut(plugin, decl);
        return { name: "Authorization", value: `Bearer ${token}` };
      }
      if (!isHttps(url)) {
        throw new KodelError(
          "PLUGIN_PERMISSION_DENIED",
          `plugin "${plugin}": the token of sign-in ${name} goes over https only`,
          undefined,
          { plugin, sign_in: name },
        );
      }
      const kept = await current(plugin, p, decl);
      if (kept === undefined) throw signedOut(plugin, decl);
      await told([kept.access_token]);
      return { name: "Authorization", value: `${tokenType(kept.token_type)} ${kept.access_token}` };
    },

    async status(plugin, project, name) {
      const p = await pluginOf(plugin, project);
      const { expires_ms: _ms, ...status } = await statusOf(plugin, p, declOf(p.manifest, name));
      return status;
    },

    async token(plugin, project, name) {
      const p = await pluginOf(plugin, project);
      const decl = declOf(p.manifest, name);
      if (decl.provider !== "oauth2") {
        throw new KodelError(
          "PLUGIN_PERMISSION_DENIED",
          `plugin "${plugin}": the token of sign-in ${name} is the node's and is never given to a plugin; use fetch(url, { auth: "${name}" })`,
          undefined,
          { plugin, sign_in: name },
        );
      }
      const kept = await current(plugin, p, decl);
      if (kept === undefined) throw signedOut(plugin, decl);
      await told([kept.access_token]);
      return kept.access_token;
    },

    async options(plugin, project, stored) {
      const p = await pluginOf(plugin, project);
      const secrets = new Set(secretFields(p.manifest.options));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(stored)) if (!secrets.has(k)) out[k] = v;
      const values = await secretValues(plugin, project, p);
      await told(Object.values(values));
      return { ...out, ...values };
    },

    async waits(plugin, project) {
      return waitsOf(plugin, project, await pluginOf(plugin, project));
    },

    values: () => pluginAuthValues(o.base),

    view: (plugin, project) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const sign_ins: SignInView[] = [];
        for (const decl of p.manifest.auth ?? []) sign_ins.push(await signInView(plugin, p, decl));
        return {
          ok: true,
          auth: {
            plugin,
            secrets: await secretViews(plugin, project, p),
            sign_ins,
            waits: await waitsOf(plugin, project, p),
          },
        };
      }),

    setSecret: (plugin, project, field, value, by) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const scope = fieldOf(p.manifest, field);
        if (value === "" || value.length > PLUGIN_SECRET_MAX || /[\r\n\0]/.test(value)) {
          return fail(
            422,
            "invalid_arguments",
            `the value of ${field} must be one line of at most ${PLUGIN_SECRET_MAX} characters`,
          );
        }
        const at = now();
        await storeOf(plugin, p).changeSecrets((r) => {
          const entry = { value, set_by: by, set_at: at };
          if (scope === "project") {
            r.projects[project] = { ...own(r.projects, project), [field]: entry };
          } else r.node[field] = entry;
          return { value: undefined, write: true };
        });
        await changed();
        const view = (await secretViews(plugin, project, p)).find((s) => s.field === field);
        return { ok: true, secret: view as SecretFieldView };
      }),

    removeSecret: (plugin, project, field) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const scope = fieldOf(p.manifest, field);
        const removed = await storeOf(plugin, p).changeSecrets((r) => {
          const fields = scope === "project" ? own(r.projects, project) : r.node;
          const had = own(fields, field) !== undefined;
          if (had && fields !== undefined) delete fields[field];
          return { value: had, write: had };
        });
        if (removed) await changed();
        return { ok: true, removed };
      }),

    signIn: (plugin, project, name, by) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const decl = declOf(p.manifest, name);
        if (decl.provider === "github") {
          return fail(
            409,
            "github_sign_in",
            "this is the node's GitHub sign-in: connect GitHub in the node's settings",
          );
        }
        if (!runnableFlows(decl).includes("device")) {
          return fail(
            422,
            "flow_unsupported",
            "signing in this way comes in a later version of kodel",
          );
        }
        const key = keyOf(plugin, p, name);
        const running = flows.get(key);
        if (running?.view.state === "waiting" && now() < running.view.expires_at) {
          return { ok: true, flow: { ...running.view } };
        }
        if (starting.has(key)) {
          return fail(
            409,
            "sign_in_starting",
            `sign-in ${name} is starting: look again in a moment`,
          );
        }
        starting.add(key);
        try {
          const client = clientOf(decl, await storeOf(plugin, p).readSignIns());
          if (client === undefined) {
            return fail(
              422,
              "no_client_id",
              `sign-in ${name} has no client id: set the client id of your OAuth app for it`,
            );
          }
          const started = await startDeviceFlow(decl, client, net);
          const flow: Flow = {
            view: {
              state: "waiting",
              plugin,
              host: hostOf(decl.device_url ?? ""),
              user_code: started.user_code,
              verification_uri: started.verification_uri,
              ...(started.verification_uri_complete === undefined
                ? {}
                : { verification_uri_complete: started.verification_uri_complete }),
              expires_at: now() + started.expires_in * 1000,
            },
            done: Promise.resolve(),
          };
          flows.set(key, flow);
          flow.done = poll(
            flow,
            key,
            plugin,
            p,
            decl,
            client,
            started.device_code,
            started.interval,
            by,
          ).catch(() => {
            if (flows.get(key) === flow) {
              flow.view.state = "failed";
              flow.view.message = "the node could not keep the sign-in";
            }
          });
          return { ok: true, flow: { ...flow.view } };
        } finally {
          starting.delete(key);
        }
      }),

    signOut: (plugin, project, name) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const decl = declOf(p.manifest, name);
        if (decl.provider === "github") {
          return fail(
            409,
            "github_sign_in",
            "this is the node's GitHub sign-in: disconnect GitHub in the node's settings",
          );
        }
        flows.delete(keyOf(plugin, p, name));
        const removed = await storeOf(plugin, p).changeSignIns((r) => {
          const had = own(r.sign_ins, name) !== undefined;
          if (had) delete r.sign_ins[name];
          return { value: had, write: had };
        });
        if (removed) await changed();
        return { ok: true, removed };
      }),

    setClient: (plugin, project, name, client, by) =>
      guarded(async () => {
        const p = await pluginOf(plugin, project);
        const decl = declOf(p.manifest, name);
        if (decl.provider !== "oauth2") {
          return fail(422, "invalid_arguments", `sign-in ${name} is not the plugin's own OAuth`);
        }
        for (const v of [client.client_id, client.client_secret]) {
          if (typeof v === "string" && !TOKEN_WORD.test(v)) {
            return fail(422, "invalid_arguments", "a client id or secret is one word of text");
          }
        }
        const at = now();
        await storeOf(plugin, p).changeSignIns((r) => {
          // What was set for other addresses is not carried over: the person sets it again for these.
          const before = ownClient(decl, r).client;
          const pick = (given: string | null | undefined, kept: string | undefined) =>
            given === undefined ? kept : given === null ? undefined : given;
          const id = pick(client.client_id, before?.client_id);
          const secret = pick(client.client_secret, before?.client_secret);
          if (id === undefined && secret === undefined) delete r.clients[name];
          else {
            r.clients[name] = {
              ...(id === undefined ? {} : { client_id: id }),
              ...(secret === undefined ? {} : { client_secret: secret }),
              token_url: decl.token_url ?? "",
              ...(decl.device_url === undefined ? {} : { device_url: decl.device_url }),
              set_by: by,
              set_at: at,
            };
          }
          // Tokens are a client's: with another client id the sign-in is made again.
          const kept = own(r.sign_ins, name);
          if (kept !== undefined && kept.client_id !== (id ?? decl.client_id)) {
            delete r.sign_ins[name];
          }
          return { value: undefined, write: true };
        });
        await changed();
        return { ok: true, sign_in: await signInView(plugin, p, decl) };
      }),

    settled: async () => {
      await Promise.all([...flows.values()].map((f) => f.done));
    },
  };
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "an address that is not one";
  }
};

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * The key of a project in the secrets of its plugins: its id in the node's registry, else (a checkout the node does
 * not serve) its folder relative to the base.
 */
export async function pluginProjectKey(place: PluginPlace): Promise<string> {
  return (await nodeProjectOfFolder(place.home.folder))?.id ?? place.project;
}

/**
 * A task source's plugin of the project, as the person trusted it: its manifest read as data (no code runs) and
 * refused with `PLUGIN_UNTRUSTED` when it is not trusted in the project or changed since. A plugin bundled with kodel
 * and a version developed on the node are trusted with kodel and by their acceptance.
 */
export async function trustedManifestOf(
  place: PluginPlace,
  plugin: string,
): Promise<AuthPlugin | undefined> {
  const view = (await pluginPartsOf(place.base, place.home, { store: place.store })).find(
    (v) => v.plugin === plugin && v.part === "tasks",
  );
  if (view === undefined) return undefined;
  if (!view.state.on && !view.fromLine) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `plugin "${plugin}" is off in this project: ${view.state.reason ?? "turned off"}`,
      undefined,
      { plugin },
    );
  }
  const source = view.entry;
  const c = await place.store.inspect(place.project, plugin, source, {
    api: "any",
  });
  const trusted = c.bundled || c.accepted !== undefined || c.record !== undefined;
  if (!trusted || c.changed.length > 0) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      trusted
        ? `plugin "${plugin}" changed since it was trusted (${c.changed.join(", ")}): trust it again before its secrets and sign-ins are used`
        : `plugin "${plugin}" is not trusted in this project: trust it first`,
      undefined,
      { plugin, command: `kodel plugin trust ${plugin}` },
    );
  }
  return { manifest: c.manifest, source: authSourceOf(place.store, plugin, source) };
}

/** The source key of a plugin's entry; a folder is the one it names on this machine, however the settings spell it. */
export function authSourceOf(store: PluginStore, plugin: string, entry: PluginEntry): string {
  const from = parseFrom(entry.from);
  return pluginSourceKey(
    from.kind === "folder" ? { ...from, path: store.sourceDir(plugin, from) } : from,
  );
}

/** What the process of a plugin of api 2 gets of its secrets and sign-ins. */
export interface RuntimeAuth {
  /** `ctx.options`: the stored options with the secret fields of the project. */
  options: Record<string, unknown>;
  /** The process's `auth`: the project is the one this was made for, whatever a call names. */
  auth: PluginAuth;
}

/**
 * The secrets and sign-ins of a task source's plugin of api 2 as its process starts (`manifest` is what
 * `PluginStore.prepare` checked against the trust). Throws, before anything starts, when a required secret is not set
 * or a required sign-in is not signed in to (`details.waits`). `given` is told of every value handed to the plugin,
 * which its log redacts.
 */
export async function runtimeAuthOf(o: {
  store: PluginStore;
  id: string;
  /** The project's folder relative to the state base (`projects/<id>`). */
  project: string;
  entry: PluginEntry;
  manifest: PluginManifest;
  options: Record<string, unknown>;
  given?: (value: string) => void;
  github?: PluginAuthOptions["github"];
  githubApi?: string;
}): Promise<RuntimeAuth> {
  const base = o.store.base;
  const project = (await nodeProjectOfFolder(join(base, ...o.project.split("/"))))?.id ?? o.project;
  return runtimeAuthFor({
    base,
    id: o.id,
    project,
    source: authSourceOf(o.store, o.id, o.entry),
    manifest: o.manifest,
    options: o.options,
    ...(o.given === undefined ? {} : { given: o.given }),
    ...(o.github === undefined ? {} : { github: o.github }),
    ...(o.githubApi === undefined ? {} : { githubApi: o.githubApi }),
  });
}

/**
 * The secrets and sign-ins of a plugin of api 2 as its process starts, wherever it is used: a task source of a project
 * (`runtimeAuthOf`) or a connector of the node (`connectors/plugin.ts`). `project` is the key of its secrets (the
 * project's id in the registry; `@manager` for the manager's), `source` the key of where its code comes from.
 */
export async function runtimeAuthFor(o: {
  base: string;
  id: string;
  project: string;
  source: string;
  manifest: PluginManifest;
  options: Record<string, unknown>;
  given?: (value: string) => void;
  /** The node's GitHub sign-in, when it is not its own credential under `base` (a test's). */
  github?: PluginAuthOptions["github"];
  /** The fake GitHub of kodel's own tests (`PluginAuthOptions.githubApi`). */
  githubApi?: string;
}): Promise<RuntimeAuth> {
  const { base, project, source } = o;
  const auth = createPluginAuth({
    base,
    ...(o.github === undefined ? {} : { github: o.github }),
    ...(o.githubApi === undefined ? {} : { githubApi: o.githubApi }),
    manifestOf: async (plugin) => (plugin === o.id ? { manifest: o.manifest, source } : undefined),
  });
  const waits = await auth.waits(o.id, project);
  if (waits.length > 0) {
    const what = waits
      .map((w) => (w.kind === "secret" ? `the secret ${w.title}` : `the sign-in ${w.title}`))
      .join(", ");
    throw new KodelError(
      waits.some((w) => w.kind === "sign_in") ? "PLUGIN_SIGNED_OUT" : "CONFIG_INVALID",
      `plugin "${o.id}" waits for ${what}: kodel plugin options ${o.id} says how to set them`,
      undefined,
      { plugin: o.id, waits },
    );
  }
  const options = await auth.options(o.id, project, o.options);
  for (const field of secretFields(o.manifest.options)) {
    const v = options[field];
    if (typeof v === "string") o.given?.(v);
  }
  // A sign-in the manifest does not declare is one the plugin may not use (part 3's contract).
  const denied = (e: unknown) =>
    e instanceof KodelError && e.code === "PLUGIN_INVALID"
      ? new KodelError("PLUGIN_PERMISSION_DENIED", e.message, undefined, e.details)
      : e;
  return {
    options,
    auth: {
      async header(plugin, _project, name, url) {
        try {
          const h = await auth.header(plugin, project, name, url);
          o.given?.(h.value.slice(h.value.indexOf(" ") + 1));
          return h;
        } catch (e) {
          throw denied(e);
        }
      },
      async status(plugin, _project, name) {
        try {
          return await auth.status(plugin, project, name);
        } catch (e) {
          throw denied(e);
        }
      },
      async token(plugin, _project, name, opts) {
        try {
          const t = await auth.token(plugin, project, name, opts);
          o.given?.(t);
          return t;
        } catch (e) {
          throw denied(e);
        }
      },
    },
  };
}
