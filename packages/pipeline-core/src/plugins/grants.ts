/**
 * What a plugin may do, as the person grants it (part 4 of the plugin api: trust; docs/plans/plugin_api_design.md,
 * sections 7 and 13). Each permission of the manifest is one line with a key that stays the same while the manifest
 * names the same permission. The person turns lines off; a line that is off behaves as if the manifest had not asked
 * for it (`grantedManifest`). An update shows the lines it adds (`grownLines`) and grants only those the person ticks.
 *
 * Pure: no I/O. The trust record keeps the keys that are off (`TrustRecord.off`).
 */
import { stableJson } from "../canonical";
import { KodelError } from "../errors";
import { pluginSourceKey } from "./auth-records";
import type { PluginManifest } from "./manifest";
import type { ObjectSchema } from "./options-schema";
import { secretFields } from "./options-schema";
import { isInternalHost, type LinkRule, type PluginPermissions } from "./patterns";
import { POLICY_KEYS } from "./policies";
import type { PluginFrom } from "./trust";

export type PermissionKind =
  | "network"
  | "read"
  | "write"
  | "exec"
  | "push"
  | "links"
  | "sidecar"
  | "screen"
  | "secret"
  | "sign_in"
  | "tools"
  | "step";

/** One permission of a plugin as the person reads it; `off` when the person turned it off. */
export interface PermissionLine {
  key: string;
  kind: PermissionKind;
  text: string;
  risk: "normal" | "high";
  off?: boolean;
  /** What else it opens, as the person reads it at an update ("secrets may go to …"). */
  need?: string;
}

/** The kinds a person may turn off; the others (a step, a tool set that is not fixed) are only shown. */
export const GRANTABLE_KINDS: readonly PermissionKind[] = [
  "network",
  "read",
  "write",
  "exec",
  "push",
  "links",
  "sidecar",
  "screen",
  "secret",
  "sign_in",
];

/** The key of a line of `permissions.links`. */
const linkKey = (rule: LinkRule): string =>
  "option" in rule
    ? `links:option:${rule.option}`
    : "any_path" in rule
      ? `links:${rule.host}`
      : `links:${rule.host}${rule.path}`;

/** At most this many keys are off in one record: a manifest has fewer permissions than this. */
export const MAX_OFF_KEYS = 512;

const pathKey = (kind: string, rule: { path: string; repo?: string; ignored?: boolean }) =>
  `${kind}:${rule.path}${rule.repo === undefined ? "" : `@${rule.repo}`}${rule.ignored ? " (ignored)" : ""}`;

const PROTECTED =
  /(^|\/)(agents\.md|claude\.md|\.mcp\.json|\.gitlab-ci\.yml|\.gitmodules)$|(^|\/)\.(claude|github|husky)(\/|$)/i;

/** The host of an entry, without its scheme and port: what `isInternalHost` reads. */
const bareHost = (entry: string): string =>
  entry
    .replace(/^[a-z]+:\/\//, "")
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "");

/**
 * Where a plugin says it talks, as a person reads it before trusting or approving: the hosts of
 * `permissions.network`, an option's host named by the option.
 */
export function networkHosts(manifest: PluginManifest): string[] {
  return (manifest.permissions?.network ?? []).map((rule) =>
    "option" in rule ? `the host the option ${rule.option} names` : rule.host,
  );
}

