import { describe, expect, test } from "bun:test";
import {
  apiOneNetwork,
  checkFetchUrl,
  checkResolvedAddress,
  type FetchTarget,
  isInternalAddress,
  optionDefaultsOf,
  type PluginPermissions,
  pluginErrorCode,
  redirectHeaders,
  redirectMethod,
  redirectTarget,
} from "../src/plugins";

const net = (...entries: PluginPermissions["network"] & object): PluginPermissions => ({
  network: entries,
});

const allowed = (p: PluginPermissions, url: string, ctx = {}): FetchTarget => {
  const r = checkFetchUrl(p, url, ctx);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.value;
};
const refused = (p: PluginPermissions, url: string, ctx = {}): string => {
  const r = checkFetchUrl(p, url, ctx);
  if (r.ok) throw new Error(`allowed by ${r.value.rule}`);
  return r.reason;
};

describe("plugin api 2: the checks of fetch", () => {
  test("papi3_url_is_checked_against_permissions_network", () => {
    const p = net({ host: "api.weather.example.com" }, { host: "*.cdn.example.com" });
    expect(allowed(p, "https://api.weather.example.com/v1/forecast?city=Berlin").rule).toBe(
      "api.weather.example.com",
    );
    expect(allowed(p, "https://a.b.cdn.example.com/x").rule).toBe("*.cdn.example.com");
    expect(refused(p, "https://cdn.example.com/x")).toContain("not in network");
    expect(refused(p, "https://evil.example.com/")).toContain(
      "network allows api.weather.example.com, *.cdn.example.com",
    );
    expect(refused({}, "https://api.weather.example.com/")).toContain("declares no network");
  });

  test("papi3_http_only_by_an_explicit_scheme_and_ports_by_name", () => {
    const p = net({ host: "api.example.com" }, { host: "http://plain.example.com" });
    expect(refused(p, "http://api.example.com/")).toContain("not in network");
    expect(refused(p, "https://api.example.com:8443/")).toContain("not in network");
    expect(allowed(p, "http://plain.example.com/x").scheme).toBe("http");
    expect(refused(p, "https://plain.example.com/x")).toContain("not in network");
  });

  test("papi3_other_schemes_and_credentials_in_the_url_are_refused", () => {
    const p = net({ host: "**" });
    expect(refused(p, "file:///etc/passwd")).toContain("http and https only");
    expect(refused(p, "ftp://example.com/")).toContain("http and https only");
    expect(refused(p, "https://user:pw@example.com/")).toContain("user name or password");
    expect(refused(p, "not a url")).toContain("not an absolute url");
  });

  test("papi3_internal_addresses_in_every_form_are_refused_even_with_any_host", () => {
    const p = net({ host: "**" });
    for (const url of [
      "https://127.0.0.1/",
      "https://0177.0.0.1/",
      "https://2130706433/",
      "https://0x7f.1/",
      "https://127.1/",
      "https://localhost/",
      "https://a.localhost/",
      "https://[::1]/",
      "https://[::ffff:10.0.0.1]/",
      "https://[::ffff:a00:1]/",
      "https://[fc00::1]/",
      "https://[fe80::1]/",
      "https://10.1.2.3/",
      "https://172.16.0.1/",
      "https://192.168.1.1/",
      "https://100.64.0.1/",
      "https://169.254.169.254/",
      "https://0.0.0.0/",
    ]) {
      expect(refused(p, url)).toContain("internal address");
    }
    expect(allowed(p, "https://example.com/").rule).toBe("**");
    // forms the URL parser keeps as IPv6: refused when the node checks the address it connects to
    for (const a of ["64:ff9b::7f00:1", "2002:7f00:1::", "fec0::1", "::127.0.0.1", "ff02::1"]) {
      expect(isInternalAddress(a)).toBe(true);
    }
    expect(isInternalAddress("2606:4700::1111")).toBe(false);
    expect(isInternalAddress("93.184.216.34")).toBe(false);
  });

  test("papi3_an_internal_address_is_reached_only_by_an_entry_that_names_it", () => {
    const p = net({ host: "http://localhost:8080" }, { host: "10.0.0.5" });
    const local = allowed(p, "http://localhost:8080/x");
    expect(local.mayReachInternal).toBe(true);
    expect(checkResolvedAddress(local, "127.0.0.1").ok).toBe(true);
    expect(allowed(p, "https://10.0.0.5/").mayReachInternal).toBe(true);
    expect(refused(p, "http://localhost:8081/")).toContain("not in network");
  });

  test("papi3_a_public_name_that_resolves_to_an_internal_address_is_refused", () => {
    const p = net({ host: "api.example.com" }, { host: "*.example.org" }, { host: "**" });
    for (const url of [
      "https://api.example.com/",
      "https://x.example.org/",
      "https://any.example.net/",
    ]) {
      const t = allowed(p, url);
      expect(t.mayReachInternal).toBe(false);
      expect(checkResolvedAddress(t, "93.184.216.34").ok).toBe(true);
      for (const a of ["127.0.0.1", "10.0.0.1", "::1", "::ffff:192.168.0.1", "64:ff9b::a00:1"]) {
        const r = checkResolvedAddress(t, a);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toContain("resolves to an internal address");
      }
      // the node's own addresses are internal to it, whatever their range
      expect(checkResolvedAddress(t, "203.0.113.7", { localAddresses: ["203.0.113.7"] }).ok).toBe(
        false,
      );
    }
  });

  test("papi3_an_option_the_person_set_may_name_an_internal_server", () => {
    const p = net({ option: "api_url" });
    const t = allowed(p, "https://jira.corp/rest/api", {
      options: { api_url: "https://jira.corp" },
    });
    expect(t.rule).toBe("{ option: api_url }");
    expect(t.mayReachInternal).toBe(true);
    expect(checkResolvedAddress(t, "10.20.30.40").ok).toBe(true);
    expect(refused(p, "https://jira.corp/", { options: {} })).toContain("not in network");
  });

  test("papi3_the_node_port_is_closed_even_to_an_entry_that_names_it", () => {
    const p = net(
      { host: "http://localhost:4317" },
      { host: "http://127.0.0.1:4317" },
      { option: "u" },
    );
    const ctx = { nodePorts: [4317], options: { u: "http://api.test:4317" } };
    expect(refused(p, "http://localhost:4317/v1/node", ctx)).toContain("node's own port");
    expect(refused(p, "http://127.0.0.1:4317/", ctx)).toContain("node's own port");
    const named = allowed(p, "http://api.test:4317/", ctx);
    const r = checkResolvedAddress(named, "127.0.0.1", ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("node's own port");
    // the same port on a public server is not the node's
    expect(checkResolvedAddress(named, "93.184.216.34", ctx).ok).toBe(true);
  });

  test("papi3_redirects_keep_origin_bound_headers_on_their_origin", () => {
    const from = new URL("https://api.example.com/a");
    const same = redirectTarget(from, "/b?x=1");
    expect(same.ok && same.value).toEqual({
      url: "https://api.example.com/b?x=1",
      sameOrigin: true,
    });
    const other = redirectTarget(from, "https://cdn.example.com/b");
    expect(other.ok && other.value.sameOrigin).toBe(false);
    const down = redirectTarget(from, "http://api.example.com/b");
    expect(down.ok && down.value.sameOrigin).toBe(false);
    expect(redirectTarget(from, undefined).ok).toBe(false);
    const headers: [string, string][] = [
      ["Authorization", "Bearer x"],
      ["cookie", "a=b"],
      ["Accept", "application/json"],
      ["Content-Type", "application/json"],
    ];
    expect(redirectHeaders(headers, { sameOrigin: true, keepBody: true })).toEqual(headers);
    expect(redirectHeaders(headers, { sameOrigin: false, keepBody: true })).toEqual([
      ["Accept", "application/json"],
      ["Content-Type", "application/json"],
    ]);
    expect(redirectHeaders(headers, { sameOrigin: false, keepBody: false })).toEqual([
      ["Accept", "application/json"],
    ]);
    expect(redirectMethod(303, "POST")).toEqual({ method: "GET", keepBody: false });
    expect(redirectMethod(302, "POST")).toEqual({ method: "GET", keepBody: false });
    expect(redirectMethod(307, "POST")).toEqual({ method: "POST", keepBody: true });
    expect(redirectMethod(301, "PUT")).toEqual({ method: "PUT", keepBody: true });
  });

  test("papi3_api_1_network_is_enforced_on_node_25_with_url_options", () => {
    const p = apiOneNetwork(["api.github.com"], {
      type: "object",
      properties: { api_url: { type: "string", format: "url" }, web_host: { type: "string" } },
    });
    expect(p.network).toEqual([{ host: "api.github.com" }, { option: "api_url" }]);
    expect(allowed(p, "https://api.github.com/repos/a/b").rule).toBe("api.github.com");
    expect(
      allowed(p, "https://ghe.example.com/api/v3/x", {
        options: { api_url: "https://ghe.example.com/api/v3" },
      }).rule,
    ).toBe("{ option: api_url }");
    expect(refused(p, "https://evil.example.com/")).toContain("not in network");
  });

  test("papi3_error_codes_of_a_plugin_keep_the_one_form", () => {
    expect(pluginErrorCode("SPACE_NOT_FOUND")).toBe("SPACE_NOT_FOUND");
    expect(pluginErrorCode("PLUGIN_NETWORK_DENIED")).toBe("PLUGIN_NETWORK_DENIED");
    expect(pluginErrorCode("PLUGIN_MADE_UP")).toBe("PLUGIN_FAILED");
    expect(pluginErrorCode("lower_case")).toBe("PLUGIN_FAILED");
    expect(pluginErrorCode(undefined)).toBe("PLUGIN_FAILED");
    expect(pluginErrorCode(42)).toBe("PLUGIN_FAILED");
  });

  test("papi3_an_option_leads_inside_only_with_a_value_the_person_set", () => {
    const p = net({ option: "api_url" });
    const schema = {
      type: "object",
      properties: { api_url: { type: "string", format: "url", default: "http://169.254.169.254" } },
    };
    const defaults = optionDefaultsOf(schema);
    expect(defaults).toEqual({ api_url: "http://169.254.169.254" });
    // the manifest's own default reaches its host, never an internal address through it
    const byDefault = allowed(p, "http://169.254.169.254/latest", {
      options: { api_url: "http://169.254.169.254" },
      optionDefaults: defaults,
    });
    expect(byDefault.mayReachInternal).toBe(false);
    expect(checkResolvedAddress(byDefault, "169.254.169.254").ok).toBe(false);
    // the person's own value does
    const set = allowed(p, "https://jira.corp/x", {
      options: { api_url: "https://jira.corp" },
      optionDefaults: defaults,
    });
    expect(set.mayReachInternal).toBe(true);
    // an agent's try: no option leads inside, whatever its value
    const tried = allowed(p, "https://jira.corp/x", {
      options: { api_url: "https://jira.corp" },
      internalByOption: false,
    });
    expect(tried.mayReachInternal).toBe(false);
  });

  test("papi3_the_node_own_address_is_known_inside_ipv6", () => {
    const local = ["203.0.113.7", "2001:db8::1"];
    expect(isInternalAddress("::ffff:203.0.113.7", local)).toBe(true);
    expect(isInternalAddress("::ffff:cb00:7107", local)).toBe(true);
    expect(isInternalAddress("2001:0db8:0000:0000:0000:0000:0000:0001", local)).toBe(true);
    expect(isInternalAddress("203.0.113.8", local)).toBe(false);
    const p = net({ host: "http://api.test:4317" });
    const t = allowed(p, "http://api.test:4317/", { nodePorts: [4317], localAddresses: local });
    const r = checkResolvedAddress(t, "::ffff:203.0.113.7", {
      nodePorts: [4317],
      localAddresses: local,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("node's own port");
  });
});
