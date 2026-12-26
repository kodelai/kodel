/**
 * How a forwarded port is reached from a browser (TASK-TH8Q, `docs/workspaces.md`, "Ports"): the address a person's
 * browser logs in to a forward at, by who asks and by the node's `forwards:` settings. One adapter per way, behind
 * one proxy (`forwards.ts`):
 *
 * - `host`: `ws-<id>.localhost:<port of the node>`, for a browser on the node's machine;
 * - `tunnel`: the same host behind the desktop app's own tunnel, for its client;
 * - `path`: `<address of the node>/fwd/<id>/…`, a sandboxed preview for a browser on another device;
 * - `ports`: `<host of the node>:<port of the pool>`, a full origin of its own for a browser on another device.
 *
 * A host made from a template (`{id}.fwd.example.com`) is the `host` way with another name: it is left for later.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { readRegistry } from "@kodel-ai/local";
import {
  type ForwardRemoteMode,
  type ForwardSettings,
  forwardRemoteOf,
  parseForwardPorts,
} from "@kodel-ai/pipeline-core/node";
import { FORWARD_PATH, type ForwardProxy, forwardOrigin, LOGIN_PATH } from "./forwards";
import { ForwardRefusal } from "./forwards-api";

/** Who asks for a forward's address: a browser of the node's machine, the desktop's client, or another browser. */
export type ForwardCaller = "here" | "client" | "browser";
export type ForwardVia = "host" | "tunnel" | "path" | "ports";

export interface ForwardPlace {
  url: string;
  via: ForwardVia;
  /** It opens in the browser that asked as it is; else only through the desktop's tunnel. */
  local: boolean;
}

/** A token of a forward to log in with: a one-time link's (`t`) or a share's (`s`). */
export interface ForwardToken {
  kind: "login" | "share";
  value: string;
}

/**
 * Where a forward opens for a caller: decided first (a refusal, or a port of the pool taken), so that nothing is made
 * for a place that is not there; then the address with a token.
 */
export type ForwardPlacer = (id: string) => Promise<(token: ForwardToken) => ForwardPlace>;

/**
 * Where a link for anyone opens: the way of other devices, whoever shares it (a link of the node's machine or of the
 * desktop's tunnel opens for nobody else); the caller's own place only when the node opens no port from afar.
 */
export function sharePlacer(afar: ForwardPlacer, own: ForwardPlacer): ForwardPlacer {
  return async (id) => {
    try {
      return await afar(id);
    } catch (error) {
      if (error instanceof ForwardRefusal && error.why === "not_here") return own(id);
      throw error;
    }
  };
}

const query = (token: ForwardToken) =>
  `?${token.kind === "login" ? "t" : "s"}=${encodeURIComponent(token.value)}`;

/** The ports of the pool and the forward each is given to, the one idle longest given first. */
export class ForwardPortPool {
  private readonly slots = new Map<number, { id?: string; used: number }>();

  /** The ports the pool has now: a port taken away forgets its forward. */
  setPorts(ports: readonly number[]): void {
    const keep = new Set(ports);
    for (const port of [...this.slots.keys()]) if (!keep.has(port)) this.slots.delete(port);
    for (const port of ports) if (!this.slots.has(port)) this.slots.set(port, { used: 0 });
  }

  ports(): number[] {
    return [...this.slots.keys()].sort((a, b) => a - b);
  }

  /** The port of a forward: the one it has, else a free one; `undefined` when every port is given to an open forward. */
  assign(id: string, isOpen: (id: string) => boolean, now: number): number | undefined {
    for (const [port, slot] of this.slots) {
      if (slot.id === id) {
        slot.used = now;
        return port;
      }
    }
    let best: number | undefined;
    let bestUsed = Number.POSITIVE_INFINITY;
    for (const [port, slot] of this.slots) {
      if (slot.id !== undefined && isOpen(slot.id)) continue;
      if (slot.used < bestUsed || (slot.used === bestUsed && port < (best ?? port + 1))) {
        best = port;
        bestUsed = slot.used;
      }
    }
    if (best === undefined) return undefined;
    this.slots.set(best, { id, used: now });
    return best;
  }

  /** The forward a port of the pool is given to, if any. */
  forwardAt(port: number): string | undefined {
    return this.slots.get(port)?.id;
  }
}

export interface ForwardExposureOptions {
  base: string;
  /** The node's address as a browser of another device reaches it (`--url`, else the first it listens at). */
  nodeAddress(): string | undefined;
  /** The node's address on its own machine (`http://127.0.0.1:<port>`), for `host`. */
  localAddress(): string | undefined;
  /** Where the listeners of the pool listen: the node's own `--host`. */
  listenHost: string;
  proxy: ForwardProxy;
  /** Whether a forward is still open; a port given to one that is not is free again. */
  isOpen(id: string): boolean;
  /** The node's `forwards:` settings; the registry's by default. */
  settings?(): Promise<ForwardSettings | undefined>;
  now?(): number;
  /** How often the listeners follow the settings on their own (they also do at each use). */
  refreshMs?: number;
}

export interface ForwardExposure {
  placer(caller: ForwardCaller): ForwardPlacer;
  /** The mode in effect now (cached for a moment). */
  mode(): Promise<ForwardRemoteMode>;
  /** The listeners of the pool, opened and closed to follow the settings; the ports that could not be opened, why. */
  refresh(): Promise<{ listening: number[]; failed: { port: number; reason: string }[] }>;
  close(): Promise<void>;
}

const NOT_HERE =
  "This port opens on the node's machine or in the desktop app. To open it from this browser, turn on Settings → Ports.";

