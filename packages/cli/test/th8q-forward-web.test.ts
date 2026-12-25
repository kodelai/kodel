// TASK-TH8Q: a forwarded port opens from a browser on another device, through the real server of the node. Under a
// path it is a sandboxed preview that never reaches the node's routes nor acts as the node's page; at a port of the
// pool it is an origin of its own whose cookies a neighbouring port does not see; `/fwd/<id>` sends a paired browser
// on to it and nobody else; and the node's device cookie is never passed on.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeForward,
  cookieAllowed,
  createWorkspaceRecord,
  type ForwardRecord,
  forwardOpening,
  makeLoginToken,
  openForward,
  type ProcessProbe,
  readForward,
  shareForward,
  unshareForward,
  useShareToken,
} from "@kodel-ai/local";
import { webDir } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { type ForwardPlacer, ForwardPortPool, sharePlacer } from "../src/web/forward-exposure";
import {
  createForwardProxy,
  ForwardCookieJar,
  forwardOfPath,
  PATH_SANDBOX,
} from "../src/web/forwards";
import { ForwardRefusal } from "../src/web/forwards-api";
import { demoNodeSource, type NodeWeb, startNodeWeb } from "../src/web/node-web";

const top = realpathSync(mkdtempSync(join(tmpdir(), "th8q-")));
const state = join(top, "state");
const probe: ProcessProbe = {
  listeners: () => [103],
  parents: () =>
    new Map([
      [103, 102],
      [102, 101],
      [101, 100],
    ]),
  holders: () => [100],
};

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const call = (
  port: number,
  path: string,
  headers: Record<string, string>,
  method = "GET",
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.once("error", reject);
    req.end();
  });

/** A free range of `n` ports of the loopback, found by listening on them. */
async function freeRange(n: number): Promise<number[]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const from = 20_000 + Math.floor(Math.random() * 30_000);
    const ports = Array.from({ length: n }, (_, i) => from + i);
    const held: ReturnType<typeof createNetServer>[] = [];
    let ok = true;
    for (const port of ports) {
      const s = createNetServer();
      const bound = await new Promise<boolean>((r) => {
        s.once("error", () => r(false));
        s.listen(port, "127.0.0.1", () => r(true));
      });
      if (!bound) {
        ok = false;
        break;
      }
      held.push(s);
    }
    await Promise.all(held.map((s) => new Promise<void>((r) => s.close(() => r()))));
    if (ok) return ports;
  }
  throw new Error("no free range");
}

let app: Server;
let appPort = 0;
let node: NodeWeb;
let nodePort = 0;
let forward: ForwardRecord;
let other: ForwardRecord;
let device = "";
let pool: number[] = [];
const seen: { headers: Record<string, unknown>; url: string }[] = [];

const nodeHost = () => `localhost:${nodePort}`;
/** A request the page under a path makes itself (an image, a script, a fetch), as a browser marks it. */
const ofPage = { "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site" };
const setRemote = async (block: string) => {
  writeFileSync(join(state, "projects.yaml"), `version: 3\n${block}projects: []\n`);
  // The node reads its settings again after a moment.
  await new Promise((r) => setTimeout(r, 2_100));
};

