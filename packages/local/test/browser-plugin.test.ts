/**
 * The bundled browser plugin (docs/plans/browser_design.md, stage 1): its sidecar installed for real (Playwright MCP and
 * a headless Chromium, from the network), then driven by an agent's calls against a local site, in the `none` and the
 * `disk` sandbox. Slow and online: runs only with KODEL_TEST_BROWSER=1 (and a Node 25+), skipped otherwise.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry, ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  bundledPluginsDir,
  connectToolsPlugin,
  createSandbox,
  endSidecarSteps,
  inspectToolsPlugin,
  installSidecar,
  keepVerifiedCopy,
  listSidecarLogins,
  pluginConfigHash,
  Screen,
  SidecarHostServer,
  type SidecarSession,
  screenHub,
  setEgressJournal,
  sidecarInstallProblem,
  stopSidecars,
} from "../src";
import { PluginProcessPool } from "../src/plugins/pool";
import { noneSandbox } from "../src/sandbox";
import { describe25, NODE25, test25 } from "./helpers/node25";

const ON = process.env.KODEL_TEST_BROWSER === "1" && NODE25 !== undefined;
if (!ON)
  console.log("skipped: the browser plugin's tests download a browser (KODEL_TEST_BROWSER=1)");
const maybe = ON ? test25 : test.skip;

const top = realpathSync(mkdtempSync(join(tmpdir(), "browser-plugin-")));
const base = join(top, "state");
const work = join(top, "work");
let site: Server;
let url = "";

const PAGE = `<!doctype html><title>Kodel test</title>
<h1 id="h">Hello from the dev server</h1>
<button onclick="document.getElementById('h').textContent='Clicked'">Press</button>
<button onclick="const w = window.open('/popup'); ">Popup</button>`;
const WIDE = `<!doctype html><title>Wide</title><body style="margin:0"><div style="width:1000px">wide</div>`;
const POPUP = `<!doctype html><title>Popup</title><script>alert("stuck?")</script><p>popup</p>`;
// The secrets are put together in the page's script, so only the request (never the page's own text) holds them whole.
const SIGNED = `<!doctype html><title>Signed in</title><p id="s">ready</p>
<button onclick="fetch('/api', { method: 'POST', body: 'body-' + 'secret-xyz', headers: { Authorization: 'Bearer auth-' + 'secret-xyz' } }).then(() => { document.getElementById('s').textContent = 'Sent' })">Send</button>`;

beforeAll(async () => {
  mkdirSync(base, { recursive: true });
  mkdirSync(work, { recursive: true });
  site = createServer((req, res) => {
    if (req.url === "/signed") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=cookie-secret-xyz" });
      res.end(SIGNED);
      return;
    }
    if (req.url === "/whoami") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>Who</title><p>${/sid=/.test(req.headers.cookie ?? "") ? "signed in" : "signed out"}</p>`,
      );
      return;
    }
    if (req.url === "/form") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>Form</title><input id="pw" type="password" aria-label="Password"><button onclick="fetch('/api',{headers:{authorization:'Bearer token-secret-123'}}).then(r=>r.text()).then(t=>{document.title=t;console.log('fetched '+t)})">Go</button>`,
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/popup"
        ? POPUP
        : req.url === "/api"
          ? "real api"
          : req.url === "/wide"
            ? WIDE
            : PAGE,
    );
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const address = site.address();
  url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/`;
});
afterAll(async () => {
  await stopSidecars();
  await stopHosts();
  site?.close();
  rmSync(top, { recursive: true, force: true });
});

const entry: CatalogEntry = {
  transport: { kind: "plugin", from: join(bundledPluginsDir(), "browser"), options: {} },
};
const call = { signal: new AbortController().signal, timeoutMs: 120_000 };
type Answer = { content?: unknown[]; isError?: boolean };
const text = (r: Answer) =>
  (r.content ?? [])
    .map((c) => (c as { text?: string }).text ?? `[${(c as { type: string }).type}]`)
    .join("\n");

/** The hosts of the workspace's browser the tests started, in this process (`kodel sidecar-host` in a node). */
const hosts = new Map<string, SidecarHostServer>();
async function stopHosts(): Promise<void> {
  await Promise.all([...hosts.values()].map((h) => h.stop("the test ended")));
  hosts.clear();
}

