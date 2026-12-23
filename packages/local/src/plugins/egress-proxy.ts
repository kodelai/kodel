/**
 * The egress proxy of a plugin's sidecar (docs/plans/browser_design.md, E; docs/plugins.md, "A sidecar"): the one way
 * out of what the sidecar starts (a browser), an HTTP proxy that takes `CONNECT host:port` (https, WebSocket) and plain
 * requests by an absolute URL (http), and lets a connection through only to a host its rules allow.
 *
 * - A host name is checked against the rules before anything is resolved, and its addresses after: a public name that
 *   resolves to an internal address (the node's network, the cloud's metadata) is refused, so a page cannot reach what
 *   the node reaches by renaming it (DNS rebinding). An address given as the host is judged as itself.
 * - The area's own loopback (the workspace's dev server) is always reached, through the proxy or not: a browser with a
 *   proxy sends it there too. Any other internal address is refused.
 * - Every refusal is told (`onRefused`) with the host and port only: the journal of calls keeps it, never a path.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, isIP, connect as netConnect, type Socket } from "node:net";
import { isInternalHost } from "@kodel-ai/pipeline-core/plugins";

/** Which hosts a sidecar may reach: every public host (`*`), or only these (a name, or `*.domain`). */
export type EgressRules = "*" | readonly string[];

export interface EgressProxyOptions {
  rules: EgressRules;
  /**
   * Whether the loopback is the area's own (`none`, `disk`: the browser and the proxy share it). In docker it is not:
   * the proxy runs on the node, and a loopback asked of it would be the node's.
   */
  loopback?: boolean;
  /** Where it listens: the loopback in `none` and `disk`, the host's address a container reaches in `docker`. */
  listen?: string;
  /** A refusal, for the journal: the host and port asked for and why. */
  onRefused?: (r: { host: string; port: number; reason: string }) => void;
  /** For tests: the resolver. */
  lookup?: (host: string) => Promise<{ address: string }[]>;
}

export interface EgressProxy {
  /** `http://<listen>:<port>`, for `HTTP_PROXY`, `HTTPS_PROXY` and a browser's proxy. */
  url: string;
  port: number;
  close(): Promise<void>;
}

/** The loopback, as a name or an address: the area's own. */
function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const NAME = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*$/;

/** Whether a host name fits the rules (a name, or `*.domain` for its subdomains). Addresses are never named. */
export function egressAllows(rules: EgressRules, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (rules === "*") return true;
  return rules.some((rule) => {
    const r = rule.toLowerCase();
    if (r.startsWith("*.")) return h.endsWith(r.slice(1)) && h.length > r.length - 1;
    return h === r;
  });
}

/** The rules of a plugin's option (`allowed_hosts`: names separated by commas or spaces); every host when none. */
export function egressRulesOf(option: unknown): EgressRules {
  if (typeof option !== "string" || option.trim() === "") return "*";
  const hosts = option
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "" && (NAME.test(h.replace(/^\*\./, "")) || h === "*"));
  if (hosts.includes("*")) return "*";
  return hosts;
}

/** The host and port of a `CONNECT` target or an absolute URL; `undefined` for anything else. */
function targetOf(req: IncomingMessage): { host: string; port: number } | undefined {
  if (req.method === "CONNECT") {
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(req.url ?? "");
    if (!m) return undefined;
    const port = Number(m[2]);
    return port > 0 && port < 65536 ? { host: (m[1] as string).toLowerCase(), port } : undefined;
  }
  try {
    const u = new URL(req.url ?? "");
    if (u.protocol !== "http:") return undefined;
    return { host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ""), port: Number(u.port || 80) };
  } catch {
    return undefined;
  }
}

export async function startEgressProxy(o: EgressProxyOptions): Promise<EgressProxy> {
  const lookup = o.lookup ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  const sockets = new Set<Socket>();

  /** The address to connect to, or why not: the rules first, then what the name resolves to. */
  const resolve = async (
    host: string,
    port: number,
  ): Promise<{ address: string } | { refused: string }> => {
    // The area's own loopback (the workspace's dev server) is always its own: a browser sends it here too.
    if (isLoopback(host)) {
      return o.loopback === false
        ? { refused: "the loopback of the node, not of the area" }
        : { address: host === "localhost" ? "127.0.0.1" : host };
    }
    if (isIP(host) !== 0) {
      return isInternalHost(host)
        ? { refused: "an internal address" }
        : o.rules === "*"
          ? { address: host }
          : { refused: "an address, not a name the rules allow" };
    }
    if (!NAME.test(host)) return { refused: "not a host name" };
    if (isInternalHost(host)) return { refused: "an internal name" };
    if (!egressAllows(o.rules, host)) return { refused: "not among the hosts the person allows" };
    let addresses: { address: string }[];
    try {
      addresses = await lookup(host);
    } catch {
      return { refused: "its name does not resolve" };
    }
    if (addresses.length === 0) return { refused: "its name does not resolve" };
    if (addresses.some((a) => isInternalHost(a.address))) {
      return { refused: "its name resolves to an internal address" };
    }
    return { address: (addresses[0] as { address: string }).address };
  };

  const refuse = (target: { host: string; port: number } | undefined, reason: string) => {
    try {
      o.onRefused?.({ host: target?.host ?? "", port: target?.port ?? 0, reason });
    } catch {
      // the journal's own fault
    }
  };

  const server: Server = createServer((req, res) => {
    const target = targetOf(req);
    if (target === undefined) {
      res.writeHead(400).end();
      return;
    }
    void resolve(target.host, target.port).then((r) => {
      if ("refused" in r) {
        refuse(target, r.refused);
        res
          .writeHead(403, { "content-type": "text/plain" })
          .end(`kodel: ${target.host} is refused: ${r.refused}\n`);
        return;
      }
      const url = new URL(req.url ?? "");
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const out = httpRequest(
        {
          host: r.address,
          port: target.port,
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers: { ...headers, host: url.host },
        },
        (upstream) => {
          res.writeHead(upstream.statusCode ?? 502, upstream.headers);
          upstream.pipe(res);
        },
      );
      out.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(out);
    });
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const target = targetOf(req);
    if (target === undefined) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    void resolve(target.host, target.port).then((r) => {
      if ("refused" in r) {
        refuse(target, r.refused);
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = netConnect({ host: r.address, port: target.port });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => client.destroy());
      upstream.on("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      client.on("close", () => upstream.destroy());
    });
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  const listen = o.listen ?? "127.0.0.1";
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, listen, () => done());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${listen.includes(":") ? `[${listen}]` : listen}:${port}`,
    port,
    close: () =>
      new Promise<void>((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
  };
}

/** Where the sidecars' refusals of this process are journaled (the journal of calls of the session's server). */
let journal:
  | ((r: { plugin: string; host: string; port: number; reason: string }) => void)
  | undefined;

export function setEgressJournal(
  fn: (r: { plugin: string; host: string; port: number; reason: string }) => void,
): void {
  journal = fn;
}

/** The journal's line of a refusal of a plugin's sidecar, if one is set. */
export function journalEgress(
  plugin: string,
  r: { host: string; port: number; reason: string },
): void {
  journal?.({ plugin, ...r });
}
