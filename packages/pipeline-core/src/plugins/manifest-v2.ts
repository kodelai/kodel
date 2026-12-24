/**
 * The body of a plugin manifest (docs/plans/plugin_api_design.md, sections 3-12 and 17). The envelope
 * (`id`, `api`, `requires`) is read before this by `parseManifest`.
 *
 * Two zones. The strict zone is everything that allows or turns something on (`permissions`, `options`, `auth`,
 * `tools`, `dynamic_tools`, `tasks`, `code`, `steps`, `checks`, `sidecar`) and the top level itself: an unknown key
 * there refuses the manifest, with every issue at once. The display zone (the entries of the places `step_cards`,
 * `run_sections` and `panels`, `author`, the capabilities of a tracker) passes an unknown key over and says so in
 * `warnings`, for `kodel plugin doctor`; an entry of a place with a key it does not know is turned off.
 *
 * Open enumerations (`auth[].provider`, `steps[].base`, `builtin` of a place, `categories`) turn off only their own
 * element when this kodel does not know the value: the element is kept with `disabled` saying why. Inside
 * `permissions` an unknown value is always an error: a permission cannot be understood "roughly".
 */

import {
  SKILL_AGENT_NAME_MAX,
  SKILL_SOURCE_WORDS,
  skillAgentName,
  skillNameProblem,
} from "../skills";
import type { TaskAdapterCapabilities } from "../tasks";
import type { PluginManifest, PluginToolDecl } from "./manifest";
import { CODE_HOST, isInsidePath, isRecord, stringList } from "./manifest-shared";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";
import {
  checkExecPattern,
  checkPathPattern,
  type ExecRule,
  type LinkRule,
  type NetworkRule,
  type PathRule,
  PERMISSION_LIMITS,
  type PluginPermissions,
  parseHostPattern,
} from "./patterns";

/** `id`s a plugin cannot take: Kodel's own words, and names a pipeline or a tool list gives a meaning. */
export const RESERVED_PLUGIN_IDS = [
  "kodel",
  "mcp",
  "self",
  "host",
  "core",
  "builtin",
  "system",
  "node",
  "server",
  "project",
  "run",
  "pipeline",
  "task",
  "step",
  "check",
  "agent",
  "manager",
  "worker",
  "plugin",
  "ui",
  "code",
  "local",
  "github",
  "history",
  "all",
  "none",
  "default",
] as const;
export const RESERVED_PLUGIN_ID_PREFIXES = ["kodel-", "x-"] as const;

/** The limits of section 17 that a manifest meets. They only grow: a manifest valid today stays valid. */
export const MANIFEST_V2_LIMITS = {
  title: 60,
  description: 200,
  version: 64,
  tools: 64,
  toolDescription: 1_000,
  /** `<id>__<tool>`: what an agent sees before its engine's own prefix, the same for every engine. */
  toolFullName: 48,
  toolTimeoutS: 600,
  perAttempt: 10_000,
  checkTimeoutS: 1_800,
  steps: 16,
  checks: 32,
  outcomes: 16,
  auth: 8,
  scopes: 50,
  /** The entries of `step_cards`, `run_sections` and `panels` together. */
  places: 16,
  /** How long a check may wait for something outside (`wait_s`): 6 hours. */
  checkWaitS: 21_600,
  /** `sidecar.install.outputs`: files of one platform. */
  installOutputs: 64,
  keywords: 20,
  screenshots: 10,
  text: 500,
} as const;

/** A name inside a plugin (a tool, a step, a check, a sign-in, a view): one `_` at a time, since `__` splits names. */
export const PLUGIN_NAME_V2 = /^[a-z](?:[a-z0-9]|_(?!_))*$/;
const SHORT_NAME = /^[a-z](?:[a-z0-9]|_(?!_)){0,31}$/;
const OUTCOME = /^[a-z][a-z0-9_-]{0,31}$/;
const REPO = /^[A-Za-z0-9._-]{1,64}$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** Control and bidi characters: never in a text a person reads (a name that reads as another one). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;

/** Values of the open enumerations that this kodel knows. */
export const AUTH_PROVIDERS = ["oauth2", "github"] as const;
export const AUTH_FLOWS = ["device"] as const;
export const STEP_BASES = ["agent"] as const;
/** The places of the window a plugin may draw in: top-level lists of the manifest. */
export const PLACE_KINDS = ["step_cards", "run_sections", "panels"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];
/** The components of Kodel a place may name (`builtin`): the plugin gives only data. */
export const PLACE_BUILTINS = ["pull_request", "live_screen"] as const;
/** The newest version of the styles and the bridge a page (`html`) may be written for. */
export const UI_KIT_SUPPORTED = 1;
/** The kinds of sandbox a sidecar may say what it needs for. */
export const SIDECAR_SANDBOXES = ["none", "disk", "docker", "server"] as const;
/** The platforms `sidecar.install.outputs` may name. */
export const SIDECAR_PLATFORMS = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "win32-x64",
] as const;
export const PLUGIN_CATEGORIES = ["tools", "tasks", "steps", "checks", "ui", "skills"] as const;

/** A sign-in of a plugin (`auth[]`, section 6). */
export interface PluginAuthDecl {
  name: string;
  /** Who runs the sign-in: `oauth2` (the plugin's own) or `github` (the node's). Open: see `disabled`. */
  provider: string;
  title?: string;
  /** The plugin does not start until the person signed in. */
  required: boolean;
  /** `oauth2`: every way the service signs in; kodel offers those it knows. Unknown ones are no error. */
  flows?: string[];
  authorize_url?: string;
  token_url?: string;
  device_url?: string;
  scopes?: string[];
  client_id?: string;
  /** Set when this kodel cannot use the sign-in (a provider it does not know): why. */
  disabled?: string;
}

export interface PluginStepOutcome {
  name: string;
  title?: string;
}

/** A kind of step a plugin adds (`steps[]`, section 11): `<id>.<name>` in a pipeline. */
export interface PluginStepDecl {
  name: string;
  /** What the step is built on: `agent` today. Open: see `disabled`. */
  base: string;
  title?: string;
  description?: string;
  /** The schema of `settings:` of the step in a pipeline. */
  settings?: ObjectSchema;
  /** Its outcomes; one, `done`, when the manifest names none. */
  outcomes: PluginStepOutcome[];
  /** The plugin's own tools the step gives its agent, as `<id>.<tool>`. */
  tools: string[];
  /** The plugin's own skills the step hands its agent at every attempt, as `<id>.<skill>` (`docs/skills.md`). */
  skills?: string[];
  disabled?: string;
}

/** A skill a plugin brings (`skills[]`, `docs/skills.md`): a folder of the plugin with a `SKILL.md`. */
export interface PluginSkillDecl {
  /** The skill's name; its frontmatter says the same, the agent sees `<id>-<name>`. */
  name: string;
  /** Its folder, relative to the plugin's. */
  path: string;
  roles: ("worker" | "manager")[];
  /** Given only where a pipeline names it, never implicitly. */
  explicit?: boolean;
}

/** A kind of check a plugin adds (`checks[]`, section 11): `<id>.<name>` in a pipeline. */
export interface PluginCheckDecl {
  name: string;
  description?: string;
  /** The schema of the check's `params`; kept apart from Kodel's own keys (`max_rounds`, `timeout_s`). */
  params?: ObjectSchema;
  /** How long one run of the check may take; 120 s when absent. */
  timeout_s?: number;
  /** How long the check may answer "too early" (`pending`) in all; 45 minutes when absent, at most 6 hours. */
  wait_s?: number;
}

/**
 * One entry of a place of the window (`step_cards[]`, `run_sections[]`, `panels[]`): the plugin's page in a frame
 * (`html` with its `kit`) or a component of Kodel fed with the plugin's data (`builtin`).
 */
