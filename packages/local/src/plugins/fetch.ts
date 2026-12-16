/**
 * The node's side of a plugin's `fetch` (plugin api 2, part 3; and api 1 on a Node that closes the net): the plugin
 * process has no network, so every request comes here as `host.fetch` and the node makes it, deciding with the pure
 * checks of `@kodel-ai/pipeline-core/plugins` (`net.ts`).
 *
 * - The url is checked against `permissions.network` before anything is resolved; then every address the name
 *   resolves to is checked, and the connection goes to exactly that address (the lookup is pinned): a DNS answer that
 *   changes between the check and the connection reaches nothing new.
 * - Redirects are followed here, each hop checked again; `Authorization`, `Cookie` and `Proxy-Authorization` are
 *   dropped when the origin changes, and the header of a sign-in (`init.auth`) is asked again for every hop.
 * - Through the node's proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) when it has one: a CONNECT to the checked
 *   address, TLS to the host over it. The check is made before the proxy, never left to it.
 * - Bodies are capped both ways at 10 MB, the response after it is decompressed (gzip, deflate, br).
 * - No unix sockets, no other schemes, no streaming.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  checkFetchUrl,
  checkResolvedAddress,
  type FetchCheckContext,
  type FetchTarget,
  networkDenied,
  PLUGIN_FETCH_LIMITS,
  type PluginPermissions,
  redirectHeaders,
  redirectMethod,
  redirectTarget,
} from "@kodel-ai/pipeline-core/plugins";
import type { PluginAuth } from "./auth";

export interface NodeFetchRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body?: Buffer;
  /** A sign-in whose header the node sets (`init.auth`). */
  auth?: string;
  redirect: "follow" | "manual" | "error";
}

export interface NodeFetchResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  url: string;
  redirected: boolean;
  body: Buffer;
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

export interface NodeFetchDeps {
  plugin: string;
  project: string;
  permissions: PluginPermissions | undefined;
  options: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs?: number;
  /** The node's own ports and addresses, closed to plugins. `nodeNetwork` by default. */
  nodePorts?: readonly number[];
  localAddresses?: readonly string[];
  lookup?: Lookup;
  /** Where the proxy settings are read (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`); the node's environment by default. */
  env?: Record<string, string | undefined>;
  auth?: PluginAuth;
  /** For tests: the authority a test server's certificate is signed by. */
  ca?: string | Buffer;
}

/**
 * The ports and addresses of this node, which no plugin reaches (the node's API, its local services). The daemon adds
 * the port it listens on; a test adds its own.
 */
export const nodeNetwork = {
  ports: new Set<number>(),
  addresses: new Set<string>(),
};

const defaultLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family,
  }));

/** Hop-by-hop headers and those the node sets itself: what a plugin gives of them is dropped. */
const DROPPED = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "proxy-authorization",
]);

const tooLarge = (plugin: string, what: string) =>
  new KodelError(
    "PLUGIN_RESPONSE_TOO_LARGE",
    `${plugin}: ${what} is larger than ${PLUGIN_FETCH_LIMITS.responseBytes / 1024 / 1024} MB`,
    undefined,
    { plugin, limit: PLUGIN_FETCH_LIMITS.responseBytes },
  );

/** The proxy the node uses for a url, or undefined (none, or `NO_PROXY` names the host). */
export function proxyFor(
  target: { scheme: "http" | "https"; host: string; port: number },
  env: Record<string, string | undefined>,
): URL | undefined {
  const raw =
    target.scheme === "https"
      ? (env.HTTPS_PROXY ?? env.https_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);
  if (raw === undefined || raw === "") return undefined;
  const no = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
  for (const entry of no) {
    if (entry === "*") return undefined;
    const m = /^(.*?)(?::(\d+))?$/.exec(entry);
    const host = (m?.[1] ?? "").replace(/^\*?\./, "");
    if (m?.[2] !== undefined && Number(m[2]) !== target.port) continue;
    if (target.host === host || target.host.endsWith(`.${host}`)) return undefined;
  }
  try {
    const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** A tunnel through the proxy to exactly the checked address. */
function tunnel(proxy: URL, address: string, port: number, signal: AbortSignal): Promise<Socket> {
  const authority = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username !== "") {
    const user = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers["proxy-authorization"] = `Basic ${Buffer.from(user).toString("base64")}`;
  }
  const mod = proxy.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      host: proxy.hostname.replace(/^\[|\]$/g, ""),
      port: proxy.port === "" ? (proxy.protocol === "https:" ? 443 : 80) : Number(proxy.port),
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
      signal,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else {
        socket.destroy();
        reject(new Error(`the node's proxy answered ${res.statusCode} to CONNECT`));
      }
    });
    req.on("error", reject);
    req.end();
  });
}

