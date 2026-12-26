import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { formatFrom, type PluginManifest, parseManifest } from "@kodel-ai/pipeline-core/plugins";
import {
  createPluginAuth,
  type NodePluginAuth,
  PluginAuthStore,
  PluginStore,
  pluginAuthDir,
  pluginAuthValues,
  runtimeAuthOf,
  writeGitHubCredential,
} from "../src";

/** The source the test's plugin comes from (`pluginSourceKey`). */
const SOURCE = "git:https://example.com/weather.git";
const FIXTURES = resolve(fileURLToPath(import.meta.url), "..", "fixtures", "plugin-auth");

const weather = (auth?: unknown[]): PluginManifest =>
  parseManifest(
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
          team_token: { type: "string", secret: true, scope: "project" },
          space: { type: "string" },
        },
        required: ["token", "team_token"],
      },
      auth: auth ?? [
        {
          name: "account",
          provider: "oauth2",
          title: "Weather account",
          required: true,
          flows: ["device", "code"],
          token_url: "https://auth.weather.example.com/token",
          device_url: "https://auth.weather.example.com/device",
          authorize_url: "https://auth.weather.example.com/authorize",
          scopes: ["forecast:read"],
          client_id: "kodel-weather",
        },
        { name: "github", provider: "github" },
      ],
      tools: [
        {
          name: "forecast",
          description: "The forecast.",
          input: { type: "object", properties: {} },
        },
      ],
    }),
  );

interface Call {
  url: string;
  form: Record<string, string>;
}

/** A fake OAuth service: answers by address, records every call. */
function service(answers: Record<string, Array<{ status?: number; body: unknown }>>) {
  const calls: Call[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
    });
    const list = answers[url];
    const next = list && list.length > 1 ? list.shift() : list?.[0];
    if (next === undefined) throw new Error(`no answer for ${url}`);
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as typeof fetch;
  return { fetch: fake, calls };
}

let base: string;
let clock: number;
let manifest: PluginManifest;
let changes: number;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-papi2auth-"));
  clock = 1_765_900_000_000;
  manifest = weather();
  changes = 0;
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const make = (
  fetchImpl?: typeof fetch,
  extra: Partial<Parameters<typeof createPluginAuth>[0]> = {},
) =>
  createPluginAuth({
    base,
    manifestOf: async (plugin) =>
      plugin === manifest.id ? { manifest, source: SOURCE } : undefined,
    resolve: async () => ["93.184.216.34"],
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    changed: async () => {
      changes += 1;
    },
    github: { token: async () => undefined },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...extra,
  });

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "none";
  } catch (e) {
    return (e as KodelError).code;
  }
};