export interface PluginPlace {
  /** Unique within its list: it is part of the address (`kodel://plugins/<id>/panels/<name>`). */
  name: string;
  /** Its caption; the plugin's title when absent. */
  title?: string;
  /** A rough filter the host applies itself: kinds of steps (`agent` is the built-in one), facts of this plugin. */
  when?: { step_kinds?: string[]; facts?: string[] };
  html?: string;
  /** The version of the styles and the bridge the page is written for; with `html` only. */
  kit?: number;
  builtin?: string;
  /** Set when this kodel does not show the entry (a key, `when` key, kit or component it does not know): why. */
  disabled?: string;
}

/** The image a sidecar runs in for a sandbox kind that needs one: always pinned by its digest. */
export interface PluginSidecarImage {
  image: string;
}

/** The process a plugin runs beside the agent (`sidecar`). */
export interface PluginSidecarDecl {
  /** Its own module, relative to the plugin's folder. */
  entry: string;
  /** What the person installs from the plugin's card before the sidecar can run in `none` and `disk`. */
  install?: {
    label: string;
    command: string[];
    /** The hosts the installer may reach (shown when the person agrees). */
    network: string[];
    /** The files it must leave in the install folder, by platform, with their sha256. */
    outputs: Record<string, { path: string; sha256: string }[]>;
  };
  /** What each kind of sandbox needs; a kind not named here makes the sidecar unavailable there. */
  sandbox: {
    none?: Record<string, never>;
    disk?: Record<string, never>;
    docker?: PluginSidecarImage;
    server?: PluginSidecarImage;
  };
  /**
   * Whose it is: `session` (one process per agent session, gone with it; the default) or `workspace` (one process per
   * workspace, shared by its sessions and runs, started and stopped by `lifetime`).
   */
  scope?: "session" | "workspace";
  /** When a workspace's sidecar starts and stops (`scope: "workspace"`); the node clamps it to its limits. */
  lifetime?: PluginSidecarLifetime;
}

/** What keeps a workspace's sidecar running, apart from its idle time. */
export const SIDECAR_KEEPS = ["session", "watched", "held", "asked"] as const;
export type SidecarKeep = (typeof SIDECAR_KEEPS)[number];

/** The lifetime of a workspace's sidecar. */
export interface PluginSidecarLifetime {
  /** `on_call`: at the first call of one of its tools; a person may also start it from the window. */
  start: "on_call";
  /** How long it runs with nothing that keeps it. */
  idle_stop_s: number;
  /**
   * What keeps it: a session that is connected, a window that watches its screen, a person that drives it, an agent's
   * request that waits for the person.
   */
  keep_while: SidecarKeep[];
}

/** A lifetime's bounds, and what a manifest that names none gets. */
export const SIDECAR_LIFETIME_LIMITS = { idle_min_s: 60, idle_max_s: 7 * 24 * 3600 } as const;
export const SIDECAR_LIFETIME_DEFAULT: PluginSidecarLifetime = {
  start: "on_call",
  idle_stop_s: 30 * 60,
  keep_while: ["session", "watched", "held", "asked"],
};

/** For people and the catalog: changes nothing in how the plugin works. */
export interface PluginMeta {
  author?: { name: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  icon?: string;
  categories?: string[];
  keywords?: string[];
  screenshots?: string[];
}

const TOP_KEYS = new Set([
  "id",
  "api",
  "requires",
  "version",
  "entry",
  "title",
  "description",
  "permissions",
  "options",
  "step_options",
  "auth",
  "tools",
  "dynamic_tools",
  "skills",
  "tasks",
  "code",
  "steps",
  "checks",
  "step_cards",
  "run_sections",
  "panels",
  "sidecar",
  "author",
  "homepage",
  "repository",
  "license",
  "icon",
  "categories",
  "keywords",
  "screenshots",
]);

/** Keys a plugin manifest does not have, each with what to write instead. */
const REPLACED_KEYS: Record<string, string> = {
  env: 'env is not a key of a plugin manifest: declare each secret as an option field with "secret": true',
  network: "network is not a key of a plugin manifest: put the hosts in permissions.network",
  credentials:
    'credentials is not a key of a plugin manifest: declare the sign-in in auth, e.g. [{ "name": "github", "provider": "github" }]',
  fs: "fs is not a key of a plugin manifest: a run's working copy is read with permissions.read",
};

const SURFACES_V2 = [
  "tasks",
  "code",
  "tools",
  "dynamic_tools",
  "skills",
  "steps",
  "checks",
  "step_cards",
  "run_sections",
  "panels",
] as const;

/** What the reader of the body collects: problems refuse the manifest, warnings are for `doctor`. */
interface Reading {
  id: string | undefined;
  issues: string[];
  warnings: string[];
}

function humanText(
  r: Reading,
  at: string,
  value: unknown,
  max: number,
  required = false,
): string | undefined {
  if (value === undefined) {
    if (required) r.issues.push(`${at} is required`);
    return undefined;
  }
  if (typeof value !== "string" || value === "" || value.length > max) {
    r.issues.push(`${at} must be text of 1 to ${max} characters`);
    return undefined;
  }
  if (UNSAFE_TEXT.test(value)) {
    r.issues.push(`${at} holds a control or text-direction character`);
    return undefined;
  }
  return value;
}

function httpsUrl(r: Reading, at: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MANIFEST_V2_LIMITS.text) {
    r.issues.push(`${at} must be an https address`);
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    r.issues.push(`${at} must be an https address`);
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    r.issues.push(`${at} must be an https address without a user or password`);
    return undefined;
  }
  return value;
}

function flag(r: Reading, at: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    r.issues.push(`${at} must be true or false`);
    return undefined;
  }
  return value;
}

function wholeNumber(
  r: Reading,
  at: string,
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    r.issues.push(`${at} must be a whole number, ${min} to ${max}`);
    return undefined;
  }
  return value;
}

function list(r: Reading, at: string, value: unknown, max: number): unknown[] {
  if (!Array.isArray(value)) {
    r.issues.push(`${at} must be a list`);
    return [];
  }
  if (value.length > max) r.issues.push(`${at}: at most ${max}`);
  return value;
}

function strictKeys(r: Reading, at: string, value: Record<string, unknown>, known: string[]) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key))
      r.issues.push(`${at}.${key} is not a key of ${at.replace(/\[\d+\]$/, "[]")}`);
  }
}

function displayKeys(r: Reading, at: string, value: Record<string, unknown>, known: string[]) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key))
      r.warnings.push(`${at}.${key} is not known to this kodel: passed over`);
  }
}

function schema(r: Reading, at: string, value: unknown, role: "options" | "schema") {
  if (value === undefined) return undefined;
  const problems = checkOptionsSchema(value, { role, at });
  r.issues.push(...problems);
  return problems.length === 0 ? (value as unknown as ObjectSchema) : undefined;
}

function uniqueName(
  r: Reading,
  at: string,
  value: unknown,
  seen: Set<string>,
  test: RegExp = SHORT_NAME,
): string | undefined {
  if (typeof value !== "string" || !test.test(value)) {
    r.issues.push(
      `${at}.name must be lowercase letters, digits and single _, starting with a letter`,
    );
    return undefined;
  }
  if (seen.has(value)) r.issues.push(`${at}.name: "${value}" is declared twice`);
  seen.add(value);
  return value;
}

// ------------------------------------------------------------------------------------------ permissions

