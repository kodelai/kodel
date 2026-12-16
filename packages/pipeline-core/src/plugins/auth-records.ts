/**
 * The secrets and sign-ins of a plugin of api 2 (docs/plans/plugin_api_design.md, sections 5 and 6): the records the
 * node keeps of them, and the pure rules around them. No I/O: the store is `@kodel-ai/local` (`plugins/auth-store.ts`).
 *
 * - The secrets are the option fields with `"secret": true`, kept by the node, never in the settings: one for the node
 *   (`scope: node`, the default) or one per project (`scope: project`). A record says who set each and when; its value
 *   is never shown back.
 * - A sign-in (`auth[]`) of `provider: oauth2` keeps the tokens the service gave, renewed before they expire. The node
 *   runs the sign-in, never the plugin; `flows` is open: a way this kodel does not know is no error.
 * - A sign-in of `provider: github` is the node's own: its token never reaches the plugin. The node adds the header to a
 *   request for a GitHub host only.
 *
 * Both records are machine-written with `v` and read by the codecs here.
 */
import { KodelError } from "../errors";
import type { PluginManifest } from "./manifest";
import type { PluginAuthDecl } from "./manifest-v2";
import { secretFields } from "./options-schema";
import { isInternalHost } from "./patterns";
import type { PluginFrom } from "./trust";

export const PLUGIN_SECRETS_VERSION = 1;
export const PLUGIN_SIGN_INS_VERSION = 1;

/** The longest value of a secret the node keeps. */
export const PLUGIN_SECRET_MAX = 16 * 1024;
/** A token or a client id the node keeps: one word of printable text. */
export const TOKEN_WORD = /^[\x21-\x7e]{1,4096}$/;
/**
 * The name of an option field or a sign-in, as it may appear in a path and a record. The names an object has of its
 * own (`__proto__`, `constructor`, `prototype`) are never one: a record is a map of them.
 */
export const AUTH_NAME = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** The flows of `oauth2` this kodel runs; `flows` may name others, which wait for a later kodel. */
export const SIGN_IN_FLOWS_RUN = ["device"] as const;

/** GitHub's own hosts, where a request with the node's sign-in may go. */
export const GITHUB_HOSTS = ["github.com", "api.github.com", "uploads.github.com"] as const;

export interface StoredPluginSecret {
  value: string;
  /** Who set it: `local`, `terminal` or `device <id>`. */
  set_by: string;
  /** Milliseconds since the epoch. */
  set_at: number;
}

/**
 * `<base>/secrets/plugins/<plugin>/<source hash>/options.json`: the values are a plugin's of one source, so a plugin
 * of the same id from another source never gets them.
 */
export interface PluginSecretsRecord {
  v: typeof PLUGIN_SECRETS_VERSION;
  plugin: string;
  /** The source the values are for (`pluginSourceKey`). */
  source: string;
  /** The fields of `scope: node`. */
  node: Record<string, StoredPluginSecret>;
  /** The fields of `scope: project`, by the project's id in the node's registry. */
  projects: Record<string, Record<string, StoredPluginSecret>>;
}

export interface StoredSignIn {
  access_token: string;
  /** As the service said it; `Bearer` when it said none. */
  token_type: string;
  refresh_token?: string;
  /** When the access token stops working, if the service said so. */
  expires_at?: number;
  /** The scopes the service granted (or, when it said none, those asked for). */
  scopes: string[];
  /** The account, when the service said which. */
  account?: string;
  /** The client the tokens are of: a renewal goes to the same one. */
  client_id: string;
  /** The address the tokens came from: a renewal goes there only while the manifest still names it. */
  token_url: string;
  set_by: string;
  set_at: number;
}

/**
 * A person's own OAuth app for a sign-in, in place of the manifest's client id. It is kept with the addresses it was
 * set for: when the manifest names others, it is not used (its secret never goes to an address the person did not see).
 */
export interface StoredSignInClient {
  client_id?: string;
  client_secret?: string;
  token_url: string;
  device_url?: string;
  set_by: string;
  set_at: number;
}

/**
 * `<base>/secrets/plugins/<plugin>/<source hash>/sign-ins.json`: one per node and source (a sign-in is the person's,
 * not a project's).
 */