beforeAll(async () => {
  mkdirSync(state, { recursive: true });
  app = createServer((req, res) => {
    seen.push({ headers: { ...req.headers }, url: req.url ?? "" });
    if (req.url === "/go") {
      res.writeHead(302, { location: "/there" });
      res.end();
      return;
    }
    res.setHeader("set-cookie", [
      "app=1; Path=/; Max-Age=3600",
      "kodel_device=planted; Path=/",
      "kodel_fwd_0123456789ab=planted; Path=/",
    ]);
    res.setHeader("clear-site-data", '"cookies", "storage"');
    res.setHeader("service-worker-allowed", "/");
    res.setHeader("content-security-policy", "default-src 'self'");
    res.setHeader("referrer-policy", "unsafe-url");
    res.end(`app ${req.url}`);
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
  appPort = (app.address() as { port: number }).port;
  const path = join(top, "ws");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(state, {
    project: join(top, "shop"),
    path,
    owner: { kind: "run", runId: "r_0000000th_0008" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  forward = await openForward({
    stateBase: state,
    workspace: record.id,
    port: appPort,
    visibility: "owner",
    createdVia: "agent",
    check: async () => ({ ok: true, pid: 103 }),
  });
  // One port of a workspace is one forward: the second is in another workspace of the same project.
  const path2 = join(top, "ws2");
  mkdirSync(path2, { recursive: true });
  const record2 = createWorkspaceRecord(state, {
    project: join(top, "shop"),
    path: path2,
    owner: { kind: "run", runId: "r_0000000th_0009" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  other = await openForward({
    stateBase: state,
    workspace: record2.id,
    port: appPort,
    visibility: "owner",
    createdVia: "agent",
    check: async () => ({ ok: true, pid: 103 }),
  });
  pool = await freeRange(2);
  node = await startNodeWeb(
    { out: () => undefined, err: () => undefined, interactive: false },
    {
      source: await demoNodeSource(Date.now()),
      base: state,
      host: "127.0.0.1",
      port: 0,
      mcp: false,
      assets: { html: "<html></html>", js: "", css: "" } as never,
      forwardProbe: probe,
    },
  );
  nodePort = Number(new URL(node.url).port);
  const devices = new DeviceStore(webDir(state));
  const { code } = await devices.createPairing();
  device = (await devices.redeemPairing(code, "test"))?.credential ?? "";
});

afterAll(async () => {
  await node?.close(0);
  await new Promise<void>((r) => app.close(() => r()));
});

/** Logs in to a forward under a path: the secret path it is sent to. */
async function pathLogin(f: ForwardRecord): Promise<string> {
  const token = (await makeLoginToken(state, f.id)) as string;
  const answer = await call(nodePort, `/fwd/${f.id}/login?t=${token}`, { host: nodeHost() });
  expect(answer.status).toBe(302);
  return String(answer.headers.location);
}

describe("TASK-TH8Q pure parts", () => {
  test("th8q_a_path_under_fwd_names_the_opener_the_login_or_the_content", () => {
    const id = "a".repeat(32);
    const secret = "b".repeat(64);
    expect(forwardOfPath("/v1/node")).toBeUndefined();
    expect(forwardOfPath("/fwdx")).toBeUndefined();
    expect(forwardOfPath(`/fwd/${id}`)).toEqual({ id, part: "open" });
    expect(forwardOfPath(`/fwd/${id}/`)).toEqual({ id, part: "open" });
    expect(forwardOfPath(`/fwd/${id}/login?t=x`)).toEqual({ id, part: "login" });
    expect(forwardOfPath(`/fwd/${id}/k/${secret}/a/b?x=1`)).toEqual({
      id,
      part: "content",
      secret,
      rest: "/a/b?x=1",
      bare: false,
    });
    expect(forwardOfPath(`/fwd/${id}/k/${secret}`)).toMatchObject({ rest: "/", bare: true });
    // Anything else under /fwd/ is no forward, and never the node.
    for (const odd of ["/fwd", "/fwd/", "/fwd/zz", `/fwd/${id}/k/short/`, `/fwd/${id}/other`]) {
      expect(forwardOfPath(odd), odd).toEqual({ id: undefined });
    }
  });

  test("th8q_the_pool_gives_a_forward_its_port_and_the_longest_idle_free_one_to_a_new_one", () => {
    const pool_ = new ForwardPortPool();
    pool_.setPorts([4400, 4401]);
    const open = new Set(["a", "b"]);
    const isOpen = (id: string) => open.has(id);
    expect(pool_.assign("a", isOpen, 1)).toBe(4400);
    expect(pool_.assign("b", isOpen, 2)).toBe(4401);
    expect(pool_.assign("a", isOpen, 3)).toBe(4400);
    expect(pool_.assign("c", isOpen, 4)).toBeUndefined();
    expect(pool_.forwardAt(4401)).toBe("b");
    // A closed forward frees its port.
    open.delete("b");
    open.add("c");
    expect(pool_.assign("c", isOpen, 5)).toBe(4401);
    // A port taken away forgets its forward.
    pool_.setPorts([4400]);
    expect(pool_.forwardAt(4401)).toBeUndefined();
  });

  test("th8q_a_link_for_anyone_opens_where_other_devices_reach_it", async () => {
    const at =
      (url: string): ForwardPlacer =>
      async () =>
      () => ({ url, via: "path", local: true });
    const off: ForwardPlacer = async () => {
      throw new ForwardRefusal("not_here", "off");
    };
    const token = { kind: "share", value: "s" } as const;
    expect((await sharePlacer(at("afar"), at("here"))("x"))(token).url).toBe("afar");
    expect((await sharePlacer(off, at("here"))("x"))(token).url).toBe("here");
  });

  test("th8q_the_jar_keeps_the_programs_cookies_and_never_kodels", () => {
    let now = 1_000;
    const jar = new ForwardCookieJar(() => now);
    jar.take("f:s", ["a=1; Path=/", "kodel_device=x", "kodel_fwd_0123=y", "b=2; Max-Age=1"]);
    expect(jar.header("f:s")).toBe("a=1; b=2");
    now += 2_000;
    expect(jar.header("f:s")).toBe("a=1");
    jar.take("f:s", ["a=gone; Max-Age=0"]);
    expect(jar.header("f:s")).toBeUndefined();
    jar.take("f:s", ["c=3"]);
    expect(jar.header("f:other")).toBeUndefined();
    jar.drop("f:");
    expect(jar.header("f:s")).toBeUndefined();
  });
});

describe("TASK-TH8Q a forward under a path (the default)", () => {
  test("th8q_a_path_login_sends_the_browser_to_a_secret_path_once", async () => {
    const token = (await makeLoginToken(state, forward.id)) as string;
    const first = await call(nodePort, `/fwd/${forward.id}/login?t=${token}`, { host: nodeHost() });
    expect(first.status).toBe(302);
    expect(String(first.headers.location)).toMatch(
      new RegExp(`^/fwd/${forward.id}/k/[0-9a-f]{64}/$`),
    );
    // The browser that logged in keeps a cookie of this forward only, to prove itself when the address is opened by hand.
    const secret = String(first.headers.location).split("/")[4];
    expect(String(first.headers["set-cookie"])).toBe(
      `kodel_fwd_${forward.id.slice(0, 12)}=${secret}; Path=/fwd/${forward.id}/; HttpOnly; SameSite=Lax`,
    );
    expect(first.headers["referrer-policy"]).toBe("no-referrer");
    const again = await call(nodePort, `/fwd/${forward.id}/login?t=${token}`, {
      host: nodeHost(),
    });
    expect(again.status).toBe(403);
  });

  test("th8q_the_page_under_a_path_is_sandboxed_and_its_cookies_stay_with_the_node", async () => {
    const at = await pathLogin(forward);
    const before = seen.length;
    const answer = await call(nodePort, `${at}echo?x=1`, {
      ...ofPage,
      host: nodeHost(),
      cookie: `kodel_device=${device}; app=browser`,
      authorization: "Bearer secret-token",
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("app /echo?x=1");
    const csp = answer.headers["content-security-policy"];
    // Two policies, ours first: a policy only adds limits, so the program's cannot lift the sandbox.
    expect(String(csp)).toStartWith(PATH_SANDBOX);
    expect(String(csp)).toContain("default-src 'self'");
    expect(String(csp)).not.toContain("allow-same-origin");
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["referrer-policy"]).toBe("no-referrer");
    // Nothing that acts on the node's host as a whole, and no cookie the browser would keep for it.
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(answer.headers["clear-site-data"]).toBeUndefined();
    expect(answer.headers["service-worker-allowed"]).toBeUndefined();
    // The program saw none of kodel's credentials, nor the browser's cookies for the node's host.
    const got = seen[before]?.headers ?? {};
    expect(got.authorization).toBeUndefined();
    expect(got.cookie).toBeUndefined();
    expect(got.host).toBe(`localhost:${appPort}`);
    // Its own cookie comes back to it from the node's jar, kodel's names never.
    await call(nodePort, `${at}next`, { ...ofPage, host: nodeHost() });
    expect(seen.at(-1)?.headers.cookie).toBe("app=1");
  });

  test("th8q_a_location_of_the_program_stays_inside_the_path", async () => {
    const at = await pathLogin(forward);
    const answer = await call(nodePort, `${at}go`, { ...ofPage, host: nodeHost() });
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe(`${at}there`);
    // Without the trailing slash, the browser is sent to it: relative URLs resolve inside.
    const bare = await call(nodePort, at.slice(0, -1), { ...ofPage, host: nodeHost() });
    expect(bare.status).toBe(302);
    expect(bare.headers.location).toBe(at);
  });

  test("th8q_nothing_under_fwd_reaches_the_nodes_routes", async () => {
    const before = seen.length;
    const wrong = `/fwd/${forward.id}/k/${"0".repeat(64)}`;
    for (const path of [
      `${wrong}/v1/node`,
      `/fwd/${forward.id}/v1/node`,
      "/fwd/v1/node",
      `/fwd/${"0".repeat(32)}/login?t=x`,
    ]) {
      const answer = await call(nodePort, path, {
        host: nodeHost(),
        cookie: `kodel_device=${device}`,
      });
      expect([401, 403, 404], path).toContain(answer.status);
      expect(answer.body, path).not.toContain('"ok":true');
    }
    expect(seen.length).toBe(before);
  });

  test("th8q_a_page_of_another_origin_is_refused_and_the_sandboxs_null_is_taken", async () => {
    const at = await pathLogin(forward);
    const before = seen.length;
    const theirs = await call(
      nodePort,
      `${at}api`,
      { ...ofPage, host: nodeHost(), origin: "https://evil.example" },
      "POST",
    );
    expect(theirs.status).toBe(403);
    expect(seen.length).toBe(before);
    const own = await call(
      nodePort,
      `${at}api`,
      { ...ofPage, "sec-fetch-mode": "cors", host: nodeHost(), origin: "null" },
      "POST",
    );
    expect(own.status).toBe(200);
  });

  test("th8q_the_opener_sends_on_only_a_paired_browser", async () => {
    const none = await call(nodePort, `/fwd/${forward.id}`, { host: nodeHost() });
    expect(none.status).toBe(401);
    expect(none.headers["content-type"]).toContain("text/html");
    expect(none.body).toContain("Workspace → Ports → Open");
    const forged = await call(nodePort, `/fwd/${forward.id}`, {
      host: nodeHost(),
      cookie: "kodel_device=abc.def",
    });
    expect(forged.status).toBe(401);
    // On the node's machine: its host behind the proxy, never the program's own port, which would get the browser's
    // cookies of `localhost` (a cookie ignores the port), the device's credential among them.
    const here = await call(nodePort, `/fwd/${forward.id}`, {
      host: nodeHost(),
      cookie: `kodel_device=${device}`,
    });
    expect(here.status).toBe(302);
    const hereAt = new URL(String(here.headers.location));
    expect(hereAt.host).toBe(`ws-${forward.id}.localhost:${nodePort}`);
    expect(String(here.headers.location)).not.toContain(`:${appPort}`);
    const hereLogin = await call(nodePort, `${hereAt.pathname}${hereAt.search}`, {
      host: hereAt.host,
    });
    expect(hereLogin.status).toBe(302);
    const loginCookie = String(hereLogin.headers["set-cookie"]).split(";")[0] as string;
    const before = seen.length;
    const page = await call(nodePort, "/", {
      host: hereAt.host,
      cookie: `${loginCookie}; kodel_device=${device}`,
    });
    expect(page.status).toBe(200);
    expect(JSON.stringify(seen.slice(before))).not.toContain(device);
    // A click on the agent's link from another site brings no device cookie: the node's page follows it again.
    const clicked = await call(nodePort, `/fwd/${forward.id}`, {
      host: nodeHost(),
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
    });
    expect(clicked.status).toBe(200);
    expect(clicked.body).toContain('content="0; url=?again"');
    const followed = await call(nodePort, `/fwd/${forward.id}?again`, {
      host: nodeHost(),
      "sec-fetch-site": "same-origin",
      cookie: `kodel_device=${device}`,
    });
    expect(followed.status).toBe(302);
    // Followed again with no device cookie still: told to open it from Kodel, not sent round again.
    const stillNone = await call(nodePort, `/fwd/${forward.id}?again`, {
      host: nodeHost(),
      "sec-fetch-site": "cross-site",
    });
    expect(stillNone.status).toBe(401);
    // From another device (through a proxy): under the path.
    const afar = await call(nodePort, `/fwd/${forward.id}`, {
      host: nodeHost(),
      cookie: `kodel_device=planted-by-a-page; kodel_device=${device}`,
      "x-forwarded-for": "100.64.0.9",
    });
    expect(afar.status).toBe(302);
    const location = String(afar.headers.location);
    expect(location).toStartWith(`http://127.0.0.1:${nodePort}/fwd/${forward.id}/login?t=`);
    const login = await call(nodePort, location.slice(location.indexOf("/fwd/")), {
      host: nodeHost(),
    });
    expect(login.status).toBe(302);
  });

  test("th8q_a_path_address_copied_to_another_browser_does_not_open", async () => {
    const at = await pathLogin(forward);
    const token = (await makeLoginToken(state, forward.id)) as string;
    const login = await call(nodePort, `/fwd/${forward.id}/login?t=${token}`, { host: nodeHost() });
    const latest = String(login.headers.location);
    const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
    const name = `kodel_fwd_${forward.id.slice(0, 12)}`;
    // Pasted, clicked on another site, framed by another page, or fetched by no browser: sent to the opener.
    for (const headers of [
      { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" },
      { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      { "sec-fetch-site": "cross-site", "sec-fetch-mode": "nested-navigate" },
      {},
      {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        cookie: `${name}=${"0".repeat(64)}`,
      },
    ] as Record<string, string>[]) {
      const answer = await call(nodePort, latest, { ...headers, host: nodeHost() });
      expect(answer.status, JSON.stringify(headers)).toBe(302);
      expect(answer.headers.location).toBe(`/fwd/${forward.id}`);
    }
    // The browser that logged in opens it by hand, and so an older tab of it (an earlier login's address).
    for (const page of [latest, at]) {
      expect(
        (
          await call(nodePort, page, {
            host: nodeHost(),
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            cookie,
          })
        ).status,
      ).toBe(200);
    }
    // The page's own requests and a form it posts need no cookie.
    expect((await call(nodePort, `${latest}app.js`, { ...ofPage, host: nodeHost() })).status).toBe(
      200,
    );
    expect(
      (
        await call(
          nodePort,
          `${latest}form`,
          {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            origin: "null",
            host: nodeHost(),
          },
          "POST",
        )
      ).status,
    ).toBe(200);
  });

  test("th8q_a_shared_link_stays_the_same_through_a_pause_and_opens_only_while_shared", async () => {
    const first = (await shareForward(state, other.id)) as string;
    expect(first).toBeDefined();
    expect(await shareForward(state, other.id)).toBe(first);
    expect(readForward(state, other.id)?.share_token).toBe(first);
    const visitor = (await useShareToken(state, other.id, first)) as string;
    expect(cookieAllowed(readForward(state, other.id) as ForwardRecord, visitor)).toBe(true);
    // Paused: neither the link nor a browser that came by it opens the port; both are kept.
    await unshareForward(state, other.id);
    const paused = readForward(state, other.id) as ForwardRecord;
    expect(paused.visibility).toBe("owner");
    expect(cookieAllowed(paused, visitor)).toBe(false);
    expect(await useShareToken(state, other.id, first)).toBeUndefined();
    // Shared again: the same link, and the browser that came by it is let in again.
    expect(await shareForward(state, other.id)).toBe(first);
    expect(cookieAllowed(readForward(state, other.id) as ForwardRecord, visitor)).toBe(true);
    expect(await useShareToken(state, other.id, first)).toMatch(/^[0-9a-f]{64}$/);
    await unshareForward(state, other.id);
  });

  test("th8q_pausing_a_share_made_before_its_browsers_were_marked_lets_them_all_go", async () => {
    const path = join(top, "ws4");
    mkdirSync(path, { recursive: true });
    const ws = createWorkspaceRecord(state, {
      project: join(top, "shop"),
      path,
      owner: { kind: "run", runId: "r_0000000th_0011" },
      isolation: "worktree",
      status: "ready",
      repos: [],
    });
    const f = await openForward({
      stateBase: state,
      workspace: ws.id,
      port: appPort,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const link = (await shareForward(state, f.id)) as string;
    const visitor = (await useShareToken(state, f.id, link)) as string;
    // As an older build wrote it: no token kept, no browser marked.
    const file = join(state, "forwards", `${f.id}.json`);
    const old = JSON.parse(readFileSync(file, "utf8")) as ForwardRecord;
    delete old.share_token;
    old.cookies = old.cookies.map(({ hash, created }) => ({ hash, created }));
    writeFileSync(file, JSON.stringify(old));
    await unshareForward(state, f.id);
    const paused = readForward(state, f.id) as ForwardRecord;
    expect(paused.cookies).toEqual([]);
    expect(paused.share).toBeUndefined();
    expect(cookieAllowed(paused, visitor)).toBe(false);
    // Shared again: a new link.
    expect(await shareForward(state, f.id)).not.toBe(link);
  });

  test("th8q_closing_a_forward_takes_its_link_back_for_good", async () => {
    const path = join(top, "ws3");
    mkdirSync(path, { recursive: true });
    const ws = createWorkspaceRecord(state, {
      project: join(top, "shop"),
      path,
      owner: { kind: "run", runId: "r_0000000th_0010" },
      isolation: "worktree",
      status: "ready",
      repos: [],
    });
    const f = await openForward({
      stateBase: state,
      workspace: ws.id,
      port: appPort,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const link = (await shareForward(state, f.id)) as string;
    await closeForward(state, f.id);
    const closed = readForward(state, f.id);
    expect(closed?.share).toBeUndefined();
    expect(closed?.share_token).toBeUndefined();
    expect(await useShareToken(state, f.id, link)).toBeUndefined();
  });

  test("th8q_a_websocket_under_a_path_reaches_the_program_without_the_prefix", async () => {
    // Bun's node:http emits no `upgrade` (the artifact runs on Node): the proxy's upgrade is driven here directly.
    const proxy = createForwardProxy({ stateBase: state, probe });
    const program = createNetServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        wsSeen.push(chunk.toString());
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: Upgrade\r\n\r\n",
        );
        socket.pipe(socket);
      });
    });
    const wsSeen: string[] = [];
    await new Promise<void>((r) => program.listen(0, "127.0.0.1", () => r()));
    const ws = await openForward({
      stateBase: state,
      workspace: forward.workspace,
      port: (program.address() as { port: number }).port,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const at = await pathLogin(ws);
    const secret = at.split("/")[4] as string;
    const front = createNetServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        const text = chunk.toString();
        const end = text.indexOf("\r\n\r\n");
        const [line = "", ...rest] = text.slice(0, end).split("\r\n");
        const [method, url] = line.split(" ");
        const headers: Record<string, string> = {};
        for (const h of rest) {
          const i = h.indexOf(":");
          headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
        }
        const found = forwardOfPath(url ?? "/");
        if (found?.id === undefined || found.part !== "content") {
          socket.destroy();
          return;
        }
        void proxy.upgrade({ method, url, headers } as never, socket, Buffer.alloc(0), found.id, {
          kind: "path",
          part: "content",
          secret: found.secret,
          rest: found.rest,
          bare: found.bare,
        });
      });
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
    const raw = (path: string, headers: Record<string, string>): Promise<string> =>
      new Promise((resolve) => {
        const socket = netConnect((front.address() as { port: number }).port, "127.0.0.1", () => {
          const lines = [
            `GET ${path} HTTP/1.1`,
            ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          ];
          socket.write(`${lines.join("\r\n")}\r\n\r\n`);
          setTimeout(() => socket.write("ping"), 100);
        });
        let got = "";
        socket.on("data", (d) => {
          got += d.toString();
        });
        setTimeout(() => {
          socket.destroy();
          resolve(got);
        }, 400);
        socket.on("error", () => resolve(got));
      });
    try {
      const base = { host: nodeHost(), connection: "Upgrade", upgrade: "echo" };
      expect(await raw(`/fwd/${ws.id}/k/${"0".repeat(64)}/socket`, base)).toContain("401");
      expect(
        await raw(`/fwd/${ws.id}/k/${secret}/socket`, { ...base, origin: "https://evil.example" }),
      ).toContain("403");
      expect(wsSeen).toEqual([]);
      const ok = await raw(`/fwd/${ws.id}/k/${secret}/socket?x=1`, {
        ...base,
        origin: "null",
        cookie: `kodel_device=${device}`,
      });
      expect(ok).toContain("101 Switching Protocols");
      expect(ok).toContain("ping");
      const sent = wsSeen[0] ?? "";
      expect(sent).toStartWith("GET /socket?x=1 HTTP/1.1");
      expect(sent.toLowerCase()).not.toContain("cookie");
    } finally {
      front.close();
      program.close();
    }
  });

  test("th8q_the_agent_is_given_the_nodes_link_and_its_way", () => {
    expect(forwardOpening(state, forward.id)).toEqual({
      url: `http://127.0.0.1:${nodePort}/fwd/${forward.id}`,
      remote: "path",
    });
  });
});

describe("TASK-TH8Q a forward at a port of the pool", () => {
  test("th8q_ports_off_closes_the_path_and_the_opener_says_so", async () => {
    await setRemote("forwards:\n  remote: off\n");
    const token = (await makeLoginToken(state, forward.id)) as string;
    expect(
      (await call(nodePort, `/fwd/${forward.id}/login?t=${token}`, { host: nodeHost() })).status,
    ).toBe(404);
    const afar = await call(nodePort, `/fwd/${forward.id}`, {
      host: nodeHost(),
      cookie: `kodel_device=${device}`,
      "x-forwarded-for": "100.64.0.9",
    });
    expect(afar.status).toBe(409);
    expect(afar.body).toContain("Settings → Ports");
    expect(forwardOpening(state, forward.id).remote).toBe("off");
  });

  test("th8q_each_forward_gets_a_port_of_its_own_and_a_cookie_of_its_own", async () => {
    await setRemote(`forwards:\n  remote: ports\n  ports: "${pool[0]}-${pool[1]}"\n`);
    const open = async (f: ForwardRecord) => {
      const answer = await call(nodePort, `/fwd/${f.id}`, {
        host: nodeHost(),
        cookie: `kodel_device=${device}`,
        "x-forwarded-for": "100.64.0.9",
      });
      expect(answer.status).toBe(302);
      const url = new URL(String(answer.headers.location));
      expect(url.pathname).toBe("/__kodel/login");
      const port = Number(url.port);
      const login = await call(port, `${url.pathname}${url.search}`, {
        host: `127.0.0.1:${port}`,
      });
      expect(login.status).toBe(302);
      const cookie = String((login.headers["set-cookie"] as string[])[0]).split(";")[0] ?? "";
      expect(cookie).toStartWith(`kodel_fwd_${f.id.slice(0, 12)}=`);
      return { port, cookie };
    };
    const a = await open(forward);
    const b = await open(other);
    expect(pool).toContain(a.port);
    expect(pool).toContain(b.port);
    expect(a.port).not.toBe(b.port);
    // Opening the second did not log the first out.
    const prefix = `kp${forward.id.slice(0, 8)}_`;
    const before = seen.length;
    const page = await call(a.port, "/v1/node", {
      host: `127.0.0.1:${a.port}`,
      cookie: `${a.cookie}; ${b.cookie}; kodel_device=${device}; ${prefix}app=mine; kpffffffff_app=theirs; app=bare`,
      authorization: "Bearer x",
    });
    expect(page.status).toBe(200);
    // A port of the pool is the program's, whatever the path: never the node's routes.
    expect(page.body).toBe("app /v1/node");
    const got = seen[before]?.headers ?? {};
    expect(got.cookie).toBe("app=mine");
    expect(got.authorization).toBeUndefined();
    // Its cookies go under its prefix, kodel's names never.
    expect(page.headers["set-cookie"]).toEqual([`${prefix}app=1; Path=/; Max-Age=3600`]);
    expect(page.headers["clear-site-data"]).toBeUndefined();
    // The other forward's cookie does not open this port.
    const crossed = await call(a.port, "/", { host: `127.0.0.1:${a.port}`, cookie: b.cookie });
    expect(crossed.status).toBe(401);
    // A page of the neighbouring port is refused.
    const neighbour = await call(
      a.port,
      "/api",
      { host: `127.0.0.1:${a.port}`, cookie: a.cookie, origin: `http://127.0.0.1:${b.port}` },
      "POST",
    );
    expect(neighbour.status).toBe(403);
  });

  test("th8q_a_full_pool_is_said_and_ports_off_closes_the_listeners", async () => {
    const path3 = join(top, "ws3");
    mkdirSync(path3, { recursive: true });
    const record3 = createWorkspaceRecord(state, {
      project: join(top, "shop"),
      path: path3,
      owner: { kind: "run", runId: "r_0000000th_000a" },
      isolation: "worktree",
      status: "ready",
      repos: [],
    });
    const third = await openForward({
      stateBase: state,
      workspace: record3.id,
      port: appPort,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const full = await call(nodePort, `/fwd/${third.id}`, {
      host: nodeHost(),
      cookie: `kodel_device=${device}`,
      "x-forwarded-for": "100.64.0.9",
    });
    expect(full.status).toBe(409);
    expect(full.body).toContain("in use");
    await setRemote("forwards:\n  remote: off\n");
    await new Promise((r) => setTimeout(r, 5_500));
    await expect(call(pool[0] as number, "/", { host: "x" })).rejects.toThrow();
  }, 15_000);
});
