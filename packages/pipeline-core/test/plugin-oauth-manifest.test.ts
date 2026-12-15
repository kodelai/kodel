/** TASK-DRME: a plugin's own sign-in in its manifest (`oauth`). */
import { describe, expect, test } from "bun:test";
import { credentialWords, parseManifest } from "../src/plugins";

const base = {
  id: "trk",
  version: "0.1.0",
  api: 1,
  entry: "plugin.ts",
  network: ["tracker.example.test"],
  tasks: {
    capabilities: {
      subtasks: false,
      runs: "none",
      comment: "none",
      fields: false,
      priority: false,
      types: false,
    },
  },
};
const oauth = {
  authorize: "https://tracker.example.test/oauth/authorize",
  token: "https://tracker.example.test/oauth/token",
  register: "https://tracker.example.test/oauth/register",
  scopes: ["tasks:read"],
};
const parse = (extra: Record<string, unknown>) =>
  parseManifest(JSON.stringify({ ...base, ...extra }));
const refusal = (extra: Record<string, unknown>) => {
  try {
    parse(extra);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("accepted");
};

describe("TASK-DRME: oauth in a manifest", () => {
  test("drme_manifest_takes_a_sign_in_of_its_own", () => {
    const m = parse({
      credentials: ["tracker"],
      oauth: { tracker: { ...oauth, label: "Tracker" } },
    });
    expect(m.credentials).toEqual(["tracker"]);
    expect(m.oauth?.tracker?.scopes).toEqual(["tasks:read"]);
    expect(credentialWords(m, "tracker")).toBe(
      "your sign-in to Tracker at tracker.example.test, asking for tasks:read",
    );
    expect(credentialWords(m, "github")).toContain("GitHub");
  });

  test("drme_a_sign_in_must_be_described_and_named", () => {
    expect(refusal({ credentials: ["tracker"] })).toContain('"tracker" is described in no "oauth"');
    expect(refusal({ credentials: [], oauth: { tracker: oauth } })).toContain(
      'is not a sign-in of "credentials"',
    );
  });

  test("drme_sign_in_addresses_are_https_on_a_declared_host", () => {
    expect(
      refusal({
        credentials: ["tracker"],
        oauth: { tracker: { ...oauth, token: "http://tracker.example.test/t" } },
      }),
    ).toContain("oauth.tracker.token must be an https address");
    expect(
      refusal({
        credentials: ["tracker"],
        oauth: { tracker: { ...oauth, token: "https://evil.example.test/t" } },
      }),
    ).toContain('evil.example.test is not a host of "network"');
    expect(
      refusal({ credentials: ["tracker"], oauth: { tracker: { ...oauth, register: undefined } } }),
    ).toContain("must give register or client_id");
    expect(
      refusal({ credentials: ["tracker"], oauth: { tracker: { ...oauth, scopes: [] } } }),
    ).toContain("scopes must list");
    expect(
      refusal({ credentials: ["tracker"], oauth: { tracker: { ...oauth, secret: "x" } } }),
    ).toContain("oauth.tracker.secret is not a key of a sign-in");
  });

  test("drme_github_needs_no_oauth", () => {
    expect(parse({ credentials: ["github"] }).oauth).toBeUndefined();
  });
});