export interface PluginSignInsRecord {
  v: typeof PLUGIN_SIGN_INS_VERSION;
  plugin: string;
  source: string;
  sign_ins: Record<string, StoredSignIn>;
  clients: Record<string, StoredSignInClient>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isWho = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= 200;

function cannotRead(what: string, raw: unknown, version: number): never {
  const v = isObject(raw) ? raw.v : undefined;
  if (typeof v === "number" && v > version) {
    throw new KodelError("UNSUPPORTED_FORMAT", `${what} are of version ${v}: upgrade kodel`);
  }
  throw new KodelError("UNSUPPORTED_FORMAT", `${what} cannot be read`);
}

function readSecret(raw: unknown): StoredPluginSecret | undefined {
  if (!isObject(raw)) return undefined;
  const { value, set_by, set_at } = raw;
  if (typeof value !== "string" || value === "" || value.length > PLUGIN_SECRET_MAX)
    return undefined;
  if (!isWho(set_by) || !isTime(set_at)) return undefined;
  return { value, set_by, set_at };
}

function readSecretMap(raw: unknown): Record<string, StoredPluginSecret> | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, StoredPluginSecret> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const s = readSecret(entry);
    if (s === undefined || !AUTH_NAME.test(name)) return undefined;
    out[name] = s;
  }
  return out;
}

/** Read the secrets of a plugin as stored; `UNSUPPORTED_FORMAT` for anything this kodel does not read. */
export function decodePluginSecrets(
  raw: unknown,
  plugin: string,
  source: string,
): PluginSecretsRecord {
  const what = `the secrets of plugin "${plugin}"`;
  if (
    !isObject(raw) ||
    raw.v !== PLUGIN_SECRETS_VERSION ||
    raw.plugin !== plugin ||
    raw.source !== source
  ) {
    return cannotRead(what, raw, PLUGIN_SECRETS_VERSION);
  }
  const node = readSecretMap(raw.node);
  if (node === undefined || !isObject(raw.projects)) return cannotRead(what, raw, 1);
  const projects: Record<string, Record<string, StoredPluginSecret>> = {};
  for (const [project, fields] of Object.entries(raw.projects)) {
    const read = readSecretMap(fields);
    if (read === undefined || !isProjectKey(project)) return cannotRead(what, raw, 1);
    projects[project] = read;
  }
  return { v: PLUGIN_SECRETS_VERSION, plugin, source, node, projects };
}

/** A project's key in a record: its id in the node's registry, or its folder relative to the base. */
export const isProjectKey = (key: string): boolean =>
  key !== "" && key.length <= 512 && !["__proto__", "constructor", "prototype"].includes(key);

/**
 * Who a plugin's secrets and sign-ins belong to: its id and where its code comes from, without the version (an update
 * of the same source keeps them). A git source is its address and folder in it, a folder its path, a plugin bundled
 * with kodel its name, a plugin developed on the node its id.
 */
export function pluginSourceKey(from: PluginFrom): string {
  switch (from.kind) {
    case "git":
      return `git:${from.url}${from.subdir === undefined ? "" : `//${from.subdir}`}`;
    case "folder":
      return `folder:${from.path}`;
    case "builtin":
      return `builtin:${from.name}`;
    case "version":
      return `plugin:${from.id}`;
  }
}

const sorted = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** The text of the record: keys in a fixed order, so the same record is always the same bytes. */
export function encodePluginSecrets(r: PluginSecretsRecord): string {
  const secret = (s: StoredPluginSecret) => ({
    value: s.value,
    set_by: s.set_by,
    set_at: s.set_at,
  });
  const map = (m: Record<string, StoredPluginSecret>) =>
    Object.fromEntries(Object.entries(sorted(m)).map(([k, s]) => [k, secret(s)]));
  const projects = Object.fromEntries(
    Object.entries(sorted(r.projects))
      .filter(([, fields]) => Object.keys(fields).length > 0)
      .map(([p, fields]) => [p, map(fields)]),
  );
  return `${JSON.stringify({ v: r.v, plugin: r.plugin, source: r.source, node: map(r.node), projects }, null, 2)}\n`;
}

function readSignIn(raw: unknown): StoredSignIn | undefined {
  if (!isObject(raw)) return undefined;
  const r = raw;
  if (typeof r.access_token !== "string" || !TOKEN_WORD.test(r.access_token)) return undefined;
  if (typeof r.token_type !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(r.token_type)) {
    return undefined;
  }
  if (typeof r.client_id !== "string" || !TOKEN_WORD.test(r.client_id)) return undefined;
  if (typeof r.token_url !== "string" || oauthUrlProblem(r.token_url) !== undefined)
    return undefined;
  if (
    !Array.isArray(r.scopes) ||
    !r.scopes.every((s) => typeof s === "string" && TOKEN_WORD.test(s))
  ) {
    return undefined;
  }
  if (!isWho(r.set_by) || !isTime(r.set_at)) return undefined;
  if (
    r.refresh_token !== undefined &&
    (typeof r.refresh_token !== "string" || !TOKEN_WORD.test(r.refresh_token))
  ) {
    return undefined;
  }
  if (r.expires_at !== undefined && !isTime(r.expires_at)) return undefined;
  if (r.account !== undefined && (typeof r.account !== "string" || r.account.length > 200))
    return undefined;
  return {
    access_token: r.access_token,
    token_type: r.token_type,
    ...(r.refresh_token === undefined ? {} : { refresh_token: r.refresh_token }),
    ...(r.expires_at === undefined ? {} : { expires_at: r.expires_at }),
    scopes: [...(r.scopes as string[])],
    ...(r.account === undefined ? {} : { account: r.account }),
    client_id: r.client_id,
    token_url: r.token_url,
    set_by: r.set_by,
    set_at: r.set_at,
  };
}