function readPermissions(
  r: Reading,
  value: unknown,
  options: ObjectSchema | undefined,
): PluginPermissions | undefined {
  if (!isRecord(value)) {
    r.issues.push("permissions must be an object");
    return undefined;
  }
  const kinds = ["network", "read", "write", "exec", "push", "links", "sidecar", "screen"];
  for (const key of Object.keys(value)) {
    if (!kinds.includes(key)) {
      r.issues.push(
        `permissions.${key} is not a permission (${kinds.join(", ")}); an unknown permission is never guessed`,
      );
    }
  }
  const out: PluginPermissions = {};
  if (value.network !== undefined) {
    const rules: NetworkRule[] = [];
    list(r, "permissions.network", value.network, PERMISSION_LIMITS.network).forEach((e, i) => {
      const at = `permissions.network[${i}]`;
      const entry = typeof e === "string" ? { host: e } : e;
      if (!isRecord(entry)) {
        r.issues.push(`${at} must be a host or an object`);
        return;
      }
      for (const key of Object.keys(entry)) {
        if (key !== "host" && key !== "option")
          r.issues.push(`${at}.${key} is not a key of a network entry`);
      }
      if ((entry.host === undefined) === (entry.option === undefined)) {
        r.issues.push(`${at} names either a host or an option`);
        return;
      }
      if (entry.host !== undefined) {
        const host = entry.host;
        const parsed =
          typeof host === "string" ? parseHostPattern(host) : { problem: "is not text" };
        if ("problem" in parsed) r.issues.push(`${at}: ${parsed.problem}`);
        else if (rules.some((x) => "host" in x && x.host === host))
          r.issues.push(`${at}: ${String(host)} is listed twice`);
        else rules.push({ host: host as string });
        return;
      }
      const name = entry.option;
      const prop = typeof name === "string" ? options?.properties[name] : undefined;
      if (typeof name !== "string" || prop === undefined) {
        r.issues.push(`${at}: option ${JSON.stringify(name)} is not an option of this plugin`);
      } else if (prop.type !== "string") {
        r.issues.push(`${at}: option ${name} must be a string (an address)`);
      } else if (prop.secret) {
        r.issues.push(`${at}: option ${name} is a secret; a host is never a secret`);
      } else rules.push({ option: name });
    });
    out.network = rules;
  }
  for (const kind of ["read", "write"] as const) {
    if (value[kind] === undefined) continue;
    const rules: PathRule[] = [];
    list(r, `permissions.${kind}`, value[kind], PERMISSION_LIMITS[kind]).forEach((e, i) => {
      const at = `permissions.${kind}[${i}]`;
      const entry = typeof e === "string" ? { path: e } : e;
      if (!isRecord(entry)) {
        r.issues.push(`${at} must be a path pattern or an object`);
        return;
      }
      const known = kind === "read" ? ["path", "repo", "ignored"] : ["path", "repo"];
      for (const key of Object.keys(entry)) {
        if (!known.includes(key)) r.issues.push(`${at}.${key} is not a key of a ${kind} entry`);
      }
      const problem =
        typeof entry.path === "string" ? checkPathPattern(entry.path) : "path must be a pattern";
      if (problem) {
        r.issues.push(`${at}: ${problem}`);
        return;
      }
      const rule: PathRule = { path: entry.path as string };
      if (entry.repo !== undefined) {
        if (typeof entry.repo !== "string" || !REPO.test(entry.repo))
          r.issues.push(`${at}.repo must name a repository of the project`);
        else rule.repo = entry.repo;
      }
      const ignored = flag(r, `${at}.ignored`, entry.ignored);
      if (ignored) rule.ignored = true;
      rules.push(rule);
    });
    out[kind] = rules;
  }
  if (value.exec !== undefined) {
    const rules: ExecRule[] = [];
    list(r, "permissions.exec", value.exec, PERMISSION_LIMITS.exec).forEach((e, i) => {
      const at = `permissions.exec[${i}]`;
      const entry = typeof e === "string" ? { command: e } : e;
      if (!isRecord(entry)) {
        r.issues.push(`${at} must be a command pattern or an object`);
        return;
      }
      for (const key of Object.keys(entry)) {
        if (key !== "command" && key !== "repo")
          r.issues.push(`${at}.${key} is not a key of an exec entry`);
      }
      const problem =
        typeof entry.command === "string"
          ? checkExecPattern(entry.command)
          : "command must be a pattern";
      if (problem) {
        r.issues.push(`${at}: ${problem}`);
        return;
      }
      const rule: ExecRule = { command: (entry.command as string).trim().split(/\s+/).join(" ") };
      if (entry.repo !== undefined) {
        if (typeof entry.repo !== "string" || !REPO.test(entry.repo))
          r.issues.push(`${at}.repo must name a repository of the project`);
        else rule.repo = entry.repo;
      }
      rules.push(rule);
    });
    out.exec = rules;
  }
  const push = value.push;
  if (push === true) out.push = { workflows: false };
  else if (isRecord(push)) {
    for (const key of Object.keys(push)) {
      if (key !== "workflows") r.issues.push(`permissions.push.${key} is not a key of push`);
    }
    out.push = { workflows: flag(r, "permissions.push.workflows", push.workflows) === true };
  } else if (push !== undefined && push !== false) {
    r.issues.push('permissions.push must be true or { "workflows": true }');
  }
  if (value.links !== undefined) out.links = readLinks(r, value.links, options);
  for (const kind of ["sidecar", "screen"] as const) {
    const v = value[kind];
    if (v === true) out[kind] = true;
    else if (v !== undefined && v !== false) r.issues.push(`permissions.${kind} must be true`);
  }
  return out;
}

const LINK_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/;

/** `permissions.links`: objects, as `network` has them; a host is exact, https, with no port. */
function readLinks(r: Reading, value: unknown, options: ObjectSchema | undefined): LinkRule[] {
  const rules: LinkRule[] = [];
  list(r, "permissions.links", value, PERMISSION_LIMITS.links).forEach((e, i) => {
    const at = `permissions.links[${i}]`;
    if (typeof e === "string") {
      r.issues.push(
        `${at}: a link entry is an object: { "host": "${e}", "any_path": true } for the whole host, { "host": "${e}", "path": "/owner/" } for a part of it`,
      );
      return;
    }
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(e)) {
      if (!["host", "path", "any_path", "option"].includes(key))
        r.issues.push(`${at}.${key} is not a key of a link entry`);
    }
    if (e.option !== undefined) {
      if (e.host !== undefined || e.path !== undefined || e.any_path !== undefined) {
        r.issues.push(`${at} names either an option or a host`);
        return;
      }
      const name = e.option;
      const prop = typeof name === "string" ? options?.properties[name] : undefined;
      if (typeof name !== "string" || prop === undefined)
        r.issues.push(`${at}: option ${JSON.stringify(name)} is not an option of this plugin`);
      else if (prop.type !== "string") r.issues.push(`${at}: option ${name} must be a string`);
      else if (prop.secret)
        r.issues.push(`${at}: option ${name} is a secret; a link is never a secret`);
      else rules.push({ option: name });
      return;
    }
    const host = e.host;
    const parsed = typeof host === "string" ? parseHostPattern(host) : { problem: "is not text" };
    if ("problem" in parsed) {
      r.issues.push(`${at}.host: ${parsed.problem}`);
      return;
    }
    if (
      host === "**" ||
      parsed.host.startsWith("*") ||
      parsed.scheme !== "https" ||
      parsed.port !== 443 ||
      host !== parsed.host
    ) {
      r.issues.push(`${at}.host must be one exact host name (no *, scheme or port): github.com`);
      return;
    }
    const anyPath = e.any_path;
    if ((e.path === undefined) === (anyPath === undefined)) {
      r.issues.push(`${at} has either path (a prefix: "/owner/") or "any_path": true`);
      return;
    }
    if (anyPath !== undefined) {
      if (anyPath !== true) r.issues.push(`${at}.any_path must be true`);
      else rules.push({ host: parsed.host, any_path: true });
      return;
    }
    if (typeof e.path !== "string" || !LINK_PATH.test(e.path) || e.path.split("/").includes("..")) {
      r.issues.push(`${at}.path must be a path that starts with /, without .. ("/kodelai/")`);
      return;
    }
    rules.push({ host: parsed.host, path: e.path });
  });
  return rules;
}

// ------------------------------------------------------------------------------------------ auth

