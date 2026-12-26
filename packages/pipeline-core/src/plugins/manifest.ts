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
import { invalid, isInsidePath, isRecord, MANIFEST_FILE, PLUGIN_ID } from "./manifest-shared";
import {
  type PluginAuthDecl,
  type PluginCheckDecl,
  type PluginMeta,
  type PluginPlace,
  type PluginSidecarDecl,
  type PluginSkillDecl,
  type PluginStepDecl,
  readManifestV2,
} from "./manifest-v2";
import type { ObjectSchema } from "./options-schema";
import type { PluginPermissions } from "./patterns";

export { isInsidePath, MANIFEST_FILE, PLUGIN_ID };

/**
 * The plugin api this Kodel reads and runs (`"api"` of the manifest): the version of the manifest and of the JS API
 * (`host`, `ctx`) a plugin is written for. The protocol between kodel and the plugin process is private to them.
 */
export const PLUGIN_API = 1;

/** Every surface a manifest may name, in the order the trust summary lists them. */
export const PLUGIN_SURFACES = ["tasks", "code", "tools", "events", "ui"] as const;
export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

/** The surfaces this Kodel builds. The others are refused by name, never half-loaded. */
export const BUILT_SURFACES: readonly PluginSurface[] = ["tasks", "code", "tools"];

export const MANIFEST_LIMITS = {
  bytes: 64 * 1024,
} as const;

export interface PluginManifest {
  id: string;
  version: string;
  api: number;
  /**
   * The module the plugin process imports, relative to the plugin's folder. Absent when the plugin has nothing to run
   * in the node (all its tools run in its sidecar, no checks, steps, tracker, code host or pages of its own).
   */
  entry?: string;
  description?: string;
  /** What the plugin needs of the node; `kodel` is the oldest Kodel it works on. */
  requires?: { kodel: string };
  /** Its name for people; the `id` is shown beside it. */
  title?: string;
  /** Everything the plugin may do, enforced by the node (`checkPermission`). */
  permissions?: PluginPermissions;
  /** Its sign-ins. */
  auth?: PluginAuthDecl[];
  /** The process gives a list of tools that may change (`host.tools.dynamic`). */
  dynamic_tools?: true;
  /** Kinds of steps. */
  steps?: PluginStepDecl[];
  /** Kinds of checks. */
  checks?: PluginCheckDecl[];
  /** Its blocks at the bottom of a step's card in a run's feed. */
  step_cards?: PluginPlace[];
  /** Its sections in a run's side panel. */
  run_sections?: PluginPlace[];
  /** Its windows in the side panel (`kodel://plugins/<id>/panels/<name>`). */
  panels?: PluginPlace[];
  /** The process it runs beside the agent. */
  sidecar?: PluginSidecarDecl;
  /** For people and the catalog. */
  meta?: PluginMeta;
  /**
   * What this kodel passed over or turned off (unknown keys of the display zone, unknown values of open
   * enumerations), for `kodel plugin doctor`. Absent when there is none.
   */
  warnings?: string[];
  options?: ObjectSchema;
  /**
   * What a pipeline sets for the plugin on its steps (`defaults.plugins.<id>`, a step's `plugins.<id>`), checked against
   * this schema when the pipeline is read with the plugin, and given to the plugin as `ctx.step.options`.
   */
  step_options?: ObjectSchema;
  tasks?: { capabilities: TaskAdapterCapabilities };
  /** A code host (`CodeHost`): the host names of the remotes it serves (`github.com`). */
  code?: { hosts: string[] };
  /**
   * Tools an agent may call (TASK-YX58): served as a connector of the node's catalog (`docs/connectors.md`). Declared
   * here, so the list and every schema are pinned by the person's approval; the process cannot add one.
   */
  tools?: PluginToolDecl[];
  /** Skills an agent may be given (`docs/skills.md`): folders of the plugin, read, never run. */
  skills?: PluginSkillDecl[];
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
  /** Given only where a tool list names it, never implicitly. */
  explicit?: boolean;
  /** How many times one attempt of a step may call it; no limit when absent. */
  per_attempt?: number;
  /** `sidecar`: the process beside the agent serves it; the plugin's own process when absent. */
  runs_in?: "sidecar";
  /**
   * A sidecar's tool: whether it touches or reads the screen (true when absent). While the person holds the screen
   * such a call is cancelled and refused; one with `screen: false` goes on.
   */
  screen?: boolean;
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
 * Parse and check a manifest, in two steps (docs/plans/plugin_api_design.md, section 3).
 *
 * 1. The envelope: `id`, `api` (required) and `requires`. An `api` this Kodel does not read, or a `requires.kodel`
 *    newer than this Kodel, is `PLUGIN_API_UNSUPPORTED` before anything else is read: a plugin written for another
 *    Kodel is told apart from a broken one.
 * 2. The rest. Every problem is collected and refused at once as `PLUGIN_INVALID` with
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

  const api = raw.api;
  if (typeof api !== "number" || !Number.isInteger(api)) {
    throw invalid(id, [...issues, `api must be a whole number: "api": ${PLUGIN_API}`]);
  }
  if (api !== PLUGIN_API) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin${named ? ` "${named}"` : ""} is written for plugin api ${api}; this kodel reads plugin api ${PLUGIN_API}`,
      undefined,
      { plugin: named ?? null, api, supported: [PLUGIN_API] },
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
  const warnings: string[] = [];
  const body = readManifestV2(raw, id, issues, warnings, opts.bundled === true);
  if (issues.length > 0) throw invalid(id, issues, warnings);
  const manifest: PluginManifest = { id: id as string, api: PLUGIN_API, ...body };
  if (requires) manifest.requires = requires;
  if (warnings.length > 0) manifest.warnings = warnings;
  return manifest;
}

/** The surfaces a manifest provides. */
export const manifestSurfaces = (m: PluginManifest): PluginSurface[] =>
  PLUGIN_SURFACES.filter((s) =>
    // The window: any of its places.
    s === "ui"
      ? [m.step_cards, m.run_sections, m.panels].some((l) => (l ?? []).length > 0)
      : (m as unknown as Record<string, unknown>)[s] !== undefined,
  );

/**
 * Refuse to run a plugin whose `api` this Kodel does not run, naming both: called before a plugin process starts (a
 * manifest read by another Kodel, or a record written before, may name another).
 */
export function checkApi(m: PluginManifest): void {
  if (m.api !== PLUGIN_API) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin "${m.id}" is written for plugin api ${m.api}; this kodel runs plugin api ${PLUGIN_API}`,
      undefined,
      { plugin: m.id, api: m.api, supported: [PLUGIN_API] },
    );
  }
}

/** The task source kind of a plugin: `plugin:<id>`. */
export const pluginKind = (id: string): string => `plugin:${id}`;

/** The module the plugin's own process imports; a plugin with none (only a sidecar) has no such process. */
export function processEntry(m: PluginManifest): string {
  if (m.entry === undefined) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `plugin "${m.id}" has no entry: it runs nothing in the node, only beside the agent (sidecar)`,
      undefined,
      { plugin: m.id },
    );
  }
  return m.entry;
}

/** The plugin id of a task source kind, or undefined when the kind is not a plugin's. */
export function pluginIdOf(kind: string): string | undefined {
  if (!kind.startsWith("plugin:")) return undefined;
  const id = kind.slice("plugin:".length);
  return PLUGIN_ID.test(id) ? id : undefined;
}