/** Decode a body as its `Content-Encoding` says, capped after decoding. */
async function readBody(
  res: http.IncomingMessage,
  plugin: string,
): Promise<{ body: Buffer; decoded: boolean }> {
  const encodings = String(res.headers["content-encoding"] ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "" && e !== "identity");
  let stream: NodeJS.ReadableStream = res;
  let decoded = encodings.length > 0;
  for (const e of [...encodings].reverse()) {
    let next: NodeJS.ReadWriteStream;
    if (e === "gzip" || e === "x-gzip") next = zlib.createGunzip();
    else if (e === "deflate") next = zlib.createInflate();
    else if (e === "br") next = zlib.createBrotliDecompress();
    else {
      // an encoding the node does not read: the plugin gets the bytes as they came
      stream = res;
      decoded = false;
      break;
    }
    stream = stream.pipe(next);
  }
  const declared = Number(res.headers["content-length"]);
  if (!decoded && Number.isFinite(declared) && declared > PLUGIN_FETCH_LIMITS.responseBytes) {
    res.destroy();
    throw tooLarge(plugin, "the response");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > PLUGIN_FETCH_LIMITS.responseBytes) {
        res.destroy();
        throw tooLarge(plugin, "the response (after it is decompressed)");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof KodelError) throw error;
    throw new KodelError(
      "PLUGIN_FAILED",
      `fetch failed: the response could not be read (${(error as Error).message})`,
      undefined,
      { plugin },
    );
  }
  return { body: Buffer.concat(chunks), decoded };
}