function readAuth(r: Reading, value: unknown): PluginAuthDecl[] {
  const out: PluginAuthDecl[] = [];
  const seen = new Set<string>();
  list(r, "auth", value, MANIFEST_V2_LIMITS.auth).forEach((e, i) => {
    const at = `auth[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    const name = uniqueName(r, at, e.name, seen);
    if (typeof e.provider !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(e.provider)) {
      r.issues.push(`${at}.provider must name who runs the sign-in (oauth2, github)`);
      return;
    }
    const title = humanText(r, `${at}.title`, e.title, MANIFEST_V2_LIMITS.title);
    const required = flag(r, `${at}.required`, e.required) === true;
    if (name === undefined) return;
    const decl: PluginAuthDecl = { name, provider: e.provider, required };
    if (title !== undefined) decl.title = title;
    if (!(AUTH_PROVIDERS as readonly string[]).includes(e.provider)) {
      // A later kodel's provider may have keys of its own: they are not read here.
      decl.disabled = `the sign-in provider "${e.provider}" comes in a later version of kodel`;
      r.warnings.push(`${at}: ${decl.disabled}; this sign-in is off`);
      out.push(decl);
      return;
    }
    const scopes = (v: unknown) => {
      if (v === undefined) return undefined;
      const s = stringList(
        `${at}.scopes`,
        v,
        MANIFEST_V2_LIMITS.scopes,
        /^[!-~]{1,200}$/,
        "a scope",
        r.issues,
      );
      return s;
    };
    if (e.provider === "github") {
      strictKeys(r, at, e, ["name", "provider", "title", "required", "scopes"]);
      const s = scopes(e.scopes);
      if (s) decl.scopes = s;
      out.push(decl);
      return;
    }
    strictKeys(r, at, e, [
      "name",
      "provider",
      "title",
      "required",
      "flows",
      "authorize_url",
      "token_url",
      "device_url",
      "scopes",
      "client_id",
    ]);
    const flows = stringList(
      `${at}.flows`,
      e.flows,
      16,
      /^[a-z][a-z0-9_-]{0,31}$/,
      "a sign-in flow",
      r.issues,
    );
    if (flows.length === 0)
      r.issues.push(`${at}.flows must name the ways the service signs in (device, code)`);
    decl.flows = flows;
    for (const key of ["authorize_url", "token_url", "device_url"] as const) {
      const url = httpsUrl(r, `${at}.${key}`, e[key]);
      if (url !== undefined) decl[key] = url;
    }
    if (e.token_url === undefined) r.issues.push(`${at}.token_url is required`);
    if (flows.includes("device") && e.device_url === undefined)
      r.issues.push(`${at}.device_url is required by the device flow`);
    if (flows.includes("code") && e.authorize_url === undefined)
      r.issues.push(`${at}.authorize_url is required by the code flow`);
    const s = scopes(e.scopes);
    if (s) decl.scopes = s;
    if (e.client_id !== undefined) {
      if (typeof e.client_id !== "string" || !/^[!-~]{1,200}$/.test(e.client_id))
        r.issues.push(`${at}.client_id must be text without spaces`);
      else decl.client_id = e.client_id;
    }
    if (!flows.some((f) => (AUTH_FLOWS as readonly string[]).includes(f))) {
      r.warnings.push(
        `${at}: this kodel signs in with ${AUTH_FLOWS.join(", ")} only; this sign-in waits for a later kodel`,
      );
    }
    out.push(decl);
  });
  return out;
}

// ------------------------------------------------------------------------------------------ tools

function readTools(r: Reading, value: unknown): PluginToolDecl[] {
  const items = list(r, "tools", value, MANIFEST_V2_LIMITS.tools);
  if (Array.isArray(value) && value.length === 0)
    r.issues.push("tools must be a list of at least one tool");
  const out: PluginToolDecl[] = [];
  const seen = new Set<string>();
  items.forEach((e, i) => {
    const at = `tools[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    if (e.audience !== undefined) {
      r.issues.push(`${at}.audience is reserved for a later kodel; leave it out`);
    }
    strictKeys(r, at, e, [
      "name",
      "description",
      "input",
      "read_only",
      "timeout_s",
      "explicit",
      "per_attempt",
      "audience",
      "runs_in",
      "screen",
    ]);
    const name = uniqueName(r, at, e.name, seen, PLUGIN_NAME_V2);
    if (name !== undefined && r.id !== undefined) {
      const full = `${r.id}__${name}`;
      if (full.length > MANIFEST_V2_LIMITS.toolFullName) {
        r.issues.push(
          `${at}.name: ${full} is ${full.length - MANIFEST_V2_LIMITS.toolFullName} characters too long (an agent sees <id>__<name>, at most ${MANIFEST_V2_LIMITS.toolFullName})`,
        );
      }
    }
    const description = e.description;
    if (
      typeof description !== "string" ||
      description === "" ||
      description.length > MANIFEST_V2_LIMITS.toolDescription
    ) {
      r.issues.push(
        `${at}.description must be text of at most ${MANIFEST_V2_LIMITS.toolDescription} characters`,
      );
    }
    const before = r.issues.length;
    const input = schema(r, `${at}.input`, e.input, "schema");
    if (e.input === undefined) r.issues.push(`${at}.input is required`);
    const readOnly = flag(r, `${at}.read_only`, e.read_only);
    const explicit = flag(r, `${at}.explicit`, e.explicit);
    const timeout = wholeNumber(
      r,
      `${at}.timeout_s`,
      e.timeout_s,
      1,
      MANIFEST_V2_LIMITS.toolTimeoutS,
    );
    const perAttempt = wholeNumber(
      r,
      `${at}.per_attempt`,
      e.per_attempt,
      1,
      MANIFEST_V2_LIMITS.perAttempt,
    );
    if (e.runs_in !== undefined && e.runs_in !== "sidecar") {
      r.issues.push(`${at}.runs_in must be "sidecar" (or left out: the plugin's own process)`);
    }
    const screen = flag(r, `${at}.screen`, e.screen);
    if (screen !== undefined && e.runs_in !== "sidecar") {
      r.issues.push(`${at}.screen is for a tool that runs in the sidecar ("runs_in": "sidecar")`);
    }
    if (
      name === undefined ||
      input === undefined ||
      typeof description !== "string" ||
      r.issues.length > before
    )
      return;
    out.push({
      name,
      description,
      input,
      ...(readOnly === undefined ? {} : { read_only: readOnly }),
      ...(timeout === undefined ? {} : { timeout_s: timeout }),
      ...(explicit === undefined ? {} : { explicit }),
      ...(perAttempt === undefined ? {} : { per_attempt: perAttempt }),
      ...(e.runs_in === "sidecar" ? { runs_in: "sidecar" as const } : {}),
      ...(screen === undefined ? {} : { screen }),
    });
  });
  return out;
}

// ------------------------------------------------------------------------------------------ tasks

const CAPABILITY_FLAGS = [
  "subtasks",
  "fields",
  "priority",
  "types",
  "provenance",
  "links",
  "labels",
  "query",
] as const;

/** A tracker's capabilities are read openly: every one is optional, an unknown one is passed over. */
function readCapabilities(r: Reading, value: unknown): TaskAdapterCapabilities | undefined {
  if (value === undefined) value = {};
  if (!isRecord(value)) {
    r.issues.push("tasks.capabilities must be an object");
    return undefined;
  }
  displayKeys(r, "tasks.capabilities", value, [...CAPABILITY_FLAGS, "runs", "comment"]);
  const caps: TaskAdapterCapabilities = {
    subtasks: false,
    runs: "none",
    comment: "none",
    fields: false,
    priority: false,
    types: false,
  };
  for (const key of CAPABILITY_FLAGS) {
    const v = flag(r, `tasks.capabilities.${key}`, value[key]);
    if (v !== undefined) caps[key] = v;
  }
  const runs = value.runs;
  if (runs !== undefined) {
    if (runs === "none" || runs === "attach" || runs === "full") caps.runs = runs;
    else r.issues.push("tasks.capabilities.runs must be none, attach or full");
  }
  const comment = value.comment;
  if (comment !== undefined) {
    if (comment === "none" || comment === "append") caps.comment = comment;
    else r.issues.push("tasks.capabilities.comment must be none or append");
  }
  return caps;
}

// ------------------------------------------------------------------------------------------ steps, checks

/** `skills[]`: each a folder of the plugin, its roles, whether it is given only where named. */
function readSkills(r: Reading, value: unknown): PluginSkillDecl[] {
  const out: PluginSkillDecl[] = [];
  // A pipeline names a skill by its source: a plugin of these ids would take a word of kodel's own.
  if (r.id !== undefined && (SKILL_SOURCE_WORDS as readonly string[]).includes(r.id)) {
    r.issues.push(
      `skills: "${r.id}" names a source of skills of kodel's own; a plugin with skills takes another id`,
    );
    return out;
  }
  const seen = new Set<string>();
  list(r, "skills", value, 50).forEach((e, i) => {
    const at = `skills[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    strictKeys(r, at, e, ["name", "path", "roles", "explicit"]);
    const name = typeof e.name === "string" ? e.name : "";
    const bad = skillNameProblem(name);
    if (bad !== undefined) {
      r.issues.push(`${at}.name: ${bad}`);
      return;
    }
    if (seen.has(name)) {
      r.issues.push(`${at}.name: "${name}" is declared twice`);
      return;
    }
    seen.add(name);
    if (r.id !== undefined && skillAgentName("plugin", name, r.id).length > SKILL_AGENT_NAME_MAX) {
      r.issues.push(
        `${at}.name: an agent sees it as ${skillAgentName("plugin", name, r.id)}, longer than ${SKILL_AGENT_NAME_MAX}`,
      );
      return;
    }
    if (typeof e.path !== "string" || !isInsidePath(e.path)) {
      r.issues.push(`${at}.path must be a folder inside the plugin's folder`);
      return;
    }
    if (
      !Array.isArray(e.roles) ||
      e.roles.length === 0 ||
      !e.roles.every((x) => x === "worker" || x === "manager")
    ) {
      r.issues.push(`${at}.roles must list who is offered it: worker, manager or both`);
      return;
    }
    if (e.explicit !== undefined && typeof e.explicit !== "boolean") {
      r.issues.push(`${at}.explicit must be true or false`);
      return;
    }
    out.push({
      name,
      path: e.path,
      roles: [...new Set(e.roles as ("worker" | "manager")[])],
      ...(e.explicit === true ? { explicit: true } : {}),
    });
  });
  return out;
}