/** The host of the workspace's browser, as `kodel sidecar-host` runs it, in this process. */
async function startHost(
  key: string,
  sandbox: () => ProcessSandbox,
  e: CatalogEntry,
  lifetime = { idle_stop_s: 1800, keep_while: ["session", "watched", "held", "asked"] as const },
): Promise<void> {
  if (hosts.has(key) || e.transport.kind !== "plugin") return;
  let server: SidecarHostServer | undefined;
  const screen = new Screen("browser", {
    shared: true,
    sink: (_p, msg, to) => server?.screenSink(msg, to),
  });
  const inspected = await inspectToolsPlugin("browser", e.transport, base);
  const conn = (await connectToolsPlugin({
    id: "browser",
    entry: e,
    base,
    approved: pluginConfigHash(e, inspected),
    project: "p",
    sandbox,
    pool: new PluginProcessPool(),
    sidecar: {
      session: `ws-${key}`,
      workspace: work,
      inRun: false,
      host: { screen, key },
      attach: async (run, file, from) =>
        (await server?.askSession(from, "attach", {
          run,
          file: {
            name: file.name,
            mime: file.mime,
            bytes: Buffer.from(file.bytes).toString("base64"),
          },
        })) as { id: string },
      ask: async (run, request, from) => {
        await server?.askSession(from, "ask", { run, request });
      },
    },
  })) as unknown as { workspaceSidecar(): ReturnType<SidecarHostServer["askSession"]> };
  server = new SidecarHostServer({
    base,
    key,
    connector: "browser",
    project: "p",
    workspace: work,
    build: "test",
    screen,
    lifetime: { idle_stop_s: lifetime.idle_stop_s, keep_while: [...lifetime.keep_while] },
    sidecar: () => conn.workspaceSidecar() as never,
  });
  hosts.set(key, server);
  await server.start();
}

// Each test begins with no browser of the workspace running (a host of another sandbox's would serve it).
beforeEach(async () => {
  await stopSidecars();
  await stopHosts();
  rmSync(join(base, "secrets", "sidecars"), { recursive: true, force: true });
});

async function connect(
  session: string,
  sandbox: () => ProcessSandbox,
  attach?: SidecarSession["attach"],
  e: CatalogEntry = entry,
  inRun = attach !== undefined,
) {
  if (e.transport.kind !== "plugin") throw new Error("not a plugin");
  const inspected = await inspectToolsPlugin("browser", e.transport, base);
  const spawnHost = (_connector: string, key: string) => void startHost(key, sandbox, e);
  return connectToolsPlugin({
    id: "browser",
    entry: e,
    base,
    approved: pluginConfigHash(e, inspected),
    project: "p",
    sandbox,
    pool: new PluginProcessPool(),
    sidecar:
      attach === undefined
        ? { session, workspace: work, inRun, spawnHost }
        : { session, workspace: work, inRun, attach, spawnHost },
  });
}

