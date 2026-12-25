/**
 * The proxy of the ports of workspaces (TASK-WS, TASK-TH8Q, `docs/workspaces.md`, "Ports"): a request that names a
 * forward goes to the program the forward names, never to the node's routes. A forward is reached three ways (its
 * `ForwardMount`):
 *
 * - `host`: at `ws-<id>.localhost:<port of the node>`, on the node's machine (and through the desktop's tunnel);
 * - `port`: at a port of the node's pool (`forward-exposure.ts`), a host and port of its own;
 * - `path`: under the node's own address, `/fwd/<id>/k/<secret>/…`, as a sandboxed preview.
 *
 * A browser gets in with a one-time link exchanged for a cookie of that forward (`host`, `port`) or for a secret in the
 * path (`path`, whose page has an opaque origin and so no cookie). The node's own credentials (its device cookie, a
 * token) are never passed on, the program's cookies cannot name another domain or one of kodel's, and a request from
 * another origin (a neighbouring forward's page, the node's) is refused.
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  STATUS_CODES,
} from "node:http";
import { connect, createServer as createNetServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  cookieAllowed,
  dockerClientEnv,
  FORWARD_COOKIE,
  type ForwardRecord,
  forwardTarget,
  markForwardDead,
  type ProcessProbe,
  RELAY_SCRIPT,
  readForward,
  useLoginToken,
  useShareToken,
} from "@kodel-ai/local";
import { COOKIE as DEVICE_COOKIE } from "./handler";

const FORWARD_HOST = /^ws-([0-9a-f]{32})\.localhost(?::\d{1,5})?$/;
export const LOGIN_PATH = "/__kodel/login";
/** Where the forwards opened under a path live on the node's own address. */
export const FORWARD_PATH = "/fwd";
/** How long a check that the forward's program still listens is trusted. */
const CHECK_MS = 5_000;

/** The id of the forward a Host names, or none for the node's own. */
export function forwardIdOfHost(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  return FORWARD_HOST.exec(host.toLowerCase())?.[1];
}

/** The address a forward is opened at, on a node whose own address is `nodeOrigin` (`http://localhost:4317`). */
export function forwardOrigin(nodeOrigin: string, id: string): string {
  const url = new URL(nodeOrigin);
  return `${url.protocol}//ws-${id}.localhost${url.port === "" ? "" : `:${url.port}`}`;
}

/** How a request reached a forward. */
export type ForwardMount =
  | { kind: "host" }
  | { kind: "port" }
  | { kind: "path"; part: "login" }
  | { kind: "path"; part: "content"; secret: string; rest: string; bare: boolean };

/** What a path of the node's own address under `/fwd/` names. */
export type ForwardPath =
  | { id: string; part: "open" }
  | { id: string; part: "login" }
  | { id: string; part: "content"; secret: string; rest: string; bare: boolean }
  | { id: undefined };

const PATH_OF_FORWARD = /^\/fwd\/([0-9a-f]{32})(?:(\/?)|\/login|\/k\/([0-9a-f]{64})(\/.*)?)$/;

/**
 * What a request's path under `/fwd/` names: the opener (`/fwd/<id>`), the login (`/fwd/<id>/login?t=…`), or the
 * program's content (`/fwd/<id>/k/<secret>/<rest>`); `{id: undefined}` for any other path there. `undefined` for a
 * path of the node itself.
 */
export function forwardOfPath(url: string): ForwardPath | undefined {
  const at = url.indexOf("?");
  const path = at < 0 ? url : url.slice(0, at);
  const search = at < 0 ? "" : url.slice(at);
  if (path !== FORWARD_PATH && !path.startsWith(`${FORWARD_PATH}/`)) return undefined;
  const m = PATH_OF_FORWARD.exec(path);
  if (m === null) return { id: undefined };
  const id = m[1] as string;
  if (m[3] !== undefined) {
    return {
      id,
      part: "content",
      secret: m[3],
      rest: `${m[4] ?? "/"}${search}`,
      bare: m[4] === undefined,
    };
  }
  if (path.endsWith("/login")) return { id, part: "login" };
  return { id, part: "open" };
}

