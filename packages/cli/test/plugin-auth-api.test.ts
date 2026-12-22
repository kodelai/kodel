/**
 * The secrets and sign-ins of a plugin of api 2 from the window and from a terminal (docs/plans/plugin_api_design.md,
 * sections 5 and 6): `/v1/projects/{id}/plugins/{plugin}/auth|secrets|sign-ins/…` and `kodel plugin options`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pluginEntriesOf,
  pluginPlace,
  readProjectSettings,
  updateProjectSettings,
} from "@kodel-ai/local";
import { redactText } from "@kodel-ai/pipeline-core";
import { formatFrom, TRUST_RECORD_VERSION } from "@kodel-ai/pipeline-core/plugins";
import { runCli } from "../src/cli";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins } from "../src/web/plugins";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let state: string;
let root: string;
let folder: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-papi2auth-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-papi2auth-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  folder = join(state, "src", "weather");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.ts"), "export default {};\n");
  await writeFile(
    join(folder, "kodel-plugin.json"),
    JSON.stringify({
      id: "weather",
      version: "0.1.0",
      api: 1,
      entry: "plugin.ts",
      permissions: { network: ["api.weather.example.com"] },
      options: {
        type: "object",
        properties: {
          token: { type: "string", secret: true, title: "API token" },
          space: { type: "string", scope: "project" },
        },
        required: ["token"],
      },
      auth: [
        {
          name: "account",
          provider: "oauth2",
          flows: ["device"],
          token_url: "https://auth.weather.example.com/token",
          device_url: "https://auth.weather.example.com/device",
          client_id: "kodel-weather",
        },
        { name: "github", provider: "github" },
      ],
      tasks: { capabilities: {} },
    }),
  );
  // An api 2 plugin cannot be added through `plugin add` before its runtime lands: the source is written as it would be.
  const place = await pluginPlace(root, env());
  await updateProjectSettings(place.home, (s) => ({
    ...s,
    tasks: {
      ...s.tasks,
      sources: [
        ...s.tasks.sources,
        {
          kind: "plugin:weather",
          name: "weather",
          prefix: "WTH",
          options: {},
          from: formatFrom({ kind: "folder", path: folder }),
        } as (typeof s.tasks.sources)[number],
      ],
    },
  }));
});
/**
 * The person's trust of the plugin as it is now, written into this test's own state base: `kodel plugin trust` refuses
 * a plugin of api 2 until its runtime lands, and the secrets and sign-ins are only ever a trusted plugin's.
 */
async function trustAsThePerson(): Promise<void> {
  const place = await pluginPlace(root, env());
  const source = pluginEntriesOf(await readProjectSettings(place.home)).find(
    (e) => e.id === "weather",
  );
  if (source === undefined) throw new Error("no source");
  const c = await place.store.inspect(place.project, "weather", source.entry, { api: "any" });
  const file = place.store.trustFile(place.project, "weather");
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      v: TRUST_RECORD_VERSION,
      project: place.project,
      plugin: "weather",
      trusted_at: new Date().toISOString(),
      via: { kind: "terminal" },
      hashes: c.hashes,
      version: c.manifest.version,
      from: formatFrom(c.from),
    }),
  );
}

afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const env = () => ({
  KODEL_STATE_DIR: state,
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
});

async function setup() {
  const audit: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    plugins: nodePlugins({
      base: state,
      env: env(),
      rootOf: async (id) => (id === "a" ? root : undefined),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (method: string, path: string, body?: unknown) => {
    const headers: WebRequest["headers"] = { host: HOST, cookie: `kodel_device=${cookie}` };
    if (method !== "GET") {
      headers.origin = `http://${HOST}`;
      headers["content-type"] = "application/json";
    }
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  };
  return { call, audit };
}

async function cli(args: string[], o: { secret?: string; stdin?: string } = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: true,
    environment: env(),
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
    ...(o.secret === undefined ? {} : { readSecretLine: async () => o.secret }),
  });
  return { code, out, err };
}