/** Every line of a plugin: its permissions, its secrets and sign-ins, and what is only shown. */
export function permissionLines(
  manifest: PluginManifest,
  off: readonly string[] = [],
): PermissionLine[] {
  const lines: PermissionLine[] = [];
  const p = manifest.permissions ?? {};
  const hosts: string[] = [];
  for (const rule of p.network ?? []) {
    if ("option" in rule) {
      hosts.push(`the host of the option ${rule.option}`);
      const prop = manifest.options?.properties[rule.option];
      const fallback = prop !== undefined && prop.type !== "array" ? prop.default : undefined;
      lines.push({
        key: `network:option:${rule.option}`,
        kind: "network",
        text: `Talks to the host the option ${rule.option} names${typeof fallback === "string" ? ` (${fallback} unless you set it)` : ""}`,
        risk: "normal",
      });
      continue;
    }
    hosts.push(rule.host === "**" ? "any public host" : rule.host);
    const internal = rule.host !== "**" && isInternalHost(bareHost(rule.host));
    lines.push({
      key: `network:${rule.host}`,
      kind: "network",
      text:
        rule.host === "**"
          ? "Talks to any public host on the internet"
          : internal
            ? `Talks to the internal address ${rule.host}`
            : `Talks to ${rule.host}`,
      risk: rule.host === "**" || internal ? "high" : "normal",
    });
  }
  for (const rule of p.read ?? []) {
    lines.push({
      key: pathKey("read", rule),
      kind: "read",
      text: rule.ignored
        ? `Reads ${rule.path}, which git ignores, in the working copy of runs`
        : rule.path === "**"
          ? "Reads the code of runs"
          : `Reads ${rule.path} in the working copy of runs`,
      risk: rule.ignored ? "high" : "normal",
      ...(rule.repo === undefined ? {} : { need: `only in the repository ${rule.repo}` }),
    });
  }
  for (const rule of p.write ?? []) {
    lines.push({
      key: pathKey("write", rule),
      kind: "write",
      text: `Changes ${rule.path} in the working copy of runs`,
      risk: PROTECTED.test(rule.path) ? "high" : "normal",
      ...(rule.repo === undefined ? {} : { need: `only in the repository ${rule.repo}` }),
    });
  }
  for (const rule of p.exec ?? []) {
    lines.push({
      key: `exec:${rule.command}${rule.repo === undefined ? "" : `@${rule.repo}`}`,
      kind: "exec",
      text: `Runs code of the repository: ${rule.command}`,
      risk: "high",
    });
  }
  if (p.push !== undefined) {
    lines.push({ key: "push", kind: "push", text: "Pushes the branch of a run", risk: "high" });
    if (p.push.workflows) {
      lines.push({
        key: "push:workflows",
        kind: "push",
        text: "Pushes changes of .github/workflows",
        risk: "high",
      });
    }
  }
  for (const rule of p.links ?? []) {
    lines.push({
      key: linkKey(rule),
      kind: "links",
      text:
        "option" in rule
          ? `Its links lead to the address the option ${rule.option} names`
          : "any_path" in rule
            ? `Its links lead to any page of ${rule.host}`
            : `Its links lead to pages of ${rule.host}${rule.path}`,
      risk: "normal",
    });
  }
  if (p.sidecar === true) {
    lines.push({
      key: "sidecar",
      kind: "sidecar",
      text: "Works beside the agent and starts programs there",
      risk: "high",
    });
  }
  if (p.screen === true) {
    lines.push({
      key: "screen",
      kind: "screen",
      text: "Shows a screen in the window and sees your input in it; it does not tell the agent whether anyone watches",
      risk: "high",
    });
  }
  const to = hosts.length === 0 ? "no host" : hosts.join(", ");
  for (const field of secretFields(manifest.options)) {
    const title = manifest.options?.properties[field]?.title;
    lines.push({
      key: `secret:${field}`,
      kind: "secret",
      text: `Gets the secret ${title === undefined ? field : `${title} (${field})`}`,
      risk: "normal",
      need: `it may send it to ${to}`,
    });
  }
  for (const a of manifest.auth ?? []) {
    const github = a.provider === "github";
    let host = "";
    try {
      host = a.token_url === undefined ? "" : new URL(a.token_url).host;
    } catch {
      host = "";
    }
    lines.push({
      key: `sign_in:${a.name}`,
      kind: "sign_in",
      text: github
        ? "Sends requests to GitHub as the node's sign-in"
        : `Uses your sign-in ${a.title ?? a.name}${host === "" ? "" : ` at ${host}`}`,
      risk: github ? "high" : "normal",
      ...(!github && (a.scopes ?? []).length > 0
        ? { need: `with the scopes ${[...(a.scopes ?? [])].sort().join(", ")}` }
        : {}),
    });
  }
  if (manifest.dynamic_tools) {
    lines.push({
      key: "tools:dynamic",
      kind: "tools",
      text: "Its set of tools is not fixed: it may give agents new tools at any time",
      risk: "high",
    });
  }
  for (const s of manifest.steps ?? []) {
    lines.push({
      key: `step:${s.name}`,
      kind: "step",
      text: `Drives the agent of its step ${manifest.id}.${s.name}`,
      risk: "normal",
    });
  }
  const offSet = new Set(off);
  return lines.map((l) => (offSet.has(l.key) ? { ...l, off: true } : l));
}

