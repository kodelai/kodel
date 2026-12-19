/** The plugin catalog's routes (TASK-Y5R7, task 2.4): the list, a plugin, its texts and its pictures, read only. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CatalogStore, NodeCatalog } from "@kodel-ai/local";
import { CATALOG_REF, type CatalogIndex, shownKey } from "@kodel-ai/pipeline-core/registry";
import { nodeCatalogApi } from "../src/web/catalog";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodeInstalled } from "../src/web/installed";
import { sourceOf } from "./web-source";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/registry-formats/v1/", import.meta.url));
const BASE = "https://catalog.test/plugins/v1/";
const HOST = "127.0.0.1:4317";
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let state: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-y5r7-routes-"));
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
});

async function setup() {
  const store = new CatalogStore({
    base: state,
    environment: { KODEL_CATALOG_URL: `${BASE}index.json` },
    fetch: async (url) => {
      try {
        return new Response(readFileSync(join(FIXTURE, url.slice(BASE.length))));
      } catch {
        return new Response("", { status: 404 });
      }
    },
  });
  await store.refresh();
  const api = nodeCatalogApi({ catalog: new NodeCatalog(store), kodel: "0.4.2", base: state });
  const audit: string[] = [];
  const installed = nodeInstalled({
    base: state,
    env: { KODEL_STATE_DIR: state },
    rootOf: async () => undefined,
    kodel: "0.4.2",
    catalog: async () => (await store.read()).index,
  });
  const devices = new DeviceStore(join(state, "web"));
  const source = { ...sourceOf([{ id: "a", api: await demoApi(Date.now()) }]), catalog: () => api };
  const handler = createHandler({
    source,
    devices,
    assets: { html: "<html></html>", js: "app()", css: "body{}" },
    secureCookie: false,
    audit: (line: string) => {
      audit.push(line);
    },
    installed,
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const call = (path: string, cookie = paired?.credential ?? "") => {
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method: "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: { host: HOST, cookie: `kodel_device=${cookie}` },
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  };
  const post = (path: string, body: unknown, cookie = paired?.credential ?? "") =>
    handler.handle({
      method: "POST",
      path,
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        cookie: `kodel_device=${cookie}`,
        origin: `http://${HOST}`,
        "content-type": "application/json",
      },
      ip: "10.0.0.5",
      peer: "10.0.0.5",
      body: JSON.stringify(body),
    } as WebRequest);
  return { call, post, store, audit };
}

describe("y5r7 catalog routes", () => {
  test("y5r7_catalog_routes_answer_from_the_copy", async () => {
    const { call } = await setup();
    const list = bodyOf(await call("/v1/node/catalog"));
    expect(list.state).toBe("fresh");
    expect(list.kodel).toBe("0.4.2");
    const plugins = list.plugins as { id: string; requires_kodel?: string; can: unknown }[];
    expect(plugins.map((p) => p.id)).toEqual(["jira", "semgrep", "sentry"]);
    expect(plugins[1]?.requires_kodel).toBe("0.5");
    expect(plugins[0]?.can).toEqual({ tasks: true });

    const one = bodyOf(await call("/v1/node/catalog/jira"));
    expect((one.plugin as { versions: unknown[] }).versions).toHaveLength(2);
    expect((await call("/v1/node/catalog/nope")).status).toBe(404);

    const readme = bodyOf(await call("/v1/node/catalog/jira/text?file=readme"));
    expect(readme.markdown).toContain("# Jira");
    const changelog = bodyOf(await call("/v1/node/catalog/jira/text?file=changelog&version=1.2.0"));
    expect(changelog.markdown).toContain("## 1.2.0");
    expect((await call("/v1/node/catalog/jira/text?file=changelog&version=1.1.0")).status).toBe(
      404,
    );
    expect((await call("/v1/node/catalog/jira/text?file=../../etc/passwd")).status).toBe(400);

    const icon = (plugins[0] as unknown as { icon: string }).icon.slice(2, 66);
    const image = bodyOf(await call(`/v1/node/catalog-assets/${icon}`));
    expect(
      Buffer.from(image.png_base64 as string, "base64")
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
    // Only a hash the index names, and only a picture.
    expect((await call(`/v1/node/catalog-assets/${"0".repeat(64)}`)).status).toBe(404);
    expect((await call("/v1/node/catalog-assets/..%2Findex.json")).status).toBe(404);
    // A device only.
    expect((await call("/v1/node/catalog", "nobody")).status).toBe(401);
  });
});

describe("y5r7 install from the catalog: the route", () => {
  test("y5r7_catalog_install_route_is_the_persons_and_checks_first", async () => {
    const { call, post, store, audit } = await setup();
    const index = (await store.read()).index as CatalogIndex;
    const jira = index.plugins.find((p) => p.id === "jira");
    const latest = jira?.versions.find((v) => v.version === jira.latest);
    if (jira === undefined || latest === undefined) throw new Error("no jira");
    const body = {
      version: latest.version,
      shown: shownKey(latest.permissions),
      confirmed: false,
      options: { url: "https://acme.atlassian.net" },
      projects: [],
      replace: false,
    };
    // A device only: no cookie, no install.
    expect((await post("/v1/node/catalog/jira/install", body, "nobody")).status).toBe(401);
    // A body the node does not read, a plugin the catalog does not have, a project the node does not serve.
    expect((await post("/v1/node/catalog/jira/install", { ...body, extra: 1 })).status).toBe(400);
    expect((await post("/v1/node/catalog/nope/install", body)).status).toBe(404);
    expect(
      (await post("/v1/node/catalog/jira/install", { ...body, projects: [{ project: "zz" }] }))
        .status,
    ).toBe(404);
    // What was not shown is refused before anything is fetched or written.
    const stale = await post("/v1/node/catalog/jira/install", { ...body, shown: shownKey([]) });
    expect(stale.status).toBe(409);
    expect(String(bodyOf(stale).message)).toMatch(/changed since plugin "jira" was shown/);
    expect(audit.some((l) => /was refused: plugin_untrusted \(plugin jira\)/.test(l))).toBe(true);
    // Nothing is installed: the card says so.
    const list = bodyOf(await call("/v1/node/catalog"));
    expect(
      (list.plugins as { installed?: unknown }[]).every((p) => p.installed === undefined),
    ).toBe(true);
    expect(CATALOG_REF).toBe("catalog:kodel");
  });
});