describe("papi2auth: the secret store", () => {
  test("papi2auth_golden_records_read_and_write_back_the_same_bytes", async () => {
    const dir = pluginAuthDir(base, "weather", SOURCE);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await cp(join(FIXTURES, "options.json"), join(dir, "options.json"));
    await cp(join(FIXTURES, "sign-ins.json"), join(dir, "sign-ins.json"));
    const store = new PluginAuthStore(base, "weather", SOURCE);
    const secrets = await store.readSecrets();
    expect(secrets.node.token?.value).toBe("golden-node-token");
    expect(secrets.projects["p-alpha"]?.team_token?.set_by).toBe("terminal");
    const signIns = await store.readSignIns();
    expect(signIns.sign_ins.account?.refresh_token).toBe("golden-refresh");
    expect(signIns.clients.account?.client_id).toBe("acme-weather");
    // A change that changes nothing writes the same bytes as the golden files.
    await store.changeSecrets(() => ({ value: undefined, write: true }));
    await store.changeSignIns(() => ({ value: undefined, write: true }));
    expect(await readFile(join(dir, "options.json"), "utf8")).toBe(
      await readFile(join(FIXTURES, "options.json"), "utf8"),
    );
    expect(await readFile(join(dir, "sign-ins.json"), "utf8")).toBe(
      await readFile(join(FIXTURES, "sign-ins.json"), "utf8"),
    );
    expect((await stat(join(dir, "options.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await pluginAuthValues(base)).sort()).toEqual(
      ["golden-access", "golden-alpha-team", "golden-node-token", "golden-refresh"].sort(),
    );
  });

  test("papi2auth_secret_by_scope_reaches_options_and_is_never_shown", async () => {
    const auth = make();
    expect((await auth.setSecret("weather", "p1", "token", "node-value", "local")).ok).toBe(true);
    const set = await auth.setSecret("weather", "p1", "team_token", "p1-value", "device d9");
    expect(set).toMatchObject({
      ok: true,
      secret: { field: "team_token", scope: "project", set: true, set_by: "device d9" },
    });
    expect(JSON.stringify(set)).not.toContain("p1-value");
    // Another project has the node's field and not this project's.
    expect(await auth.options("weather", "p2", { space: "ENG" })).toEqual({
      space: "ENG",
      token: "node-value",
    });
    // A secret written into the settings by hand is never taken.
    expect(await auth.options("weather", "p1", { space: "ENG", token: "from-settings" })).toEqual({
      space: "ENG",
      token: "node-value",
      team_token: "p1-value",
    });
    const view = await auth.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    expect(JSON.stringify(view)).not.toContain("value");
    expect(view.auth.secrets.map((s) => [s.field, s.set, s.set_by])).toEqual([
      ["token", true, "local"],
      ["team_token", true, "device d9"],
    ]);
    expect(changes).toBe(2);
    expect(await pluginAuthValues(base)).toContain("p1-value");
  });

  test("papi2auth_secret_set_only_for_a_secret_field_and_one_line", async () => {
    const auth = make();
    expect(await auth.setSecret("weather", "p1", "space", "x", "local")).toMatchObject({
      ok: false,
      code: "invalid_arguments",
    });
    expect(await auth.setSecret("weather", "p1", "token", "a\nb", "local")).toMatchObject({
      ok: false,
      status: 422,
    });
    expect(await auth.setSecret("nope", "p1", "token", "x", "local")).toMatchObject({
      ok: false,
      status: 404,
    });
    await auth.setSecret("weather", "p1", "token", "v", "local");
    expect(await auth.removeSecret("weather", "p1", "token")).toEqual({ ok: true, removed: true });
    expect(await auth.removeSecret("weather", "p1", "token")).toEqual({ ok: true, removed: false });
  });

  test("papi2auth_required_secret_and_sign_in_keep_the_plugin_from_starting", async () => {
    const auth = make();
    expect((await auth.waits("weather", "p1")).map((w) => w.name)).toEqual([
      "token",
      "team_token",
      "account",
    ]);
    await auth.setSecret("weather", "p1", "token", "v", "local");
    await auth.setSecret("weather", "p1", "team_token", "w", "local");
    expect((await auth.waits("weather", "p1")).map((w) => w.name)).toEqual(["account"]);
    // The project's field is the project's: another project still waits for it.
    expect((await auth.waits("weather", "p2")).map((w) => w.name)).toEqual([
      "team_token",
      "account",
    ]);
  });
});

const DEVICE = "https://auth.weather.example.com/device";
const TOKEN = "https://auth.weather.example.com/token";
const started = (extra: Record<string, unknown> = {}) => ({
  body: {
    device_code: "dev-code",
    user_code: "WDJB-MJHT",
    verification_uri: "https://auth.weather.example.com/activate",
    expires_in: 900,
    interval: 5,
    ...extra,
  },
});

describe("papi2auth: the device flow", () => {
  test("papi2auth_device_flow_signs_in_and_the_header_carries_the_token", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [
        { status: 400, body: { error: "authorization_pending" } },
        { status: 400, body: { error: "slow_down" } },
        {
          body: {
            access_token: "acc-1",
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: "ref-1",
            scope: "forecast:read",
          },
        },
      ],
    });
    const auth = make(svc.fetch);
    const flow = await auth.signIn("weather", "p1", "account", "device d1");
    expect(flow).toMatchObject({
      ok: true,
      flow: {
        state: "waiting",
        plugin: "weather",
        host: "auth.weather.example.com",
        user_code: "WDJB-MJHT",
      },
    });
    await auth.settled();
    expect(svc.calls[0]?.form).toEqual({ client_id: "kodel-weather", scope: "forecast:read" });
    expect(svc.calls[1]?.form).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "dev-code",
    });
    const view = await auth.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    const account = view.auth.sign_ins.find((s) => s.name === "account");
    expect(account).toMatchObject({ signed_in: true, flows: ["device"], flow: { state: "done" } });
    expect(JSON.stringify(view)).not.toContain("acc-1");
    expect(
      await auth.header("weather", "p1", "account", "https://api.weather.example.com/v1"),
    ).toEqual({
      name: "Authorization",
      value: "Bearer acc-1",
    });
    expect(await auth.token("weather", "p1", "account")).toBe("acc-1");
    expect(await auth.status("weather", "p1", "account")).toMatchObject({
      signed_in: true,
      scopes: ["forecast:read"],
    });
    expect(await auth.values()).toEqual(expect.arrayContaining(["acc-1", "ref-1"]));
  });

  test("papi2auth_verification_page_off_the_sign_in_hosts_is_refused", async () => {
    const svc = service({
      [DEVICE]: [started({ verification_uri: "https://evil.example.com/activate" })],
    });
    const r = await make(svc.fetch).signIn("weather", "p1", "account", "local");
    expect(r).toMatchObject({ ok: false, status: 403, code: "plugin_permission_denied" });
    expect(svc.calls.length).toBe(1);
  });

  test("papi2auth_denied_and_expired_sign_ins_end_without_a_token", async () => {
    const denied = service({
      [DEVICE]: [started()],
      [TOKEN]: [{ status: 400, body: { error: "access_denied" } }],
    });
    const auth = make(denied.fetch);
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    const view = await auth.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    expect(view.auth.sign_ins[0]).toMatchObject({ signed_in: false, flow: { state: "denied" } });
    expect(await codeOf(auth.token("weather", "p1", "account"))).toBe("PLUGIN_SIGNED_OUT");
  });

  test("papi2auth_oauth_address_that_is_internal_or_plain_http_is_never_called", async () => {
    manifest = weather([
      {
        name: "account",
        provider: "oauth2",
        flows: ["device"],
        token_url: "https://127.0.0.1/token",
        device_url: "https://127.0.0.1/device",
        client_id: "c",
      },
    ]);
    const svc = service({});
    const r = await make(svc.fetch).signIn("weather", "p1", "account", "local");
    expect(r).toMatchObject({ ok: false, code: "plugin_permission_denied" });
    expect(svc.calls).toEqual([]);
  });

  test("papi2auth_the_person_s_client_id_replaces_the_manifest_s", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [{ status: 400, body: { error: "expired_token" } }],
    });
    const auth = make(svc.fetch);
    const set = await auth.setClient(
      "weather",
      "p1",
      "account",
      { client_id: "acme", client_secret: "shh" },
      "local",
    );
    expect(set).toMatchObject({
      ok: true,
      sign_in: { client_id: "acme", client_overridden: true, client_secret_set: true },
    });
    expect(JSON.stringify(set)).not.toContain("shh");
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    expect(svc.calls[0]?.form).toMatchObject({ client_id: "acme", client_secret: "shh" });
    expect(await pluginAuthValues(base)).toContain("shh");
    await auth.setClient(
      "weather",
      "p1",
      "account",
      { client_id: null, client_secret: null },
      "local",
    );
    const view = await auth.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    expect(view.auth.sign_ins[0]).toMatchObject({
      client_id: "kodel-weather",
      client_overridden: false,
    });
  });

  test("papi2auth_a_flow_this_kodel_does_not_run_is_said_not_failed", async () => {
    manifest = weather([
      {
        name: "account",
        provider: "oauth2",
        flows: ["code"],
        authorize_url: "https://a.example.com/a",
        token_url: "https://a.example.com/t",
        client_id: "c",
      },
    ]);
    const r = await make(service({}).fetch).signIn("weather", "p1", "account", "local");
    expect(r).toMatchObject({ ok: false, code: "flow_unsupported" });
  });
});