/** The Chromium processes of the install, with their arguments. */
const chromiums = (): string[] =>
  execFileSync("ps", ["-axo", "args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(join(base, "plugins", "install")) && line.includes("headless"));

describe25("the bundled browser plugin", () => {
  maybe(
    "browser_is_unavailable_until_the_person_installs_it",
    async () => {
      const c = await connect("kx-none0", () => noneSandbox);
      const r = await c.callTool("navigate", { url }, call);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(
        /not installed: the person installs it \(kodel plugin sidecar install browser\)/,
      );
    },
    60_000,
  );

  maybe(
    "browser_install_is_checked_by_sha256",
    async () => {
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("browser", entry.transport, base);
      const root = await keepVerifiedCopy(base, inspected);
      const decl = inspected.manifest.sidecar;
      if (decl === undefined) throw new Error("no sidecar");
      const lines: string[] = [];
      await installSidecar({
        base,
        plugin: "browser",
        code: inspected.tree.hash,
        root,
        decl,
        sandbox: noneSandbox,
        onLine: (l) => lines.push(l),
      });
      expect(
        await sidecarInstallProblem({ base, plugin: "browser", code: inspected.tree.hash, decl }),
      ).toBeUndefined();
    },
    900_000,
  );

  for (const mode of ["none", "disk"] as const) {
    maybe(
      `browser_drives_a_page_in_the_${mode}_sandbox`,
      async () => {
        const sandbox =
          mode === "none"
            ? noneSandbox
            : createSandbox({
                settings: { mode: "disk", read_paths: [], write_paths: [] },
                stateBase: base,
                // The test setup pins KODEL_SANDBOX to none: this one is disk for real.
                env: { ...process.env, KODEL_SANDBOX: "disk" },
              });
        const c = await connect(`kx-${mode}`, () => sandbox);
        expect(text(await c.callTool("navigate", { url }, call))).toContain(
          "Hello from the dev server",
        );
        const snap = text(await c.callTool("snapshot", {}, call));
        const ref = /button "Press" \[ref=(e\d+)\]/.exec(snap)?.[1];
        expect(ref).toBeDefined();
        await c.callTool("click", { element: "Press", target: ref }, call);
        expect(text(await c.callTool("snapshot", {}, call))).toContain("Clicked");
        const shot = await c.callTool("take_screenshot", { type: "png" }, call);
        expect((shot.content ?? []).some((p) => (p as { type: string }).type === "image")).toBe(
          true,
        );
        // A popup that opens with an alert does not hold the call to its deadline.
        const popup = /button "Popup" \[ref=(e\d+)\]/.exec(snap)?.[1];
        const started = Date.now();
        await c.callTool("click", { element: "Popup", target: popup }, call);
        expect(Date.now() - started).toBeLessThan(30_000);
        // Only a site: never a file of the machine, also not through view-source.
        for (const bad of [
          "file:///etc/passwd",
          "view-source:file:///etc/passwd",
          "chrome://version",
        ]) {
          const r = await c.callTool("navigate", { url: bad }, call);
          expect(r.isError).toBe(true);
          expect(text(r)).toContain("Only http and https pages");
        }
        // Code in the page is never served, nor a tool the manifest does not list.
        const evaluate = await c
          .callTool("evaluate", { function: "() => document.cookie" }, call)
          .catch((e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
        expect(evaluate.isError).toBe(true);
        // Chromium is driven over a pipe: no debugging port.
        const running = chromiums();
        expect(running.length).toBeGreaterThan(0);
        expect(running.some((a) => a.includes("--remote-debugging-pipe"))).toBe(true);
        expect(running.some((a) => /--remote-debugging-port(?!=0\b)/.test(a))).toBe(false);
        await stopSidecars();
        // The workspace's browser outlives the session, and goes with its host.
        await new Promise((r) => setTimeout(r, 500));
        expect(chromiums().length).toBeGreaterThan(0);
        await stopHosts();
        await new Promise((r) => setTimeout(r, 1_000));
        expect(chromiums()).toEqual([]);
      },
      300_000,
    );
  }

  maybe(
    "browser_keeps_a_trace_of_the_step_without_its_secrets",
    async () => {
      const kept: { name: string; bytes: Uint8Array; step?: string }[] = [];
      const c = await connect(
        "kw-trace",
        () => noneSandbox,
        async (run, file) => {
          kept.push({
            name: file.name,
            bytes: file.bytes,
            ...(run?.step === undefined ? {} : { step: run.step }),
          });
          return { id: `${file.name}@1` };
        },
      );
      const on = { ...call, run: { id: "r_trace", attempt: 1, step: "check-ui" } };
      expect(text(await c.callTool("navigate", { url: `${url}signed` }, on))).toContain("ready");
      const snap = text(await c.callTool("snapshot", {}, on));
      const send = /button "Send" \[ref=(e\d+)\]/.exec(snap)?.[1];
      await c.callTool("click", { element: "Send", target: send }, on);
      await c.callTool("wait_for", { text: "Sent" }, on);
      // The step is handed in: its trace is kept before its checks.
      await endSidecarSteps({ run_id: "r_trace", node_slug: "check-ui", attempt: 1 });
      expect(kept.map((k) => [k.name, k.step])).toEqual([["trace-check-ui.zip", "check-ui"]]);
      const file = join(top, "trace.zip");
      writeFileSync(file, kept[0]?.bytes ?? new Uint8Array());
      if (process.env.KEEP_TRACE)
        writeFileSync(process.env.KEEP_TRACE, kept[0]?.bytes ?? new Uint8Array());
      const all = execFileSync("unzip", ["-p", file], { maxBuffer: 256 * 1024 * 1024 }).toString(
        "latin1",
      );
      expect(all).toContain("/api");
      for (const secret of ["cookie-secret-xyz", "auth-secret-xyz", "body-secret-xyz"]) {
        expect(all).not.toContain(secret);
      }
      await stopSidecars();
    },
    300_000,
  );

  maybe(
    "browser_a_person_watches_takes_and_gives_back_the_screen",
    async () => {
      const seen: { t: string; [k: string]: unknown }[] = [];
      screenHub.connect({ sink: (_plugin, msg) => seen.push(msg as never) });
      const c = await connect("kx-screen", () => noneSandbox);
      expect(text(await c.callTool("navigate", { url }, call))).toContain(
        "Hello from the dev server",
      );
      const until = async (what: (m: { t: string }) => boolean, ms = 15_000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (seen.some(what)) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };
      // Nothing is cast before a window watches.
      expect(seen.some((m) => m.t === "frame")).toBe(false);
      screenHub.fromWindow("browser", "w1", { t: "watch", profile: "full" });
      expect(await until((m) => m.t === "frame")).toBe(true);
      const frame = seen.find((m) => m.t === "frame") as unknown as {
        jpeg: string;
        w: number;
        seq: number;
      };
      expect(Buffer.from(frame.jpeg, "base64").subarray(0, 3)).toEqual(
        Buffer.from([0xff, 0xd8, 0xff]),
      );
      expect(frame.w).toBe(1280);
      screenHub.fromWindow("browser", "w1", { t: "ack", seq: frame.seq });
      // A window is told the pages as it begins to watch (the state), then each change.
      expect(await until((m) => m.t === "state" || m.t === "pages")).toBe(true);
      // The person takes it: the agent's calls that touch it are refused, the rest pass.
      screenHub.fromWindow("browser", "w1", { t: "take" });
      // A page the person drives is laid out at the window's size; an agent's is not.
      const frameOf = async (w: number) => {
        const end = Date.now() + 15_000;
        while (Date.now() < end) {
          for (const m of seen.filter((x) => x.t === "frame"))
            screenHub.fromWindow("browser", "w1", { t: "ack", seq: Number(m.seq) });
          if (seen.some((m) => m.t === "frame" && m.w === w)) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };
      screenHub.fromWindow("browser", "w1", { t: "input", e: { kind: "size", w: 900, h: 700 } });
      expect(await frameOf(900)).toBe(true);
      // A page wider than the window is laid out at its width with the window's proportions: shrunk, not cut off.
      screenHub.fromWindow("browser", "w1", { t: "input", e: { kind: "size", w: 400, h: 700 } });
      expect(await frameOf(400)).toBe(true);
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "navigate", url: new URL("/wide", url).href },
      });
      expect(await frameOf(1000)).toBe(true);
      expect(seen.some((m) => m.t === "frame" && m.w === 1000 && m.h === 1750)).toBe(true);
      screenHub.fromWindow("browser", "w1", { t: "input", e: { kind: "navigate", url } });
      screenHub.fromWindow("browser", "w1", { t: "input", e: { kind: "size", w: 900, h: 700 } });
      expect(await frameOf(900)).toBe(true);
      const refused = await c.callTool("navigate", { url }, call);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("SCREEN_HELD_BY_PERSON");
      expect(text(await c.callTool("state", {}, call))).toContain("the person drives it now");
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "navigate", url: `${url}#by-person` },
      });
      await new Promise((r) => setTimeout(r, 500));
      // The toolbar: a new page, back to the first, history, and closing the new one.
      const pagesNow = () =>
        [...seen].reverse().find((m) => m.t === "pages") as
          | { list: { id: string; url?: string }[]; active: string }
          | undefined;
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "new_page", url: `${url}#second` },
      });
      expect(await until(() => (pagesNow()?.list.length ?? 0) === 2)).toBe(true);
      const second = pagesNow();
      expect(second?.list.find((p) => p.id === second.active)?.url).toContain("#second");
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "navigate", url: `${url}#third` },
      });
      expect(
        await until(() => pagesNow()?.list.some((p) => p.url?.includes("#third")) ?? false),
      ).toBe(true);
      screenHub.fromWindow("browser", "w1", { t: "input", e: { kind: "history", go: "back" } });
      expect(
        await until(
          () =>
            pagesNow()
              ?.list.find((p) => p.id === pagesNow()?.active)
              ?.url?.endsWith("#second") ?? false,
        ),
      ).toBe(true);
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "close_page", id: second?.active ?? "" },
      });
      expect(await until(() => (pagesNow()?.list.length ?? 0) === 1)).toBe(true);
      // The last page stays.
      screenHub.fromWindow("browser", "w1", {
        t: "input",
        e: { kind: "close_page", id: pagesNow()?.active ?? "" },
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(pagesNow()?.list.length).toBe(1);
      screenHub.fromWindow("browser", "w1", { t: "give", note: "done" });
      // Given back: the agent's page is at its own size again.
      seen.splice(0);
      expect(await frameOf(1280)).toBe(true);
      const state = text(await c.callTool("state", {}, call));
      expect(state).toContain("(yours)");
      expect(state).not.toContain("the person drives");
      expect(state).toContain("#by-person");
      expect(text(await c.callTool("snapshot", {}, call))).toContain("Hello from the dev server");
      screenHub.fromWindow("browser", "w1", { t: "watch", profile: "off" });
      await stopSidecars();
    },
    300_000,
  );

  maybe(
    "browser_goes_out_only_through_its_proxy_to_the_hosts_the_person_allows",
    async () => {
      const refused: string[] = [];
      setEgressJournal((r) => refused.push(`${r.plugin} ${r.host}:${r.port}`));
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const limited: CatalogEntry = {
        transport: { ...entry.transport, options: { allowed_hosts: "docs.example.org" } },
      };
      if (limited.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("browser", limited.transport, base);
      void inspected;
      const c = await connect("kx-egress", () => noneSandbox, undefined, limited);
      // The workspace's own dev server, on the loopback, goes directly.
      expect(text(await c.callTool("navigate", { url }, call))).toContain(
        "Hello from the dev server",
      );
      // A host the person did not allow is refused by the proxy, and said in the journal.
      const out = await c.callTool("navigate", { url: "http://example.com/secret?q=1" }, call);
      expect(text(out)).toMatch(
        /ERR_TUNNEL_CONNECTION_FAILED|ERR_HTTP_RESPONSE_CODE_FAILURE|403|ERR_/,
      );
      expect(refused).toContain("browser example.com:80");
      expect(refused.join(" ")).not.toContain("secret");
      await stopSidecars();
    },
    300_000,
  );

  maybe(
    "browser_keeps_a_sign_in_the_person_saved_and_opens_watched_hosts_only_when_watched",
    async () => {
      const disk = createSandbox({
        settings: { mode: "disk", read_paths: [], write_paths: [] },
        stateBase: base,
        // The test setup pins KODEL_SANDBOX to none: this one is disk for real.
        env: { ...process.env, KODEL_SANDBOX: "disk" },
      });
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const watching: CatalogEntry = {
        transport: { ...entry.transport, options: { watch_hosts: "localhost" } },
      };
      if (watching.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("browser", watching.transport, base);
      const seen: { t: string; [k: string]: unknown }[] = [];
      screenHub.connect({ sink: (_p, msg) => seen.push(msg as never) });
      void inspected;
      const c = await connect("kw-login", () => disk, undefined, watching, true);
      const step = (slug: string) => ({ ...call, run: { id: "r_login", attempt: 1, step: slug } });
      // The page signs the browser in (a cookie of its host).
      expect(text(await c.callTool("navigate", { url: `${url}signed` }, step("one")))).toContain(
        "ready",
      );
      expect(text(await c.callTool("navigate", { url: `${url}whoami` }, step("one")))).toContain(
        "signed in",
      );
      screenHub.fromWindow("browser", "w9", { t: "watch", profile: "full" });
      await new Promise((r) => setTimeout(r, 500));
      // Only the person keeps a sign-in, while they drive.
      screenHub.fromWindow("browser", "w9", { t: "login" });
      await new Promise((r) => setTimeout(r, 300));
      expect(seen.filter((m) => m.t === "login").at(-1)).toMatchObject({ saved: false });
      screenHub.fromWindow("browser", "w9", { t: "take" });
      screenHub.fromWindow("browser", "w9", { t: "login" });
      await new Promise((r) => setTimeout(r, 1_500));
      expect(seen.filter((m) => m.t === "login").at(-1)).toMatchObject({
        domain: "127.0.0.1",
        saved: true,
      });
      screenHub.fromWindow("browser", "w9", { t: "give" });
      const kept = await listSidecarLogins({ base, project: "p", plugin: "browser" });
      expect(kept.map((k) => k.domain)).toEqual(["127.0.0.1"]);
      // The next step begins clean but for what the person kept: signed in.
      expect(text(await c.callTool("navigate", { url: `${url}whoami` }, step("two")))).toContain(
        "signed in",
      );
      // A watched host opens only while someone watches.
      const watched = `http://localhost:${new URL(url).port}/whoami`;
      expect(text(await c.callTool("navigate", { url: watched }, step("two")))).toContain("Who");
      screenHub.fromWindow("browser", "w9", { t: "watch", profile: "off" });
      // The window leaves the workspace's host over its link: a moment later nobody watches.
      await new Promise((r) => setTimeout(r, 300));
      const refused = await c.callTool("navigate", { url: watched }, step("two"));
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("only while the person watches");
      await stopSidecars();
    },
    300_000,
  );

  maybe(
    "wsbr_two_sessions_share_the_workspace_browser_and_its_sign_in_each_in_pages_of_its_own",
    async () => {
      const a = await connect("kx-wa", () => noneSandbox);
      const b = await connect("kx-wb", () => noneSandbox);
      expect(text(await a.callTool("navigate", { url: `${url}signed` }, call))).toContain("ready");
      // B finds the browser signed in by A, in a page of its own.
      expect(text(await b.callTool("navigate", { url: `${url}whoami` }, call))).toContain(
        "signed in",
      );
      const tabsOfB = text(await b.callTool("tabs", { action: "list" }, call));
      expect(tabsOfB).toContain("whoami");
      expect(tabsOfB).not.toContain("signed");
      const state = text(await b.callTool("state", {}, call));
      expect(state).toMatch(/\(yours\).*whoami/);
      expect(state).toMatch(/\(session kx-wa's\).*signed/);
      // A goes: its page stays, nobody's, and B takes it only by asking.
      await stopSidecars();
      const b2 = await connect("kx-wb", () => noneSandbox);
      await new Promise((r) => setTimeout(r, 300));
      const after = text(await b2.callTool("state", {}, call));
      const free = /- (p\d+) \(free\)/.exec(after)?.[1];
      expect(free).toBeDefined();
      expect(text(await b2.callTool("take_tab", { page: free }, call))).toContain("is yours now");
      expect(text(await b2.callTool("snapshot", {}, call))).toContain("Signed in");
      // The browser outlived the sessions: its host still runs.
      expect(hosts.size).toBe(1);
    },
    300_000,
  );

  maybe(
    "wsbr_the_agents_tools_show_files_hide_secrets_and_mock_only_its_own_pages",
    async () => {
      const shown: { name: string; mime: string; size: number }[] = [];
      const attach: SidecarSession["attach"] = async (_run, file) => {
        shown.push({ name: file.name, mime: file.mime, size: file.bytes.length });
        return { id: file.name };
      };
      // A session with no run: what it shows goes to its chat.
      const a = await connect("kx-show", () => noneSandbox, attach, entry, false);
      const b = await connect("kx-other", () => noneSandbox);
      expect(text(await a.callTool("start_video", {}, call))).toContain("started");
      await a.callTool("navigate", { url: `${url}form` }, call);
      // A screenshot the person asked for is shown them; another only named, never given as text.
      expect(text(await a.callTool("take_screenshot", { attach: true }, call))).toContain(
        "shown to the person",
      );
      expect(shown.at(-1)).toMatchObject({ mime: "image/png" });
      const quiet = text(await a.callTool("take_screenshot", {}, call));
      expect(quiet).toContain("attach: true");
      expect(quiet).not.toContain("PNG");
      expect(shown).toHaveLength(1);
      // A recording would take every page of the shared browser: refused there.
      expect(text(await a.callTool("start_recording", {}, call))).toContain("clean browser");
      // A password typed in a field is in no answer, a snapshot's included.
      const snap = text(await a.callTool("snapshot", {}, call));
      const pw = /textbox "Password" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? "";
      const go = /button "Go" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? "";
      await a.callTool("type", { target: pw, element: "Password", text: "hunter2-secret" }, call);
      const typed = text(await a.callTool("snapshot", {}, call));
      expect(typed).toContain("[hidden]");
      expect(typed).not.toContain("hunter2-secret");
      await a.callTool("click", { target: go, element: "Go" }, call);
      // The network log has no header that signs anyone in.
      await new Promise((r) => setTimeout(r, 500));
      const list = text(await a.callTool("network_requests", {}, call));
      const index = Number(/(\d+)\.[^\n]*\/api/.exec(list)?.[1]);
      expect(index).toBeGreaterThan(0);
      const one = text(await a.callTool("network_request", { index }, call));
      expect(one).toContain("[hidden]");
      expect(one).not.toContain("token-secret-123");
      // A request's body (what a form sent) is never given.
      const body = await a.callTool("network_request", { index, part: "request-body" }, call);
      expect(text(body)).toContain("not given");
      // Logs and a video are shown as files.
      await a.callTool("console_messages", { attach: true }, call);
      expect(shown.at(-1)?.mime).toBe("text/plain");
      expect(text(await a.callTool("stop_video", { attach: true }, call))).toContain(
        "shown to the person",
      );
      expect(shown.at(-1)?.mime).toMatch(/^video\//);
      // A page made up by the agent is for the dev server only: elsewhere it would run in that site's origin.
      await a.callTool(
        "route",
        { pattern: "**/kodel-test.invalid/**", body: "<p>made up</p>", content_type: "text/html" },
        call,
      );
      await a.callTool("navigate", { url: "http://kodel-test.invalid/x" }, call);
      expect(text(await a.callTool("snapshot", {}, call))).not.toContain("made up");
      // A mock of one session's is of its pages only.
      await a.callTool("route", { pattern: "**/api", body: "mocked api" }, call);
      await a.callTool("navigate", { url: `${url}api` }, call);
      expect(text(await a.callTool("snapshot", {}, call))).toContain("mocked api");
      await b.callTool("navigate", { url: `${url}api` }, call);
      expect(text(await b.callTool("snapshot", {}, call))).toContain("real api");
      // Offline would be every session's: refused in the workspace's browser.
      const offline = await a.callTool("network_state_set", { state: "offline" }, call);
      expect(text(offline)).toContain("clean browser");
    },
    300_000,
  );

  maybe(
    "wsbr_a_step_that_asks_for_a_clean_browser_gets_one_and_the_shared_one_stays_signed_in",
    async () => {
      const kept: string[] = [];
      const attach: SidecarSession["attach"] = async (_run, file) => {
        kept.push(file.name);
        return { id: file.name };
      };
      const c = await connect("kw-fresh", () => noneSandbox, attach);
      const step = (slug: string) => ({ ...call, run: { id: "r_fresh", attempt: 1, step: slug } });
      // In a step's clean browser a recording works, and what was typed is not in its code.
      const rec = async () => {
        await c.callTool("navigate", { url: `${url}form` }, step("rec"));
        await c.callTool("fresh", {}, step("rec"));
        await c.callTool("navigate", { url: `${url}form` }, step("rec"));
        expect(text(await c.callTool("start_recording", {}, step("rec")))).toContain("started");
        const snap = text(await c.callTool("snapshot", {}, step("rec")));
        const pw = /textbox "Password" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? "";
        await c.callTool(
          "type",
          { target: pw, element: "Password", text: "hunter2-secret" },
          step("rec"),
        );
        const recorded = text(await c.callTool("stop_recording", {}, step("rec")));
        expect(recorded).toContain("<typed>");
        expect(recorded).not.toContain("hunter2-secret");
      };
      expect(text(await c.callTool("navigate", { url: `${url}signed` }, step("one")))).toContain(
        "ready",
      );
      // The agent asks for a clean browser: signed out there.
      expect(text(await c.callTool("fresh", {}, step("one")))).toContain("clean browser");
      expect(text(await c.callTool("navigate", { url: `${url}whoami` }, step("one")))).toContain(
        "signed out",
      );
      await endSidecarSteps({ run_id: "r_fresh", node_slug: "one", attempt: 1 });
      // The next step is back in the workspace's browser, signed in.
      expect(text(await c.callTool("navigate", { url: `${url}whoami` }, step("two")))).toContain(
        "signed in",
      );
      expect(kept.some((n) => n.startsWith("trace-one"))).toBe(true);
      await endSidecarSteps({ run_id: "r_fresh", node_slug: "two", attempt: 1 });
      await rec();
      await endSidecarSteps({ run_id: "r_fresh", node_slug: "rec", attempt: 1 });
    },
    300_000,
  );

  maybe(
    "wsbr_the_browser_comes_back_signed_in_with_its_pages_after_a_restart",
    async () => {
      // Not in none: there nothing is fenced from the agent, so no cookie is written for a restart.
      const disk = createSandbox({
        settings: { mode: "disk", read_paths: [], write_paths: [] },
        stateBase: base,
        env: { ...process.env, KODEL_SANDBOX: "disk" },
      });
      const c = await connect("kx-back", () => disk);
      expect(text(await c.callTool("navigate", { url: `${url}signed` }, call))).toContain("ready");
      await c.callTool("navigate", { url: `${url}whoami` }, call);
      // The host goes (a machine's restart); the next call starts it again.
      await stopSidecars();
      await stopHosts();
      const again = await connect("kx-back", () => disk);
      const state = text(await again.callTool("state", {}, call));
      expect(state).toContain("started again");
      // Its pages come back nobody's: the session takes its own again.
      const back = /- (p\d+) \(free\)[^\n]*whoami/.exec(state)?.[1];
      expect(back).toBeDefined();
      expect(text(await again.callTool("take_tab", { page: back }, call))).toContain(
        "is yours now",
      );
      expect(text(await again.callTool("snapshot", {}, call))).toContain("signed in");
    },
    300_000,
  );
});
