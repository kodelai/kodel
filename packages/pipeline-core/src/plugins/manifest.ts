/**
 * The static manifest of a plugin, `kodel-plugin.json` (TASK-PC62, docs/plans/plugin_design.md). It says
 * everything Kodel needs without running the plugin: what it extends (its surfaces), the variables it
 * reads, the hosts it talks to and its options. One manifest for every surface: a surface is a key.
 *
 * Kodel reads the manifest as data before trust, at trust and before every start; no plugin code runs
 * to learn what a plugin is.
 */
import { KodelError } from "../errors";
import type { TaskAdapterCapabilities } from "../tasks";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";

export const MANIFEST_FILE = "kodel-plugin.json";

/** The protocol majors this Kodel speaks with a plugin process. */
export const PLUGIN_API_SUPPORTED = [1, 1] as const;

/** Every surface a manifest may name, in the order the trust summary lists them. */
export const PLUGIN_SURFACES = ["tasks", "code", "tools", "events", "ui"] as const;
export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

/** The surfaces this Kodel builds. The others are refused by name, never half-loaded. */
export const BUILT_SURFACES: readonly PluginSurface[] = ["tasks", "code", "tools"];

/**
 * The node's own sign-ins a plugin may ask for (`host.credentials.get`): read live at every call, so a person who
 * signs in again is seen at once, and never put in the plugin's environment. Besides these, a plugin may name a
 * sign-in of its own, which it describes in `oauth` (TASK-DRME): the node signs the person in to that service and
 * keeps the tokens.
 */
export const PLUGIN_CREDENTIALS = ["github"] as const;
/** `github`, or the name of a sign-in the manifest describes in `oauth`. */
export type PluginCredential = string;
/** The name of a plugin's own sign-in. */
export const OAUTH_NAME = /^[a-z][a-z0-9-]{1,30}$/;

/**
 * A sign-in of a plugin's own (TASK-DRME): OAuth 2 with the authorization code and PKCE (S256), the node a public
 * client. Every address is `https` (or `http` to this machine, for a test) on a host of the manifest's `network`, so
 * the trust the person gives names where their sign-in goes.
 */
export interface PluginOAuth {
  /** Where the person's browser is sent to sign in and consent. */
  authorize: string;
  /** Where the node trades the code, and a refresh token, for a token. */
  token: string;
  /** Dynamic client registration (RFC 7591): the node registers itself once; or `client_id`. */
  register?: string;
  /** A client id given by the service, in place of `register`. */
  client_id?: string;
  /** Where a token is revoked when the person disconnects (RFC 7009); optional. */
  revoke?: string;
  /** What is asked for; shown at trust. */
  scopes: string[];
  /** What the window calls the service: "ORION". */
  label?: string;
}

export const PLUGIN_ID = /^[a-z][a-z0-9-]{1,30}$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HOST =
  /^(\*\.)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*(:\d{1,5})?$/;

/** A host name of a code host, as a remote url names it: no wildcard, no port. */
const CODE_HOST = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;

export const MANIFEST_LIMITS = {
  bytes: 64 * 1024,
  env: 20,
  network: 20,
  version: 64,
  description: 500,
  credentials: 5,
  scopes: 20,
} as const;

export interface PluginManifest {
  id: string;
  version: string;
  api: number;
  /** The module the plugin process imports, relative to the plugin's folder. */
  entry: string;
  description?: string;
  /** The only variables the plugin process gets. */
  env: string[];
  /** Hosts it talks to: shown at trust, not enforced (Node has no network permission). */
  network: string[];
  /** The node's sign-ins it asks for at run time (`host.credentials.get`); shown at trust. */
  credentials: PluginCredential[];
  /** The plugin's own sign-ins, by the name `credentials` gives them (TASK-DRME). */
  oauth?: Record<string, PluginOAuth>;
  options?: ObjectSchema;
  tasks?: { capabilities: TaskAdapterCapabilities };
  /** A code host (`CodeHost`): the host names of the remotes it serves (`github.com`). */
  code?: { hosts: string[] };
  /**
   * Tools an agent may call (TASK-YX58): served as a connector of the node's catalog (`docs/connectors.md`). Declared
   * here, so the list and every schema are pinned by the person's approval; the process cannot add one.
   */
  tools?: PluginToolDecl[];
}

