/**
 * The WebSocket of a person's shell (TASK-7GGE): the node is a client of the shell's holder and passes the bytes
 * through. The upgrade is emitted by hand (Bun's server emits none), and the holder is a fake stream that keeps
 * what the node wrote and sends what a test gives it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import {
  type AttachStream,
  createFrameDecoder,
  encodeBye,
  encodeFrame,
  FRAME,
  type Frame,
} from "@kodel-ai/pipeline-core";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler } from "../src/web/handler";
import { startWebServer, type WebServer } from "../src/web/server";
import type { WorkspaceTerminals } from "../src/web/workspace-terminals";
import { sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-7gge-ws-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const WS = "run%3Ar_0mx6bhhdd_2nvi";
const TERM = "a_0mxirvoth_xrah";

class FakeSocket extends Duplex {
  chunks: Buffer[] = [];
  get written(): string {
    return Buffer.concat(this.chunks).toString("latin1");
  }
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, done: (error?: Error | null) => void) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
}

/** The holder's end: what the node wrote to it, in frames, and a way to send it output. */
const fakeHolder = () => {
  const decoder = createFrameDecoder();
  const frames: Frame[] = [];
  const listeners: ((data: Uint8Array) => void)[] = [];
  const closers: (() => void)[] = [];
  const state = { closed: 0, paused: 0 };
  const stream: AttachStream = {
    write: (data) => {
      frames.push(...decoder.push(data).frames);
    },
    pending: () => 0,
    onData: (fn) => void listeners.push(fn),
    onClose: (fn) => void closers.push(fn),
    pause: () => {
      state.paused++;
    },
    resume: () => {},
    close: () => {
      state.closed++;
    },
  };
  return {
    stream,
    frames,
    state,
    send: (data: Uint8Array) => {
      for (const fn of listeners) fn(data);
    },
  };
};