/** The prefix of a forward's content under a path, with the secret of one browser. */
export const forwardPathPrefix = (id: string, secret: string) =>
  `${FORWARD_PATH}/${id}/k/${secret}`;

/** The name of the cookie a browser gets in to one forward with: one per forward, as ports share a host's cookies. */
export const forwardCookieName = (id: string) => `${FORWARD_COOKIE}_${id.slice(0, 12)}`;

/** The prefix the program's own cookies carry on a port of the pool, so a neighbouring port does not see them. */
export const programCookiePrefix = (id: string) => `kp${id.slice(0, 8)}_`;

const isKodelCookie = (name: string) =>
  name === DEVICE_COOKIE || name === FORWARD_COOKIE || name.startsWith(`${FORWARD_COOKIE}_`);

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-prefix",
]);

/**
 * Headers of the program's answer that never reach the browser: hop-by-hop ones, and those that would act on the
 * node's host as a whole (wipe its cookies and storage, widen a service worker's scope).
 */
const DROPPED_ANSWER = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "clear-site-data",
  "service-worker-allowed",
]);

/** The sandbox a page opened under a path lives in: an opaque origin, so it never acts as the node's page. */
export const PATH_SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

function cookiesOf(header: string | undefined): [string, string][] {
  if (header === undefined) return [];
  return header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.includes("="))
    .map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as [string, string];
    });
}

const withoutDomain = (value: string) =>
  value
    .split(";")
    .filter((attr) => !/^\s*domain\s*=/i.test(attr))
    .join(";");

/** The program's `Set-Cookie`: no `Domain`, and never one of kodel's names. */
export function programCookies(values: string[]): string[] {
  return values
    .filter((value) => !isKodelCookie(value.split("=", 1)[0]?.trim() ?? ""))
    .map(withoutDomain);
}

/** The program's `Set-Cookie` on a port of the pool: kodel's names dropped, the others under the forward's prefix. */
export function prefixedProgramCookies(values: string[], prefix: string): string[] {
  return programCookies(values).map((value) => `${prefix}${value.trimStart()}`);
}

/**
 * The cookies the program of a forward opened under a path sets, kept by the node: its page has an opaque origin, so
 * the browser keeps none for it. One jar per browser (its secret), in memory: a restart of the node empties them.
 */
export class ForwardCookieJar {
  private readonly jars = new Map<string, Map<string, { value: string; expires?: number }>>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits = { jars: 256, cookies: 64, bytes: 4096 },
  ) {}

  /** Keeps what `Set-Cookie` says: a value, or its removal (`Max-Age=0`, an `Expires` past). */
  take(key: string, values: readonly string[]): void {
    let jar = this.jars.get(key);
    if (jar === undefined) {
      if (this.jars.size >= this.limits.jars) {
        const oldest = this.jars.keys().next().value;
        if (oldest !== undefined) this.jars.delete(oldest);
      }
      jar = new Map();
      this.jars.set(key, jar);
    }
    for (const value of values) {
      const [pair = "", ...attrs] = value.split(";");
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const content = pair.slice(at + 1).trim();
      if (name === "" || isKodelCookie(name) || content.length > this.limits.bytes) continue;
      let expires: number | undefined;
      for (const attr of attrs) {
        const eq = attr.indexOf("=");
        const key_ = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
        const val = eq < 0 ? "" : attr.slice(eq + 1).trim();
        if (key_ === "max-age" && /^-?\d+$/.test(val)) {
          expires = this.now() + Number(val) * 1000;
          break;
        }
        if (key_ === "expires") {
          const when = Date.parse(val);
          if (!Number.isNaN(when)) expires = when;
        }
      }
      if (expires !== undefined && expires <= this.now()) {
        jar.delete(name);
        continue;
      }
      jar.delete(name);
      if (jar.size >= this.limits.cookies) {
        const first = jar.keys().next().value;
        if (first !== undefined) jar.delete(first);
      }
      jar.set(name, { value: content, ...(expires === undefined ? {} : { expires }) });
    }
  }

  /** The `Cookie` header the program gets for this browser, or none. */
  header(key: string): string | undefined {
    const jar = this.jars.get(key);
    if (jar === undefined) return undefined;
    const now = this.now();
    const parts: string[] = [];
    for (const [name, c] of jar) {
      if (c.expires !== undefined && c.expires <= now) jar.delete(name);
      else parts.push(`${name}=${c.value}`);
    }
    return parts.length === 0 ? undefined : parts.join("; ");
  }

  /** Forgets every jar whose key starts with `prefix` (a forward closed or gone). */
  drop(prefix: string): void {
    for (const key of [...this.jars.keys()]) if (key.startsWith(prefix)) this.jars.delete(key);
  }
}

