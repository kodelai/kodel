import { describe, expect, test } from "bun:test";
import type { KodelError } from "../src";
import {
  authWaits,
  decodePluginSecrets,
  decodePluginSignIns,
  encodePluginSecrets,
  encodePluginSignIns,
  isGitHubRequest,
  isSignInPage,
  oauthUrlProblem,
  type PluginManifest,
  parseManifest,
  pluginSourceKey,
  runnableFlows,
  secretScope,
  signInHosts,
  validateOptions,
} from "../src/plugins";

const manifest = (extra: Record<string, unknown> = {}): PluginManifest =>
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
          optional_key: { type: "string", secret: true },
          space: { type: "string" },
        },
        required: ["token", "team_token"],
      },
      auth: [
        {
          name: "account",
          provider: "oauth2",
          title: "Weather account",
          required: true,
          flows: ["device", "code"],
          authorize_url: "https://auth.weather.example.com/authorize",
          token_url: "https://auth.weather.example.com/token",
          device_url: "https://device.weather.example.com/device",
          scopes: ["forecast:read"],
          client_id: "kodel-weather",
        },
        { name: "github", provider: "github", required: true },
        {
          name: "later",
          provider: "oauth2",
          flows: ["code"],
          required: false,
          authorize_url: "https://auth.weather.example.com/authorize",
          token_url: "https://auth.weather.example.com/token",
        },
      ],
      tools: [
        {
          name: "forecast",
          description: "The forecast.",
          input: { type: "object", properties: {} },
        },
      ],
      ...extra,
    }),
  );

const SOURCE = "git:https://example.com/weather.git";

describe("papi2auth: the records of secrets and sign-ins", () => {
  test("papi2auth_secrets_record_round_trips_in_a_fixed_order", () => {
    const text = encodePluginSecrets({
      v: 1,
      plugin: "weather",
      source: SOURCE,
      node: { token: { value: "t-1", set_by: "local", set_at: 5 } },
      projects: {
        zeta: { team_token: { value: "z", set_by: "device d1", set_at: 7 } },
        alpha: { team_token: { value: "a", set_by: "terminal", set_at: 6 } },
        empty: {},
      },
    });
    const back = decodePluginSecrets(JSON.parse(text), "weather", SOURCE);
    expect(Object.keys(back.projects)).toEqual(["alpha", "zeta"]);
    expect(encodePluginSecrets(back)).toBe(text);
  });

  test("papi2auth_newer_record_says_upgrade_and_a_bad_one_cannot_be_read", () => {
    const newer = () =>
      decodePluginSecrets({ v: 2, plugin: "weather", source: SOURCE }, "weather", SOURCE);
    expect(newer).toThrow(/version 2: upgrade kodel/);
    const bad = () =>
      decodePluginSecrets(
        { v: 1, plugin: "weather", source: SOURCE, node: { t: { value: 1 } }, projects: {} },
        "weather",
        SOURCE,
      );
    expect(bad).toThrow(/cannot be read/);
    try {
      bad();
    } catch (e) {
      expect((e as KodelError).code).toBe("UNSUPPORTED_FORMAT");
    }
    // A record of another plugin is never read as this one's.
    expect(() =>
      decodePluginSecrets(
        { v: 1, plugin: "other", source: SOURCE, node: {}, projects: {} },
        "weather",
        SOURCE,
      ),
    ).toThrow();
    // Nor a record of the same plugin from another source.
    expect(() =>
      decodePluginSecrets(
        { v: 1, plugin: "weather", source: "folder:/x", node: {}, projects: {} },
        "weather",
        SOURCE,
      ),
    ).toThrow();
    // Nor one whose names an object has of its own.
    expect(() =>
      decodePluginSecrets(
        JSON.parse(
          `{"v":1,"plugin":"weather","source":${JSON.stringify(SOURCE)},"node":{"__proto__":{"value":"x","set_by":"local","set_at":1}},"projects":{}}`,
        ),
        "weather",
        SOURCE,
      ),
    ).toThrow(/cannot be read/);
  });

  test("papi2auth_sign_ins_record_round_trips", () => {
    const text = encodePluginSignIns({
      v: 1,
      plugin: "weather",
      source: SOURCE,
      sign_ins: {
        account: {
          access_token: "at",
          token_type: "Bearer",
          refresh_token: "rt",
          expires_at: 1000,
          scopes: ["forecast:read"],
          client_id: "kodel-weather",
          token_url: "https://auth.weather.example.com/token",
          set_by: "local",
          set_at: 1,
        },
      },
      clients: {
        account: {
          client_id: "own",
          client_secret: "s",
          token_url: "https://auth.weather.example.com/token",
          device_url: "https://auth.weather.example.com/device",
          set_by: "local",
          set_at: 2,
        },
      },
    });
    expect(encodePluginSignIns(decodePluginSignIns(JSON.parse(text), "weather", SOURCE))).toBe(
      text,
    );
    // A token kept for an address that is not https is not read.
    const raw = JSON.parse(text);
    raw.sign_ins.account.token_url = "http://auth.weather.example.com/token";
    expect(() => decodePluginSignIns(raw, "weather", SOURCE)).toThrow(/cannot be read/);
  });
});

