/**
 * The host of a workspace's sidecar (docs/plugins.md, "A workspace's sidecar"): sessions reach one sidecar through it,
 * each call with its session; what only a session can do goes back to that session; a window watches through it; it
 * stops once nothing keeps it for its idle time, and a token it did not write is refused.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScreenOut } from "@kodel-ai/pipeline-core";
import {
  connectSidecarHostScreen,
  readSidecarHost,
  Screen,
  type SidecarCall,
  SidecarHostServer,
  screenHub,
  sidecarHostDir,
  sidecarHostKey,
  WorkspaceSidecarClient,
} from "../src";

const bases: string[] = [];
const hosts: SidecarHostServer[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop("the test ended")));
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

/** A sidecar that answers with who called and asks back for a file when told to. */
class FakeSidecar {
  calls: { tool: string; session?: string; run?: unknown }[] = [];
  ended: string[] = [];
  stopped = false;
  attach?: (from: string | undefined) => Promise<unknown>;
  get calling() {
    return 0;
  }
  async call(tool: string, _args: Record<string, unknown>, c: SidecarCall): Promise<unknown> {
    this.calls.push({
      tool,
      ...(c.session === undefined ? {} : { session: c.session }),
      run: c.run,
    });
    if (tool === "keep") return { kept: await this.attach?.(c.session) };
    if (tool === "slow") {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5_000);
        c.signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("cancelled"));
        });
      });
    }
    return { content: [{ type: "text", text: `${tool} for ${c.session}` }] };
  }
  warmed = 0;
  async warm(): Promise<void> {
    this.warmed += 1;
  }
  async endStep(): Promise<void> {}
  async endSession(session: string): Promise<void> {
    this.ended.push(session);
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

const rig = async (o: { idle_stop_s?: number; now?: () => number } = {}) => {
  const base = mkdtempSync(join(tmpdir(), "wsh-"));
  bases.push(base);
  const key = sidecarHostKey("projects/p", "/work/ws", "browser");
  const fake = new FakeSidecar();
  let server: SidecarHostServer | undefined;
  const screen = new Screen("browser", {
    shared: true,
    sink: (_p, msg, to) => server?.screenSink(msg, to),
  });
  server = new SidecarHostServer({
    base,
    key,
    connector: "browser",
    project: "projects/p",
    workspace: "/work/ws",
    build: "test",
    screen,
    lifetime: {
      idle_stop_s: o.idle_stop_s ?? 60,
      keep_while: ["session", "watched", "held", "asked"],
    },
    sidecar: async () => fake,
    ...(o.now === undefined ? {} : { now: o.now }),
  });
  fake.attach = (from) =>
    server?.askSession(from, "attach", {
      run: { id: "r_1", attempt: 1, step: "work" },
      file: { name: "a.png", mime: "image/png", bytes: Buffer.from("png").toString("base64") },
    }) ?? Promise.resolve(undefined);
  await server.start();
  hosts.push(server);
  const client = (session: string, attach?: boolean) =>
    new WorkspaceSidecarClient({
      base,
      key,
      session,
      inRun: false,
      plugin: "browser",
      spawn: () => {
        throw new Error("a host runs: none is started");
      },
      ...(attach === undefined
        ? {}
        : {
            attach: async (_run, file) => ({ id: `${session}:${file.name}:${file.bytes.length}` }),
          }),
    });
  return { base, key, fake, server, screen, client };
};

const call = (signal = new AbortController().signal): SidecarCall => ({
  timeoutMs: 10_000,
  signal,
  screen: false,
});

describe("wsbr the host of a workspace's sidecar", () => {
  test("wsbr_two_sessions_reach_one_sidecar_each_call_with_its_session", async () => {
    const r = await rig();
    const a = r.client("kx-a");
    const b = r.client("kx-b");
    expect(await a.call("navigate", {}, call())).toMatchObject({
      content: [{ text: "navigate for kx-a" }],
    });
    expect(await b.call("snapshot", {}, call())).toMatchObject({
      content: [{ text: "snapshot for kx-b" }],
    });
    expect(r.fake.calls.map((c) => [c.tool, c.session])).toEqual([
      ["navigate", "kx-a"],
      ["snapshot", "kx-b"],
    ]);
    // The record is the node's: closed to others.
    const record = await readSidecarHost(r.base, r.key);
    expect(record?.connector).toBe("browser");
    expect(statSync(join(sidecarHostDir(r.base), `${r.key}.json`)).mode & 0o077).toBe(0);
    // A session that goes leaves the host: the sidecar is told, and goes on for the other.
    await a.stop();
    await new Promise((res) => setTimeout(res, 200));
    expect(r.fake.ended).toEqual(["kx-a"]);
    expect(await b.call("snapshot", {}, call())).toBeDefined();
    await b.stop();
  });

  test("wsbr_what_only_a_session_can_do_goes_back_to_the_session_that_called", async () => {
    const r = await rig();
    const a = r.client("kx-a", true);
    expect(await a.call("keep", {}, call())).toEqual({ kept: { id: "kx-a:a.png:3" } });
    await a.stop();
  });

  test("wsbr_a_cancelled_call_is_cancelled_in_the_host", async () => {
    const r = await rig();
    const a = r.client("kx-a");
    const abort = new AbortController();
    const going = a.call("slow", {}, call(abort.signal));
    await new Promise((res) => setTimeout(res, 200));
    abort.abort();
    await expect(going).rejects.toBeDefined();
    await a.stop();
  });

  test("wsbr_a_window_watches_through_the_host_and_a_wrong_token_is_refused", async () => {
    const r = await rig();
    const seen: ScreenOut[] = [];
    const link = await connectSidecarHostScreen({
      base: r.base,
      key: r.key,
      viewer: "w1",
      onMessage: (m) => seen.push(m),
      onClose: () => {},
    });
    expect(link).toBeDefined();
    link?.send({ t: "watch", profile: "full" });
    await new Promise((res) => setTimeout(res, 200));
    expect(seen[0]).toMatchObject({ t: "state", shared: true });
    // A person starts the browser from the window, with no session.
    expect(await link?.start()).toEqual({ ok: true });
    expect(r.fake.warmed).toBe(1);
    link?.close();
    // A link with another token never reaches the screen.
    const record = await readSidecarHost(r.base, r.key);
    const { connect } = await import("node:net");
    const closed = await new Promise<boolean>((resolve) => {
      const s = connect(record?.socket as string);
      s.on("connect", () =>
        s.write(
          `${JSON.stringify({ id: 0, m: "hello", token: "not-it-at-all-x", kind: "viewer", viewer: "w2" })}\n`,
        ),
      );
      s.on("close", () => resolve(true));
      s.on("data", () => resolve(false));
    });
    expect(closed).toBe(true);
  });

  test("wsbr_the_host_stops_once_nothing_keeps_it_for_its_idle_time", async () => {
    let now = 1_000_000;
    const r = await rig({ idle_stop_s: 60, now: () => now });
    const a = r.client("kx-a");
    await a.call("navigate", {}, call());
    now += 120_000;
    await r.server.look();
    // A session is connected: it is kept.
    expect(await readSidecarHost(r.base, r.key)).toBeDefined();
    await a.stop();
    await new Promise((res) => setTimeout(res, 200));
    await r.server.look();
    now += 30_000;
    await r.server.look();
    expect(await readSidecarHost(r.base, r.key)).toBeDefined();
    now += 60_000;
    await r.server.look();
    await r.server.stopped;
    expect(r.fake.stopped).toBe(true);
    expect(await readSidecarHost(r.base, r.key)).toBeUndefined();
  });

  test("wsbr_a_session_window_watches_the_workspace_screen_through_its_server", async () => {
    const r = await rig();
    const seen: { msg: ScreenOut; to?: string }[] = [];
    screenHub.connect({
      sink: (_plugin, msg, to) => seen.push({ msg, ...(to === undefined ? {} : { to }) }),
    });
    screenHub.relay("browser-relay", (viewer, onMessage, onClose) =>
      connectSidecarHostScreen({
        base: r.base,
        key: r.key,
        viewer: `kx-a/${viewer}`,
        onMessage,
        onClose,
      }),
    );
    screenHub.fromWindow("browser-relay", "v1", { t: "watch", profile: "full" });
    await new Promise((res) => setTimeout(res, 300));
    // The window of the session gets the workspace's screen, to it alone.
    expect(seen[0]).toMatchObject({ msg: { t: "state", shared: true }, to: "v1" });
    screenHub.fromWindow("browser-relay", "v1", { t: "watch", profile: "off" });
    await new Promise((res) => setTimeout(res, 200));
    expect(r.screen.keeps().watched).toBe(false);
  });

  test("wsbr_one_host_serves_a_workspace_a_second_one_goes", async () => {
    const r = await rig();
    const second = new SidecarHostServer({
      base: r.base,
      key: r.key,
      connector: "browser",
      project: "projects/p",
      workspace: "/work/ws",
      build: "test",
      lifetime: { idle_stop_s: 60, keep_while: ["session"] },
      sidecar: async () => r.fake,
    });
    // The first serves: the second does not take its record or its socket.
    expect(await second.start()).toBe(false);
    const record = await readSidecarHost(r.base, r.key);
    expect(record?.pid).toBe(process.pid);
    const a = r.client("kx-a");
    expect(await a.call("navigate", {}, call())).toBeDefined();
    await a.stop();
  });

  test("wsbr_a_start_that_fails_says_why_and_the_host_goes", async () => {
    const r = await rig();
    r.fake.warm = async () => {
      throw new Error('connector "browser" is not ready here');
    };
    const link = await connectSidecarHostScreen({
      base: r.base,
      key: r.key,
      viewer: "w1",
      onMessage: () => {},
      onClose: () => {},
    });
    const started = await link?.start();
    expect(started).toMatchObject({ ok: false, message: expect.stringContaining("not ready") });
    await new Promise((res) => setTimeout(res, 200));
    // No session uses it: the window shows the browser stopped, and Start again.
    expect(await readSidecarHost(r.base, r.key)).toBeUndefined();
  });
});
