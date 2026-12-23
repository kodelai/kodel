/**
 * The one pattern grammar of a plugin's `permissions` (docs/plans/plugin_api_design.md, section 7) and
 * the pure check of a request against them. The same code answers `kodel plugin permissions`, `host.permissions.check`,
 * `checkPermission` of `@kodel-ai/plugin-api` and every call the node makes for a plugin, so what an author is told
 * is what the node does.
 *
 * | sign | in a path | in a host | in a command |
 * | `*` | any name inside one folder | any subdomain, any depth, not the domain itself: `*.example.com` | exactly one argument |
 * | `**` | any depth | any public host (only as the whole entry) | any tail of arguments (only at the end) |
 * | `! ? [ ] { } \` | reserved: a manifest error today | the same | the same |
 *
 * No I/O: what needs the file system (symbolic links, ignored files, case of a file system) or the network (the
 * resolved address, the node's own port) is checked by the node around this, never instead of it.
 */

/** The signs a pattern may not hold yet: each may get a meaning later without a new plugin api. */
import { checkHttpsLink } from "../rich-text";

export const RESERVED_PATTERN_SIGNS = ["!", "?", "[", "]", "{", "}", "\\"] as const;

export const PERMISSION_LIMITS = { network: 20, read: 50, write: 50, exec: 50, links: 20 } as const;

/** Never readable or writable by a plugin, by any pattern, at any depth. */
const NEVER = [".git", ".kodel"] as const;

/**
 * Files that steer agents and builds: a plugin writes them only by a rule that names the exact path, never by a
 * wildcard. A folder here covers everything under it; all match at any depth.
 */
const PROTECTED_FILES = ["agents.md", "claude.md", ".mcp.json", ".gitlab-ci.yml", ".gitmodules"];
const PROTECTED_FOLDERS = [".claude", ".github", ".husky"];

export interface PathRule {
  path: string;
  /** Only in this repository of the run; in all of them when absent. */
  repo?: string;
  /** `read` only: the rule also reaches files git ignores (`.env`). Shown to the person in red. */
  ignored?: boolean;
}

export interface ExecRule {
  command: string;
  repo?: string;
}

export type NetworkRule = { host: string } | { option: string };

/**
 * Where the links of a plugin's texts and its views' `openLink` may lead (`permissions.links`): a host and a path prefix,
 * a whole host said so explicitly, or the host (and path) an option names. https only, an exact host name.
 */
export type LinkRule =
  | { host: string; path: string }
  | { host: string; any_path: true }
  | { option: string };

/** `permissions` of a manifest, as parsed: every entry in its object form. */
export interface PluginPermissions {
  network?: NetworkRule[];
  read?: PathRule[];
  write?: PathRule[];
  exec?: ExecRule[];
  push?: { workflows: boolean };
  links?: LinkRule[];
  /** It runs a process beside the agent, which starts programs (`sidecar` in the manifest). */
  sidecar?: true;
  /** Its sidecar shows a screen in the window and sees the person's input there. */
  screen?: true;
}

const reservedIn = (text: string): string | undefined =>
  RESERVED_PATTERN_SIGNS.find((sign) => text.includes(sign));

// ---------------------------------------------------------------------------------------------- paths

/**
 * A path of a working copy in its one form, or why it is refused: relative, `/` between names, no `..`, no NUL or
 * other control sign, Unicode in NFC. `./` and repeated `/` are dropped.
 */
export function normalizePath(path: string): { path: string } | { problem: string } {
  if (path === "") return { problem: "the path is empty" };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
  if (/[\u0000-\u001f\u007f]/.test(path)) return { problem: "the path holds a control character" };
  if (path.includes("\\")) return { problem: "the path holds a backslash" };
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return { problem: "the path is absolute" };
  const parts = path
    .normalize("NFC")
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) return { problem: "the path leaves the working copy (..)" };
  if (parts.length === 0) return { problem: "the path names no file" };
  return { path: parts.join("/") };
}

/** What is wrong with a path pattern, or undefined. */
export function checkPathPattern(pattern: string): string | undefined {
  if (pattern === "") return "a path pattern cannot be empty";
  const sign = reservedIn(pattern);
  if (sign) return `"${sign}" is reserved in a pattern`;
  if (pattern.startsWith("/")) return "a path pattern is relative to the working copy";
  const parts = pattern.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..")
      return "a path pattern holds no empty, . or .. part";
    if (part.includes("**") && part !== "**") return "** stands for whole folders only (a/**/b)";
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
  if (/[\u0000-\u001f\u007f]/.test(pattern)) return "a path pattern holds a control character";
  return undefined;
}