/** The keys of the lines a person may turn off. */
export const grantableKeys = (manifest: PluginManifest): string[] =>
  permissionLines(manifest)
    .filter((l) => GRANTABLE_KINDS.includes(l.kind))
    .map((l) => l.key);

/**
 * Check a person's list of keys that are off against the manifest: each must be a line that can be turned off.
 * Returns them sorted, without repeats; refuses (`INVALID_ARGUMENTS`) a key the manifest does not have.
 */
export function checkOffKeys(manifest: PluginManifest, off: readonly string[]): string[] {
  if (off.length > MAX_OFF_KEYS) {
    throw new KodelError("INVALID_ARGUMENTS", `at most ${MAX_OFF_KEYS} permissions can be off`);
  }
  const lines = new Map(permissionLines(manifest).map((l) => [l.key, l]));
  for (const key of off) {
    const line = lines.get(key);
    if (line === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${manifest.id}" asks for no permission "${key}"`,
        undefined,
        { plugin: manifest.id },
      );
    }
    if (!GRANTABLE_KINDS.includes(line.kind)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `"${key}" is shown, not granted: it cannot be turned off`,
        undefined,
        { plugin: manifest.id },
      );
    }
  }
  return [...new Set(off)].sort();
}

/** The keys that are off and still name a permission of `manifest` (an update carries the person's cuts over). */
export const carriedOff = (manifest: PluginManifest, off: readonly string[]): string[] => {
  const keys = new Set(grantableKeys(manifest));
  return [...new Set(off.filter((k) => keys.has(k)))].sort();
};

/**
 * The manifest as the person granted it: each line that is off removed, so the runtime behaves as if the plugin had
 * not asked for it. A secret that is off is no field of its options; a sign-in that is off is not declared.
 */
export function grantedManifest(manifest: PluginManifest, off: readonly string[]): PluginManifest {
  if (off.length === 0) return manifest;
  const o = new Set(off);
  const p = manifest.permissions;
  let permissions: PluginPermissions | undefined;
  if (p !== undefined) {
    permissions = {};
    const network = p.network?.filter(
      (r) => !o.has("option" in r ? `network:option:${r.option}` : `network:${r.host}`),
    );
    if (network !== undefined) permissions.network = network;
    const read = p.read?.filter((r) => !o.has(pathKey("read", r)));
    if (read !== undefined) permissions.read = read;
    const write = p.write?.filter((r) => !o.has(pathKey("write", r)));
    if (write !== undefined) permissions.write = write;
    const exec = p.exec?.filter(
      (r) => !o.has(`exec:${r.command}${r.repo === undefined ? "" : `@${r.repo}`}`),
    );
    if (exec !== undefined) permissions.exec = exec;
    if (p.push !== undefined && !o.has("push")) {
      permissions.push = { workflows: p.push.workflows && !o.has("push:workflows") };
    }
    const links = p.links?.filter((r) => !o.has(linkKey(r)));
    if (links !== undefined) permissions.links = links;
    // The screen is the sidecar's: a sidecar that is off shows none.
    if (p.sidecar === true && !o.has("sidecar")) permissions.sidecar = true;
    if (p.screen === true && !o.has("screen") && permissions.sidecar === true) {
      permissions.screen = true;
    }
  }
  let options: ObjectSchema | undefined = manifest.options;
  const cutSecrets = secretFields(options).filter((f) => o.has(`secret:${f}`));
  if (options !== undefined && cutSecrets.length > 0) {
    const properties = Object.fromEntries(
      Object.entries(options.properties).filter(([name]) => !cutSecrets.includes(name)),
    );
    const required = options.required?.filter((name) => !cutSecrets.includes(name));
    options = {
      ...options,
      properties,
      ...(required === undefined ? {} : { required }),
    };
  }
  const auth = manifest.auth?.filter((a) => !o.has(`sign_in:${a.name}`));
  const out: PluginManifest = { ...manifest };
  if (permissions !== undefined) out.permissions = permissions;
  if (options !== undefined) out.options = options;
  if (auth !== undefined) out.auth = auth;
  return out;
}

