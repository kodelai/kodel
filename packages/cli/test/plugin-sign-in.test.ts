/**
 * TASK-DRME: a person signs in to a plugin's own service from the window. The service is a fake (no network): it
 * registers the node, takes the authorization code with PKCE, renews a rotating refresh token and revokes. The plugin
 * then gets the token from the node at each call (`host.credentials.get`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeCredential, pluginOAuthDir, pluginOAuthTokens } from "@kodel-ai/local";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { pluginSignInFlows } from "../src/web/plugin-sign-in";
import { nodePlugins } from "../src/web/plugins";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const SERVICE = "https://tracker.example.test";
const OAUTH = {
  label: "Tracker",
  authorize: `${SERVICE}/oauth/authorize`,
  token: `${SERVICE}/oauth/token`,
  register: `${SERVICE}/oauth/register`,
  revoke: `${SERVICE}/oauth/revoke`,
  scopes: ["tasks:read"],
};
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

/** The fake service: what it was asked, and the tokens it gave. */
class FakeService {
  calls: { path: string; body: Record<string, unknown> }[] = [];
  registered = 0;
  codes = new Map<string, { challenge: string; redirect: string; client: string }>();
  issued = 0;
  refreshRefused = false;
  expiresIn = 3600;
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const type = new Headers(init?.headers).get("content-type") ?? "";
    const raw = String(init?.body ?? "");
    const body = type.includes("json")
      ? (JSON.parse(raw) as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(raw));
    this.calls.push({ path: url.pathname, body });
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.pathname === "/oauth/register") {
      this.registered += 1;
      return json(201, {
        client_id: `client-${this.registered}`,
        redirect_uris: body.redirect_uris,
      });
    }
    if (url.pathname === "/oauth/token") {
      if (body.grant_type === "authorization_code") {
        const c = this.codes.get(String(body.code));
        const challenge = createHash("sha256")
          .update(String(body.code_verifier))
          .digest("base64url");
        if (
          !c ||
          c.challenge !== challenge ||
          c.redirect !== body.redirect_uri ||
          c.client !== body.client_id
        ) {
          return json(400, { error: "invalid_grant" });
        }
        this.codes.delete(String(body.code));
        return json(200, this.pair());
      }
      if (body.grant_type === "refresh_token") {
        if (this.refreshRefused || body.refresh_token !== `refresh-${this.issued}`) {
          return json(400, { error: "invalid_grant" });
        }
        return json(200, this.pair());
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/oauth/revoke") return json(200, {});
    return json(404, { error: "not_found" });
  };
  private pair() {
    this.issued += 1;
    return {
      access_token: `access-${this.issued}`,
      refresh_token: `refresh-${this.issued}`,
      expires_in: this.expiresIn,
      scope: "tasks:read",
      token_type: "Bearer",
    };
  }
  /** What the person does in the service's window: allow, and get sent back with a code. */
  allow(authorizeUrl: string): string {
    const a = new URL(authorizeUrl);
    const code = `code-${this.codes.size + 1}-${Math.random().toString(36).slice(2)}`;
    this.codes.set(code, {
      challenge: a.searchParams.get("code_challenge") ?? "",
      redirect: a.searchParams.get("redirect_uri") ?? "",
      client: a.searchParams.get("client_id") ?? "",
    });
    const back = new URL(a.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", code);
    back.searchParams.set("state", a.searchParams.get("state") ?? "");
    return back.href;
  }
}

let state: string;
let root: string;
let folder: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-signin-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-signin-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  folder = writePlugin(
    join(state, "plugins", "local", "trk"),
    "trk",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    { network: ["tracker.example.test"], credentials: ["tracker"], oauth: { tracker: OAUTH } },
  );
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

async function setup(o: { now?: () => number; publicUrl?: URL } = {}) {
  const service = new FakeService();
  const audit: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const env = { KODEL_STATE_DIR: state, HOME: process.env.HOME ?? "" };
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    ...(o.publicUrl === undefined ? {} : { publicUrl: o.publicUrl }),
    plugins: nodePlugins({
      base: state,
      env,
      rootOf: async (id) => (id === "a" ? root : undefined),
      signIns: pluginSignInFlows({
        fetch: service.fetch as typeof fetch,
        ...(o.now ? { now: o.now } : {}),
      }),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (method: string, path: string, body?: unknown, o2: { anonymous?: boolean } = {}) => {
    const headers: WebRequest["headers"] = { host: HOST };
    if (!o2.anonymous) headers.cookie = `kodel_device=${cookie}`;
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
  const add = async () => {
    const added = bodyOf(await call("POST", "/v1/projects/a/plugins", { folder, prefix: "TRK" }));
    expect(added.ok).toBe(true);
    return (added.plugin as { summary: { hashes: unknown; credentials: string[] } }).summary;
  };
  const trust = async () => {
    const summary = await add();
    expect(
      bodyOf(await call("POST", "/v1/projects/a/plugins/trk/trust", { hashes: summary.hashes })).ok,
    ).toBe(true);
    return summary;
  };
  const signIns = async () => {
    const list = bodyOf(await call("GET", "/v1/projects/a/plugins"));
    return (list.plugins as { sign_ins?: Record<string, unknown>[] }[])[0]?.sign_ins ?? [];
  };
  return { service, call, audit, add, trust, signIns };
}

const manifest = async () =>
  parseManifest(await readFile(join(folder, "kodel-plugin.json"), "utf8"));

describe("TASK-DRME: a plugin's own sign-in", () => {
  test("drme_trust_names_where_the_sign_in_goes_and_what_it_asks", async () => {
    const { add } = await setup();
    const summary = await add();
    expect(summary.credentials).toEqual([
      "your sign-in to Tracker at tracker.example.test, asking for tasks:read",
    ]);
  });

  test("drme_sign_in_is_refused_until_the_plugin_is_trusted", async () => {
    const { call, add, service } = await setup();
    await add();
    const r = await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {});
    expect(r.status).toBe(409);
    expect(bodyOf(r).code).toBe("plugin_untrusted");
    expect(service.calls).toEqual([]);
  });

  test("drme_sign_in_through_the_callback_keeps_the_tokens_and_gives_them_to_the_plugin", async () => {
    const { call, trust, service, signIns, audit } = await setup();
    await trust();
    expect(await signIns()).toMatchObject([
      { name: "tracker", label: "Tracker", connected: false },
    ]);
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    expect(started.redirect_uri).toBe(`http://${HOST}/v1/oauth/callback`);
    const authorize = new URL(String(started.authorize_url));
    expect(authorize.origin + authorize.pathname).toBe(OAUTH.authorize);
    expect(authorize.searchParams.get("scope")).toBe("tasks:read");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("client_id")).toBe("client-1");
    // The browser comes back with no device credential: the state alone lets it in.
    const back = new URL(service.allow(String(started.authorize_url)));
    const page = await call("GET", `${back.pathname}${back.search}`, undefined, {
      anonymous: true,
    });
    expect(page.status).toBe(200);
    expect(String(page.body)).toContain("Kodel is signed in to Tracker for the plugin trk.");
    expect(String(page.body)).not.toContain("access-1");
    expect(await signIns()).toMatchObject([
      { name: "tracker", connected: true, scopes: ["tasks:read"] },
    ]);
    expect(await nodeCredential(state, await manifest(), "tracker")).toBe("access-1");
    expect(await pluginOAuthTokens(state)).toEqual(["access-1", "refresh-1"]);
    expect(audit.join("\n")).not.toContain("access-1");
    // The file is the person's alone.
    const files = (await import("node:fs/promises")).readdir(pluginOAuthDir(state));
    const record = (await files).find((f) => f.startsWith("trk.tracker."));
    expect(((await stat(join(pluginOAuthDir(state), record ?? ""))).mode & 0o777).toString(8)).toBe(
      "600",
    );
  });

  test("drme_a_state_is_used_once_and_an_unknown_one_does_nothing", async () => {
    const { call, trust, service } = await setup();
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    const back = new URL(service.allow(String(started.authorize_url)));
    expect(
      (await call("GET", `${back.pathname}${back.search}`, undefined, { anonymous: true })).status,
    ).toBe(200);
    const again = await call("GET", `${back.pathname}${back.search}`, undefined, {
      anonymous: true,
    });
    expect(again.status).toBe(502);
    expect(String(again.body)).toContain("not one the node started");
    const forged = await call("GET", "/v1/oauth/callback?code=x&state=forged", undefined, {
      anonymous: true,
    });
    expect(forged.status).toBe(502);
    expect(service.calls.filter((c) => c.path === "/oauth/token")).toHaveLength(1);
  });

  test("drme_a_refusal_of_the_service_is_said_in_its_code_only", async () => {
    const { call, trust } = await setup();
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    const state = new URL(String(started.authorize_url)).searchParams.get("state");
    const page = await call(
      "GET",
      `/v1/oauth/callback?error=access_denied&error_description=%3Cscript%3E&state=${state}`,
      undefined,
      { anonymous: true },
    );
    expect(String(page.body)).toContain("the service did not sign you in (access_denied)");
    expect(String(page.body)).not.toContain("<script>");
  });

  test("drme_a_pasted_address_finishes_the_sign_in", async () => {
    const { call, trust, service, signIns } = await setup();
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    const bad = await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker/finish", {
      url: "not an address",
    });
    expect(bad.status).toBe(400);
    const done = bodyOf(
      await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker/finish", {
        url: service.allow(String(started.authorize_url)),
      }),
    );
    expect(done.ok).toBe(true);
    expect(await signIns()).toMatchObject([{ connected: true }]);
  });

  test("drme_the_node_registers_once_per_address", async () => {
    const { call, trust, service } = await setup();
    await trust();
    await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {});
    await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {});
    expect(service.registered).toBe(1);
  });

  test("drme_a_public_address_is_where_the_service_calls_back", async () => {
    const { call, trust } = await setup({ publicUrl: new URL("https://node.example.test") });
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    expect(started.redirect_uri).toBe("https://node.example.test/v1/oauth/callback");
  });

  test("drme_token_is_renewed_before_it_expires_and_the_rotated_refresh_is_kept", async () => {
    let now = Date.UTC(2026, 11, 13);
    const { call, trust, service } = await setup({ now: () => now });
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    const back = new URL(service.allow(String(started.authorize_url)));
    await call("GET", `${back.pathname}${back.search}`, undefined, { anonymous: true });
    const m = await manifest();
    // The token's own clock: the store renews when the real time nears its end; here it is given as written.
    const { pluginOAuthToken, readPluginOAuth, writePluginOAuth } = await import("@kodel-ai/local");
    const spec = m.oauth?.tracker as NonNullable<typeof m.oauth>[string];
    const kept = await readPluginOAuth(state, "trk", "tracker", spec);
    await writePluginOAuth(state, spec, {
      ...(kept as NonNullable<typeof kept>),
      expires_at: now + 60_000,
    });
    const o = { fetch: service.fetch as typeof fetch, now: () => now };
    expect(await pluginOAuthToken(state, "trk", "tracker", spec, o)).toBe("access-2");
    expect((await readPluginOAuth(state, "trk", "tracker", spec))?.refresh_token).toBe("refresh-2");
    // Refused later on: the token kept is given, and the card says it ran out once it did.
    const renewed = await readPluginOAuth(state, "trk", "tracker", spec);
    await writePluginOAuth(state, spec, {
      ...(renewed as NonNullable<typeof renewed>),
      expires_at: now + 60_000,
    });
    service.refreshRefused = true;
    expect(await pluginOAuthToken(state, "trk", "tracker", spec, o)).toBe("access-2");
    now += 2 * 60_000;
    const { pluginSignIns } = await import("@kodel-ai/local");
    const last = await readPluginOAuth(state, "trk", "tracker", spec);
    await writePluginOAuth(state, spec, {
      ...(last as NonNullable<typeof last>),
      refresh_expires_at: now - 1,
    });
    expect((await pluginSignIns(state, "trk", m.oauth, now))[0]?.expired).toBe(true);
  });

  test("drme_sign_out_forgets_the_tokens_and_asks_the_service_to_revoke_them", async () => {
    const { call, trust, service, signIns } = await setup();
    await trust();
    const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
    const back = new URL(service.allow(String(started.authorize_url)));
    await call("GET", `${back.pathname}${back.search}`, undefined, { anonymous: true });
    const out = bodyOf(await call("DELETE", "/v1/projects/a/plugins/trk/sign-in/tracker"));
    expect(out.signed_out).toBe(true);
    expect(
      service.calls.filter((c) => c.path === "/oauth/revoke").map((c) => c.body.token),
    ).toEqual(["refresh-1", "access-1"]);
    expect(await signIns()).toMatchObject([{ connected: false }]);
    expect(await nodeCredential(state, await manifest(), "tracker")).toBeUndefined();
  });

  test("drme_doctor_says_nobody_is_signed_in", async () => {
    const { call, trust } = await setup();
    await trust();
    const doctor = bodyOf(await call("GET", "/v1/projects/a/plugins/doctor")) as {
      doctor: { plugins: { problems: { kind: string; message: string }[] }[] };
    };
    const problems = doctor.doctor.plugins.flatMap((s) => s.problems);
    expect(problems).toContainEqual({
      kind: "sign_in",
      message: "nobody is signed in to Tracker for it: sign in in the source's card",
    });
  });
});

