/** A sign-in the sidecar gives is kept only when all of it is of the domain the person chose (stage 7). */
import { describe, expect, test } from "bun:test";
import { loginProblem } from "../src/plugins/sidecar";

const of = (state: unknown) => new TextEncoder().encode(JSON.stringify(state));

describe("browser a kept sign-in is of its domain only", () => {
  test("browser_a_sign_in_of_another_domain_is_refused", () => {
    const ok = {
      cookies: [{ domain: ".example.com" }, { domain: "app.example.com" }],
      origins: [{ origin: "https://app.example.com" }],
    };
    expect(loginProblem("app.example.com", of(ok))).toBeUndefined();
    expect(
      loginProblem("app.example.com", of({ cookies: [{ domain: "evil.test" }], origins: [] })),
    ).toContain("another domain");
    expect(
      loginProblem(
        "app.example.com",
        of({ cookies: [], origins: [{ origin: "https://evil.test" }] }),
      ),
    ).toContain("another domain");
    expect(loginProblem("app.example.com", new TextEncoder().encode("{"))).toContain("not JSON");
  });
});