/**
 * The lines `next` asks for that `prev` did not: what an update adds, each granted only when the person ticks it
 * (decision 16). A line only shown (a step) is not one of them; a tool set that stops being fixed is.
 */
export function grownLines(prev: PluginManifest, next: PluginManifest): PermissionLine[] {
  // A line is grown when it is new, or when its key stays but what it means changed (a sign-in that becomes the node's
  // GitHub sign-in, other scopes, another default host): the person ticks it again.
  const had = new Map(permissionLines(prev).map((l) => [l.key, l]));
  const same = (a: PermissionLine, b: PermissionLine) =>
    a.text === b.text && a.risk === b.risk && a.need === b.need;
  return permissionLines(next).filter((l) => {
    if (!(GRANTABLE_KINDS.includes(l.kind) || l.kind === "tools")) return false;
    const before = had.get(l.key);
    // A secret's `need` names the hosts it may go to; a new host is its own line already.
    return (
      before === undefined || (l.kind === "secret" ? before.text !== l.text : !same(before, l))
    );
  });
}

/** The names of the options `permissions.network` links to (`{ "option": … }`): their values are pinned by the trust. */
export const networkOptionNames = (manifest: PluginManifest): string[] =>
  (manifest.permissions?.network ?? [])
    .filter((r): r is { option: string } => "option" in r)
    .map((r) => r.option)
    .sort();

/**
 * The names of the options `permissions.links` links to: their values are pinned by the trust as the network's are (a
 * link that leads elsewhere asks the person again).
 */
export const linkOptionNames = (manifest: PluginManifest): string[] =>
  (manifest.permissions?.links ?? [])
    .filter((r): r is { option: string } => "option" in r)
    .map((r) => r.option)
    .sort();

