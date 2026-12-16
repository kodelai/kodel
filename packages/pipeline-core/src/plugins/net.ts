/**
 * The checks of a plugin's `fetch` (plugin api 2, part 3): what the node decides before it connects, on the address it
 * resolved, and at every redirect. Pure: the node (`@kodel-ai/local`, `plugins/fetch.ts`) resolves, connects and reads;
 * every decision about what a plugin may reach is made here, against `permissions.network` (`checkPermission`).
 *
 * - A url is read by the WHATWG parser, so `http://0177.0.0.1/` and `http://2130706433/` are the `127.0.0.1` they are.
 * - Only `http:` and `https:`; a url with a user name or password is refused (a secret in the url is not a header).
 * - An internal address (loopback, private, link-local, shared, unique local, the node's own addresses, IPv4 inside
 *   IPv6) is reached only through an entry that names an internal host (`localhost:8080`, `10.0.0.5`) or an option the
 *   person set (`{ "option": "api_url" }`, to a value that is not the manifest's default): a public name of the manifest that resolves to one is refused, so changing
 *   DNS between the check and the connection reaches nothing new.
 * - The node's own ports are closed on its loopback and its own addresses, whatever the entries say.
 */
import { KodelError } from "../errors";
import {
  checkPermission,
  isInternalHost,
  type PermissionContext,
  type PluginPermissions,
  parseHostPattern,
} from "./patterns";

export const PLUGIN_FETCH_LIMITS = {
  /** The body of a request. */
  requestBytes: 10 * 1024 * 1024,
  /** The body of a response, after it is decompressed. */
  responseBytes: 10 * 1024 * 1024,
  /** Redirects followed for one request. */
  redirects: 10,
  /** Requests of one process at once. */
  concurrent: 8,
  /** A body up to this size travels inline in the protocol line; a longer one in parts. */
  inlineBytes: 2 * 1024 * 1024,
  /** One request, all its redirects included, when the plugin's call gives no shorter deadline. */
  timeoutMs: 60_000,
} as const;

/** A url a plugin may fetch, as the node checked it. */
export interface FetchTarget {
  url: URL;
  scheme: "http" | "https";
  /** The host without the brackets of an IPv6 literal. */
  host: string;
  port: number;
  /** The entry of `permissions.network` that allows it, as the person reads it. */
  rule: string;
  /** Whether that entry may lead to an internal address: it names one, or it is an option the person set. */
  mayReachInternal: boolean;
}

export interface FetchCheckContext extends PermissionContext {
  /** The ports the node itself listens on: never open to a plugin on its loopback or its own addresses. */
  nodePorts?: readonly number[];
  /** The node's own addresses (its interfaces): internal to it, whatever their range. */
  localAddresses?: readonly string[];
  /**
   * The defaults of the plugin's options (`optionDefaultsOf`): an option leads to an internal address only with a value
   * the person set, never with the one the manifest brings.
   */
  optionDefaults?: Readonly<Record<string, unknown>>;
  /** False when the options were not the person's (an agent's try): then no option leads to an internal address. */
  internalByOption?: boolean;
}

/** The defaults the options schema of a manifest gives its options. */
export function optionDefaultsOf(schema: unknown): Record<string, unknown> {
  const props = (schema as { properties?: Record<string, { default?: unknown }> } | undefined)
    ?.properties;
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props ?? {})) {
    if (p !== null && typeof p === "object" && "default" in p) out[name] = p.default;
  }
  return out;
}

export type FetchDecision<T> = { ok: true; value: T } | { ok: false; reason: string };

const denied = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** The error a plugin's `fetch` throws for a refused request: `PLUGIN_NETWORK_DENIED: <plugin> may not reach …`. */
export function networkDenied(plugin: string, reason: string, host?: string): KodelError {
  return new KodelError(
    "PLUGIN_NETWORK_DENIED",
    `${plugin} may not reach ${host ?? "that address"}: ${reason}`,
    undefined,
    { plugin, ...(host === undefined ? {} : { host }) },
  );
}

const stripBrackets = (h: string) => h.replace(/^\[|\]$/g, "").toLowerCase();

function parseV4(text: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return (
    (((parts[0] as number) << 24) |
      ((parts[1] as number) << 16) |
      ((parts[2] as number) << 8) |
      (parts[3] as number)) >>>
    0
  );
}

