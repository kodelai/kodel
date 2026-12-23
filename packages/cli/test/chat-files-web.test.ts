/**
 * Files attached to a message, over the node's web server (`docs/attachments.md`): the two upload routes take bytes
 * and no JSON, ask who may send before they read a byte, keep nothing of an upload that did not end, and a message
 * names the files it carries.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { type ClientRequest, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatFileStore } from "@kodel-ai/local";
import { chatAttach } from "../src/chat-files-send";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebRequest } from "../src/web/handler";
import { startWebServer } from "../src/web/server";
import type { WorkerSessions } from "../src/web/workers";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-chat-files-web-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
const portTest = test.skipIf(loopback !== undefined);

async function world() {
  const store = new ChatFileStore({ root: join(dir, "chat-files") });
  const sent: unknown[] = [];
  const workers = {
    attach: (project: string) =>
      chatAttach(
        () => store,
        async (wid) =>
          wid === "w00000001"
            ? { ok: true, owner: { kind: "worker", project, wid } }
            : { ok: false, code: "not_found", reason: "there is no such session" },
      ),
    send: async (...args: unknown[]) => {
      sent.push(args);
      return { ok: true };
    },
  } as unknown as WorkerSessions;
  const api: WebApi = { ...(await demoApi(Date.now())), source: "project", workers };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const { code } = await devices.createPairing();
  const answer = await handler.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  return { api, handler, cookie, audit, sent, store };
}

const upload = (
  api: WebApi,
  wid: string,
  headers: Record<string, string | undefined>,
): WebRequest => ({
  method: "POST",
  path: at(api.project, `/workers/${wid}/attachments`),
  query: new URLSearchParams(),
  headers: { host: HOST, origin: `http://${HOST}`, ...headers },
  ip: "127.0.0.1",
});

/** A body that says whether anybody read it. */
const watched = (...parts: Buffer[]) => {
  const state = { read: false };
  const body = (async function* () {
    state.read = true;
    for (const part of parts) yield part;
  })();
  return { state, body };
};