export function createForwardExposure(options: ForwardExposureOptions): ForwardExposure {
  const now = options.now ?? Date.now;
  const pool = new ForwardPortPool();
  const listeners = new Map<number, Server>();
  const failed = new Map<number, string>();
  const readSettings =
    options.settings ??
    (async () => {
      try {
        return (await readRegistry(options.base)).forwards;
      } catch {
        // A registry that cannot be read opens nothing from afar.
        return { remote: "off" as const };
      }
    });
  let cached: { at: number; settings: ForwardSettings | undefined } | undefined;
  const settings = async () => {
    if (cached === undefined || now() - cached.at > 2_000) {
      cached = { at: now(), settings: await readSettings() };
    }
    return cached.settings;
  };

  const onRequest = (port: number) => (req: IncomingMessage, res: ServerResponse) => {
    const id = pool.forwardAt(port);
    if (id === undefined) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("No port is forwarded here.\n");
      return;
    }
    void options.proxy.handle(req, res, id, { kind: "port" }).catch(() => res.destroy());
  };
  const onUpgrade = (port: number) => (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const id = pool.forwardAt(port);
    if (id === undefined) {
      socket.destroy();
      return;
    }
    void options.proxy
      .upgrade(req, socket, head, id, { kind: "port" })
      .catch(() => socket.destroy());
  };

  const open = (port: number): Promise<void> =>
    new Promise((resolve) => {
      const server = createServer(onRequest(port));
      server.on("upgrade", onUpgrade(port));
      server.on("clientError", (_e, socket) => socket.destroy());
      server.once("error", (error: NodeJS.ErrnoException) => {
        failed.set(
          port,
          error.code === "EADDRINUSE" ? "another program holds it" : (error.code ?? error.message),
        );
        resolve();
      });
      server.listen(port, options.listenHost, () => {
        failed.delete(port);
        listeners.set(port, server);
        resolve();
      });
    });

  let refreshing: Promise<void> | undefined;
  const refresh = async () => {
    const run = async () => {
      const set = await settings();
      const named =
        forwardRemoteOf(set) === "ports" && set?.ports !== undefined
          ? parseForwardPorts(set.ports)
          : undefined;
      const wanted = new Set<number>(named === undefined || typeof named === "string" ? [] : named);
      for (const [port, server] of [...listeners]) {
        if (!wanted.has(port)) {
          listeners.delete(port);
          server.close();
          server.closeAllConnections?.();
        }
      }
      for (const port of [...failed.keys()]) if (!wanted.has(port)) failed.delete(port);
      for (const port of wanted) if (!listeners.has(port)) await open(port);
      pool.setPorts([...listeners.keys()]);
    };
    refreshing ??= run().finally(() => {
      refreshing = undefined;
    });
    await refreshing;
    return {
      listening: pool.ports(),
      failed: [...failed].map(([port, reason]) => ({ port, reason })),
    };
  };
  const timer = setInterval(
    () => void refresh().catch(() => undefined),
    options.refreshMs ?? 5_000,
  );
  timer.unref?.();
  void refresh().catch(() => undefined);

  const hostPlace = (id: string, token: ForwardToken): ForwardPlace | undefined => {
    const local = options.localAddress();
    if (local === undefined || new URL(local).protocol !== "http:") return undefined;
    return {
      url: `${forwardOrigin(local, id)}${LOGIN_PATH}${query(token)}`,
      via: "host",
      local: true,
    };
  };

  const placer =
    (caller: ForwardCaller): ForwardPlacer =>
    async (id) => {
      if (caller === "here") {
        // Never the program's own port, even on this machine: the browser would send it the cookies of the node's own
        // host (`localhost` is one site whatever the port), the device's credential among them. Its host goes through
        // the proxy, which drops them.
        return (token) => {
          const at = hostPlace(id, token);
          if (at === undefined) throw new ForwardRefusal("not_here", NOT_HERE);
          return at;
        };
      }
      if (caller === "client") {
        // The desktop's tunnel carries the host's bytes: only the path and the token count.
        return (token) => ({
          url: `http://ws-${id}.localhost${LOGIN_PATH}${query(token)}`,
          via: "tunnel",
          local: false,
        });
      }
      const mode = forwardRemoteOf(await settings());
      const address = options.nodeAddress();
      if (mode === "off" || address === undefined) throw new ForwardRefusal("not_here", NOT_HERE);
      if (mode === "path") {
        return (token) => ({
          url: `${new URL(address).origin}${FORWARD_PATH}/${id}/login${query(token)}`,
          via: "path",
          local: true,
        });
      }
      await refresh();
      const port = pool.assign(id, options.isOpen, now());
      if (port === undefined) {
        throw new ForwardRefusal(
          "no_free_port",
          pool.ports().length === 0
            ? "No port of the range opens on this node: check Settings → Ports → Port range."
            : "Every port of the range is in use: close a forwarded port, or widen Settings → Ports → Port range.",
        );
      }
      return (token) => {
        const url = new URL(address);
        url.port = String(port);
        url.pathname = LOGIN_PATH;
        url.search = query(token);
        url.hash = "";
        return { url: url.toString(), via: "ports", local: true };
      };
    };

  return {
    placer,
    mode: async () => forwardRemoteOf(await settings()),
    refresh,
    close: async () => {
      clearInterval(timer);
      await refreshing?.catch(() => undefined);
      for (const server of listeners.values()) {
        server.close();
        server.closeAllConnections?.();
      }
      listeners.clear();
      pool.setPorts([]);
    },
  };
}