describe("papi2auth: tokens, renewal and sign-out", () => {
  const signedIn = async (auth: NodePluginAuth) => {
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
  };

  test("papi2auth_token_is_renewed_before_it_expires", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [
        { body: { access_token: "acc-1", expires_in: 3600, refresh_token: "ref-1" } },
        { body: { access_token: "acc-2", expires_in: 3600 } },
      ],
    });
    const auth = make(svc.fetch);
    await signedIn(auth);
    const before = changes;
    clock += 3600_000 - 60_000; // a minute before it expires: inside the margin
    expect(await auth.token("weather", "p1", "account")).toBe("acc-2");
    expect(svc.calls.at(-1)?.form).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "ref-1",
    });
    expect(changes).toBe(before + 1);
    // The refresh token is kept when the service gives no new one.
    expect(
      (await new PluginAuthStore(base, "weather", SOURCE).readSignIns()).sign_ins.account
        ?.refresh_token,
    ).toBe("ref-1");
  });

  test("papi2auth_refused_renewal_of_an_expired_token_is_signed_out", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [
        { body: { access_token: "acc-1", expires_in: 3600, refresh_token: "ref-1" } },
        { status: 400, body: { error: "invalid_grant" } },
      ],
    });
    const auth = make(svc.fetch);
    await signedIn(auth);
    clock += 3600_000 - 60_000;
    // Not expired yet: the token kept is still given.
    expect(await auth.token("weather", "p1", "account")).toBe("acc-1");
    clock += 120_000;
    expect(await codeOf(auth.token("weather", "p1", "account"))).toBe("PLUGIN_SIGNED_OUT");
    expect((await auth.waits("weather", "p1")).map((w) => w.name)).toContain("account");
  });

  test("papi2auth_sign_out_removes_the_tokens", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [{ body: { access_token: "acc-1", refresh_token: "ref-1" } }],
    });
    const auth = make(svc.fetch);
    await signedIn(auth);
    expect(await auth.signOut("weather", "p1", "account")).toEqual({ ok: true, removed: true });
    expect(
      await codeOf(auth.header("weather", "p1", "account", "https://api.weather.example.com/")),
    ).toBe("PLUGIN_SIGNED_OUT");
    expect(await pluginAuthValues(base)).not.toContain("acc-1");
  });
});