/** One tool of a plugin's `tools` surface. */
export interface PluginToolDecl {
  /** Lowercase letters, digits and `_`: the name an agent calls it by, after the connector's id. */
  name: string;
  description: string;
  /** Its input: an object schema of the same subset as `options`. */
  input: ObjectSchema;
  /** It changes nothing: a hint the person reads at the approval, never trusted for a decision. */
  read_only?: boolean;
  /** How long one call may take; 60 s when absent. */
  timeout_s?: number;
}

export const PLUGIN_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const PLUGIN_TOOL_LIMITS = { tools: 32, description: 1_000, timeoutS: 600 } as const;

function checkTools(value: unknown, issues: string[]): PluginToolDecl[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push("tools must be a list of at least one tool");
    return undefined;
  }
  if (value.length > PLUGIN_TOOL_LIMITS.tools)
    issues.push(`tools: at most ${PLUGIN_TOOL_LIMITS.tools}`);
  const out: PluginToolDecl[] = [];
  const seen = new Set<string>();
  value.forEach((raw, i) => {
    const at = `tools[${i}]`;
    if (!isRecord(raw)) {
      issues.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(raw)) {
      if (!["name", "description", "input", "read_only", "timeout_s"].includes(key)) {
        issues.push(`${at}.${key} is not a key of a tool`);
      }
    }
    const name = raw.name;
    if (typeof name !== "string" || !PLUGIN_TOOL_NAME.test(name)) {
      issues.push(`${at}.name must be lowercase letters, digits and _, starting with a letter`);
      return;
    }
    if (seen.has(name)) issues.push(`${at}.name: "${name}" is declared twice`);
    seen.add(name);
    const description = raw.description;
    if (
      typeof description !== "string" ||
      description === "" ||
      description.length > PLUGIN_TOOL_LIMITS.description
    ) {
      issues.push(
        `${at}.description must be text of at most ${PLUGIN_TOOL_LIMITS.description} characters`,
      );
    }
    const problems = checkOptionsSchema(raw.input).map((p) => p.replace(/^options/, `${at}.input`));
    issues.push(...problems);
    if (raw.read_only !== undefined && typeof raw.read_only !== "boolean") {
      issues.push(`${at}.read_only must be true or false`);
    }
    const timeout = raw.timeout_s;
    if (
      timeout !== undefined &&
      (typeof timeout !== "number" ||
        !Number.isInteger(timeout) ||
        timeout < 1 ||
        timeout > PLUGIN_TOOL_LIMITS.timeoutS)
    ) {
      issues.push(`${at}.timeout_s must be whole seconds, 1 to ${PLUGIN_TOOL_LIMITS.timeoutS}`);
    }
    if (problems.length > 0 || typeof description !== "string") return;
    out.push({
      name,
      description,
      input: raw.input as unknown as ObjectSchema,
      ...(typeof raw.read_only === "boolean" ? { read_only: raw.read_only } : {}),
      ...(typeof timeout === "number" ? { timeout_s: timeout } : {}),
    });
  });
  return out;
}

const KNOWN_KEYS = new Set([
  "id",
  "version",
  "api",
  "entry",
  "description",
  "env",
  "network",
  "credentials",
  "oauth",
  "fs",
  "options",
  ...PLUGIN_SURFACES,
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (id: string | undefined, issues: string[]) =>
  new KodelError(
    "PLUGIN_INVALID",
    `the manifest${id ? ` of plugin "${id}"` : ""} cannot be used: ${issues.join("; ")}`,
    issues,
    { plugin: id ?? null, issues },
  );

/** A path inside the plugin's folder: relative, no `..`, no backslash, no drive. */
export function isInsidePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[a-zA-Z]:/.test(path))
    return false;
  return path.split("/").every((part) => part !== ".." && part !== "");
}