describe("papi2auth: the rules", () => {
  test("papi2auth_a_required_secret_is_not_asked_of_the_settings", () => {
    expect(validateOptions(manifest().options, {})).toMatchObject({ ok: true });
  });

  test("papi2auth_source_key_keeps_the_source_and_drops_the_version", () => {
    expect(
      pluginSourceKey({
        kind: "git",
        url: "https://example.com/w.git",
        commit: "abc",
        subdir: "p",
      }),
    ).toBe("git:https://example.com/w.git//p");
    expect(pluginSourceKey({ kind: "version", id: "w", version: 3 })).toBe("plugin:w");
    expect(pluginSourceKey({ kind: "folder", path: "/x/w" })).toBe("folder:/x/w");
  });

  test("papi2auth_oauth_addresses_are_https_and_never_internal", () => {
    expect(oauthUrlProblem("https://auth.example.com/token")).toBeUndefined();
    expect(oauthUrlProblem("http://auth.example.com/token")).toMatch(/https only/);
    expect(oauthUrlProblem("https://127.0.0.1/token")).toMatch(/internal/);
    expect(oauthUrlProblem("https://[::1]/token")).toMatch(/internal/);
    expect(oauthUrlProblem("https://localhost/token")).toMatch(/internal/);
    expect(oauthUrlProblem("https://u:p@auth.example.com/token")).toMatch(/no user/);
    expect(oauthUrlProblem("not a url")).toMatch(/not an address/);
  });

  test("papi2auth_verification_page_must_be_on_a_sign_in_host", () => {
    const decl = manifest().auth?.[0];
    if (decl === undefined) throw new Error("no sign-in");
    expect(signInHosts(decl).sort()).toEqual([
      "auth.weather.example.com",
      "device.weather.example.com",
    ]);
    expect(isSignInPage(decl, "https://device.weather.example.com/activate")).toBe(true);
    expect(isSignInPage(decl, "https://auth.weather.example.com/device?x=1")).toBe(true);
    expect(isSignInPage(decl, "https://evil.example.com/device")).toBe(false);
    expect(isSignInPage(decl, "http://device.weather.example.com/activate")).toBe(false);
  });

  test("papi2auth_github_header_only_for_github_hosts", () => {
    expect(isGitHubRequest("https://api.github.com/repos/a/b")).toBe(true);
    expect(isGitHubRequest("https://github.com/a/b.git")).toBe(true);
    expect(isGitHubRequest("https://uploads.github.com/x")).toBe(true);
    expect(isGitHubRequest("https://API.GitHub.com/x")).toBe(true);
    expect(isGitHubRequest("https://api.github.com.evil.com/x")).toBe(false);
    expect(isGitHubRequest("https://evil.com/?h=api.github.com")).toBe(false);
    expect(isGitHubRequest("http://api.github.com/x")).toBe(false);
    expect(isGitHubRequest("https://api.github.com:8443/x")).toBe(false);
    expect(isGitHubRequest("https://ghe.corp.example/api/v3")).toBe(false);
    expect(isGitHubRequest("https://ghe.corp.example/api/v3", ["ghe.corp.example"])).toBe(true);
  });

  test("papi2auth_unknown_flows_are_no_error_and_device_is_offered", () => {
    const m = manifest();
    const [account, , later] = m.auth ?? [];
    expect(account && runnableFlows(account)).toEqual(["device"]);
    expect(later && runnableFlows(later)).toEqual([]);
  });

  test("papi2auth_required_secrets_and_sign_ins_keep_the_plugin_waiting", () => {
    const m = manifest();
    expect(secretScope(m, "token")).toBe("node");
    expect(secretScope(m, "team_token")).toBe("project");
    expect(secretScope(m, "space")).toBeUndefined();
    const none = authWaits(m, { secretSet: () => false, signedIn: () => false });
    expect(none.map((w) => [w.kind, w.name, w.title])).toEqual([
      ["secret", "token", "API token"],
      ["secret", "team_token", "team_token"],
      ["sign_in", "account", "Weather account"],
      ["sign_in", "github", "github"],
    ]);
    expect(authWaits(m, { secretSet: () => true, signedIn: () => true })).toEqual([]);
  });

  test("papi2auth_required_sign_in_this_kodel_cannot_run_waits_with_a_reason", () => {
    const m = manifest({
      auth: [
        { name: "sso", provider: "saml", required: true },
        {
          name: "code_only",
          provider: "oauth2",
          flows: ["code"],
          required: true,
          authorize_url: "https://a.example.com/authorize",
          token_url: "https://a.example.com/token",
        },
      ],
    });
    const waits = authWaits(m, { secretSet: () => true, signedIn: () => true });
    expect(waits.map((w) => [w.name, typeof w.reason])).toEqual([
      ["sso", "string"],
      ["code_only", "string"],
    ]);
  });
});
