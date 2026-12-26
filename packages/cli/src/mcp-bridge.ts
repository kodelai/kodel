/**
 * The worker's MCP server, served by the session's holder outside the agent's sandbox (TASK-M4CA).
 *
 * Before, the engine started `kodel mcp --role worker` itself, so the server ran with the engine's rights: under a
 * sandbox it would have needed the run's records writable from inside, where the agent could forge them. Now the
 * holder starts the same server (stdio) as its own child, outside the sandbox, and the engine reaches it over
 * Streamable HTTP at a loopback port with a token made for this session. The token reaches the engine in its
 * environment (never its argv): an agent that reads it gets exactly the tools it already has, and no other session,
 * no manager tool and no decision.
 *
 * Messages are passed on as they are, both ways. Each `initialize` opens a pair of its own (an HTTP session and a
 * server process); a client that connects again gets a fresh server, and the old pair is closed.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  FILE_OUT_METHOD,
  KODEL_NOTIFICATION_PREFIX,
  SCREEN_IN_METHOD,
  SCREEN_OUT_METHOD,
} from "@kodel-ai/pipeline-core";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** The variable the engine finds the token in. */
export const MCP_TOKEN_ENV = "KODEL_MCP_TOKEN";
export const BRIDGE_PATH = "/mcp";
/** A request is a JSON-RPC message or a batch: kilobytes, never megabytes. */
const MAX_BODY = 4 * 1024 * 1024;
/** A client that keeps connecting again holds at most this many servers. */
const MAX_PAIRS = 4;

export interface BridgeStart {
  /** The server: `kodel … mcp --role worker …`, as the launcher built it. */
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  /** The host address to listen on (the sandbox's `endpoint`). */
  listen: string;
  /** The host name the engine uses in the URL. */
  connect: string;
  /** What the server's screens send (`SCREEN_OUT_METHOD`): taken out of what the engine sees, given to the holder. */
  onScreen?: (params: unknown) => void;
  /** Another server carries the screens now: the holder tells it what the windows watch. */
  onScreenServer?: () => void;
  /** A file a plugin of the server shows the person (`FILE_OUT_METHOD`): taken out of what the engine sees. */
  onFile?: (params: unknown) => void;
}

export interface McpBridge {
  url: string;
  token: string;
  /** A window's message to the screens of the server (`SCREEN_IN_METHOD`), from the holder: to every server it runs. */
  screenSend(params: unknown): void;
  close(): Promise<void>;
}

interface Pair {
  http: StreamableHTTPServerTransport;
  server: StdioClientTransport;
}

/**
 * How long the server is given to end on its own once told to (SIGTERM): it stops the plugins' sidecars, each with
 * its hooks' deadlines (`onStepEnd`, then `onStop`), and cleans their folders. The SDK's own close then follows.
 */
const SERVER_STOP_MS = 25_000;

async function stopServer(pid: number | null): Promise<void> {
  if (pid === null) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const until = Date.now() + SERVER_STOP_MS;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

const isKodelNotification = (message: JSONRPCMessage): boolean => {
  const method = (message as { method?: unknown }).method;
  return typeof method === "string" && method.startsWith(KODEL_NOTIFICATION_PREFIX);
};

const sameToken = (given: string | undefined, token: string): boolean => {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

const refuse = (res: ServerResponse, status: number, message: string): void => {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
};

const readBody = (req: IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("not JSON"));
      }
    });
    req.on("error", reject);
  });