/** The 16 bytes of an IPv6 address in any written form (`::`, an IPv4 tail), or undefined. */
function parseV6(text: string): number[] | undefined {
  let h = text;
  const zone = h.indexOf("%");
  if (zone >= 0) h = h.slice(0, zone);
  let tail: number[] = [];
  const lastColon = h.lastIndexOf(":");
  if (h.slice(lastColon + 1).includes(".")) {
    const v4 = parseV4(h.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    tail = [v4 >>> 16, v4 & 0xffff];
    h = h.slice(0, lastColon);
    if (h.endsWith(":")) h = `${h}:`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return undefined;
  const words = (s: string) => (s === "" ? [] : s.split(":"));
  const head = words(halves[0] ?? "");
  const rest = halves.length === 2 ? words(halves[1] ?? "") : [];
  const groups: number[] = [];
  for (const g of [...head, ...rest]) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return undefined;
  }
  const have = head.length + rest.length + tail.length;
  if (halves.length === 1 && have !== 8) return undefined;
  if (halves.length === 2 && have > 7) return undefined;
  groups.push(...head.map((g) => Number.parseInt(g, 16)));
  if (halves.length === 2) for (let i = have; i < 8; i++) groups.push(0);
  groups.push(...rest.map((g) => Number.parseInt(g, 16)), ...tail);
  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >>> 8, g & 0xff);
  return bytes;
}

const v4Of = (b: number[], at: number) =>
  ((((b[at] as number) << 24) |
    ((b[at + 1] as number) << 16) |
    ((b[at + 2] as number) << 8) |
    (b[at + 3] as number)) >>>
    0) as number;

const v4Text = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");

/**
 * Whether an address the node resolved (or a literal of a url) is internal: every form `isInternalHost` knows, plus
 * the IPv6 forms that carry an IPv4 address (compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`),
 * site-local `fec0::/10`, multicast and the node's own addresses.
 */
export function isInternalAddress(
  address: string,
  localAddresses: readonly string[] = [],
): boolean {
  const a = stripBrackets(address);
  const own = canonicalAddress(a);
  if (localAddresses.some((l) => canonicalAddress(stripBrackets(l)) === own)) return true;
  if (isInternalHost(a)) return true;
  if (!a.includes(":")) return false;
  const b = parseV6(a);
  if (b === undefined) return true; // not an address we can read: never reached as a public one
  const zeros = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (zeros(12)) return isInternalHost(v4Text(v4Of(b, 12)));
  if (zeros(10) && b[10] === 0xff && b[11] === 0xff) return isInternalHost(v4Text(v4Of(b, 12)));
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b)
    return isInternalHost(v4Text(v4Of(b, 12)));
  if (b[0] === 0x20 && b[1] === 0x02) return isInternalHost(v4Text(v4Of(b, 2)));
  const first = ((b[0] as number) << 8) | (b[1] as number);
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  );
}

/**
 * One spelling of an address: an IPv6 address in full lower-case hex, an IPv4 one inside IPv6 (`::ffff:a.b.c.d`) as
 * the IPv4 address it is, so a node's own address is known whichever way a record writes it.
 */
function canonicalAddress(address: string): string {
  if (!address.includes(":")) return address;
  const b = parseV6(address);
  if (b === undefined) return address.toLowerCase();
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff)
    return v4Text(v4Of(b, 12));
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2)
    groups.push((((b[i] as number) << 8) | (b[i + 1] as number)).toString(16));
  return groups.join(":");
}

/** Whether the entry that allowed a request may lead to an internal address. */
function entryReachesInternal(rule: string, context: FetchCheckContext): boolean {
  const option = /^\{ option: (.+) \}$/.exec(rule)?.[1];
  if (option !== undefined) {
    if (context.internalByOption === false) return false;
    const value = context.options?.[option];
    return value !== undefined && value !== context.optionDefaults?.[option];
  }
  const parsed = parseHostPattern(rule);
  if ("problem" in parsed) return false;
  if (parsed.host === "**" || parsed.host.startsWith("*.")) return false;
  return isInternalHost(parsed.host) || isInternalAddress(parsed.host);
}

