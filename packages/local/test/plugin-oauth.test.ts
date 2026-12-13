/** TASK-DRME: the node's keeping of a plugin's own sign-in. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginOAuth } from "@kodel-ai/pipeline-core/plugins";
import {
  pluginOAuthClient,
  pluginOAuthFile,
  readPluginOAuth,
  removePluginOAuth,
  writePluginOAuth,
} from "../src/plugin-oauth";

const SPEC: PluginOAuth = {
  authorize: "https://svc.example.test/oauth/authorize",
  token: "https://svc.example.test/oauth/token",
  register: "https://svc.example.test/oauth/register",
  revoke: "https://svc.example.test/oauth/revoke",
  scopes: ["tasks:read"],
};
const record = (token: string, refresh: string) => ({
  plugin: "trk",
  name: "svc",
  authorize: SPEC.authorize,
  token_url: SPEC.token,
  client_id: "client-1",
  redirect_uri: "http://127.0.0.1:4317/v1/oauth/callback",
  scope: "tasks:read",
  token,
  refresh_token: refresh,
  set_by: "local",
  set_at: 1,
});

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});
const base = () => {
  const b = mkdtempSync(join(tmpdir(), "kodel-oauth-"));
  bases.push(b);
  return b;
};

describe("TASK-DRME: a plugin's sign-in on the node", () => {
  test("drme_sign_out_waits_for_a_renewal_of_another_process_and_revokes_its_tokens", async () => {
    const b = base();
    await writePluginOAuth(b, SPEC, record("access-1", "refresh-1"));
    const file = pluginOAuthFile(b, "trk", "svc", SPEC);
    // Another process of the node is renewing: it holds the lock beside the file.
    mkdirSync(`${file}.lock`);
    const revoked: string[] = [];
    let waited = 0;
    const removed = await removePluginOAuth(b, "trk", "svc", SPEC, {
      fetch: (async (_url: string, init: RequestInit) => {
        revoked.push(new URLSearchParams(String(init.body)).get("token") ?? "");
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      sleep: async () => {
        waited += 1;
        // The other process writes the renewed pair and lets go of the lock.
        await writePluginOAuth(b, SPEC, record("access-2", "refresh-2"));
        rmSync(`${file}.lock`, { recursive: true, force: true });
      },
    });
    expect(removed).toBe(true);
    expect(waited).toBe(1);
    expect(await readPluginOAuth(b, "trk", "svc", SPEC)).toBeUndefined();
    expect(revoked).toEqual(["refresh-2", "access-2"]);
  });

  test("drme_two_registrations_at_once_keep_both_client_ids", async () => {
    const b = base();
    let n = 0;
    const fetcher = (async () => {
      n += 1;
      const id = `client-${n}`;
      await new Promise((r) => setTimeout(r, 5));
      return new Response(JSON.stringify({ client_id: id }), { status: 201 });
    }) as unknown as typeof fetch;
    const [a, c] = await Promise.all([
      pluginOAuthClient(b, SPEC, "http://127.0.0.1:4317/v1/oauth/callback", { fetch: fetcher }),
      pluginOAuthClient(b, SPEC, "http://localhost:4317/v1/oauth/callback", { fetch: fetcher }),
    ]);
    expect(
      await pluginOAuthClient(b, SPEC, "http://127.0.0.1:4317/v1/oauth/callback", {
        fetch: fetcher,
      }),
    ).toBe(a);
    expect(
      await pluginOAuthClient(b, SPEC, "http://localhost:4317/v1/oauth/callback", {
        fetch: fetcher,
      }),
    ).toBe(c);
    expect(n).toBe(2);
  });
});