const hasWildcard = (pattern: string) => pattern.includes("*");

function matchName(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const pieces = pattern.split("*");
  const first = pieces[0] ?? "";
  const last = pieces[pieces.length - 1] ?? "";
  if (!name.startsWith(first) || name.length < first.length + last.length) return false;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = name.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return name.endsWith(last) && name.length - last.length >= at;
}

function matchParts(pattern: string[], path: string[]): boolean {
  if (pattern.length === 0) return path.length === 0;
  const [head, ...rest] = pattern;
  if (head === "**") {
    for (let skip = 0; skip <= path.length; skip++) {
      if (matchParts(rest, path.slice(skip))) return true;
    }
    return false;
  }
  const [name, ...tail] = path;
  if (name === undefined || head === undefined || !matchName(head, name)) return false;
  return matchParts(rest, tail);
}

/** Whether a normalized path matches a path pattern that passed `checkPathPattern`. */
export function matchPath(pattern: string, path: string): boolean {
  return matchParts(pattern.split("/"), path.split("/"));
}

// Compared in lower case: on a file system that ignores case, `.GIT` is `.git`.
const neverPart = (path: string) =>
  path.split("/").find((p) => (NEVER as readonly string[]).includes(p.toLowerCase()));

const isProtected = (path: string) => {
  const parts = path.toLowerCase().split("/");
  return (
    parts.some((p, i) => i < parts.length - 1 && PROTECTED_FOLDERS.includes(p)) ||
    PROTECTED_FILES.includes(parts[parts.length - 1] ?? "") ||
    PROTECTED_FOLDERS.includes(parts[parts.length - 1] ?? "")
  );
};

// ---------------------------------------------------------------------------------------------- hosts

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

interface HostEntry {
  scheme: "http" | "https";
  /** The host name, `*.` kept; `**` for any public host. */
  host: string;
  port: number;
}

/** A host entry of `permissions.network` (`api.example.com`, `http://h:8080`, `*.cdn.example.com`, `**`). */
export function parseHostPattern(entry: string): HostEntry | { problem: string } {
  if (entry === "**") return { scheme: "https", host: "**", port: 443 };
  const sign = reservedIn(entry);
  if (sign) return { problem: `"${sign}" is reserved in a pattern` };
  let rest = entry;
  let scheme: "http" | "https" = "https";
  const m = /^([a-z]+):\/\//.exec(rest);
  if (m) {
    if (m[1] !== "http" && m[1] !== "https")
      return { problem: `${m[1]}:// is not a scheme a plugin may use` };
    scheme = m[1];
    rest = rest.slice(m[0].length);
  }
  if (rest.includes("/")) return { problem: "a host entry names a host, not a path" };
  let port = scheme === "https" ? 443 : 80;
  const p = /:(\d{1,5})$/.exec(rest);
  if (p) {
    port = Number(p[1]);
    if (port < 1 || port > 65_535) return { problem: "the port must be 1 to 65535" };
    rest = rest.slice(0, -p[0].length);
  }
  if (rest.includes("**")) return { problem: '** stands only for the whole entry: "**"' };
  const host = rest.toLowerCase();
  if (host !== rest) return { problem: "a host is written in lower case" };
  const labels = host.split(".");
  if (labels.slice(1).includes("*") || labels.some((l) => l !== "*" && l.includes("*"))) {
    return { problem: "* stands only for the first label of a host: *.example.com" };
  }
  if (labels[0] === "*" && labels.length < 3) {
    return { problem: "*. needs a domain of two labels at least: *.example.com" };
  }
  if (!labels.every((l, i) => (i === 0 && l === "*") || LABEL.test(l))) {
    return { problem: `${JSON.stringify(entry)} is not a host name` };
  }
  return { scheme, host, port };
}

/**
 * Whether a host literal is an internal address in any of its written forms: loopback, private, link-local, shared
 * (100.64/10), unique local IPv6, IPv4 mapped in IPv6, and the decimal, octal and hex forms of IPv4. `**` never
 * reaches one; only an entry that names it does. The node checks the resolved address again before it connects.
 */
