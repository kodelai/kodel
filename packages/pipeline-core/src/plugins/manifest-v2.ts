/**
 * The body of a plugin manifest of `"api": 2` (docs/plans/plugin_api_design.md, sections 3-12 and 17). The envelope
 * (`id`, `api`, `requires`) is read before this by `parseManifest`.
 *
 * Two zones. The strict zone is everything that allows or turns something on (`permissions`, `options`, `auth`,
 * `tools`, `dynamic_tools`, `tasks`, `code`, `steps`, `checks`) and the top level itself: an unknown key there refuses
 * the manifest, with every issue at once. The display zone (the inside of `ui`, `author`, the capabilities of a
 * tracker) passes an unknown key over and says so in `warnings`, for `kodel plugin doctor`.
 *
 * Open enumerations (`auth[].provider`, `steps[].base`, `ui.views[].placement`, `ui.views[].block`, `categories`) turn
 * off only their own element when this kodel does not know the value: the element is kept with `disabled` saying
 * why, so a plugin written for a later kodel still works here with what this one knows. Inside `permissions` an
 * unknown value is always an error: a permission cannot be understood "roughly".
 */
import type { TaskAdapterCapabilities } from "../tasks";
import type { PluginManifest, PluginToolDecl } from "./manifest";
import { CODE_HOST, isInsidePath, isRecord, stringList } from "./manifest-shared";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";
import {
  checkExecPattern,
  checkPathPattern,
  type ExecRule,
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
  tools: 32,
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
  views: 16,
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
export const UI_PLACEMENTS = ["run.section", "step.card"] as const;
export const UI_BLOCKS = ["pull_request"] as const;
export const UI_KIT_SUPPORTED = 1;
export const PLUGIN_CATEGORIES = ["tools", "tasks", "steps", "checks", "ui"] as const;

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
  disabled?: string;
}

/** A kind of check a plugin adds (`checks[]`, section 11): `<id>.<name>` in a pipeline. */
export interface PluginCheckDecl {
  name: string;
  description?: string;
  /** The schema of the check's `params`; kept apart from Kodel's own keys (`max_rounds`, `timeout_s`). */
  params?: ObjectSchema;
  /** How long one run of the check may take; 120 s when absent. */
  timeout_s?: number;
}

/** A view of the plugin in the window (`ui.views[]`, section 12). */
export interface PluginUiView {
  id: string;
  placement: string;
  title?: string;
  when?: { step_kinds?: string[] };
  html?: string;
  block?: string;
  /** Set when this kodel does not show the view (a placement, block, `when` key or kit it does not know): why. */
  disabled?: string;
}

export interface PluginUi {
  /** The version of the styles and the bridge the HTML is written for; not the plugin api. */
  kit: number;
  views: PluginUiView[];
}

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
  "auth",
  "tools",
  "dynamic_tools",
  "tasks",
  "code",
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
]);

/** Keys of api 1 that api 2 replaces, each with what to write instead. */
const API1_KEYS: Record<string, string> = {
  env: 'env is plugin api 1: declare each secret as an option field with "secret": true',
  network: "network is plugin api 1: move the hosts to permissions.network",
  credentials:
    'credentials is plugin api 1: declare the sign-in in auth, e.g. [{ "name": "github", "provider": "github" }]',
  fs: "fs is plugin api 1: a run's working copy is read with permissions.read",
};