/** The values of the named options, defaults counted. */
function optionValues(
  names: readonly string[],
  manifest: PluginManifest,
  options: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of names) {
    // A default counts as a value: a new version that moves it moves the host.
    const prop = manifest.options?.properties[name];
    const fallback = prop !== undefined && prop.type !== "array" ? prop.default : undefined;
    const value = options[name] ?? fallback;
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * The text whose hash pins the config of a plugin: the source entry without its options, its policies and its
 * selection, and the values of the options its network links to. Its other options are set before or after the trust
 * without touching it (decision of part 4); a change of a linked one asks for the person's trust again.
 */
export function canonicalConfigV2(
  entry: Record<string, unknown>,
  manifest: PluginManifest,
): string {
  const pinned: Record<string, unknown> = {};
  const skip: readonly string[] = [...POLICY_KEYS, "select", "options"];
  for (const [k, v] of Object.entries(entry)) if (!skip.includes(k)) pinned[k] = v;
  const options = (entry.options ?? {}) as Record<string, unknown>;
  const linked: Record<string, unknown> = {};
  for (const name of networkOptionNames(manifest)) {
    // A default counts as a value: a new version that moves it moves the host.
    const prop = manifest.options?.properties[name];
    const fallback = prop !== undefined && prop.type !== "array" ? prop.default : undefined;
    const value = options[name] ?? fallback;
    if (value !== undefined) linked[name] = value;
  }
  pinned.network_options = linked;
  const links = linkOptionNames(manifest);
  if (links.length > 0) pinned.link_options = optionValues(links, manifest, options);
  return stableJson(pinned);
}

/**
 * The text whose hash pins the config of a plugin in its one record (TASK-Y5R7, task 6): where its code comes
 * from (the source key, without the commit, which the tree pins) and the values of the options its network links to,
 * defaults counted. The name, the prefix and the kind of a task source give no permission and are left out.
 */
export function canonicalConfigV3(
  from: PluginFrom,
  options: Record<string, unknown>,
  manifest: PluginManifest,
): string {
  const linked: Record<string, unknown> = {};
  for (const name of networkOptionNames(manifest)) {
    const prop = manifest.options?.properties[name];
    const fallback = prop !== undefined && prop.type !== "array" ? prop.default : undefined;
    const value = options[name] ?? fallback;
    if (value !== undefined) linked[name] = value;
  }
  const links = linkOptionNames(manifest);
  return stableJson({
    from: pluginSourceKey(from),
    network_options: linked,
    // Absent when the plugin links to no option: the hash of a plugin without one stays as it was.
    ...(links.length > 0 ? { link_options: optionValues(links, manifest, options) } : {}),
  });
}

/** What changed between two manifests besides the permissions, one line each: version, tools, steps, checks, sign-ins. */
export function manifestChanges(prev: PluginManifest, next: PluginManifest): string[] {
  const out: string[] = [];
  if (prev.version !== next.version) out.push(`Version ${prev.version} → ${next.version}`);
  const names = (list: { name: string }[] | undefined) => new Set((list ?? []).map((x) => x.name));
  const diff = (what: string, a: Set<string>, b: Set<string>) => {
    for (const n of b) if (!a.has(n)) out.push(`New ${what} ${n}`);
    for (const n of a) if (!b.has(n)) out.push(`No more ${what} ${n}`);
  };
  diff("tool", names(prev.tools), names(next.tools));
  diff("step", names(prev.steps), names(next.steps));
  diff("check", names(prev.checks), names(next.checks));
  diff("sign-in", names(prev.auth), names(next.auth));
  const major = (v: string) => Number(/^(\d+)\./.exec(v)?.[1] ?? 0);
  if (major(next.version) > major(prev.version)) {
    out.push("A new major version: it may not work as before");
  }
  return out;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** A tag or a version as semver (`v1.4.2`, `2.0.0-beta.1`), or undefined when it is not one. */
export function parseSemver(
  text: string,
): { major: number; minor: number; patch: number; pre?: string } | undefined {
  const m = SEMVER.exec(text);
  if (m === null) return undefined;
  const v = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
  return m[4] === undefined ? v : { ...v, pre: m[4] };
}

/** Compare two semver texts: below 0 when `a` is older; undefined when one is not semver. */
export function compareSemver(a: string, b: string): number | undefined {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (x === undefined || y === undefined) return undefined;
  const d = x.major - y.major || x.minor - y.minor || x.patch - y.patch;
  if (d !== 0) return d;
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * The tag a plugin that follows tags is updated to: the newest semver tag above the version in use. A pre-release is
 * offered only while a pre-release is in use. Undefined when there is none.
 */
export function newestTag(current: string, tags: readonly string[]): string | undefined {
  const pre = parseSemver(current)?.pre !== undefined;
  let best: string | undefined;
  for (const tag of tags) {
    const v = parseSemver(tag);
    if (v === undefined || (v.pre !== undefined && !pre)) continue;
    if ((compareSemver(tag, current) ?? 0) <= 0) continue;
    if (best === undefined || (compareSemver(tag, best) ?? 0) > 0) best = tag;
  }
  return best;
}

/** Control signs (C0 but tab and newline, DEL, C1) and bidi signs. */
const UNSAFE_SIGNS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control signs are what is taken out
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text from a plugin's repository for a person's screen: no control or bidi sign (a terminal escape, a hidden line). */
export const plainText = (text: string): string => text.replace(UNSAFE_SIGNS, "");