export function isInternalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "") return true;
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    const mapped = /^::ffff:(.+)$/.exec(h);
    if (mapped?.[1]) {
      const inner = mapped[1];
      if (inner.includes(".")) return isInternalHost(inner);
      const hex = inner.split(":");
      if (hex.length === 2) {
        const n = (Number.parseInt(hex[0] ?? "", 16) << 16) | Number.parseInt(hex[1] ?? "", 16);
        return internalV4(n >>> 0);
      }
      return true;
    }
    const first = Number.parseInt(h.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  const v4 = parseIPv4(h);
  return v4 === undefined ? false : internalV4(v4);
}

/** An IPv4 address in any form `inet_aton` reads (`127.1`, `2130706433`, `0177.0.0.1`, `0x7f.1`), or undefined. */
function parseIPv4(h: string): number | undefined {
  const parts = h.split(".");
  if (parts.length > 4 || parts.some((p) => p === "")) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    let n: number;
    if (/^0x[0-9a-f]+$/.test(p)) n = Number.parseInt(p.slice(2), 16);
    else if (/^0[0-7]+$/.test(p)) n = Number.parseInt(p.slice(1), 8);
    else if (/^(0|[1-9]\d*)$/.test(p)) n = Number(p);
    else return undefined;
    nums.push(n);
  }
  const last = nums.pop() ?? 0;
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return undefined;
  let value = 0;
  for (const n of nums) value = value * 256 + n;
  return value * 256 ** (4 - nums.length) + last;
}

function internalV4(n: number): boolean {
  const a = n >>> 24;
  const b = (n >>> 16) & 0xff;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function matchHost(entry: HostEntry, scheme: string, host: string, port: number): boolean {
  if (entry.host === "**") return scheme === "https" && port === 443 && !isInternalHost(host);
  if (entry.scheme !== scheme || entry.port !== port) return false;
  if (!entry.host.startsWith("*.")) return entry.host === host;
  const suffix = entry.host.slice(1);
  if (!host.endsWith(suffix)) return false;
  // Any depth of subdomains (`a.b.example.com`), never the domain itself.
  const labels = host.slice(0, -suffix.length).split(".");
  return labels.every((l) => LABEL.test(l));
}

// ---------------------------------------------------------------------------------------------- commands

/**
 * Split a command line into its arguments the way a shell splits words, quotes included, but with no shell: `;`,
 * `&&`, `|` and `$( )` are only characters of an argument.
 */
export function splitCommand(line: string): string[] | { problem: string } {
  const args: string[] = [];
  let current = "";
  let has = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (
        c === "\\" &&
        quote === '"' &&
        i + 1 < line.length &&
        /["\\$`]/.test(line[i + 1] as string)
      ) {
        current += line[++i];
      } else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < line.length) {
      current += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) args.push(current);
      current = "";
      has = false;
    } else {
      current += c;
      has = true;
    }
  }
  if (quote) return { problem: "a quote is not closed" };
  if (has) args.push(current);
  if (args.length === 0) return { problem: "the command is empty" };
  return args;
}

