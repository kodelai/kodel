/**
 * The bundled browser plugin (docs/plans/browser_design.md, stage 1): its sidecar installed for real (Playwright MCP and
 * a headless Chromium, from the network), then driven by an agent's calls against a local site, in the `none` and the
 * `disk` sandbox. Slow and online: runs only with KODEL_TEST_BROWSER=1 (and a Node 25+), skipped otherwise.
 */
import { afterAll, beforeAll, expect } from "bun:test";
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
const maybe = ON ? test25 : test25.skip;

const top = realpathSync(mkdtempSync(join(tmpdir(), "browser-plugin-")));
const base = join(top, "state");
const work = join(top, "work");
let site: Server;
let url = "";

const PAGE = `<!doctype html><title>Kodel test</title>
<h1 id="h">Hello from the dev server</h1>
<button onclick="document.getElementById('h').textContent='Clicked'">Press</button>
<button onclick="const w = window.open('/popup'); ">Popup</button>`;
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
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/popup" ? POPUP : req.url === "/api" ? "ok" : PAGE);
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const address = site.address();
  url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/`;
});
afterAll(async () => {
  await stopSidecars();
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

async function connect(
  session: string,
  sandbox: () => ProcessSandbox,
  attach?: SidecarSession["attach"],
) {
  if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
  const inspected = await inspectToolsPlugin("browser", entry.transport, base);
  return connectToolsPlugin({
    id: "browser",
    entry,
    base,
    approved: pluginConfigHash(entry, inspected),
    project: "p",
    sandbox,
    pool: new PluginProcessPool(),
    sidecar:
      attach === undefined
        ? { session, workspace: work, inRun: false }
        : { session, workspace: work, inRun: true, attach },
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
        // Stopped with the session.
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
      expect(await until((m) => m.t === "pages")).toBe(true);
      // The person takes it: the agent's calls that touch it are refused, the rest pass.
      screenHub.fromWindow("browser", "w1", { t: "take" });
      const refused = await c.callTool("navigate", { url }, call);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("SCREEN_HELD_BY_PERSON");
      expect(text(await c.callTool("state", {}, call))).toContain(
        "The person is using the browser",
      );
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
      const state = text(await c.callTool("state", {}, call));
      expect(state).toContain("You use the browser");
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
      const c = await connectToolsPlugin({
        id: "browser",
        entry: limited,
        base,
        approved: pluginConfigHash(limited, inspected),
        project: "p",
        sandbox: () => noneSandbox,
        pool: new PluginProcessPool(),
        sidecar: { session: "kx-egress", workspace: work, inRun: false },
      });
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
      const c = await connectToolsPlugin({
        id: "browser",
        entry: watching,
        base,
        approved: pluginConfigHash(watching, inspected),
        project: "p",
        sandbox: () => disk,
        pool: new PluginProcessPool(),
        sidecar: { session: "kw-login", workspace: work, inRun: true },
      });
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
      const refused = await c.callTool("navigate", { url: watched }, step("two"));
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("only while the person watches");
      await stopSidecars();
    },
    300_000,
  );
});
