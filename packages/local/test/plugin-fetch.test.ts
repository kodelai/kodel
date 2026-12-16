/**
 * The node's side of a plugin's `fetch` (plugin api 2, part 3), against real servers on the loopback: one test per
 * path a request can take (direct, redirect, proxy, TLS) and per refusal. The names a plugin asks for are resolved by
 * a fake resolver, so a "public" name can be made to answer with the loopback.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginPermissions } from "@kodel-ai/pipeline-core/plugins";
import type { PluginAuth } from "../src/plugins/auth";
import { refusingPluginAuth } from "../src/plugins/auth";
import { type NodeFetchDeps, nodeFetch, proxyFor } from "../src/plugins/fetch";

interface Seen {
  host?: string;
  authorization?: string;
  path?: string;
  method?: string;
  body?: string;
}

const seen: Seen[] = [];
let server: http.Server;
let port = 0;
let proxy: net.Server;
let proxyPort = 0;
const tunnels: string[] = [];
let tlsServer: https.Server | undefined;
let tlsPort = 0;
let ca: string | undefined;
let dir = "";
/** A server that answers with bytes written by hand: framings and encodings no real server would send. */
let raw: net.Server;
let rawPort = 0;
const rawSeen: string[] = [];

const listen = (s: net.Server): Promise<number> =>
  new Promise((resolve) =>
    s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)),
  );

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "kodel-fetch-"));
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      seen.push({
        host: req.headers.host,
        authorization: req.headers.authorization,
        path: url.pathname,
        method: req.method,
        body: Buffer.concat(chunks).toString(),
      });
      const to = url.searchParams.get("to");
      if (to !== null) {
        res.writeHead(Number(url.searchParams.get("status") ?? 302), { location: to });
        res.end();
        return;
      }
      if (url.pathname === "/bomb") {
        // 11 MB of zeros, a few KB on the wire
        res.writeHead(200, { "content-encoding": "gzip" });
        res.end(zlib.gzipSync(Buffer.alloc(11 * 1024 * 1024)));
        return;
      }
      if (url.pathname === "/big") {
        res.writeHead(200, { "content-length": String(11 * 1024 * 1024) });
        res.end(Buffer.alloc(11 * 1024 * 1024));
        return;
      }
      if (url.pathname === "/br") {
        res.writeHead(200, { "content-encoding": "br", "content-type": "text/plain" });
        res.end(zlib.brotliCompressSync(Buffer.from("hello, decompressed")));
        return;
      }
      if (url.pathname === "/slow") {
        setTimeout(() => res.end("late"), 2_000);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-test": "1" });
      res.end(JSON.stringify({ ok: true, path: url.pathname }));
    });
  });
  port = await listen(server);
  proxy = net.createServer((client) => {
    client.once("data", (head: Buffer) => {
      const line = head.toString().split("\r\n")[0] ?? "";
      const m = /^CONNECT (\S+) HTTP/.exec(line);
      if (!m?.[1]) {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      tunnels.push(m[1]);
      const at = m[1].lastIndexOf(":");
      const upstream = net.connect(
        Number(m[1].slice(at + 1)),
        m[1].slice(0, at).replace(/^\[|\]$/g, ""),
        () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          upstream.pipe(client);
          client.pipe(upstream);
        },
      );
      upstream.on("error", () => client.destroy());
    });
  });
  proxyPort = await listen(proxy);
  raw = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (head: Buffer) => {
      const line = head.toString("latin1").split("\r\n")[0] ?? "";
      rawSeen.push(line);
      const path = line.split(" ")[1] ?? "";
      const gz = zlib.gzipSync(randomBytes(64 * 1024));
      if (path === "/redirect-cut") {
        // a redirect whose body ends before its length: nobody reads it, and it must not take the node down
        socket.end("HTTP/1.1 302 Found\r\nLocation: /plain\r\nContent-Length: 100\r\n\r\nabc");
      } else if (path === "/gzip-cut") {
        socket.end(
          Buffer.concat([
            Buffer.from(
              `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${gz.length}\r\n\r\n`,
            ),
            gz.subarray(0, 200),
          ]),
        );
      } else if (path === "/layers") {
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Encoding: gzip, gzip, gzip, gzip\r\nContent-Length: 3\r\n\r\nabc",
        );
      } else if (path === "/three-hundred") {
        socket.end(
          "HTTP/1.1 300 Multiple Choices\r\nLocation: /plain\r\nContent-Length: 0\r\n\r\n",
        );
      } else if (path === "/bad-chunk") {
        socket.end("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1g\r\nab\r\n0\r\n\r\n");
      } else {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nplain");
      }
    });
  });
  rawPort = await listen(raw);
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=api.test",
        "-addext",
        "subjectAltName=DNS:api.test",
      ],
      { stdio: "ignore" },
    );
    ca = readFileSync(join(dir, "cert.pem"), "utf8");
    tlsServer = https.createServer(
      { key: readFileSync(join(dir, "key.pem")), cert: ca },
      (req, res) => {
        seen.push({ host: req.headers.host, path: req.url ?? "" });
        res.end("tls ok");
      },
    );
    tlsPort = await listen(tlsServer);
  } catch {
    tlsServer = undefined; // no openssl here: the TLS path is skipped, and says so
  }
});