function readSteps(
  r: Reading,
  value: unknown,
  tools: PluginToolDecl[],
  skills: PluginSkillDecl[] = [],
): PluginStepDecl[] {
  const out: PluginStepDecl[] = [];
  const seen = new Set<string>();
  list(r, "steps", value, MANIFEST_V2_LIMITS.steps).forEach((e, i) => {
    const at = `steps[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    const name = uniqueName(r, at, e.name, seen);
    const title = humanText(r, `${at}.title`, e.title, MANIFEST_V2_LIMITS.title);
    const description = humanText(r, `${at}.description`, e.description, MANIFEST_V2_LIMITS.text);
    if (typeof e.base !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(e.base)) {
      r.issues.push(`${at}.base must name what the step is built on (agent)`);
      return;
    }
    if (name === undefined) return;
    const step: PluginStepDecl = { name, base: e.base, outcomes: [{ name: "done" }], tools: [] };
    if (title !== undefined) step.title = title;
    if (description !== undefined) step.description = description;
    if (!(STEP_BASES as readonly string[]).includes(e.base)) {
      step.disabled = `a step built on "${e.base}" comes in a later version of kodel`;
      r.warnings.push(`${at}: ${step.disabled}; the editor does not offer it`);
      out.push(step);
      return;
    }
    strictKeys(r, at, e, [
      "name",
      "base",
      "title",
      "description",
      "settings",
      "outcomes",
      "tools",
      "skills",
    ]);
    const settings = schema(r, `${at}.settings`, e.settings, "schema");
    if (settings) step.settings = settings;
    if (e.outcomes !== undefined) {
      const outcomes: PluginStepOutcome[] = [];
      list(r, `${at}.outcomes`, e.outcomes, MANIFEST_V2_LIMITS.outcomes).forEach((o, k) => {
        const oat = `${at}.outcomes[${k}]`;
        const entry = typeof o === "string" ? { name: o } : o;
        if (!isRecord(entry)) {
          r.issues.push(`${oat} must be a name or an object`);
          return;
        }
        strictKeys(r, oat, entry, ["name", "title"]);
        if (typeof entry.name !== "string" || !OUTCOME.test(entry.name)) {
          r.issues.push(`${oat}.name must be lowercase letters, digits, _ and -`);
          return;
        }
        if (entry.name === "restart_failed") {
          r.issues.push(`${oat}.name: restart_failed is the engine's own outcome`);
          return;
        }
        if (outcomes.some((x) => x.name === entry.name)) {
          r.issues.push(`${oat}.name: "${entry.name}" is declared twice`);
          return;
        }
        const t = humanText(r, `${oat}.title`, entry.title, MANIFEST_V2_LIMITS.title);
        outcomes.push(t === undefined ? { name: entry.name } : { name: entry.name, title: t });
      });
      if (Array.isArray(e.outcomes) && e.outcomes.length === 0)
        r.issues.push(`${at}.outcomes: a step has at least one outcome`);
      if (outcomes.length > 0) step.outcomes = outcomes;
    }
    if (e.tools !== undefined) {
      list(r, `${at}.tools`, e.tools, MANIFEST_V2_LIMITS.tools).forEach((t, k) => {
        const m = typeof t === "string" ? /^([a-z][a-z0-9-]*)\.([a-z][a-z0-9_]*)$/.exec(t) : null;
        const own = m && (m[1] === "self" || m[1] === r.id) ? m[2] : undefined;
        if (own === undefined) {
          r.issues.push(
            `${at}.tools[${k}]: ${JSON.stringify(t)} is not a tool of this plugin (self.<tool>); a pipeline names other tools in its own tools`,
          );
        } else if (!tools.some((x) => x.name === own)) {
          r.issues.push(`${at}.tools[${k}]: the plugin declares no tool "${own}"`);
        } else if (!step.tools.includes(`${r.id}.${own}`)) step.tools.push(`${r.id}.${own}`);
      });
    }
    if (e.skills !== undefined) {
      const own: string[] = [];
      list(r, `${at}.skills`, e.skills, 20).forEach((t, k) => {
        const m = typeof t === "string" ? /^([a-z][a-z0-9-]*)\.([a-z][a-z0-9-]*)$/.exec(t) : null;
        const name = m && (m[1] === "self" || m[1] === r.id) ? m[2] : undefined;
        if (name === undefined) {
          r.issues.push(
            `${at}.skills[${k}]: ${JSON.stringify(t)} is not a skill of this plugin (self.<skill>); a pipeline names other skills in its own skills`,
          );
        } else if (!skills.some((x) => x.name === name)) {
          r.issues.push(`${at}.skills[${k}]: the plugin declares no skill "${name}"`);
        } else if (!skills.some((x) => x.name === name && x.roles.includes("worker"))) {
          r.issues.push(
            `${at}.skills[${k}]: the skill "${name}" is not offered to a worker (roles)`,
          );
        } else if (!own.includes(`${r.id}.${name}`)) own.push(`${r.id}.${name}`);
      });
      if (own.length > 0) step.skills = own;
    }
    out.push(step);
  });
  return out;
}

