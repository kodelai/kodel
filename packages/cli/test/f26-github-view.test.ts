/**
 * F26: what Node → GitHub says of a sign-in that no longer works. The node's view says `expired` or `refused` (the
 * window offers Reconnect), asks GitHub at most every few minutes whether the token is still accepted, and a new
 * connect clears it. Against a fake GitHub only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGitHubCredential, writeGitHubCredential } from "@kodel-ai/local";
import { createGitHubAccount } from "../src/node/github";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-f26-view-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const WEB = "https://github.example";
const API = "https://api.github.example";
const NOW = 1_800_000_000_000;

function fakeGitHub(user: () => number) {
  const calls: string[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fake = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === `${API}/user`) {
      const status = user();
      return json(status, status === 200 ? { login: "octo" } : { message: "Bad credentials" });
    }
    if (url.startsWith(`${API}/user/repos`)) return json(user(), { message: "Bad credentials" });
    if (url === `${WEB}/login/oauth/access_token`) {
      return json(200, { error: "incorrect_client_credentials" });
    }
    return json(404, { message: "Not Found" });
  };
  return { fetch: fake as unknown as typeof fetch, calls };
}

function account(gh: { fetch: typeof fetch }, clock: { now: number }) {
  return createGitHubAccount({
    base,
    clientId: async () => "Ov23liExample0000",
    fetch: gh.fetch,
    web: WEB,
    api: API,
    now: () => clock.now,
    sleep: async () => undefined,
  });
}

const signedIn = (over: Record<string, unknown> = {}) =>
  writeGitHubCredential(base, {
    token: "gho_old",
    login: "octo",
    scope: "repo",
    set_by: "local",
    set_at: NOW - 3600_000,
    client_id: "Ov23liExample0000",
    ...over,
  });

describe("f26 Node → GitHub", () => {
  test("f26_view_says_a_token_github_refuses_is_refused_and_asks_rarely", async () => {
    await signedIn();
    let status = 200;
    const gh = fakeGitHub(() => status);
    const clock = { now: NOW };
    const github = account(gh, clock);
    expect(await github.view()).toMatchObject({ connected: true, login: "octo" });
    expect((await github.view()).problem).toBeUndefined();
    expect(gh.calls.filter((u) => u === `${API}/user`)).toHaveLength(1);
    // Revoked on GitHub: the view finds it once the check is due again.
    status = 401;
    clock.now += 6 * 60_000;
    expect(await github.view()).toMatchObject({ connected: true, problem: "refused" });
    expect((await readGitHubCredential(base))?.refused).toBe("token");
    // Kept as refused: no more questions to GitHub for it.
    const asked = gh.calls.length;
    expect((await github.view()).problem).toBe("refused");
    expect(gh.calls.length).toBe(asked);
  });

  test("f26_view_says_an_expired_sign_in_is_expired_and_says_until_when_one_works", async () => {
    // GitHub refused the renewal: the token works until it runs out, and the view says until when.
    await signedIn({ expires_at: NOW + 5 * 60_000, refresh_token: "ghr_old" });
    const gh = fakeGitHub(() => 200);
    const clock = { now: NOW };
    const github = account(gh, clock);
    const before = await github.view();
    expect(before.problem).toBeUndefined();
    expect(before.expires_at).toBe(NOW + 5 * 60_000);
    expect((await readGitHubCredential(base))?.refused).toBe("renewal");
    clock.now += 6 * 60_000;
    expect(await github.view()).toMatchObject({ connected: true, problem: "expired" });
  });

  test("f26_a_401_to_the_list_of_repositories_marks_the_sign_in_refused", async () => {
    await signedIn();
    const gh = fakeGitHub(() => 401);
    const github = account(gh, { now: NOW });
    const listed = await github.repos();
    expect(listed).toMatchObject({ ok: false, code: "github_unauthorized" });
    expect((await readGitHubCredential(base))?.refused).toBe("token");
  });

  test("f26_github_out_of_reach_leaves_the_sign_in_as_it_is", async () => {
    await signedIn();
    const down = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const github = account({ fetch: down }, { now: NOW });
    const view = await github.view();
    expect(view.connected).toBe(true);
    expect(view.problem).toBeUndefined();
  });
});
