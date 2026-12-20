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
import {
  CODE_HOST,
  invalid,
  isInsidePath,
  isRecord,
  MANIFEST_FILE,
  PLUGIN_ID,
  stringList,
} from "./manifest-shared";
import {
  type PluginAuthDecl,
  type PluginCheckDecl,
  type PluginMeta,
  type PluginStepDecl,
  type PluginUi,
  readManifestV2,
} from "./manifest-v2";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";
import type { PluginPermissions } from "./patterns";

export { isInsidePath, MANIFEST_FILE, PLUGIN_ID };

/**
 * The manifest versions (`"api"`) this Kodel reads: the version of the manifest and of the JS API (`host`, `ctx`) a
 * plugin is written for. The protocol between kodel and the plugin process has its own version
 * (`PLUGIN_PROTOCOL_SUPPORTED`).
 */
export const PLUGIN_API_SUPPORTED = [1, 2] as const;

/**
 * The manifest versions this Kodel also runs: api 1 by the host of protocol 1, api 2 by the runtime of protocol 2 (on
 * Node 25+, its network through the node).
 */
export const PLUGIN_API_RUNNABLE = [1, 2] as const;

/** Every surface a manifest may name, in the order the trust summary lists them. */
export const PLUGIN_SURFACES = ["tasks", "code", "tools", "events", "ui"] as const;
export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

/** The surfaces this Kodel builds. The others are refused by name, never half-loaded. */
export const BUILT_SURFACES: readonly PluginSurface[] = ["tasks", "code", "tools"];

/**
 * The node's own sign-ins a plugin may ask for (`host.credentials.get`): read live at every call, so a person who
 * signs in again is seen at once, and never put in the plugin's environment.
 */
export const PLUGIN_CREDENTIALS = ["github"] as const;
export type PluginCredential = (typeof PLUGIN_CREDENTIALS)[number];

export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HOST =
  /^(\*\.)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*(:\d{1,5})?$/;

export const MANIFEST_LIMITS = {
  bytes: 64 * 1024,
  env: 20,
  network: 20,
  version: 64,
  description: 500,
} as const;

export interface PluginManifest {
  id: string;
  version: string;
  api: number;
  /** The module the plugin process imports, relative to the plugin's folder. */
  entry: string;
  description?: string;
  /** Api 1: the only variables the plugin process gets. Always empty in api 2 (secrets are options). */
  env: string[];
  /** Api 1: hosts it talks to, shown at trust, not enforced. Always empty in api 2 (`permissions.network`). */
  network: string[];
  /** Api 1: the node's sign-ins it asks for (`host.credentials.get`). Always empty in api 2 (`auth`). */
  credentials: PluginCredential[];
  /** Api 2: what the plugin needs of the node; `kodel` is the oldest Kodel it works on. */
  requires?: { kodel: string };
  /** Api 2: its name for people; the `id` is shown beside it. */
  title?: string;
  /** Api 2: everything the plugin may do, enforced by the node (`checkPermission`). */
  permissions?: PluginPermissions;
  /** Api 2: its sign-ins. */
  auth?: PluginAuthDecl[];
  /** Api 2: the process gives a list of tools that may change (`host.tools.dynamic`). */
  dynamic_tools?: true;
  /** Api 2: kinds of steps. */
  steps?: PluginStepDecl[];
  /** Api 2: kinds of checks. */
  checks?: PluginCheckDecl[];
  /** Api 2: views in the window. */
  ui?: PluginUi;
  /** Api 2: for people and the catalog. */
  meta?: PluginMeta;
  /**
   * Api 2: what this kodel passed over or turned off (unknown keys of the display zone, unknown values of open
   * enumerations), for `kodel plugin doctor`. Absent when there is none.
   */
  warnings?: string[];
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
  /** Api 2: given only where a tool list names it, never implicitly. */
  explicit?: boolean;
  /** Api 2: how many times one attempt of a step may call it; no limit when absent. */
  per_attempt?: number;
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
  "fs",
  "options",
  ...PLUGIN_SURFACES,
]);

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
  return caps;
}

/** Top-level keys of api 2: a manifest that uses one is written for api 2 and must say so. */
const API2_KEYS = [
  "requires",
  "title",
  "permissions",
  "auth",
  "dynamic_tools",
  "steps",
  "checks",
  "ui",
  "author",
  "homepage",
  "repository",
  "license",
  "icon",
  "categories",
  "keywords",
  "screenshots",
] as const;

/** The api 2 keys an api 1 manifest uses, at the top, in its tools and in its options. */
function api2KeysOf(raw: Record<string, unknown>): string[] {
  const found: string[] = API2_KEYS.filter((k) => raw[k] !== undefined);
  if (Array.isArray(raw.tools)) {
    for (const t of raw.tools) {
      if (!isRecord(t)) continue;
      for (const k of ["explicit", "per_attempt", "audience"]) {
        if (t[k] !== undefined && !found.includes(`tools[].${k}`)) found.push(`tools[].${k}`);
      }
    }
  }
  const props =
    isRecord(raw.options) && isRecord(raw.options.properties) ? raw.options.properties : {};
  for (const p of Object.values(props)) {
    if (!isRecord(p)) continue;
    for (const k of ["secret", "scope", "title"]) {
      if (p[k] !== undefined && !found.includes(`options.${k}`)) found.push(`options.${k}`);
    }
  }
  return found;
}

/** A Kodel version as `requires.kodel` writes it: `0.4`, `0.4.1`, `1.0.0-beta.2`. */
const KODEL_VERSION =
  /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:-[0-9A-Za-z.-]{1,64})?$/;