function readChecks(r: Reading, value: unknown): PluginCheckDecl[] {
  const out: PluginCheckDecl[] = [];
  const seen = new Set<string>();
  list(r, "checks", value, MANIFEST_V2_LIMITS.checks).forEach((e, i) => {
    const at = `checks[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    strictKeys(r, at, e, ["name", "description", "params", "timeout_s", "wait_s"]);
    const name = uniqueName(r, at, e.name, seen);
    const description = humanText(r, `${at}.description`, e.description, MANIFEST_V2_LIMITS.text);
    const params = schema(r, `${at}.params`, e.params, "schema");
    const timeout = wholeNumber(
      r,
      `${at}.timeout_s`,
      e.timeout_s,
      1,
      MANIFEST_V2_LIMITS.checkTimeoutS,
    );
    const wait = wholeNumber(r, `${at}.wait_s`, e.wait_s, 1, MANIFEST_V2_LIMITS.checkWaitS);
    if (name === undefined) return;
    out.push({
      name,
      ...(description === undefined ? {} : { description }),
      ...(params === undefined ? {} : { params }),
      ...(timeout === undefined ? {} : { timeout_s: timeout }),
      ...(wait === undefined ? {} : { wait_s: wait }),
    });
  });
  return out;
}

// ------------------------------------------------------------------------------------------ ui, meta

const STEP_KIND = /^[a-z][a-z0-9-]{1,30}\.[a-z](?:[a-z0-9]|_(?!_)){0,31}$/;

const FACT_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const PLACE_KEYS = ["name", "title", "when", "html", "kit", "builtin"];

/**
 * A place of the window (`step_cards`, `run_sections`, `panels`). An entry is the display zone: a key or a `when` key
 * this kodel does not know, a kit newer than its own or a component it does not have turns that entry off (a warning),
 * never the manifest. What would make it unsafe or ambiguous (a bad name, `html` with `builtin`, a page outside the
 * folder, `live_screen` without the permission `screen`) refuses the manifest.
 */
function readPlaces(
  r: Reading,
  kind: PlaceKind,
  value: unknown,
  permissions: PluginPermissions | undefined,
): PluginPlace[] {
  const out: PluginPlace[] = [];
  const seen = new Map<string, true>();
  list(r, kind, value, MANIFEST_V2_LIMITS.places).forEach((e, i) => {
    const at = `${kind}[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    const name = e.name;
    if (typeof name !== "string" || !SHORT_NAME.test(name)) {
      r.issues.push(
        `${at}.name must be lowercase letters, digits and single _, starting with a letter`,
      );
      return;
    }
    // A Map, not an object: `constructor` and `__proto__` are names like any other.
    if (seen.has(name)) r.issues.push(`${at}.name: "${name}" is declared twice in ${kind}`);
    seen.set(name, true);
    const place: PluginPlace = { name };
    const title = humanText(r, `${at}.title`, e.title, MANIFEST_V2_LIMITS.title);
    if (title !== undefined) place.title = title;
    const off: string[] = [];
    for (const key of Object.keys(e)) {
      if (!PLACE_KEYS.includes(key)) off.push(`${key} is not known to this kodel`);
    }
    if ((e.html === undefined) === (e.builtin === undefined)) {
      r.issues.push(
        `${at} has either html (a page of the plugin) or builtin (a component of Kodel)`,
      );
      return;
    }
    if (e.html !== undefined) {
      if (typeof e.html !== "string" || !isInsidePath(e.html) || !/\.html?$/.test(e.html)) {
        r.issues.push(`${at}.html must be an .html file inside the plugin's folder`);
        return;
      }
      place.html = e.html;
      const kit = wholeNumber(r, `${at}.kit`, e.kit, 1, 1_000);
      if (e.kit === undefined)
        r.issues.push(
          `${at}.kit is required with html: the version of the styles and the bridge the page is written for`,
        );
      if (kit === undefined) return;
      place.kit = kit;
      if (kit > UI_KIT_SUPPORTED) {
        off.push(`it is written for ui kit ${kit}; this kodel has kit ${UI_KIT_SUPPORTED}`);
      }
    } else {
      if (e.kit !== undefined) r.issues.push(`${at}.kit goes with html only`);
      if (typeof e.builtin !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(e.builtin)) {
        r.issues.push(
          `${at}.builtin must name a component of Kodel (${PLACE_BUILTINS.join(", ")})`,
        );
        return;
      }
      place.builtin = e.builtin;
      if (!(PLACE_BUILTINS as readonly string[]).includes(e.builtin)) {
        off.push(`the component "${e.builtin}" comes in a later version of kodel`);
      } else if (e.builtin === "live_screen" && permissions?.screen !== true) {
        r.issues.push(`${at}: live_screen shows a screen: it needs the permission screen`);
        return;
      }
    }
    if (e.when !== undefined) {
      if (!isRecord(e.when)) {
        r.issues.push(`${at}.when must be an object`);
        return;
      }
      const when: NonNullable<PluginPlace["when"]> = {};
      for (const key of Object.keys(e.when)) {
        // Better not shown than shown in the wrong place.
        if (key !== "step_kinds" && key !== "facts")
          off.push(`when.${key} is not known to this kodel`);
      }
      if (e.when.step_kinds !== undefined) {
        when.step_kinds = [];
        for (const k of list(
          r,
          `${at}.when.step_kinds`,
          e.when.step_kinds,
          MANIFEST_V2_LIMITS.steps * 4,
        )) {
          if (typeof k !== "string" || (k !== "agent" && !STEP_KIND.test(k))) {
            r.issues.push(
              `${at}.when.step_kinds: ${JSON.stringify(k)} is not a kind of step (agent, or <plugin>.<step>)`,
            );
          } else when.step_kinds.push(k.startsWith("self.") && r.id ? `${r.id}.${k.slice(5)}` : k);
        }
      }
      if (e.when.facts !== undefined) {
        when.facts = [];
        for (const f of list(r, `${at}.when.facts`, e.when.facts, 16)) {
          if (typeof f !== "string" || !FACT_KEY.test(f) || f === "set")
            r.issues.push(`${at}.when.facts: ${JSON.stringify(f)} is not a key of a fact`);
          else when.facts.push(f);
        }
      }
      place.when = when;
    }
    if (off.length > 0) {
      place.disabled = off.join("; ");
      r.warnings.push(`${at} is not shown: ${place.disabled}`);
    }
    out.push(place);
  });
  return out;
}

const SHA256 = /^[0-9a-f]{64}$/;
/** An image pinned by its digest: `registry/name@sha256:<64 hex>`, a tag beside it allowed. */
const IMAGE_BY_DIGEST = /^[a-z0-9][a-z0-9._\-/:]{0,254}@sha256:[0-9a-f]{64}$/;

/** `sidecar`: the process beside the agent. It needs the permission `sidecar`. */
function readSidecar(
  r: Reading,
  value: unknown,
  permissions: PluginPermissions | undefined,
): PluginSidecarDecl | undefined {
  if (!isRecord(value)) {
    r.issues.push("sidecar must be an object");
    return undefined;
  }
  strictKeys(r, "sidecar", value, ["entry", "install", "sandbox", "scope", "lifetime"]);
  if (permissions?.sidecar !== true) {
    r.issues.push("sidecar runs programs beside the agent: it needs the permission sidecar");
  }
  const entry = value.entry;
  if (typeof entry !== "string" || !isInsidePath(entry) || !/\.(m?js|ts|mts)$/.test(entry)) {
    r.issues.push("sidecar.entry must be a .js, .mjs, .ts or .mts file inside the plugin's folder");
  }
  const sandbox: PluginSidecarDecl["sandbox"] = {};
  if (!isRecord(value.sandbox)) {
    r.issues.push(
      `sidecar.sandbox must say what each kind of sandbox needs (${SIDECAR_SANDBOXES.join(", ")})`,
    );
  } else {
    strictKeys(r, "sidecar.sandbox", value.sandbox, [...SIDECAR_SANDBOXES]);
    for (const kind of ["none", "disk"] as const) {
      const v = value.sandbox[kind];
      if (v === undefined) continue;
      if (!isRecord(v)) r.issues.push(`sidecar.sandbox.${kind} must be an object`);
      else {
        strictKeys(r, `sidecar.sandbox.${kind}`, v, []);
        sandbox[kind] = {};
      }
    }
    for (const kind of ["docker", "server"] as const) {
      const v = value.sandbox[kind];
      if (v === undefined) continue;
      if (!isRecord(v)) {
        r.issues.push(`sidecar.sandbox.${kind} must be an object: { "image": "…@sha256:…" }`);
        continue;
      }
      strictKeys(r, `sidecar.sandbox.${kind}`, v, ["image"]);
      if (typeof v.image !== "string" || !IMAGE_BY_DIGEST.test(v.image)) {
        r.issues.push(
          `sidecar.sandbox.${kind}.image must be pinned by its digest: ghcr.io/owner/name@sha256:<64 hex>`,
        );
      } else sandbox[kind] = { image: v.image };
    }
    if (Object.keys(value.sandbox).length === 0)
      r.issues.push("sidecar.sandbox names no kind of sandbox: the sidecar would run nowhere");
  }
  const out: PluginSidecarDecl = { entry: entry as string, sandbox };
  if (value.scope !== undefined) {
    if (value.scope !== "session" && value.scope !== "workspace")
      r.issues.push('sidecar.scope must be "session" or "workspace"');
    else out.scope = value.scope;
  }
  if (value.lifetime !== undefined) {
    const life = readLifetime(r, value.lifetime);
    if (out.scope !== "workspace")
      r.issues.push('sidecar.lifetime is for a workspace\'s sidecar ("scope": "workspace")');
    else if (life !== undefined) out.lifetime = life;
  }
  if (value.install !== undefined) {
    const install = value.install;
    if (!isRecord(install)) {
      r.issues.push("sidecar.install must be an object");
      return out;
    }
    strictKeys(r, "sidecar.install", install, ["label", "command", "network", "outputs"]);
    const label = humanText(
      r,
      "sidecar.install.label",
      install.label,
      MANIFEST_V2_LIMITS.title,
      true,
    );
    const command = Array.isArray(install.command) ? install.command : [];
    if (
      command.length === 0 ||
      command.length > 32 ||
      !command.every(
        (a) => typeof a === "string" && a !== "" && a.length <= 1_000 && !UNSAFE_TEXT.test(a),
      )
    ) {
      r.issues.push('sidecar.install.command must be a list of arguments: ["node", "install.mjs"]');
    }
    const network: string[] = [];
    if (install.network !== undefined) {
      list(r, "sidecar.install.network", install.network, PERMISSION_LIMITS.network).forEach(
        (h, i) => {
          const parsed = typeof h === "string" ? parseHostPattern(h) : { problem: "is not text" };
          if ("problem" in parsed || h === "**")
            r.issues.push(
              `sidecar.install.network[${i}]: ${"problem" in parsed ? parsed.problem : "name the hosts"}`,
            );
          else network.push(h as string);
        },
      );
    }
    const outputs: Record<string, { path: string; sha256: string }[]> = {};
    if (!isRecord(install.outputs)) {
      r.issues.push(
        "sidecar.install.outputs must name, by platform, the files the installer leaves and their sha256",
      );
    } else {
      for (const [platform, files] of Object.entries(install.outputs)) {
        if (!(SIDECAR_PLATFORMS as readonly string[]).includes(platform)) {
          r.issues.push(
            `sidecar.install.outputs.${platform} is not a platform (${SIDECAR_PLATFORMS.join(", ")})`,
          );
          continue;
        }
        const ok: { path: string; sha256: string }[] = [];
        list(
          r,
          `sidecar.install.outputs.${platform}`,
          files,
          MANIFEST_V2_LIMITS.installOutputs,
        ).forEach((f, i) => {
          const fat = `sidecar.install.outputs.${platform}[${i}]`;
          if (!isRecord(f)) {
            r.issues.push(`${fat} must be { "path", "sha256" }`);
            return;
          }
          strictKeys(r, fat, f, ["path", "sha256"]);
          if (typeof f.path !== "string" || !isInsidePath(f.path))
            r.issues.push(`${fat}.path must be a path inside the install folder`);
          else if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256))
            r.issues.push(`${fat}.sha256 must be 64 lower-case hex digits`);
          else ok.push({ path: f.path, sha256: f.sha256 });
        });
        outputs[platform] = ok;
      }
    }
    if (label !== undefined) {
      out.install = { label, command: command as string[], network, outputs };
    }
  }
  return out;
}