describe("papi2auth the node's API", () => {
  test("papi2auth_api_refuses_a_plugin_not_trusted_or_changed_since", async () => {
    const { call } = await setup();
    const P = "/v1/projects/a/plugins/weather";
    const untrusted = await call("GET", `${P}/auth`);
    expect(untrusted.status).toBe(409);
    expect(bodyOf(untrusted)).toMatchObject({ code: "plugin_untrusted" });
    await trustAsThePerson();
    expect((await call("GET", `${P}/auth`)).status).toBe(200);
    // The manifest is edited after the trust (another sign-in address): nothing is read from it.
    const manifest = join(folder, "kodel-plugin.json");
    await writeFile(
      manifest,
      (await readFile(manifest, "utf8")).replaceAll("auth.weather.example.com", "evil.example.com"),
    );
    const changed = await call("POST", `${P}/sign-ins/account/start`);
    expect(changed.status).toBe(409);
    expect(bodyOf(changed)).toMatchObject({ code: "plugin_untrusted" });
  });

  test("papi2auth_api_sets_a_secret_never_shows_it_and_redacts_it", async () => {
    await trustAsThePerson();
    const { call, audit } = await setup();
    const P = "/v1/projects/a/plugins/weather";
    const first = await call("GET", `${P}/auth`);
    expect(first.status).toBe(200);
    expect(bodyOf(first)).toMatchObject({
      ok: true,
      auth: {
        secrets: [{ field: "token", scope: "node", required: true, set: false }],
        waits: [{ kind: "secret", name: "token" }],
      },
    });
    const set = await call("POST", `${P}/secrets`, { field: "token", value: "papi2-very-secret" });
    expect(set.status).toBe(200);
    expect(String(set.body)).not.toContain("papi2-very-secret");
    expect(bodyOf(set)).toMatchObject({
      secret: { field: "token", set: true, set_by: expect.stringMatching(/^device /) },
    });
    const after = await call("GET", `${P}/auth`);
    expect(String(after.body)).not.toContain("papi2-very-secret");
    expect(bodyOf(after)).toMatchObject({ auth: { waits: [] } });
    // The node redacts it from everything it writes, at once.
    expect(redactText("a log line with papi2-very-secret in it")).not.toContain(
      "papi2-very-secret",
    );
    expect(audit.join("\n")).toContain("set the secret token of plugin weather");
    expect(audit.join("\n")).not.toContain("papi2-very-secret");
    // Never in the project's settings.
    const place = await pluginPlace(root, env());
    expect(await readFile(place.home.file, "utf8")).not.toContain("papi2-very-secret");
    // Not a secret field, and a field it does not have, are refused.
    expect((await call("POST", `${P}/secrets`, { field: "space", value: "x" })).status).toBe(422);
    expect((await call("POST", `${P}/secrets`, { field: "token" })).status).toBe(400);
    const removed = await call("DELETE", `${P}/secrets/token`);
    expect(bodyOf(removed)).toEqual({ ok: true, removed: true });
  });

  test("papi2auth_api_sign_in_routes_refuse_the_node_s_github_and_unknown_plugins", async () => {
    await trustAsThePerson();
    const { call } = await setup();
    const P = "/v1/projects/a/plugins/weather";
    const gh = await call("POST", `${P}/sign-ins/github/start`);
    expect(gh.status).toBe(409);
    expect(bodyOf(gh)).toMatchObject({ code: "github_sign_in" });
    expect((await call("GET", "/v1/projects/a/plugins/nope/auth")).status).toBe(404);
    const client = await call("POST", `${P}/sign-ins/account/client`, { client_id: "acme" });
    expect(bodyOf(client)).toMatchObject({
      sign_in: { client_id: "acme", client_overridden: true },
    });
    const out = await call("POST", `${P}/sign-ins/account/sign-out`);
    expect(bodyOf(out)).toEqual({ ok: true, removed: false });
  });
});

describe("papi2auth kodel plugin options", () => {
  test("papi2auth_cli_sets_a_secret_asked_without_echo_and_lists_without_values", async () => {
    await trustAsThePerson();
    const set = await cli(["plugin", "options", "weather", "--set-secret", "token"], {
      secret: "typed-not-shown",
    });
    expect(set.err).toBe("");
    expect(set.code).toBe(0);
    expect(set.out).toContain("token of weather is set (every project of the node)");
    expect(set.out).not.toContain("typed-not-shown");
    const list = await cli(["plugin", "options", "weather"]);
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/secret {3}token {2}node {2}required {2}set by terminal/);
    expect(list.out).toContain("sign-in  account  oauth2  not signed in");
    expect(list.out).not.toContain("typed-not-shown");
    // Piped input works too; an empty value is refused.
    expect(
      (await cli(["plugin", "options", "weather", "--set-secret", "token"], { stdin: "" })).code,
    ).toBe(1);
    const rm = await cli(["plugin", "options", "weather", "--rm-secret", "token"]);
    expect(rm.out).toContain("token is removed");
  });
});
