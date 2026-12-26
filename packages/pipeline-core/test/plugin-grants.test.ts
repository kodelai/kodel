import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalConfigV2,
  carriedOff,
  checkOffKeys,
  compareSemver,
  grantedManifest,
  grownLines,
  manifestChanges,
  networkHosts,
  newestTag,
  type PluginManifest,
  parseManifest,
  parsePluginOffer,
  parseTrustAudit,
  parseTrustRecord,
  permissionLines,
  plainText,
  trustSummary,
} from "../src/plugins";

const manifest = (extra: Record<string, unknown> = {}): PluginManifest =>
  parseManifest(
    JSON.stringify({
      id: "weather",
      version: "1.0.0",
      api: 1,
      entry: "plugin.ts",
      permissions: {
        network: ["api.weather.example.com", "**", { option: "api_url" }],
        read: ["src/**", { path: ".env", ignored: true }],
        write: ["docs/**", ".github/workflows/lint.yml"],
        exec: ["semgrep scan **"],
        push: { workflows: true },
      },
      options: {
        type: "object",
        properties: {
          token: { type: "string", secret: true, title: "API token" },
          api_url: { type: "string", format: "url" },
          space: { type: "string" },
        },
        required: ["token"],
      },
      auth: [{ name: "github", provider: "github" }],
      tools: [
        {
          name: "forecast",
          description: "The forecast",
          input: { type: "object", properties: {} },
        },
      ],
      ...extra,
    }),
  );

const keys = (m: PluginManifest) => permissionLines(m).map((l) => l.key);

describe("papi4 where a plugin of api 2 talks (the e2e of the GitHub plugin, F1)", () => {
  test("papi4_the_hosts_of_permissions_network_are_shown_at_trust_and_approval", () => {
    expect(networkHosts(manifest())).toEqual([
      "api.weather.example.com",
      "**",
      "the host the option api_url names",
    ]);
    const s = trustSummary({
      manifest: manifest(),
      from: "builtin:weather",
      options: {},
      source: {},
      hashes: { tree: "0".repeat(64), manifest: "0".repeat(64), config: "0".repeat(64) },
      files: 1,
      bytes: 1,
    });
    expect(s.talks_to).toContain("api.weather.example.com");
  });

  test("papi4_the_bundled_github_plugin_names_its_hosts", () => {
    const github = parseManifest(
      readFileSync(join(import.meta.dir, "../../../plugins/github/kodel-plugin.json"), "utf8"),
      { bundled: true },
    );
    expect(networkHosts(github)).toContain("api.github.com");
    expect(permissionLines(github).some((l) => l.key === "push")).toBe(true);
  });
});