describe("papi2auth: the node's GitHub sign-in", () => {
  test("papi2auth_github_header_only_on_github_hosts_and_never_the_token", async () => {
    const auth = make(undefined, {
      github: { token: async () => "gho_node", account: async () => "octo" },
      githubHosts: ["ghe.corp.example"],
    });
    expect(await auth.header("weather", "p1", "github", "https://api.github.com/user")).toEqual({
      name: "Authorization",
      value: "Bearer gho_node",
    });
    expect(
      await auth.header("weather", "p1", "github", "https://ghe.corp.example/api/v3/user"),
    ).toEqual({
      name: "Authorization",
      value: "Bearer gho_node",
    });
    expect(
      await codeOf(auth.header("weather", "p1", "github", "https://api.weather.example.com/")),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    expect(await codeOf(auth.token("weather", "p1", "github"))).toBe("PLUGIN_PERMISSION_DENIED");
    expect(await auth.status("weather", "p1", "github")).toEqual({
      signed_in: true,
      account: "octo",
    });
    expect(await codeOf(auth.header("weather", "p1", "nope", "https://api.github.com/"))).toBe(
      "PLUGIN_INVALID",
    );
  });

  test("papi2auth_github_signed_out_node_and_its_own_credential_by_default", async () => {
    const auth = createPluginAuth({
      base,
      manifestOf: async () => ({ manifest, source: SOURCE }),
    });
    expect(await codeOf(auth.header("weather", "p1", "github", "https://api.github.com/"))).toBe(
      "PLUGIN_SIGNED_OUT",
    );
    await writeGitHubCredential(base, {
      token: "gho_kept",
      login: "octo",
      scope: "repo",
      set_by: "local",
      set_at: 1,
    });
    expect(await auth.header("weather", "p1", "github", "https://api.github.com/")).toEqual({
      name: "Authorization",
      value: "Bearer gho_kept",
    });
    expect(await auth.status("weather", "p1", "github")).toEqual({
      signed_in: true,
      account: "octo",
    });
  });

  test("papi2auth_runtime_calls_answer_status_and_token", async () => {
    const auth = make(undefined, { github: { token: async () => "gho_node" } });
    expect(await auth.status("weather", "p1", "github")).toEqual({ signed_in: true });
    expect(await codeOf(auth.token("weather", "p1", "account"))).toBe("PLUGIN_SIGNED_OUT");
    expect(await codeOf(auth.status("weather", "p1", "nope"))).toBe("PLUGIN_INVALID");
  });
});

describe("papi2auth: what the reviews found", () => {
  const granted = { body: { access_token: "acc-1", expires_in: 3600, refresh_token: "ref-1" } };

  test("papi2auth_a_name_that_resolves_to_an_internal_address_is_never_called", async () => {
    const svc = service({ [DEVICE]: [started()] });
    const r = await make(svc.fetch, { resolve: async () => ["10.0.0.5"] }).signIn(
      "weather",
      "p1",
      "account",
      "local",
    );
    expect(r).toMatchObject({ ok: false, code: "plugin_permission_denied" });
    expect(svc.calls).toEqual([]);
  });

  test("papi2auth_the_person_s_client_secret_never_goes_to_addresses_it_was_not_set_for", async () => {
    const auth = make(service({}).fetch);
    await auth.setClient(
      "weather",
      "p1",
      "account",
      { client_id: "acme", client_secret: "shh" },
      "local",
    );
    // The manifest now names another service: the person's app is not used there.
    const other = "https://login.other.example.com";
    manifest = weather([
      {
        name: "account",
        provider: "oauth2",
        flows: ["device"],
        token_url: `${other}/token`,
        device_url: `${other}/device`,
        client_id: "kodel-weather",
      },
    ]);
    const svc = service({
      [`${other}/device`]: [
        started({ verification_uri: "https://login.other.example.com/activate" }),
      ],
      [`${other}/token`]: [{ status: 400, body: { error: "expired_token" } }],
    });
    const moved = make(svc.fetch);
    await moved.signIn("weather", "p1", "account", "local");
    await moved.settled();
    expect(svc.calls[0]?.form).toEqual({ client_id: "kodel-weather" });
    expect(JSON.stringify(svc.calls)).not.toContain("shh");
    const view = await moved.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    expect(view.auth.sign_ins[0]).toMatchObject({
      client_overridden: false,
      client_secret_set: false,
      client_stale: true,
    });
  });

  test("papi2auth_a_plugin_of_the_same_id_from_another_source_gets_nothing", async () => {
    const auth = make();
    await auth.setSecret("weather", "p1", "token", "node-value", "local");
    const elsewhere = createPluginAuth({
      base,
      manifestOf: async () => ({ manifest, source: "folder:/tmp/weather" }),
    });
    expect(await elsewhere.options("weather", "p1", {})).toEqual({});
    expect((await elsewhere.waits("weather", "p1")).map((w) => w.name)).toContain("token");
  });

  test("papi2auth_a_process_that_only_reads_never_renews", async () => {
    const svc = service({ [DEVICE]: [started()], [TOKEN]: [granted] });
    await (async () => {
      const auth = make(svc.fetch);
      await auth.signIn("weather", "p1", "account", "local");
      await auth.settled();
    })();
    const calls = svc.calls.length;
    clock += 3600_000 - 60_000;
    const reader = make(svc.fetch, { renew: false });
    expect(await reader.status("weather", "p1", "account")).toMatchObject({ signed_in: true });
    expect(svc.calls.length).toBe(calls);
    clock += 120_000;
    expect(await reader.status("weather", "p1", "account")).toEqual({ signed_in: false });
    expect(svc.calls.length).toBe(calls);
  });

  test("papi2auth_a_value_written_elsewhere_is_redacted_before_it_is_given", async () => {
    const node = make();
    // A terminal sets the secret after the node started: the node is not told.
    await make(undefined, { changed: undefined }).setSecret(
      "weather",
      "p1",
      "token",
      "from-terminal",
      "terminal",
    );
    const before = changes;
    expect(await node.options("weather", "p1", {})).toMatchObject({ token: "from-terminal" });
    expect(changes).toBe(before + 1);
    await node.options("weather", "p1", {});
    expect(changes).toBe(before + 1);
  });

  test("papi2auth_a_refused_renewal_waits_before_it_is_tried_again", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [granted, { status: 400, body: { error: "invalid_grant" } }],
    });
    const auth = make(svc.fetch);
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    clock += 3600_000 - 4 * 60_000;
    const calls = svc.calls.length;
    expect(await auth.token("weather", "p1", "account")).toBe("acc-1");
    expect(await auth.token("weather", "p1", "account")).toBe("acc-1");
    expect(svc.calls.length).toBe(calls + 1);
    clock += 61_000;
    await auth.token("weather", "p1", "account");
    expect(svc.calls.length).toBe(calls + 2);
  });

  test("papi2auth_another_client_id_ends_the_sign_in_made_with_the_first", async () => {
    const svc = service({ [DEVICE]: [started()], [TOKEN]: [granted] });
    const auth = make(svc.fetch);
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    await auth.setClient("weather", "p1", "account", { client_secret: "s" }, "local");
    expect(await auth.token("weather", "p1", "account")).toBe("acc-1");
    await auth.setClient("weather", "p1", "account", { client_id: "acme" }, "local");
    expect(await codeOf(auth.token("weather", "p1", "account"))).toBe("PLUGIN_SIGNED_OUT");
  });

  test("papi2auth_a_service_out_of_reach_ends_the_sign_in_and_its_times_are_capped", async () => {
    let device = true;
    const calls: string[] = [];
    const flaky = (async (input: string | URL | Request) => {
      calls.push(String(input));
      if (device) {
        device = false;
        return new Response(JSON.stringify(started({ expires_in: 86_400, interval: 0 }).body));
      }
      throw new Error("unreachable");
    }) as typeof fetch;
    const auth = make(flaky);
    const startedAt = clock;
    const r = await auth.signIn("weather", "p1", "account", "local");
    if (!r.ok) throw new Error(r.message);
    expect(r.flow.expires_at).toBe(startedAt + 30 * 60_000);
    await auth.settled();
    const view = await auth.view("weather", "p1");
    if (!view.ok) throw new Error(view.message);
    expect(view.auth.sign_ins[0]?.flow).toMatchObject({ state: "failed" });
    expect(calls.length).toBe(1 + 5);
    expect(clock - startedAt).toBe(5 * 5_000);
  });

  test("papi2auth_slow_down_never_shortens_the_wait", async () => {
    const svc = service({
      [DEVICE]: [started()],
      [TOKEN]: [{ status: 400, body: { error: "slow_down", interval: 1 } }, granted],
    });
    const auth = make(svc.fetch);
    const t0 = clock;
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    expect(clock - t0).toBe(5_000 + 10_000);
  });

  test("papi2auth_the_token_of_a_sign_in_goes_over_https_only", async () => {
    const svc = service({ [DEVICE]: [started()], [TOKEN]: [granted] });
    const auth = make(svc.fetch);
    await auth.signIn("weather", "p1", "account", "local");
    await auth.settled();
    expect(
      await codeOf(auth.header("weather", "p1", "account", "http://api.weather.example.com/")),
    ).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("papi2auth_two_starts_at_once_start_one_sign_in", async () => {
    const svc = service({ [DEVICE]: [started()], [TOKEN]: [granted] });
    const auth = make(svc.fetch);
    const [a, b] = await Promise.all([
      auth.signIn("weather", "p1", "account", "local"),
      auth.signIn("weather", "p1", "account", "local"),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(b.ok ? a : b).toMatchObject({ status: 409, code: "sign_in_starting" });
    await auth.settled();
    expect(svc.calls.filter((c) => c.url === DEVICE).length).toBe(1);
  });

  test("papi2auth_removing_nothing_writes_nothing", async () => {
    const auth = make();
    expect(await auth.removeSecret("weather", "p1", "token")).toEqual({
      ok: true,
      removed: false,
    });
    expect(await auth.signOut("weather", "p1", "account")).toEqual({ ok: true, removed: false });
    expect(changes).toBe(0);
  });

  test("papi2auth_names_an_object_has_of_its_own_are_no_field_or_sign_in", async () => {
    const auth = make();
    for (const name of ["constructor", "__proto__", "toString"]) {
      expect(await auth.setSecret("weather", "p1", name, "x", "local")).toMatchObject({
        ok: false,
        status: 422,
      });
    }
  });
});

describe("papi2auth: what a process of api 2 gets", () => {
  test("papi2auth_runtime_waits_then_gives_secrets_and_sign_ins_for_its_project", async () => {
    const store = new PluginStore(base);
    const entry = {
      kind: "plugin:weather",
      from: formatFrom({
        kind: "git",
        url: "https://example.com/weather.git",
        commit: "a".repeat(40),
      }),
    };
    manifest = weather([{ name: "github", provider: "github" }]);
    const given: string[] = [];
    const start = () =>
      runtimeAuthOf({
        store,
        id: "weather",
        project: "projects/p1",
        entry,
        manifest,
        options: { space: "ENG", token: "from-settings" },
        given: (v) => given.push(v),
      });
    const waiting = await start().catch((e: KodelError) => e);
    expect(waiting).toMatchObject({
      code: "CONFIG_INVALID",
      details: { waits: expect.any(Array) },
    });
    // The person sets them for this source and project (a terminal, the window).
    const person = make();
    await person.setSecret("weather", "projects/p1", "token", "node-secret", "terminal");
    await person.setSecret("weather", "projects/p1", "team_token", "team-secret", "terminal");
    const runtime = await start();
    expect(runtime.options).toEqual({
      space: "ENG",
      token: "node-secret",
      team_token: "team-secret",
    });
    expect(given.sort()).toEqual(["node-secret", "team-secret"]);
    expect(await codeOf(runtime.auth.status("weather", "anything", "account"))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(await codeOf(runtime.auth.token("weather", "anything", "github"))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
  });
});
