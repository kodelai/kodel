import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeGitHubCredential, writeGitHubCredential } from "../src/github-credential";
import { ProjectSecrets } from "../src/project-secrets";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-cred-"));
  dirs.push(d);
  return d;
};

describe("a project's secret linked to the node's GitHub sign-in", () => {
  const signIn = (base: string, token: string) =>
    writeGitHubCredential(base, { token, login: "me", scope: "repo", set_by: "local", set_at: 1 });

  test("ghlive_linked_secret_follows_the_sign_in", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    const view = await s.set("GITHUB_TOKEN", { link: "github", agents: true, by: "local", at: 2 });
    expect(view.link).toBe("github");
    expect(JSON.stringify(view)).not.toContain("gho_old");
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "gho_old" });
    await signIn(base, "gho_new");
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "gho_new" });
    expect(await s.forAgents()).toEqual({ GITHUB_TOKEN: "gho_new" });
    expect(await s.values()).toEqual(["gho_new"]);
  });

  test("ghlive_linked_secret_is_empty_when_signed_out", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    await s.set("GITHUB_TOKEN", { link: "github", agents: true, by: "local", at: 2 });
    await removeGitHubCredential(base);
    // The node's environment does not stand in for a link it cannot follow.
    expect(await s.valuesFor(["GITHUB_TOKEN"], { GITHUB_TOKEN: "from-env" })).toEqual({});
    expect(await s.forAgents()).toEqual({});
    expect((await s.list())[0]?.link).toBe("github");
  });

  test("ghlive_a_value_replaces_the_link", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    await s.set("GITHUB_TOKEN", { link: "github", by: "local", at: 2 });
    const view = await s.set("GITHUB_TOKEN", { value: "pat_own", by: "local", at: 3 });
    expect(view.link).toBeUndefined();
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "pat_own" });
    // A change of `agents` only keeps the link.
    await s.set("GITHUB_TOKEN", { link: "github", by: "local", at: 4 });
    expect((await s.set("GITHUB_TOKEN", { agents: true, by: "local", at: 5 })).link).toBe("github");
  });
});