const SURFACES_V2 = ["tasks", "code", "tools", "dynamic_tools", "steps", "checks", "ui"] as const;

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
  const problems = checkOptionsSchema(value, { api: 2, role, at });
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
  for (const key of Object.keys(value)) {
    if (!["network", "read", "write", "exec", "push"].includes(key)) {
      r.issues.push(
        `permissions.${key} is not a permission (network, read, write, exec, push); an unknown permission is never guessed`,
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
  return out;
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

/** Api 2 reads a tracker's capabilities openly: every one is optional, an unknown one is passed over. */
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

function readSteps(r: Reading, value: unknown, tools: PluginToolDecl[]): PluginStepDecl[] {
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
    strictKeys(r, at, e, ["name", "base", "title", "description", "settings", "outcomes", "tools"]);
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
    strictKeys(r, at, e, ["name", "description", "params", "timeout_s"]);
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
    if (name === undefined) return;
    out.push({
      name,
      ...(description === undefined ? {} : { description }),
      ...(params === undefined ? {} : { params }),
      ...(timeout === undefined ? {} : { timeout_s: timeout }),
    });
  });
  return out;
}

// ------------------------------------------------------------------------------------------ ui, meta

const STEP_KIND = /^[a-z][a-z0-9-]{1,30}\.[a-z](?:[a-z0-9]|_(?!_)){0,31}$/;

function readUi(r: Reading, value: unknown): PluginUi | undefined {
  if (!isRecord(value)) {
    r.issues.push("ui must be an object");
    return undefined;
  }
  displayKeys(r, "ui", value, ["kit", "views"]);
  const kit =
    value.kit === undefined ? UI_KIT_SUPPORTED : wholeNumber(r, "ui.kit", value.kit, 1, 1_000);
  const views: PluginUiView[] = [];
  const seen = new Set<string>();
  list(r, "ui.views", value.views ?? [], MANIFEST_V2_LIMITS.views).forEach((e, i) => {
    const at = `ui.views[${i}]`;
    if (!isRecord(e)) {
      r.issues.push(`${at} must be an object`);
      return;
    }
    displayKeys(r, at, e, ["id", "placement", "title", "when", "html", "block"]);
    if (typeof e.id !== "string" || !SHORT_NAME.test(e.id)) {
      r.issues.push(
        `${at}.id must be lowercase letters, digits and single _, starting with a letter`,
      );
      return;
    }
    if (seen.has(e.id)) r.issues.push(`${at}.id: "${e.id}" is declared twice`);
    seen.add(e.id);
    if (typeof e.placement !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(e.placement)) {
      r.issues.push(`${at}.placement must name where the view stands (run.section, step.card)`);
      return;
    }
    const view: PluginUiView = { id: e.id, placement: e.placement };
    const title = humanText(r, `${at}.title`, e.title, MANIFEST_V2_LIMITS.title);
    if (title !== undefined) view.title = title;
    const off: string[] = [];
    if (!(UI_PLACEMENTS as readonly string[]).includes(e.placement)) {
      off.push(`the placement "${e.placement}" comes in a later version of kodel`);
    }
    if ((e.html === undefined) === (e.block === undefined)) {
      r.issues.push(`${at} has either html or block`);
      return;
    }
    if (e.html !== undefined) {
      if (typeof e.html !== "string" || !isInsidePath(e.html) || !/\.html?$/.test(e.html)) {
        r.issues.push(`${at}.html must be an .html file inside the plugin's folder`);
        return;
      }
      view.html = e.html;
      if (kit !== undefined && kit > UI_KIT_SUPPORTED) {
        off.push(`it is written for ui kit ${kit}; this kodel has kit ${UI_KIT_SUPPORTED}`);
      }
    } else {
      if (typeof e.block !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(e.block)) {
        r.issues.push(`${at}.block must name a block of the window (pull_request)`);
        return;
      }
      view.block = e.block;
      if (!(UI_BLOCKS as readonly string[]).includes(e.block)) {
        off.push(`the block "${e.block}" comes in a later version of kodel`);
      }
    }
    if (e.when !== undefined) {
      if (!isRecord(e.when)) {
        r.issues.push(`${at}.when must be an object`);
        return;
      }
      const when: { step_kinds?: string[] } = {};
      for (const key of Object.keys(e.when)) {
        // Better not shown than shown in the wrong place.
        if (key !== "step_kinds") off.push(`when.${key} is not known to this kodel`);
      }
      if (e.when.step_kinds !== undefined) {
        const kinds = list(
          r,
          `${at}.when.step_kinds`,
          e.when.step_kinds,
          MANIFEST_V2_LIMITS.steps * 4,
        );
        when.step_kinds = [];
        for (const k of kinds) {
          if (typeof k !== "string" || !STEP_KIND.test(k)) {
            r.issues.push(
              `${at}.when.step_kinds: ${JSON.stringify(k)} is not a kind of step (<plugin>.<step>)`,
            );
          } else when.step_kinds.push(k.startsWith("self.") && r.id ? `${r.id}.${k.slice(5)}` : k);
        }
      }
      view.when = when;
    }
    if (off.length > 0) {
      view.disabled = off.join("; ");
      r.warnings.push(`${at} is not shown: ${view.disabled}`);
    }
    views.push(view);
  });
  return kit === undefined ? undefined : { kit, views };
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

/** Whether an `id` is taken by Kodel (api 2). */
export const isReservedPluginId = (id: string): boolean =>
  (RESERVED_PLUGIN_IDS as readonly string[]).includes(id) ||
  RESERVED_PLUGIN_ID_PREFIXES.some((p) => id.startsWith(p));

/**
 * Read the body of an api 2 manifest whose envelope was read. Problems go to `issues` (the caller refuses the manifest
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
    if (API1_KEYS[key]) issues.push(API1_KEYS[key] as string);
    else if (!TOP_KEYS.has(key)) {
      issues.push(
        `"${key}" is not a key of a plugin manifest (api 2); a plugin that needs a later kodel says so in requires.kodel`,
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
  if (typeof entry !== "string" || !isInsidePath(entry) || !/\.(m?js|ts|mts)$/.test(entry)) {
    issues.push("entry must be a .js, .mjs, .ts or .mts file inside the plugin's folder");
  }
  const title = humanText(r, "title", raw.title, MANIFEST_V2_LIMITS.title);
  const description = humanText(r, "description", raw.description, MANIFEST_V2_LIMITS.description);
  const options = schema(r, "options", raw.options, "options");
  const out: Omit<PluginManifest, "id" | "api"> = {
    version: version as string,
    entry: entry as string,
    env: [],
    network: [],
    credentials: [],
  };
  if (title !== undefined) out.title = title;
  if (description !== undefined) out.description = description;
  if (options) out.options = options;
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
  if (raw.steps !== undefined) out.steps = readSteps(r, raw.steps, tools);
  if (raw.checks !== undefined) out.checks = readChecks(r, raw.checks);
  if (raw.ui !== undefined) {
    const ui = readUi(r, raw.ui);
    if (ui) out.ui = ui;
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