afterAll(() => {
  server?.close();
  proxy?.close();
  raw?.close();
  tlsServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

const names: Record<string, string> = {};
const lookups: string[] = [];

function deps(permissions: PluginPermissions, extra: Partial<NodeFetchDeps> = {}): NodeFetchDeps {
  return {
    plugin: "weather",
    project: "p1",
    permissions,
    options: {},
    signal: new AbortController().signal,
    nodePorts: [],
    localAddresses: [],
    env: {},
    lookup: async (host) => {
      lookups.push(host);
      const a = names[host];
      if (a === undefined) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      return [{ address: a, family: 4 }];
    },
    ...extra,
  };
}

const get = (url: string, headers: [string, string][] = []) => ({
  url,
  method: "GET",
  headers,
  redirect: "follow" as const,
});

async function refusal(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    if (e instanceof KodelError) return e;
    throw e;
  }
  throw new Error("it did not fail");
}

describe("plugin api 2: the node makes a plugin's request", () => {
  test("papi3_fetch_to_an_allowed_host_answers_and_a_denied_one_is_refused", async () => {
    const local = `http://127.0.0.1:${port}`;
    const p: PluginPermissions = { network: [{ host: local }] };
    const res = await nodeFetch(get(`${local}/v1/x?a=1`), deps(p));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString())).toEqual({ ok: true, path: "/v1/x" });
    expect(res.headers).toContainEqual(["x-test", "1"]);
    const e = await refusal(nodeFetch(get(`http://127.0.0.1:${port + 1}/`), deps(p)));
    expect(e.code).toBe("PLUGIN_NETWORK_DENIED");
    expect(e.message).toContain("weather may not reach");
  });

  test("papi3_fetch_connects_to_the_address_it_checked_once", async () => {
    names["api.test"] = "127.0.0.1";
    lookups.length = 0;
    seen.length = 0;
    const options = { api_url: `http://api.test:${port}` };
    const res = await nodeFetch(get(`http://api.test:${port}/pinned`), {
      ...deps({ network: [{ option: "api_url" }] }),
      options,
    });
    expect(res.status).toBe(200);
    expect(lookups).toEqual(["api.test"]);
    // the request goes to the address, named as the host the plugin asked for
    expect(seen[0]?.host).toBe(`api.test:${port}`);
  });

  test("papi3_fetch_refuses_a_public_name_that_resolves_to_an_internal_address", async () => {
    names["rebind.example.com"] = "127.0.0.1";
    const e = await refusal(
      nodeFetch(
        get(`http://rebind.example.com:${port}/`),
        deps({ network: [{ host: `http://rebind.example.com:${port}` }] }),
      ),
    );
    expect(e.code).toBe("PLUGIN_NETWORK_DENIED");
    expect(e.message).toContain("resolves to an internal address");
  });

  test("papi3_fetch_refuses_the_node_port_even_when_named", async () => {
    const local = `http://127.0.0.1:${port}`;
    const e = await refusal(
      nodeFetch(
        get(`${local}/v1/node`),
        deps({ network: [{ host: local }] }, { nodePorts: [port] }),
      ),
    );
    expect(e.code).toBe("PLUGIN_NETWORK_DENIED");
    expect(e.message).toContain("node's own port");
  });

  test("papi3_fetch_checks_every_redirect", async () => {
    const local = `http://127.0.0.1:${port}`;
    const p: PluginPermissions = { network: [{ host: local }] };
    const ok = await nodeFetch(get(`${local}/a?to=${encodeURIComponent("/b")}`), deps(p));
    expect(ok.redirected).toBe(true);
    expect(ok.url).toBe(`${local}/b`);
    const e = await refusal(
      nodeFetch(
        get(`${local}/a?to=${encodeURIComponent("https://evil.example.com/steal")}`),
        deps(p),
      ),
    );
    expect(e.code).toBe("PLUGIN_NETWORK_DENIED");
    expect(e.message).toContain("evil.example.com");
    const manual = await nodeFetch(
      { ...get(`${local}/a?to=${encodeURIComponent("/b")}`), redirect: "manual" },
      deps(p),
    );
    expect(manual.status).toBe(302);
  });

  test("papi3_fetch_drops_authorization_on_a_redirect_to_another_origin", async () => {
    names["api.test"] = "127.0.0.1";
    names["other.test"] = "127.0.0.1";
    const options = { a: `http://api.test:${port}`, b: `http://other.test:${port}` };
    const d = { ...deps({ network: [{ option: "a" }, { option: "b" }] }), options };
    seen.length = 0;
    await nodeFetch(
      get(`http://api.test:${port}/one?to=${encodeURIComponent(`http://api.test:${port}/two`)}`, [
        ["Authorization", "Bearer t"],
      ]),
      d,
    );
    expect(seen.map((s) => s.authorization)).toEqual(["Bearer t", "Bearer t"]);
    seen.length = 0;
    await nodeFetch(
      get(`http://api.test:${port}/one?to=${encodeURIComponent(`http://other.test:${port}/two`)}`, [
        ["Authorization", "Bearer t"],
        ["Cookie", "s=1"],
      ]),
      d,
    );
    expect(seen.map((s) => s.authorization)).toEqual(["Bearer t", undefined]);
    expect(seen[1]?.host).toBe(`other.test:${port}`);
  });

  test("papi3_fetch_303_turns_a_post_into_a_get_without_its_body", async () => {
    const local = `http://127.0.0.1:${port}`;
    seen.length = 0;
    await nodeFetch(
      {
        url: `${local}/form?status=303&to=${encodeURIComponent("/done")}`,
        method: "POST",
        headers: [["content-type", "text/plain"]],
        body: Buffer.from("payload"),
        redirect: "follow",
      },
      deps({ network: [{ host: local }] }),
    );
    expect(seen.map((s) => [s.method, s.body])).toEqual([
      ["POST", "payload"],
      ["GET", ""],
    ]);
  });

  test("papi3_fetch_limits_the_response_after_decompression", async () => {
    const local = `http://127.0.0.1:${port}`;
    const p: PluginPermissions = { network: [{ host: local }] };
    const bomb = await refusal(nodeFetch(get(`${local}/bomb`), deps(p)));
    expect(bomb.code).toBe("PLUGIN_RESPONSE_TOO_LARGE");
    expect(bomb.message).toContain("after it is decompressed");
    const big = await refusal(nodeFetch(get(`${local}/big`), deps(p)));
    expect(big.code).toBe("PLUGIN_RESPONSE_TOO_LARGE");
    const br = await nodeFetch(get(`${local}/br`), deps(p));
    expect(br.body.toString()).toBe("hello, decompressed");
    expect(br.headers.some(([k]) => k.toLowerCase() === "content-encoding")).toBe(false);
  });

  test("papi3_fetch_limits_the_request_body", async () => {
    const local = `http://127.0.0.1:${port}`;
    const e = await refusal(
      nodeFetch(
        { ...get(`${local}/`), method: "POST", body: Buffer.alloc(10 * 1024 * 1024 + 1) },
        deps({ network: [{ host: local }] }),
      ),
    );
    expect(e.code).toBe("PLUGIN_RESPONSE_TOO_LARGE");
  });

  test("papi3_fetch_goes_through_the_node_proxy_to_the_checked_address", async () => {
    names["api.test"] = "127.0.0.1";
    tunnels.length = 0;
    const options = { api_url: `http://api.test:${port}` };
    const res = await nodeFetch(get(`http://api.test:${port}/via-proxy`), {
      ...deps(
        { network: [{ option: "api_url" }] },
        { env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` } },
      ),
      options,
    });
    expect(res.status).toBe(200);
    expect(tunnels).toEqual([`127.0.0.1:${port}`]);
    // the check is the node's, before the proxy: a denied host never reaches it
    tunnels.length = 0;
    const e = await refusal(
      nodeFetch(
        get("http://evil.example.com/"),
        deps(
          { network: [{ option: "api_url" }] },
          { env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` } },
        ),
      ),
    );
    expect(e.code).toBe("PLUGIN_NETWORK_DENIED");
    expect(tunnels).toEqual([]);
    expect(
      proxyFor(
        { scheme: "http", host: "api.test", port },
        { HTTP_PROXY: "http://p:1", NO_PROXY: ".test" },
      ),
    ).toBe(undefined);
  });

  test("papi3_fetch_over_tls_checks_the_certificate_of_the_host_at_the_pinned_address", async () => {
    if (tlsServer === undefined || ca === undefined) {
      console.log("skipped: no openssl to make a test certificate");
      return;
    }
    names["api.test"] = "127.0.0.1";
    const options = { api_url: `https://api.test:${tlsPort}` };
    const d = { ...deps({ network: [{ option: "api_url" }] }, { ca }), options };
    const res = await nodeFetch(get(`https://api.test:${tlsPort}/secure`), d);
    expect(res.body.toString()).toBe("tls ok");
    // through the proxy: the tunnel goes to the address, TLS to the name
    tunnels.length = 0;
    const via = await nodeFetch(get(`https://api.test:${tlsPort}/secure`), {
      ...d,
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    expect(via.body.toString()).toBe("tls ok");
    expect(tunnels).toEqual([`127.0.0.1:${tlsPort}`]);
    // a certificate for another name is refused
    names["wrong.test"] = "127.0.0.1";
    const e = await refusal(
      nodeFetch(get(`https://wrong.test:${tlsPort}/`), {
        ...deps({ network: [{ option: "u" }] }, { ca }),
        options: { u: `https://wrong.test:${tlsPort}` },
      }),
    );
    expect(e.code).toBe("PLUGIN_FAILED");
  });

  test("papi3_fetch_auth_asks_the_node_sign_in_for_every_hop", async () => {
    const local = `http://127.0.0.1:${port}`;
    const asked: string[] = [];
    const auth: PluginAuth = {
      ...refusingPluginAuth,
      async header(_plugin, _project, name, url) {
        asked.push(`${name} ${url}`);
        return { name: "Authorization", value: `Bearer from-${name}` };
      },
    };
    seen.length = 0;
    await nodeFetch(
      { ...get(`${local}/x?to=${encodeURIComponent("/y")}`), auth: "account" },
      deps({ network: [{ host: local }] }, { auth }),
    );
    expect(asked).toEqual([`account ${local}/x?to=%2Fy`, `account ${local}/y`]);
    expect(seen.map((s) => s.authorization)).toEqual([
      "Bearer from-account",
      "Bearer from-account",
    ]);
    const e = await refusal(
      nodeFetch(
        { ...get(`${local}/`), auth: "account" },
        deps({ network: [{ host: local }] }, { auth: refusingPluginAuth }),
      ),
    );
    expect(e.code).toBe("PLUGIN_UNSUPPORTED");
  });

  test("papi3_fetch_ends_with_its_call", async () => {
    const local = `http://127.0.0.1:${port}`;
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const cancelled = await refusal(
      nodeFetch(get(`${local}/slow`), {
        ...deps({ network: [{ host: local }] }),
        signal: abort.signal,
      }),
    );
    expect(cancelled.code).toBe("PLUGIN_CANCELLED");
    const late = await refusal(
      nodeFetch(get(`${local}/slow`), { ...deps({ network: [{ host: local }] }), timeoutMs: 100 }),
    );
    expect(late.code).toBe("PLUGIN_TIMEOUT");
  });
});