/** What is wrong with an `exec` pattern, or undefined. Its words are split on white space; quotes are not read. */
export function checkExecPattern(pattern: string): string | undefined {
  const sign = reservedIn(pattern);
  if (sign) return `"${sign}" is reserved in a pattern`;
  if (/["'`]/.test(pattern)) return "a command pattern holds no quotes";
  const words = pattern
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) return "a command pattern cannot be empty";
  if (words[0]?.includes("*")) return "a command pattern names its program";
  for (const [i, w] of words.entries()) {
    if (w.includes("*") && w !== "*" && w !== "**")
      return "* and ** stand for whole arguments only";
    if (w === "**" && i !== words.length - 1) return "** stands only at the end of a command";
  }
  return undefined;
}

/** Whether argv matches an `exec` pattern that passed `checkExecPattern`. */
export function matchExec(pattern: string, argv: readonly string[]): boolean {
  const words = pattern.trim().split(/\s+/);
  for (const [i, w] of words.entries()) {
    if (w === "**") return argv.length >= i;
    const arg = argv[i];
    if (arg === undefined) return false;
    if (w !== "*" && w !== arg) return false;
  }
  return argv.length === words.length;
}

// ---------------------------------------------------------------------------------------------- the check

export type PathRequest = string | { path: string; repo?: string; ignored?: boolean };

/** What a plugin asks to do; the keys are the names of the permissions. */
export interface PermissionRequest {
  /** A url (`https://api.example.com/v1`) or a host with an optional port. */
  network?: string;
  read?: PathRequest;
  write?: PathRequest;
  /** argv, or one line split as a shell splits words, without a shell. */
  exec?: string | readonly string[] | { command: string | readonly string[]; repo?: string };
  push?: true | { workflows?: boolean };
  /** An https address a link of the plugin's text or `openLink` would lead to. */
  links?: string;
}

export interface PermissionDecision {
  kind: keyof PermissionRequest;
  allowed: boolean;
  /** One line: by which rule it is allowed, or why it is not. */
  reason: string;
  rule?: string;
}

export interface PermissionCheck {
  /** Every asked permission is allowed. */
  allowed: boolean;
  reason: string;
  decisions: PermissionDecision[];
}

export interface PermissionContext {
  /** The plugin's options, to read the host of a `{ option }` entry of `network`. */
  options?: Record<string, unknown>;
}

const describePath = (r: PathRule) =>
  r.repo === undefined && !r.ignored ? r.path : JSON.stringify(r);

function checkPathRequest(
  kind: "read" | "write",
  rules: readonly PathRule[] | undefined,
  request: PathRequest,
): PermissionDecision {
  const asked = typeof request === "string" ? { path: request } : request;
  const n = normalizePath(asked.path);
  const quoted = JSON.stringify(asked.path);
  if ("problem" in n) return { kind, allowed: false, reason: `${kind} ${quoted}: ${n.problem}` };
  const path = n.path;
  const which = neverPart(path);
  if (which !== undefined) {
    return {
      kind,
      allowed: false,
      reason: `${kind} ${quoted}: ${which.toLowerCase()}/** is never ${kind === "read" ? "readable" : "writable"} by a plugin`,
    };
  }
  const list = rules ?? [];
  const exactOnly = kind === "write" && isProtected(path);
  const found = list.find(
    (r) =>
      (r.repo === undefined || r.repo === asked.repo) &&
      (!asked.ignored || r.ignored === true) &&
      (exactOnly ? !hasWildcard(r.path) && r.path === path : matchPath(r.path, path)),
  );
  if (found) {
    return {
      kind,
      allowed: true,
      reason: `${kind} ${quoted} by rule "${describePath(found)}"`,
      rule: found.path,
    };
  }
  const why =
    list.length === 0
      ? `the plugin declares no ${kind}`
      : exactOnly && list.some((r) => matchPath(r.path, path))
        ? `${path} steers agents or builds: only a rule naming it exactly allows it`
        : asked.ignored && list.some((r) => matchPath(r.path, path))
          ? "the file is ignored by git: only a rule with ignored: true reaches it"
          : `no rule matches; ${kind} allows ${list.map((r) => `"${describePath(r)}"`).join(", ")}`;
  return { kind, allowed: false, reason: `${kind} ${quoted}: ${why}` };
}

function hostOfOption(value: unknown): HostEntry | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(https?):\/\/([^/?#]+)/i.exec(value);
  if (!m?.[1] || !m[2]) return undefined;
  const scheme = m[1].toLowerCase() as "http" | "https";
  const authority = m[2].toLowerCase().replace(/^[^@]*@/, "");
  const port = /:(\d{1,5})$/.exec(authority);
  const host = port ? authority.slice(0, -port[0].length) : authority;
  return {
    scheme,
    host: host.replace(/\.$/, ""),
    port: port ? Number(port[1]) : scheme === "https" ? 443 : 80,
  };
}

function checkNetworkRequest(
  rules: readonly NetworkRule[] | undefined,
  request: string,
  context: PermissionContext,
): PermissionDecision {
  const target = hostOfOption(/^[a-z]+:\/\//i.test(request) ? request : `https://${request}`);
  if (!target) {
    return {
      kind: "network",
      allowed: false,
      reason: `network ${request}: not an http(s) address`,
    };
  }
  const shown = `${target.host}${target.port === (target.scheme === "https" ? 443 : 80) ? "" : `:${target.port}`}`;
  const list = rules ?? [];
  for (const rule of list) {
    let entry: HostEntry | undefined;
    let label: string;
    if ("host" in rule) {
      const parsed = parseHostPattern(rule.host);
      entry = "problem" in parsed ? undefined : parsed;
      label = rule.host;
    } else {
      entry = hostOfOption(context.options?.[rule.option]);
      label = `{ option: ${rule.option} }`;
    }
    if (entry && matchHost(entry, target.scheme, target.host, target.port)) {
      return {
        kind: "network",
        allowed: true,
        reason: `network ${shown} by rule "${label}"`,
        rule: label,
      };
    }
  }
  const allows = list.map((r) => ("host" in r ? r.host : `{ option: ${r.option} }`));
  const internal =
    isInternalHost(target.host) && list.some((r) => "host" in r && r.host === "**")
      ? "an internal address is reached only by an entry that names it"
      : list.length === 0
        ? "the plugin declares no network"
        : `not in network; network allows ${allows.join(", ")}`;
  return { kind: "network", allowed: false, reason: `network ${shown}: ${internal}` };
}

const isArgv = (v: unknown): v is readonly string[] => Array.isArray(v);

function checkExecRequest(
  rules: readonly ExecRule[] | undefined,
  request: NonNullable<PermissionRequest["exec"]>,
): PermissionDecision {
  const asked: { command: string | readonly string[]; repo?: string } =
    typeof request === "string" || isArgv(request) ? { command: request } : request;
  const command = asked.command;
  const argv = typeof command === "string" ? splitCommand(command) : [...command];
  if (!Array.isArray(argv))
    return { kind: "exec", allowed: false, reason: `exec: ${argv.problem}` };
  if (argv.some((a) => typeof a !== "string" || a.includes("\u0000")))
    return {
      kind: "exec",
      allowed: false,
      reason: "exec: every argument must be text without NUL",
    };
  if (argv.length === 0)
    return { kind: "exec", allowed: false, reason: "exec: the command is empty" };
  const shown = JSON.stringify(argv);
  const repo = asked.repo;
  const list = rules ?? [];
  const found = list.find(
    (r) => (r.repo === undefined || r.repo === repo) && matchExec(r.command, argv),
  );
  if (found) {
    return {
      kind: "exec",
      allowed: true,
      reason: `exec ${shown} by rule "${found.command}"`,
      rule: found.command,
    };
  }
  const why =
    list.length === 0
      ? "the plugin declares no exec"
      : `no rule matches; exec allows ${list.map((r) => `"${r.command}"`).join(", ")}`;
  return { kind: "exec", allowed: false, reason: `exec ${shown}: ${why}` };
}

function checkPushRequest(
  rule: PluginPermissions["push"],
  request: NonNullable<PermissionRequest["push"]>,
): PermissionDecision {
  if (!rule) return { kind: "push", allowed: false, reason: "push: the plugin declares no push" };
  if (request !== true && request.workflows && !rule.workflows) {
    return {
      kind: "push",
      allowed: false,
      reason: 'push: a commit that changes .github/workflows needs "push": { "workflows": true }',
    };
  }
  return { kind: "push", allowed: true, reason: "push by the plugin's push" };
}

/**
 * Check a request against a plugin's permissions (as declared, or as the person cut them down). Pure: the node runs
 * it before every action and checks what only it can see (links, ignored files, resolved addresses) as well.
 */
export function checkPermission(
  permissions: PluginPermissions | undefined,
  request: PermissionRequest,
  context: PermissionContext = {},
): PermissionCheck {
  const p = permissions ?? {};
  const decisions: PermissionDecision[] = [];
  if (request.network !== undefined)
    decisions.push(checkNetworkRequest(p.network, request.network, context));
  if (request.read !== undefined) decisions.push(checkPathRequest("read", p.read, request.read));
  if (request.write !== undefined)
    decisions.push(checkPathRequest("write", p.write, request.write));
  if (request.exec !== undefined) decisions.push(checkExecRequest(p.exec, request.exec));
  if (request.push !== undefined) decisions.push(checkPushRequest(p.push, request.push));
  if (request.links !== undefined) {
    const r = checkHttpsLink(request.links, {
      plugin: "",
      ...(p.links === undefined ? {} : { links: p.links }),
      ...(context.options === undefined ? {} : { options: context.options }),
    });
    decisions.push(
      "problem" in r
        ? { kind: "links", allowed: false, reason: `links ${request.links}: ${r.problem}` }
        : { kind: "links", allowed: true, reason: `links ${r.href}: by permissions.links` },
    );
  }
  if (decisions.length === 0) {
    return { allowed: false, reason: "the request asks for nothing", decisions };
  }
  const denied = decisions.filter((d) => !d.allowed);
  return {
    allowed: denied.length === 0,
    reason: (denied.length > 0 ? denied : decisions).map((d) => d.reason).join("; "),
    decisions,
  };
}