function readLifetime(r: Reading, value: unknown): PluginSidecarLifetime | undefined {
  if (!isRecord(value)) {
    r.issues.push("sidecar.lifetime must be an object: { start, idle_stop_s, keep_while }");
    return undefined;
  }
  strictKeys(r, "sidecar.lifetime", value, ["start", "idle_stop_s", "keep_while"]);
  const out: PluginSidecarLifetime = { ...SIDECAR_LIFETIME_DEFAULT };
  if (value.start !== undefined) {
    if (value.start !== "on_call") r.issues.push('sidecar.lifetime.start must be "on_call"');
  }
  if (value.idle_stop_s !== undefined) {
    const s = value.idle_stop_s;
    if (
      typeof s !== "number" ||
      !Number.isInteger(s) ||
      s < SIDECAR_LIFETIME_LIMITS.idle_min_s ||
      s > SIDECAR_LIFETIME_LIMITS.idle_max_s
    ) {
      r.issues.push(
        `sidecar.lifetime.idle_stop_s must be whole seconds from ${SIDECAR_LIFETIME_LIMITS.idle_min_s} to ${SIDECAR_LIFETIME_LIMITS.idle_max_s}`,
      );
    } else out.idle_stop_s = s;
  }
  if (value.keep_while !== undefined) {
    const k = value.keep_while;
    if (
      !Array.isArray(k) ||
      k.some((x) => !(SIDECAR_KEEPS as readonly unknown[]).includes(x)) ||
      new Set(k).size !== k.length
    ) {
      r.issues.push(
        `sidecar.lifetime.keep_while must list some of ${SIDECAR_KEEPS.join(", ")}, once each`,
      );
    } else out.keep_while = k as SidecarKeep[];
  }
  return out;
}

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;

function readMeta(r: Reading, raw: Record<string, unknown>): PluginMeta {
  const meta: PluginMeta = {};
  if (raw.author !== undefined) {
    if (!isRecord(raw.author)) r.issues.push("author must be an object: { name, url }");
    else {
      displayKeys(r, "author", raw.author, ["name", "url"]);
      const name = humanText(r, "author.name", raw.author.name, 100, true);
      const url = httpsUrl(r, "author.url", raw.author.url);
      if (name !== undefined) meta.author = url === undefined ? { name } : { name, url };
    }
  }
  for (const key of ["homepage", "repository"] as const) {
    const url = httpsUrl(r, key, raw[key]);
    if (url !== undefined) meta[key] = url;
  }
  if (raw.license !== undefined) {
    if (typeof raw.license !== "string" || !/^[A-Za-z0-9.+\-() ]{1,64}$/.test(raw.license))
      r.issues.push("license must be an SPDX expression (Apache-2.0, MIT)");
    else meta.license = raw.license;
  }
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || !isInsidePath(raw.icon) || !/\.(svg|png)$/i.test(raw.icon))
      r.issues.push("icon must be an .svg or .png file inside the plugin's folder");
    else meta.icon = raw.icon;
  }
  if (raw.categories !== undefined) {
    const categories: string[] = [];
    list(r, "categories", raw.categories, 16).forEach((c) => {
      if (typeof c !== "string") r.issues.push(`categories: ${JSON.stringify(c)} is not text`);
      else if (!(PLUGIN_CATEGORIES as readonly string[]).includes(c))
        r.warnings.push(`categories: "${c}" is not known to this kodel: passed over`);
      else if (!categories.includes(c)) categories.push(c);
    });
    meta.categories = categories;
  }
  if (raw.keywords !== undefined) {
    const keywords: string[] = [];
    list(r, "keywords", raw.keywords, MANIFEST_V2_LIMITS.keywords).forEach((k, i) => {
      const w = humanText(r, `keywords[${i}]`, k, 32);
      if (w !== undefined && !keywords.includes(w)) keywords.push(w);
    });
    meta.keywords = keywords;
  }
  if (raw.screenshots !== undefined) {
    const shots: string[] = [];
    list(r, "screenshots", raw.screenshots, MANIFEST_V2_LIMITS.screenshots).forEach((s, i) => {
      if (typeof s !== "string" || !isInsidePath(s) || !IMAGE.test(s))
        r.issues.push(`screenshots[${i}] must be an image inside the plugin's folder`);
      else shots.push(s);
    });
    meta.screenshots = shots;
  }
  return meta;
}