test("drme_doctor_says_nothing_of_the_sign_in_of_a_plugin_that_is_off", async () => {
  const { call, add } = await setup();
  await add();
  const doctor = bodyOf(await call("GET", "/v1/projects/a/plugins/doctor")) as {
    doctor: { plugins: { problems: { kind: string }[] }[] };
  };
  expect(doctor.doctor.plugins.flatMap((s) => s.problems).map((p) => p.kind)).not.toContain(
    "sign_in",
  );
});

test("drme_a_pasted_address_of_another_sign_in_is_refused_before_any_trade", async () => {
  const { call, trust, service, signIns } = await setup();
  await trust();
  const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
  const back = service.allow(String(started.authorize_url));
  const wrong = await call("POST", "/v1/projects/a/plugins/trk/sign-in/other/finish", {
    url: back,
  });
  expect(wrong.status).toBe(400);
  expect(service.calls.filter((c) => c.path === "/oauth/token")).toEqual([]);
  expect(await signIns()).toMatchObject([{ connected: false }]);
  // The sign-in stays under way: the right card still finishes it.
  const right = bodyOf(
    await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker/finish", { url: back }),
  );
  expect(right.ok).toBe(true);
});

test("drme_a_public_address_under_a_path_keeps_its_path_and_a_paste_of_it_finishes", async () => {
  const { call, trust, service } = await setup({
    publicUrl: new URL("https://box.example.test/kodel/"),
  });
  await trust();
  const started = bodyOf(await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker", {}));
  expect(started.redirect_uri).toBe("https://box.example.test/kodel/v1/oauth/callback");
  const done = bodyOf(
    await call("POST", "/v1/projects/a/plugins/trk/sign-in/tracker/finish", {
      url: service.allow(String(started.authorize_url)),
    }),
  );
  expect(done.ok).toBe(true);
});
