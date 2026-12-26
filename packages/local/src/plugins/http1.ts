/**
 * One HTTP/1.1 exchange over a socket the node opened itself (part 3 of the plugin api): the plugin's request goes to the
 * address the node checked, on a connection no client library opens or resolves again. A request is written whole
 * with `Connection: close`; the answer is read as its framing says (`Content-Length`, `chunked`, or until the
 * connection closes) and handed on as a stream, its interim answers (1xx) skipped.
 */
import type { Socket } from "node:net";
import { PassThrough, type Readable } from "node:stream";

export interface Http1Response {
  status: number;
  statusText: string;
  /** Name, value, name, value…: as they came. */
  rawHeaders: string[];
  headers: Record<string, string>;
  body: Readable;
}

const HEAD_LIMIT = 64 * 1024;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Write a request and read the head of its answer. */
export function exchange(
  socket: Socket,
  request: { method: string; path: string; headers: [string, string][]; body?: Buffer },
): Promise<Http1Response> {
  // The method and the names come from the plugin's process, which may write any line: only a token passes.
  if (!TOKEN.test(request.method)) {
    return Promise.reject(
      new Error(`${JSON.stringify(request.method.slice(0, 40))} is not a method`),
    );
  }
  if (/[\s\0]/.test(request.path))
    return Promise.reject(new Error("the path holds a space or a line break"));
  const lines = [`${request.method} ${request.path} HTTP/1.1`];
  for (const [k, v] of request.headers) {
    if (!TOKEN.test(k))
      return Promise.reject(new Error(`${JSON.stringify(k.slice(0, 40))} is not a header name`));
    if (/[\r\n\0]/.test(v)) {
      return Promise.reject(new Error(`the header ${JSON.stringify(k)} holds a line break`));
    }
    lines.push(`${k}: ${v}`);
  }
  lines.push("Connection: close", "", "");
  socket.write(lines.join("\r\n"));
  if (request.body !== undefined && request.body.length > 0) socket.write(request.body);
  const noBody = request.method === "HEAD";
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const fail = (e: Error) => {
      cleanup();
      reject(e);
    };
    const onEnd = () => fail(new Error("the server closed the connection before it answered"));
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffered.length > HEAD_LIMIT) fail(new Error("the head of the answer is too long"));
          return;
        }
        const head = buffered.subarray(0, end).toString("latin1");
        buffered = buffered.subarray(end + 4);
        const [statusLine = "", ...headerLines] = head.split("\r\n");
        const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
        if (!m) {
          fail(new Error(`not an HTTP answer: ${JSON.stringify(statusLine.slice(0, 80))}`));
          return;
        }
        const status = Number(m[1]);
        if (status >= 100 && status < 200 && status !== 101) continue; // an interim answer
        const rawHeaders: string[] = [];
        const headers: Record<string, string> = {};
        for (const line of headerLines) {
          const at = line.indexOf(":");
          if (at <= 0) continue;
          const name = line.slice(0, at).trim();
          const value = line.slice(at + 1).trim();
          rawHeaders.push(name, value);
          const key = name.toLowerCase();
          headers[key] = headers[key] === undefined ? value : `${headers[key]}, ${value}`;
        }
        cleanup();
        const body = new PassThrough();
        const framing =
          noBody || status === 204 || status === 304
            ? { kind: "none" as const }
            : /\bchunked\b/i.test(headers["transfer-encoding"] ?? "")
              ? { kind: "chunked" as const }
              : headers["content-length"] !== undefined
                ? {
                    kind: "length" as const,
                    left: /^\d{1,15}$/.test(headers["content-length"].trim())
                      ? Number(headers["content-length"].trim())
                      : Number.NaN,
                  }
                : { kind: "close" as const };
        pump(socket, buffered, framing, body);
        resolve({ status, statusText: m[2] ?? "", rawHeaders, headers, body });
        return;
      }
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", fail);
      socket.off("end", onEnd);
    };
    socket.on("data", onData);
    socket.once("error", fail);
    socket.once("end", onEnd);
  });
}

type Framing =
  | { kind: "none" }
  | { kind: "close" }
  | { kind: "length"; left: number }
  | { kind: "chunked" };

/** Move the body from the socket to `out`, by its framing. */
function pump(socket: Socket, first: Buffer, framing: Framing, out: PassThrough): void {
  const finish = () => {
    socket.removeAllListeners("data");
    out.end();
    socket.destroy();
  };
  const fail = (e: Error) => {
    socket.removeAllListeners("data");
    out.destroy(e);
    socket.destroy();
  };
  socket.once("error", fail);
  // A body nobody reads to its end (a redirect's) must not take the node down with its error, and a body its reader
  // dropped closes its connection.
  out.on("error", () => {});
  out.once("close", () => socket.destroy());
  if (framing.kind === "none") {
    finish();
    return;
  }
  if (framing.kind === "length") {
    if (!Number.isFinite(framing.left) || framing.left < 0) {
      fail(new Error("the answer has a Content-Length that is not a number"));
      return;
    }
    let left = framing.left;
    const take = (chunk: Buffer) => {
      const part = chunk.subarray(0, left);
      left -= part.length;
      if (part.length > 0) out.write(part);
      if (left === 0) finish();
    };
    if (left === 0) {
      finish();
      return;
    }
    if (first.length > 0) take(first);
    if (left > 0) {
      socket.on("data", take);
      socket.once("end", () =>
        left > 0 ? fail(new Error("the server closed the connection inside the body")) : finish(),
      );
    }
    return;
  }
  if (framing.kind === "close") {
    if (first.length > 0) out.write(first);
    socket.on("data", (chunk: Buffer) => out.write(chunk));
    socket.once("end", finish);
    return;
  }
  // chunked: size line, data, CRLF; a size of 0 ends it (trailers are read and dropped)
  let buf = first;
  let state: "size" | "data" | "crlf" | "done" = "size";
  let left = 0;
  const step = () => {
    for (;;) {
      if (state === "done") return;
      if (state === "size") {
        const eol = buf.indexOf("\r\n");
        if (eol < 0) {
          if (buf.length > 1024) fail(new Error("a chunk size line is too long"));
          return;
        }
        const digits = (buf.subarray(0, eol).toString("latin1").split(";")[0] ?? "").trim();
        const size = /^[0-9A-Fa-f]{1,12}$/.test(digits) ? Number.parseInt(digits, 16) : Number.NaN;
        if (!Number.isFinite(size)) {
          fail(new Error("a chunk size is not a number"));
          return;
        }
        buf = buf.subarray(eol + 2);
        if (size === 0) {
          state = "done";
          finish();
          return;
        }
        left = size;
        state = "data";
      }
      if (state === "data") {
        if (buf.length === 0) return;
        const part = buf.subarray(0, left);
        out.write(part);
        left -= part.length;
        buf = buf.subarray(part.length);
        if (left > 0) return;
        state = "crlf";
      }
      if (state === "crlf") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x0d || buf[1] !== 0x0a) {
          fail(new Error("a chunk does not end where its size says"));
          return;
        }
        buf = buf.subarray(2);
        state = "size";
      }
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    step();
  });
  socket.once("end", () => {
    if (state !== "done") fail(new Error("the server closed the connection inside a chunked body"));
  });
  step();
}