function readClient(raw: unknown): StoredSignInClient | undefined {
  if (!isObject(raw)) return undefined;
  const { client_id, client_secret, token_url, device_url, set_by, set_at } = raw;
  if (typeof token_url !== "string" || oauthUrlProblem(token_url) !== undefined) return undefined;
  if (
    device_url !== undefined &&
    (typeof device_url !== "string" || oauthUrlProblem(device_url) !== undefined)
  ) {
    return undefined;
  }
  if (client_id !== undefined && (typeof client_id !== "string" || !TOKEN_WORD.test(client_id)))
    return undefined;
  if (
    client_secret !== undefined &&
    (typeof client_secret !== "string" || !TOKEN_WORD.test(client_secret))
  ) {
    return undefined;
  }
  if (!isWho(set_by) || !isTime(set_at)) return undefined;
  if (client_id === undefined && client_secret === undefined) return undefined;
  return {
    ...(client_id === undefined ? {} : { client_id: client_id as string }),
    ...(client_secret === undefined ? {} : { client_secret: client_secret as string }),
    token_url,
    ...(device_url === undefined ? {} : { device_url: device_url as string }),
    set_by,
    set_at,
  };
}

/** Read the sign-ins of a plugin as stored; `UNSUPPORTED_FORMAT` for anything this kodel does not read. */
export function decodePluginSignIns(
  raw: unknown,
  plugin: string,
  source: string,
): PluginSignInsRecord {
  const what = `the sign-ins of plugin "${plugin}"`;
  if (
    !isObject(raw) ||
    raw.v !== PLUGIN_SIGN_INS_VERSION ||
    raw.plugin !== plugin ||
    raw.source !== source
  ) {
    return cannotRead(what, raw, PLUGIN_SIGN_INS_VERSION);
  }
  if (!isObject(raw.sign_ins) || !isObject(raw.clients)) return cannotRead(what, raw, 1);
  const sign_ins: Record<string, StoredSignIn> = {};
  for (const [name, entry] of Object.entries(raw.sign_ins)) {
    const s = readSignIn(entry);
    if (s === undefined || !AUTH_NAME.test(name)) return cannotRead(what, raw, 1);
    sign_ins[name] = s;
  }
  const clients: Record<string, StoredSignInClient> = {};
  for (const [name, entry] of Object.entries(raw.clients)) {
    const c = readClient(entry);
    if (c === undefined || !AUTH_NAME.test(name)) return cannotRead(what, raw, 1);
    clients[name] = c;
  }
  return { v: PLUGIN_SIGN_INS_VERSION, plugin, source, sign_ins, clients };
}