function checkCapabilities(value: unknown, issues: string[]): TaskAdapterCapabilities | undefined {
  if (!isRecord(value)) {
    issues.push("tasks.capabilities must be an object");
    return undefined;
  }
  const known = new Set([
    "subtasks",
    "runs",
    "comment",
    "fields",
    "priority",
    "types",
    "provenance",
    "links",
    "labels",
    "query",
    "prefixes",
  ]);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) issues.push(`tasks.capabilities.${key} is not a capability`);
  }
  const flag = (key: string, required: boolean): boolean => {
    const v = value[key];
    if (v === undefined && !required) return false;
    if (typeof v !== "boolean") {
      issues.push(`tasks.capabilities.${key} must be true or false`);
      return false;
    }
    return v;
  };
  const runs = value.runs;
  if (runs !== "none" && runs !== "attach" && runs !== "full") {
    issues.push("tasks.capabilities.runs must be none, attach or full");
  }
  const comment = value.comment;
  if (comment !== "none" && comment !== "append") {
    issues.push("tasks.capabilities.comment must be none or append");
  }
  const caps: TaskAdapterCapabilities = {
    subtasks: flag("subtasks", true),
    runs: runs === "attach" || runs === "full" ? runs : "none",
    comment: comment === "append" ? "append" : "none",
    fields: flag("fields", true),
    priority: flag("priority", true),
    types: flag("types", true),
  };
  if (value.provenance !== undefined) caps.provenance = flag("provenance", false);
  if (value.links !== undefined) caps.links = flag("links", false);
  if (value.labels !== undefined) caps.labels = flag("labels", false);
  if (value.query !== undefined) caps.query = flag("query", false);
  if (value.prefixes !== undefined) caps.prefixes = flag("prefixes", false);
  return caps;
}

function stringList(
  key: string,
  value: unknown,
  max: number,
  test: RegExp,
  what: string,
  issues: string[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    issues.push(`${key} must be a list of at most ${max} ${what}`);
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !test.test(item)) {
      issues.push(`${key}: ${JSON.stringify(item)} is not ${what}`);
    } else if (out.includes(item)) {
      issues.push(`${key}: ${item} is listed twice`);
    } else out.push(item);
  }
  return out;
}

/**
 * Parse and check a manifest. Every problem is collected and refused at once as `PLUGIN_INVALID`
 * with `details.issues`. A surface this Kodel does not build is refused by name, so a plugin written
 * for a later Kodel never half-loads.
 */