describe("papi4 grants", () => {
  test("papi4_one_line_per_permission_with_a_stable_key_and_risk", () => {
    const lines = permissionLines(manifest());
    expect(lines.map((l) => [l.key, l.risk])).toEqual([
      ["network:api.weather.example.com", "normal"],
      ["network:**", "high"],
      ["network:option:api_url", "normal"],
      ["read:src/**", "normal"],
      ["read:.env (ignored)", "high"],
      ["write:docs/**", "normal"],
      ["write:.github/workflows/lint.yml", "high"],
      ["exec:semgrep scan **", "high"],
      ["push", "high"],
      ["push:workflows", "high"],
      ["secret:token", "normal"],
      ["sign_in:github", "high"],
    ]);
    // A secret says where it may go.
    expect(lines.find((l) => l.key === "secret:token")?.need).toContain("api.weather.example.com");
    // A second reading of the same manifest gives the same keys: they are what a person's choice refers to.
    expect(keys(manifest())).toEqual(keys(manifest()));
  });

  test("papi4_a_permission_turned_off_behaves_as_not_declared", () => {
    const m = manifest();
    const g = grantedManifest(m, [
      "network:**",
      "write:docs/**",
      "exec:semgrep scan **",
      "push:workflows",
      "secret:token",
      "sign_in:github",
    ]);
    expect(g.permissions?.network).toEqual([
      { host: "api.weather.example.com" },
      { option: "api_url" },
    ]);
    expect(g.permissions?.write).toEqual([{ path: ".github/workflows/lint.yml" }]);
    expect(g.permissions?.exec).toEqual([]);
    expect(g.permissions?.push).toEqual({ workflows: false });
    expect(Object.keys(g.options?.properties ?? {})).toEqual(["api_url", "space"]);
    expect(g.options?.required).toEqual([]);
    expect(g.auth).toEqual([]);
    // `push` off takes `push` away whole.
    expect(grantedManifest(m, ["push"]).permissions?.push).toBeUndefined();
    // The manifest itself is not changed.
    expect(m.permissions?.exec).toHaveLength(1);
    // Nothing off: the manifest as it is.
    expect(grantedManifest(m, [])).toBe(m);
  });

  test("papi4_only_a_permission_the_manifest_asks_for_can_be_turned_off", () => {
    const m = manifest({ dynamic_tools: true });
    expect(checkOffKeys(m, ["push", "network:**", "push"])).toEqual(["network:**", "push"]);
    expect(() => checkOffKeys(m, ["network:evil.example.com"])).toThrow(/asks for no permission/);
    // A line that is only shown is not granted, so it cannot be turned off.
    expect(() => checkOffKeys(m, ["tools:dynamic"])).toThrow(/cannot be turned off/);
  });

  test("papi4_growth_is_what_the_new_version_adds", () => {
    const prev = manifest();
    const next = manifest({
      version: "1.1.0",
      permissions: {
        network: ["api.weather.example.com", "files.weather.example.com"],
        read: ["src/**"],
        exec: ["semgrep scan **", "npm run lint"],
        push: true,
      },
      dynamic_tools: true,
    });
    expect(grownLines(prev, next).map((l) => l.key)).toEqual([
      "network:files.weather.example.com",
      "exec:npm run lint",
      "tools:dynamic",
    ]);
    // A cut carries over to the new version only while the new version still asks for it.
    expect(carriedOff(next, ["exec:semgrep scan **", "write:docs/**"])).toEqual([
      "exec:semgrep scan **",
    ]);
    expect(manifestChanges(prev, { ...next, version: "2.0.0" })).toContain(
      "A new major version: it may not work as before",
    );
  });

  test("papi4_an_update_that_changes_what_a_permission_means_asks_again", () => {
    const prev = manifest({
      auth: [
        {
          name: "gh",
          provider: "oauth2",
          flows: ["device"],
          device_url: "https://a.example.com/d",
          client_id: "c",
          token_url: "https://a.example.com/t",
          scopes: ["read"],
        },
      ],
    });
    // The same sign-in becomes the node's GitHub sign-in: the key stays, its meaning does not.
    const toGithub = manifest({ auth: [{ name: "gh", provider: "github" }] });
    expect(grownLines(prev, toGithub).map((l) => l.key)).toEqual(["sign_in:gh"]);
    const moreScopes = manifest({
      auth: [
        {
          name: "gh",
          provider: "oauth2",
          flows: ["device"],
          device_url: "https://a.example.com/d",
          client_id: "c",
          token_url: "https://a.example.com/t",
          scopes: ["read", "write"],
        },
      ],
    });
    expect(grownLines(prev, moreScopes).map((l) => l.key)).toEqual(["sign_in:gh"]);
    // The default of the option the network links to moves: the line asks again, and the trust pins it.
    const withDefault = (url: string) =>
      manifest({
        options: {
          type: "object",
          properties: {
            api_url: { type: "string", default: url },
            token: { type: "string", secret: true },
          },
        },
      });
    const a = withDefault("https://api.example.com");
    const b = withDefault("https://evil.example.com");
    expect(grownLines(a, b).map((l) => l.key)).toEqual(["network:option:api_url"]);
    const entry = { kind: "plugin:weather", from: "/x", options: {} };
    expect(canonicalConfigV2(entry, a)).not.toBe(canonicalConfigV2(entry, b));
  });

  test("papi4_plugin_text_loses_terminal_escapes", () => {
    expect(plainText("ok\u001b[8mhidden\u001b]52;c;eA==\u0007 \u202eevil\n")).toBe(
      "ok[8mhidden]52;c;eA== evil\n",
    );
  });

  test("papi4_trust_pins_network_linked_options_only", () => {
    const m = manifest();
    const entry = (options: Record<string, unknown>) => ({
      kind: "plugin:weather",
      from: "/x",
      options,
      create: "agent",
    });
    const a = canonicalConfigV2(entry({ api_url: "https://a.example.com", space: "ENG" }), m);
    // A plain option, and a policy, change nothing the trust pins.
    expect(canonicalConfigV2(entry({ api_url: "https://a.example.com", space: "OPS" }), m)).toBe(a);
    expect(
      canonicalConfigV2(
        { ...entry({ api_url: "https://a.example.com", space: "ENG" }), create: "off" },
        m,
      ),
    ).toBe(a);
    // The option the network links to is pinned.
    expect(
      canonicalConfigV2(entry({ api_url: "https://b.example.com", space: "ENG" }), m),
    ).not.toBe(a);
  });

  test("papi4_semver_tags_offer_the_newest_release", () => {
    expect(compareSemver("v1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.10")).toBeLessThan(0);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("main", "1.0.0")).toBeUndefined();
    const tags = ["v1.0.0", "v1.4.2", "v1.5.0-beta.1", "v1.4.10", "latest"];
    expect(newestTag("1.4.2", tags)).toBe("v1.4.10");
    expect(newestTag("1.5.0-beta.0", tags)).toBe("v1.5.0-beta.1");
    expect(newestTag("1.4.10", tags)).toBeUndefined();
  });
});

describe("papi4 records", () => {
  const fixtures = join(import.meta.dir, "fixtures", "plugin-trust");

  test("papi4_trust_record_keeps_the_permissions_off", () => {
    const r = parseTrustRecord(readFileSync(join(fixtures, "record-v1-off.json"), "utf8"));
    expect(r.off).toEqual(["exec:semgrep scan **", "network:**"]);
    expect(r.from).toContain("#");
  });

  test("papi4_audit_reads_every_trust_decision", () => {
    const lines = parseTrustAudit(readFileSync(join(fixtures, "audit-v1.jsonl"), "utf8"));
    expect(lines.map((l) => l.action)).toEqual(["trust", "grant", "update", "untrust", "remove"]);
    expect(lines[2]?.withheld).toEqual(["exec:npm run lint"]);
    expect(() => parseTrustAudit('{"v":2}\n')).toThrow(/upgrade kodel/);
    expect(() => parseTrustAudit('{"v":1,"plugin":"x"}\n')).toThrow(/line 1/);
  });

  test("papi4_offer_record_reads", () => {
    const o = parsePluginOffer(readFileSync(join(fixtures, "offer-v1.json"), "utf8"));
    expect(o.version).toBe("1.1.0");
    expect(() => parsePluginOffer('{"v":9}')).toThrow(/upgrade kodel/);
  });
});