const page = (res: ServerResponse, status: number, text: string) => {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(`${text}\n`);
};

export interface ForwardProxyOptions {
  stateBase: string;
  secureCookie?: boolean;
  probe?: ProcessProbe;
  now?: () => number;
  /** How the program of a forward is reached; this machine's loopback by default. */
  connect?: ForwardConnector;
}

export interface ForwardProxy {
  /** A request to a forward; `mount` says how it came (its own host by default). */
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    mount?: ForwardMount,
  ): Promise<void>;
  /** A connection upgrade (WebSocket) to a forward's program, after the same checks as a request. */
  upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    id: string,
    mount?: ForwardMount,
  ): Promise<void>;
}

/** Where a forward's program is reached: an address of this machine's loopback, or a unix socket that leads to it. */
export type ForwardAddress = { host: string; port: number } | { socketPath: string };
export type ForwardConnector = (port: number) => Promise<ForwardAddress>;

/** IPv4 first, then IPv6: a program on `localhost` may listen on one of them only. */
export const loopbackConnector: ForwardConnector = (port) =>
  new Promise((resolve, reject) => {
    const attempt = (host: string, last: boolean) => {
      const probe = connect({ host, port });
      probe.once("connect", () => {
        probe.destroy();
        resolve({ host, port });
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (!last && error.code === "ECONNREFUSED") attempt("::1", true);
        else reject(error);
      });
    };
    attempt("127.0.0.1", false);
  });

const dial = (where: ForwardAddress): Duplex =>
  "socketPath" in where ? connect({ path: where.socketPath }) : connect(where);

type Admitted =
  | { ok: true; record: ForwardRecord; cookies: [string, string][] }
  | { ok: false; status: number; text: string; headers?: Record<string, string> };

const HOST_MOUNT: ForwardMount = { kind: "host" };