export function parseManifest(text: string): PluginManifest {
  if (text.length > MANIFEST_LIMITS.bytes) {
    throw invalid(undefined, [`${MANIFEST_FILE} is larger than ${MANIFEST_LIMITS.bytes} bytes`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw invalid(undefined, [`${MANIFEST_FILE} is not JSON: ${(e as Error).message}`]);
  }
  if (!isRecord(raw)) throw invalid(undefined, [`${MANIFEST_FILE} must hold a JSON object`]);
  const issues: string[] = [];
  const id = typeof raw.id === "string" && PLUGIN_ID.test(raw.id) ? raw.id : undefined;
  if (id === undefined)
    issues.push("id must be 2-31 lower case letters, digits and -, starting with a letter");

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) issues.push(`"${key}" is not a key of a plugin manifest`);
  }
  for (const surface of PLUGIN_SURFACES) {
    if (raw[surface] !== undefined && !BUILT_SURFACES.includes(surface)) {
      issues.push(`the surface "${surface}" is not supported by this kodel yet`);
    }
  }
  const surfaces = PLUGIN_SURFACES.filter((s) => raw[s] !== undefined);
  if (surfaces.length === 0)
    issues.push(`the plugin provides no surface (${BUILT_SURFACES.join(", ")})`);

  const version = raw.version;
  if (typeof version !== "string" || version === "" || version.length > MANIFEST_LIMITS.version) {
    issues.push("version must be text");
  }
  const api = raw.api;
  if (typeof api !== "number" || !Number.isInteger(api) || api < 1)
    issues.push("api must be a whole number");
  const entry = raw.entry;
  if (typeof entry !== "string" || !isInsidePath(entry) || !/\.(m?js|ts|mts)$/.test(entry)) {
    issues.push("entry must be a .js, .mjs, .ts or .mts file inside the plugin's folder");
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== "string" || raw.description.length > MANIFEST_LIMITS.description)
  ) {
    issues.push(`description must be text of at most ${MANIFEST_LIMITS.description} characters`);
  }
  const env = stringList("env", raw.env, MANIFEST_LIMITS.env, ENV_NAME, "a variable name", issues);
  for (const name of env) {
    if (name.startsWith("KODEL_"))
      issues.push(`env: ${name} is Kodel's own; a plugin cannot read it`);
  }
  const network = stringList(
    "network",
    raw.network,
    MANIFEST_LIMITS.network,
    HOST,
    "a host name",
    issues,
  );
  const credentials = stringList(
    "credentials",
    raw.credentials,
    MANIFEST_LIMITS.credentials,
    OAUTH_NAME,
    `a sign-in of the node (${PLUGIN_CREDENTIALS.join(", ")}) or the name of one of "oauth"`,
    issues,
  );
  const oauth = checkOAuth(raw.oauth, credentials, network, issues);
  if (raw.fs !== undefined && !(Array.isArray(raw.fs) && raw.fs.length === 0)) {
    issues.push("fs (reading a run's working copy from a tool) is not supported by this kodel yet");
  }
  let options: ObjectSchema | undefined;
  if (raw.options !== undefined) {
    const problems = checkOptionsSchema(raw.options);
    issues.push(...problems);
    if (problems.length === 0) options = raw.options as unknown as ObjectSchema;
  }
  let tasks: PluginManifest["tasks"];
  if (raw.tasks !== undefined) {
    if (!isRecord(raw.tasks)) issues.push("tasks must be an object");
    else {
      for (const key of Object.keys(raw.tasks)) {
        if (key !== "capabilities") issues.push(`tasks.${key} is not a key of the tasks surface`);
      }
      const capabilities = checkCapabilities(raw.tasks.capabilities, issues);
      if (capabilities) tasks = { capabilities };
    }
  }
  let code: PluginManifest["code"];
  if (raw.code !== undefined) {
    if (!isRecord(raw.code)) issues.push("code must be an object");
    else {
      for (const key of Object.keys(raw.code)) {
        if (key !== "hosts") issues.push(`code.${key} is not a key of the code surface`);
      }
      const hosts = stringList(
        "code.hosts",
        raw.code.hosts,
        MANIFEST_LIMITS.network,
        CODE_HOST,
        "a host name",
        issues,
      );
      if (hosts.length === 0) issues.push("code.hosts must name the host names it serves");
      else code = { hosts };
    }
  }
  let tools: PluginToolDecl[] | undefined;
  if (raw.tools !== undefined) tools = checkTools(raw.tools, issues);
  if (issues.length > 0) throw invalid(id, issues);
  const manifest: PluginManifest = {
    id: id as string,
    version: version as string,
    api: api as number,
    entry: entry as string,
    env,
    network,
    credentials,
  };
  if (typeof raw.description === "string") manifest.description = raw.description;
  if (oauth) manifest.oauth = oauth;
  if (options) manifest.options = options;
  if (tasks) manifest.tasks = tasks;
  if (code) manifest.code = code;
  if (tools) manifest.tools = tools;
  return manifest;
}

const SCOPE = /^[\x21-\x7e]{1,100}$/;
const OAUTH_KEYS = new Set([
  "authorize",
  "token",
  "register",
  "client_id",
  "revoke",
  "scopes",
  "label",
]);

/** The host of an address a sign-in may use: `https`, or `http` to this machine; undefined for anything else. */
function oauthHost(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 500) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.hash) return undefined;
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
  return url.host;
}

/**
 * `oauth`: one sign-in for each name of `credentials` that is not the node's own, each address on a host the
 * manifest says it talks to.
 */
