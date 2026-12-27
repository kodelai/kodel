/**
 * F26: the node's GitHub sign-in stopped working after 8 hours while every screen still said it worked. GitHub refused
 * to renew the token (`incorrect_client_credentials`), kodel gave the old token as it was, and the window kept saying
 * "Connected" and the task source "Working". A refusal is now kept with the sign-in, logged once, never asked again,
 * and said by the doctor the source's card reads.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPluginSource,
  GITHUB_REFRESH_MARGIN_MS,
  type GitHubRefused,
  githubCredentialFile,
  githubRefusedLine,
  githubSignInState,
  githubToken,
  markGitHubTokenRefused,
  noteGitHubRefusal,
  onGitHubSignInRefused,
  pluginDoctor,
  pluginPlace,
  readGitHubCredential,
  trustPluginSource,
  writeGitHubCredential,
} from "../src";
import { describe25 } from "./helpers/node25";
import { trackerSource, writePlugin } from "./helpers/plugins";

let base: string;
let root: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-f26-"));
  root = await mkdtemp(join(tmpdir(), "kodel-f26-root-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

// Its own time: a refusal is told once in a process, by the sign-in's time, and other test files refuse one too.
const NOW = 1_800_000_026_000;

function github(answer: () => unknown) {
  let calls = 0;
  const fake = (async () => {
    calls += 1;
    return new Response(JSON.stringify(answer()), {
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetch: fake, calls: () => calls };
}

const signedIn = (over: Record<string, unknown> = {}) =>
  writeGitHubCredential(base, {
    token: "gho_old",
    login: "octo",
    scope: "repo",
    set_by: "local",
    set_at: NOW - 8 * 3600_000,
    client_id: "Ov23liExample0000",
    expires_at: NOW + GITHUB_REFRESH_MARGIN_MS - 1,
    refresh_token: "ghr_old",
    refresh_expires_at: NOW + 1000 * 3600_000,
    ...over,
  });

function heard() {
  const all: GitHubRefused[] = [];
  const stop = onGitHubSignInRefused((why) => {
    all.push(why);
  });
  return { all, stop };
}

describe("f26 a refused renewal", () => {
  test("f26_a_refused_renewal_is_kept_logged_once_and_never_asked_again", async () => {
    await signedIn();
    const gh = github(() => ({
      error: "incorrect_client_credentials",
      error_description: "The client_id and/or client_secret passed are incorrect.",
    }));
    const log = heard();
    try {
      expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
      expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW + 60_000 })).toBe("gho_old");
      expect(gh.calls()).toBe(1);
      expect(log.all).toEqual([
        { refused: "renewal", error: "incorrect_client_credentials", login: "octo" },
      ]);
      const kept = await readGitHubCredential(base);
      expect(kept).toMatchObject({
        token: "gho_old",
        refused: "renewal",
        refused_at: NOW,
        refused_error: "incorrect_client_credentials",
      });
      // The token works until it runs out; then the sign-in is expired.
      if (kept === undefined) throw new Error("no sign-in");
      expect(githubSignInState(kept, NOW)).toBe("ok");
      expect(githubSignInState(kept, NOW + GITHUB_REFRESH_MARGIN_MS)).toBe("expired");
      const line = githubRefusedLine(log.all[0] as GitHubRefused);
      expect(line).toContain("incorrect_client_credentials");
      expect(line).toContain("connect GitHub again");
      expect(line).not.toContain("gho_");
    } finally {
      log.stop();
    }
  });

  test("f26_gitHubs_free_text_is_never_kept_only_its_error_word", async () => {
    await signedIn();
    const gh = github(() => ({ error: "Bad <b>things</b> gho_secret" }));
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
    const kept = await readGitHubCredential(base);
    expect(kept?.refused).toBe("renewal");
    expect(kept?.refused_error).toBeUndefined();
  });

  test("f26_github_out_of_reach_is_not_a_refusal", async () => {
    await signedIn();
    const down = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    expect(await githubToken(base, { fetch: down, now: () => NOW })).toBe("gho_old");
    expect((await readGitHubCredential(base))?.refused).toBeUndefined();
  });

  test("f26_a_token_github_gave_no_refresh_token_for_is_never_renewed_and_expires", async () => {
    await signedIn({ refresh_token: undefined, refresh_expires_at: undefined });
    const gh = github(() => ({ access_token: "gho_new" }));
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
    expect(gh.calls()).toBe(0);
    const kept = await readGitHubCredential(base);
    if (kept === undefined) throw new Error("no sign-in");
    expect(githubSignInState(kept, NOW)).toBe("ok");
    expect(githubSignInState(kept, NOW + GITHUB_REFRESH_MARGIN_MS)).toBe("expired");
    // A token that does not expire never does.
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    const forever = await readGitHubCredential(base);
    if (forever === undefined) throw new Error("no sign-in");
    expect(githubSignInState(forever, NOW + 1000 * 3600_000)).toBe("ok");
  });

  test("f26_a_renewal_that_works_clears_nothing_it_should_keep", async () => {
    await signedIn();
    const gh = github(() => ({
      access_token: "gho_new",
      expires_in: 28_800,
      refresh_token: "ghr_new",
      refresh_token_expires_in: 15_897_600,
    }));
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_new");
    const kept = await readGitHubCredential(base);
    expect(kept?.refused).toBeUndefined();
    if (kept === undefined) throw new Error("no sign-in");
    expect(githubSignInState(kept, NOW + 28_800_000)).toBe("ok");
  });
});

describe("f26 a 401", () => {
  test("f26_a_401_keeps_the_sign_in_refused_once_and_only_for_that_token", async () => {
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    const log = heard();
    try {
      expect(await markGitHubTokenRefused(base, "gho_other", { now: () => NOW })).toBe(false);
      expect(await markGitHubTokenRefused(base, "gho_old", { now: () => NOW })).toBe(true);
      expect(await markGitHubTokenRefused(base, "gho_old", { now: () => NOW })).toBe(false);
      expect(log.all).toEqual([{ refused: "token", login: "octo" }]);
      const kept = await readGitHubCredential(base);
      if (kept === undefined) throw new Error("no sign-in");
      expect(githubSignInState(kept, NOW)).toBe("refused");
      // The token is still given: a call says GitHub refused it, and the window offers to reconnect.
      expect(await githubToken(base, { now: () => NOW })).toBe("gho_old");
      // A new connect is a new sign-in, with nothing refused.
      await signedIn({ token: "gho_fresh", expires_at: undefined, refresh_token: undefined });
      const fresh = await readGitHubCredential(base);
      if (fresh === undefined) throw new Error("no sign-in");
      expect(githubSignInState(fresh, NOW)).toBe("ok");
    } finally {
      log.stop();
    }
  });
});

describe25("f26 the doctor of a source", () => {
  async function githubSource() {
    const env = { ...process.env, KODEL_STATE_DIR: base };
    await mkdir(join(root, ".kodel"), { recursive: true });
    const dir = writePlugin(
      join(base, "plugins", "local", "gh"),
      "gh",
      trackerSource("return { tasks: [], truncated: false, problems: [] };"),
      { auth: [{ name: "github", provider: "github" }] },
    );
    const place = await pluginPlace(root, env);
    await addPluginSource(place, { folder: dir, prefix: "GH" });
    await trustPluginSource(place, "gh", { kind: "terminal" }, new Date());
    return { place, env };
  }

  test("f26_a_source_whose_github_sign_in_expired_is_not_working", async () => {
    const { place, env } = await githubSource();
    await signedIn({ expires_at: 1, refresh_token: undefined });
    const report = await pluginDoctor(place, { env, verify: async () => [] });
    expect(report.plugins[0]).toMatchObject({
      ok: false,
      problems: [{ kind: "sign_in", message: expect.stringContaining("expired") }],
    });
  });

  test("f26_a_source_github_refused_says_so_and_needs_attention", async () => {
    const { place, env } = await githubSource();
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    await markGitHubTokenRefused(base, "gho_old", { now: () => NOW });
    const report = await pluginDoctor(place, { env, verify: async () => [] });
    expect(report.plugins[0]).toMatchObject({
      ok: false,
      problems: [{ kind: "sign_in", message: expect.stringContaining("no longer accepts") }],
    });
  });

  test("f26_a_401_said_by_a_tracker_never_marks_the_node_sign_in", async () => {
    // A plugin's words (or a GitHub Enterprise host of its own) do not decide the node's sign-in: the node asks
    // GitHub itself (Node -> GitHub).
    const { place, env } = await githubSource();
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    const report = await pluginDoctor(place, {
      env,
      verify: async () => [{ message: "GitHub answered 401 to GET /repos/o/r: Bad credentials" }],
    });
    expect(report.plugins[0]?.ok).toBe(false);
    expect((await readGitHubCredential(base))?.refused).toBeUndefined();
  });
});

describe("f26 review", () => {
  test("f26_a_server_error_or_rate_limit_on_renewal_is_not_a_refusal", async () => {
    for (const status of [500, 502, 429]) {
      await signedIn();
      const busy = (async () =>
        new Response(JSON.stringify({ error: "server_error" }), {
          status,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      expect(await githubToken(base, { fetch: busy, now: () => NOW })).toBe("gho_old");
      expect((await readGitHubCredential(base))?.refused).toBeUndefined();
    }
  });

  test("f26_a_401_to_a_token_that_ran_out_but_can_be_renewed_is_not_a_refusal", async () => {
    // A node that slept past the end: the renewal comes first.
    await signedIn({ expires_at: NOW - 3600_000 });
    expect(await markGitHubTokenRefused(base, "gho_old", { now: () => NOW })).toBe(false);
    expect((await readGitHubCredential(base))?.refused).toBeUndefined();
  });

  test("f26_a_refusal_never_writes_over_a_sign_in_another_process_made", async () => {
    await signedIn();
    const fresh = {
      v: 1,
      token: "gho_other_process",
      login: "octo",
      scope: "repo",
      set_by: "local",
      set_at: NOW,
    };
    const racing = (async () => {
      // Another process of the node connects while GitHub answers.
      await writeFile(githubCredentialFile(base), JSON.stringify(fresh), { mode: 0o600 });
      return new Response(JSON.stringify({ error: "bad_refresh_token" }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    expect(await githubToken(base, { fetch: racing, now: () => NOW })).toBe("gho_other_process");
    const kept = await readGitHubCredential(base);
    expect(kept?.token).toBe("gho_other_process");
    expect(kept?.refused).toBeUndefined();
  });

  test("f26_a_refusal_another_process_kept_is_logged_once_here", async () => {
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    const kept = await readGitHubCredential(base);
    if (kept === undefined) throw new Error("no sign-in");
    const log = heard();
    try {
      const marked = { ...kept, refused_at: NOW + 7, refused: "token" as const };
      await noteGitHubRefusal(marked);
      await noteGitHubRefusal(marked);
      await noteGitHubRefusal(kept);
      expect(log.all).toEqual([{ refused: "token", login: "octo" }]);
    } finally {
      log.stop();
    }
  });
});