/**
 * Compare two Kodel versions by MAJOR.MINOR.PATCH (a missing PATCH is 0). A pre-release counts as its release: a beta
 * of 0.4 meets `requires.kodel: "0.4"`, since the betas are how a release is tried.
 */
export function compareKodelVersions(a: string, b: string): number | undefined {
  const pa = KODEL_VERSION.exec(a);
  const pb = KODEL_VERSION.exec(b);
  if (!pa || !pb) return undefined;
  for (const i of [1, 2, 3]) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

export interface ParseManifestOptions {
  /**
   * The version of this Kodel, to check `requires.kodel`. Without it the requirement is read and kept, not checked:
   * every caller that installs or starts a plugin passes it.
   */
  kodel?: string;
  /**
   * The plugin ships inside kodel (`from: builtin:<name>`): its id may be one kodel keeps for itself (`github`). Only
   * the node passes it, for a folder of the plugins it ships; an author's plugin never is.
   */
  bundled?: boolean;
}

/**
 * Parse and check a manifest, in two steps (plugin api 2, docs/plans/plugin_api_design.md, section 3).
 *
 * 1. The envelope: `id`, `api` (1 when absent) and `requires`. An `api` newer than this Kodel reads, or a
 *    `requires.kodel` newer than this Kodel, is `PLUGIN_API_UNSUPPORTED` before anything else is read: a plugin
 *    written for a later Kodel is told apart from a broken one.
 * 2. The rest, by the rules of its `api`. Every problem is collected and refused at once as `PLUGIN_INVALID` with
 *    `details.issues`.
 */
export function parseManifest(text: string, opts: ParseManifestOptions = {}): PluginManifest {
  if (new TextEncoder().encode(text).length > MANIFEST_LIMITS.bytes) {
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
  const named = id ?? (typeof raw.id === "string" ? raw.id.slice(0, 64) : undefined);

  const api = raw.api === undefined ? 1 : raw.api;
  if (typeof api !== "number" || !Number.isInteger(api) || api < 1) {
    throw invalid(id, [...issues, "api must be a whole number (2)"]);
  }
  const [low, high] = PLUGIN_API_SUPPORTED;
  if (api > high) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin${named ? ` "${named}"` : ""} is written for plugin api ${api}; this kodel supports ${low}-${high}: update kodel`,
      undefined,
      { plugin: named ?? null, api, supported: [low, high] },
    );
  }
  let requires: PluginManifest["requires"];
  if (raw.requires !== undefined) {
    const req = raw.requires;
    if (!isRecord(req)) issues.push('requires must be an object: { "kodel": "0.4" }');
    else {
      for (const key of Object.keys(req)) {
        if (key !== "kodel") issues.push(`requires.${key} is not a requirement this kodel knows`);
      }
      if (typeof req.kodel !== "string" || !KODEL_VERSION.test(req.kodel)) {
        issues.push('requires.kodel must be a version of kodel: "0.4", "0.4.1"');
      } else {
        requires = { kodel: req.kodel };
        if (opts.kodel !== undefined && (compareKodelVersions(opts.kodel, req.kodel) ?? -1) < 0) {
          throw new KodelError(
            "PLUGIN_API_UNSUPPORTED",
            `plugin${named ? ` "${named}"` : ""} needs kodel ${req.kodel} or newer; this is kodel ${opts.kodel}: update kodel`,
            undefined,
            { plugin: named ?? null, requires: req.kodel, kodel: opts.kodel },
          );
        }
      }
    }
  }
  if (api === 1) {
    const v2 = api2KeysOf(raw);
    if (v2.length > 0) {
      throw invalid(id, [
        `this manifest uses "api": 2 keys (${v2.join(", ")}): ${raw.api === undefined ? "add" : "set"} "api": 2`,
      ]);
    }
    return readManifestV1(raw, id, issues);
  }
  const warnings: string[] = [];
  const body = readManifestV2(raw, id, issues, warnings, opts.bundled === true);
  if (issues.length > 0) throw invalid(id, issues, warnings);
  const manifest: PluginManifest = { id: id as string, api, ...body };
  if (requires) manifest.requires = requires;
  if (warnings.length > 0) manifest.warnings = warnings;
  return manifest;
}

/** The body of a manifest of api 1, read as it always was. */
function readManifestV1(
  raw: Record<string, unknown>,
  id: string | undefined,
  issues: string[],
): PluginManifest {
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
    PLUGIN_CREDENTIALS.length,
    new RegExp(`^(${PLUGIN_CREDENTIALS.join("|")})$`),
    `a sign-in of the node (${PLUGIN_CREDENTIALS.join(", ")})`,
    issues,
  ) as PluginCredential[];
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
    api: 1,
    entry: entry as string,
    env,
    network,
    credentials,
  };
  if (typeof raw.description === "string") manifest.description = raw.description;
  if (options) manifest.options = options;
  if (tasks) manifest.tasks = tasks;
  if (code) manifest.code = code;
  if (tools) manifest.tools = tools;
  return manifest;
}

/** The surfaces a manifest provides. */
export const manifestSurfaces = (m: PluginManifest): PluginSurface[] =>
  PLUGIN_SURFACES.filter((s) => (m as unknown as Record<string, unknown>)[s] !== undefined);

/**
 * Refuse to run a plugin whose `api` this Kodel reads but does not run yet (`PLUGIN_API_RUNNABLE`), naming both:
 * called before a plugin process starts, so a plugin of api 2 is never run by the host of api 1.
 */
export function checkApi(m: PluginManifest): void {
  const [low, high]: readonly number[] = PLUGIN_API_RUNNABLE;
  if (m.api < (low as number) || m.api > (high as number)) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin "${m.id}" is written for plugin api ${m.api}; this kodel runs plugin api ${low === high ? low : `${low}-${high}`} so far`,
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