function checkOAuth(
  raw: unknown,
  credentials: readonly string[],
  network: readonly string[],
  issues: string[],
): Record<string, PluginOAuth> | undefined {
  const own = credentials.filter((n) => !(PLUGIN_CREDENTIALS as readonly string[]).includes(n));
  if (raw === undefined) {
    for (const name of own) issues.push(`credentials: "${name}" is described in no "oauth"`);
    return undefined;
  }
  if (!isRecord(raw)) {
    issues.push("oauth must be an object of sign-ins by name");
    return undefined;
  }
  const out: Record<string, PluginOAuth> = {};
  const declared = (host: string) =>
    network.some(
      (n) =>
        n === host ||
        n === host.replace(/:\d+$/, "") ||
        (n.startsWith("*.") && host.endsWith(n.slice(1))),
    );
  for (const [name, spec] of Object.entries(raw)) {
    const at = `oauth.${name}`;
    if (!own.includes(name)) {
      issues.push(`${at}: "${name}" is not a sign-in of "credentials"`);
      continue;
    }
    if (!isRecord(spec)) {
      issues.push(`${at} must be an object`);
      continue;
    }
    for (const key of Object.keys(spec)) {
      if (!OAUTH_KEYS.has(key)) issues.push(`${at}.${key} is not a key of a sign-in`);
    }
    const urls: Record<string, string> = {};
    for (const key of ["authorize", "token", "register", "revoke"] as const) {
      if (spec[key] === undefined) continue;
      const host = oauthHost(spec[key]);
      if (host === undefined) {
        issues.push(`${at}.${key} must be an https address`);
        continue;
      }
      if (!declared(host)) issues.push(`${at}.${key}: ${host} is not a host of "network"`);
      urls[key] = spec[key] as string;
    }
    if (urls.authorize === undefined || urls.token === undefined) {
      issues.push(`${at} must give authorize and token`);
    }
    const clientId = spec.client_id;
    if (clientId !== undefined && (typeof clientId !== "string" || !SCOPE.test(clientId))) {
      issues.push(`${at}.client_id must be one word of text`);
    }
    if (urls.register === undefined && clientId === undefined) {
      issues.push(`${at} must give register or client_id`);
    }
    const scopes = spec.scopes;
    if (
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      scopes.length > MANIFEST_LIMITS.scopes ||
      !scopes.every((x) => typeof x === "string" && SCOPE.test(x))
    ) {
      issues.push(`${at}.scopes must list 1-${MANIFEST_LIMITS.scopes} scopes`);
    }
    const label = spec.label;
    if (
      label !== undefined &&
      (typeof label !== "string" || label.length === 0 || label.length > 40)
    ) {
      issues.push(`${at}.label must be a short name`);
    }
    if (urls.authorize === undefined || urls.token === undefined || !Array.isArray(scopes))
      continue;
    out[name] = {
      authorize: urls.authorize,
      token: urls.token,
      ...(urls.register === undefined ? {} : { register: urls.register }),
      ...(typeof clientId === "string" ? { client_id: clientId } : {}),
      ...(urls.revoke === undefined ? {} : { revoke: urls.revoke }),
      scopes: [...(scopes as string[])],
      ...(typeof label === "string" ? { label } : {}),
    };
  }
  for (const name of own) {
    if (!(name in (raw as Record<string, unknown>)))
      issues.push(`credentials: "${name}" is described in no "oauth"`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** What a person is told a sign-in of a plugin gives it, at trust and in the plugin's card. */
export function credentialWords(m: Pick<PluginManifest, "oauth">, name: string): string {
  if (name === "github") return "the node's GitHub sign-in (every repository that account reaches)";
  const spec = m.oauth?.[name];
  if (spec === undefined) return name;
  const host = new URL(spec.authorize).host;
  return `your sign-in to ${spec.label ?? host} at ${host}, asking for ${spec.scopes.join(" ")}`;
}

/** The surfaces a manifest provides. */
export const manifestSurfaces = (m: PluginManifest): PluginSurface[] =>
  PLUGIN_SURFACES.filter((s) => (m as unknown as Record<string, unknown>)[s] !== undefined);

/** Refuse an `api` outside the host's range, naming both. */
export function checkApi(m: PluginManifest): void {
  const [low, high] = PLUGIN_API_SUPPORTED;
  if (m.api < low || m.api > high) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin "${m.id}" speaks plugin api ${m.api}; this kodel supports ${low === high ? low : `${low}-${high}`}`,
      undefined,
      { plugin: m.id, api: m.api, supported: [low, high] },
    );
  }
}

/** The task source kind of a plugin: `plugin:<id>`. */
export const pluginKind = (id: string): string => `plugin:${id}`;

/** The plugin id of a task source kind, or undefined when the kind is not a plugin's. */
export function pluginIdOf(kind: string): string | undefined {
  if (!kind.startsWith("plugin:")) return undefined;
  const id = kind.slice("plugin:".length);
  return PLUGIN_ID.test(id) ? id : undefined;
}