describe("the upload routes", () => {
  test("upload_refuses_before_reading_body", async () => {
    const { api, handler, cookie } = await world();
    const type = { "content-type": "application/octet-stream", "x-kodel-filename": "a.png" };
    // no device: 401, and the body is not touched
    const nobody = watched(PNG);
    const refused = await handler.upload(upload(api, "w00000001", type), nobody.body, {});
    expect(refused.status).toBe(401);
    expect(nobody.state.read).toBe(false);
    // a form of another site
    const foreign = watched(PNG);
    const bad = await handler.upload(
      upload(api, "w00000001", { ...type, cookie, origin: "https://evil.example" }),
      foreign.body,
      {},
    );
    expect(bad.status).toBe(403);
    expect(foreign.state.read).toBe(false);
    // JSON is not what a file is sent as; a missing name is refused too
    const json = watched(PNG);
    expect(
      (
        await handler.upload(
          upload(api, "w00000001", {
            cookie,
            "content-type": "application/json",
            "x-kodel-filename": "a",
          }),
          json.body,
          {},
        )
      ).status,
    ).toBe(415);
    expect(
      (
        await handler.upload(
          upload(api, "w00000001", { cookie, "content-type": "application/octet-stream" }),
          json.body,
          {},
        )
      ).status,
    ).toBe(400);
    expect(json.state.read).toBe(false);
    // no such session: refused before the body is read
    const lost = watched(PNG);
    const missing = await handler.upload(
      upload(api, "w99999999", { ...type, cookie }),
      lost.body,
      {},
    );
    expect(missing.status).toBe(404);
    expect(lost.state.read).toBe(false);
  });

  test("attachments_names_redacted_and_audited", async () => {
    const { api, handler, cookie, audit } = await world();
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const answer = await handler.upload(
      upload(api, "w00000001", {
        cookie,
        "content-type": "application/octet-stream",
        "x-kodel-filename": encodeURIComponent(`${secret}.txt`),
      }),
      watched(Buffer.from("hello")).body,
      {},
    );
    expect(answer.status).toBe(200);
    expect(String(answer.body)).not.toContain(secret);
    const lines = audit.filter((line) => line.includes("attached a file to the session"));
    expect(lines.length).toBe(1);
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).toContain("[REDACTED");
  });

  test("upload_routes_access_and_json_exception_scoped", async () => {
    const { api, handler, cookie, audit } = await world();
    const ok = watched(PNG);
    const answer = await handler.upload(
      upload(api, "w00000001", {
        cookie,
        "content-type": "application/octet-stream",
        "x-kodel-filename": encodeURIComponent("снимок экрана.png"),
      }),
      ok.body,
      {},
    );
    expect(answer.status).toBe(200);
    const made = JSON.parse(String(answer.body)).attachment;
    expect(made).toMatchObject({
      name: "снимок экрана.png",
      kind: "image",
      mime: "image/png",
      size: PNG.length,
    });
    expect(audit.some((line) => line.includes("attached a file to the session w00000001"))).toBe(
      true,
    );
    // every other write still has to be JSON
    const other = await handler.handle({
      method: "POST",
      path: at(api.project, "/workers/w00000001/interrupt"),
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie,
        "content-type": "application/octet-stream",
      },
      body: "x",
      ip: "127.0.0.1",
    });
    expect(other.status).toBe(415);
    // the list and the cross
    const list = await handler.handle({
      method: "GET",
      path: at(api.project, "/workers/w00000001/attachments"),
      query: new URLSearchParams(),
      headers: { host: HOST, cookie },
      ip: "127.0.0.1",
    });
    expect(JSON.parse(String(list.body)).attachments.length).toBe(1);
    const del = await handler.handle({
      method: "DELETE",
      path: at(api.project, `/workers/w00000001/attachments/${made.id}`),
      query: new URLSearchParams(),
      headers: { host: HOST, origin: `http://${HOST}`, cookie },
      ip: "127.0.0.1",
    });
    expect(del.status).toBe(200);
    expect(
      JSON.parse(
        String(
          (
            await handler.handle({
              method: "GET",
              path: at(api.project, "/workers/w00000001/attachments"),
              query: new URLSearchParams(),
              headers: { host: HOST, cookie },
              ip: "127.0.0.1",
            })
          ).body,
        ),
      ).attachments,
    ).toEqual([]);
  });

  test("sent_picture_route: the device gets the original as an image that cannot run as a page", async () => {
    const { api, handler, cookie } = await world();
    const answer = await handler.upload(
      upload(api, "w00000001", {
        cookie,
        "content-type": "application/octet-stream",
        "x-kodel-filename": "shot.png",
      }),
      watched(PNG).body,
      {},
    );
    const made = JSON.parse(String(answer.body)).attachment as { id: string };
    const get = (id: string, headers: Record<string, string> = { host: HOST, cookie }) =>
      handler.handle({
        method: "GET",
        path: at(api.project, `/workers/w00000001/attachments/${id}/content`),
        query: new URLSearchParams(),
        headers,
        ip: "127.0.0.1",
      });
    const shown = await get(made.id);
    expect(shown.status).toBe(200);
    expect(shown.headers).toMatchObject({
      "content-type": "image/png",
      "content-disposition": "inline; filename*=UTF-8''shot.png",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    expect(Buffer.from(shown.body as Uint8Array)).toEqual(PNG);
    // any other file comes as bytes to save, under its name spelled so that no quote of it is syntax
    const page = Buffer.from("<html><script>alert(1)</script></html>");
    const other = await handler.upload(
      upload(api, "w00000001", {
        cookie,
        "content-type": "application/octet-stream",
        "x-kodel-filename": encodeURIComponent(`it's "мой" (1).html`),
      }),
      watched(page).body,
      {},
    );
    const file = JSON.parse(String(other.body)).attachment as { id: string };
    const saved = await get(file.id);
    expect(saved.status).toBe(200);
    expect(saved.headers).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''it%27s%20%22%D0%BC%D0%BE%D0%B9%22%20%281%29.html`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    expect(Buffer.from(saved.body as Uint8Array)).toEqual(page);
    // no such picture, and no device
    expect((await get("a".repeat(32))).status).toBe(404);
    expect((await get(made.id, { host: HOST })).status).toBe(401);
  });

  test("send_empty_text_with_attachment_both_routes", async () => {
    const { api, handler, cookie, sent } = await world();
    const post = (body: unknown) =>
      handler.handle({
        method: "POST",
        path: at(api.project, "/workers/w00000001/send"),
        query: new URLSearchParams(),
        headers: {
          host: HOST,
          origin: `http://${HOST}`,
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        ip: "127.0.0.1",
      });
    expect((await post({ text: "" })).status).toBe(400);
    expect((await post({ text: "  ", attachments: [] })).status).toBe(400);
    expect((await post({ text: "", attachments: ["a".repeat(32)] })).status).toBe(200);
    expect(sent.length).toBe(1);
    expect((await post({ text: "x", attachments: ["../../etc"] })).status).toBe(400);
    expect((await post({ text: "x", attachments: Array(6).fill("a".repeat(32)) })).status).toBe(
      400,
    );
  });

  portTest("upload_over_limit_and_abort_leave_nothing", async () => {
    const { api, handler, cookie, store } = await world();
    const web = startWebServer({ handler, source: sourceOf([{ api }]), keepAliveMs: 60_000 });
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
    const address = web.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const url = `http://127.0.0.1:${port}${at(api.project, "/workers/w00000001/attachments")}`;
      const headers = {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        host: `127.0.0.1:${port}`,
        "content-type": "application/octet-stream",
        "x-kodel-filename": "a.png",
      };
      const ok = await fetch(url, { method: "POST", headers, body: PNG });
      expect(ok.status).toBe(200);
      const big = await fetch(url, {
        method: "POST",
        headers,
        body: Buffer.alloc(21 * 1024 * 1024),
      }).then(
        (r) => r.status,
        () => 0,
      );
      // the node answers 413 (or closes the connection once it has answered): the file is not kept either way
      expect([413, 0]).toContain(big);
      const stored = await store.list({ kind: "worker", project: api.project, wid: "w00000001" });
      expect(stored.length).toBe(1);
      const folder = join(dir, "chat-files", api.project, "w00000001");
      expect(readdirSync(folder).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
      expect(existsSync(folder)).toBe(true);
      expect(readFileSync(join(folder, `${stored[0]?.id}.bin`)).equals(PNG)).toBe(true);
    } finally {
      await web.close();
    }
  });
});

