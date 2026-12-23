/**
 * The egress proxy of a plugin's sidecar (docs/plans/browser_design.md, stage 6): only the hosts the person allows,
 * never an internal address, whatever a name resolves to; each refusal told with its host and port.
 */
import { describe, expect, test } from "bun:test";
import { request } from "node:http";
import { connect } from "node:net";
import { egressAllows, egressRulesOf, startEgressProxy } from "../src/plugins/egress-proxy";

const PUBLIC = "93.184.215.14";

/** A CONNECT through the proxy: the status line it answers. */
function connectThrough(port: number, target: string): Promise<string> {
  return new Promise((done) => {
    const s = connect(port, "127.0.0.1", () =>
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    );
    s.once("data", (d) => {
      done(d.toString("utf8").split("\r\n")[0] ?? "");
      s.destroy();
    });
    s.on("error", () => done("error"));
  });
}

describe("browser the egress proxy of a sidecar", () => {
  test("browser_egress_rules_name_hosts_and_their_subdomains", () => {
    expect(egressRulesOf(undefined)).toBe("*");
    expect(egressRulesOf("  ")).toBe("*");
    expect(egressRulesOf("Example.com, *.docs.dev bad_host")).toEqual([
      "example.com",
      "*.docs.dev",
    ]);
    const rules = egressRulesOf("example.com, *.docs.dev");
    expect(egressAllows(rules, "example.com")).toBe(true);
    expect(egressAllows(rules, "api.docs.dev")).toBe(true);
    expect(egressAllows(rules, "docs.dev")).toBe(false);
    expect(egressAllows(rules, "evil.com")).toBe(false);
    expect(egressAllows(rules, "example.com.evil.com")).toBe(false);
  });

  test("browser_egress_refuses_internal_addresses_and_names_that_resolve_there", async () => {
    const refused: string[] = [];
    const names: Record<string, string> = {
      "rebind.example": "10.0.0.5",
      "meta.example": "169.254.169.254",
      "ok.example": PUBLIC,
    };
    const proxy = await startEgressProxy({
      rules: "*",
      lookup: async (host) =>
        names[host] === undefined ? [] : [{ address: names[host] as string }],
      onRefused: (r) => refused.push(`${r.host}:${r.port} ${r.reason}`),
    });
    try {
      for (const target of [
        "rebind.example:443",
        "meta.example:80",
        "169.254.169.254:80",
        "192.168.1.1:80",
        "nowhere.example:443",
      ]) {
        expect(await connectThrough(proxy.port, target), target).toBe("HTTP/1.1 403 Forbidden");
      }
      expect(refused).toEqual([
        "rebind.example:443 its name resolves to an internal address",
        "meta.example:80 its name resolves to an internal address",
        "169.254.169.254:80 an internal address",
        "192.168.1.1:80 an internal address",
        "nowhere.example:443 its name does not resolve",
      ]);
    } finally {
      await proxy.close();
    }
  });

  test("browser_egress_refuses_a_host_the_person_did_not_allow_also_over_plain_http", async () => {
    const refused: string[] = [];
    const proxy = await startEgressProxy({
      rules: ["allowed.example"],
      lookup: async () => [{ address: PUBLIC }],
      onRefused: (r) => refused.push(`${r.host}:${r.port}`),
    });
    try {
      expect(await connectThrough(proxy.port, "other.example:443")).toBe("HTTP/1.1 403 Forbidden");
      // An address is never named by the rules: it cannot stand in for an allowed name.
      expect(await connectThrough(proxy.port, `${PUBLIC}:443`)).toBe("HTTP/1.1 403 Forbidden");
      const status = await new Promise<number>((done) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: proxy.port,
            path: "http://other.example/login?x=1",
            method: "GET",
          },
          (res) => {
            res.resume();
            done(res.statusCode ?? 0);
          },
        );
        req.on("error", () => done(0));
        req.end();
      });
      expect(status).toBe(403);
      // The journal keeps the host and port: no path, no query.
      expect(refused).toEqual(["other.example:443", `${PUBLIC}:443`, "other.example:80"]);
    } finally {
      await proxy.close();
    }
  });

  test("browser_egress_keeps_the_nodes_loopback_from_a_container", async () => {
    const proxy = await startEgressProxy({ rules: "*", loopback: false });
    try {
      expect(await connectThrough(proxy.port, "127.0.0.1:4317")).toBe("HTTP/1.1 403 Forbidden");
      expect(await connectThrough(proxy.port, "localhost:4317")).toBe("HTTP/1.1 403 Forbidden");
    } finally {
      await proxy.close();
    }
  });
});