export function createForwardProxy(options: ForwardProxyOptions): ForwardProxy {
  const checked = new Map<string, number>();
  const now = options.now ?? Date.now;
  const loopback = options.connect ?? loopbackConnector;
  const jar = new ForwardCookieJar(now);
  /** The container a forward's program runs in, from the last check; none for one on this machine. */
  const inContainer = new Map<string, string>();
  const relays = new Map<string, { key: string; server: Server; path: string }>();
  const connectTo = async (id: string, port: number): Promise<ForwardAddress> => {
    const container = inContainer.get(id);
    if (container === undefined) return loopback(port);
    return { socketPath: await relayOf(id, container, port) };
  };
  /**
   * A unix socket of the node that leads into the container's port: one `docker exec` relay per connection, as the
   * sandbox's `reach` does, but on a socket in the state base that no sandbox opens rather than on a port of loopback.
   */
  const relayOf = async (id: string, container: string, port: number): Promise<string> => {
    const key = `${container}:${port}`;
    const kept = relays.get(id);
    if (kept?.key === key) return kept.path;
    kept?.server.close();
    const dir = join(options.stateBase, "run", "fwd");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let path = join(dir, `${id.slice(0, 16)}.sock`);
    // A unix socket's path is short (104 bytes on macOS): a deep state base keeps them in a private temp folder.
    if (path.length > 100)
      path = join(mkdtempSync(join(tmpdir(), "kf-")), `${id.slice(0, 8)}.sock`);
    rmSync(path, { force: true });
    const server = createNetServer((socket) => {
      const relay = spawn(
        "docker",
        ["exec", "-i", container, "node", "-e", RELAY_SCRIPT, String(port)],
        { env: dockerClientEnv(process.env), stdio: ["pipe", "pipe", "ignore"] },
      );
      relay.on("exit", () => socket.destroy());
      relay.on("error", () => socket.destroy());
      socket.on("error", () => relay.kill());
      socket.on("close", () => relay.stdin?.end());
      relay.stdin?.on("error", () => {});
      if (relay.stdin) socket.pipe(relay.stdin);
      relay.stdout?.pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
    chmodSync(path, 0o600);
    relays.set(id, { key, server, path });
    return path;
  };
  const dropRelay = (id: string) => {
    relays.get(id)?.server.close();
    relays.delete(id);
    inContainer.delete(id);
    jar.drop(`${id}:`);
  };

  /** The page a request comes from may be the forward's own only: a page under a path has the opaque origin `null`. */
  const fromOwnPage = (req: IncomingMessage, mount: ForwardMount): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (mount.kind === "path" && origin === "null") return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  /**
   * A request that loads a page under a path as a whole: a navigation, or one no browser marked (`curl`). Not a form
   * the forward's own sandboxed page posts (its origin is `null`, and a cookie of the path goes with no cross-site
   * post), nor the page's own requests and WebSocket.
   */
  const wholePage = (req: IncomingMessage): boolean => {
    const mode = req.headers["sec-fetch-mode"];
    if (mode === undefined) return (req.headers.upgrade ?? "") === "";
    if (mode !== "navigate" && mode !== "nested-navigate") return false;
    return !(req.method !== "GET" && req.method !== "HEAD" && req.headers.origin === "null");
  };

  /** The checks every request and upgrade of a forward passes, the login links included. */
  const admit = async (
    req: IncomingMessage,
    id: string,
    mount: ForwardMount,
  ): Promise<Admitted> => {
    const record = readForward(options.stateBase, id);
    if (record === undefined || record.status !== "open") {
      dropRelay(id);
      return { ok: false, status: 404, text: "There is no open port here." };
    }
    if (!fromOwnPage(req, mount)) {
      return { ok: false, status: 403, text: "A request from another page is not taken here." };
    }
    const url = new URL(req.url ?? "/", "http://forward");
    const loggingIn = mount.kind === "path" ? mount.part === "login" : url.pathname === LOGIN_PATH;
    if (loggingIn) {
      const once = url.searchParams.get("t");
      const shared = url.searchParams.get("s");
      const get = req.method === "GET" && (req.headers.upgrade ?? "") === "";
      const secret = !get
        ? undefined
        : once !== null
          ? await useLoginToken(options.stateBase, id, once, now())
          : shared !== null
            ? await useShareToken(options.stateBase, id, shared, now())
            : undefined;
      if (secret === undefined) {
        return {
          ok: false,
          status: 403,
          text: "This link was used, is too old or was taken back: open the port again from Kodel (Workspace → Ports → Open).",
        };
      }
      // Under a path the secret goes in the path (the sandboxed page sends no cookie of its own requests), and a cookie
      // of the browser that logged in proves, when the address is opened by hand, that it is that browser.
      const secure = options.secureCookie === true ? "; Secure" : "";
      return {
        ok: false,
        status: 302,
        text: "",
        headers:
          mount.kind === "path"
            ? {
                location: `${forwardPathPrefix(id, secret)}/`,
                "set-cookie": `${forwardCookieName(id)}=${secret}; Path=${FORWARD_PATH}/${id}/; HttpOnly; SameSite=Lax${secure}`,
                "referrer-policy": "no-referrer",
              }
            : {
                location: "/",
                "set-cookie": `${forwardCookieName(id)}=${secret}; Path=/; HttpOnly; SameSite=Lax${secure}`,
                "referrer-policy": "no-referrer",
              },
      };
    }
    const cookies = cookiesOf(req.headers.cookie);
    const secret =
      mount.kind === "path"
        ? mount.part === "content"
          ? mount.secret
          : undefined
        : cookies.find(([name]) => name === forwardCookieName(id))?.[1];
    if (!cookieAllowed(record, secret)) {
      return {
        ok: false,
        status: 401,
        text: "Open this port from Kodel: Workspace → Ports → Open.",
      };
    }
    // The secret in the path opens the requests of the page it serves (a sandboxed page sends no cookie of its own), but
    // it is no proof alone: an address copied to another browser carries it. A page loaded as a whole (typed, pasted, a
    // bookmark, a click from another site, a frame of another page) and a request no browser marks must come from a
    // browser that logged in to the forward: any of its logins, so a tab opened before the last one still reloads.
    if (mount.kind === "path" && mount.part === "content" && wholePage(req)) {
      const held = cookies.find(([name]) => name === forwardCookieName(id))?.[1];
      if (!cookieAllowed(record, held)) {
        return { ok: false, status: 302, text: "", headers: { location: `${FORWARD_PATH}/${id}` } };
      }
    }
    if (mount.kind === "path" && mount.part === "content" && mount.bare) {
      return {
        ok: false,
        status: 302,
        text: "",
        headers: { location: `${forwardPathPrefix(id, mount.secret)}/` },
      };
    }
    const last = checked.get(id);
    if (last === undefined || now() - last > CHECK_MS) {
      const target = forwardTarget(options.stateBase, record.workspace, record.port, options.probe);
      if (!target.ok) {
        checked.delete(id);
        dropRelay(id);
        await markForwardDead(options.stateBase, id, target.reason);
        return {
          ok: false,
          status: 502,
          text: `The program of this port is gone: ${target.reason}.`,
        };
      }
      if (target.container === undefined) inContainer.delete(id);
      else inContainer.set(id, target.container);
      checked.set(id, now());
    }
    return { ok: true, record, cookies };
  };

  /** The request's headers as the program gets them: none of kodel's credentials, its own cookies, its own Host. */
  const headersFor = (
    req: IncomingMessage,
    record: ForwardRecord,
    cookies: [string, string][],
    mount: ForwardMount,
  ): Record<string, string | string[]> => {
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    let kept: string | undefined;
    if (mount.kind === "path") {
      kept = mount.part === "content" ? jar.header(`${record.id}:${mount.secret}`) : undefined;
    } else if (mount.kind === "port") {
      const prefix = programCookiePrefix(record.id);
      const own = cookies
        .filter(([name]) => name.startsWith(prefix) && name.length > prefix.length)
        .map(([n, v]) => `${n.slice(prefix.length)}=${v}`);
      kept = own.length === 0 ? undefined : own.join("; ");
    } else {
      const own = cookies.filter(([name]) => !isKodelCookie(name)).map(([n, v]) => `${n}=${v}`);
      kept = own.length === 0 ? undefined : own.join("; ");
    }
    if (kept !== undefined) headers.cookie = kept;
    headers.host = `localhost:${record.port}`;
    return headers;
  };

  /** A `Location` of the program, made to stay inside the forward's path. */
  const pathLocation = (value: string, prefix: string, port: number): string => {
    if (value.startsWith("/") && !value.startsWith("//")) return `${prefix}${value}`;
    try {
      const url = new URL(value);
      if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
        if (url.port === String(port)) return `${prefix}${url.pathname}${url.search}${url.hash}`;
      }
    } catch {
      // a relative location: the browser resolves it inside the path
    }
    return value;
  };

  /** The program's answer as the browser gets it: by how the forward was reached. */
  const answerHeaders = (
    from: IncomingHttpHeaders,
    record: ForwardRecord,
    mount: ForwardMount,
  ): Record<string, string | string[]> => {
    const out: Record<string, string | string[]> = {};
    const csp: string[] = [];
    for (const [key, value] of Object.entries(from)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (DROPPED_ANSWER.has(lower)) continue;
      const values = Array.isArray(value) ? value : [value];
      if (lower === "set-cookie") {
        if (mount.kind === "path") {
          if (mount.part === "content") jar.take(`${record.id}:${mount.secret}`, values);
        } else if (mount.kind === "port") {
          out[key] = prefixedProgramCookies(values, programCookiePrefix(record.id));
        } else {
          out[key] = programCookies(values);
        }
        continue;
      }
      if (mount.kind === "path") {
        if (lower === "content-security-policy") {
          csp.push(...values);
          continue;
        }
        if (lower === "referrer-policy" || lower === "x-content-type-options") continue;
        if (lower === "location" && mount.part === "content") {
          out[key] = pathLocation(
            String(values[0]),
            forwardPathPrefix(record.id, mount.secret),
            record.port,
          );
          continue;
        }
      }
      out[key] = value;
    }
    if (mount.kind === "path") {
      // The program's own policies stay; ours makes the page sandboxed whatever they say (policies only add limits).
      out["content-security-policy"] = [PATH_SANDBOX, ...csp];
      out["x-content-type-options"] = "nosniff";
      // The secret is in the path: no page it links to learns it.
      out["referrer-policy"] = "no-referrer";
    }
    return out;
  };

  const targetPath = (req: IncomingMessage, mount: ForwardMount) =>
    mount.kind === "path" && mount.part === "content" ? mount.rest : (req.url ?? "/");

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    mount: ForwardMount = HOST_MOUNT,
  ) => {
    const admitted = await admit(req, id, mount);
    if (!admitted.ok) {
      if (admitted.headers !== undefined) {
        res.writeHead(admitted.status, { ...admitted.headers, "cache-control": "no-store" });
        res.end();
      } else page(res, admitted.status, admitted.text);
      return;
    }
    const { record, cookies } = admitted;
    if ((req.headers.upgrade ?? "") !== "") {
      page(res, 400, "An upgrade is answered on its own connection.");
      return;
    }
    let where: ForwardAddress;
    try {
      where = await connectTo(id, record.port);
    } catch {
      checked.delete(id);
      page(res, 502, "The program of this port does not answer.");
      return;
    }
    await new Promise<void>((resolve) => {
      const upstream = httpRequest(
        {
          ...where,
          agent: false,
          method: req.method,
          path: targetPath(req, mount),
          headers: headersFor(req, record, cookies, mount),
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answerHeaders(answer.headers, record, mount));
          answer.pipe(res);
          answer.once("end", resolve);
          answer.once("error", () => {
            res.destroy();
            resolve();
          });
        },
      );
      upstream.once("error", () => {
        checked.delete(id);
        if (!res.headersSent) page(res, 502, "The program of this port does not answer.");
        else res.destroy();
        resolve();
      });
      req.pipe(upstream);
    });
  };

  const upgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    id: string,
    mount: ForwardMount = HOST_MOUNT,
  ) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status: number, text: string) => {
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
      );
    };
    const admitted = await admit(req, id, mount);
    if (!admitted.ok) {
      refuse(admitted.status === 302 ? 403 : admitted.status, admitted.text || "Not here.");
      return;
    }
    const { record, cookies } = admitted;
    let upstream: Duplex;
    try {
      upstream = dial(await connectTo(id, record.port));
    } catch {
      checked.delete(id);
      refuse(502, "The program of this port does not answer.");
      return;
    }
    const headers = headersFor(req, record, cookies, mount);
    headers.connection = "Upgrade";
    headers.upgrade = String(req.headers.upgrade);
    const lines = [`${req.method ?? "GET"} ${targetPath(req, mount)} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      for (const one of Array.isArray(value) ? value : [value]) {
        if (/[\r\n]/.test(one)) continue;
        lines.push(`${key}: ${one}`);
      }
    }
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };

  return { handle, upgrade };
}