/** One hop: connect to the checked address and send the request as it is. */
function send(
  target: FetchTarget,
  address: string,
  req: { method: string; headers: [string, string][]; body?: Buffer },
  deps: NodeFetchDeps,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const env = deps.env ?? process.env;
  const proxy = proxyFor(target, env);
  const family = isIP(address) === 6 ? 6 : 4;
  const pinned = (
    _host: string,
    opts: { all?: boolean } | number | undefined,
    cb: (...args: unknown[]) => void,
  ) => {
    if (typeof opts === "object" && opts?.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
  const headers: Record<string, string> = {
    Host:
      target.url.port === "" ? target.url.hostname : `${target.url.hostname}:${target.url.port}`,
  };
  const seen = new Map<string, string>();
  for (const [k, v] of req.headers) {
    const key = seen.get(k.toLowerCase()) ?? k;
    seen.set(k.toLowerCase(), key);
    headers[key] = headers[key] === undefined ? v : `${headers[key]}, ${v}`;
  }
  if (req.body !== undefined) headers["Content-Length"] = String(req.body.length);
  const path = `${target.url.pathname}${target.url.search}`;
  const tlsOptions = {
    ...(isIP(target.host) ? {} : { servername: target.host }),
    ...(deps.ca === undefined ? {} : { ca: deps.ca }),
  };
  return new Promise((resolve, reject) => {
    const start = async () => {
      let socket: Socket | undefined;
      if (proxy !== undefined) socket = await tunnel(proxy, address, target.port, signal);
      const common = {
        host: target.host,
        port: target.port,
        method: req.method,
        path,
        headers,
        agent: false,
        signal,
        setHost: false,
        lookup: pinned as never,
      };
      const r =
        target.scheme === "https"
          ? https.request({
              ...common,
              ...tlsOptions,
              ...(socket === undefined
                ? {}
                : {
                    createConnection: () =>
                      tls.connect({
                        socket: socket as Socket,
                        ...tlsOptions,
                        ALPNProtocols: ["http/1.1"],
                      }),
                  }),
            })
          : http.request({
              ...common,
              ...(socket === undefined ? {} : { createConnection: () => socket as Socket }),
            });
      r.on("response", resolve);
      r.on("error", reject);
      if (req.body !== undefined) r.end(req.body);
      else r.end();
    };
    start().catch(reject);
  });
}

/**
 * A plugin's request, made by the node. Throws `PLUGIN_NETWORK_DENIED` for what its permissions do not allow,
 * `PLUGIN_RESPONSE_TOO_LARGE` past the limits, `PLUGIN_TIMEOUT` / `PLUGIN_CANCELLED` when its time runs out or its
 * call goes away, and `PLUGIN_FAILED` with `details.cause` for a request that failed on the way.
 */
export async function nodeFetch(
  request: NodeFetchRequest,
  deps: NodeFetchDeps,
): Promise<NodeFetchResponse> {
  const plugin = deps.plugin;
  if (request.body !== undefined && request.body.length > PLUGIN_FETCH_LIMITS.requestBytes) {
    throw new KodelError(
      "PLUGIN_RESPONSE_TOO_LARGE",
      `${plugin}: the body of a request is larger than ${PLUGIN_FETCH_LIMITS.requestBytes / 1024 / 1024} MB`,
      undefined,
      { plugin, limit: PLUGIN_FETCH_LIMITS.requestBytes },
    );
  }
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? PLUGIN_FETCH_LIMITS.timeoutMs);
  const signal = AbortSignal.any([deps.signal, timeout]);
  const context: FetchCheckContext = {
    options: deps.options,
    nodePorts: deps.nodePorts ?? [...nodeNetwork.ports],
    localAddresses: deps.localAddresses ?? [...nodeNetwork.addresses],
  };
  const lookup = deps.lookup ?? defaultLookup;
  let url = request.url;
  let method = request.method.toUpperCase();
  let body = request.body;
  let headers: [string, string][] = request.headers.filter(([k]) => !DROPPED.has(k.toLowerCase()));
  if (!headers.some(([k]) => k.toLowerCase() === "accept-encoding")) {
    headers.push(["Accept-Encoding", "gzip, deflate, br"]);
  }
  let redirected = false;
  for (let hop = 0; ; hop++) {
    if (signal.aborted) throw aborted(plugin, timeout.aborted);
    const checked = checkFetchUrl(deps.permissions, url, context);
    if (!checked.ok) throw networkDenied(plugin, checked.reason, hostOf(url));
    const target = checked.value;
    let addresses: { address: string }[];
    if (isIP(target.host)) addresses = [{ address: target.host }];
    else {
      try {
        addresses = await lookup(target.host);
      } catch (error) {
        throw failedFetch(plugin, `${target.host} cannot be resolved`, error);
      }
    }
    if (addresses.length === 0) throw failedFetch(plugin, `${target.host} has no address`);
    // Every address is checked: one internal answer among public ones refuses the name.
    for (const a of addresses) {
      const ok = checkResolvedAddress(target, a.address, context);
      if (!ok.ok) throw networkDenied(plugin, ok.reason, target.host);
    }
    const address = (addresses[0] as { address: string }).address;
    const hopHeaders = [...headers];
    if (request.auth !== undefined) {
      if (deps.auth === undefined) {
        throw new KodelError(
          "PLUGIN_UNSUPPORTED",
          `${plugin}: this kodel cannot sign requests in yet (fetch with auth)`,
          undefined,
          { plugin },
        );
      }
      const h = await deps.auth.header(plugin, deps.project, request.auth, target.url.href);
      hopHeaders.push([h.name, h.value]);
    }
    let res: http.IncomingMessage;
    try {
      res = await send(
        target,
        address,
        { method, headers: hopHeaders, ...(body === undefined ? {} : { body }) },
        deps,
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw aborted(plugin, timeout.aborted);
      throw failedFetch(plugin, `${target.url.origin} could not be reached`, error);
    }
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location !== undefined && request.redirect !== "manual") {
      res.resume();
      if (request.redirect === "error") {
        throw failedFetch(
          plugin,
          `${target.url.origin} redirected and the request says redirect: "error"`,
        );
      }
      if (hop >= PLUGIN_FETCH_LIMITS.redirects) {
        throw failedFetch(plugin, `more than ${PLUGIN_FETCH_LIMITS.redirects} redirects`);
      }
      const next = redirectTarget(target.url, location);
      if (!next.ok) throw failedFetch(plugin, next.reason);
      const how = redirectMethod(status, method);
      headers = redirectHeaders(headers, {
        sameOrigin: next.value.sameOrigin,
        keepBody: how.keepBody,
      });
      method = how.method;
      if (!how.keepBody) body = undefined;
      url = next.value.url;
      redirected = true;
      continue;
    }
    const noBody =
      method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
    let read: { body: Buffer; decoded: boolean } = { body: Buffer.alloc(0), decoded: false };
    if (noBody) res.resume();
    else {
      try {
        read = await readBody(res, plugin);
      } catch (error) {
        if (signal.aborted) throw aborted(plugin, timeout.aborted);
        throw error;
      }
    }
    const out: [string, string][] = [];
    for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
      const k = res.rawHeaders[i] as string;
      const lower = k.toLowerCase();
      if (read.decoded && (lower === "content-encoding" || lower === "content-length")) continue;
      out.push([k, res.rawHeaders[i + 1] as string]);
    }
    return {
      status,
      statusText: res.statusMessage ?? "",
      headers: out,
      url: target.url.href,
      redirected,
      body: read.body,
    };
  }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function aborted(plugin: string, timedOut: boolean): KodelError {
  return timedOut
    ? new KodelError("PLUGIN_TIMEOUT", `${plugin}: the request did not finish in time`, undefined, {
        plugin,
      })
    : new KodelError("PLUGIN_CANCELLED", `${plugin}: the request was cancelled`, undefined, {
        plugin,
      });
}

function failedFetch(plugin: string, why: string, cause?: unknown): KodelError {
  const code = (cause as { code?: unknown } | undefined)?.code;
  return new KodelError("PLUGIN_FAILED", `fetch failed: ${why}`, undefined, {
    plugin,
    ...(typeof code === "string" ? { cause: code } : {}),
  });
}