export function encodePluginSignIns(r: PluginSignInsRecord): string {
  const signIn = (s: StoredSignIn) => ({
    access_token: s.access_token,
    token_type: s.token_type,
    ...(s.refresh_token === undefined ? {} : { refresh_token: s.refresh_token }),
    ...(s.expires_at === undefined ? {} : { expires_at: s.expires_at }),
    scopes: s.scopes,
    ...(s.account === undefined ? {} : { account: s.account }),
    client_id: s.client_id,
    token_url: s.token_url,
    set_by: s.set_by,
    set_at: s.set_at,
  });
  const client = (c: StoredSignInClient) => ({
    ...(c.client_id === undefined ? {} : { client_id: c.client_id }),
    ...(c.client_secret === undefined ? {} : { client_secret: c.client_secret }),
    token_url: c.token_url,
    ...(c.device_url === undefined ? {} : { device_url: c.device_url }),
    set_by: c.set_by,
    set_at: c.set_at,
  });
  const body = {
    v: r.v,
    plugin: r.plugin,
    source: r.source,
    sign_ins: Object.fromEntries(
      Object.entries(sorted(r.sign_ins)).map(([k, s]) => [k, signIn(s)]),
    ),
    clients: Object.fromEntries(Object.entries(sorted(r.clients)).map(([k, c]) => [k, client(c)])),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------- rules

/**
 * Why the node may not call `url` for a sign-in, or undefined: `https` only, no user or password in it, and no
 * internal address written in it (the node's fetch checks the address it resolves to as well, like `host.fetch`).
 */
export function oauthUrlProblem(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `${url} is not an address`;
  }
  if (u.protocol !== "https:") return `${url}: a sign-in goes over https only`;
  if (u.username !== "" || u.password !== "")
    return `${url}: an address of a sign-in carries no user`;
  if (isInternalHost(u.hostname)) return `${url}: an internal address is never a sign-in's`;
  return undefined;
}

/** The hosts of the addresses a sign-in of the manifest names (`authorize_url`, `token_url`, `device_url`). */
export function signInHosts(decl: PluginAuthDecl): string[] {
  const out = new Set<string>();
  for (const url of [decl.authorize_url, decl.token_url, decl.device_url]) {
    if (url === undefined) continue;
    try {
      out.add(new URL(url).hostname.toLowerCase());
    } catch {
      // the manifest's reader refuses a bad address before this
    }
  }
  return [...out];
}

/** Whether `url` is a page the service may send the person to: https, on one of the sign-in's own hosts. */
export function isSignInPage(decl: PluginAuthDecl, url: string): boolean {
  if (oauthUrlProblem(url) !== undefined) return false;
  return signInHosts(decl).includes(new URL(url).hostname.toLowerCase());
}

/** The flows of a sign-in this kodel can run, in the manifest's order. */
export const runnableFlows = (decl: PluginAuthDecl): string[] =>
  decl.provider === "oauth2"
    ? (decl.flows ?? []).filter((f) => (SIGN_IN_FLOWS_RUN as readonly string[]).includes(f))
    : [];

/**
 * Whether a request to `url` may carry the node's GitHub sign-in: https on port 443 to one of GitHub's hosts, or to a
 * GitHub Enterprise host the node's sign-in is configured with (`extra`).
 */
export function isGitHubRequest(url: string, extra: readonly string[] = []): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || (u.port !== "" && u.port !== "443")) return false;
  if (u.username !== "" || u.password !== "") return false;
  const host = u.hostname.toLowerCase();
  return [...GITHUB_HOSTS, ...extra.map((h) => h.toLowerCase())].includes(host);
}

/** What keeps a plugin from starting: a required secret not set, a required sign-in not signed in. */
export interface AuthWait {
  kind: "secret" | "sign_in";
  /** The field or the sign-in. */
  name: string;
  /** What the person sees: the field's or the sign-in's title, else its name. */
  title: string;
  /** Why it cannot be had yet, when the person cannot fix it on this kodel (a flow it does not run). */
  reason?: string;
}

export interface AuthState {
  /** Whether the secret field is set for the project the plugin starts for (its node value for `scope: node`). */
  secretSet: (field: string) => boolean;
  /** Whether the person is signed in to the sign-in (the node to GitHub, for `provider: github`). */
  signedIn: (name: string) => boolean;
}

/**
 * The waits of a plugin: empty when it may start. A required secret field not set, a required sign-in not signed in;
 * a required sign-in this kodel cannot run (a provider or flows it does not know) waits with a reason, since the
 * plugin said it cannot work without it.
 */
export function authWaits(manifest: PluginManifest, state: AuthState): AuthWait[] {
  const waits: AuthWait[] = [];
  const schema = manifest.options;
  const required = new Set(schema?.required ?? []);
  for (const field of secretFields(schema)) {
    if (!required.has(field) || state.secretSet(field)) continue;
    const prop = schema?.properties[field];
    const title = prop && prop.type !== "array" ? prop.title : undefined;
    waits.push({ kind: "secret", name: field, title: title ?? field });
  }
  for (const decl of manifest.auth ?? []) {
    if (!decl.required) continue;
    const title = decl.title ?? decl.name;
    if (decl.disabled !== undefined) {
      waits.push({ kind: "sign_in", name: decl.name, title, reason: decl.disabled });
      continue;
    }
    if (decl.provider === "oauth2" && runnableFlows(decl).length === 0) {
      waits.push({
        kind: "sign_in",
        name: decl.name,
        title,
        reason: "signing in this way comes in a later version of kodel",
      });
      continue;
    }
    if (!state.signedIn(decl.name)) waits.push({ kind: "sign_in", name: decl.name, title });
  }
  return waits;
}

/** The scope of a secret field: `node` unless the schema says `project`. */
export function secretScope(
  manifest: PluginManifest,
  field: string,
): "node" | "project" | undefined {
  const properties = manifest.options?.properties;
  if (properties === undefined || !Object.hasOwn(properties, field)) return undefined;
  const prop = properties[field];
  if (prop === undefined || prop.type === "array" || prop.secret !== true) return undefined;
  return prop.scope === "project" ? "project" : "node";
}