describe("plugin api 2: what a server or a plugin sends cannot break the node", () => {
  const local = () => `http://127.0.0.1:${rawPort}`;
  const allow = () => deps({ network: [{ host: local() }] });

  test("papi3_fetch_a_redirect_whose_body_breaks_is_left_behind_without_an_error", async () => {
    const res = await nodeFetch(get(`${local()}/redirect-cut`), allow());
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("plain");
    // an error event nobody listened for would have failed the test by now
    await new Promise((r) => setTimeout(r, 50));
  });

  test("papi3_fetch_a_compressed_body_that_breaks_fails_and_does_not_hang", async () => {
    const e = await refusal(
      nodeFetch(get(`${local()}/gzip-cut`), { ...allow(), timeoutMs: 5_000 }),
    );
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("could not be read");
  });

  test("papi3_fetch_refuses_more_than_three_encodings", async () => {
    const e = await refusal(nodeFetch(get(`${local()}/layers`), allow()));
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("encoded 4 times");
  });

  test("papi3_fetch_follows_only_the_statuses_of_a_redirect", async () => {
    const res = await nodeFetch(get(`${local()}/three-hundred`), allow());
    expect(res.status).toBe(300);
    expect(res.redirected).toBe(false);
  });

  test("papi3_fetch_a_chunk_size_that_is_not_hex_is_refused", async () => {
    const e = await refusal(nodeFetch(get(`${local()}/bad-chunk`), allow()));
    expect(e.code).toBe("PLUGIN_FAILED");
  });

  test("papi3_fetch_a_method_or_header_that_smuggles_a_request_never_reaches_the_wire", async () => {
    const before = rawSeen.length;
    const smuggled = await refusal(
      nodeFetch(
        { ...get(`${local()}/plain`), method: "GET /x HTTP/1.1\r\nHost: other\r\n\r\nGET" },
        allow(),
      ),
    );
    expect(smuggled.code).toBe("PLUGIN_FAILED");
    const named = await refusal(nodeFetch(get(`${local()}/plain`, [["Host ", "other"]]), allow()));
    expect(named.code).toBe("PLUGIN_FAILED");
    await new Promise((r) => setTimeout(r, 50));
    expect(rawSeen.slice(before)).toEqual([]);
  });

  test("papi3_fetch_of_api_1_follows_a_redirect_beyond_its_hosts", async () => {
    const other = `http://127.0.0.1:${port}`;
    const p: PluginPermissions = { network: [{ host: other }] };
    const to = encodeURIComponent(`${local()}/plain`);
    const strict = await refusal(nodeFetch(get(`${other}/a?to=${to}`), deps(p)));
    expect(strict.code).toBe("PLUGIN_NETWORK_DENIED");
    const res = await nodeFetch(
      get(`${other}/a?to=${to}`),
      deps(p, { redirectPermissions: { network: [{ host: other }, { host: local() }] } }),
    );
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("plain");
  });
});