/** Check a url a plugin asks for against its `permissions.network`, before anything is resolved. */
export function checkFetchUrl(
  permissions: PluginPermissions | undefined,
  raw: string,
  context: FetchCheckContext = {},
): FetchDecision<FetchTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return denied(`${JSON.stringify(raw.slice(0, 200))} is not an absolute url`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return denied(`${url.protocol} is not a scheme a plugin may fetch (http and https only)`);
  }
  if (url.username !== "" || url.password !== "") {
    return denied("a url with a user name or password is refused: give the credential in a header");
  }
  const scheme = url.protocol === "https:" ? "https" : "http";
  const host = stripBrackets(url.hostname);
  const port = url.port === "" ? (scheme === "https" ? 443 : 80) : Number(url.port);
  if (host === "") return denied("the url names no host");
  if ((context.nodePorts ?? []).includes(port) && isInternalAddress(host, context.localAddresses)) {
    return denied("the node's own port is never open to a plugin");
  }
  const check = checkPermission(permissions, { network: `${scheme}://${url.host}` }, context);
  const decision = check.decisions[0];
  if (!check.allowed || decision?.rule === undefined) {
    return denied(decision?.reason ?? check.reason);
  }
  return {
    ok: true,
    value: {
      url,
      scheme,
      host,
      port,
      rule: decision.rule,
      mayReachInternal: entryReachesInternal(decision.rule, context),
    },
  };
}

/** Check an address the node resolved for a checked url, right before it connects to exactly that address. */
export function checkResolvedAddress(
  target: FetchTarget,
  address: string,
  context: FetchCheckContext = {},
): FetchDecision<string> {
  const local = context.localAddresses ?? [];
  const internal = isInternalAddress(address, local);
  if (internal && (context.nodePorts ?? []).includes(target.port)) {
    return denied("the node's own port is never open to a plugin");
  }
  if (internal && !target.mayReachInternal) {
    return denied(
      `${target.host} resolves to an internal address (${address}); only an entry that names an internal host, or an option the person set, reaches one`,
    );
  }
  return { ok: true, value: address };
}

/** The headers a request carries no further than its origin. */
export const ORIGIN_BOUND_HEADERS = ["authorization", "cookie", "proxy-authorization"] as const;

/** Where a redirect leads, and whether it stays on the origin of the request it answers. */
export function redirectTarget(
  from: URL,
  location: string | undefined,
): FetchDecision<{ url: string; sameOrigin: boolean }> {
  if (location === undefined || location === "") return denied("a redirect without a Location");
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    return denied(`a redirect to ${JSON.stringify(location.slice(0, 200))}, which is not a url`);
  }
  return { ok: true, value: { url: next.href, sameOrigin: next.origin === from.origin } };
}

/** The method a redirect is followed with (as `fetch` does): 303, and 301/302 after a POST, become GET without body. */
export function redirectMethod(
  status: number,
  method: string,
): { method: string; keepBody: boolean } {
  const m = method.toUpperCase();
  if (status === 303 && m !== "GET" && m !== "HEAD") return { method: "GET", keepBody: false };
  if ((status === 301 || status === 302) && m === "POST") return { method: "GET", keepBody: false };
  return { method: m, keepBody: true };
}

/** The headers of the next hop: the origin-bound ones are dropped on a change of origin, the body's own with the body. */
export function redirectHeaders(
  headers: readonly (readonly [string, string])[],
  o: { sameOrigin: boolean; keepBody: boolean },
): [string, string][] {
  const body = [
    "content-type",
    "content-length",
    "content-encoding",
    "content-language",
    "content-location",
  ];
  return headers
    .filter(([k]) => {
      const key = k.toLowerCase();
      if (!o.sameOrigin && (ORIGIN_BOUND_HEADERS as readonly string[]).includes(key)) return false;
      if (!o.keepBody && body.includes(key)) return false;
      return true;
    })
    .map(([k, v]) => [k, v]);
}

/**
 * The rules of `network` of a plugin of api 1 on a Node that closes the net (`--permission` on Node 25+): its
 * top-level `network` (shown at trust, enforced from here on) and the host of each option of `format: url` (the
 * server the person points it at, like GitHub Enterprise's `api_url`).
 */
export function apiOneNetwork(
  network: readonly string[],
  optionsSchema: unknown,
): PluginPermissions {
  const rules: NonNullable<PluginPermissions["network"]> = network.map((host) => ({ host }));
  const props = (optionsSchema as { properties?: Record<string, { format?: unknown }> } | undefined)
    ?.properties;
  for (const [name, schema] of Object.entries(props ?? {})) {
    if (schema?.format === "url") rules.push({ option: name });
  }
  return { network: rules };
}