/** A client's frame of RFC 6455: masked, as a browser sends it. */
const clientFrame = (opcode: number, payload: Uint8Array): Buffer => {
  const mask = [1, 2, 3, 4];
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
      : Buffer.from([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const body = Buffer.from(payload.map((b, i) => b ^ (mask[i % 4] as number)));
  return Buffer.concat([head, Buffer.from(mask), body]);
};

/** The server's frames after the 101: unmasked, short ones in these tests. */
const serverFrames = (raw: Buffer): { opcode: number; payload: Buffer }[] => {
  const start = raw.indexOf("\r\n\r\n") + 4;
  const out: { opcode: number; payload: Buffer }[] = [];
  let at = start;
  while (at + 2 <= raw.length) {
    const opcode = (raw[at] as number) & 0x0f;
    let len = (raw[at + 1] as number) & 0x7f;
    let off = at + 2;
    if (len === 126) {
      len = raw.readUInt16BE(off);
      off += 2;
    }
    out.push({ opcode, payload: raw.subarray(off, off + len) });
    at = off + len;
  }
  return out;
};

async function eventually(until: () => boolean, ms = 2_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return until();
}

async function served(terminals: Partial<WorkspaceTerminals>) {
  const devices = new DeviceStore(join(dir, "web"));
  const api = await demoApi(Date.now());
  const source = sourceOf([
    {
      api: { ...api, workspaceTerminals: terminals as WorkspaceTerminals },
    },
  ]);
  const handler = createHandler({
    source,
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: () => undefined,
  });
  const web = startWebServer({ handler, source, keepAliveMs: 60_000 });
  const redeemed = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  if (!redeemed) throw new Error("no pairing");
  return { web, cookie: `${COOKIE}=${redeemed.credential}`, project: api.project };
}

const headers = (extra: Record<string, string> = {}) => ({
  host: HOST,
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": randomBytes(16).toString("base64"),
  ...extra,
});

function upgrade(web: WebServer, path: string, h: Record<string, string>): FakeSocket {
  const socket = new FakeSocket();
  const req = {
    method: "GET",
    url: path,
    headers: h,
    socket: socket as unknown as Socket,
  } as unknown as IncomingMessage;
  web.server.emit("upgrade", req, socket, Buffer.alloc(0));
  return socket;
}

describe("t7gge the WebSocket of a shell", () => {
  test("t7gge_the_node_passes_the_bytes_of_a_shell_both_ways", async () => {
    const holder = fakeHolder();
    const asked: string[] = [];
    const { web, cookie, project } = await served({
      link: async (ws, id) => {
        asked.push(`${ws} ${id}`);
        return holder.stream;
      },
    });
    try {
      const socket = upgrade(
        web,
        `/v1/projects/${project}/workspaces/${WS}/terminals/${TERM}/io?cols=120&rows=40`,
        headers({ cookie, origin: `http://${HOST}` }),
      );
      expect(await eventually(() => socket.written.startsWith("HTTP/1.1 101"))).toBe(true);
      expect(asked).toEqual([`run:r_0mx6bhhdd_2nvi ${TERM}`]);
      // the node says hello as a client that shows the terminal, at the window's size
      expect(await eventually(() => holder.frames.length > 0)).toBe(true);
      const hello = holder.frames[0] as Frame;
      expect(hello.type).toBe(FRAME.HELLO);
      expect(JSON.parse(Buffer.from(hello.payload).toString())).toMatchObject({
        cols: 120,
        rows: 40,
      });

      // the shell's bytes go to the window as they are, as binary
      holder.send(encodeFrame(FRAME.OUTPUT, Buffer.from("$ \u001b[32mok\u001b[0m")));
      expect(
        await eventually(() =>
          serverFrames(Buffer.concat(socket.chunks)).some(
            (f) => f.opcode === 2 && f.payload.toString() === "$ \u001b[32mok\u001b[0m",
          ),
        ),
      ).toBe(true);

      // the keys come as binary, a resize as text
      socket.push(clientFrame(2, Buffer.from("ls\r")));
      socket.push(clientFrame(1, Buffer.from(JSON.stringify({ t: "resize", cols: 90, rows: 20 }))));
      // anything else of the window is passed over
      socket.push(clientFrame(1, Buffer.from(JSON.stringify({ t: "resize", cols: -1, rows: 9 }))));
      socket.push(clientFrame(1, Buffer.from("not json")));
      expect(await eventually(() => holder.frames.length >= 3)).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      const [, input, resize, ...rest] = holder.frames;
      expect(input?.type).toBe(FRAME.INPUT);
      expect(Buffer.from(input?.payload ?? []).toString()).toBe("ls\r");
      expect(resize?.type).toBe(FRAME.RESIZE);
      expect(JSON.parse(Buffer.from(resize?.payload ?? []).toString())).toEqual({
        cols: 90,
        rows: 20,
      });
      expect(rest).toEqual([]);

      // the shell's end: told as text, and the socket closes
      holder.send(encodeBye({ reason: "exited", exitCode: 3 }));
      expect(
        await eventually(() =>
          serverFrames(Buffer.concat(socket.chunks)).some((f) => f.opcode === 8),
        ),
      ).toBe(true);
      const end = serverFrames(Buffer.concat(socket.chunks)).find((f) => f.opcode === 1);
      expect(JSON.parse(end?.payload.toString() ?? "{}")).toEqual({
        t: "end",
        reason: "exited",
        exit_code: 3,
      });
      expect(holder.state.closed).toBeGreaterThan(0);
    } finally {
      await web.close(50);
    }
  });

  test("t7gge_a_shell_that_does_not_run_is_refused_and_no_link_is_made_for_a_stranger", async () => {
    const holder = fakeHolder();
    let linked = 0;
    const { web, cookie, project } = await served({
      link: async () => {
        linked++;
        return undefined;
      },
    });
    try {
      const path = `/v1/projects/${project}/workspaces/${WS}/terminals/${TERM}/io`;
      const gone = upgrade(web, path, headers({ cookie, origin: `http://${HOST}` }));
      expect(await eventually(() => gone.written.startsWith("HTTP/1.1 404"))).toBe(true);
      expect(gone.written).toContain('"no_terminal"');
      // another site's page, a cookie alone, nobody: refused before the node looks for the shell
      for (const h of [
        headers({ cookie, origin: "https://evil.example" }),
        headers({ cookie }),
        headers({ origin: `http://${HOST}` }),
      ]) {
        const refused = upgrade(web, path, h);
        expect(await eventually(() => refused.written.startsWith("HTTP/1.1 4"))).toBe(true);
        expect(refused.written).not.toContain("101 Switching");
      }
      expect(linked).toBe(1);
      expect(holder.frames).toEqual([]);
    } finally {
      await web.close(50);
    }
  });
});

describe("t7gge the routes of the shells", () => {
  test("t7gge_open_list_and_close_are_a_person_s_and_written_in_the_audit", async () => {
    const devices = new DeviceStore(join(dir, "web"));
    const api = await demoApi(Date.now());
    const asked: string[] = [];
    const audit: string[] = [];
    const terminals: Partial<WorkspaceTerminals> = {
      list: async (ws) => {
        asked.push(`list ${ws}`);
        return [{ id: TERM, name: "kt-0000abcd", state: "running" }];
      },
      open: async (ws, o) => {
        asked.push(`open ${ws} ${JSON.stringify(o)}`);
        return {
          ok: true,
          sandbox: "disk",
          terminal: { id: TERM, name: "kt-0000abcd", state: "running" },
        };
      },
      close: async (ws, id, via) => {
        asked.push(`close ${ws} ${id} ${via}`);
        return { ok: true };
      },
    };
    const source = sourceOf([
      { api: { ...api, workspaceTerminals: terminals as WorkspaceTerminals } },
    ]);
    const handler = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: (line) => audit.push(line),
    });
    const redeemed = await devices.redeemPairing((await devices.createPairing()).code, "phone");
    if (!redeemed) throw new Error("no pairing");
    const call = (method: string, rest: string, body?: unknown) => {
      const url = new URL(`/v1/projects/${api.project}/workspaces/${WS}${rest}`, `http://${HOST}`);
      return handler.handle({
        method,
        path: url.pathname,
        query: url.searchParams,
        headers: {
          host: HOST,
          cookie: `${COOKIE}=${redeemed.credential}`,
          ...(method === "GET"
            ? {}
            : { origin: `http://${HOST}`, "content-type": "application/json" }),
        },
        body: body === undefined ? "" : JSON.stringify(body),
        ip: "10.0.0.1",
      });
    };
    const opened = await call("POST", "/terminals", { cols: 100, rows: 30 });
    expect(opened.status).toBe(200);
    expect(JSON.parse(String(opened.body))).toMatchObject({
      ok: true,
      sandbox: "disk",
      terminal: { id: TERM },
    });
    expect((await call("GET", "/terminals")).status).toBe(200);
    expect((await call("DELETE", `/terminals/${TERM}`)).status).toBe(200);
    expect((await call("POST", "/terminals", { cols: "wide" })).status).toBe(400);
    expect(asked).toEqual([
      `open run:r_0mx6bhhdd_2nvi {"by":{"by":"person","via":"web"},"size":{"cols":100,"rows":30}}`,
      "list run:r_0mx6bhhdd_2nvi",
      `close run:r_0mx6bhhdd_2nvi ${TERM} web`,
    ]);
    expect(
      audit.some((l) => l.includes("opened shell kt-0000abcd") && l.includes("sandbox disk")),
    ).toBe(true);
    expect(audit.some((l) => l.includes(`closed shell ${TERM}`))).toBe(true);
  });
});