export async function startMcpBridge(input: BridgeStart): Promise<McpBridge> {
  const [command, ...args] = input.argv;
  if (command === undefined) throw new Error("the worker's MCP server has no command");
  const token = randomBytes(32).toString("base64url");
  const pairs = new Map<string, Pair>();
  let closed = false;
  let port = 0;

  /** The server that carries the screens: the oldest pair that is open (a map keeps the order things went in). */
  const screenServer = (): StdioClientTransport | undefined => pairs.values().next().value?.server;
  let carrier: StdioClientTransport | undefined;
  /** Tells the holder when the server that carries the screens changed. */
  const carried = () => {
    const now = screenServer();
    if (now === carrier) return;
    carrier = now;
    if (now === undefined) return;
    try {
      input.onScreenServer?.();
    } catch {
      // The holder's own fault.
    }
  };

  const close = async (id: string): Promise<void> => {
    const pair = pairs.get(id);
    if (pair === undefined) return;
    pairs.delete(id);
    carried();
    await stopServer(pair.server.pid);
    await Promise.allSettled([pair.http.close(), pair.server.close()]);
  };

  const open = async (): Promise<Pair> => {
    const server = new StdioClientTransport({
      command,
      args,
      env: input.env,
      cwd: input.cwd,
      stderr: "ignore",
    });
    const http = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    // The screens' notifications go between the server and the holder only: the engine never sees one, and one the
    // engine sends (with the token, a process of the agent can) is dropped, so no agent speaks for a person's window.
    http.onmessage = (message: JSONRPCMessage) => {
      if (isKodelNotification(message)) return;
      server.send(message).catch(() => {});
    };
    server.onmessage = (message: JSONRPCMessage) => {
      if (isKodelNotification(message)) {
        // One server carries the screens: the oldest that runs. Another (an agent may open one with the token) would
        // put a browser of its own behind the person's window, hear their keys and plant a sign-in.
        if (
          (message as { method: string }).method === SCREEN_OUT_METHOD &&
          screenServer() === server
        ) {
          try {
            input.onScreen?.((message as { params?: unknown }).params);
          } catch {
            // The holder's own fault.
          }
        }
        if ((message as { method: string }).method === FILE_OUT_METHOD) {
          try {
            input.onFile?.((message as { params?: unknown }).params);
          } catch {
            // The holder's own fault.
          }
        }
        return;
      }
      http.send(message).catch(() => {});
    };
    const end = () => {
      const id = http.sessionId;
      if (id !== undefined) void close(id);
    };
    http.onclose = end;
    server.onclose = end;
    await server.start();
    await http.start();
    return { http, server };
  };

  const hosts = (): Set<string> =>
    new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `${input.listen}:${port}`,
      `${input.connect}:${port}`,
    ]);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closed) return refuse(res, 503, "the session is over");
    const url = new URL(req.url ?? "/", "http://bridge");
    if (url.pathname !== BRIDGE_PATH) return refuse(res, 404, "not found");
    // A page in a browser of this machine must not reach it (DNS rebinding): only the names it is served by.
    if (!hosts().has(req.headers.host ?? "")) return refuse(res, 403, "unknown host");
    if (req.headers.origin !== undefined)
      return refuse(res, 403, "requests from pages are refused");
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!sameToken(bearer, token)) return refuse(res, 401, "a token is required");
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readBody(req);
      } catch (error) {
        return refuse(res, 400, (error as Error).message);
      }
    }
    const sessionId = req.headers["mcp-session-id"];
    const id = Array.isArray(sessionId) ? sessionId[0] : sessionId;
    if (id !== undefined) {
      const pair = pairs.get(id);
      if (pair === undefined) return refuse(res, 404, "the session is not known");
      await pair.http.handleRequest(req, res, body);
      return;
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) return refuse(res, 400, "no session");
    let pair: Pair;
    try {
      pair = await open();
    } catch (error) {
      return refuse(res, 500, `the server did not start: ${(error as Error).message}`);
    }
    await pair.http.handleRequest(req, res, body);
    const opened = pair.http.sessionId;
    if (opened === undefined) {
      await Promise.allSettled([pair.http.close(), pair.server.close()]);
      return;
    }
    pairs.set(opened, pair);
    while (pairs.size > MAX_PAIRS) {
      const oldest = pairs.keys().next().value;
      if (oldest === undefined) break;
      await close(oldest);
    }
    carried();
  };

  const httpServer: Server = createServer((req, res) => {
    handle(req, res).catch(() => refuse(res, 500, "the bridge failed"));
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, input.listen, () => resolve());
  });
  port = (httpServer.address() as AddressInfo).port;
  const host = input.connect.includes(":") ? `[${input.connect}]` : input.connect;
  return {
    url: `http://${host}:${port}${BRIDGE_PATH}`,
    token,
    screenSend(params) {
      screenServer()
        ?.send({ jsonrpc: "2.0", method: SCREEN_IN_METHOD, params } as JSONRPCMessage)
        .catch(() => {});
    },
    async close() {
      closed = true;
      await Promise.allSettled([...pairs.keys()].map(close));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      httpServer.closeAllConnections?.();
    },
  };
}