// ------------------------------------------------------------------------------------------ the body

/** Whether an `id` is taken by Kodel. */
export const isReservedPluginId = (id: string): boolean =>
  (RESERVED_PLUGIN_IDS as readonly string[]).includes(id) ||
  RESERVED_PLUGIN_ID_PREFIXES.some((p) => id.startsWith(p));

/**
 * Read the body of a manifest whose envelope was read. Problems go to `issues` (the caller refuses the manifest
 * when there is one), notes for `doctor` to `warnings`.
 */
export function readManifestV2(
  raw: Record<string, unknown>,
  id: string | undefined,
  issues: string[],
  warnings: string[],
  bundled = false,
): Omit<PluginManifest, "id" | "api"> {
  const r: Reading = { id, issues, warnings };
  if (id !== undefined && !bundled && isReservedPluginId(id)) {
    issues.push(
      `id "${id}" is taken by kodel (${RESERVED_PLUGIN_IDS.join(", ")}, and ids starting with ${RESERVED_PLUGIN_ID_PREFIXES.join(" or ")})`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (REPLACED_KEYS[key]) issues.push(REPLACED_KEYS[key] as string);
    else if (key === "ui") {
      issues.push(
        "ui is replaced by the top-level lists step_cards, run_sections and panels: { name, html, kit } or { name, builtin }",
      );
    } else if (!TOP_KEYS.has(key)) {
      issues.push(
        `"${key}" is not a key of a plugin manifest; a plugin that needs a later kodel says so in requires.kodel`,
      );
    }
  }
  if (!SURFACES_V2.some((s) => raw[s] !== undefined)) {
    issues.push(`the plugin provides nothing (${SURFACES_V2.join(", ")})`);
  }
  const version = raw.version;
  if (
    typeof version !== "string" ||
    version.length > MANIFEST_V2_LIMITS.version ||
    !SEMVER.test(version)
  ) {
    issues.push(
      'version must be semver: MAJOR.MINOR.PATCH with an optional -pre ("1.4.2", "2.0.0-beta.1")',
    );
  }
  const entry = raw.entry;
  if (
    entry !== undefined &&
    (typeof entry !== "string" || !isInsidePath(entry) || !/\.(m?js|ts|mts)$/.test(entry))
  ) {
    issues.push("entry must be a .js, .mjs, .ts or .mts file inside the plugin's folder");
  }
  const title = humanText(r, "title", raw.title, MANIFEST_V2_LIMITS.title);
  const description = humanText(r, "description", raw.description, MANIFEST_V2_LIMITS.description);
  const options = schema(r, "options", raw.options, "options");
  const out: Omit<PluginManifest, "id" | "api"> = {
    version: version as string,
    ...(typeof entry === "string" ? { entry } : {}),
  };
  if (title !== undefined) out.title = title;
  if (description !== undefined) out.description = description;
  if (options) out.options = options;
  // What a pipeline's step may set for the plugin (`plugins: { <id>: … }`): no secret, no scope, only plain values.
  const stepOptions = schema(r, "step_options", raw.step_options, "schema");
  if (stepOptions) out.step_options = stepOptions;
  if (raw.permissions !== undefined) {
    // A reference to an option needs the options; with a broken options schema it reads as unknown, which the
    // options' own issues already explain.
    const permissions = readPermissions(r, raw.permissions, options);
    if (permissions) out.permissions = permissions;
  }
  if (raw.auth !== undefined) out.auth = readAuth(r, raw.auth);
  const tools = raw.tools === undefined ? [] : readTools(r, raw.tools);
  if (raw.tools !== undefined) out.tools = tools;
  if (raw.dynamic_tools !== undefined) {
    const d = raw.dynamic_tools;
    if (d === true) out.dynamic_tools = true;
    else if (isRecord(d)) {
      strictKeys(r, "dynamic_tools", d, []);
      out.dynamic_tools = true;
    } else issues.push("dynamic_tools must be true or {}");
  }
  if (raw.tasks !== undefined) {
    if (!isRecord(raw.tasks)) issues.push("tasks must be an object");
    else {
      strictKeys(r, "tasks", raw.tasks, ["capabilities"]);
      const capabilities = readCapabilities(r, raw.tasks.capabilities);
      if (capabilities) out.tasks = { capabilities };
    }
  }
  if (raw.code !== undefined) {
    if (!isRecord(raw.code)) issues.push("code must be an object");
    else {
      strictKeys(r, "code", raw.code, ["hosts"]);
      const hosts = stringList("code.hosts", raw.code.hosts, 20, CODE_HOST, "a host name", issues);
      if (hosts.length === 0) issues.push("code.hosts must name the host names it serves");
      else out.code = { hosts };
    }
  }
  const skills = raw.skills === undefined ? [] : readSkills(r, raw.skills);
  if (raw.skills !== undefined) out.skills = skills;
  if (raw.steps !== undefined) out.steps = readSteps(r, raw.steps, tools, skills);
  if (raw.checks !== undefined) out.checks = readChecks(r, raw.checks);
  for (const kind of PLACE_KINDS) {
    if (raw[kind] !== undefined) out[kind] = readPlaces(r, kind, raw[kind], out.permissions);
  }
  const places = PLACE_KINDS.reduce((n, kind) => n + (out[kind]?.length ?? 0), 0);
  if (places > MANIFEST_V2_LIMITS.places) {
    issues.push(
      `step_cards, run_sections and panels hold ${places} entries together: at most ${MANIFEST_V2_LIMITS.places}`,
    );
  }
  if (raw.sidecar !== undefined) {
    const sidecar = readSidecar(r, raw.sidecar, out.permissions);
    if (sidecar) out.sidecar = sidecar;
  }
  if (out.permissions?.screen === true && raw.sidecar === undefined) {
    issues.push("permissions.screen is a screen of the sidecar: the manifest declares no sidecar");
  }
  if (out.permissions?.sidecar === true && raw.sidecar === undefined) {
    issues.push("permissions.sidecar asks to run a sidecar: the manifest declares none (sidecar)");
  }
  const inSidecar = tools.filter((t) => t.runs_in === "sidecar");
  if (inSidecar.length > 0 && raw.sidecar === undefined) {
    issues.push(
      `the tools ${inSidecar.map((t) => t.name).join(", ")} run in the sidecar ("runs_in": "sidecar"): the manifest declares no sidecar`,
    );
  }
  if (entry === undefined) {
    // The plugin's own process runs `entry`: without one, nothing may need that process.
    const needs = [
      ...(["checks", "steps", "tasks", "code", "dynamic_tools"] as const).filter(
        (k) => raw[k] !== undefined,
      ),
      ...(tools.length > inSidecar.length ? ["tools that do not run in the sidecar"] : []),
      ...(PLACE_KINDS.some((k) => (out[k] ?? []).some((p) => p.html !== undefined))
        ? ["pages (html)"]
        : []),
    ];
    // A plugin of skills alone runs nothing: its folders are read, never executed.
    if (needs.length > 0 || (raw.sidecar === undefined && skills.length === 0)) {
      issues.push(
        `entry is required: the plugin's own process serves ${needs.length > 0 ? needs.join(", ") : "it"}`,
      );
    }
  }
  const meta = readMeta(r, raw);
  if (Object.keys(meta).length > 0) out.meta = meta;
  return out;
}

/**
 * Read `permissions` alone, as a manifest writes them (strings, `push: true`), into their object form, with the
 * problems a whole manifest would report about them. `options` is the schema `{ "option": … }` entries name.
 */
export function readPluginPermissions(
  value: unknown,
  options?: ObjectSchema,
): { permissions?: PluginPermissions; issues: string[] } {
  const r: Reading = { id: undefined, issues: [], warnings: [] };
  const permissions = readPermissions(r, value, options);
  return permissions === undefined ? { issues: r.issues } : { permissions, issues: r.issues };
}