describe("the upload on a real server", () => {
  const serve = async (timing: { bodyMs?: number; uploadIdleMs?: number } = {}) => {
    const made = await world();
    const web = startWebServer({
      handler: made.handler,
      source: sourceOf([{ api: made.api }]),
      keepAliveMs: 60_000,
      ...timing,
    });
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
    const address = web.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const path = at(made.api.project, "/workers/w00000001/attachments");
    const headers = (extra: Record<string, string | number> = {}) => ({
      cookie: made.cookie,
      origin: `http://127.0.0.1:${port}`,
      host: `127.0.0.1:${port}`,
      "content-type": "application/octet-stream",
      "x-kodel-filename": "a.png",
      ...extra,
    });
    return { ...made, web, port, path, headers };
  };

  /** What a client that writes by hand sees: the status of the answer, or `0` for a connection that ended with none. */
  const raw = (
    port: number,
    path: string,
    headers: Record<string, string | number>,
    script: (req: ClientRequest) => Promise<void>,
  ) =>
    new Promise<number>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", () => resolve(0));
      void script(req).catch(() => undefined);
    });

  portTest("tc5_a_refusal_in_the_middle_of_a_chunked_upload_still_answers_413", async () => {
    const { web, port, path, headers, store, api } = await serve();
    try {
      // no length is given: the node learns the size only as it counts, and the answer must still arrive
      const status = await raw(
        port,
        path,
        headers({ "transfer-encoding": "chunked" }),
        async (req) => {
          const block = Buffer.alloc(1024 * 1024);
          for (let i = 0; i < 22; i++) {
            if (!req.write(block)) await new Promise((r) => req.once("drain", r));
          }
          req.end();
        },
      );
      expect([413, 0]).toContain(status);
      const folder = join(dir, "chat-files", api.project, "w00000001");
      const left = existsSync(folder) ? readdirSync(folder) : [];
      expect(left.filter((f) => f.startsWith(".tmp-") || f.endsWith(".bin"))).toEqual([]);
      expect(await store.list({ kind: "worker", project: api.project, wid: "w00000001" })).toEqual(
        [],
      );
    } finally {
      await web.close();
    }
  });

  portTest("tc5_an_upload_that_stands_still_is_cut_and_leaves_nothing", async () => {
    const { web, port, path, headers, api } = await serve({ uploadIdleMs: 300 });
    try {
      const started = Date.now();
      const status = await raw(port, path, headers({ "content-length": 1000 }), async (req) => {
        req.write(PNG);
        // and nothing more: the node must give up by itself
        await new Promise((r) => setTimeout(r, 3_000));
        req.destroy();
      });
      // The node ends the connection itself (a client sees no answer, or an empty one, by the runtime): what counts is
      // that it did so long before the client gave up, and that nothing is kept.
      expect([0, 200]).toContain(status);
      expect(Date.now() - started).toBeLessThan(2_500);
      const folder = join(dir, "chat-files", api.project, "w00000001");
      const leftovers = () =>
        (existsSync(folder) ? readdirSync(folder) : []).filter(
          (f) => f.startsWith(".tmp-") || f.endsWith(".bin"),
        );
      // the node removes what it began right after the cut: give it a moment, then nothing may be there
      for (let i = 0; i < 20 && leftovers().length > 0; i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(leftovers()).toEqual([]);
    } finally {
      await web.close();
    }
  });

  portTest("tc5_a_json_body_that_is_slow_is_refused_by_its_own_shorter_limit", async () => {
    const { web, port, headers, api } = await serve({ bodyMs: 300, uploadIdleMs: 5_000 });
    try {
      const started = Date.now();
      const status = await raw(
        port,
        at(api.project, "/workers/w00000001/interrupt"),
        headers({ "content-type": "application/json", "content-length": 100 }),
        async (req) => {
          req.write("{");
          await new Promise((r) => setTimeout(r, 3_000));
          req.destroy();
        },
      );
      expect([413, 0, 200]).toContain(status);
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      await web.close();
    }
  });
});
